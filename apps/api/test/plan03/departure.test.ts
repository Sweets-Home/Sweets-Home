import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from '../../src/db/pool';
import { withTx } from '../../src/db/pool';
import {
  addressDigest, agreementProblem, START_DELIVERY, suggestFee,
  type HandlingInput, type PricingDeps, type PricingPolicy,
} from '../../src/modules/fulfillment/pricing';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { digest } from '../../src/platform/idempotency';
import { accept, api, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-10 · Delivery price and departure (R12.02, R12.03, R12.04).

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const FEE = 450; // the maker's own flat fee, saved through the maker's settings route
const ETA = 45; // minutes after leaving, also the maker's
type Row = Record<string, any>;

const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
const elsewhere = { ...address, line1: '99 Other Road' };
const tray: HandlingInput = { category: 'single_tray', trays: 1, loadingMinutes: 2, specialSpace: false };
const event: HandlingInput = { category: 'event', trays: 12, loadingMinutes: 25, specialSpace: true };
const ROAD = { seconds: 900, metres: 12_000 };

// TEST FIXTURES, not founder policy (R12.04 is unsigned). No formula, band, cap or rush price ships; these numbers only show that an
// approved policy would be applied to the road estimate and the handling.
const fixturePolicy: PricingPolicy = {
  version: 'TEST-FIXTURE-pricing-v1',
  feeMinor: ({ road, handling }) => (['single_tray', 'event'].includes(handling.category)
    ? 200 + Math.round(road.metres / 100) + Math.round(road.seconds / 60) + 10 * handling.trays + 5 * handling.loadingMinutes + (handling.specialSpace ? 300 : 0)
    : null),
};
const HOME = { latitude: 39.2512, longitude: -76.5034 }; // a synthetic private dispatch point
const DOOR = { latitude: 39.3021, longitude: -76.4417 };

describe('P03-10 price suggestion and agreement rules', () => {
  it('suggests different fees for a single tray and an event order at the same address', () => {
    const small = suggestFee({ policy: fixturePolicy, road: ROAD, handling: tray });
    const large = suggestFee({ policy: fixturePolicy, road: ROAD, handling: event });
    expect(small).toEqual({ kind: 'suggested', feeMinor: 355, policyVersion: fixturePolicy.version, road: ROAD });
    expect(large).toMatchObject({ kind: 'suggested', feeMinor: 880 });
  });

  it.each([
    ['no approved policy', { policy: null, road: ROAD, handling: tray }, ['pricing_policy']],
    ['no road estimate', { policy: fixturePolicy, road: null, handling: tray }, ['road_estimate']],
    ['no handling facts', { policy: fixturePolicy, road: ROAD, handling: null }, ['handling']],
    ['nothing at all', { policy: null, road: null, handling: null }, ['pricing_policy', 'handling', 'road_estimate']],
    ['a category the policy does not price', { policy: fixturePolicy, road: ROAD, handling: { ...tray, category: 'ice_sculpture' } }, ['handling']],
    ['an unusable road estimate', { policy: fixturePolicy, road: { seconds: Number.NaN, metres: 10 }, handling: tray }, ['road_estimate']],
    ['an unusable policy result', { policy: { version: 'x', feeMinor: () => -1 }, road: ROAD, handling: tray }, ['pricing_policy']],
  ])('asks the maker for a manual quote, never a guess: %s', (_name, input, missing) => {
    expect(suggestFee(input)).toEqual({ kind: 'manual_quote', missing });
  });

  it('gives equal addresses one digest and another address another', () => {
    expect(addressDigest(address)).toMatch(/^[0-9a-f]{64}$/);
    expect(addressDigest({ ...address, line1: '  10  Test Avenue ', region: 'md' })).toBe(addressDigest(address));
    expect(addressDigest(elsewhere)).not.toBe(addressDigest(address));
  });

  const now = new Date('2027-01-04T15:00:00.000Z');
  const agreed = { addressDigest: addressDigest(address), zoneVersion: 4, settingsVersion: 7, expiresAt: new Date(now.getTime() + 1) };
  const current = { addressDigest: agreed.addressDigest, zoneVersion: 4 as number | null, settingsVersion: 7 };
  it.each([
    ['unchanged terms', current, now, null],
    ['another address', { ...current, addressDigest: addressDigest(elsewhere) }, now, 'address_digest_stale'],
    ['a new circle', { ...current, zoneVersion: 5 }, now, 'zone_revision_stale'],
    ['a removed circle', { ...current, zoneVersion: null }, now, 'zone_revision_stale'],
    ['a changed fee or ETA setting', { ...current, settingsVersion: 8 }, now, 'settings_revision_stale'],
    ['the expiry instant itself', current, agreed.expiresAt, 'delivery_terms_expired'],
  ])('checks what the customer agreed to against now: %s', (_name, currentTerms, at, problem) => {
    expect(agreementProblem(agreed, currentTerms, at)).toBe(problem);
  });
});

describe('P03-10 delivery orders', () => {
  let sb: Sandbox;
  let db: Pool;
  let cake: string; // published version of the dated listing
  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, key?: string) =>
    api(sb, person, method, url, body, key ? { idempotencyKey: key } : {});
  async function expectStatus(result: Promise<{ status: number; body: any }>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const settings = (over: Row = {}) => expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', {
    enabled: true, listingIds: [C.listings.maamoul, C.listings.brownies], postalCodes: ['21236'], feeMinor: FEE, etaMinutes: ETA, ...over,
  }), 200);
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const departures = (id: string) => rows('SELECT * FROM delivery_departures WHERE seller_order_id = $1 ORDER BY attempt', id);
  const termsOf = (id: string) => rows('SELECT * FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version', id);
  const startNotices = (id: string) => rows(`SELECT * FROM notifications WHERE event_key = $1`, `delivery.started:${id}`);
  const refunded = async (id: string) => (await rows('SELECT coalesce(sum(amount_minor), 0)::int AS n FROM refund_reservations WHERE seller_order_id = $1', id))[0].n;
  const retained = async (id: string) => (await rows('SELECT amount_minor AS n FROM maker_adjustments WHERE seller_order_id = $1', id)).map((r) => r.n);
  const orderRow = async (id: string) => (await rows('SELECT * FROM seller_orders WHERE id = $1', id))[0];

  const readySeller = (to: Row = address) => ({ makerId: C.makers.a, fulfillment: { method: 'delivery', address: to }, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] });
  const datedSeller = (slotId: string, to: Row = address) => ({ makerId: C.makers.a, kind: 'preorder', slotId, fulfillment: { method: 'delivery', address: to }, lines: [{ listingVersionId: cake, quantity: 1, optionKey: 'cake-8in' }] });
  const preview = (seller: Row, person: string = P.buyer1) => expectStatus(call(person, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [seller] }), 200);
  const submit = (quote: Row, over: Row = {}, person: string = P.buyer1) => call(person, 'POST', '/v1/checkouts', {
    marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.offers),
    offers: quote.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })), ...over,
  });
  async function slot(date: string, index = 1): Promise<string> {
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`), 200)).slots[index].id;
  }
  /** A paid, confirmed delivery order. Each one starts after the duplicate-basket window of the one before. */
  async function confirmed(seller: Row): Promise<{ id: string; version: number }> {
    sb.clock.advance(31 * MIN);
    const quote = await preview(seller);
    expect(quote.unavailable, JSON.stringify(quote)).toEqual([]);
    const id = (await expectStatus(submit(quote), 201)).orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, id)).status).toBe(202);
    await drain(sb);
    const order = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${id}`), 200);
    expect(order.status).toBe('confirmed');
    return { id, version: order.version };
  }
  const start = (id: string, version: number, person: string | null = P.makerA, key?: string) => call(person, 'POST', `/v1/orders/${id}/start-delivery`, { expectedVersion: version }, key);
  const cancel = (id: string, version: number) => call(P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: version });

  /** Sends both requests on their own connections while a third holds the order row; they queue, and so run, in the order given. */
  async function race<A, B>(id: string, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    const holder = await db.connect();
    let a: Promise<A>; let b: Promise<B>;
    const waiting = (n: number) => vi.waitFor(async () => {
      const [{ blocked }] = await rows(`SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      expect(blocked).toBe(n);
    }, { timeout: 8000, interval: 20 });
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [id]);
      a = first(); void a.catch(() => undefined);
      await waiting(1);
      b = second(); void b.catch(() => undefined);
      await waiting(2);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    return Promise.all([a, b]);
  }

  async function zone(makerId: string, person: string, point: typeof HOME | null, diameterMiles: number | null = null) {
    await withTx(db, async (tx) => {
      await tx.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1 AND superseded_at IS NULL', [makerId, sb.clock.now()]);
      await tx.query(
        `INSERT INTO delivery_zones (maker_id, market_id, revision, dispatch_latitude, dispatch_longitude, boundary_policy, actor_id, created_at, diameter, diameter_unit)
         SELECT $1, $2, COALESCE(max(revision), 0) + 1, $3, $4, 'inclusive', $5, $6, $7::numeric, CASE WHEN $7::numeric IS NULL THEN NULL ELSE 'mi' END FROM delivery_zones WHERE maker_id = $1`,
        [makerId, MARKET, point?.latitude ?? null, point?.longitude ?? null, person, sb.clock.now(), diameterMiles]);
    });
  }

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' })); // Monday 10:00 in New York
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((day) => [day, [{ start: '09:00', end: '13:00', limitUnits: 40 }, { start: '14:00', end: '18:00', limitUnits: 40 }]]));
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { zone: 'America/New_York', expectedVersion: 0, weeklyHours: hours, leadMinutes: 120, cutoffRule: {} }), 200);
    const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Brownie cake (dated)' }), 200);
    await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: revised.version, options: [{
      optionKey: 'cake-8in', label: '8-inch cake (synthetic)', priceMinor: 2400, ingredients: ['flour', 'eggs'], allergensDeclared: ['wheat', 'egg'], crossContact: [],
      allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 1,
    }] }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
    cake = (await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies))[0].id;
    // SANDBOX FIXTURE preorder policy, as in preorder.test.ts; not founder policy.
    await db.query(
      `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
         max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
       VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    await settings();
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 50, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });

  describe('what the customer agrees to', () => {
    it('shows the final fee and the window before consent and stores exactly that with the order', async () => {
      const slotId = await slot('2027-01-13');
      const { offers: [offer] } = await preview(datedSeller(slotId));
      expect(offer).toMatchObject({ deliveryMinor: FEE, totalMinor: 2400 + 144 + FEE, schedule: { startsAt: '2027-01-13T19:00:00.000Z', endsAt: '2027-01-13T23:00:00.000Z' } });
      const { id } = await confirmed(datedSeller(slotId));
      const [{ settings_revision: revision }] = await rows('SELECT revision AS settings_revision FROM maker_delivery_settings WHERE maker_id = $1', C.makers.a);
      expect(await termsOf(id)).toEqual([expect.objectContaining({
        version: 1, customer_id: P.buyer1, actor_id: P.buyer1, maker_id: C.makers.a, address, address_digest: addressDigest(address),
        zone_revision: null, // the maker has no circle; the settings revision is never stored here
        fee_minor: FEE, currency: 'USD', road_seconds: null, road_meters: null, handling_category: null,
        eta_starts_at: new Date('2027-01-13T19:00:00.000Z'), eta_ends_at: new Date('2027-01-13T23:00:00.000Z'),
        policy_version: `maker-delivery-settings-v${revision}`,
      })]);
      const view = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${id}`), 200);
      expect(view.delivery).toEqual({ agreedWindow: { startsAt: '2027-01-13T19:00:00.000Z', endsAt: '2027-01-13T23:00:00.000Z' }, estimatedArrivalAt: null, arrivesEarly: false });
    });

    it('leaves a ready delivery as it was: no window is invented and no terms row is written', async () => {
      const { id } = await confirmed(readySeller());
      expect(await termsOf(id)).toEqual([]);
      const view = await expectStatus(call(P.makerA, 'GET', `/v1/orders/${id}`), 200);
      expect(view.fulfillment).toMatchObject({ address, feeMinor: FEE, etaMinutes: ETA });
      expect(view.delivery).toMatchObject({ agreedWindow: null, estimatedArrivalAt: null, arrivesEarly: false });
    });

    it('needs a new agreement when the address changes', async () => {
      sb.clock.advance(31 * MIN);
      const first = await preview(readySeller());
      const moved = await preview(readySeller(elsewhere));
      expect(moved.offers[0].digest).not.toBe(first.offers[0].digest);
      // The consent given for the first address does not buy a delivery to the second.
      const swapped = await expectStatus(submit(moved, { offers: [{ offerId: moved.offers[0].offerId, digest: first.offers[0].digest }] }), 409);
      expect(swapped.error).toMatchObject({ code: 'checkout_rejected', orders: [], rejected: [{ code: 'offer_digest_mismatch' }] });
      sb.clock.advance(31 * MIN);
      const again = await preview(readySeller(elsewhere));
      const id = (await expectStatus(submit(again), 201)).orders[0].sellerOrderId;
      const view = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${id}`), 200);
      expect(view.fulfillment.address).toEqual(elsewhere);
      await expectStatus(cancel(id, view.version), 200); // an open purchase would claim the next identical basket
    });

    it('refuses an agreement after the fee or ETA setting changed, and after it expired', async () => {
      sb.clock.advance(31 * MIN);
      const slotId = await slot('2027-01-14');
      const repriced = await preview(datedSeller(slotId));
      await settings({ feeMinor: 700 });
      const changed = await expectStatus(submit(repriced), 409);
      expect(changed.error).toMatchObject({ orders: [], rejected: [{ code: 'offer_changed', offer: { deliveryMinor: 700 } }] });
      await settings();
      sb.clock.advance(31 * MIN);
      const old = await preview(datedSeller(slotId));
      sb.clock.advance(15 * MIN);
      const expired = await expectStatus(submit(old), 409);
      expect(expired.error).toMatchObject({ orders: [], rejected: [{ code: 'offer_expired' }] });
    });

    it('refuses a dated agreement when the maker changed the delivery circle since', async () => {
      sb.clock.advance(31 * MIN);
      const quote = await preview(datedSeller(await slot('2027-01-15')));
      await zone(C.makers.a, P.makerA, HOME);
      try {
        const [{ n: before }] = await rows('SELECT count(*)::int AS n FROM slot_holds');
        const refused = await expectStatus(submit(quote), 409);
        expect(refused.error).toMatchObject({ orders: [], rejected: [{ code: 'zone_revision_stale', zoneVersion: 1 }] });
        expect(JSON.stringify(refused)).not.toContain(String(HOME.latitude));
        expect((await rows('SELECT count(*)::int AS n FROM slot_holds'))[0].n).toBe(before); // nothing stays held
      } finally {
        await db.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1', [C.makers.a, sb.clock.now()]);
      }
    });
  });

  describe('the delivery circle at preview and acceptance', () => {
    const FAR = { latitude: 39.4501, longitude: -76.4417 };
    const located: string[] = [];
    /** TEST FAKE geocoder: `address` is about 4.8 miles from HOME, `elsewhere` about 14. */
    const attach = (locate: (to: Row) => Promise<typeof HOME | null> = async (to) => (to.line1 === elsewhere.line1 ? FAR : DOOR)) => {
      located.length = 0;
      (sb.deps as PricingDeps).addressLocator = { locate: async (to) => { located.push(to.line1); return locate(to); } };
    };
    const clearZones = () => db.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1 AND superseded_at IS NULL', [C.makers.a, sb.clock.now()]);
    const currentZone = async () => (await rows('SELECT revision FROM delivery_zones WHERE maker_id = $1 AND superseded_at IS NULL', C.makers.a))[0].revision as number;
    const settingsVersion = async () => (await rows('SELECT revision FROM maker_delivery_settings WHERE maker_id = $1', C.makers.a))[0].revision as number;
    beforeEach(async () => { sb.clock.advance(31 * MIN); attach(); await zone(C.makers.a, P.makerA, HOME, 10); });
    afterEach(async () => { await clearZones(); delete (sb.deps as PricingDeps).addressLocator; });

    it('keeps the exact terms and digest of a delivery offer from a maker with no circle, and asks no geocoder', async () => {
      await clearZones();
      const { offers: [offer] } = await preview(readySeller());
      expect(offer.fulfillment).toEqual({ method: 'delivery', address, feeMinor: FEE, etaMinutes: ETA, revision: await settingsVersion() });
      const [stored] = await rows('SELECT terms, digest FROM checkout_offers WHERE id = $1', offer.offerId);
      expect(Object.keys(stored.terms.fulfillment).sort()).toEqual(['address', 'etaMinutes', 'feeMinor', 'method', 'revision']);
      expect(stored.digest).toBe(digest(stored.terms));
      expect(located).toEqual([]);
    });

    it('binds the circle the address was checked against, and stores it with a dated order', async () => {
      const { id } = await confirmed(datedSeller(await slot('2027-01-19')));
      const revision = await currentZone();
      expect((await termsOf(id)).map((t) => t.zone_revision)).toEqual([revision]);
      expect((await orderRow(id)).terms.fulfillment).toMatchObject({ zoneVersion: revision });
      expect(located).toEqual([address.line1]); // once, at preview; acceptance compares versions only
    });

    it('accepts a ready delivery inside the circle, still with no invented window', async () => {
      const { id } = await confirmed(readySeller());
      expect(await termsOf(id)).toEqual([]);
      expect((await orderRow(id)).terms.fulfillment).toMatchObject({ zoneVersion: await currentZone() });
    });

    it.each([
      ['outside the circle', elsewhere, undefined, 'outside_circle'],
      ['that cannot be located', address, async () => null, 'address_not_located'],
      ['during a geocoder outage', address, async () => { throw new Error('outage'); }, 'locator_unavailable'],
    ])('offers pickup instead of delivery to an address %s', async (_name, to, locate, reason) => {
      if (locate) attach(locate as () => Promise<null>);
      const quote = await preview(readySeller(to));
      expect(quote.offers).toEqual([]);
      expect(quote.unavailable).toEqual([{ makerId: C.makers.a, code: 'delivery_unavailable', reason, pickup: true, zoneVersion: await currentZone(),
        settingsVersion: await settingsVersion(), message: { en: 'Pickup available', ar: 'الاستلام متاح' } }]);
      expect(JSON.stringify(quote)).not.toContain(String(HOME.latitude));
      const { fulfillment: _delivery, ...pickup } = readySeller(to);
      expect((await preview(pickup)).offers).toHaveLength(1);
    });

    it('refuses versions the customer no longer sees, and takes them only with a delivery', async () => {
      const zoneVersion = await currentZone();
      const settingsNow = await settingsVersion();
      expect((await preview({ ...readySeller(), zoneVersion, settingsVersion: settingsNow })).offers).toHaveLength(1);
      expect((await preview({ ...readySeller(), zoneVersion: null })).unavailable).toMatchObject([{ code: 'zone_revision_stale', zoneVersion }]);
      expect((await preview({ ...readySeller(), settingsVersion: settingsNow - 1 })).unavailable).toMatchObject([{ code: 'settings_revision_stale', settingsVersion: settingsNow }]);
      const { fulfillment: _delivery, ...pickup } = readySeller();
      await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{ ...pickup, zoneVersion }] }), 422);
    });

    it.each([
      ['redrawn', 'ready', true, () => zone(C.makers.a, P.makerA, HOME, 1)],
      ['redrawn', 'dated', true, () => zone(C.makers.a, P.makerA, HOME, 1)],
      ['removed', 'ready', true, clearZones],
      ['added', 'ready', false, () => zone(C.makers.a, P.makerA, HOME, 1)],
    ])('refuses an offer when the circle was %s before a %s order was accepted', async (_change, kind, circle, change) => {
      if (!circle) await clearZones();
      const quote = await preview(kind === 'dated' ? datedSeller(await slot('2027-01-20')) : readySeller());
      expect(quote.offers).toHaveLength(1);
      await change();
      const held = async () => rows('SELECT (SELECT count(*) FROM slot_holds)::int AS slots, (SELECT count(*) FROM seller_orders)::int AS orders');
      const before = await held();
      const refused = await expectStatus(submit(quote), 409);
      expect(refused.error).toMatchObject({ orders: [], rejected: [{ code: 'zone_revision_stale' }] });
      expect(await held()).toEqual(before);
    });

    it('does not offer a replacement that names a circle the maker has since changed', async () => {
      const quote = await preview(readySeller());
      await settings({ feeMinor: 700 });
      await zone(C.makers.a, P.makerA, HOME, 1);
      const refused = await expectStatus(submit(quote), 409);
      await settings();
      expect(refused.error.rejected).toEqual([expect.objectContaining({ code: 'zone_revision_stale' })]);
      expect(refused.error.rejected[0].offer).toBeUndefined();
    });

    it('asks the geocoder before the preview transaction opens, once for each address', async () => {
      let open = -1;
      attach(async () => {
        [{ n: open }] = await rows(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`);
        return DOOR;
      });
      expect((await preview(readySeller())).offers).toHaveLength(1);
      expect(open).toBe(0);
      expect(located).toEqual([address.line1]);
      await expectStatus(call(null, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [readySeller()] }), 401);
      expect(located).toEqual([address.line1]); // a guest reaches no provider
    });
  });

  describe('the maker asks for a price suggestion', () => {
    const suggest = (body: Row, person: string | null = P.makerB) => call(person, 'POST', '/v1/maker/delivery-price-suggestion', { address, ...body });
    const deps = () => sb.deps as PricingDeps;
    const asked: Row[] = [];
    beforeAll(async () => {
      await expectStatus(call(P.makerB, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.ghorayeba], postalCodes: ['21236'], feeMinor: 500, etaMinutes: 30 }), 200);
    });
    /** TEST FAKES for the geocoder and the routing provider. None exists in the product. */
    function attach(over: Partial<PricingDeps> = {}) {
      asked.length = 0;
      Object.assign(deps(), {
        addressLocator: { locate: async () => DOOR },
        routePlanner: { estimate: async (from: Row, to: Row) => { asked.push({ from, to }); return ROAD; } },
        deliveryPricing: fixturePolicy, ...over,
      });
    }
    afterAll(() => { for (const key of ['addressLocator', 'routePlanner', 'deliveryPricing'] as const) delete deps()[key]; });

    it('has nothing to suggest as shipped, so the maker names the price', async () => {
      const body = await expectStatus(suggest({ handling: tray }), 200);
      expect(body).toMatchObject({ suggestion: null, manualQuote: true, road: null, missing: ['pricing_policy', 'dispatch_point'] });
    });

    it('uses the road estimate and the handling, and never shows the dispatch point', async () => {
      attach();
      await zone(C.makers.b, P.makerB, HOME);
      const small = await expectStatus(suggest({ handling: tray }), 200);
      const large = await expectStatus(suggest({ handling: event }), 200);
      expect(small).toEqual({ suggestion: { feeMinor: 355, currency: 'USD', policyVersion: fixturePolicy.version }, manualQuote: false, missing: [], road: ROAD, zoneVersion: 1, settingsVersion: 1 });
      expect(large.suggestion.feeMinor).toBe(880);
      expect(asked).toEqual([{ from: HOME, to: DOOR }, { from: HOME, to: DOOR }]);
      for (const secret of [HOME.latitude, HOME.longitude, DOOR.latitude, DOOR.longitude]) expect(JSON.stringify([small, large])).not.toContain(String(secret));
      // A suggestion changes nothing the maker set.
      expect((await rows('SELECT fee_minor FROM maker_delivery_settings WHERE maker_id = $1', C.makers.b))[0].fee_minor).toBe(500);
    });

    it.each([
      ['no geocoder', { addressLocator: undefined }, 'address_location'],
      ['an address that cannot be located', { addressLocator: { locate: async () => null } }, 'address_location'],
      ['no routing provider', { routePlanner: undefined }, 'road_estimate'],
      ['no route', { routePlanner: { estimate: async () => null } }, 'road_estimate'],
      ['a routing outage', { routePlanner: { estimate: async () => { throw new Error('outage'); } } }, 'road_estimate'],
      ['a policy that fails', { deliveryPricing: { version: 'x', feeMinor: () => { throw new Error('broken'); } } }, 'pricing_policy'],
    ])('falls back to a manual quote on %s', async (_name, over, missing) => {
      attach(over as Partial<PricingDeps>);
      expect(await expectStatus(suggest({ handling: tray }), 200)).toMatchObject({ suggestion: null, manualQuote: true, missing: [missing] });
    });

    it('calls no provider when it could not suggest anyway, and holds no transaction while it does', async () => {
      attach();
      expect(await expectStatus(suggest({}), 200)).toMatchObject({ manualQuote: true, missing: ['handling'] });
      expect(asked).toEqual([]);
      let open = -1;
      attach({ routePlanner: { estimate: async () => {
        [{ n: open }] = await rows(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`);
        return ROAD;
      } } });
      await expectStatus(suggest({ handling: tray }), 200);
      expect(open).toBe(0);
    });

    it('is for makers, inside their own market', async () => {
      await expectStatus(suggest({ handling: tray }, P.buyer1), 404);
      await expectStatus(suggest({ handling: tray }, null), 401);
      expect((await expectStatus(suggest({ handling: tray, address: { ...address, postalCode: '90210' } }), 409)).error.code).toBe('outside_market');
      await expectStatus(suggest({ handling: tray, feeMinor: 1 }), 422);
    });
  });

  describe('Start delivery / بدء التوصيل', () => {
    it('is offered to the maker as soon as the order is confirmed, with no Ready step, and records one departure', async () => {
      const { id, version } = await confirmed(readySeller());
      const before = await expectStatus(call(P.makerA, 'GET', `/v1/orders/${id}`), 200);
      expect(before.nextActions).toContain('start_delivery');
      expect(before.delivery.action).toEqual({ code: 'start_delivery', en: 'Start delivery', ar: 'بدء التوصيل' });
      expect(before.delivery.action).toEqual(START_DELIVERY);
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${id}`), 200)).delivery.action).toBeUndefined();
      sb.clock.advance(3 * MIN);
      const left = sb.clock.now();
      const after = await expectStatus(start(id, version), 200);
      expect(after).toMatchObject({ status: 'confirmed', dispatchedAt: left.toISOString(), version: version + 1 });
      expect(after.delivery).toEqual({ agreedWindow: null, estimatedArrivalAt: new Date(left.getTime() + ETA * MIN).toISOString(), arrivesEarly: false });
      expect(await departures(id)).toEqual([expect.objectContaining({ attempt: 1, departed_at: left, created_at: left, actor_id: P.makerA, maker_id: C.makers.a, market_id: MARKET })]);
      expect((await orderRow(id)).dispatched_at).toEqual(left);
      const notices = await startNotices(id);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ recipient_id: P.buyer1, kind: 'delivery.started',
        payload: { orderId: id, dispatchedAt: left.toISOString(), estimatedArrivalAt: new Date(left.getTime() + ETA * MIN).toISOString() } });
      expect(JSON.stringify(notices[0].payload)).not.toContain(address.line1);
    });

    it('does not move the time, pay or notify again on a replay, with the same key or a new one', async () => {
      const { id, version } = await confirmed(readySeller());
      const key = randomUUID();
      const first = await expectStatus(start(id, version, P.makerA, key), 200);
      sb.clock.advance(7 * MIN);
      expect((await expectStatus(start(id, version, P.makerA, key), 200)).dispatchedAt).toBe(first.dispatchedAt);
      const again = await expectStatus(start(id, version), 200);
      expect(again).toMatchObject({ dispatchedAt: first.dispatchedAt, version: first.version });
      expect(again.delivery.estimatedArrivalAt).toBe(first.delivery.estimatedArrivalAt);
      await drain(sb);
      expect(await departures(id)).toHaveLength(1);
      expect(await startNotices(id)).toHaveLength(1);
      expect(await rows('SELECT amount_minor, status FROM payables WHERE seller_order_id = $1', id)).toEqual([{ amount_minor: 1512 + FEE, status: 'pending' }]);
      expect(await rows(`SELECT count(*)::int AS n FROM journals WHERE seller_order_id = $1 AND kind = 'capture'`, id)).toEqual([{ n: 1 }]);
      expect(await rows(`SELECT count(*)::int AS n FROM audit_events WHERE subject_id = $1 AND action = 'delivery.started'`, id)).toEqual([{ n: 1 }]);
    });

    it('records one departure when the maker taps twice at once', async () => {
      const { id, version } = await confirmed(readySeller());
      const [a, b] = await race(id, () => start(id, version), () => start(id, version));
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(b.body.dispatchedAt).toBe(a.body.dispatchedAt);
      expect(await departures(id)).toHaveLength(1);
      expect(await startNotices(id)).toHaveLength(1);
    });

    it('fails, and does not mark the order as left, when the departure cannot be recorded because its table is missing', async () => {
      const { id, version } = await confirmed(readySeller());
      await db.query('ALTER TABLE delivery_departures RENAME TO delivery_departures_hidden');
      try {
        await expectStatus(start(id, version), 500);
      } finally {
        await db.query('ALTER TABLE delivery_departures_hidden RENAME TO delivery_departures');
      }
      expect(await orderRow(id)).toMatchObject({ dispatched_at: null, version });
      expect(await startNotices(id)).toEqual([]);
      expect((await expectStatus(start(id, version), 200)).dispatchedAt).not.toBeNull();
      expect(await departures(id)).toHaveLength(1);
    });

    it('warns of an early arrival and keeps the agreed window', async () => {
      const { id, version } = await confirmed(datedSeller(await slot('2027-01-12')));
      const agreedWindow = { startsAt: '2027-01-12T19:00:00.000Z', endsAt: '2027-01-12T23:00:00.000Z' };
      const before = { terms: await termsOf(id), schedule: await rows('SELECT * FROM order_schedule_terms WHERE seller_order_id = $1', id) };
      const left = sb.clock.now();
      const estimatedArrivalAt = new Date(left.getTime() + ETA * MIN).toISOString();
      const started = await expectStatus(start(id, version), 200);
      expect(started.delivery).toEqual({ agreedWindow, estimatedArrivalAt, arrivesEarly: true });
      expect((await startNotices(id))[0].payload).toEqual({ orderId: id, dispatchedAt: left.toISOString(), estimatedArrivalAt, agreedWindow, arrivesEarly: true });
      sb.clock.advance(ETA * MIN); // the maker is at the door, days before the window
      const seen = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${id}`), 200);
      expect(seen.delivery).toEqual({ agreedWindow, estimatedArrivalAt, arrivesEarly: true });
      expect({ terms: await termsOf(id), schedule: await rows('SELECT * FROM order_schedule_terms WHERE seller_order_id = $1', id) }).toEqual(before);
    });

    it('refuses another maker, the customer, a guest, a stale version, an unpaid order and a pickup', async () => {
      const { id, version } = await confirmed(readySeller());
      await expectStatus(start(id, version, P.makerB), 404);
      await expectStatus(start(id, version, P.buyer1), 404);
      await expectStatus(start(id, version, P.buyer2), 404);
      await expectStatus(start(id, version, null), 401);
      expect((await expectStatus(start(id, version - 1), 409)).error).toMatchObject({ code: 'stale_version', version });
      // Location is not collected here, so a body that carries one is refused and nothing of it is kept.
      await expectStatus(call(P.makerA, 'POST', `/v1/orders/${id}/start-delivery`, { expectedVersion: version, location: HOME }), 422);
      expect(await departures(id)).toEqual([]);
      expect((await orderRow(id)).dispatched_at).toBeNull();
      expect(await startNotices(id)).toEqual([]);

      sb.clock.advance(31 * MIN);
      const unpaid = (await expectStatus(submit(await preview(readySeller())), 201)).orders[0].sellerOrderId;
      await releaseToMaker(sb);
      const seen = await expectStatus(call(P.makerA, 'GET', `/v1/orders/${unpaid}`), 200);
      expect((await expectStatus(start(unpaid, seen.version), 409)).error.code).toBe('delivery_not_available');
      await expectStatus(cancel(unpaid, seen.version), 200);
      const { fulfillment: _delivery, ...pickup } = readySeller();
      const collected = await confirmed(pickup);
      expect((await expectStatus(start(collected.id, collected.version), 409)).error.code).toBe('delivery_not_available');
      expect((await expectStatus(call(P.makerA, 'GET', `/v1/orders/${collected.id}`), 200)).delivery).toBeUndefined();
      expect(await rows('SELECT count(*)::int AS n FROM delivery_departures WHERE seller_order_id = ANY($1::uuid[])', [unpaid, collected.id])).toEqual([{ n: 0 }]);
    });
  });

  describe('the fee', () => {
    it('goes to the maker in full, with zero commission on delivery', async () => {
      const { id } = await confirmed(readySeller());
      const posted = await rows(`SELECT p.account, p.owner_id, p.amount_minor::int AS amount FROM postings p JOIN journals j ON j.id = p.journal_id
        WHERE j.seller_order_id = $1 AND j.kind = 'capture'`, id);
      const of = (account: string) => posted.filter((p) => p.account === account);
      // Product 1800: commission 16% of the product alone = 288. Service fee 108. Delivery 450 reaches the maker untouched.
      expect(of('revenue:commission')).toEqual([expect.objectContaining({ amount: -288 })]);
      expect(of('revenue:service_fee')).toEqual([expect.objectContaining({ amount: -108 })]);
      expect(of('liability:maker_payable')).toEqual([expect.objectContaining({ owner_id: C.makers.a, amount: -(1800 - 288 + FEE) })]);
      expect(posted.reduce((sum, p) => sum + p.amount, 0)).toBe(0);
    });

    it('stays with the maker in full when the commission is decided and snapshotted at capture', async () => {
      // Synthetic tier policy and plan, the P05-06 sandbox fixture. Not founder policy.
      await db.query(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,effective_at,timezone,author_id,reason,created_at)
        VALUES('global','global',1,3,5,'2026-12-07T05:00:00Z','America/New_York',$1,'fixture','2026-12-01T00:00:00Z')`, [P.founderA]);
      await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
        VALUES ('fixture','p03-10','basic',1,$1,'basic',$2,$2)`, [C.makers.a, sb.clock.now()]);
      sb.clock.advance(31 * MIN);
      const id = (await expectStatus(submit(await preview(readySeller())), 201)).orders[0].sellerOrderId as string;
      await withTx(db, (tx) => enableSandboxCommission(tx, sb.deps, id));
      await releaseToMaker(sb);
      expect((await accept(sb, P.makerA, id)).status).toBe(202);
      await drain(sb);
      expect(await rows('SELECT basis_minor, applied_bps, commission_minor, maker_payable_minor FROM commission_snapshots WHERE seller_order_id = $1', id))
        .toEqual([{ basis_minor: 1800, applied_bps: 1600, commission_minor: 288, maker_payable_minor: 1512 + FEE }]);
      expect(await rows(`SELECT p.amount_minor::int AS amount FROM postings p JOIN journals j ON j.id = p.journal_id
        WHERE j.seller_order_id = $1 AND j.kind = 'capture' AND p.account = 'liability:maker_payable'`, id)).toEqual([{ amount: -(1512 + FEE) }]);
    });

    it('is returned when the cancellation is decided first, and the maker can no longer leave', async () => {
      const { id, version } = await confirmed(readySeller());
      const [canceled, started] = await race(id, () => cancel(id, version), () => start(id, version));
      expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
      expect(started.status).toBe(409);
      expect(started.body.error.code).toBe('delivery_not_available');
      await drain(sb);
      expect(await orderRow(id)).toMatchObject({ status: 'canceled', dispatched_at: null, cancel_reason: 'customer_delivery_cancel_before_dispatch' });
      expect([await refunded(id), await retained(id)]).toEqual([FEE, [1512]]);
      expect(await departures(id)).toEqual([]);
      expect(await startNotices(id)).toEqual([]);
    });

    it('is kept when the departure is decided first, and the cancellation must be asked for again knowing it', async () => {
      const { id, version } = await confirmed(readySeller());
      const [started, canceled] = await race(id, () => start(id, version), () => cancel(id, version));
      expect(started.status, JSON.stringify(started.body)).toBe(200);
      expect(canceled.status).toBe(409);
      expect(canceled.body.error).toMatchObject({ code: 'stale_version', version: version + 1 });
      expect((await orderRow(id)).status).toBe('confirmed');
      await expectStatus(cancel(id, version + 1), 200);
      await drain(sb);
      expect(await orderRow(id)).toMatchObject({ status: 'canceled', cancel_reason: 'customer_delivery_cancel_after_dispatch' });
      expect([await refunded(id), await retained(id)]).toEqual([0, [1512 + FEE]]);
      expect(await departures(id)).toHaveLength(1);
      expect(await startNotices(id)).toHaveLength(1);
      await settleAdmissions();
    });
  });
});
