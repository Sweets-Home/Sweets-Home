import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountBalance, ACCOUNTS } from '../src/modules/ledger/journals';
import { getAvailability } from '../src/modules/inventory/stock';
import { api, checkoutOne, deliverEvent, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

describe('confirmed maker cancellation and owed refunds', () => {
  let sb: Sandbox | undefined;
  const world = () => sb!;
  const confirmed = () => placeConfirmedOrder(world(), P.buyer1, brownies);
  const cancel = (orderId: string, expectedVersion: number, options: { person?: string; key?: string; disposition?: 'waste' | 'return_to_stock' } = {}) =>
    api(world(), options.person ?? P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`,
      { expectedVersion, reason: 'Oven lost power', disposition: options.disposition ?? 'waste' }, { idempotencyKey: options.key });
  const rows = async (sql: string, args: unknown[] = []) => (await world().deps.pool.query(sql, args)).rows;
  const refundRows = (id: string) => rows(`SELECT r.id, r.status, r.operation_key, r.provider_object_id, r.retry_of,
    rr.id AS obligation, rr.amount_minor FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id
    WHERE rr.seller_order_id = $1 ORDER BY r.attempt_no`, [id]);
  const balance = (account: string, maker?: string) => accountBalance(world().deps.pool, account, maker, 'USD');
  const reconcile = () => api(world(), P.founderA, 'POST', '/v1/ops/reconciliation/runs', { marketId, localDate: '2026-12-07' });

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(world(), P.buyer1);
  });

  afterEach(async () => {
    await sb?.app.close();
    sb = undefined;
  });

  it('returns stock and reserves one full refund across concurrent commands and signed event replays', async () => {
    const id = await confirmed();
    const { body: { version } } = await getOrderAs(world(), P.makerA, id);
    const key = 'cancel-maker-parallel-key';
    const request = () => cancel(id, version, { key, disposition: 'return_to_stock' });
    const replies = await Promise.all([request(), request()]);
    replies.push(await cancel(id, version, { disposition: 'return_to_stock' }));
    expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 409]);
    expect(replies[0].body).toMatchObject({ status: 'canceled', cancelReason: 'maker_canceled' });
    expect(replies[0].body).toEqual(replies[1].body);
    expect(replies.slice(0, 2).map((r) => r.headers['idempotent-replayed']).sort()).toEqual(['false', 'true']);
    expect(await refundRows(id)).toEqual([expect.objectContaining({ status: 'due', amount_minor: 2120 })]);
    expect(await balance(ACCOUNTS.refundObligation)).toBe(-2120);
    await drain(world());
    const [refund] = await refundRows(id);
    expect(refund).toMatchObject({ status: 'settled', amount_minor: 2120 });
    const replay = await deliverEvent(world(), 'refund.updated', refund.provider_object_id);
    expect(replay.status).toBeLessThan(300);
    await drain(world());
    expect(world().fake.calls.createRefund).toHaveLength(1);
    expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', [id])).toEqual([{ status: 'reversed' }]);
    expect(await rows("SELECT kind FROM stock_movements WHERE seller_order_id = $1 AND kind IN ('return_to_stock','waste')", [id]))
      .toEqual([{ kind: 'return_to_stock' }]);
    expect((await getAvailability(world().deps.pool, C.listings.brownies)).available).toBe(1);
    for (const account of [ACCOUNTS.commissionRevenue, ACCOUNTS.serviceFeeRevenue, ACCOUNTS.taxPayable, ACCOUNTS.refundObligation]) {
      expect(await balance(account)).toBe(0);
    }
    expect(await balance(ACCOUNTS.makerPayable, C.makers.a)).toBe(91);
    expect(await rows("SELECT action FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled_by_maker'", [id])).toHaveLength(1);
  });


  it('locks its own stock and what an agreed change holds in one sorted step', async () => {
    const { deps: { pool } } = world();
    const id = await placeConfirmedOrder(world(), P.buyer1, { ...brownies, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
    const at = `/v1/orders/${id}`;
    const change = await api(world(), P.buyer1, 'POST', `${at}/changes`, { expectedVersion: 1, note: 'Synthetic change' });
    const revision = await api(world(), P.makerA, 'POST', `${at}/revisions`, { expectedVersion: 1, changeId: change.body.changeId, deltaMinor: 2120,
      lines: [{ listingVersionId: C.versions.maamoul, quantity: 1, unitPriceMinor: 1800 }, { listingVersionId: C.versions.brownies, quantity: 1, unitPriceMinor: 2000 }] });
    expect(revision.status, JSON.stringify(revision.body)).toBe(201);
    for (const person of [P.buyer1, P.makerA]) {
      expect((await api(world(), person, 'POST', `${at}/revisions/${revision.body.revisionId}/votes`, { expectedVersion: revision.body.version, decision: 'approve' })).status).toBe(200);
    }
    const { body: { version } } = await getOrderAs(world(), P.makerA, id);
    // The extra tray comes first in id order. While somebody else holds it, the cancellation must not already hold the order's own stock.
    const holder = await pool.connect();
    let canceled: ReturnType<typeof cancel>;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM stock_items WHERE id = $1 FOR UPDATE', [STOCK_IDS.brownies]);
      canceled = cancel(id, version);
      await vi.waitFor(async () => {
        const { rows: [{ waiting }] } = await pool.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
        expect(waiting).toBe(1);
      }, { timeout: 8000, interval: 10 });
      await holder.query('SELECT 1 FROM stock_items WHERE id = $1 FOR UPDATE NOWAIT', [STOCK_IDS.maamoul]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect((await canceled).status).toBe(200);
    await drain(world());
    expect(await rows('SELECT id FROM stock_items WHERE held <> 0')).toEqual([]);
  });

  it('allows one cancellation when the maker races two independent request keys', async () => {
    const id = await confirmed();
    const { body: { version } } = await getOrderAs(world(), P.makerA, id);
    const replies = await Promise.all([cancel(id, version), cancel(id, version)]);
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(await refundRows(id)).toEqual([expect.objectContaining({ status: 'due', amount_minor: 2120 })]);
    expect(await rows("SELECT kind FROM journals WHERE seller_order_id = $1 AND kind = 'maker_cancel_reversal'", [id]))
      .toEqual([{ kind: 'maker_cancel_reversal' }]);
    expect(await rows("SELECT kind FROM stock_movements WHERE seller_order_id = $1 AND kind = 'waste'", [id]))
      .toEqual([{ kind: 'waste' }]);
  });

  it('keeps order ownership private and rejects cancellation before confirmation', async () => {
    const { body } = await checkoutOne(world(), P.buyer1, brownies);
    const id = body.orders[0].sellerOrderId;
    await releaseToMaker(world());
    const { body: { version } } = await getOrderAs(world(), P.makerA, id);
    expect((await cancel(id, version)).status).toBe(409);
    expect((await cancel(id, version, { person: P.makerB })).status).toBe(404);
    expect((await cancel(id, version, { person: P.buyer1 })).status).toBe(404);
    expect(await refundRows(id)).toEqual([]);
  });

  it('reverses a late fee exactly once after a maker recorded waste', async () => {
    world().fake.deferFees = true;
    const id = await confirmed();
    const { body: { version } } = await getOrderAs(world(), P.makerA, id);
    expect((await cancel(id, version)).status).toBe(200);
    await drain(world());
    expect(await balance(ACCOUNTS.makerPayable, C.makers.a)).toBe(0);
    expect((await getAvailability(world().deps.pool, C.listings.brownies)).available).toBe(0);
    expect((await reconcile()).body).toMatchObject({ matched: 2, openExceptions: [] });
    expect((await reconcile()).body).toMatchObject({ matched: 2, importedNew: 0, openExceptions: [] });
    expect(await balance(ACCOUNTS.processingExpense)).toBe(91);
    expect(await balance(ACCOUNTS.makerPayable, C.makers.a)).toBe(91);
    expect(await rows('SELECT amount_minor FROM maker_adjustments WHERE seller_order_id = $1', [id])).toEqual([{ amount_minor: -91 }]);
  });

  it('reuses the existing cash obligation when Finance re-sends a verified failure concurrently', async () => {
    world().fake.scriptRefunds('fail');
    const id = await confirmed();
    const { body: { version } } = await getOrderAs(world(), P.makerA, id);
    expect((await cancel(id, version)).status).toBe(200);
    await drain(world());
    const [failed] = await refundRows(id);
    expect(failed).toMatchObject({ status: 'failed', amount_minor: 2120 });
    expect(await balance(ACCOUNTS.refundObligation)).toBe(-2120);
    const retry = (person: string, key?: string) => api(world(), person, 'POST', `/v1/ops/refunds/${failed.id}/retry`,
      { reason: 'Issuer verified prior failure' }, { idempotencyKey: key });
    expect((await retry(P.support)).status).toBe(403);
    const keys = ['refund-retry-first', 'refund-retry-second'];
    const replies = await Promise.all(keys.map((key) => retry(P.founderA, key)));
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409]);
    const winnerIndex = replies.findIndex((r) => r.status === 201);
    const winningKey = keys[winnerIndex];
    const sameKey = await retry(P.founderA, winningKey);
    expect(sameKey.body).toEqual(replies[winnerIndex].body);
    expect(sameKey.headers['idempotent-replayed']).toBe('true');
    const [original, successor] = await refundRows(id);
    expect(original.status).toBe('superseded');
    expect(successor).toMatchObject({ status: 'due', obligation: original.obligation, retry_of: original.id, amount_minor: 2120 });
    expect(successor.operation_key).not.toBe(original.operation_key);
    await drain(world());
    expect(await balance(ACCOUNTS.refundObligation)).toBe(0);
    expect(world().fake.calls.createRefund).toHaveLength(2);
    expect(await rows("SELECT id FROM journals WHERE seller_order_id = $1 AND kind = 'refund_settled'", [id])).toHaveLength(1);
    await rows("UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'synthetic grant revocation' WHERE person_id = $1 AND role = 'FIN'", [P.founderA, world().clock.now(), P.founderB]);
    expect((await retry(P.founderA, winningKey)).status).toBe(403);
  });
});
