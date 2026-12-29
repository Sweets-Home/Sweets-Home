import { isOpen } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { createOperation } from '../../platform/operations';
import { appendOutbox } from '../../platform/outbox';
import { getMakerByPerson } from '../catalog/makers';
import { answerLeftovers, leftoversOf } from '../inventory/stock';
import { releaseAndClose } from './lifecycle';
import { getOrder, lockOrder, revisionsReady, updateOrder, type OrderRow } from './repo';
import { orderView } from './view';

type MakerReply = { orderId: string; expectedVersion: number };

export async function requireMakerOrderAccess(
  db: Queryable, personId: string, order: OrderRow, lock?: 'share',
) {
  if (order.status === 'held' || !order.responseDeadlineAt) throw err.notFound('order_not_found');
  const maker = await getMakerByPerson(db, personId, lock);
  // A pause closes new intake. Already admitted orders stay actionable in their own market.
  if (maker?.id !== order.makerId || maker.marketId !== order.marketId) throw err.notFound('order_not_found');
  return maker;
}

function responseOpen(order: OrderRow, now: Date): boolean {
  return order.responseDeadlineAt !== null && isOpen(now, order.responseDeadlineAt);
}

async function lockPendingMakerOrder(ctx: TxContext, input: MakerReply) {
  const order = await lockOrder(ctx.tx, input.orderId);
  const maker = await requireMakerOrderAccess(ctx.tx, ctx.actor.personId, order, 'share');
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (order.status !== 'maker_pending') throw err.conflict('not_pending', { status: order.status });
  const now = ctx.deps.clock.now();
  if (!responseOpen(order, now)) throw err.conflict('response_window_closed');
  return { order, maker, now };
}

/** Stage the full payment alongside acceptance. The payment worker owns dispatch and settlement. */
export async function acceptOrder(ctx: TxContext, input: MakerReply): Promise<{ order: OrderRow; operationId: string }> {
  const { tx } = ctx;
  const { order, maker, now } = await lockPendingMakerOrder(ctx, input);
  const operationId = await createOperation(tx, {
    kind: 'order.payment', subjectId: order.id, visibleTo: [order.customerId, maker.personId], now,
  });
  const updated = await updateOrder(tx, order.id, {
    status: 'accepted', payment_status: 'processing', accepted_at: now, payment_operation_id: operationId,
  });
  const queued = await enqueueJob(tx, {
    kind: 'payment.start', operationKey: `payment.start:${order.id}:1`,
    payload: { orderId: order.id, attemptNo: 1, operationId, predecessorId: null }, dueAt: now, now,
  });
  if (!queued) throw new Error('payment start already exists for pending order');
  await notify(tx, {
    recipientId: order.customerId, eventKey: `order.accepted:${order.id}`,
    kind: 'order.accepted', payload: { orderId: order.id }, now,
  });
  await appendOutbox(tx, {
    eventType: 'order.accepted', aggregateType: 'seller_order', aggregateId: order.id,
    aggregateVersion: updated.version, marketId: order.marketId, payload: { operationId }, occurredAt: now,
  });
  await recordAudit(tx, {
    actorId: maker.personId, action: 'order.accepted', subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId, at: now,
  });
  return { order: updated, operationId };
}

export async function declineOrder(ctx: TxContext, input: MakerReply & { reason: string }): Promise<OrderRow> {
  const { tx, actor } = ctx;
  const { order, now } = await lockPendingMakerOrder(ctx, input);
  const updated = await releaseAndClose({ tx, now }, order, {
    status: 'declined', reason: input.reason, actorId: actor.personId,
  });
  await notify(tx, {
    recipientId: order.customerId, eventKey: `order.declined:${order.id}`,
    kind: 'order.declined', payload: { orderId: order.id }, now,
  });
  return updated;
}

export const handleResponseExpiry: JobHandler = async (job, deps, lease) => {
  const { orderId } = job.payload as { orderId: string };
  await lease.withLease(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (order.status !== 'maker_pending' || !order.responseDeadlineAt) return;
    const now = deps.clock.now();
    if (responseOpen(order, now)) throw new RetryLater('response window still open', order.responseDeadlineAt.getTime() - now.getTime());
    await releaseAndClose({ tx, now }, order, { status: 'expired', reason: 'maker_response_expired', actorId: null });
    await notify(tx, {
      recipientId: order.customerId, eventKey: `order.expired:${order.id}`,
      kind: 'order.expired', payload: { orderId: order.id }, now,
    });
  });
};

/**
 * What became of the ready food that an agreed change left over: back on sale, or thrown away. One answer for each change, at any time, also
 * after the order ended. It counts food and sells nothing, so a restricted maker may answer too.
 */
export async function answerLeftover(ctx: TxContext, input: { orderId: string; revisionId: string; disposition: 'return_to_stock' | 'waste' }): Promise<OrderRow> {
  const { tx, actor, now } = ctx;
  const order = await lockOrder(tx, input.orderId);
  await requireMakerOrderAccess(tx, actor.personId, order); // not locked: nothing here depends on the maker's state, and stock is locked before makers
  const known = await revisionsReady(tx) && (await tx.query('SELECT 1 FROM order_revisions WHERE id = $1 AND seller_order_id = $2', [input.revisionId, order.id])).rowCount;
  if (!known) throw err.notFound('revision_not_found');
  const { revisionId, disposition } = input;
  const items = await answerLeftovers(tx, { sellerOrderId: order.id, revisionId, disposition, actorId: actor.personId, now });
  await recordAudit(tx, {
    actorId: actor.personId, action: 'order.change_leftover_answered', subjectType: 'order_revision', subjectId: revisionId, marketId: order.marketId,
    after: { orderId: order.id, disposition, items }, at: now,
  });
  return order;
}

/** The questions about left-over food that the maker has not answered, one for each change. */
async function openLeftovers(db: Queryable, orderId: string) {
  const open: { revisionId: string; version: number; items: { listingId: string; title: string; quantity: number }[] }[] = [];
  for (const { revisionId, version, disposition, listingId, title, quantity } of await leftoversOf(db, orderId)) {
    if (disposition) continue;
    if (open.at(-1)?.revisionId !== revisionId) open.push({ revisionId, version, items: [] });
    open.at(-1)!.items.push({ listingId, title, quantity });
  }
  return open;
}

export async function makerOrderView(db: Queryable, order: OrderRow, now: Date) {
  const view = await orderView(db, order, 'maker', now);
  if (order.status === 'maker_pending' && !responseOpen(order, now)) view.nextActions = [];
  const leftovers = await openLeftovers(db, order.id);
  return leftovers.length ? { ...view, leftovers } : view;
}

export async function listMakerQueue(db: Queryable, makerId: string, now: Date) {
  const { rows } = await db.query<{ id: string }>(
    `SELECT o.id FROM seller_orders o JOIN makers m ON m.id = o.maker_id AND m.market_id = o.market_id
     WHERE o.maker_id = $1 AND o.status <> 'held' AND o.response_deadline_at IS NOT NULL
     ORDER BY CASE o.status WHEN 'maker_pending' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'accepted' THEN 2 ELSE 3 END,
       o.response_deadline_at, o.created_at DESC, o.id LIMIT 100`,
    [makerId],
  );
  const orders = [];
  for (const { id } of rows) orders.push(await makerOrderView(db, await getOrder(db, id), now));
  return orders;
}
