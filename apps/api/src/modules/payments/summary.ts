import type { Queryable } from '../../db/pool';

export async function paymentSummary(db: Queryable, orderId: string, includeProviderRef = false) {
  const attempts = await db.query(
    `SELECT a.attempt_no AS "attemptNo", a.status, a.failure_code AS "failureCode",
       CASE WHEN $2 THEN a.provider_object_id ELSE NULL END AS "providerRef", a.amount_minor AS "amountMinor"
     FROM payment_attempts a JOIN seller_orders o ON o.id = a.seller_order_id AND o.currency = a.currency
     WHERE o.id = $1 ORDER BY a.attempt_no`, [orderId, includeProviderRef],
  );
  const refunds = await db.query(
    `SELECT rr.amount_minor AS "amountMinor", rr.amount_minor-rr.credit_minor AS "cardMinor", rr.credit_minor AS "creditMinor",
       CASE WHEN latest.status='settled' AND rr.settled_at IS NULL THEN 'processing' ELSE latest.status END AS status,
       rr.reason, rr.settled_at AS "settledAt"
     FROM refund_reservations rr JOIN seller_orders o ON o.id = rr.seller_order_id AND o.currency = rr.currency
     JOIN LATERAL (SELECT r.status, r.settled_at FROM refunds r WHERE r.reservation_id = rr.id
       ORDER BY r.attempt_no DESC LIMIT 1) latest ON true
     WHERE o.id = $1 ORDER BY rr.created_at, rr.id`, [orderId],
  );
  return { attempts: attempts.rows, refunds: refunds.rows.map(({ cardMinor, creditMinor, ...row }) =>
    creditMinor ? { ...row, cardMinor, creditMinor } : row) };
}
