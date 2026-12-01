import type { Tx } from '../../db/pool';
import { postProcessingFee } from '../ledger/postings';
import type { OrderRow } from '../orders/repo';

/** Preserve the first verified fee. Later observation corrections belong to reconciliation. */
export async function recordActualFee(tx: Tx, input: { order: OrderRow; attemptId: string; feeMinor: number; now: Date }): Promise<boolean> {
  if (!Number.isSafeInteger(input.feeMinor) || input.feeMinor < 0) throw new Error('invalid verified processing fee');
  const result = await tx.query(
    `UPDATE payment_attempts SET fee_minor = $2, updated_at = $3
     WHERE id = $1 AND seller_order_id = $4 AND status = 'succeeded' AND fee_minor IS NULL`,
    [input.attemptId, input.feeMinor, input.now, input.order.id],
  );
  if (!result.rowCount) return false;
  if (input.feeMinor > 0) await postProcessingFee(tx, input);
  return true;
}
