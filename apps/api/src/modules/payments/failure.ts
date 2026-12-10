import { addMs, isOpen } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { enqueueJob } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { settleOperation } from '../../platform/operations';
import { releaseAndClose } from '../orders/lifecycle';
import { makerPersonId, updateOrder, type OrderRow } from '../orders/repo';
import type { AttemptRow } from './attempts';
import type { ChargeSnapshot } from './provider';

export function paymentWindowEnded(order: OrderRow, now: Date): boolean {
  return !!order.retryDeadlineAt && !isOpen(now, order.retryDeadlineAt);
}

/** The caller holds the order lock. Keep a dispatched attempt available for late-capture reconciliation. */
export async function expirePaymentWindow(tx: Tx, order: OrderRow, now: Date): Promise<void> {
  if (order.status !== 'accepted' || order.cancelRequestedAt || !paymentWindowEnded(order, now)) return;
  const reason = 'payment_retry_expired';
  if (order.paymentOperationId) {
    await tx.query(
      `UPDATE payment_attempts SET status = 'suppressed', updated_at = $3, resolved_at = $3
       WHERE seller_order_id = $1 AND operation_id = $2 AND status = 'processing'
       AND dispatched_at IS NULL AND provider_object_id IS NULL`,
      [order.id, order.paymentOperationId, now],
    );
    // F4 requires the platform's additive operations status migration before this worker is published.
    await tx.query(
      `UPDATE operations SET status = 'abandoned', result = $2, updated_at = $3
       WHERE id = $1 AND status = 'pending'`,
      [order.paymentOperationId, JSON.stringify({ orderId: order.id, status: 'canceled', code: reason }), now],
    );
  }
  await releaseAndClose({ tx, now }, order, { status: 'canceled', reason, actorId: null });
  await notify(tx, { recipientId: order.customerId, eventKey: `payment.retry_expired:${order.id}`,
    kind: 'payment.retry_expired', payload: { orderId: order.id }, now });
}

async function scheduleWindowExpiry(tx: Tx, orderId: string, attemptNo: number, step: 'retry' | 'action', until: Date, now: Date) {
  await enqueueJob(tx, { kind: 'order.retry_expiry', operationKey: `order.${step}_expiry:${orderId}:${attemptNo}`,
    payload: { orderId }, dueAt: until, now });
}

/** A verified failure preserves the first attempt and opens one retry window while the hold is live. */
export async function onDefiniteFailure(
  tx: Tx, order: OrderRow, attempt: AttemptRow,
  failure: Pick<ChargeSnapshot, 'status' | 'failureCode'>, now: Date,
): Promise<string> {
  const failureCode = failure.status === 'canceled' ? 'payment_canceled' : failure.failureCode ?? 'payment_failed';
  await tx.query(
    "UPDATE payment_attempts SET status = 'definite_failure', failure_code = $2, resolved_at = $3, updated_at = $3 WHERE id = $1",
    [attempt.id, failureCode, now],
  );
  let result: Record<string, unknown> = { status: order.status };
  if (order.paymentOperationId === attempt.operationId && order.status === 'accepted') {
    const cancelReason = order.cancelRequestedAt ? 'customer_free_cancel'
      : attempt.attemptNo > PAYMENT_POLICY.maxRetries ? 'payment_failed' : null;
    const expired = !order.cancelRequestedAt && paymentWindowEnded(order, now);
    // Bank cancellation/failure belongs to the already-open action window. Never
    // give that attempt more time merely because its verified outcome arrived later.
    const retryUntil = !cancelReason && !expired
      ? order.retryDeadlineAt ?? addMs(now, PAYMENT_POLICY.retryWindowMs) : null;
    const failed = await updateOrder(tx, order.id, { payment_status: 'definite_failure',
      ...(retryUntil ? { retry_deadline_at: retryUntil } : {}) });
    await recordAudit(tx, { actorId: null, action: 'payment.failed', subjectType: 'seller_order',
      subjectId: order.id, marketId: order.marketId, reason: failureCode, at: now });
    if (expired) {
      await expirePaymentWindow(tx, failed, now);
      result = { status: 'canceled' };
    } else if (cancelReason) {
      await releaseAndClose({ tx, now }, failed, { status: 'canceled', reason: cancelReason, actorId: null });
      result = { status: 'canceled' };
      if (cancelReason === 'payment_failed') {
        await notify(tx, { recipientId: order.customerId, eventKey: `payment.failed_final:${order.id}`,
          kind: 'payment.failed_final', payload: { orderId: order.id }, now });
        await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.payment_failed:${order.id}`,
          kind: 'order.payment_failed', payload: { orderId: order.id }, now });
      }
    } else if (retryUntil) {
      await scheduleWindowExpiry(tx, order.id, attempt.attemptNo, 'retry', retryUntil, now);
      await notify(tx, { recipientId: order.customerId, eventKey: `payment.failed:${attempt.id}`,
        kind: 'payment.failed_retry_available', payload: { orderId: order.id, retryUntil: retryUntil.toISOString() }, now });
      result = { status: 'retry_available', retryUntil: retryUntil.toISOString() };
    }
  } else if (order.status === 'canceled' && order.paymentOperationId === attempt.operationId
      && order.cancelReason === 'payment_retry_expired') {
    await updateOrder(tx, order.id, { payment_status: 'definite_failure' });
  }
  if (attempt.operationId) await settleOperation(tx, { operationId: attempt.operationId, status: 'failed',
    result: { orderId: order.id, code: failureCode, ...result }, now });
  return 'failed';
}

/** Keep the same attempt and deadline when a retry requires a bank step. */
export async function onActionRequired(tx: Tx, order: OrderRow, attempt: AttemptRow, now: Date): Promise<string> {
  if (attempt.status !== 'action_required') {
    await tx.query(
      "UPDATE payment_attempts SET status = 'action_required', failure_code = 'authentication_required', updated_at = $2 WHERE id = $1",
      [attempt.id, now],
    );
  }
  if (order.status !== 'accepted' || order.paymentOperationId !== attempt.operationId || order.cancelRequestedAt) return 'action_required';
  if (paymentWindowEnded(order, now)) {
    await expirePaymentWindow(tx, order, now);
    return 'action_required';
  }
  if (order.paymentStatus === 'action_required' && order.retryDeadlineAt) return 'action_required';

  const until = order.retryDeadlineAt ?? addMs(now, PAYMENT_POLICY.retryWindowMs);
  await updateOrder(tx, order.id, { payment_status: 'action_required', retry_deadline_at: until });
  if (!order.retryDeadlineAt) await scheduleWindowExpiry(tx, order.id, attempt.attemptNo, 'action', until, now);
  await notify(tx, { recipientId: order.customerId, eventKey: `payment.action_required:${attempt.id}`,
    kind: 'payment.action_required', payload: { orderId: order.id, until: until.toISOString() }, now });
  return 'action_required';
}
