import type { Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { deliveryProgress } from '../fulfillment/pricing';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { reversePayable } from '../ledger/payables';
import { lockRemedyCapture, remainingCash } from '../operations/remedy-cash';
import { requestRefund, reservedOn } from '../payments/refunds';
import { coverReduction, keptExtraPayments } from '../payments/revision-settlement';
import { termsInForce } from './invoices';
import { requireMakerOrderAccess } from './maker-actions';
import { lockOrder, makerPersonId, updateOrder, type OrderRow } from './repo';

/**
 * The history row of an order's first departure. `seller_orders.dispatched_at` stays the authority for the fee and the handoff; an
 * order that left before this row existed keeps none.
 */
async function recordDeparture(ctx: TxContext, order: OrderRow, now: Date) {
  await ctx.tx.query(
    `INSERT INTO delivery_departures (seller_order_id, maker_id, market_id, attempt, departed_at, actor_id, created_at) VALUES ($1, $2, $3, 1, $4, $5, $4)`,
    [order.id, order.makerId, order.marketId, now, ctx.actor.personId]);
}

/** Actual departure uses the same order lock as cancellation and handoff. */
export async function startDelivery(ctx: TxContext, orderId: string, expectedVersion: number) {
  const order = await lockOrder(ctx.tx, orderId);
  await requireMakerOrderAccess(ctx.tx, ctx.actor.personId, order, 'share');
  if (order.method !== 'delivery' || order.status !== 'confirmed' || order.paymentStatus !== 'succeeded' || order.cancelRequestedAt) throw err.conflict('delivery_not_available');
  if (order.dispatchedAt) return order;
  if (order.version !== expectedVersion) throw err.conflict('stale_version', { version: order.version });
  const now = ctx.deps.clock.now();
  const updated = await updateOrder(ctx.tx, order.id, { dispatched_at: now });
  await recordDeparture(ctx, order, now);
  const { agreedWindow, estimatedArrivalAt, arrivesEarly } = await deliveryProgress(ctx.tx, updated);
  await recordAudit(ctx.tx, { actorId: ctx.actor.personId, action: 'delivery.started', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, after: { dispatchedAt: now }, at: now });
  await notify(ctx.tx, { recipientId: order.customerId, eventKey: `delivery.started:${order.id}`, kind: 'delivery.started', payload: {
    orderId: order.id, dispatchedAt: now.toISOString(), ...(estimatedArrivalAt ? { estimatedArrivalAt } : {}), ...(agreedWindow ? { agreedWindow, arrivesEarly } : {}),
  }, now });
  return updated;
}

/** Which payments the delivery fee goes back from: the first one while it lasts, then the extra payments of changes that took effect. */
async function refundSources(tx: Tx, order: OrderRow, capture: { id: string; amountMinor: number }, returnMinor: number) {
  const sources = [{ id: capture.id, leftMinor: await remainingCash(tx, order, capture, 'approved') }];
  if (returnMinor > sources[0].leftMinor) {
    for (const extra of await keptExtraPayments(tx, order.id)) sources.push({ id: extra.id, leftMinor: extra.amountMinor - Number((await reservedOn(tx, extra.id)).total) });
  }
  let owed = returnMinor;
  const refunds = sources.flatMap(({ id, leftMinor }) => {
    const amountMinor = Math.min(owed, Math.max(0, leftMinor));
    owed -= amountMinor;
    return amountMinor ? [{ attemptId: id, amountMinor }] : [];
  });
  if (owed) throw err.conflict('delivery_cancel_refund_review_required');
  return refunds;
}

/** R14: retain confirmed products/service fee; return delivery only before departure. */
export async function cancelConfirmedDelivery(ctx: TxContext, order: OrderRow) {
  const { tx } = ctx;
  if (order.method !== 'delivery' || order.status !== 'confirmed' || order.paymentStatus !== 'succeeded' || order.cancelRequestedAt) throw err.conflict('delivery_cancel_not_available');
  if (order.taxMinor !== 0) throw err.conflict('delivery_cancel_tax_review_required');
  const capture = await lockRemedyCapture(tx, order);
  const inForce = await termsInForce(tx, order);
  const owedMinor = order.dispatchedAt ? 0 : inForce?.totals.deliveryMinor ?? order.deliveryMinor;
  const now = ctx.deps.clock.now();
  // An agreed reduction already on its way back counts towards the delivery fee returned here.
  const { coveredMinor, returnMinor } = await coverReduction(tx, order, owedMinor, now);
  const refunds = await refundSources(tx, order, capture, returnMinor);
  const retainedMakerMinor = order.makerPayableMinor - owedMinor;
  // Reclassify the immutable original allocation into explicitly retained cancellation proceeds.
  // This neither asserts a verified handoff nor invents payout eligibility.
  if (!await reversePayable(tx, { sellerOrderId: order.id, now })) throw err.conflict('delivery_cancel_payable_unavailable');
  const event = `customer-delivery-cancel:${order.id}`;
  const { journalId, created } = await postJournal(tx, {
    economicEventKey: event, kind: 'customer_delivery_cancel', sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: order.makerPayableMinor },
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: -retainedMakerMinor },
      ...(coveredMinor ? [{ account: ACCOUNTS.revisionUnapplied, amountMinor: -coveredMinor }] : []),
      ...(returnMinor ? [{ account: ACCOUNTS.refundObligation, amountMinor: -returnMinor }] : []),
    ],
  });
  if (!created) throw err.conflict('delivery_cancel_already_recorded');
  if (retainedMakerMinor) await tx.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
    VALUES($1,$2,$3,$4,$5,'customer_late_cancel_retained',$6,$7)`, [event, order.makerId, order.id, order.currency, retainedMakerMinor, journalId, now]);
  for (const { attemptId, amountMinor } of refunds) {
    await requestRefund(tx, { remedyKey: attemptId === capture.id ? event : `${event}:${attemptId}`, sellerOrderId: order.id, attemptId, amountMinor, currency: order.currency,
      reason: 'customer_delivery_canceled_before_dispatch', now });
  }
  const reason = order.dispatchedAt ? 'customer_delivery_cancel_after_dispatch' : 'customer_delivery_cancel_before_dispatch';
  const updated = await updateOrder(tx, order.id, { status: 'canceled', cancel_reason: reason, terminal_at: now });
  await recordAudit(tx, { actorId: ctx.actor.personId, action: 'order.customer_late_cancel', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, reason, after: { returnMinor, retainedMakerMinor, dispatchedAt: order.dispatchedAt ?? null }, at: now });
  for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) await notify(tx, { recipientId, eventKey: `${event}:${recipientId}`, kind: 'order.customer_late_cancel', payload: { orderId: order.id, returnMinor }, now });
  return updated;
}
