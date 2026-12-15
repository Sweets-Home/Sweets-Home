import type { Queryable } from '../../db/pool';
import { requireAnyRole, type Actor } from '../identity/actor';
import { ACCOUNTS } from '../ledger/journals';
import { getOrder } from '../orders/repo';
import { currentObservationSelect } from './observations';

export async function moneyTrail(db: Queryable, actor: Actor, orderId: string) {
  const order = await getOrder(db, orderId);
  requireAnyRole(actor, ['OWN', 'FIN', 'OPS'], order.marketId);

  const charges = (await db.query(
    `SELECT a.id AS "attemptId", a.attempt_no AS "attemptNo", a.provider, a.provider_account AS account, a.environment,
       a.provider_object_id AS "providerObjectId", a.amount_minor AS "amountMinor", a.currency,
       a.fee_minor AS "originalFeeMinor",
       (a.fee_minor + COALESCE((SELECT sum(p.amount_minor) FROM reconciliation_exceptions e
         JOIN postings p ON p.journal_id = e.correction_journal_id WHERE e.payment_attempt_id = a.id AND p.account = $2), 0))::bigint AS "feeMinor",
       a.status
     FROM payment_attempts a WHERE a.seller_order_id = $1 ORDER BY a.attempt_no`,
    [orderId, ACCOUNTS.processingExpense],
  )).rows;
  const refunds = (await db.query(
    `SELECT r.id AS "refundId", rr.id AS "reservationId", rr.payment_attempt_id AS "chargeAttemptId", r.retry_of AS "retryOf",
       r.attempt_no AS "attemptNo", r.provider, r.provider_account AS account, r.environment, r.provider_object_id AS "providerRefundId",
       rr.amount_minor-rr.credit_minor AS "amountMinor", rr.credit_minor AS "creditMinor",
       rr.amount_minor AS "obligationMinor", rr.currency, r.status, rr.reason
     FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id
     WHERE rr.seller_order_id = $1 ORDER BY rr.created_at, rr.id, r.attempt_no`, [orderId],
  )).rows;
  const providerTransactions = (await db.query(
    `${currentObservationSelect}
     LEFT JOIN payment_attempts a ON a.id = m.payment_attempt_id AND a.provider = m.provider AND a.provider_account = m.provider_account
       AND a.environment = m.environment AND a.currency = m.currency AND a.provider_object_id = o.object_id AND o.kind = 'charge'
     LEFT JOIN refunds r ON r.id = m.refund_attempt_id AND r.provider = m.provider AND r.provider_account = m.provider_account
       AND r.environment = m.environment AND r.provider_object_id = o.object_id AND o.kind = 'refund'
     LEFT JOIN refund_reservations rr ON rr.id = r.reservation_id AND rr.currency = m.currency
     WHERE a.seller_order_id = $1 OR rr.seller_order_id = $1
     ORDER BY o.provider_created_at, m.provider, m.provider_account, m.environment, m.currency, m.transaction_id`, [orderId],
  )).rows;
  const journals = (await db.query(
    `SELECT j.id AS "journalId", j.kind, j.economic_event_key AS "economicEventKey", j.provider_ref AS "providerRef",
       j.currency, j.memo, j.posted_at AS "postedAt", COALESCE((
         SELECT json_agg(json_build_object('account', p.account, 'ownerId', p.owner_id, 'amountMinor', p.amount_minor)
           ORDER BY p.account, p.owner_id, p.amount_minor, p.id)
         FROM postings p WHERE p.journal_id = j.id
       ), '[]'::json) AS postings
     FROM journals j WHERE j.seller_order_id = $1 ORDER BY j.posted_at, j.id`, [orderId],
  )).rows;
  const makerPayable = (await db.query(
    `SELECT maker_id AS "makerId", currency, status, amount_minor AS "amountMinor", eligible_at AS "eligibleAt",
       earned_at AS "earnedAt", reversed_at AS "reversedAt" FROM payables WHERE seller_order_id = $1`, [orderId],
  )).rows[0] ?? null;
  const adjustments = (await db.query(
    `SELECT id, journal_id AS "journalId", currency, amount_minor AS "amountMinor", reason, created_at AS "createdAt"
     FROM maker_adjustments WHERE seller_order_id = $1 ORDER BY created_at, id`, [orderId],
  )).rows;
  const reconciliationRuns = (await db.query(
    `SELECT r.id AS "runId", r.local_date::text AS "localDate", r.finished_at AS "finishedAt",
       r.provider, r.provider_account AS account, r.environment,
       json_agg(json_build_object('observationId', o.id, 'transactionId', m.transaction_id, 'kind', o.kind,
         'currency', m.currency, 'outcome', x.outcome, 'matchedAt', x.matched_at) ORDER BY m.currency, m.transaction_id) AS matches
     FROM reconciliation_matches x JOIN reconciliation_runs r ON r.id = x.run_id
     JOIN provider_balance_movements m ON m.id = x.movement_id AND m.provider = r.provider
       AND m.provider_account = r.provider_account AND m.environment = r.environment
     JOIN provider_balance_observations o ON o.movement_id = m.id AND o.id = x.observation_id
     WHERE x.seller_order_id = $1 AND r.market_id = $2 GROUP BY r.id ORDER BY r.finished_at, r.id`, [orderId, order.marketId],
  )).rows;
  const openExceptions = (await db.query(
    `SELECT id, kind, status FROM reconciliation_exceptions
     WHERE status = 'open' AND seller_order_id = $1 AND market_id = $2 ORDER BY opened_at, id`, [orderId, order.marketId],
  )).rows;
  return {
    orderId, marketId: order.marketId, status: order.status, totalMinor: order.totalMinor,
    charges, refunds: refunds.map(({ creditMinor, obligationMinor, ...row }) =>
      creditMinor ? { ...row, creditMinor, obligationMinor } : row),
    providerTransactions, journals, makerPayable, adjustments, reconciliationRuns, openExceptions,
  };
}
