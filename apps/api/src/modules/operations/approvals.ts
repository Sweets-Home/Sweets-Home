import type { StaffRole } from '@sah/domain';
import type { Queryable, Tx } from '../../db/pool';
import { ok, created } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, type JobHandler } from '../../platform/jobs';
import { hasRole, requireAnyRole, type Actor } from '../identity/actor';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { lockOrder, type OrderRow } from '../orders/repo';
import { uuid } from '../orders/validation';
import {
  approvalById, approvalTerms, insertTerms, refreshApprovalTerms, refreshRelatedApprovals, relatedRemediesMinor, type RemedyAction,
} from './approval-terms';
import { allocateRemedyCash, lockRemedyCapture, remainingCash } from './remedy-cash';

export const proposalRoles = ['SUP', 'LEAD', 'OWN', 'OPS'] as const;
export const approvalRoles = ['SUP', 'LEAD', 'OWN', 'FIN', 'OPS'] as const;
export type AuthorizeStaff = () => Promise<{ actor: Actor; now: Date }>;

export async function approvalScope(db: Queryable, requestId: string) {
  const { rows: [target] } = await db.query<{ orderId: string; marketId: string }>(
    'SELECT subject_id AS "orderId", market_id AS "marketId" FROM approval_requests WHERE id = $1', [requestId],
  );
  if (!target) throw err.notFound('approval_not_found');
  return target;
}

export function requireApprovalScope(actor: Actor, marketId: string) {
  if (!approvalRoles.some((role) => hasRole(actor, role, marketId))) throw err.notFound('approval_not_found');
}

/** A replay of a signed decision still requires its original scoped role. */
export async function signedRole(tx: Tx, personId: string, requestId: string, termsHash: string) {
  const { rows: [signed] } = await tx.query<{ role: StaffRole }>(
    `SELECT d.role FROM approval_decisions d JOIN approval_terms_revisions v
       ON v.request_id = d.request_id AND v.revision = d.revision
     WHERE d.request_id = $1 AND d.person_id = $2 AND v.terms_hash = $3`, [requestId, personId, termsHash],
  );
  return signed?.role;
}

async function signaturesAt(tx: Tx, requestId: string, revision: number) {
  const { rows } = await tx.query<{ personId: string; slot: number; role: StaffRole; decision: 'approve' | 'reject' }>(
    `SELECT person_id AS "personId", slot_index AS slot, role, decision
     FROM approval_decisions WHERE request_id = $1 AND revision = $2`, [requestId, revision],
  );
  return rows;
}

function requireCompletedUsd(order: OrderRow, action: RemedyAction) {
  if (order.status !== 'completed') throw err.conflict(
    action === 'manual_refund' ? 'manual_refund_requires_completed_order' : 'goodwill_requires_completed_order',
    { status: order.status },
  );
  if (order.currency !== 'USD') throw err.invalid('approval_currency_not_supported');
}

export async function proposeApproval(tx: Tx, authorize: AuthorizeStaff, input: {
  orderId: string; action: RemedyAction; amountMinor: number; reason: string;
}) {
  const order = await lockOrder(tx, input.orderId);
  const { actor } = await authorize();
  requireCompletedUsd(order, input.action);
  if (input.action === 'manual_refund') {
    const capture = await lockRemedyCapture(tx, order);
    const refundableMinor = await remainingCash(tx, order, capture, 'all');
    if (input.amountMinor > refundableMinor) throw err.invalid('exceeds_refundable', { refundableMinor });
  }
  const aggregateMinor = (await relatedRemediesMinor(tx, order.id)) + input.amountMinor;
  const terms = approvalTerms(order, input, aggregateMinor, 1);
  const { now } = await authorize();
  const { rows: [{ id }] } = await tx.query<{ id: string }>(
    `INSERT INTO approval_requests (action, market_id, subject_id, amount_minor, currency, reason, proposed_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [input.action, order.marketId, order.id, input.amountMinor, order.currency, input.reason, actor.personId, now],
  );
  await insertTerms(tx, id, terms, now);
  await refreshRelatedApprovals(tx, order, aggregateMinor, actor.personId, now);
  await recordAudit(tx, { actorId: actor.personId, action: 'approval.proposed', subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId, reason: input.reason,
    after: { requestId: id, action: input.action, amountMinor: input.amountMinor, aggregateMinor }, at: now });
  return created({ requestId: id, status: 'pending', revision: terms.revision,
    termsHash: terms.termsHash, aggregateMinor, requiredSlots: terms.requiredSlots, terms: terms.terms });
}

export async function decideApproval(tx: Tx, authorize: AuthorizeStaff, input: {
  requestId: string; termsHash: string; decision: 'approve' | 'reject';
}) {
  const target = await approvalScope(tx, input.requestId);
  const order = await lockOrder(tx, target.orderId);
  await authorize();
  if (order.marketId !== target.marketId) throw err.notFound('approval_not_found');
  const request = await approvalById(tx, input.requestId);
  requireCompletedUsd(order, request.action);
  if (request.status === 'rejected' || request.executedAt) throw err.conflict('approval_closed', { status: request.status });
  const aggregateMinor = await relatedRemediesMinor(tx, order.id);
  const { actor, now } = await authorize();
  const current = await refreshApprovalTerms(tx, order, request, aggregateMinor, actor.personId, now);
  if (input.termsHash !== current.termsHash) {
    // A committed denial retains this exact response under the original idempotency key.
    return { statusCode: 409, body: { error: { code: 'terms_changed', messageKey: 'errors.terms_changed',
      revision: current.revision, termsHash: current.termsHash, aggregateMinor, requiredSlots: current.requiredSlots, terms: current.terms } } };
  }
  if (current.status !== 'pending') throw err.conflict('approval_closed', { status: current.status });
  const signatures = await signaturesAt(tx, current.id, current.revision);
  const permission = await authorize();
  if (signatures.some((signature) => signature.personId === permission.actor.personId)) throw err.conflict('same_person_already_approved');
  const filled = new Set(signatures.map(({ slot }) => slot));
  const slot = current.requiredSlots.findIndex((roles, index) =>
    !filled.has(index) && roles.some((role) => hasRole(permission.actor, role, order.marketId)));
  if (slot < 0) throw err.forbidden('no_eligible_approval_slot');
  const role = requireAnyRole(permission.actor, current.requiredSlots[slot], order.marketId);
  await tx.query(
    `INSERT INTO approval_decisions (request_id, revision, person_id, slot_index, role, decision, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [current.id, current.revision, actor.personId, slot, role, input.decision, permission.now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: `approval.${input.decision}`, subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId,
    after: { requestId: current.id, revision: current.revision, slot, role }, at: permission.now });

  const filledSlots = filled.size + 1;
  const status = input.decision === 'reject' ? 'rejected' : filledSlots === current.requiredSlots.length ? 'approved' : 'pending';
  if (status !== 'pending') {
    await tx.query('UPDATE approval_requests SET status = $2, decided_at = $3 WHERE id = $1',
      [current.id, status, permission.now]);
  }
  if (status === 'approved') {
    const queued = await enqueueJob(tx, {
      kind: 'approval.execute', operationKey: `approval.execute:${current.id}:${current.revision}`,
      payload: { requestId: current.id, revision: current.revision }, dueAt: permission.now, now: permission.now,
    });
    if (!queued) throw err.conflict('approval_execution_already_queued');
  }
  if (status === 'rejected') {
    await refreshRelatedApprovals(tx, order, aggregateMinor - current.amountMinor, actor.personId, permission.now);
  }
  return ok({ status, revision: current.revision, filledSlots, requiredSlots: current.requiredSlots.length });
}

export const handleApprovalExecution: JobHandler = async (job, deps, lease) => {
  const requestId = uuid.parse(job.payload.requestId);
  const revision = job.payload.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1
    || job.operationKey !== `approval.execute:${requestId}:${revision}`) throw new Error('invalid approval execution job');
  await lease.withLease(async (tx) => {
    const target = await approvalScope(tx, requestId);
    const order = await lockOrder(tx, target.orderId);
    const request = await approvalById(tx, requestId);
    if (request.executedAt || request.status !== 'approved' || request.revision !== revision) return;
    if (request.marketId !== order.marketId) throw err.conflict('approval_market_changed');
    requireCompletedUsd(order, request.action);
    const current = await refreshApprovalTerms(tx, order, request, await relatedRemediesMinor(tx, order.id), null, deps.clock.now());
    if (current.revision !== revision) return;
    const signatures = await signaturesAt(tx, requestId, revision);
    if (signatures.length !== current.requiredSlots.length || signatures.some(({ slot, role, decision }) =>
      decision !== 'approve' || !current.requiredSlots[slot]?.includes(role))) {
      throw err.conflict('approval_signatures_incomplete');
    }

    const now = deps.clock.now();
    if (current.action === 'manual_refund') {
      const capture = await lockRemedyCapture(tx, order);
      await allocateRemedyCash(tx, order, capture, { remedyKey: `manual-refund:${current.id}`, reason: 'manual_refund',
        amountMinor: current.amountMinor, now });
      await postJournal(tx, { economicEventKey: `remedy:${current.id}`, kind: 'platform_funded_remedy',
        sellerOrderId: order.id, currency: order.currency, now,
        postings: [
          { account: ACCOUNTS.platformRemedyExpense, amountMinor: current.amountMinor },
          { account: ACCOUNTS.refundObligation, amountMinor: -current.amountMinor },
        ] });
    } else {
      await postJournal(tx, { economicEventKey: `goodwill:${current.id}`, kind: 'goodwill_credit',
        sellerOrderId: order.id, currency: order.currency, now,
        postings: [
          { account: ACCOUNTS.platformRemedyExpense, amountMinor: current.amountMinor },
          { account: ACCOUNTS.customerCredit, ownerId: order.customerId, amountMinor: -current.amountMinor },
        ] });
      await tx.query(
        `INSERT INTO customer_credits (customer_id, market_id, seller_order_id, source_request_id, currency, amount_minor, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [order.customerId, order.marketId, order.id, current.id, order.currency, current.amountMinor, now],
      );
    }
    await tx.query('UPDATE approval_requests SET executed_at = $2 WHERE id = $1', [current.id, now]);
    await recordAudit(tx, { actorId: null, action: 'approval.executed', subjectType: 'seller_order',
      subjectId: order.id, marketId: order.marketId, after: { requestId, revision, action: current.action }, at: now });
  });
};
