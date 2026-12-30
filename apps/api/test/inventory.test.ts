import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../src/db/pool';
import {
  commitReservations, getAvailability, normalizeReservationItems, recordDisposition, releaseReservations, reserveStock,
} from '../src/modules/inventory/stock';
import { api, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, STOCK_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const { people } = SANDBOX_IDS;
const { listings } = CATALOG_IDS;

describe('inventory validation', () => {
  const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('combines equivalent UUIDs and orders stock IDs deterministically', () => {
    expect(normalizeReservationItems([
      { stockItemId: second, quantity: 1 },
      { stockItemId: first, quantity: 2 },
      { stockItemId: first.toUpperCase(), quantity: 3 },
    ])).toEqual([{ stockItemId: first, quantity: 5 }, { stockItemId: second, quantity: 1 }]);
  });

  it('rejects empty, malformed, nonpositive, fractional and overflowing batches', () => {
    const item = { stockItemId: first, quantity: 1 };
    expect(() => normalizeReservationItems([])).toThrow('invalid_stock_items');
    expect(() => normalizeReservationItems([{ ...item, stockItemId: 'bad' }])).toThrow('invalid_stock_item');
    for (const quantity of [0, -1, 1.5, NaN, Infinity, 2_147_483_648]) {
      expect(() => normalizeReservationItems([{ ...item, quantity }])).toThrow('invalid_stock_quantity');
    }
    expect(() => normalizeReservationItems([item, { ...item, quantity: 2_147_483_647 }])).toThrow('invalid_stock_quantity');
  });
});

describe('inventory with owned PostgreSQL', () => {
  let sb: Sandbox;

  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });

  const now = () => sb.clock.now();
  const oneBrownie = (): Parameters<typeof reserveStock>[1]['items'] => [{ stockItemId: STOCK_IDS.brownies, quantity: 1 }];
  const reserve = (sellerOrderId: string, items = oneBrownie()) =>
    withTx(sb.deps.pool, (tx) => reserveStock(tx, { sellerOrderId, items, now: now() }));
  const commit = (sellerOrderId: string) => withTx(sb.deps.pool, (tx) => commitReservations(tx, { sellerOrderId, now: now() }));
  const release = (sellerOrderId: string) =>
    withTx(sb.deps.pool, (tx) => releaseReservations(tx, { sellerOrderId, reason: 'Synthetic release', now: now() }));
  const disposition = (sellerOrderId: string, outcome: 'return_to_stock' | 'waste', actorId: string = people.makerA) =>
    withTx(sb.deps.pool, (tx) => recordDisposition(tx, { sellerOrderId, disposition: outcome, actorId, reason: 'Synthetic decision', now: now() }));
  const availability = (listingId: string = listings.brownies) => getAvailability(sb.deps.pool, listingId);
  const movementsFor = async (orderId: string) => (await sb.deps.pool.query(
    'SELECT kind, quantity FROM stock_movements WHERE seller_order_id = $1 ORDER BY kind', [orderId],
  )).rows;

  it('gives the last tray to exactly one of 50 concurrent buyers', async () => {
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => reserve(randomUUID())));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected).toHaveLength(49);
    for (const result of rejected) expect(result.reason).toMatchObject({
      code: 'insufficient_stock', details: { stockItemId: STOCK_IDS.brownies, available: 0 },
    });
    expect(await availability()).toMatchObject({ onHand: 1, held: 1, available: 0 });
    expect((await sb.deps.pool.query('SELECT status, quantity FROM reservations')).rows).toEqual([{ status: 'held', quantity: 1 }]);
  });

  it('locks reverse-ordered inputs by ascending stock UUID before changing anything', async () => {
    const holder = await sb.deps.pool.connect();
    const buyer = await sb.deps.pool.connect();
    const sellerOrderId = randomUUID();
    try {
      await holder.query('BEGIN');
      await buyer.query('BEGIN');
      const holderPid: number = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const buyerPid: number = (await buyer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      await holder.query('SELECT id FROM stock_items WHERE id = $1 FOR UPDATE', [STOCK_IDS.brownies]);
      const pending = reserveStock(buyer, { sellerOrderId, now: now(), items: [
        { stockItemId: STOCK_IDS.maamoul, quantity: 1 }, ...oneBrownie(),
      ] }).then(() => null, (error: unknown) => error);
      await vi.waitFor(async () => {
        const { rows } = await sb.deps.pool.query(
          'SELECT $2::int = ANY(pg_blocking_pids($1)) AS blocking', [buyerPid, holderPid],
        );
        expect(rows[0].blocking).toBe(true);
      }, { timeout: 5000, interval: 20 });
      const stillFree = await holder.query('SELECT held FROM stock_items WHERE id = $1 FOR UPDATE NOWAIT', [STOCK_IDS.maamoul]);
      expect(stillFree.rows).toEqual([{ held: 0 }]);
      await holder.query('COMMIT');
      expect(await pending).toBe(null);
      await buyer.query('COMMIT');
    } finally {
      await Promise.all([holder.query('ROLLBACK'), buyer.query('ROLLBACK')]);
      holder.release();
      buyer.release();
    }
    expect(await availability()).toMatchObject({ onHand: 1, held: 1, available: 0 });
    expect(await availability(listings.maamoul)).toMatchObject({ onHand: 5, held: 1, available: 4 });
  });

  it('leaves the whole batch untouched when a later item is short even if the caller commits a rejection', async () => {
    const sellerOrderId = randomUUID();
    await withTx(sb.deps.pool, async (tx) => {
      await expect(reserveStock(tx, { sellerOrderId, now: now(), items: [
        ...oneBrownie(), { stockItemId: STOCK_IDS.maamoul, quantity: 6 },
      ] })).rejects.toMatchObject({ code: 'insufficient_stock', details: { stockItemId: STOCK_IDS.maamoul, available: 5 } });
    });
    expect(await availability()).toMatchObject({ onHand: 1, held: 0, available: 1 });
    expect(await availability(listings.maamoul)).toMatchObject({ onHand: 5, held: 0, available: 5 });
    expect((await sb.deps.pool.query('SELECT id FROM reservations')).rows).toEqual([]);
  });

  it('replays a concurrent equivalent reservation and rejects changed or resolved replays', async () => {
    const sellerOrderId = randomUUID();
    await Promise.all([
      reserve(sellerOrderId, [...oneBrownie(), { stockItemId: STOCK_IDS.maamoul, quantity: 2 }]),
      reserve(sellerOrderId, [{ stockItemId: STOCK_IDS.maamoul, quantity: 1 }, ...oneBrownie(),
        { stockItemId: STOCK_IDS.maamoul, quantity: 1 }]),
    ]);
    expect(await availability(listings.maamoul)).toMatchObject({ held: 2, available: 3 });
    await expect(reserve(sellerOrderId)).rejects.toMatchObject({ code: 'reservation_items_changed' });
    expect(await release(sellerOrderId)).toBe(3);
    await expect(reserve(sellerOrderId, [...oneBrownie(), { stockItemId: STOCK_IDS.maamoul, quantity: 2 }]))
      .rejects.toMatchObject({ code: 'reservation_already_resolved' });
    expect(await availability()).toMatchObject({ held: 0, available: 1 });
  });

  it('releases exactly once across concurrent retries and refuses later commit', async () => {
    const orderId = randomUUID();
    await reserve(orderId);
    expect((await Promise.all([release(orderId), release(orderId)])).sort()).toEqual([0, 1]);
    expect(await commit(orderId)).toBe('not_held');
    expect(await availability()).toMatchObject({ onHand: 1, held: 0, available: 1 });
    expect(await movementsFor(orderId)).toEqual([]);
  });

  it('commits exactly once across concurrent retries and appends one immutable sale movement', async () => {
    const orderId = randomUUID();
    await reserve(orderId);
    expect((await Promise.all([commit(orderId), commit(orderId)])).sort()).toEqual(['already_committed', 'committed']);
    expect(await release(orderId)).toBe(0);
    expect(await availability()).toMatchObject({ onHand: 0, held: 0, available: 0 });
    expect(await movementsFor(orderId)).toEqual([{ kind: 'sale_commit', quantity: 1 }]);
    await expect(sb.deps.pool.query('UPDATE stock_movements SET quantity = 9 WHERE seller_order_id = $1', [orderId]))
      .rejects.toThrow(/append-only/);
    await expect(sb.deps.pool.query('DELETE FROM stock_movements WHERE seller_order_id = $1', [orderId]))
      .rejects.toThrow(/append-only/);
  });

  it('serializes commit against release so only one resolution takes effect', async () => {
    const orderId = randomUUID();
    await reserve(orderId);
    const [committed, released] = await Promise.all([commit(orderId), release(orderId)]);
    if (committed === 'committed') {
      expect(released).toBe(0);
      expect(await availability()).toMatchObject({ onHand: 0, held: 0, available: 0 });
      expect(await movementsFor(orderId)).toEqual([{ kind: 'sale_commit', quantity: 1 }]);
    } else {
      expect(committed).toBe('not_held');
      expect(released).toBe(1);
      expect(await availability()).toMatchObject({ onHand: 1, held: 0, available: 1 });
      expect(await movementsFor(orderId)).toEqual([]);
    }
  });

  it('allows one maker-owned disposition of committed stock across conflicting resolutions', async () => {
    const orderId = randomUUID();
    await reserve(orderId);
    expect(await disposition(orderId, 'return_to_stock')).toBe(0);
    await commit(orderId);
    await expect(disposition(orderId, 'return_to_stock', people.makerB)).rejects.toMatchObject({ code: 'stock_reservation_not_found' });
    const [returned, wasted] = await Promise.all([disposition(orderId, 'return_to_stock'), disposition(orderId, 'waste')]);
    expect(returned + wasted).toBe(1);
    expect(await disposition(orderId, 'return_to_stock')).toBe(0);
    expect(await movementsFor(orderId)).toEqual(returned
      ? [{ kind: 'return_to_stock', quantity: 1 }, { kind: 'sale_commit', quantity: 1 }]
      : [{ kind: 'sale_commit', quantity: 1 }, { kind: 'waste', quantity: 1 }]);
    expect(await availability()).toMatchObject({ onHand: returned, available: returned });
  });

  it('records someone who acts for the maker as the one who acted, and only for food of the maker they name', async () => {
    const orderId = randomUUID();
    await reserve(orderId);
    await commit(orderId);
    const forMaker = (makerId?: string) => withTx(sb.deps.pool, (tx) => recordDisposition(tx, {
      sellerOrderId: orderId, disposition: 'waste', actorId: people.support, makerId, reason: 'Synthetic decision', now: now() }));
    await expect(forMaker()).rejects.toMatchObject({ code: 'stock_reservation_not_found' });
    await expect(forMaker(CATALOG_IDS.makers.b)).rejects.toMatchObject({ code: 'stock_reservation_not_found' });
    expect(await forMaker(CATALOG_IDS.makers.a)).toBe(1);
    expect(await forMaker(CATALOG_IDS.makers.a)).toBe(0);
    expect((await sb.deps.pool.query("SELECT kind, quantity, actor_id FROM stock_movements WHERE seller_order_id = $1 AND kind <> 'sale_commit'", [orderId])).rows)
      .toEqual([{ kind: 'waste', quantity: 1, actor_id: people.support }]);
    expect(await availability()).toMatchObject({ onHand: 0, available: 0 });
  });

  it('adds stock for the owner only, rejects invalid quantities and replays a command', async () => {
    const url = `/v1/listings/${listings.brownies}/stock`;
    const body = { quantity: 2, reason: 'Synthetic morning batch' };
    const options = { idempotencyKey: 'o3-stock-batch-001' };
    const results = await Promise.all([
      api(sb, people.makerA, 'POST', url, body, options), api(sb, people.makerA, 'POST', url, body, options),
    ]);
    for (const result of results) expect(result).toMatchObject({ status: 200, body: { onHand: 3, held: 0, available: 3 } });
    expect(results.map((result) => result.headers['idempotent-replayed']).sort()).toEqual(['false', 'true']);
    expect((await api(sb, people.makerB, 'POST', url, body)).status).toBe(404);
    expect((await api(sb, people.makerB, 'GET', url)).status).toBe(404);
    expect((await api(sb, null, 'GET', url)).status).toBe(401);
    for (const quantity of [0, -1, 1.5, 501]) {
      expect((await api(sb, people.makerA, 'POST', url, { ...body, quantity })).status).toBe(422);
    }
    const own = await api(sb, people.makerA, 'GET', url);
    expect(own.headers['cache-control']).toBe('no-store');
    expect(own.body).toMatchObject({ onHand: 3, available: 3 });
    expect(own.body.movements).toHaveLength(2);
    expect(own.body.movements).toContainEqual(expect.objectContaining({ kind: 'batch_add', quantity: 2, reason: body.reason }));
  });
});
