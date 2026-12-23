import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { scheduleProjectionWeeks } from '../../src/platform/projection-weeks';
import { accept, api, checkoutOne, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedTierPolicies } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { a, b } = CATALOG_IDS.makers;
const { people, markets } = SANDBOX_IDS;
const localStart = '2026-12-07';
const cutoff = '2026-12-14T05:00:00.000Z';

describe('P05-08B elapsed sandbox week scheduling', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { vi.restoreAllMocks(); await sb?.app.close(); });

  const schedule = (makerIds: string[], monday = localStart) =>
    scheduleProjectionWeeks(sb.deps, { makerIds, localStart: monday });
  const jobs = async () => (await sb.deps.pool.query(`SELECT kind,operation_key,payload,due_at,status,attempts
    FROM jobs WHERE kind='tier.close' ORDER BY operation_key`)).rows;

  it('rejects incompatible workers, forged scope, invalid Mondays and oversized input before connecting', async () => {
    const { deps } = sb;
    const connect = vi.spyOn(deps.pool, 'connect');
    for (const worker of [
      { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const } },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, config: { ...deps.config, APP_ENV: 'production' as typeof deps.config.APP_ENV } },
      { ...deps, payments: new FencedPaymentProvider() },
      { ...deps, payments: { name: 'fake', environment: 'test' } },
    ]) {
      await expect(scheduleProjectionWeeks(worker, { makerIds: [a], localStart })).rejects.toThrow(/fenced/);
    }
    for (const date of ['2026-12-06', '2026-12-08', '2026-12-7', '2026-02-30', cutoff]) {
      await expect(schedule([a], date)).rejects.toThrow();
    }
    for (const ids of [[], ['bad'], Array(101).fill(a)]) await expect(schedule(ids)).rejects.toThrow();
    const forged = { makerIds: [a], localStart, marketId: markets.pilot, timezone: 'UTC', now: cutoff };
    await expect(scheduleProjectionWeeks(deps, forged)).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ['2027-03-08', '2027-03-08T05:00:00.000Z', '2027-03-15T04:00:00.000Z', 167],
    ['2027-11-01', '2027-11-01T04:00:00.000Z', '2027-11-08T05:00:00.000Z', 169],
  ] as const)('closes an empty week of %s at exactly the local cutoff', async (monday, start, end, hours) => {
    const db = sb.deps.pool;
    await withTx(db, seedTierPolicies);
    await expect(schedule([a], monday)).rejects.toThrow(/not ended/);
    sb.clock.set(new Date(Date.parse(end) - 1).toISOString());
    await expect(schedule([a], monday)).rejects.toThrow(/not ended/);
    expect(await jobs()).toEqual([]);
    sb.clock.advance(1);
    const worker = { ...sb.deps, config: { ...sb.deps.config, APP_ENV: 'sandbox' as const } };
    const results = await Promise.all([
      schedule([b, a, b], monday),
      scheduleProjectionWeeks(worker, { makerIds: [a, b], localStart: monday }),
    ]);
    expect(results.map(r => r.queued).sort()).toEqual([0, 2]);
    expect(await jobs()).toEqual([a, b].map(makerId => ({
      kind: 'tier.close', operation_key: 'tier.close:' + makerId + ':' + monday, payload: { makerId, localStart: monday },
      due_at: new Date(end), status: 'ready', attempts: 0,
    })));
    expect(await schedule([a, b], monday)).toEqual({ queued: 0 });
    expect((await db.query('SELECT id FROM maker_weeks')).rows).toEqual([]);
    expect(await drain(sb)).toBe(2);
    const versions = await db.query(`SELECT maker_id,market_id,timezone,currency,starts_at,ends_at,qualifying_count,state,version
      FROM maker_weeks ORDER BY maker_id`);
    expect(versions.rows).toEqual([a, b].map(maker_id => ({
      maker_id, market_id: markets.pilot, timezone: 'America/New_York', currency: 'USD', starts_at: new Date(start),
      ends_at: new Date(end), qualifying_count: 0, state: 'closed', version: 1,
    })));
    expect((+versions.rows[0].ends_at - +versions.rows[0].starts_at) / 3600000).toBe(hours);
    expect(await schedule([b, a], monday)).toEqual({ queued: 0 });
    expect(await drain(sb)).toBe(0);
    expect((await db.query("SELECT id FROM outbox WHERE event_type='tier.week_closed'")).rows).toHaveLength(2);
    expect((await db.query('SELECT id FROM journals')).rows).toEqual([]);
  });

  it('rejects missing opening terms and invalid pilot scopes atomically', async () => {
    const db = sb.deps.pool;
    sb.clock.set(cutoff);
    await expect(schedule([a])).rejects.toThrow(/opening policy/);
    await db.query(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,author_id,reason,created_at)
      VALUES('local_area',$1,1,4,7,$2,'America/New_York',$3,'next Monday',$4)`,
    [markets.pilot, cutoff, people.founderA, '2026-12-01T00:00:00Z']);
    await expect(schedule([a])).rejects.toThrow(/opening policy/);
    await withTx(db, seedTierPolicies);
    await expect(schedule([a, randomUUID()])).rejects.toThrow(/maker/);
    await db.query("UPDATE makers SET status='restricted' WHERE id=$1", [b]);
    await expect(schedule([a, b])).rejects.toThrow(/ineligible/);
    await db.query("UPDATE makers SET status='active',activated_at=$2 WHERE id=$1", [b, cutoff]);
    await expect(schedule([a, b])).rejects.toThrow(/ineligible/);
    await db.query("UPDATE markets SET state='paused' WHERE id=$1", [markets.pilot]);
    await expect(schedule([a])).rejects.toThrow(/ineligible/);
    await db.query("UPDATE markets SET state='active',timezone='UTC' WHERE id=$1", [markets.pilot]);
    await expect(schedule([a])).rejects.toThrow(/pilot/);
    expect(await jobs()).toEqual([]);
  });

  it('keeps earned history after suspension and leaves a closed version to the correction path', async () => {
    const db = sb.deps.pool;
    await withTx(db, seedTierPolicies);
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
      VALUES('fixture',gen_random_uuid(),'weekly close',1,$1,'basic',$2,$2)`, [a, sb.clock.now()]);
    await setupPayment(sb, people.buyer1);
    const order = await checkoutOne(sb, people.buyer1,
      { makerId: a, listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
    expect(order.status).toBe(201);
    const id: string = order.body.orders[0].sellerOrderId;
    await withTx(db, tx => enableSandboxCommission(tx, sb.deps, id));
    await releaseToMaker(sb);
    expect((await accept(sb, people.makerA, id)).status).toBe(202);
    await drain(sb);
    const handoff = await api(sb, people.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code');
    expect(handoff.status).toBe(200);
    const { code } = handoff.body;
    expect((await api(sb, people.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
    const { rows: [event] } = await db.query("SELECT id FROM outbox WHERE event_type='order.completed'");
    await withTx(db, tx => projectQualification(tx, sb.clock, event.id));
    await db.query("UPDATE makers SET status='restricted' WHERE id=$1", [a]);
    sb.clock.set(cutoff);
    await withTx(db, tx => calculateWeek(tx, { makerId: b, localStart }, sb.clock));
    expect(await schedule([a, b])).toEqual({ queued: 1 });
    expect(await jobs()).toMatchObject([{ payload: { makerId: a, localStart } }]);
    await drain(sb);
    expect((await db.query('SELECT maker_id,state,qualifying_count FROM maker_weeks ORDER BY maker_id')).rows)
      .toEqual([{ maker_id: a, state: 'closed', qualifying_count: 1 }, { maker_id: b, state: 'closed', qualifying_count: 0 }]);
  });

  it('requires reconciliation for terminal jobs without a closed week', async () => {
    const db = sb.deps.pool;
    await withTx(db, seedTierPolicies);
    sb.clock.set(cutoff);
    const key = 'tier.close:' + b + ':' + localStart;
    await db.query(`INSERT INTO jobs(kind,operation_key,payload,status,due_at,max_attempts,attempts,created_at,updated_at)
      VALUES('tier.close',$1,$2,'dead',$3,8,8,$3,$3)`, [key, JSON.stringify({ makerId: b, localStart }), cutoff]);
    for (const status of ['dead', 'done']) {
      await db.query('UPDATE jobs SET status=$2 WHERE operation_key=$1', [key, status]);
      const before = await jobs();
      await expect(schedule([a, b])).rejects.toThrow(/reconciliation/);
      expect(await jobs()).toEqual(before);
    }
  });

  it('rolls back if the restore fence changes or a conflicting job owns a scheduled key', async () => {
    const db = sb.deps.pool;
    await withTx(db, seedTierPolicies);
    sb.clock.set(cutoff);
    const config = { ...sb.deps.config };
    const clock = { now() { config.RESTORE_FENCE = '1'; return sb.clock.now(); } };
    await expect(scheduleProjectionWeeks({ ...sb.deps, config, clock }, { makerIds: [a], localStart }))
      .rejects.toThrow(/fenced/);
    expect(await jobs()).toEqual([]);
    await db.query(`INSERT INTO jobs(kind,operation_key,payload,status,due_at,max_attempts,created_at,updated_at)
      VALUES('tier.close',$1,'{}','ready',$2,8,$2,$2)`, ['tier.close:' + b + ':' + localStart, cutoff]);
    const before = await jobs();
    await expect(schedule([a, b])).rejects.toThrow(/conflict/);
    expect(await jobs()).toEqual(before);
  });
});
