import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAKER_RATE_SCHEDULE_VERSION } from '@sah/domain';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { governingPolicy } from '../../src/modules/markets/tier-policy';
import { summarize, weekAt, weekBounds } from '../../src/modules/ledger/tiers/weeks';
import { calculateWeek, handleWeekClose, queueWeekChange, queueWeekClose } from '../../src/modules/ledger/tiers/close';
import { recordAudit } from '../../src/platform/audit';
import { runDueJobs } from '../../src/platform/jobs';
import type { Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot } } = SANDBOX_IDS;
const makerId = CATALOG_IDS.makers.a;
const zone = 'America/New_York';
const key = { makerId, localStart: '2026-03-02' };
const following = { makerId, localStart: '2026-03-09' };
const start = new Date('2026-03-02T05:00:00Z');
const end = new Date('2026-03-09T04:00:00Z');
const mid = new Date('2026-03-05T15:00:00Z');
const origin = new Date('2026-01-05T05:00:00Z');
const plus = (d: Date, ms: number) => new Date(+d + ms);

describe('D3 Monday boundaries independent of payout cadence', () => {
  it.each([['2026-03-02', zone, 167], ['2026-10-26', zone, 169], ['2026-03-02', 'UTC', 168],
    ['2026-10-26', 'UTC', 168]] as const)('resolves both ends of %s in %s', (label, timezone, hours) => {
    const range = weekBounds(label, timezone);
    expect(+range.endsAt - +range.startsAt).toBe(hours * 3600000);
    expect(weekAt(range.startsAt, timezone)).toEqual(range);
    expect(weekAt(plus(range.endsAt, -1), timezone)).toEqual(range);
    expect(weekAt(range.endsAt, timezone).startsAt).toEqual(range.endsAt);
  });
  it('rejects malformed or non-Monday labels and invalid zones', () => {
    for (const bad of ['2026-02-30', '2026-03-03', '2026-3-2']) expect(() => weekBounds(bad, zone)).toThrow();
    expect(() => weekBounds(key.localStart, 'Invalid/Fixture')).toThrow();
  });
});

describe('P05-08 committed week versions', () => {
  let sb: Sandbox;
  let db: Pool;
  let initial: string;
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const compute = (input = key) => withTx(db, tx => calculateWeek(tx, input, sb.clock));
  const history = () => rows('SELECT * FROM maker_weeks WHERE maker_id=$1 ORDER BY local_start,version', [makerId]);
  const handlers = { 'tier.close': handleWeekClose };

  async function policy(scope: string, id: string, at: Date, first = 3, second = 5, version = 1, immediate = false) {
    const [row] = await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'fixture',$10) RETURNING id`,
    [scope, id, version, first, second, at, zone, immediate, p.founderA, immediate ? at : origin]);
    return row.id as string;
  }
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: end.toISOString() }));
    db = sb.deps.pool;
    initial = await policy('global', 'global', origin);
  });
  afterEach(async () => { await sb?.app.close(); });

  async function pair() {
    return withTx(db, async tx => {
      const { rows: [acquisition] } = await tx.query(`WITH link AS (
        INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
        VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
      ), claimant AS (
        INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
        SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
        RETURNING id,link_id
      ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM claimant RETURNING id`, [makerId, p.makerA, origin, p.buyer1]);
      await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
        VALUES($1,1,'acquired',$2,$3,$4)`, [acquisition.id, makerId, p.buyer1, origin]);
      await tx.query('INSERT INTO acquisition_accounts VALUES($1,$2,1)', [acquisition.id, p.buyer1]);
      return acquisition.id as string;
    });
  }

  // Synthetic P05-06 confirmation and P05-07 current proofs use the real scoped foreign keys.
  async function sale(completed: Date, policyId: string | null = initial, acquisition?: string, market = String(pilot)) {
    const id = randomUUID();
    const confirmed = plus(completed, -1);
    await withTx(db, async tx => {
      await tx.query(`WITH session AS (
        INSERT INTO checkout_sessions(customer_id,market_id,client_intent_id,body_digest,payment_method_ref,
          basket_digest,basket_contents_digest,status,created_at)
        VALUES($1,$2,gen_random_uuid(),'fixture','fake',repeat('a',64),repeat('b',64),'complete',$3) RETURNING id
      ) INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,
        net_product_minor,service_fee_minor,total_minor,service_fee_bps,commission_bps,commission_minor,
        maker_payable_minor,pricing_policy_version,terms,buffer_ends_at,created_at,confirmed_at,completed_at,terminal_at)
        SELECT $4,id,$2,$5,$1,'completed','succeeded','USD',1000,60,1060,600,$6,$7,1000-$7,
          'fixture','{}',$3,$3,$3,$8,$8 FROM session`,
      [acquisition ? p.buyer1 : p.buyer2, market, confirmed, id, makerId, acquisition ? 800 : 1600, acquisition ? 80 : 160, completed]);
      await tx.query(`WITH line AS (
        INSERT INTO item_snapshots(id,seller_order_id,listing_id,listing_version_id,stock_item_id,title,quantity,
          unit_price_minor,gross_minor,discount_minor,net_minor,service_fee_minor,commission_minor,ingredients,
          allergens_declared,cross_contact)
        SELECT gen_random_uuid(),$1,s.listing_id,v.id,s.id,'fixture',1,1000,1000,0,1000,60,$2,'{}','{}','{}'
        FROM stock_items s JOIN listing_versions v ON v.listing_id=s.listing_id WHERE s.maker_id=$3 LIMIT 1 RETURNING id
      ), snapshot AS (
        INSERT INTO commission_snapshots(seller_order_id,maker_id,market_id,customer_id,currency,source,acquisition_id,
          acquisition_version,policy_id,rate_schedule_version,applied_bps,basis_minor,commission_minor,delivery_minor,
          maker_payable_minor,estimate_bps,estimate_commission_minor,decided_at,recorded_at)
        SELECT id,maker_id,market_id,customer_id,currency,$4,$5,CASE WHEN $5::uuid IS NOT NULL THEN 1 END,
          $6,$7,commission_bps,1000,commission_minor,0,maker_payable_minor,1600,160,confirmed_at,confirmed_at
        FROM seller_orders WHERE id=$1 RETURNING id
      ) INSERT INTO commission_snapshot_lines SELECT s.id,l.id,1000,$2 FROM snapshot s,line l`,
      [id, acquisition ? 80 : 160, makerId, acquisition ? 'acquired' : 'marketplace', acquisition ?? null, policyId,
        MAKER_RATE_SCHEDULE_VERSION]);
    });
    return { id, event: await qualify(id, true) };
  }

  async function qualify(id: string, counts: boolean, recorded = sb.clock.now()) {
    return withTx(db, async tx => {
      const { rows: [proof] } = await tx.query(`INSERT INTO qualification_events(producer,producer_event_id,payload_digest,
        source_revision,seller_order_id,maker_id,market_id,currency,counts,retained_product_minor,reason,
        completed_at,occurred_at,recorded_at)
        SELECT 'outbox',gen_random_uuid(),repeat('a',64),1,id,maker_id,market_id,currency,$2,
          CASE WHEN $2 THEN 1000 ELSE 0 END,'fixture',completed_at,completed_at,$3 FROM seller_orders WHERE id=$1
        RETURNING id,market_id,completed_at`, [id, counts, recorded]);
      await tx.query(`INSERT INTO qualification_current(seller_order_id,event_id,counts,updated_at) VALUES($1,$2,$3,$4)
        ON CONFLICT (seller_order_id) DO UPDATE SET event_id=$2,counts=$3,updated_at=$4`, [id, proof.id, counts, recorded]);
      const { rows: [event] } = await tx.query(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,
        aggregate_version,market_id,payload,occurred_at)
        VALUES('qualification.changed','qualification',$1,1,$2,$3,$4) RETURNING id`, [id, proof.market_id,
        { makerId, currency: 'USD', completedAt: proof.completed_at.toISOString(), after: { id: proof.id, counts } }, recorded]);
      return event.id as string;
    });
  }

  it('persists 0–6, the two schedules, mixed sources, membership and a final version after provisional progress', async () => {
    const acquisition = await pair();
    sb.clock.set(mid.toISOString());
    for (let n = 0; n <= 6; n++) {
      if (n) await sale(plus(start, n * 1000), initial, n === 4 || n === 5 ? acquisition : undefined);
      const before = await withTx(db, tx => summarize(tx, key, sb.clock.now()));
      expect(before).toMatchObject({ count: n, policyId: initial, basicBps: [1600,1600,1600,1500,1500,1400,1400][n],
        premiumBps: [1600,1600,1600,1400,1400,1200,1200][n] });
      expect((await history()).length).toBe(n);
      const saved = await compute();
      expect(saved).toMatchObject({ state: 'provisional', version: n + 1, count: n });
      if (n === 5) expect(saved).toMatchObject({ marketplace: 3, acquired: 2 });
      expect((await compute()).id).toBe(saved.id);
    }
    sb.clock.set(end.toISOString());
    const closed = await compute();
    expect(closed).toMatchObject({ state: 'closed', version: 8, count: 6, acquired: 2, marketplace: 4 });
    expect(await rows('SELECT * FROM week_members WHERE week_id=$1', [closed.id])).toHaveLength(6);
    expect(await rows('SELECT * FROM week_rates WHERE week_id=$1', [closed.id])).toHaveLength(2);
    expect((await compute()).id).toBe(closed.id);
    expect((await history()).at(-1)).toMatchObject({ watermark_at: end, starts_at: start, ends_at: end, timezone: zone });
  });

  it('assigns the exact cutoff only to the following week and applies the scheduled local policy there', async () => {
    await policy('country', 'US', origin, 2, 4);
    const local = await policy('local_area', pilot, origin);
    const next = await policy('local_area', pilot, end, 4, 7, 2);
    await sale(plus(end, -1), local);
    await sale(end, local);
    await sale(plus(end, 1), next);
    sb.clock.set(plus(end, 500).toISOString());
    expect(await compute()).toMatchObject({ policyId: local, count: 1, state: 'closed' });
    expect(await compute(following)).toMatchObject({ policyId: next, count: 2, state: 'provisional' });
    expect(await rows('SELECT seller_order_id FROM week_members GROUP BY 1 HAVING count(*)>1')).toHaveLength(0);
  });

  it('keeps the confirmed policies on both sides of a prospective immediate exception, even on correction', async () => {
    const changed = await policy('local_area', pilot, mid, 4, 7, 1, true);
    expect((await governingPolicy(db, pilot, plus(mid,-1)))?.policyId).toBe(initial);
    expect((await governingPolicy(db, pilot, mid))?.policyId).toBe(changed);
    const first = await sale(mid);
    for (let i = 1; i <= 4; i++) await sale(plus(mid, i), changed);
    const closed = await compute();
    expect(closed.count).toBe(5);
    expect(closed.rates).toEqual(expect.arrayContaining([
      expect.objectContaining({ policyId: initial, basicBps: 1400, premiumBps: 1200 }),
      expect.objectContaining({ policyId: changed, basicBps: 1500, premiumBps: 1400 }),
    ]));
    await policy('local_area', pilot, end, 5, 8, 2);
    await qualify(first.id, false);
    const updated = await compute();
    expect(updated).toMatchObject({ version: 2, count: 4, state: 'closed', policyId: initial });
    expect(await rows('SELECT * FROM week_rates WHERE week_id=$1', [closed.id])).toHaveLength(4);
    expect(await rows('SELECT * FROM week_members WHERE week_id=$1', [closed.id])).toHaveLength(5);
    expect(await rows('SELECT * FROM week_members WHERE week_id=$1', [updated.id])).toHaveLength(4);
  });

  async function move(timezone: string) {
    const [next] = await rows(`INSERT INTO markets(code,name,country,region,currency,currency_exponent,timezone,
      distance_unit,languages,state) VALUES('US-EAST','Fixture','US','NY','USD',2,$1,'mi','{en}','active') RETURNING id`, [timezone]);
    await recordAudit(db, { actorId: p.founderA, action: 'fixture.maker_market_changed', subjectType: 'maker',
      subjectId: makerId, marketId: next.id, before: { marketId: pilot }, after: { marketId: next.id }, at: mid });
    return next.id as string;
  }

  it('retains the historical location through Sunday, then resolves the new market and threshold', async () => {
    const next = await move(zone);
    const oldRule = await policy('local_area', pilot, origin);
    const newRule = await policy('local_area', next, origin, 4, 7);
    const before = await sale(plus(mid, -1), oldRule);
    await sale(plus(mid, 5), oldRule, undefined, next);
    await sale(plus(end, 5), newRule, undefined, next);
    sb.clock.set(plus(end, 1000).toISOString());
    expect(await compute()).toMatchObject({ count: 2, marketId: pilot, policyId: oldRule });
    expect(await compute(following)).toMatchObject({ count: 1, marketId: next, policyId: newRule });
    await qualify(before.id, false);
    expect(await compute()).toMatchObject({ count: 1, marketId: pilot, version: 2, policyId: oldRule });
  });

  it.each(['America/Chicago', 'Europe/London'])('holds a noncontiguous move to %s for review', async timezone => {
    await move(timezone);
    await expect(compute(following)).rejects.toThrow(/boundary/);
    expect(await history()).toHaveLength(0);
  });

  it('holds missing confirmation policy and future projections without writing a partial close', async () => {
    const saleWithoutPolicy = await sale(mid, null);
    await expect(compute()).rejects.toThrow(/policy/);
    await qualify(saleWithoutPolicy.id, false);
    const future = await sale(plus(mid, 5));
    await qualify(future.id, false, plus(end, 1));
    await expect(compute()).rejects.toThrow(/watermark/);
    expect(await history()).toHaveLength(0);
  });

  async function waitFor(holder: Tx, count: number) {
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    for (let i = 0; i < 300; i++) {
      const [row] = await rows(`SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid))`, [pid]);
      if (row.n >= count) return true;
      await delay(10);
    }
    return false;
  }

  it('serializes two workers with a late committed qualification, and amends the closed week once on a correction', async () => {
    const first = await sale(start);
    const late = await sale(mid);
    await qualify(late.id, false);
    await withTx(db, async tx => {
      expect(await queueWeekClose(tx, key, sb.clock.now())).toBe(true);
      expect(await queueWeekChange(tx, first.event, sb.clock.now())).toBe(true);
    });
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-week:' + makerId + ':' + key.localStart]);
      const pending = Promise.all([runDueJobs(sb.deps, handlers, { limit: 1 }), runDueJobs(sb.deps, handlers, { limit: 1 })]);
      const blocked = await waitFor(holder, 2);
      await qualify(late.id, true);
      await holder.query('COMMIT');
      await pending;
      expect(blocked).toBe(true);
      expect(await history()).toMatchObject([{ qualifying_count: 2, version: 1, state: 'closed' }]);
      expect(await rows("SELECT * FROM jobs WHERE status='done' AND kind='tier.close'")).toHaveLength(2);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    sb.clock.advance(1000);
    const correction = await qualify(first.id, false);
    await withTx(db, async tx => {
      expect(await queueWeekChange(tx, correction, sb.clock.now())).toBe(true);
      expect(await queueWeekChange(tx, correction, sb.clock.now())).toBe(false);
    });
    await runDueJobs(sb.deps, handlers);
    await qualify(late.id, true);
    expect((await compute()).version).toBe(2);
    expect((await history()).map(w => w.qualifying_count)).toEqual([2,1]);
    expect(await rows("SELECT * FROM outbox WHERE event_type='tier.week_closed'")).toHaveLength(2);
    expect(await rows('SELECT * FROM journals')).toHaveLength(0);
  });

  it('fences a lease expiring on a week lock and allows the replacement to close exactly once', async () => {
    await sale(mid);
    await withTx(db, tx => queueWeekClose(tx, key, sb.clock.now()));
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-week:' + makerId + ':' + key.localStart]);
      const pending = runDueJobs(sb.deps, handlers);
      const blocked = await waitFor(holder, 1);
      sb.clock.advance(61_000);
      await holder.query('COMMIT');
      await pending;
      expect(blocked).toBe(true);
      expect(await history()).toHaveLength(0);
      expect(await runDueJobs(sb.deps, handlers)).toBe(1);
      expect(await history()).toMatchObject([{ state: 'closed', qualifying_count: 1 }]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('requires move evidence to include a completion from a different market in the same currency', async () => {
    const [foreign] = await rows(`INSERT INTO markets(code,name,country,region,currency,currency_exponent,timezone,
      distance_unit,languages,state) VALUES('US-UNKNOWN','Unrelated','US','NY','USD',2,$1,'mi','{en}','active') RETURNING id`, [zone]);
    await sale(mid, initial, undefined, foreign.id);
    await expect(compute()).rejects.toThrow(/market/);
    expect(await history()).toHaveLength(0);
  });

  it('holds a threshold snapshot that cannot yet apply at confirmation', async () => {
    const notYet = await policy('local_area', pilot, mid, 4, 7, 1, true);
    await sale(mid, notYet); // confirmed one millisecond before the change
    await expect(compute()).rejects.toThrow(/policy/);
    expect(await history()).toHaveLength(0);
  });

  it('schedules the natural close from a provisional change without publishing an early earned result', async () => {
    sb.clock.set(mid.toISOString());
    const input = await sale(mid);
    await withTx(db, tx => queueWeekChange(tx, input.event, sb.clock.now()));
    expect(await runDueJobs(sb.deps, handlers)).toBe(1);
    expect(await history()).toMatchObject([{ state: 'provisional', version: 1 }]);
    expect(await rows("SELECT * FROM outbox WHERE event_type='tier.week_closed'")).toHaveLength(0);
    expect(await rows("SELECT due_at FROM jobs WHERE kind='tier.close' AND status='ready'")).toEqual([{ due_at: end }]);
    sb.clock.set(end.toISOString());
    expect(await runDueJobs(sb.deps, handlers)).toBe(1);
    expect((await history()).map(w => w.state)).toEqual(['provisional', 'closed']);
    expect(await rows("SELECT * FROM outbox WHERE event_type='tier.week_closed'")).toHaveLength(1);
  });

  it.each([['country', 'GB'], ['region', 'US-CA']])('validates confirmation scope against unrelated %s', async (scope, id) => {
    const foreign = await policy(scope, id, origin, 1, 2);
    await sale(mid, foreign);
    await expect(compute()).rejects.toThrow(/policy/);
    expect(await history()).toHaveLength(0);
  });

  it('rejects a premature move policy even when the seller order already uses the new market', async () => {
    const next = await move(zone);
    const oldRule = await policy('local_area', pilot, origin);
    const newRule = await policy('local_area', next, origin, 1, 2);
    await sale(plus(mid, -1), oldRule);
    await sale(plus(mid, 5), newRule, undefined, next);
    await expect(compute()).rejects.toThrow(/policy/);
    expect(await history()).toHaveLength(0);
  });

  it('carries the confirmed Sunday policy into the moved market on Monday without moving membership back', async () => {
    const next = await move(zone);
    const oldRule = await policy('local_area', pilot, origin);
    const newRule = await policy('local_area', next, origin, 4, 7);
    const crossing = await sale(end, oldRule, undefined, next);
    sb.clock.set(plus(end, 1000).toISOString());
    const first = await compute(following);
    expect(first).toMatchObject({ count: 1, marketId: next, policyId: newRule });
    expect(first.rates.map(r => r.policyId).sort()).toEqual([oldRule, newRule].sort());
    await sale(plus(end, 1), newRule, undefined, next); // confirmed at Monday midnight
    await sale(plus(end, 2), newRule, undefined, next);
    const amended = await compute(following);
    expect(amended.count).toBe(3);
    expect(amended.rates).toEqual(expect.arrayContaining([
      { policyId: oldRule, basicBps: 1500, premiumBps: 1400 },
      { policyId: newRule, basicBps: 1600, premiumBps: 1600 },
    ]));
    expect((await compute()).count).toBe(0);
    expect(await rows('SELECT * FROM week_members WHERE week_id=$1 AND seller_order_id=$2',
      [amended.id, crossing.id])).toHaveLength(1);
  });

  it('keeps already admitted confirmations when an immediate publication commits late', async () => {
    await sale(plus(mid, 1));
    const original = await compute();
    const immediate = await policy('region', 'US-MD', mid, 4, 7, 1, true);
    await sale(plus(mid, 2), immediate);
    const amended = await compute();
    expect(amended).toMatchObject({ version: 2, count: 2, policyId: initial });
    expect(amended.rates.map(r => r.policyId).sort()).toEqual([initial, immediate].sort());
    expect(await rows('SELECT * FROM week_members WHERE week_id=$1', [original.id])).toHaveLength(1);
  });

  it('rejects a matching but lower precedence policy and a superseded local version', async () => {
    const region = await policy('region', 'US-MD', origin);
    const area = await policy('local_area', pilot, origin);
    const overridden = await sale(mid, region);
    await expect(compute()).rejects.toThrow(/policy/);
    await qualify(overridden.id, false);
    const latest = await policy('local_area', pilot, mid, 4, 7, 2, true);
    const old = await sale(plus(mid, 1), area);
    await expect(compute()).rejects.toThrow(/policy/);
    await qualify(old.id, false);
    await sale(plus(mid, 1), latest);
    expect((await compute()).count).toBe(1);
  });
});
