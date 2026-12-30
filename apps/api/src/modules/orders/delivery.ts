import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { deliveryProgress } from '../fulfillment/pricing';
import { requireMakerOrderAccess } from './maker-actions';
import { lockOrder, updateOrder, type OrderRow } from './repo';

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
