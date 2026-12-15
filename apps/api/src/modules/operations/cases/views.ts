import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { hasRole, requireAnyRole, type Actor } from '../../identity/actor';
import type { OrderRow } from '../../orders/repo';
import { deadlines, overdue } from './deadlines';
import { existingRemedy } from './decisions';
import type { CaseRole, CaseRow } from './model';
import { caseSelect, financeStatuses, party, receipt, supportRoles } from './records';

function summary(row: CaseRow, now: Date, settlement?: string) {
  const decision = row.state.decision;
  const pendingMinor = decision?.outcome === 'maker_debit' && !decision.reversed && settlement !== 'settled'
    ? decision.amountMinor : 0;
  return { ...receipt(row), orderId: row.orderId, lineIds: row.lineIds, issue: row.issue, policyVersion: row.policyVersion,
    openedAt: row.openedAt, handoffAt: row.handoffAt, deadlines: deadlines(row), overdue: overdue(row, now),
    reviewMode: row.state.review?.mode ?? null, pendingMinor, automationAllowed: false };
}

export async function detail(tx: Tx, row: CaseRow, order: OrderRow, role: CaseRole, personId: string, now: Date) {
  const staff = role !== 'customer' && role !== 'maker' && role !== 'FIN';
  const { rows } = await tx.query<{
    actorId: string; role: CaseRole; action: string; at: Date; details: Record<string, unknown>; version: number;
  }>(
    `SELECT actor_id AS "actorId", role, action, at, details, version FROM support_case_events
     WHERE case_id = $1 AND version <= $2 ORDER BY version`, [row.caseId, row.version]);
  const events = rows.map(({ actorId, role: author, action, at, details, version }) => ({
    version, action, at, role: author, outcome: details.outcome,
    ...(staff ? { actorId } : {}),
    ...(staff || personId === actorId ? { details } : {}),
  }));
  const decision = row.state.decision;
  const remedy = decision?.owedRemedyId ? await existingRemedy(tx, row, decision.owedRemedyId) : null;
  const visibleDecision = decision ? {
    outcome: decision.outcome, amountMinor: decision.amountMinor, reversed: !!decision.reversed,
    makerResponse: decision.makerResponse, objectionDeadline: decision.objectionDeadline,
    owedRemedyId: decision.owedRemedyId, settlement: remedy?.settlement,
    ...(staff || role === 'FIN' ? { aggregateMinor: decision.aggregateMinor,
      // Finance reviews the terms of the proposal without access to unrelated statements.
      reason: rows.findLast(e => e.action === 'decide')?.details.reason } : {}),
  } : null;
  return { ...summary(row, now, remedy?.settlement), currency: order.currency, decision: visibleDecision, events };
}

async function summaries(tx: Tx, rows: CaseRow[], now: Date) {
  const cases = [];
  for (const row of rows) {
    const decision = row.state.decision;
    const result = decision?.outcome === 'maker_debit' && decision.owedRemedyId
      ? await existingRemedy(tx, row, decision.owedRemedyId) : null;
    cases.push(summary(row, now, result?.settlement));
  }
  return { cases };
}

export async function forOrder(tx: Tx, order: OrderRow, maker: string, actor: Actor, now: Date) {
  if (!party(order, maker, actor.personId)) throw err.notFound('order_not_found');
  const { rows } = await tx.query<CaseRow>(
    `${caseSelect} WHERE c.seller_order_id = $1 ORDER BY c.opened_at DESC, c.id`, [order.id]);
  return summaries(tx, rows, now);
}

export function inboxScope(actor: Actor, marketId: string) {
  requireAnyRole(actor, [...supportRoles, 'FIN', 'COMP'], marketId);
  return {
    ordinary: supportRoles.some(role => hasRole(actor, role, marketId)),
    finance: hasRole(actor, 'FIN', marketId),
    safety: hasRole(actor, 'COMP', marketId) || hasRole(actor, 'OWN', marketId),
  };
}

export async function inbox(tx: Tx, actor: Actor, marketId: string, now: Date, executionEnabled = false) {
  const { ordinary, finance, safety } = inboxScope(actor, marketId);
  const { rows } = await tx.query<CaseRow>(
    `${caseSelect}
     JOIN seller_orders o ON o.id = c.seller_order_id
     JOIN makers m ON m.id = o.maker_id AND m.market_id = o.market_id
     WHERE o.market_id = $1 AND o.customer_id <> $2 AND m.person_id <> $2 AND e.state->>'status' <> 'closed'
       AND (CASE WHEN c.issue = 'safety' THEN $3::boolean ELSE $4 OR ($5 AND e.state->>'status' = ANY($6::text[])) END)
     ORDER BY (c.issue = 'safety') DESC, c.opened_at, c.id`,
    [marketId, actor.personId, safety, ordinary, finance, financeStatuses(executionEnabled)]);
  return summaries(tx, rows, now);
}
