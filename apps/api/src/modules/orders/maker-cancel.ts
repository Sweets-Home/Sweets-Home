import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { recordDisposition } from '../inventory/stock';
import { reversePayable } from '../ledger/payables';
import { chargeMakerProcessorCost, postMakerCancelReversal } from '../ledger/postings';
import { effectiveProcessingFee } from '../payments/fees';
import { requestRefund } from '../payments/refunds';
import { coverReduction } from '../payments/revision-settlement';
import { requireMakerOrderAccess } from './maker-actions';
import { lockOrder, updateOrder, type OrderRow } from './repo';

export async function cancelByMaker(ctx: TxContext, input: {
  orderId: string; expectedVersion: number; reason: string; disposition: 'return_to_stock' | 'waste';
}): Promise<OrderRow> {
  const { tx, actor } = ctx;
  const order = await lockOrder(tx, input.orderId);
  await requireMakerOrderAccess(tx, actor.personId, order, 'share');
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (order.status !== 'confirmed' || order.paymentStatus !== 'succeeded') {
    throw err.conflict('maker_cancel_not_available', { status: order.status });
  }
  // Late captures that were returned never funded fulfillment or the existing maker payable.
  const { rows: captures } = await tx.query<{ id: string; feeMinor: number | null }>(
    `SELECT a.id, a.fee_minor AS "feeMinor" FROM payment_attempts a
     LEFT JOIN mixed_order_credit m ON m.id=a.credit_reservation_id AND m.seller_order_id=a.seller_order_id
       AND m.mixed_account=a.provider_account AND a.provider='fake' AND a.environment='test'
     JOIN journals j ON j.economic_event_key = 'capture:' || a.id::text AND j.seller_order_id = a.seller_order_id
     WHERE a.seller_order_id = $1 AND a.status = 'succeeded' AND j.kind = 'capture'
       AND a.amount_minor+coalesce(m.amount_minor,0) = $2 AND a.currency = $3 AND a.provider_object_id IS NOT NULL
     FOR UPDATE OF a`, [order.id, order.totalMinor, order.currency],
  );
  if (captures.length !== 1) throw err.conflict('maker_cancel_capture_unavailable');
  const [capture] = captures;
  const feeMinor = await effectiveProcessingFee(tx, capture);
  const now = ctx.deps.clock.now();
  const recorded = await recordDisposition(tx, {
    sellerOrderId: order.id, disposition: input.disposition, actorId: actor.personId, reason: input.reason, now,
  });
  if (!recorded) throw err.conflict('maker_cancel_stock_unavailable');
  if (!await reversePayable(tx, { sellerOrderId: order.id, now })) throw err.conflict('maker_cancel_payable_unavailable');
  // An agreed reduction already on its way back is part of this full refund, not on top of it.
  const { coveredMinor, returnMinor } = await coverReduction(tx, order, order.totalMinor, now);
  await postMakerCancelReversal(tx, { order, now, coveredMinor });
  if (feeMinor !== null) await chargeMakerProcessorCost(tx, { order, feeMinor, now });
  await requestRefund(tx, {
    remedyKey: `maker-cancel:${order.id}`, sellerOrderId: order.id, attemptId: capture.id,
    amountMinor: returnMinor, currency: order.currency, reason: 'maker_canceled', now,
  });
  const updated = await updateOrder(tx, order.id, { status: 'canceled', cancel_reason: 'maker_canceled', terminal_at: now });
  await notify(tx, {
    recipientId: order.customerId, eventKey: `order.canceled_by_maker:${order.id}`, kind: 'order.canceled_by_maker',
    payload: { orderId: order.id, refundMinor: returnMinor }, now,
  });
  await appendOutbox(tx, {
    eventType: 'order.canceled', aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version,
    marketId: order.marketId, payload: { reason: 'maker_canceled' }, occurredAt: now,
  });
  await recordAudit(tx, {
    actorId: actor.personId, action: 'order.canceled_by_maker', subjectType: 'seller_order', subjectId: order.id,
    marketId: order.marketId, reason: input.reason, after: { disposition: input.disposition }, at: now,
  });
  return updated;
}
