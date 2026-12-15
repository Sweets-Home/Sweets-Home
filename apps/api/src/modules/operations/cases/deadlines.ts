import { isOpen, type StaffRole } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { enqueueJob, type JobHandler } from '../../../platform/jobs';
import { notify } from '../../../platform/notifications';
import { lockOrder, type OrderRow } from '../../orders/repo';
import { decisionParticipants, isNamedFounder, type CaseRow } from './model';
import { caseById, makerOf, supportRoles } from './records';

// Proposed service targets count weekdays at the market's local wall time, even across DST.
export async function reviewDue(tx: Tx, marketId: string, now: Date) {
  const { rows: [{ due }] } = await tx.query<{ due: Date }>(
    `WITH local AS (SELECT timezone, $2::timestamptz AT TIME ZONE timezone AS start FROM markets WHERE id = $1)
     SELECT (start + n * interval '1 day') AT TIME ZONE timezone AS due FROM local, generate_series(1,4) n
     WHERE extract(isodow FROM start + n * interval '1 day') <= 5 ORDER BY n OFFSET 1 LIMIT 1`, [marketId, now]);
  return due;
}

export function deadlines(row: CaseRow) {
  const { state } = row;
  return {
    intake: row.intakeDue,
    maker: state.status === 'open' && !state.makerReplied ? row.makerDue : null,
    support: state.reviewed ? null : row.supportDue,
    objection: state.status === 'awaiting_maker' && state.decision?.objectionDeadline
      ? new Date(state.decision.objectionDeadline) : null,
    appeal: state.status === 'under_review' && state.review && !state.review.votes.length ? new Date(state.review.dueAt) : null,
  };
}

export function overdue(row: CaseRow, now: Date) {
  return Object.entries(deadlines(row)).filter(([name, due]) => name !== 'intake' && due && !isOpen(now, due)).map(([name]) => name);
}

// A notification is a pointer, never a copy of the statement, its author, the amount or an attachment.
async function send(tx: Tx, caseId: string, event: string, kind: string, recipients: string[], now: Date) {
  for (const recipientId of new Set(recipients)) {
    await notify(tx, { recipientId, eventKey: `case:${caseId}:${event}`, kind: `case.${kind}`, payload: { caseId }, now });
  }
}

async function staff(tx: Tx, order: OrderRow, maker: string, roles: StaffRole[], now: Date, excluded: string[] = []) {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT DISTINCT person_id AS id FROM role_grants WHERE role = ANY($1::text[]) AND revoked_at IS NULL
     AND (market_id IS NULL OR market_id = $2) AND granted_at <= $3 AND (expires_at IS NULL OR expires_at > $3)
     AND NOT (person_id = ANY($4::uuid[]))`, [roles, order.marketId, now, [maker, order.customerId, ...excluded]]);
  return rows.map(r => r.id);
}

async function notifyCoverage(tx: Tx, row: CaseRow, order: OrderRow, maker: string, event: string, kind: string, now: Date, executionEnabled = false) {
  const { status, decision, review } = row.state;
  if (status === 'under_review' && decision && review) {
    // Migration 003 constrains OWN to the platform. Keep coverage notices separate from review invitations.
    const founders = (await staff(tx, order, maker, ['OWN'], now)).filter(isNamedFounder);
    const joint = review.mode === 'joint_reconsideration';
    const involved = decisionParticipants(decision, joint);
    const eligible = founders.filter(id => involved.has(id) === joint);
    if (eligible.length < (joint ? 2 : 1)) return send(tx, row.caseId, event, 'coverage_required', founders, now);
    return send(tx, row.caseId, event, kind, eligible, now);
  }
  const finance = status === 'awaiting_finance' || (executionEnabled && status === 'awaiting_execution') || kind === 'objection_due';
  const roles: StaffRole[] = row.issue === 'safety' ? ['COMP'] : finance ? ['FIN'] : supportRoles;
  const exclude = finance && decision ? [...decisionParticipants(decision)] : [];
  const recipients = await staff(tx, order, maker, roles, now, exclude);
  if (recipients.length) await send(tx, row.caseId, event, kind, recipients, now);
  else await send(tx, row.caseId, event, 'coverage_required', await staff(tx, order, maker, ['OWN'], now), now);
}

export async function alertCase(tx: Tx, row: CaseRow, order: OrderRow, maker: string, now: Date, executionEnabled = false) {
  const event = String(row.version);
  const kind = row.issue === 'safety' && row.version === 1 ? 'safety' : row.state.status;
  if (row.state.status !== 'closed') await notifyCoverage(tx, row, order, maker, event, kind, now, executionEnabled);
  const parties = [order.customerId];
  if (order.responseDeadlineAt && order.status !== 'held') parties.push(maker);
  await send(tx, row.caseId, event, 'updated', parties, now);
  for (const [target, dueAt] of Object.entries(deadlines(row))) {
    if (target === 'intake' || !dueAt || dueAt <= now) continue;
    await enqueueJob(tx, { kind: 'case.deadline', operationKey: `case.deadline:${row.caseId}:${target}:${dueAt.getTime()}`,
      payload: { caseId: row.caseId, target, dueAt: dueAt.toISOString() }, dueAt, now });
  }
}

// Recheck the current revision after waiting. An expired timer can prompt a person, never change a decision.
export const handleCaseDeadline: JobHandler = async (job, deps, lease) => {
  const { caseId, target, dueAt } = job.payload as { caseId: string; target: keyof ReturnType<typeof deadlines>; dueAt: string };
  await lease.withLease(async tx => {
    const order = await lockOrder(tx, (await caseById(tx, caseId)).orderId);
    const row = await caseById(tx, caseId);
    const maker = await makerOf(tx, order, true);
    const now = deps.clock.now();
    if (deadlines(row)[target]?.toISOString() !== dueAt || !overdue(row, now).includes(target)) return;
    if (target === 'maker') await send(tx, caseId, job.operationKey, 'maker_due', [maker], now);
    else await notifyCoverage(tx, row, order, maker, job.operationKey, `${target}_due`, now);
  });
};
