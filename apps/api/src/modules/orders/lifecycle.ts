import { addMs, isOpen } from '@sah/domain';
import type { TxContext } from '../../http/command';
import { ORDER_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { settleOperation } from '../../platform/operations';
import { appendOutbox } from '../../platform/outbox';
import { releaseSlotHolds } from '../inventory/slots';
import { releaseReservations } from '../inventory/stock';
import { queuePaymentReconciliation } from '../payments/attempts';
import { unwindOrderCredit } from '../payments/tender';
import { cancelConfirmedDelivery } from './delivery';
import { responseDeadline } from './preorder';
import { lockAgreedQuote, lockOrder, makerPersonId, updateOrder, type OrderRow } from './repo';
import { assertNoFreeCancelDue } from './reschedule';

/** At the end of the buffer, route the request to the maker's manual queue (p.9 step 3). */
export const handleReleaseBuffer: JobHandler = async (job, deps, lease) => {
  const { orderId } = job.payload as { orderId: string };
  await lease.withLease(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const quoteStands = order.status !== 'held' || await lockAgreedQuote(tx, order);
    const now = deps.clock.now(); // A03: read the clock after the lock, never before waiting for it
    if (order.status !== 'held') return;
    if (isOpen(now, order.bufferEndsAt)) throw new RetryLater('buffer still open', order.bufferEndsAt.getTime() - now.getTime());
    if (!quoteStands) { // the maker replaced the quote during the buffer: the order ends here, unseen and uncharged (P03-05)
      await releaseAndClose({ tx, now }, order, { status: 'expired', reason: 'quote_changed', actorId: null });
      await notify(tx, { recipientId: order.customerId, eventKey: `order.expired:${order.id}`, kind: 'order.expired', payload: { orderId: order.id }, now });
      return;
    }
    let deadline = addMs(now, ORDER_POLICY.readyManualResponseMs);
    let paymentCutoff: Date | null = null;
    if (order.orderType === 'preorder') {
      // The maker has the policy's duration from this moment, when the request reaches them, but replies close a margin before
      // preparation must start. A late worker therefore gives the maker what time is left, and a request released once replies have
      // closed ends here, unseen and uncharged. Every number comes from the order's own schedule record, taken when it was admitted.
      const { rows: [terms] } = await tx.query<{ latestStart: string; responseMs: string; marginMs: string }>(
        `SELECT snapshot->>'latestPreparationStart' AS "latestStart", snapshot->>'manualResponseMs' AS "responseMs",
           snapshot->>'replyCloseMarginMs' AS "marginMs"
         FROM order_schedule_terms WHERE seller_order_id = $1`, [orderId],
      );
      const due = terms ? responseDeadline(now, new Date(terms.latestStart),
        { manualResponseMs: Number(terms.responseMs), replyCloseMarginMs: Number(terms.marginMs) }) : null;
      if (!due) {
        await releaseAndClose({ tx, now }, order, { status: 'expired', reason: 'preparation_window_closed', actorId: null });
        await notify(tx, { recipientId: order.customerId, eventKey: `order.expired:${order.id}`, kind: 'order.expired', payload: { orderId: order.id }, now });
        return;
      }
      deadline = due;
      paymentCutoff = new Date(terms.latestStart);
    }
    // Payment cutoff (decision A): the payment window of a dated order ends when preparation must start. Every payment step already
    // judges its window by this deadline under the order lock, before sending a charge and before fulfilling one.
    const updated = await updateOrder(tx, orderId, { status: 'maker_pending', response_deadline_at: deadline,
      ...(paymentCutoff ? { retry_deadline_at: paymentCutoff } : {}) });
    if (paymentCutoff) {
      await enqueueJob(tx, { kind: 'order.retry_expiry', operationKey: `order.retry_expiry:${orderId}:cutoff`, payload: { orderId }, dueAt: paymentCutoff, now });
    }
    await enqueueJob(tx, {
      kind: 'order.response_expiry', operationKey: `order.response_expiry:${orderId}`,
      payload: { orderId }, dueAt: deadline, now,
    });
    await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.request_released:${orderId}`, kind: 'order.request_released', payload: { orderId, responseDeadlineAt: deadline.toISOString() }, now });
    await appendOutbox(tx, { eventType: 'order.released_to_maker', aggregateType: 'seller_order', aggregateId: orderId, aggregateVersion: updated.version, marketId: order.marketId, payload: { responseDeadlineAt: deadline.toISOString() }, occurredAt: now });
  });
};

export async function releaseAndClose(ctx: Pick<TxContext, 'tx' | 'now'>, order: OrderRow, input: { status: 'canceled' | 'declined' | 'expired'; reason: string; actorId: string | null }): Promise<OrderRow> {
  await releaseReservations(ctx.tx, { sellerOrderId: order.id, reason: input.reason, now: ctx.now });
  await releaseSlotHolds(ctx.tx, { sellerOrderId: order.id, now: ctx.now });
  const updated = await updateOrder(ctx.tx, order.id, { status: input.status, cancel_reason: input.reason, terminal_at: ctx.now });
  await unwindOrderCredit(ctx.tx, updated, ctx.now);
  await appendOutbox(ctx.tx, { eventType: `order.${input.status}`, aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version, marketId: order.marketId, payload: { reason: input.reason }, occurredAt: ctx.now });
  await recordAudit(ctx.tx, { actorId: input.actorId, action: `order.${input.status}`, subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, reason: input.reason, at: ctx.now });
  return updated;
}

async function closeCustomerCancellation(ctx: Pick<TxContext, 'tx' | 'now'>, order: OrderRow, actorId: string | null) {
  const { tx, now } = ctx;
  if (order.status === 'accepted' && order.paymentOperationId) {
    await settleOperation(tx, { operationId: order.paymentOperationId, status: 'failed',
      result: { orderId: order.id, status: 'canceled' }, now });
  }
  const updated = await releaseAndClose(ctx, order, { status: 'canceled', reason: 'customer_free_cancel', actorId });
  if (order.status !== 'held') {
    await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.canceled_by_customer:${order.id}`,
      kind: 'order.canceled_by_customer', payload: { orderId: order.id }, now });
  }
  return updated;
}

/** The caller holds the order lock. O5 can leave a cancellation request ahead of its first attempt. */
export async function recoverUnsentCancellation(
  tx: TxContext['tx'], order: OrderRow, clock: () => Date, actorId: string | null = null,
): Promise<OrderRow | null> {
  if (order.status !== 'accepted' || !order.cancelRequestedAt || order.paymentStatus !== 'processing' || !order.paymentOperationId) return null;
  const result = await tx.query(
    `SELECT 1 FROM operations WHERE id = $1 AND subject_id = $2 AND kind = 'order.payment' AND status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM payment_attempts WHERE seller_order_id = $2)`,
    [order.paymentOperationId, order.id],
  );
  return result.rowCount ? closeCustomerCancellation({ tx, now: clock() }, order, actorId) : null;
}

/** Free until confirmation. An original attempt that may have reached the provider stays in reconciliation. */
export async function cancelByCustomer(ctx: TxContext, input: { orderId: string; expectedVersion: number }): Promise<OrderRow> {
  const { tx, actor } = ctx;
  const order = await lockOrder(tx, input.orderId);
  if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
  if (order.status === 'canceled') return order;
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  await assertNoFreeCancelDue(tx, order);
  if (order.status === 'confirmed' && order.method === 'delivery') return cancelConfirmedDelivery(ctx, order);
  if (order.status === 'confirmed' || order.status === 'completed') throw err.conflict('post_confirmation_cancel_not_enabled');
  if (order.status !== 'held' && order.status !== 'maker_pending' && order.status !== 'accepted') {
    throw err.conflict('order_closed', { status: order.status });
  }
  if (order.status === 'accepted') {
    if (order.cancelRequestedAt) return await recoverUnsentCancellation(tx, order, () => ctx.deps.clock.now(), actor.personId) ?? order;
    const { rows: [live] } = await tx.query<{
      id: string; dispatchedAt: Date | null; providerObjectId: string | null; status: string;
    }>(
      `SELECT id, dispatched_at AS "dispatchedAt", provider_object_id AS "providerObjectId", status FROM payment_attempts
       WHERE seller_order_id = $1 AND status IN ('processing', 'unknown', 'action_required') FOR UPDATE`, [order.id],
    );
    const now = ctx.deps.clock.now();
    if (live && (live.dispatchedAt || live.providerObjectId || live.status !== 'processing')) {
      const pending = await updateOrder(tx, order.id, { cancel_requested_at: now });
      await queuePaymentReconciliation(tx, live.id, now, true);
      await recordAudit(tx, { actorId: actor.personId, action: 'order.cancel_requested', subjectType: 'seller_order',
        subjectId: order.id, marketId: order.marketId, at: now });
      return pending;
    }
    if (live) await tx.query(
      "UPDATE payment_attempts SET status = 'suppressed', updated_at = $2, resolved_at = $2 WHERE id = $1", [live.id, now],
    );
  }
  return closeCustomerCancellation({ tx, now: ctx.deps.clock.now() }, order, actor.personId);
}
