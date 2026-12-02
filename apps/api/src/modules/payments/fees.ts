import type { Tx } from '../../db/pool';
import { ACCOUNTS, safeMinor } from '../ledger/journals';
import { chargeMakerProcessorCost, postProcessingFee } from '../ledger/postings';
import type { OrderRow } from '../orders/repo';

/** Effective recognized fee under the order and attempt locks, including reviewed append-only corrections. */
export async function effectiveProcessingFee(tx: Tx, attempt: { id: string; feeMinor: number | null }): Promise<number | null> {
  if (attempt.feeMinor === null) return null;
  const { rows: [row] } = await tx.query<{ correction: string }>(
    `SELECT COALESCE(sum(p.amount_minor), 0)::text AS correction
     FROM reconciliation_exceptions e JOIN postings p ON p.journal_id = e.correction_journal_id
     WHERE e.payment_attempt_id = $1 AND p.account = $2`, [attempt.id, ACCOUNTS.processingExpense],
  );
  return safeMinor(BigInt(attempt.feeMinor) + BigInt(row.correction));
}

export async function hasFulfillmentCapture(tx: Tx, orderId: string, attemptId: string) {
  const result = await tx.query(
    "SELECT 1 FROM journals WHERE economic_event_key = $1 AND seller_order_id = $2 AND kind = 'capture'",
    [`capture:${attemptId}`, orderId],
  );
  return result.rowCount === 1;
}

/** Preserve the first verified fee. The caller holds the order and attempt locks. */
export async function recordActualFee(tx: Tx, input: { order: OrderRow; attemptId: string; feeMinor: number; now: Date }): Promise<boolean> {
  if (!Number.isSafeInteger(input.feeMinor) || input.feeMinor < 0) throw new Error('invalid verified processing fee');
  const result = await tx.query(
    `UPDATE payment_attempts SET fee_minor = $2, updated_at = $3
     WHERE id = $1 AND seller_order_id = $4 AND status = 'succeeded' AND fee_minor IS NULL`,
    [input.attemptId, input.feeMinor, input.now, input.order.id],
  );
  if (!result.rowCount) return false;
  if (input.feeMinor === 0) return true;
  await postProcessingFee(tx, input);
  const { order } = input;
  if (order.status === 'canceled' && order.cancelReason === 'maker_canceled'
    && await hasFulfillmentCapture(tx, order.id, input.attemptId)) {
    await chargeMakerProcessorCost(tx, input);
  }
  return true;
}
