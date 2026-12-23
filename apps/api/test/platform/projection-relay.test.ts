import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { recordOutcome } from '../../src/modules/operations/trust/outcomes';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { relayProjections } from '../../src/platform/projection-relay';
import { accept, api, checkoutOne, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedTierPolicies } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people } = SANDBOX_IDS;
const makerId = CATALOG_IDS.makers.a;
const none = { qualifications: 0, weekChanges: 0, trustRefreshes: 0 };

describe('P05-15D explicit sandbox projection relay', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { vi.restoreAllMocks(); await sb?.app.close(); });

  const relay = (eventIds: string[], qualificationLimit = 0) =>
    relayProjections(sb.deps, { eventIds, qualificationLimit });
  const outbox = async () => (await sb.deps.pool.query('SELECT * FROM outbox ORDER BY id')).rows;
  const jobs = async () => (await sb.deps.pool.query(`SELECT kind,operation_key,payload,status FROM jobs
    WHERE kind LIKE 'tier.%' OR kind LIKE 'trust.%' ORDER BY operation_key`)).rows;
  async function event(kind: string) {
    const { rows } = await sb.deps.pool.query<{ id: string }>('SELECT id FROM outbox WHERE event_type=$1', [kind]);
    expect(rows).toHaveLength(1);
    return rows[0].id;
  }

  async function completedOrder() {
    const db = sb.deps.pool;
    const now = sb.clock.now();
    await withTx(db, seedTierPolicies);
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
      VALUES('fixture',gen_random_uuid(),'relay',1,$1,'basic',$2,$2)`, [makerId, now]);
    await db.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
      window_days,valid_from,author_id,reason,created_at) VALUES(1,20,10,9500,48,90,$1,$2,'relay fixture',$1)`,
    [now, people.founderA]);
    await setupPayment(sb, people.buyer1);
    const order = await checkoutOne(sb, people.buyer1,
      { makerId, listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
    expect(order.status).toBe(201);
    const id: string = order.body.orders[0].sellerOrderId;
    await withTx(db, tx => enableSandboxCommission(tx, sb.deps, id));
    await releaseToMaker(sb);
    expect((await accept(sb, people.makerA, id)).status).toBe(202);
    await drain(sb);
    const { code } = (await api(sb, people.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code')).body;
    expect((await api(sb, people.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
    return id;
  }

  it('fences restores, Stripe, non-sandboxes and adapter lookalikes before touching the pool', async () => {
    const { deps } = sb;
    const connect = vi.spyOn(deps.pool, 'connect');
    for (const runtime of [
      { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const } },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, config: { ...deps.config, APP_ENV: 'production' as typeof deps.config.APP_ENV } },
      { ...deps, payments: new FencedPaymentProvider() },
      { ...deps, payments: { name: 'fake', environment: 'test' } },
    ]) {
      await expect(relayProjections(runtime, { eventIds: [], qualificationLimit: 1 })).rejects.toThrow(/fenced/);
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it('rejects unbounded, malformed or caller-classified work before connecting', async () => {
    const connect = vi.spyOn(sb.deps.pool, 'connect');
    const id = randomUUID();
    for (const limit of [-1, 101, 0.5, NaN]) await expect(relay([], limit)).rejects.toThrow();
    await expect(relay(Array(101).fill(id))).rejects.toThrow();
    await expect(relay(['invalid'])).rejects.toThrow();
    const forged = { eventIds: [id], qualificationLimit: 1, eventType: 'qualification.changed' };
    await expect(relayProjections(sb.deps, forged)).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it('delivers committed IDs once under concurrent replay, limits each scan and drains the real workers', async () => {
    const id = await completedOrder();
    const db = sb.deps.pool;
    const completed = await event('order.completed');
    const confirmed = await event('order.confirmed');
    sb.clock.set('2026-12-14T05:00:00.000Z');
    await drain(sb);
    expect(await jobs()).toEqual([]);
    const original = await outbox();
    expect(await relay([confirmed])).toEqual(none);
    expect(await relay([], 1)).toEqual({ ...none, qualifications: 1 });
    expect(await jobs()).toHaveLength(1);
    const first = await Promise.all([
      relay([completed, completed.toUpperCase()], 1),
      relayProjections({ ...sb.deps, config: { ...sb.deps.config, APP_ENV: 'sandbox' } },
        { eventIds: [completed], qualificationLimit: 1 }),
    ]);
    expect(first.map(r => r.qualifications).sort()).toEqual([0, 1]);
    expect(first.map(r => r.trustRefreshes).sort()).toEqual([0, 1]);
    expect(await relay([completed], 100)).toEqual(none);
    expect(await outbox()).toEqual(original);
    expect(await jobs()).toMatchObject([
      ...[confirmed, completed].sort().map(eventId => ({
        kind: 'tier.qualify', operation_key: 'tier.qualify:' + eventId, payload: { eventId }, status: 'ready',
      })),
      { kind: 'trust.refresh', payload: { makerId, inputVersion: 1 }, status: 'ready' },
    ]);
    await drain(sb);
    const change = await event('qualification.changed');
    const next = await outbox();
    const second = await Promise.all([relay([change, change]), relay([change])]);
    expect(second.map(r => r.weekChanges).sort()).toEqual([0, 1]);
    expect(await outbox()).toEqual(next);
    await drain(sb);
    expect(await relay([change, completed], 100)).toEqual(none);
    expect((await db.query('SELECT seller_order_id,counts FROM qualification_current')).rows)
      .toEqual([{ seller_order_id: id, counts: true }]);
    expect((await db.query('SELECT maker_id,state,qualifying_count FROM maker_weeks')).rows)
      .toEqual([{ maker_id: makerId, state: 'closed', qualifying_count: 1 }]);
    expect((await db.query('SELECT maker_id,input_version FROM trust_snapshots')).rows)
      .toEqual([{ maker_id: makerId, input_version: 1 }]);
    const receipts = await jobs();
    expect(receipts).toHaveLength(4);
    expect(receipts.every(job => job.status === 'done')).toBe(true);
    expect(receipts).toContainEqual(expect.objectContaining({ kind: 'tier.close', operation_key: 'tier.change:' + change }));
  });

  // Use real separate transactions. The hook runs after a successful INSERT
  // while the unique job key is still held until commit or rollback.
  function observeInserts(afterInsert: (kind: unknown) => void | Promise<void>) {
    const connect = vi.fn(async () => {
      const tx = await sb.deps.pool.connect();
      return {
        async query(sql: string, values?: unknown[]) {
          const result = await tx.query(sql, values);
          if (result.rowCount && /INSERT INTO jobs/.test(sql)) await afterInsert(values?.[0]);
          return result;
        },
        release: () => tx.release(),
      };
    });
    return { connect, deps: { ...sb.deps, pool: { connect } as unknown as Pool } };
  }

  it('retries opposite maker batches when distinct committed events contend for the same trust keys', async () => {
    const db = sb.deps.pool;
    await db.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
      window_days,valid_from,author_id,reason,created_at) VALUES(1,20,10,9500,48,90,$1,$2,'relay race',$1)`,
    [sb.clock.now(), people.founderA]);
    await setupPayment(sb, people.buyer1);
    const events = [1, 2, 3, 4].map(i => 'a0000000-0000-4000-8000-00000000000' + i);
    const items = [
      { makerId, makerPersonId: people.makerA, listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 },
      { makerId: CATALOG_IDS.makers.b, makerPersonId: people.makerB, listingVersionId: CATALOG_IDS.versions.ghorayeba, expectedTotalMinor: 1590 },
    ];
    for (const [i, item] of items.entries()) {
      const id = await placeConfirmedOrder(sb, people.buyer1, item);
      const { code } = (await api(sb, people.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code')).body;
      expect((await api(sb, item.makerPersonId, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
      const review = await api(sb, people.buyer1, 'POST', '/v1/orders/' + id + '/review', { stars: 4 });
      expect(review.status).toBe(201);
      // Copy actual event facts into deterministic fixtures. Sorted completion
      // IDs target A then B, whereas sorted rating IDs target B then A.
      const rows = await db.query(`INSERT INTO outbox(id,event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
        SELECT CASE WHEN event_type='order.completed' THEN $1::uuid ELSE $2::uuid END,
          event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at FROM outbox
        WHERE (event_type='order.completed' AND aggregate_id=$3) OR (event_type='review.rating_changed' AND aggregate_id=$4)`,
      [events[i], events[3 - i], id, review.body.reviewId]);
      expect(rows.rowCount).toBe(2);
    }
    const before = await outbox();
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let arrivals = 0;
    const { deps, connect } = observeInserts(async () => {
      if (++arrivals === 2) release();
      await barrier;
    });
    const run = (eventIds: string[]) => relayProjections(deps, { eventIds, qualificationLimit: 0 });
    const result = await Promise.allSettled([run(events.slice(0, 2)), run(events.slice(2))]);
    for (const entry of result) if (entry.status === 'rejected') throw entry.reason;
    expect(result).toEqual(expect.arrayContaining([
      { status: 'fulfilled', value: { ...none, trustRefreshes: 2 } },
      { status: 'fulfilled', value: none },
    ]));
    expect(connect).toHaveBeenCalledTimes(3);
    const saved = await jobs();
    expect(saved).toHaveLength(2);
    expect(saved.map(job => job.payload.makerId).sort()).toEqual(items.map(item => item.makerId).sort());
    expect(await relay(events)).toEqual(none);
    expect(await outbox()).toEqual(before);
  });

  it('bounds complete retries, rechecks the fence, and preserves nonretryable failures', async () => {
    await completedOrder();
    const completed = await event('order.completed');
    const request = { eventIds: [completed], qualificationLimit: 1 };
    for (const [code, attempts] of [['40001', 3], ['40P01', 3], ['23505', 1]] as const) {
      const error = Object.assign(new Error('synthetic failure after insert'), { code });
      const { deps, connect } = observeInserts(kind => { if (kind === 'trust.refresh') throw error; });
      await expect(relayProjections(deps, request)).rejects.toBe(error);
      expect(connect).toHaveBeenCalledTimes(attempts);
      expect(await jobs()).toEqual([]);
    }
    const config = { ...sb.deps.config };
    const abort = observeInserts(() => {
      config.RESTORE_FENCE = '1';
      throw Object.assign(new Error('serialization failure'), { code: '40001' });
    });
    await expect(relayProjections({ ...abort.deps, config }, request)).rejects.toThrow(/fenced/);
    expect(abort.connect).toHaveBeenCalledTimes(1);
    expect(await jobs()).toEqual([]);

    let interrupted = false;
    const success = observeInserts(kind => {
      if (kind === 'trust.refresh' && !interrupted) {
        interrupted = true;
        request.eventIds = [randomUUID()];
        sb.clock.advance(1);
        throw Object.assign(new Error('serialization failure'), { code: '40001' });
      }
    });
    expect(await relayProjections(success.deps, request)).toEqual({ ...none, qualifications: 1, trustRefreshes: 1 });
    expect(success.connect).toHaveBeenCalledTimes(2);
    const rows = await sb.deps.pool.query(`SELECT created_at FROM jobs WHERE kind IN ('tier.qualify','trust.refresh')`);
    expect(rows.rows).toEqual([{ created_at: sb.clock.now() }, { created_at: sb.clock.now() }]);
  });

  it('routes independent score and review changes without enabling a scan or sweep', async () => {
    const id = await completedOrder();
    await withTx(sb.deps.pool, tx => recordOutcome(tx, sb.clock, {
      schemaVersion: 1, eventId: randomUUID(), sellerOrderId: id, version: 1, decidedAt: sb.clock.now().toISOString(),
      evidenceRefs: [randomUUID()], responsibility: 'unresolved', finding: { kind: 'undetermined' },
    }));
    const score = await event('fulfillment.score_changed');
    expect(await relay([score])).toEqual({ ...none, trustRefreshes: 1 });
    await drain(sb);
    expect((await api(sb, people.buyer1, 'POST', '/v1/orders/' + id + '/review', { stars: 4 })).status).toBe(201);
    const review = await event('review.rating_changed');
    expect(await relay([review])).toEqual({ ...none, trustRefreshes: 1 });
    await drain(sb);
    expect(await relay([score, review])).toEqual(none);
    expect((await jobs()).map(job => job.kind)).toEqual(['trust.refresh', 'trust.refresh']);
    expect((await sb.deps.pool.query('SELECT input_version,verified_reviews,star_sum FROM trust_snapshots ORDER BY input_version')).rows)
      .toEqual([{ input_version: 1, verified_reviews: 0, star_sum: 0 }, { input_version: 2, verified_reviews: 1, star_sum: 4 }]);
  });

  it('refuses missing, uncommitted, future or mismatched sources and rolls back a failed mixed batch', async () => {
    const id = await completedOrder();
    const db = sb.deps.pool;
    const completed = await event('order.completed');
    const config = { ...sb.deps.config };
    const clock = { now() { config.RESTORE_FENCE = '1'; return sb.clock.now(); } };
    await expect(relayProjections({ ...sb.deps, config, clock }, { eventIds: [completed], qualificationLimit: 1 }))
      .rejects.toThrow(/fenced/);
    expect(await jobs()).toEqual([]);
    const insert = `INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
      VALUES($1,$2,$3,1,$4,'{}',$5) RETURNING id`;
    const source = [id, SANDBOX_IDS.markets.pilot, sb.clock.now()];
    await withTx(db, async tx => {
      const { rows: [pending] } = await tx.query(insert, ['order.completed', 'seller_order', ...source]);
      await expect(relay([pending.id], 1)).rejects.toThrow(/unavailable/);
    });
    const { rows: [future] } = await db.query(insert, ['review.rating_changed', 'review',
      randomUUID(), SANDBOX_IDS.markets.pilot, new Date(+sb.clock.now() + 60_000)]);
    for (const key of [randomUUID(), future.id]) await expect(relay([key], 1)).rejects.toThrow(/unavailable/);
    for (const kind of ['qualification.changed', 'review.rating_changed', 'order.completed', 'fulfillment.score_changed']) {
      const { rows: [bad] } = await db.query(insert, [kind, 'wrong', ...source]);
      await expect(relay([completed, bad.id], 1)).rejects.toThrow(/aggregate/);
    }
    const { rows: [broken] } = await db.query(insert, ['qualification.changed', 'qualification', ...source]);
    const before = await outbox();
    await expect(relay([completed, broken.id], 1)).rejects.toThrow('missing scoped week change');
    expect(await jobs()).toEqual([]);
    expect(await outbox()).toEqual(before);
  });
});
