import type { Tx } from '../../db/pool';
import type { Clock } from '../../platform/clock';
import { recordAudit } from '../../platform/audit';
import { notify } from '../../platform/notifications';
import { settleOperation } from '../../platform/operations';
import { releaseAndClose } from '../orders/lifecycle';
import { updateOrder, type OrderRow } from '../orders/repo';
import type { AttemptRow } from './attempts';
import type { ChargeSnapshot } from './provider';

export async function onDefiniteFailure(
  tx: Tx, _deps: { clock: Clock }, order: OrderRow, attempt: AttemptRow,
  failure: Pick<ChargeSnapshot, 'status' | 'failureCode'>, now: Date,
): Promise<string> {
  const failureCode = failure.status === 'canceled' ? 'payment_canceled' : failure.failureCode ?? 'payment_failed';
  await tx.query(
    "UPDATE payment_attempts SET status = 'definite_failure', failure_code = $2, resolved_at = $3, updated_at = $3 WHERE id = $1",
    [attempt.id, failureCode, now],
  );
  let status = order.status;
  if (order.status === 'accepted' && order.paymentOperationId === attempt.operationId) {
    const failed = await updateOrder(tx, order.id, { payment_status: 'definite_failure' });
    if (order.cancelRequestedAt || failure.status === 'canceled') {
      await releaseAndClose({ tx, now }, failed, {
        status: 'canceled', reason: order.cancelRequestedAt ? 'customer_free_cancel' : failureCode, actorId: null,
      });
      status = 'canceled';
    }
    await recordAudit(tx, { actorId: null, action: 'payment.failed', subjectType: 'seller_order',
      subjectId: order.id, marketId: order.marketId, reason: failureCode, at: now });
    await notify(tx, { recipientId: order.customerId, eventKey: `payment.failed:${attempt.id}`,
      kind: 'payment.failed', payload: { orderId: order.id }, now });
  }
  if (attempt.operationId) await settleOperation(tx, { operationId: attempt.operationId, status: 'failed',
    result: { orderId: order.id, status, code: failureCode }, now });
  return 'failed';
}

export async function onActionRequired(
  tx: Tx, _deps: { clock: Clock }, order: OrderRow, attempt: AttemptRow, now: Date,
): Promise<string> {
  await tx.query(
    "UPDATE payment_attempts SET status = 'action_required', failure_code = 'authentication_required', updated_at = $2 WHERE id = $1",
    [attempt.id, now],
  );
  if (order.status === 'accepted' && !order.cancelRequestedAt && order.paymentOperationId === attempt.operationId) {
    await updateOrder(tx, order.id, { payment_status: 'action_required' });
  }
  // The client action route and verification window belong to F4. No secret is persisted.
  return 'action_required';
}
