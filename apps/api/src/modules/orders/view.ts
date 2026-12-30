import { isOpen } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import { canStillHandOver } from '../handoff/attempts';
import { deliveryProgress, START_DELIVERY } from '../fulfillment/pricing';
import { cancellationView, cancelPreview, makerMayCancel, shownReason } from '../payments/cancellation-effects';
import { paymentSummary } from '../payments/summary';
import { pendingChange } from './amendments';
import { itemsInForce, termsInForce } from './invoices';
import { datedInfo, reservationView } from './preorder';
import type { OrderRow } from './repo';
import { rescheduleView } from './reschedule';

export type Viewer = 'customer' | 'maker';

/** Who acts next (README experience benchmark). Pure function of server state. `mayCancel` and `handover` are about a confirmed order. */
export function nextActions(order: OrderRow, viewer: Viewer, now: Date, mayCancel: boolean, handover: boolean): string[] {
  const actions: string[] = [];
  if (viewer === 'customer') {
    if (order.status === 'held' || order.status === 'maker_pending') actions.push('cancel');
    if (order.status === 'accepted' && !order.cancelRequestedAt) actions.push('cancel');
    const windowOpen = order.retryDeadlineAt !== null && isOpen(now, order.retryDeadlineAt);
    if (order.status === 'accepted' && order.paymentStatus === 'definite_failure' && windowOpen) actions.push('retry_payment');
    if (order.status === 'accepted' && order.paymentStatus === 'action_required' && windowOpen && !order.cancelRequestedAt) actions.push('complete_payment_action');
    if (order.status === 'confirmed') {
      if (handover && (order.method !== 'delivery' || order.dispatchedAt)) actions.push('show_handoff_code', 'confirm_handoff');
      if (mayCancel) actions.push('cancel');
    }
  } else {
    if (order.status === 'maker_pending') actions.push('accept', 'decline');
    if (order.status === 'confirmed') {
      if (order.method === 'delivery' && !order.dispatchedAt) actions.push('start_delivery');
      else if (handover) actions.push('enter_handoff_code', 'confirm_handoff');
      if (mayCancel) actions.push('maker_cancel');
    }
  }
  return actions;
}

export async function orderView(db: Queryable, order: OrderRow, viewer: Viewer, now: Date) {
  // The agreement in force: the order as it was bought, or as the last change that took effect left it.
  const inForce = await termsInForce(db, order);
  const items = await itemsInForce(db, order, inForce);
  const maker = (await db.query(`SELECT public_name AS "publicName", locality FROM makers WHERE id = $1`, [order.makerId])).rows[0];
  const showPickup = order.method !== 'delivery' && viewer === 'customer' && (order.status === 'confirmed' || order.status === 'completed');
  const pickup = showPickup
    ? (await db.query(`SELECT pickup_instructions AS "instructions" FROM maker_private_details WHERE maker_id = $1`, [order.makerId])).rows[0] ?? null
    : null;
  const info = order.orderType === 'preorder' ? await datedInfo(db, order) : null;
  // The latest preparation start comes from the maker's lead time, which is the maker's business, not the buyer's.
  const { latestPreparationStart: makerOnly, ...shared } = info ?? ({} as NonNullable<typeof info>);
  const schedule = info ? (viewer === 'maker' ? { ...shared, latestPreparationStart: makerOnly } : shared) : null;
  const reservation = viewer === 'customer' ? reservationView(order) : undefined;
  const reschedule = order.orderType === 'ready' ? {} : await rescheduleView(db, order, now, viewer === 'maker');
  const preview = viewer === 'customer' ? await cancelPreview(db, order) : null;
  // A pickup returns nothing, and today's apps would cancel it without a warning. They get the amounts, and the button only while it is free.
  const mayCancel = viewer === 'maker' ? await makerMayCancel(db, order) : preview !== null && (order.method === 'delivery' || !!reschedule.freeCancel);
  const actions = nextActions(order, viewer, now, mayCancel, order.status !== 'confirmed' || await canStillHandOver(db, order, now));
  const cancellation = await cancellationView(db, order);
  const payment = await paymentSummary(db, order.id, viewer === 'customer');
  const change = await pendingChange(db, order, now);
  const delivery = order.method === 'delivery'
    ? { ...(actions.includes('start_delivery') ? { action: START_DELIVERY } : {}), ...(await deliveryProgress(db, order)) } : null;
  return {
    id: order.id,
    sessionId: order.sessionId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    cancellationRequested: order.cancelRequestedAt !== null,
    cancelReason: shownReason(cancellation, order.cancelReason),
    ...(cancellation ? { cancellation } : {}),
    ...(preview ? { cancelPreview: preview } : {}),
    maker: { id: order.makerId, ...maker },
    method: order.method ?? 'pickup',
    ...(order.orderType === 'preorder' ? { orderType: order.orderType } : {}),
    ...(schedule ? { schedule } : {}),
    ...(reservation ? { reservation } : {}),
    ...(order.terms?.quote ? { quote: { inquiryId: order.terms.quote.inquiryId, quoteId: order.terms.quote.quoteVersionId, version: order.terms.quote.version } } : {}),
    dispatchedAt: order.dispatchedAt ?? null,
    ...(order.terms?.fulfillment ? { fulfillment: { ...order.terms.fulfillment, ...(inForce ? { address: inForce.terms.address, feeMinor: inForce.totals.deliveryMinor } : {}) } } : {}),
    ...(delivery ? { delivery } : {}),
    ...(change ? { change } : {}),
    ...reschedule,
    currency: order.currency,
    items,
    totals: {
      netProductMinor: order.netProductMinor, serviceFeeMinor: order.serviceFeeMinor, deliveryMinor: order.deliveryMinor,
      taxMinor: order.taxMinor, totalMinor: order.totalMinor, ...inForce?.totals,
      ...(viewer === 'maker' ? { commissionMinor: inForce?.commissionMinor ?? order.commissionMinor, makerPayableMinor: inForce?.makerPayableMinor ?? order.makerPayableMinor } : {}),
    },
    deadlines: { bufferEndsAt: order.bufferEndsAt, responseDeadlineAt: order.responseDeadlineAt, retryDeadlineAt: order.retryDeadlineAt },
    payment: { ...payment, refunds: payment.refunds.map((refund) => ({ ...refund, reason: shownReason(cancellation, refund.reason) })) },
    pickup,
    version: order.version,
    createdAt: order.createdAt,
    confirmedAt: order.confirmedAt,
    completedAt: order.completedAt,
    nextActions: actions,
    serverNow: now, // R2: the server clock, owned by this plan; clients count down from it, never from their own clock
  };
}
