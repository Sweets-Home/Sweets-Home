import { isOpen } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import { getOrderItems, type OrderRow } from './repo';

export type Viewer = 'customer' | 'maker';

/** Who acts next (README experience benchmark). Pure function of server state. */
export function nextActions(order: OrderRow, viewer: Viewer, now: Date): string[] {
  const actions: string[] = [];
  if (viewer === 'customer') {
    if (order.status === 'held' || order.status === 'maker_pending') actions.push('cancel');
    if (order.status === 'accepted' && !order.cancelRequestedAt) actions.push('cancel');
    const windowOpen = order.retryDeadlineAt !== null && isOpen(now, order.retryDeadlineAt);
    if (order.status === 'accepted' && order.paymentStatus === 'definite_failure' && windowOpen) actions.push('retry_payment');
    if (order.status === 'accepted' && order.paymentStatus === 'action_required' && windowOpen && !order.cancelRequestedAt) actions.push('complete_payment_action');
    if (order.status === 'confirmed') actions.push('show_handoff_code', 'confirm_handoff');
  } else {
    if (order.status === 'maker_pending') actions.push('accept', 'decline');
    if (order.status === 'confirmed') actions.push('enter_handoff_code', 'confirm_handoff', 'maker_cancel');
  }
  return actions;
}

export async function orderView(db: Queryable, order: OrderRow, viewer: Viewer, now: Date) {
  const items = await getOrderItems(db, order.id);
  const maker = (await db.query(`SELECT public_name AS "publicName", locality FROM makers WHERE id = $1`, [order.makerId])).rows[0];
  const showPickup = viewer === 'customer' && (order.status === 'confirmed' || order.status === 'completed');
  const pickup = showPickup
    ? (await db.query(`SELECT pickup_instructions AS "instructions" FROM maker_private_details WHERE maker_id = $1`, [order.makerId])).rows[0] ?? null
    : null;
  const attempts = (await db.query(
    `SELECT attempt_no AS "attemptNo", status, failure_code AS "failureCode",
       CASE WHEN $2 THEN provider_object_id ELSE NULL END AS "providerRef", amount_minor AS "amountMinor"
     FROM payment_attempts WHERE seller_order_id = $1 AND currency = $3 ORDER BY attempt_no`,
    [order.id, viewer === 'customer', order.currency],
  )).rows;
  return {
    id: order.id,
    sessionId: order.sessionId,
    status: order.status,
    paymentStatus: order.paymentStatus,
    cancellationRequested: order.cancelRequestedAt !== null,
    cancelReason: order.cancelReason,
    maker: { id: order.makerId, ...maker },
    method: 'pickup',
    currency: order.currency,
    items: items.map(({ stockItemId: _s, ...rest }) => rest),
    totals: {
      netProductMinor: order.netProductMinor, serviceFeeMinor: order.serviceFeeMinor, deliveryMinor: order.deliveryMinor,
      taxMinor: order.taxMinor, totalMinor: order.totalMinor,
      ...(viewer === 'maker' ? { commissionMinor: order.commissionMinor, makerPayableMinor: order.makerPayableMinor } : {}),
    },
    deadlines: { bufferEndsAt: order.bufferEndsAt, responseDeadlineAt: order.responseDeadlineAt, retryDeadlineAt: order.retryDeadlineAt },
    payment: { attempts, refunds: [] },
    pickup,
    version: order.version,
    createdAt: order.createdAt,
    confirmedAt: order.confirmedAt,
    completedAt: order.completedAt,
    nextActions: nextActions(order, viewer, now),
    serverNow: now, // R2: the server clock, owned by this plan; clients count down from it, never from their own clock
  };
}
