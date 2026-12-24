import type { Queryable } from '../../db/pool';

export async function paymentSummary(db: Queryable, orderId: string, isCustomer = false) {
  // A return-capture pair never funded a maker sale. Showing just the return
  // would expose the buyer's card amount even without an explicit tender split.
  const attempts = await db.query(
    `SELECT a.attempt_no AS "attemptNo", a.status, a.failure_code AS "failureCode",
       CASE WHEN $2 THEN a.provider_object_id ELSE NULL END AS "providerRef",
       CASE WHEN $2 OR a.credit_reservation_id IS NULL THEN a.amount_minor ELSE o.total_minor END AS "amountMinor"
     FROM payment_attempts a JOIN seller_orders o ON o.id = a.seller_order_id AND o.currency = a.currency
     -- The extra payment of an agreed change is shown by its settlement, never as an attempt to pay for the order (P03-07).
     WHERE o.id = $1 AND to_jsonb(a)->>'revision_settlement_id' IS NULL AND ($2 OR NOT EXISTS (
       SELECT 1 FROM refund_reservations rr
       WHERE rr.payment_attempt_id = a.id AND rr.remedy_key = 'return-capture:' || a.id::text
     ))
     ORDER BY a.attempt_no`, [orderId, isCustomer],
  );
  const refunds = await db.query(
    `SELECT rr.amount_minor AS "amountMinor", rr.amount_minor-rr.credit_minor AS "cardMinor", rr.credit_minor AS "creditMinor",
       CASE WHEN latest.status='settled' AND rr.settled_at IS NULL THEN 'processing' ELSE latest.status END AS status,
       rr.reason, rr.settled_at AS "settledAt"
     FROM refund_reservations rr JOIN seller_orders o ON o.id = rr.seller_order_id AND o.currency = rr.currency
     JOIN LATERAL (SELECT r.status, r.settled_at FROM refunds r WHERE r.reservation_id = rr.id
       ORDER BY r.attempt_no DESC LIMIT 1) latest ON true
     WHERE o.id = $1 AND ($2 OR rr.remedy_key <> 'return-capture:' || rr.payment_attempt_id::text)
       AND NOT EXISTS (SELECT 1 FROM payment_attempts extra WHERE extra.id = rr.payment_attempt_id AND to_jsonb(extra)->>'revision_settlement_id' IS NOT NULL)
     ORDER BY rr.created_at, rr.id`, [orderId, isCustomer],
  );
  return { attempts: attempts.rows, refunds: refunds.rows.map(({ cardMinor, creditMinor, ...row }) =>
    isCustomer && creditMinor ? { ...row, cardMinor, creditMinor } : row) };
}
