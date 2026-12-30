import { z } from 'zod';
import type { Tx } from '../../db/pool';
import { ok, query, type TxContext } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import { photoCount } from '../handoff/handoff';
import { loadActor, lockActorAuthority, requireAnyRole, type Actor } from '../identity/actor';
import { staffCommand } from '../operations/scoped-command';
import { cancelConfirmed, cancellationView, supportCancelPreview } from '../payments/cancellation-effects';
import { getOrder, lockOrder, makerPersonId, revisionsReady, type OrderRow } from './repo';
import { AGREED_WINDOW, timeIsFinal } from './reschedule';
import { uuid } from './validation';

// P03-12B · Support cancels a confirmed order for a maker who cannot deliver (Ahmed Salah, 2026-12-30; the permission awaits Abdulrahman Ibrahim).
//
// Everything goes back to the customer, as when the maker cancels. Registering this module in `routes.ts` is the whole permission: without that
// line nobody can cancel for a maker.

const supportCancelRoles = ['OPS', 'SUP', 'LEAD'] as const;
const cancelBody = z.strictObject({
  expectedVersion: z.number().int().positive(),
  /** Support's own words. They are kept in the audit row, which staff read, and are sent to nobody. */
  reason: z.string().trim().min(3).max(500).refine((value) => !value.includes('\0')),
});
const LIST_LIMIT = 100;
const listQuery = z.strictObject({ marketId: uuid });

/** Support in the market of the order, and never its customer or its maker, whatever role they also hold. Returns the role that allows it. */
async function requireSupportFor(tx: Tx, actor: Actor, order: OrderRow) {
  const role = requireAnyRole(actor, supportCancelRoles, order.marketId);
  if ([order.customerId, await makerPersonId(tx, order.makerId)].includes(actor.personId)) throw err.forbidden('support_is_party');
  return role;
}

async function cancelForMaker(ctx: TxContext, order: OrderRow, input: { expectedVersion: number; reason: string }) {
  if (order.status !== 'confirmed') {
    throw err.conflict('support_cancel_not_available', { reason: 'order_not_open', status: order.status, ...(order.status === 'completed' ? { supportAction: 'open_case' } : {}) });
  }
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  const staffRole = await requireSupportFor(ctx.tx, ctx.actor, order);
  const canceled = await cancelConfirmed(ctx, order, { role: 'support', staffRole, reason: input.reason });
  const { refundDueMinor } = (await cancellationView(ctx.tx, canceled))!;
  return { orderId: canceled.id, status: canceled.status, version: canceled.version, refundDueMinor, currency: canceled.currency };
}

/**
 * The orders that a maker cannot cancel alone, or whose handoff somebody asked for help with. Not those whose customer has confirmed the food:
 * support completes them, and `GET /v1/ops/handoff-reviews` has them. No name, address or free text, and of the maker's photos only the
 * number. `more` says that the list was cut off.
 */
async function listMakerCancellations(tx: Tx, marketId: string) {
  if (!await revisionsReady(tx)) return { orders: [], more: false };
  const { rows } = await tx.query<{ sellerOrderId: string; version: number; final: boolean; photos: number; startsAt: Date | null; endsAt: Date | null; reviewRequestedAt: Date | null }>(
    `SELECT * FROM (
       SELECT o.id AS "sellerOrderId", o.version, ${timeIsFinal('o.id')} AS final, ${photoCount('o.id')} AS photos, ${AGREED_WINDOW.startsAt} AS "startsAt", ${AGREED_WINDOW.endsAt} AS "endsAt",
         (SELECT min(q.requested_at) FROM handoff_review_requests q WHERE q.seller_order_id = o.id AND q.resolved_at IS NULL) AS "reviewRequestedAt"
       ${AGREED_WINDOW.from}
       WHERE o.market_id = $1 AND o.status = 'confirmed' AND o.payment_status = 'succeeded'
         AND NOT EXISTS (SELECT 1 FROM handoff_confirmations c WHERE c.seller_order_id = o.id AND c.party = 'customer')) x
     WHERE x.final OR x."reviewRequestedAt" IS NOT NULL
     ORDER BY coalesce(x."startsAt", x."reviewRequestedAt"), x."sellerOrderId" LIMIT ${LIST_LIMIT + 1}`, [marketId]);
  return { more: rows.length > LIST_LIMIT, orders: rows.slice(0, LIST_LIMIT).map(({ final, startsAt, endsAt, reviewRequestedAt, ...order }) => ({
    ...order, why: [...(final ? ['time_final'] : []), ...(reviewRequestedAt ? ['handoff_review'] : [])], agreedWindow: startsAt && { startsAt, endsAt }, reviewRequestedAt })) };
}

export const supportCancelRoutes: RouteModule = (app, deps) => {
  const now = () => deps.clock.now();
  app.post('/v1/ops/orders/:orderId/cancel-for-maker', staffCommand(deps, 'order.cancel_for_maker', cancelBody,
    async (tx, personId, { params }, mode) => {
      const orderId = uuid.parse(params.orderId);
      const order = await (mode === 'initial' ? getOrder(tx, orderId) : lockOrder(tx, orderId));
      // The first look holds nothing, so that a role can end while this waits for the order. After the wait the role is read again, and held.
      const granted = mode === 'initial' ? { actor: await loadActor(tx, personId, now()), now: now() } : await lockActorAuthority(tx, personId, now);
      await requireSupportFor(tx, granted.actor, order);
      return granted;
    },
    async (tx, authorize, { params, body }) => {
      const { actor, now: at } = await authorize();
      return ok(await cancelForMaker({ tx, actor, deps, now: at }, await lockOrder(tx, uuid.parse(params.orderId)), body));
    }));

  app.get('/v1/ops/orders/:orderId/cancel-for-maker', query(deps, async ({ tx, actor }, { params }) => {
    const order = await getOrder(tx, uuid.parse(params.orderId));
    await requireSupportFor(tx, actor, order);
    return { orderId: order.id, version: order.version, status: order.status, currency: order.currency, method: order.method, dispatchedAt: order.dispatchedAt ?? null,
      ...await supportCancelPreview(tx, order) };
  }));

  app.get('/v1/ops/maker-cancellations', query(deps, async ({ tx, actor }, { query: q }) => {
    const { marketId } = listQuery.parse(q);
    requireAnyRole(actor, supportCancelRoles, marketId);
    return listMakerCancellations(tx, marketId);
  }));
};
