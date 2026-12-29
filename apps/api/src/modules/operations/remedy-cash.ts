import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { safeMinor } from '../ledger/journals';
import type { OrderRow } from '../orders/repo';
import { requestRefund, reservedOn } from '../payments/refunds';

interface Capture {
  id: string;
  amountMinor: number;
}

/** Hold the order first and use the successful capture that funded this fulfillment. */
export async function lockRemedyCapture(tx: Tx, order: OrderRow): Promise<Capture> {
  const capture = await remedyCapture(tx, order, 'FOR UPDATE OF a');
  if (!capture) throw err.conflict('remedy_capture_unavailable');
  return capture;
}

/** The same payment without a lock, to show an amount, or for a caller that holds it already. Null when it is not exactly one. */
export async function remedyCapture(db: Queryable, order: OrderRow, lock: '' | 'FOR UPDATE OF a' = ''): Promise<Capture | null> {
  const { rows } = await db.query<Capture>(
    `SELECT a.id, a.amount_minor+coalesce(m.amount_minor,0) AS "amountMinor" FROM payment_attempts a
     LEFT JOIN mixed_order_credit m ON m.id=a.credit_reservation_id AND m.seller_order_id=a.seller_order_id
       AND m.mixed_account=a.provider_account AND a.provider='fake' AND a.environment='test'
     JOIN journals j ON j.economic_event_key = 'capture:' || a.id::text AND j.seller_order_id = a.seller_order_id
     JOIN payment_customers pc ON pc.provider = a.provider AND pc.customer_ref = a.customer_ref
     WHERE a.seller_order_id = $1 AND a.currency = $2 AND a.amount_minor+coalesce(m.amount_minor,0) = $3 AND pc.person_id = $4
       AND a.status = 'succeeded' AND a.provider_object_id IS NOT NULL AND j.kind = 'capture'
     ${lock}`, [order.id, order.currency, order.totalMinor, order.customerId],
  );
  return rows.length === 1 ? rows[0] : null;
}

/** Gross refundable obligation. Only requestRefund can allocate the processor
 * portion. Approvals and deterministic awards compete for the same balance. */
export async function remainingCash(tx: Queryable, order: OrderRow, capture: Capture,
  requests: 'none' | 'approved' | 'all' = 'none', excludeRequestId: string | null = null,
): Promise<number> {
  const { rows: [{ asked }] } = await tx.query<{ asked: string }>(
    `SELECT COALESCE(sum(amount_minor), 0)::text AS asked FROM approval_requests WHERE subject_id = $1 AND action = 'manual_refund'
        AND executed_at IS NULL AND $2::text <> 'none' AND ($3::uuid IS NULL OR id <> $3)
        AND (status = 'approved' OR ($2 = 'all' AND status = 'pending'))`,
    [order.id, requests, excludeRequestId],
  );
  return Math.max(0, capture.amountMinor - safeMinor(asked) - safeMinor((await reservedOn(tx, capture.id)).total));
}

export async function allocateRemedyCash(tx: Tx, order: OrderRow, capture: Capture, input: {
  remedyKey: string; reason: 'manual_refund' | 'missing_item'; amountMinor: number; now: Date;
}) {
  // Approved obligations count before execution. Undecided proposals can still be revised.
  const refundableMinor = await remainingCash(tx, order, capture, input.reason === 'missing_item' ? 'approved' : 'none');
  if (input.amountMinor > refundableMinor) throw err.conflict('exceeds_refundable', { refundableMinor });
  return requestRefund(tx, { ...input, sellerOrderId: order.id, attemptId: capture.id, currency: order.currency });
}
