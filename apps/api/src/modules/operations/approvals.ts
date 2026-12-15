import type { Queryable, Tx } from '../../db/pool';
import { ok, created } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, type JobHandler } from '../../platform/jobs';
import { hasRole, type Actor } from '../identity/actor';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { lockOrder, type OrderRow } from '../orders/repo';
import { uuid } from '../orders/validation';
import {
  advanceApprovalRevision, approvalById, approvalTerms, insertTerms, refreshApprovalTerms, refreshApprovalsAtAggregate,
  allRelatedRemediesMinor, type ApprovalRequest, type RemedyAction,
} from './approval-terms';
import { lockSigningGrants, selectSigningGrant, signaturesAreCurrent, signaturesAt } from './approval-signatures';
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

/** Receipt validation runs after the command write. Only still-current unexecuted requests depend on all signers. */
export async function verifyDecisionReceipt(
  tx: Tx, personId: string, marketId: string, requestId: string, termsHash: string, authorize: AuthorizeStaff,
) {
  const { rows: [terms] } = await tx.query<{ revision: number; unexecuted: boolean }>(
    `SELECT v.revision, (r.current_revision = v.revision AND r.executed_at IS NULL AND r.status IN ('pending', 'approved')) AS unexecuted
     FROM approval_terms_revisions v JOIN approval_requests r ON r.id = v.request_id
     WHERE r.id = $1 AND v.terms_hash = $2`, [requestId, termsHash],
  );
  if (!terms) throw err.notFound('approval_not_found');
  const signatures = await signaturesAt(tx, requestId, terms.revision);
  const own = signatures.find(({ personId: signer }) => signer === personId);
  if (!own) throw err.forbidden('missing_grant');
  const grants = await lockSigningGrants(tx, terms.unexecuted ? signatures : [own]);
  const permission = await authorize();
  requireApprovalScope(permission.actor, marketId);
  if (!signaturesAreCurrent([own], grants, marketId, permission.now)) throw err.forbidden('missing_grant');
  if (terms.unexecuted && !signaturesAreCurrent(signatures, grants, marketId, permission.now)) {
    throw err.conflict('approval_signatures_changed');
  }
  return permission;
}

function changedTerms(request: ApprovalRequest) {
  // A committed denial retains this exact response under the original idempotency key.
  return { statusCode: 409, body: { error: { code: 'terms_changed', messageKey: 'errors.terms_changed',
    revision: request.revision, termsHash: request.termsHash, aggregateMinor: request.aggregateMinor,
    requiredSlots: request.requiredSlots, terms: request.terms } } };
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
  const aggregateMinor = (await allRelatedRemediesMinor(tx, order.id)) + input.amountMinor;
  const terms = approvalTerms(order, input, aggregateMinor, 1);
  const { now } = await authorize();
  const { rows: [{ id }] } = await tx.query<{ id: string }>(
    `INSERT INTO approval_requests (action, market_id, subject_id, amount_minor, currency, reason, proposed_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [input.action, order.marketId, order.id, input.amountMinor, order.currency, input.reason, actor.personId, now],
  );
  await insertTerms(tx, id, terms, now);
  await refreshApprovalsAtAggregate(tx, order, aggregateMinor, actor.personId, now);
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
  const aggregateMinor = await allRelatedRemediesMinor(tx, order.id);
  const { actor, now } = await authorize();
  const current = await refreshApprovalTerms(tx, order, request, aggregateMinor, actor.personId, now);
  const signatures = await signaturesAt(tx, current.id, current.revision);
  const originalGrants = await lockSigningGrants(tx, signatures);
  let permission = await authorize();
  const invalidate = async (at: Date) => changedTerms(await advanceApprovalRevision(
    tx, order, current, aggregateMinor, actor.personId, at, 'signing_grant_invalidated',
  ));
  if (!signaturesAreCurrent(signatures, originalGrants, order.marketId, permission.now)) return invalidate(permission.now);
  if (input.termsHash !== current.termsHash) return changedTerms(current);
  if (current.status !== 'pending') throw err.conflict('approval_closed', { status: current.status });
  if (signatures.some((signature) => signature.personId === permission.actor.personId)) throw err.conflict('same_person_already_approved');
  const filled = new Set(signatures.map(({ slot }) => slot));
  const slot = current.requiredSlots.findIndex((roles, index) =>
    !filled.has(index) && roles.some((role) => hasRole(permission.actor, role, order.marketId)));
  if (slot < 0) throw err.forbidden('no_eligible_approval_slot');

  const filledSlots = filled.size + 1;
  const status = input.decision === 'reject' ? 'rejected' : filledSlots === current.requiredSlots.length ? 'approved' : 'pending';
  let refundableMinor: number | null = null;
  if (status === 'approved' && current.action === 'manual_refund') {
    const capture = await lockRemedyCapture(tx, order);
    refundableMinor = await remainingCash(tx, order, capture, 'approved', current.id);
    permission = await authorize();
    if (!signaturesAreCurrent(signatures, originalGrants, order.marketId, permission.now)) return invalidate(permission.now);
  }
  const grant = selectSigningGrant(permission.actor, current.requiredSlots[slot], order.marketId);
  if (refundableMinor !== null && current.amountMinor > refundableMinor) throw err.conflict('exceeds_refundable', { refundableMinor });
  await tx.query(
    `INSERT INTO approval_decisions (request_id, revision, person_id, slot_index, role, decision,
       grant_id, grant_market_id, grant_expires_at, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [current.id, current.revision, actor.personId, slot, grant.role, input.decision,
      grant.id, grant.marketId, grant.expiresAt, permission.now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: `approval.${input.decision}`, subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId,
    after: { requestId: current.id, revision: current.revision, slot, role: grant.role, grantId: grant.id }, at: permission.now });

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
    await refreshApprovalsAtAggregate(tx, order, aggregateMinor - current.amountMinor, actor.personId, permission.now);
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
    const current = await refreshApprovalTerms(tx, order, request, await allRelatedRemediesMinor(tx, order.id), null, deps.clock.now());
    if (current.revision !== revision) return;
    const signatures = await signaturesAt(tx, requestId, revision);
    if (signatures.length !== current.requiredSlots.length || signatures.some(({ slot, role, decision }) =>
      decision !== 'approve' || !current.requiredSlots[slot]?.includes(role))) {
      throw err.conflict('approval_signatures_incomplete');
    }
    const grants = await lockSigningGrants(tx, signatures);
    const invalid = async (at: Date) => {
      if (signaturesAreCurrent(signatures, grants, order.marketId, at)) return false;
      await advanceApprovalRevision(tx, order, current, current.aggregateMinor, null, at, 'signing_grant_invalidated');
      return true;
    };
    if (await invalid(deps.clock.now())) return;

    const capture = current.action === 'manual_refund' ? await lockRemedyCapture(tx, order) : null;
    const refundableMinor = capture ? await remainingCash(tx, order, capture, 'approved', current.id) : null;
    const now = deps.clock.now();
    if (await invalid(now)) return;
    if (refundableMinor !== null && current.amountMinor > refundableMinor) throw err.conflict('exceeds_refundable', { refundableMinor });

    // The job lease, order, capture and signing grants are already locked in this transaction.
    await tx.query('SAVEPOINT approval_execution_effects');
    if (capture) {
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
    const checkedAt = deps.clock.now();
    if (!signaturesAreCurrent(signatures, grants, order.marketId, checkedAt)) {
      // Discard only the effects and reopen under the same lease, including on the final allowed claim.
      await tx.query('ROLLBACK TO SAVEPOINT approval_execution_effects');
      await advanceApprovalRevision(tx, order, current, current.aggregateMinor, null, checkedAt, 'signing_grant_invalidated');
    }
  });
};
