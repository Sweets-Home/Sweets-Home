import { addMs } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { PAYABLE_POLICY } from '../../policy';
import type { OrderRow } from '../orders/repo';

export async function createPendingPayable(tx: Tx, { order, now }: { order: OrderRow; now: Date }): Promise<boolean> {
  const result = await tx.query(
    `INSERT INTO payables (seller_order_id, maker_id, currency, amount_minor, status, created_at)
     VALUES ($1, $2, $3, $4, 'pending', $5) ON CONFLICT (seller_order_id) DO NOTHING`,
    [order.id, order.makerId, order.currency, order.makerPayableMinor, now],
  );
  return result.rowCount === 1;
}

/** Verified handoff starts the 48-hour eligibility clock (DL-10). */
export async function markPayableEarned(tx: Tx, { sellerOrderId, now }: { sellerOrderId: string; now: Date }): Promise<boolean> {
  const result = await tx.query(
    `UPDATE payables SET status = 'earned', earned_at = $2, eligible_at = $3
     WHERE seller_order_id = $1 AND status = 'pending'`,
    [sellerOrderId, now, addMs(now, PAYABLE_POLICY.eligibilityMs)],
  );
  return result.rowCount === 1;
}

export async function reversePayable(tx: Tx, { sellerOrderId, now }: { sellerOrderId: string; now: Date }): Promise<boolean> {
  const result = await tx.query(
    `UPDATE payables SET status = 'reversed', reversed_at = $2
     WHERE seller_order_id = $1 AND status IN ('pending', 'earned')`,
    [sellerOrderId, now],
  );
  return result.rowCount === 1;
}
