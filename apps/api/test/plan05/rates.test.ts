import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { marketplaceBps, priceSellerOrder, rateFor, type MakerPlan } from '@sah/domain';
import { withTx, type Pool } from '../../src/db/pool';
import { acquisitionYearAt, entitlementAt } from '../../src/modules/orders/plan-facts';
import { api, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const productMinor = 4000;
const basic = { plan: 'basic', productMinor } as const;
const premium = { plan: 'premium', productMinor } as const;
const market = { ...basic, pair: false, eligibleMarketplaceBps: { basic: null, premium: null } } as const;
const acquired = { ...basic, pair: true, year: 2 } as const;

describe('P05-05 commission on discounted products', () => {
  it.each([
    [0, 1600, 1600], [2, 1600, 1600], [3, 1500, 1400], [4, 1500, 1400], [5, 1400, 1200], [30, 1400, 1200],
  ])('uses both schedules at %i qualifying orders', (count, basicBps, premiumBps) => {
    expect(marketplaceBps('basic', count, [3, 5])).toBe(basicBps);
    expect(marketplaceBps('premium', count, [3, 5])).toBe(premiumBps);
  });

  it('applies an explicit historical threshold policy without changing the schedule', () => {
    expect(marketplaceBps('basic', 3, [4, 7])).toBe(1600);
    expect(marketplaceBps('basic', 4, [4, 7])).toBe(1500);
    expect(marketplaceBps('premium', 6, [4, 7])).toBe(1400);
    expect(marketplaceBps('premium', 7, [4, 7])).toBe(1200);
    for (const thresholds of [[0, 2], [3, 3], [4, 2], [2.5, 3]] as const) {
      expect(() => marketplaceBps('basic', 4, thresholds)).toThrow();
    }
    expect(() => marketplaceBps('basic', -1, [3, 5])).toThrow();
    expect(() => marketplaceBps('basic', 2.5, [3, 5])).toThrow();
  });

  it('chooses one eligible rate during overlap and never stacks referral discounts', () => {
    const benefits = { eligibleMarketplaceBps: { basic: 1500, premium: 1200 } };
    expect(rateFor({ ...market, ...benefits }).bps).toBe(1200); // Premium retained after expiry
    expect(rateFor({ ...market, ...premium, eligibleMarketplaceBps: { basic: 1500, premium: 1600 } }).bps).toBe(1500);
    expect(rateFor({ ...acquired, ...benefits })).toEqual({ source: 'acquired', bps: 1000, commissionMinor: 400 });
    expect(rateFor({ ...acquired, ...benefits, ...premium }).bps).toBe(800);
    expect(rateFor({ ...acquired, ...benefits, year: 1 }).bps).toBe(800);
  });

  it('keeps each seller’s source separate and the same buyer total across all six rates', () => {
    const sales = [
      [rateFor(market), 1600, 640, 4160, 880],
      [rateFor({ ...market, eligibleMarketplaceBps: { basic: 1500, premium: null } }), 1500, 600, 4200, 840],
      [rateFor({ ...market, eligibleMarketplaceBps: { basic: 1400, premium: null } }), 1400, 560, 4240, 800],
      [rateFor({ ...market, ...premium, eligibleMarketplaceBps: { basic: null, premium: 1200 } }), 1200, 480, 4320, 720],
      [rateFor(acquired), 1000, 400, 4400, 640],
      [rateFor({ ...acquired, year: 1 }), 800, 320, 4480, 560],
    ] as const;
    for (const [rate, bps, commissionMinor, makerPayableMinor, platformGrossMinor] of sales) {
      expect(rate).toEqual({ source: bps < 1200 ? 'acquired' : 'marketplace', bps, commissionMinor });
      const price = priceSellerOrder({
        lines: [{ lineId: 'a', unitPriceMinor: 4333, quantity: 1 }],
        orderDiscountMinor: 333, serviceFeeBps: 600, commissionBps: rate.bps, deliveryMinor: 800, taxMinor: 0,
      });
      expect(price).toMatchObject({
        totalMinor: 5040, netProductMinor: productMinor, serviceFeeMinor: 240, commissionMinor, makerPayableMinor, platformGrossMinor,
      });
    }
  });

  it('rounds half up once on the seller product net alone', () => {
    const sale = priceSellerOrder({
      lines: [{ lineId: 'a', unitPriceMinor: 2000, quantity: 2 }], orderDiscountMinor: 333,
      serviceFeeBps: 600, commissionBps: 1600, deliveryMinor: 800, taxMinor: 274,
    });
    expect(rateFor({ ...market, productMinor: sale.netProductMinor }).commissionMinor).toBe(587);
    expect(rateFor({ ...acquired, productMinor: 5 }).commissionMinor).toBe(1);
    expect(rateFor({ ...acquired, productMinor: 0 }).commissionMinor).toBe(0);
  });

  it('refuses incomplete or impossible inputs even when a plan would not affect the rate', () => {
    for (const productMinor of [-1, 0.1, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => rateFor({ ...acquired, productMinor })).toThrow();
    }
    for (const plan of [undefined, null, 'gold']) {
      expect(() => rateFor({ ...acquired, year: 1, plan: plan as MakerPlan })).toThrow();
    }
    expect(() => rateFor({ ...acquired, year: 0 as 1 })).toThrow();
    expect(() => rateFor({ ...market, eligibleMarketplaceBps: { basic: 1200, premium: null } })).toThrow();
    expect(() => rateFor({ ...market, eligibleMarketplaceBps: { basic: null, premium: 1500 } })).toThrow();
    expect(() => rateFor({ ...market, eligibleMarketplaceBps: undefined! })).toThrow();
  });
});

const P = SANDBOX_IDS.people;
const makerId = C.makers.a;
const start = new Date('2028-02-01T00:00:00Z');
const boundary = new Date('2028-03-01T00:00:00Z');
const shift = (at: Date, ms: number) => new Date(at.getTime() + ms);

describe('P05-05 read-only dated evidence', () => {
  let sb: Sandbox;
  let db: Pool;
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
  });
  afterEach(async () => { await sb?.app.close(); });

  async function fact(plan: MakerPlan, from: Date, to: Date | null, options: {
    maker?: string; source?: string; ref?: string; revision?: number; recorded?: Date;
  } = {}) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO entitlement_facts (source, source_event_id, entitlement_ref, revision, maker_id, plan,
        effective_from, effective_to, recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [options.source ?? 'synthetic', randomUUID(), options.ref ?? randomUUID(), options.revision ?? 1,
        options.maker ?? makerId, plan, from, to, options.recorded ?? start],
    );
    return rows[0].id;
  }

  it('requires an explicit plan, respects maker and interval bounds, and never infers a downgrade', async () => {
    const missing = { status: 'review', reason: 'missing_entitlement' };
    const until = shift(boundary, 1000);
    await fact('premium', start, null, { maker: C.makers.b });
    expect(await entitlementAt(db, makerId, start)).toMatchObject(missing);
    const first = await fact('basic', start, boundary);
    const second = await fact('premium', boundary, until);
    expect(await entitlementAt(db, makerId, shift(start, -1))).toMatchObject(missing);
    expect(await entitlementAt(db, makerId, start)).toMatchObject({ status: 'resolved', plan: 'basic', id: first });
    expect(await entitlementAt(db, makerId, shift(boundary, -1))).toMatchObject({ plan: 'basic', id: first });
    expect(await entitlementAt(db, makerId, boundary)).toMatchObject({
      status: 'resolved', plan: 'premium', id: second, revision: 1, effectiveFrom: boundary, effectiveTo: until, at: boundary,
    });
    expect(await entitlementAt(db, makerId, until)).toMatchObject(missing);
    await expect(entitlementAt(db, makerId, new Date(NaN))).rejects.toThrow();
  });

  it('selects the latest revision known at decision time before checking the corrected interval', async () => {
    const from = shift(boundary, 2000);
    const recorded = shift(from, 1000);
    const ref = randomUUID();
    const first = await fact('premium', from, null, { ref });
    const second = await fact('basic', from, recorded, { ref, revision: 2, recorded });
    expect(await entitlementAt(db, makerId, from)).toMatchObject({ id: first, revision: 1, plan: 'premium' });
    expect(await entitlementAt(db, makerId, from, recorded)).toMatchObject({
      id: second, revision: 2, plan: 'basic', at: from, knownAt: recorded,
    });
    expect(await entitlementAt(db, makerId, recorded)).toMatchObject({ status: 'review', reason: 'missing_entitlement' });
  });

  it('requires review if a revision arrived before a preceding fact was visible', async () => {
    const ref = randomUUID();
    await fact('basic', start, null, { ref, recorded: boundary });
    await fact('premium', start, null, { ref, revision: 2 });
    expect(await entitlementAt(db, makerId, start)).toMatchObject({ status: 'review', reason: 'incomplete_entitlement' });
  });

  it.each(['basic', 'premium'] as const)('routes overlapping %s evidence to review, including same-plan duplicates', async (plan) => {
    const from = new Date(plan === 'basic' ? '2029-01-01T00:00:00Z' : '2030-01-01T00:00:00Z');
    const ref = randomUUID();
    await fact('basic', from, shift(from, 1000), { ref });
    await fact(plan, from, shift(from, 1000), { ref, source: 'other-fixture' });
    await withTx(db, async (tx) => {
      await tx.query('SET TRANSACTION READ ONLY');
      expect(await entitlementAt(tx, makerId, from)).toMatchObject({ status: 'review', reason: 'conflicting_entitlements' });
    });
  });

  it.each([
    ['local leap day', '2028-03-01T04:30:00.123Z', '2029-03-01T04:30:00.123Z'], // Feb 29 23:30 to Feb 28
    ['DST offset change', '2028-03-12T06:30:00.123Z', '2029-03-12T05:30:00.123Z'], // 01:30 EST to 01:30 EDT
  ])('preserves the first qualifying anniversary across a full refund (%s), then pauses on dispute', async (_, first, next) => {
    const acquisitionId = await syntheticPair(db);
    const pair = { acquisitionId, customerId: P.buyer1, makerId };
    const anchor = new Date(first);
    const anniversary = new Date(next);
    expect(await acquisitionYearAt(db, pair, start)).toMatchObject({ status: 'resolved', year: 1, milestoneId: null });
    expect(await acquisitionYearAt(db, { ...pair, makerId: C.makers.b }, start)).toMatchObject({ status: 'review' });
    expect(await acquisitionYearAt(db, { ...pair, customerId: P.buyer2 }, start)).toMatchObject({ status: 'review' });

    sb.clock.set(shift(anchor, -10 * 60_000).toISOString());
    await setupPayment(sb, P.buyer1);
    const order = await placeConfirmedOrder(sb, P.buyer1, {
      makerId, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908,
    });
    sb.clock.set(anchor.toISOString());
    const code = await api(sb, P.buyer1, 'GET', `/v1/orders/${order}/handoff-code`);
    const completed = await api(sb, P.makerA, 'POST', `/v1/orders/${order}/handoffs/code`, { code: code.body.code });
    expect(completed.status).toBe(200);

    const qualification = async (counts: boolean) => {
      const result = await db.query<{ id: string }>(
        `INSERT INTO qualification_events (producer, producer_event_id, payload_digest, source_revision, seller_order_id,
          maker_id, market_id, currency, counts, retained_product_minor, reason, completed_at, occurred_at, recorded_at)
          SELECT 'synthetic', $2, repeat('a',64), $3, id, maker_id, market_id, currency, $4,
            CASE WHEN $4 THEN net_product_minor ELSE 0 END, $5, $6, $7, $7 FROM seller_orders WHERE id = $1 RETURNING id`,
        [order, randomUUID(), counts ? 1 : 2, counts, counts ? 'completed' : 'full_refund', anchor, shift(anchor, counts ? 0 : 1000)],
      );
      const id = result.rows[0].id;
      await db.query(
        `INSERT INTO qualification_current VALUES ($1, $2, $3, $4) ON CONFLICT (seller_order_id)
          DO UPDATE SET event_id=EXCLUDED.event_id, counts=EXCLUDED.counts, updated_at=EXCLUDED.updated_at`,
        [order, id, counts, shift(anchor, counts ? 0 : 1000)],
      );
      return id;
    };
    const event = await qualification(true);
    const milestone = async (version: number, state: string, recordedAt: Date) => {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO acquisition_milestones (acquisition_id, version, acquisition_version, customer_id, maker_id, market_id,
          seller_order_id, qualification_event_id, anchor_at, timezone, anniversary_at, state, decision_ref, recorded_at)
          SELECT $2, $3, 1, customer_id, maker_id, market_id, id, $4, $5, 'America/New_York', $6, $7, 'fixture', $8
          FROM seller_orders WHERE id = $1 RETURNING id`,
        [order, acquisitionId, version, event, anchor, anniversary, state, recordedAt],
      );
      return rows[0].id;
    };
    const id = await milestone(1, 'effective', anchor);
    await qualification(false);
    expect((await db.query('SELECT counts FROM qualification_current WHERE seller_order_id = $1', [order])).rows[0].counts).toBe(false);
    await milestone(2, 'disputed', shift(anniversary, 2));
    expect(await acquisitionYearAt(db, pair, shift(anchor, -1))).toMatchObject({ status: 'resolved', year: 1, milestoneId: null });
    for (const ms of [-1, 0, 1]) {
      const at = shift(anniversary, ms);
      const fact = await acquisitionYearAt(db, pair, at);
      expect(fact).toMatchObject({
        status: 'resolved', at, year: ms < 0 ? 1 : 2, acquisitionVersion: 1, milestoneId: id, milestoneVersion: 1,
        anchorAt: anchor, anniversaryAt: anniversary, timezone: 'America/New_York',
      });
      if (fact.status === 'resolved') expect(rateFor({ ...acquired, year: fact.year }).bps).toBe(ms < 0 ? 800 : 1000);
    }
    expect(await acquisitionYearAt(db, pair, shift(anniversary, 2))).toMatchObject({ status: 'review' });
    await milestone(3, 'voided', shift(anniversary, 3));
    expect(await acquisitionYearAt(db, pair, shift(anniversary, 3))).toMatchObject({ status: 'review' });
  });
});

/** Stand-in for the separately gated P05-04 signup transaction. */
async function syntheticPair(db: Pool): Promise<string> {
  return withTx(db, async (tx) => {
    const { rows: [link] } = await tx.query(
      `INSERT INTO maker_links (maker_id, purpose, token_digest, key_version, status, issued_by, issued_at)
       VALUES ($1, 'storefront', repeat('1',64), 1, 'active', $2, $3) RETURNING id`, [makerId, P.makerA, start]);
    const { rows: [context] } = await tx.query(
      `INSERT INTO referral_contexts (link_id, maker_id, token_digest, session_digest, state, created_at, expires_at, closed_at)
       VALUES ($1, $2, repeat('2',64), repeat('3',64), 'consumed', $3, $3::timestamptz + interval '720 hours', $3) RETURNING id`,
      [link.id, makerId, start]);
    const { rows: [pair] } = await tx.query(
      `INSERT INTO customer_acquisitions (customer_id, maker_id, link_id, context_id, identity_digest, signup_ref, created_at)
       VALUES ($1, $2, $3, $4, repeat('4',64), 'fixture', $5) RETURNING id`,
      [P.buyer1, makerId, link.id, context.id, start]);
    await tx.query(
      `INSERT INTO acquisition_events (acquisition_id, version, kind, maker_id, customer_id, at)
       VALUES ($1, 1, 'acquired', $2, $3, $4)`, [pair.id, makerId, P.buyer1, start]);
    await tx.query('INSERT INTO acquisition_accounts VALUES ($1, $2, 1)', [pair.id, P.buyer1]);
    return pair.id as string;
  });
}
