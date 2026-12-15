import { z } from 'zod';
import type { Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import type { Clock } from '../../platform/clock';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { createOperation } from '../../platform/operations';
import { requireSandbox } from '../operations/credit/scope';
import { lockOrder, makerPersonId, updateOrder, type OrderRow } from '../orders/repo';
import { getActionAttempt, ownedPaymentMethod, providerMatches, type AttemptRow } from './attempts';
import { expirePaymentWindow, paymentWindowEnded } from './failure';
import type { PaymentProvider } from './provider';
import { matchesTender } from './tender';

export async function retryPayment(ctx: TxContext, input: { orderId: string; paymentMethodRef?: string }): Promise<{ order: OrderRow; operationId: string }> {
  const { tx, actor, deps } = ctx;
  const order = await lockOrder(tx, input.orderId);
  const now = deps.clock.now();
  if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
  const unavailable = () => err.conflict('retry_not_available', { status: order.status, paymentStatus: order.paymentStatus });
  if (order.status !== 'accepted' || order.cancelRequestedAt) throw unavailable();
  if (paymentWindowEnded(order, now)) throw err.gone('retry_window_expired', { retryDeadlineAt: order.retryDeadlineAt });
  if (['processing', 'unknown', 'action_required'].includes(order.paymentStatus)) throw err.conflict('attempt_in_progress');
  if (order.paymentStatus !== 'definite_failure' || !order.retryDeadlineAt) throw unavailable();

  const { rows: [last] } = await tx.query<Pick<AttemptRow,
    'id' | 'attemptNo' | 'operationId' | 'status' | 'paymentMethodRef' | 'creditReservationId' | 'account'>>(
    `SELECT id, attempt_no AS "attemptNo", operation_id AS "operationId", status, payment_method_ref AS "paymentMethodRef",
       credit_reservation_id AS "creditReservationId", provider_account AS account
     FROM payment_attempts WHERE seller_order_id = $1 ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE`, [order.id],
  );
  if (!last || last.status !== 'definite_failure' || last.operationId !== order.paymentOperationId) throw unavailable();
  if (last.creditReservationId) {
    requireSandbox(deps);
    if (last.account !== deps.payments.account) throw unavailable();
  }
  if (last.attemptNo > PAYMENT_POLICY.maxRetries) throw err.conflict('retry_limit_reached');
  const method = await ownedPaymentMethod(tx, order, deps.payments.name, input.paymentMethodRef ?? last.paymentMethodRef);
  if (!method) throw err.invalid('payment_method_not_owned');
  const maker = await makerPersonId(tx, order.makerId);
  // The local reads may have waited after the first eligibility check.
  const requestedAt = deps.clock.now();
  if (paymentWindowEnded(order, requestedAt)) throw err.gone('retry_window_expired', { retryDeadlineAt: order.retryDeadlineAt });
  const operationId = await createOperation(tx, { kind: 'order.payment', subjectId: order.id,
    visibleTo: [order.customerId, maker], now: requestedAt });
  const updated = await updateOrder(tx, order.id, { payment_status: 'processing', payment_operation_id: operationId });
  const attemptNo = last.attemptNo + 1;
  await enqueueJob(tx, { kind: 'payment.start', operationKey: `payment.start:${order.id}:${attemptNo}`,
    payload: { orderId: order.id, attemptNo, operationId, predecessorId: last.id, paymentMethodRef: method.paymentMethodRef },
    dueAt: requestedAt, now: requestedAt });
  await recordAudit(tx, { actorId: actor.personId, action: 'payment.retry_requested', subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId, after: { attemptNo }, at: requestedAt });
  return { order: updated, operationId };
}

export const handleRetryExpiry: JobHandler = async (job, deps, lease) => {
  const orderId = z.uuid().parse(job.payload.orderId);
  await lease.withLease(async tx => {
    const order = await lockOrder(tx, orderId);
    const now = deps.clock.now();
    if (order.status !== 'accepted' || order.cancelRequestedAt || order.paymentStatus === 'succeeded' || !order.retryDeadlineAt) return;
    if (!paymentWindowEnded(order, now)) {
      throw new RetryLater('payment window still open', order.retryDeadlineAt.getTime() - now.getTime());
    }
    await expirePaymentWindow(tx, order, now);
  });
};

export async function paymentActionFor(
  tx: Tx, input: { orderId: string; personId: string; clock: Clock; provider: PaymentProvider },
): Promise<{ attempt: AttemptRow & { providerObjectId: string }; until: Date }> {
  const order = await lockOrder(tx, input.orderId);
  if (order.customerId !== input.personId) throw err.notFound('order_not_found');
  if (order.status !== 'accepted' || order.cancelRequestedAt || order.paymentStatus !== 'action_required'
      || !order.retryDeadlineAt || !order.paymentOperationId) throw err.conflict('payment_action_unavailable');
  const attempt = await getActionAttempt(tx, order.id, order.paymentOperationId);
  if (!attempt?.providerObjectId || !providerMatches(attempt, input.provider)
      || !await matchesTender(tx, order, attempt) || paymentWindowEnded(order, input.clock.now())) {
    throw err.conflict('payment_action_unavailable');
  }
  return { attempt: { ...attempt, providerObjectId: attempt.providerObjectId }, until: order.retryDeadlineAt };
}

/** Nudge the existing intent once while its ordinary reconciliation stays scheduled. */
export async function nudgePaymentAction(ctx: TxContext, orderId: string): Promise<{ operationId: string | null }> {
  const { tx, actor, deps } = ctx;
  const { attempt } = await paymentActionFor(tx, { orderId, personId: actor.personId, clock: deps.clock, provider: deps.payments });
  const now = deps.clock.now();
  // Insertion avoids locking the ordinary job row under the order lock (its worker takes the opposite order).
  await enqueueJob(tx, { kind: 'payment.reconcile', operationKey: `payment.action_complete:${attempt.id}`, payload: { attemptId: attempt.id },
    dueAt: now, now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
  return { operationId: attempt.operationId };
}
