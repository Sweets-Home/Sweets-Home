import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Tx } from '../../../../db/pool';
import { ok, query } from '../../../../http/command';
import { err } from '../../../../platform/errors';
import type { CommandResult } from '../../../../platform/idempotency';
import type { RouteModule } from '../../../../routes';
import { hasRole, loadActor, lockActorAuthority, requireAnyRole } from '../../../identity/actor';
import { getOrder, lockOrder, type OrderRow } from '../../../orders/repo';
import { uuid } from '../../../orders/validation';
import type { AuthorizeStaff } from '../../approvals';
import { makerOf } from '../../cases/records';
import { staffCommand } from '../../scoped-command';
import { creditBalance, moveCredit } from '..';
import { marketFields, marketScope, requireMarket, requireSandbox } from '../scope';

const reserve = z.strictObject({
  ...marketFields, tender: z.literal('mixed'), amountMinor: z.int().positive().max(2_147_483_647),
});
const resolve = z.strictObject({ ...marketFields, reservationId: uuid });
type Market = z.infer<typeof marketScope>;
type Action = 'reserve' | 'release' | 'apply';
type Input = { params: Record<string, string>; body: Market };

function checkScope(order: OrderRow, scope: Market) {
  if (order.marketId !== scope.marketId || order.currency !== scope.currency) throw err.notFound('order_not_found');
}

// Released reservations disappear from the current view. Keep the original split
// and the verified credit returned on cancellation or refund as separate figures.
async function currentReservation(tx: Tx, order: OrderRow, account: string) {
  const { rows } = await tx.query<{
    reservationId: string; amountMinor: number; cashDueMinor: number; restoredMinor: number;
    account: string; applied: boolean; verified: boolean;
  }>(`SELECT c.id AS "reservationId", c.amount_minor AS "amountMinor", c.cash_due_minor AS "cashDueMinor",
        r.mixed_account AS account, c.applied, m.id IS NOT NULL AS verified,
        COALESCE((SELECT sum(t.amount_minor) FROM credit_tender_returns t WHERE t.reservation_id=c.id),0) AS "restoredMinor"
      FROM committed_order_credit c JOIN credit_movements r ON r.id=c.id
      LEFT JOIN mixed_order_credit m ON m.id=c.id
      WHERE c.seller_order_id=$1 AND r.customer_id=$2 AND r.market_id=$3 AND r.currency=$4
        AND r.mixed_account IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM credit_tender_returns t WHERE t.reservation_id=c.id AND t.kind='release')`,
    [order.id, order.customerId, order.marketId, order.currency]);
  if (!rows.length) return null;
  const claim = rows[0];
  if (claim.account !== account) throw err.conflict('credit_account_mismatch');
  const { reservationId, amountMinor, cashDueMinor, restoredMinor } = claim;
  if (rows.length !== 1 || amountMinor + cashDueMinor !== order.totalMinor || claim.applied !== claim.verified
    || restoredMinor > amountMinor || (!claim.applied && restoredMinor)) throw err.conflict('credit_order_mismatch');
  const status = !claim.applied ? 'reserved' : restoredMinor === 0 ? 'applied'
    : restoredMinor === amountMinor ? 'restored' : 'partially_restored';
  return { reservationId, status, amountMinor, cashDueMinor, restoredMinor };
}

// An HTTP replay skips moveCredit. Bind the saved receipt to the original
// immutable movement and mixed account, even after release or restoration.
async function originalGrant(tx: Tx, result: CommandResult, order: OrderRow, actorId: string, action: Action, account: string) {
  const { id, reservationId } = result.body as { id: string; reservationId: string };
  const { rows: [event] } = await tx.query<{ grantId: string | null }>(
    `SELECT m.finance_grant_id AS "grantId" FROM credit_movements m
     JOIN credit_movements r ON r.id=coalesce(m.reservation_id,m.id) AND r.kind='reserve'
     WHERE m.id=$1 AND m.kind=$2 AND m.actor_id=$3 AND m.seller_order_id=$4 AND m.customer_id=$5
       AND m.market_id=$6 AND m.currency=$7 AND r.id=$8 AND r.mixed_account=$9`,
    [id, action, actorId, order.id, order.customerId, order.marketId, order.currency, reservationId, account]);
  if (!event) throw err.conflict('credit_event_conflict');
  return event.grantId;
}

export const creditRoutes: RouteModule = (app, deps) => {
  const clock = () => deps.clock.now();
  const current = (tx: Tx, id: string) => lockActorAuthority(tx, id, clock);

  app.get('/v1/credit/balance', query(deps, async ({ tx, actor }, input) =>
    creditBalance(tx, deps, actor.personId, marketScope.parse(input.query))));

  app.get('/v1/orders/:orderId/credit', query(deps, async ({ tx, actor }, input) => {
    requireSandbox(deps);
    const scope = marketScope.parse(input.query);
    const order = await getOrder(tx, uuid.parse(input.params.orderId));
    checkScope(order, scope);
    const finance = order.customerId !== actor.personId;
    if (finance && (!hasRole(actor, 'FIN', order.marketId) || actor.personId === await makerOf(tx, order, true))) {
      throw err.notFound('order_not_found');
    }
    await requireMarket(tx, order.marketId);
    const reservation = await currentReservation(tx, order, deps.payments.account);
    if (finance && !hasRole((await current(tx, actor.personId)).actor, 'FIN', order.marketId)) {
      throw err.notFound('order_not_found');
    }
    return { orderId: order.id, ...scope, reservation };
  }));

  const authorize = (action: Action) => async (tx: Tx, personId: string, { params, body }: Input,
    mode: 'initial' | 'write' | 'receipt', result?: CommandResult) => {
    requireSandbox(deps);
    const initial = mode === 'initial';
    const finance = action === 'apply';
    const now = clock();
    const preflight = initial ? { actor: await loadActor(tx, personId, now), now } : undefined;
    // Unprivileged callers receive the same denial for every order ID.
    if (finance && preflight) requireAnyRole(preflight.actor, ['FIN'], body.marketId);
    const order = await (initial ? getOrder : lockOrder)(tx, uuid.parse(params.orderId));
    checkScope(order, body);
    if (finance ? personId === order.customerId || personId === await makerOf(tx, order, !initial)
      : personId !== order.customerId) throw err.notFound('order_not_found');
    if (preflight) return preflight;
    await requireMarket(tx, order.marketId, action !== 'release');
    const grantId = result && await originalGrant(tx, result, order, personId, action, deps.payments.account);
    const access = await current(tx, personId);
    if (finance) {
      requireAnyRole(access.actor, ['FIN'], order.marketId);
      if (result && !access.actor.grants.some(g => g.id === grantId && g.role === 'FIN'
        && (g.marketId === null || g.marketId === order.marketId))) throw err.forbidden('missing_grant');
    }
    return access;
  };

  async function submit(tx: Tx, permit: AuthorizeStaff, orderId: string,
    action: ({ kind: 'reserve' } & z.infer<typeof reserve>) | ({ kind: 'apply' | 'release' } & z.infer<typeof resolve>)) {
    const { actor } = await permit();
    // The internal service also supports legacy holds. The HTTP surface
    // can only resolve an explicit election on this order and fake account.
    if (action.kind !== 'reserve') {
      const claim = await tx.query(
        `SELECT 1 FROM credit_movements WHERE id=$1 AND seller_order_id=$2 AND kind='reserve' AND mixed_account=$3`,
        [action.reservationId, orderId, deps.payments.account]);
      if (!claim.rowCount) throw err.conflict('credit_reservation_unavailable');
    }
    const movement = await moveCredit(tx, deps, actor.personId, { ...action, id: randomUUID(), orderId });
    const { id, kind, reservationId, amountMinor, cashDueMinor } = movement;
    return ok({ id, kind, reservationId: reservationId ?? id, amountMinor, cashDueMinor });
  }

  app.post('/v1/orders/:orderId/credit/reserve', staffCommand(deps, 'credit.reserve', reserve, authorize('reserve'),
    (tx, permit, { params, body }) => submit(tx, permit, uuid.parse(params.orderId), { ...body, kind: 'reserve' })));
  app.post('/v1/orders/:orderId/credit/release', staffCommand(deps, 'credit.release', resolve, authorize('release'),
    (tx, permit, { params, body }) => submit(tx, permit, uuid.parse(params.orderId), { ...body, kind: 'release' })));
  app.post('/v1/ops/orders/:orderId/credit/apply', staffCommand(deps, 'credit.apply', resolve, authorize('apply'),
    (tx, permit, { params, body }) => submit(tx, permit, uuid.parse(params.orderId), { ...body, kind: 'apply' })));
};
