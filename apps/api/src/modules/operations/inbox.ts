import type { Tx } from '../../db/pool';
import { attemptForSupport, attemptsOf, locatedAttempts } from '../handoff/attempts';
import { photoCount } from '../handoff/handoff';
import { hasRole, lockActorAuthority, requireAnyRole, type Actor } from '../identity/actor';
import { withoutDropped } from '../orders/repo';
import { listExceptions } from '../reconciliation/reconcile';
import { reviewCheckoutAttention } from './checkout-recovery';
import { deadJobs, jobAdminRoles } from './jobs-admin';

const financeReviewRoles = ['OWN', 'FIN', 'LEAD'] as const;
const checkoutReviewRoles = ['OPS'] as const;
const handoffReviewRoles = ['SUP', 'LEAD'] as const;

/**
 * The open handoff reviews of one market, for the people who may approve one with a photo. It is a list of its own because the inbox below
 * also holds payments, refunds, jobs and approvals, which support does not see. The reason is left out: it is free text and may hold a code
 * or an address. Authority is read again at the end and kept until the transaction ends.
 */
export async function listHandoffReviews(tx: Tx, actor: Actor, marketId: string, serverNow: () => Date) {
  requireAnyRole(actor, handoffReviewRoles, marketId);
  const { rows: handoffReviews } = await tx.query<{ sellerOrderId: string; requestedAt: Date; photos: number }>(
    `SELECT r.seller_order_id AS "sellerOrderId", r.requested_at AS "requestedAt",
       ${photoCount('r.seller_order_id')} AS photos
     FROM handoff_review_requests r JOIN seller_orders o ON o.id = r.seller_order_id
     WHERE o.market_id = $1 AND o.status = 'confirmed' AND r.resolved_at IS NULL
     ORDER BY r.requested_at, r.seller_order_id LIMIT 100`, [marketId]);
  const latest = new Map((await attemptsOf(tx, handoffReviews.map((row) => row.sellerOrderId))).map((attempt) => [attempt.orderId, attempt]));
  const located = await locatedAttempts(tx, [...latest.values()]);
  requireAnyRole((await lockActorAuthority(tx, actor.personId, serverNow)).actor, handoffReviewRoles, marketId);
  const now = serverNow();
  return { handoffReviews: handoffReviews.map((row) => {
    const attempt = latest.get(row.sellerOrderId);
    return { ...row, ...(attempt ? { attempt: attemptForSupport(attempt, located, now) } : {}) };
  }) };
}

export async function reviewPaymentOperations(tx: Tx, actor: Actor, marketId: string, now: Date, view?: 'finance') {
  const requiredRoles = view === 'finance' ? financeReviewRoles : checkoutReviewRoles;
  requireAnyRole(actor, requiredRoles, marketId);
  const staleBefore = new Date(now.getTime() - 5 * 60_000);
  const checkoutVisible = hasRole(actor, 'OPS', marketId);
  const financeVisible = hasRole(actor, 'FIN', marketId);
  const checkoutAttention = checkoutVisible ? await reviewCheckoutAttention(tx, marketId) : [];
  const unresolvedPayments = (await tx.query(
    `SELECT a.id, a.seller_order_id AS "sellerOrderId", a.status, a.updated_at AS since, a.last_error AS "lastError"
     FROM payment_attempts a JOIN seller_orders o ON o.id = a.seller_order_id
     WHERE o.market_id = $1 AND a.status IN ('unknown', 'processing') AND a.updated_at < $2 ORDER BY a.updated_at, a.id LIMIT 100`,
    [marketId, staleBefore],
  )).rows;
  const refundsNeedingAttention = (await tx.query(
    `SELECT r.id, rr.seller_order_id AS "sellerOrderId", r.status, rr.amount_minor AS "amountMinor", r.updated_at AS since
     FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id JOIN seller_orders o ON o.id = rr.seller_order_id
     WHERE o.market_id = $1 AND NOT EXISTS (SELECT 1 FROM refunds next WHERE next.retry_of = r.id)
       AND ((r.status = 'failed' ${await withoutDropped(tx, 'rr.id')})
         OR (r.status IN ('due', 'processing') AND r.updated_at < $2))
     ORDER BY r.updated_at, r.id LIMIT 100`, [marketId, staleBefore],
  )).rows;
  const jobs = await deadJobs(tx, actor, marketId);
  const handoffReviews = (await tx.query(
    `SELECT r.seller_order_id AS "sellerOrderId", r.reason, r.requested_at AS "requestedAt"
     FROM handoff_review_requests r JOIN seller_orders o ON o.id = r.seller_order_id
     WHERE o.market_id = $1 AND o.status = 'confirmed' AND r.resolved_at IS NULL
     ORDER BY r.requested_at, r.seller_order_id LIMIT 100`, [marketId],
  )).rows;
  const pendingApprovals = (await tx.query(
    `SELECT r.id, r.action, r.subject_id AS "orderId", r.amount_minor AS "amountMinor", v.revision,
       v.aggregate_minor AS "aggregateMinor", v.terms_hash AS "termsHash", v.required_slots AS "requiredSlots", v.terms,
       r.created_at AS "createdAt"
     FROM approval_requests r JOIN approval_terms_revisions v ON v.request_id = r.id AND v.revision = r.current_revision
     WHERE r.market_id = $1 AND r.status = 'pending' ORDER BY r.created_at, r.id LIMIT 100`, [marketId],
  )).rows;
  const reconciliationExceptions = financeVisible
    ? await listExceptions(tx, actor, { marketId, status: 'open', includeUnattributed: hasRole(actor, 'FIN', null) }) : [];
  const body = { checkoutAttention, unresolvedPayments, refundsNeedingAttention, deadJobs: jobs, handoffReviews, pendingApprovals, reconciliationExceptions };
  return {
    body,
    authorize(currentActor: Actor) {
      requireAnyRole(currentActor, requiredRoles, marketId);
      if (checkoutVisible) requireAnyRole(currentActor, ['OPS'], marketId);
      if (financeVisible) requireAnyRole(currentActor, ['FIN'], marketId);
      if (jobs.some((job) => job.marketId === null)) requireAnyRole(currentActor, jobAdminRoles, null);
      if (reconciliationExceptions.some((item) => item.marketId === null)) requireAnyRole(currentActor, ['FIN'], null);
    },
  };
}
