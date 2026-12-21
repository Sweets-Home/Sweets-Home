import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { api, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { withTx } from '../../src/db/pool';
import { decideCircle, distanceMetres, PICKUP_AVAILABLE, type AddressLocator, type CoverageDeps } from '../../src/modules/fulfillment/coverage';
import { resetDb } from '../helpers/db';
import { freshWorld } from '../helpers/sandbox';

// P03-09 · Delivery geography (R12.01, R12.04).
//
// Boundary policy. Whether exactly 5.00 miles is inside a 10-mile circle is founder decision 5 (docs/delivery/qa/p03-founder-decisions-2026-12-17.md),
// confirmed by one founder only. The code never decides it: each delivery_zones row carries its own `boundary_policy` text and the
// evaluator reads it. Both policies are tested below under clearly labelled fixtures. "inclusive" is the FIXTURE the plan names (R12.04),
// not a shipped default. No dollar band and no platform mileage cap is used anywhere here.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MILE = 1609.344; // international mile in metres, exact by definition
/** A synthetic dispatch point. It stands in for a maker's private kitchen and must never appear in a response. */
const CENTER = { latitude: 39.25, longitude: -76.5 };
const PRIVATE_MARKERS = ['39.25', '-76.5', 'dispatch', 'latitude', 'longitude', 'diameter', 'center'];

const inZip = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
const unlistedZip = { ...inZip, postalCode: '21128' }; // in the market, not in the maker's list
const outsideMarket = { ...inZip, postalCode: '90210' };

interface Point { latitude: number; longitude: number }

describe('P03-09 delivery geography', () => {
  let sb: Sandbox;
  let located: Map<string, Point | null | 'throw'>;
  let calls: string[];
  let seen: Array<{ line1: string; region: string }>;

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    located = new Map();
    calls = [];
    seen = [];
    const locator: AddressLocator = {
      async locate(address) {
        calls.push(address.line1);
        seen.push({ line1: address.line1, region: address.region });
        const hit = located.get(address.line1);
        if (hit === 'throw') throw new Error('geocoder outage');
        return hit ?? null;
      },
    };
    (sb.deps as CoverageDeps).addressLocator = locator;
  });
  afterEach(async () => { await sb?.app.close(); });

  const pool = () => sb.deps.pool;
  /** The ZIP policy goes through the existing maker route, so the revision moves the way it does in production. */
  async function zipPolicy(over: Record<string, unknown> = {}) {
    const response = await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', {
      enabled: true, listingIds: [C.listings.brownies], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45, ...over,
    });
    expect(response.status).toBe(200);
    return response.body.revision as number;
  }
  /** Makes the circle current, retiring the previous one; the zone revision is its own counter, apart from the ZIP policy's. There is no maker route for it yet (see the handoff). */
  async function circle(diameter: number | null, policy: string, unit: 'mi' | 'km' = 'mi', center: Point | null = CENTER) {
    await withTx(pool(), async (tx) => {
      await tx.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1 AND superseded_at IS NULL', [C.makers.a, sb.clock.now()]);
      const { rows: [{ next }] } = await tx.query('SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM delivery_zones WHERE maker_id = $1', [C.makers.a]);
      await tx.query(
        `INSERT INTO delivery_zones (maker_id, market_id, revision, dispatch_latitude, dispatch_longitude, diameter, diameter_unit, boundary_policy, actor_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [C.makers.a, MARKET, Number(next), center?.latitude ?? null, center?.longitude ?? null, diameter, diameter === null ? null : unit, policy, P.makerA, sb.clock.now()],
      );
    });
  }
  /** A point exactly `metres` east of the dispatch point along the WGS84 geodesic, so each fixture's distance is known to the metre. */
  async function eastOfCenter(metres: number): Promise<Point> {
    const { rows: [point] } = await pool().query(
      `SELECT ST_Y(p::geometry) AS latitude, ST_X(p::geometry) AS longitude
         FROM (SELECT ST_Project(ST_SetSRID(ST_MakePoint($1::float8, $2::float8), 4326)::geography, $3::float8, radians(90)::float8) AS p) AS q`,
      [CENTER.longitude, CENTER.latitude, metres]);
    return { latitude: point.latitude, longitude: point.longitude };
  }
  async function at(miles: number, line1 = `${miles} Mile Road`) {
    located.set(line1, await eastOfCenter(miles * MILE));
    return { ...inZip, line1 };
  }
  const options = (body: Record<string, unknown>, person: string | null = P.buyer1) =>
    api(sb, person, 'POST', '/v1/fulfillment/options', { makerId: C.makers.a, listingId: C.listings.brownies, ...body });
  /** Nothing about the private centre or the circle may leave the server in any response, including errors. */
  const assertNoPrivateData = (response: { body?: unknown }) => {
    const text = JSON.stringify(response.body ?? {}).toLowerCase();
    for (const marker of PRIVATE_MARKERS) expect(text, `response leaked "${marker}"`).not.toContain(marker);
  };

  describe('inclusive boundary policy (fixture, founder decision 5 pending a second founder)', () => {
    beforeEach(async () => { await zipPolicy(); await circle(10, 'inclusive'); });

    it.each([[4.99, true], [5.0, true], [5.01, false]])('a 10-mile diameter at %s miles: delivery %s', async (miles, delivery) => {
      const address = await at(miles);
      const response = await options({ address });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ delivery, pickup: true, reason: delivery ? 'eligible' : 'outside_circle' });
      assertNoPrivateData(response);
    });

    it('measures kilometres as well as miles', async () => {
      await circle(10, 'inclusive', 'km');
      located.set('inside', await eastOfCenter(5000));
      located.set('beyond', await eastOfCenter(5010));
      expect((await options({ address: { ...inZip, line1: 'inside' } })).body).toMatchObject({ delivery: true });
      expect((await options({ address: { ...inZip, line1: 'beyond' } })).body).toMatchObject({ delivery: false, reason: 'outside_circle' });
    });
  });

  describe('exclusive boundary policy (alternative fixture, same data model)', () => {
    beforeEach(async () => { await zipPolicy(); await circle(10, 'exclusive'); });

    it.each([[4.99, true], [5.0, false], [5.01, false]])('a 10-mile diameter at %s miles: delivery %s', async (miles, delivery) => {
      const response = await options({ address: await at(miles) });
      expect(response.body).toMatchObject({ delivery, pickup: true, reason: delivery ? 'eligible' : 'outside_circle' });
    });
  });

  it('refuses to guess an unrecognised boundary policy: no delivery, never broader', async () => {
    await zipPolicy(); await circle(10, 'rounded to the nearest tenth');
    const response = await options({ address: await at(1) });
    expect(response.body).toMatchObject({ delivery: false, pickup: true, reason: 'boundary_policy_unknown' });
  });

  describe('outside the circle but inside a selected ZIP', () => {
    it('offers pickup only, with the bilingual message and the zone version, and not the private centre', async () => {
      const settings = await zipPolicy(); await circle(10, 'inclusive');
      const response = await options({ address: await at(5.01) });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        delivery: false, pickup: true, reason: 'outside_circle', zoneVersion: 1, settingsVersion: settings,
        message: { en: 'Pickup available', ar: 'الاستلام متاح' },
      });
      expect(PICKUP_AVAILABLE).toEqual({ en: 'Pickup available', ar: 'الاستلام متاح' });
      assertNoPrivateData(response);
    });
  });

  describe('selected ZIPs', () => {
    it('refuses delivery to a ZIP outside the list, and offers pickup, without consulting the locator', async () => {
      await zipPolicy(); await circle(10, 'inclusive');
      const response = await options({ address: unlistedZip });
      expect(response.body).toMatchObject({ delivery: false, pickup: true, reason: 'zip_not_served', message: { en: 'Pickup available' } });
      expect(calls).toEqual([]);
    });

    it('treats no circle as ZIPs alone, and never asks the locator', async () => {
      const settings = await zipPolicy();
      const listed = await options({ address: inZip });
      expect(listed.body).toEqual({ delivery: true, pickup: true, reason: 'eligible', zoneVersion: null, settingsVersion: settings });
      expect((await options({ address: unlistedZip })).body).toMatchObject({ delivery: false, reason: 'zip_not_served' });
      expect(calls).toEqual([]);
    });

    it('ignores a retired circle: only the current zone applies', async () => {
      await zipPolicy(); await circle(1, 'inclusive'); await circle(null, 'inclusive', 'mi', null);
      located.set('far', await eastOfCenter(50 * MILE));
      expect((await options({ address: { ...inZip, line1: 'far' } })).body).toMatchObject({ delivery: true, reason: 'eligible' });
      expect(calls).toEqual([]);
    });

    it('is a ZIP-only decision for a maker that has never had a zone row (existing configured makers)', async () => {
      await zipPolicy();
      const rows = await pool().query('SELECT 1 FROM delivery_zones WHERE maker_id = $1', [C.makers.a]);
      expect(rows.rowCount).toBe(0);
      expect((await options({ address: inZip })).body).toMatchObject({ delivery: true });
    });
  });

  describe('missing coordinates and service outages never broaden coverage', () => {
    beforeEach(async () => { await zipPolicy(); await circle(10, 'inclusive'); });

    it('cannot establish circle eligibility without coordinates', async () => {
      const response = await options({ address: { ...inZip, line1: 'nowhere known' } });
      expect(response.body).toMatchObject({ delivery: false, pickup: true, reason: 'address_not_located', message: { en: 'Pickup available' } });
    });

    it.each([[NaN, -76.5], [91, 0], [0, 181], [Infinity, 0]])('rejects an unusable coordinate (%s, %s) as missing', async (latitude, longitude) => {
      located.set('bad', { latitude, longitude });
      expect((await options({ address: { ...inZip, line1: 'bad' } })).body).toMatchObject({ delivery: false, reason: 'address_not_located' });
    });

    it('treats a geocoder or route outage as no delivery', async () => {
      located.set('down', 'throw');
      const response = await options({ address: { ...inZip, line1: 'down' } });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ delivery: false, pickup: true, reason: 'locator_unavailable' });
      assertNoPrivateData(response);
    });

    it('treats an unconfigured locator the same way', async () => {
      delete (sb.deps as CoverageDeps).addressLocator;
      expect((await options({ address: inZip })).body).toMatchObject({ delivery: false, reason: 'locator_unavailable' });
    });

    it('does not let an outage matter when there is no circle', async () => {
      await circle(null, 'inclusive', 'mi', null);
      located.set('down', 'throw');
      expect((await options({ address: { ...inZip, line1: 'down' } })).body).toMatchObject({ delivery: true });
    });
  });

  describe('two counters, two names', () => {
    // maker_delivery_settings.revision moves on every ZIP-policy save; delivery_zones.revision moves only when the circle is replaced.
    // delivery_terms.zone_revision is a foreign key to the second one, so that is the one the response calls zoneVersion.
    it('returns the current zone revision as zoneVersion and the ZIP policy revision as settingsVersion, even when they differ', async () => {
      await zipPolicy(); await zipPolicy({ feeMinor: 500 }); const settings = await zipPolicy({ feeMinor: 550 });
      expect(settings).toBe(3);
      await circle(10, 'inclusive');
      const response = await options({ address: await at(1) });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ delivery: true, pickup: true, reason: 'eligible', zoneVersion: 1, settingsVersion: 3 });
    });

    it('returns a null zoneVersion for a maker with no current zone, and still reports the ZIP policy revision', async () => {
      await zipPolicy(); await zipPolicy({ feeMinor: 500 }); await zipPolicy({ feeMinor: 550 });
      const response = await options({ address: inZip });
      expect(response.body).toEqual({ delivery: true, pickup: true, reason: 'eligible', zoneVersion: null, settingsVersion: 3 });
      expect((await options({ address: unlistedZip })).body).toMatchObject({ zoneVersion: null, settingsVersion: 3, reason: 'zip_not_served' });
    });

    it('reports a retired circle as no current zone', async () => {
      await zipPolicy(); await circle(10, 'inclusive'); await circle(null, 'inclusive', 'mi', null);
      expect((await options({ address: inZip })).body).toMatchObject({ zoneVersion: 2, settingsVersion: 1 });
      await withTx(pool(), (tx) => tx.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1 AND superseded_at IS NULL', [C.makers.a, sb.clock.now()]));
      expect((await options({ address: inZip })).body).toMatchObject({ zoneVersion: null, settingsVersion: 1 });
    });

    it('makes an old zoneVersion stale when a new circle replaces it, although the ZIP policy did not change', async () => {
      const settings = await zipPolicy(); await circle(10, 'inclusive');
      expect((await options({ address: await at(1), zoneVersion: 1, settingsVersion: settings })).status).toBe(200);
      await circle(8, 'inclusive');
      const stale = await options({ address: await at(1), zoneVersion: 1, settingsVersion: settings });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ error: { code: 'zone_revision_stale', zoneVersion: 2, settingsVersion: settings } });
      assertNoPrivateData(stale);
      expect((await options({ address: await at(1), zoneVersion: 2, settingsVersion: settings })).body).toMatchObject({ delivery: true, zoneVersion: 2 });
    });

    it('makes an old settingsVersion stale when the ZIP policy is saved, although the circle did not change', async () => {
      const first = await zipPolicy(); await circle(10, 'inclusive');
      const second = await zipPolicy({ feeMinor: 500 });
      expect(second).toBe(first + 1);
      const stale = await options({ address: await at(1), zoneVersion: 1, settingsVersion: first });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ error: { code: 'settings_revision_stale', zoneVersion: 1, settingsVersion: second } });
      assertNoPrivateData(stale);
      expect((await options({ address: await at(1), zoneVersion: 1, settingsVersion: second })).body).toMatchObject({ delivery: true });
    });

    it('checks each expectation on its own: either one alone is enough, and a missing one is not checked', async () => {
      const first = await zipPolicy(); await circle(10, 'inclusive'); await zipPolicy({ feeMinor: 500 }); await circle(8, 'inclusive');
      const address = await at(1);
      expect((await options({ address, zoneVersion: 1 })).body).toMatchObject({ error: { code: 'zone_revision_stale' } });
      expect((await options({ address, settingsVersion: first })).body).toMatchObject({ error: { code: 'settings_revision_stale' } });
      expect((await options({ address, zoneVersion: 2 })).status).toBe(200);
      expect((await options({ address, settingsVersion: first + 1 })).status).toBe(200);
      expect((await options({ address })).status).toBe(200);
      // Both stale: the circle is named first, since it is the one a delivery quote is bound to.
      expect((await options({ address, zoneVersion: 1, settingsVersion: first })).body).toMatchObject({ error: { code: 'zone_revision_stale' } });
    });

    it('lets a client that saw no circle say so: null matches only a maker with no current zone', async () => {
      await zipPolicy();
      expect((await options({ address: inZip, zoneVersion: null })).status).toBe(200);
      await circle(10, 'inclusive');
      const stale = await options({ address: await at(1), zoneVersion: null });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ error: { code: 'zone_revision_stale', zoneVersion: 1 } });
    });

    it('refuses an expectation that cannot be a revision', async () => {
      await zipPolicy();
      for (const bad of [0, -1, 1.5, '1']) {
        expect((await options({ address: inZip, zoneVersion: bad })).status, `zoneVersion ${bad}`).toBe(422);
        expect((await options({ address: inZip, settingsVersion: bad === 0 ? -1 : bad })).status, `settingsVersion ${bad}`).toBe(422);
      }
    });

    it('returns a zoneVersion that delivery_terms.zone_revision accepts, and a settingsVersion that it does not', async () => {
      await setupPayment(sb, P.buyer1);
      const orderId = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
      const { rows: [order] } = await pool().query('SELECT id, maker_id, market_id, customer_id, currency FROM seller_orders WHERE id = $1', [orderId]);
      await zipPolicy(); await zipPolicy({ feeMinor: 500 }); await zipPolicy({ feeMinor: 550 });
      await circle(10, 'inclusive');
      const response = await options({ address: await at(1) });
      expect(response.body).toMatchObject({ zoneVersion: 1, settingsVersion: 3 });

      const terms = (zoneRevision: number) => pool().query(
        `INSERT INTO delivery_terms (seller_order_id, maker_id, market_id, customer_id, version, zone_revision, address, address_digest, currency, fee_minor,
                                     eta_starts_at, eta_ends_at, policy_version, actor_id, created_at)
         VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, 450, $9, $10, 'sandbox-fixture-v1', $11, $9)
         RETURNING zone_revision`,
        [order.id, order.maker_id, order.market_id, order.customer_id, zoneRevision, JSON.stringify(inZip), 'a'.repeat(64), order.currency,
          sb.clock.now(), new Date(sb.clock.now().getTime() + 3_600_000), P.buyer1]);
      // The ZIP policy counter is 3 and no zone has revision 3: storing it would be refused by the database.
      await expect(terms(response.body.settingsVersion)).rejects.toMatchObject({ constraint: 'delivery_terms_zone' });
      const stored = await terms(response.body.zoneVersion);
      expect(stored.rows[0].zone_revision).toBe(1);
    });
  });

  describe('order of checks', () => {
    beforeEach(async () => { await zipPolicy(); await circle(10, 'inclusive'); });

    it('checks the market before the ZIP list', async () => {
      const response = await options({ address: outsideMarket });
      expect(response.body).toMatchObject({ delivery: false, pickup: true, reason: 'outside_market' });
      expect(calls).toEqual([]);
    });

    it('refuses a different market outright', async () => {
      const response = await options({ marketId: SANDBOX_IDS.markets.london, address: unlistedZip });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ error: { code: 'market_mismatch' } });
    });

    it('treats a region that is not the market region as outside the market even when the ZIP is listed', async () => {
      expect((await options({ address: { ...inZip, region: 'VA' } })).body).toMatchObject({ delivery: false, reason: 'outside_market' });
    });

    it('validates and normalises the address before the ZIP, and passes the normalised form on', async () => {
      expect((await options({ address: { ...inZip, postalCode: '2123' } })).status).toBe(422);
      expect((await options({ address: { ...inZip, postalCode: '21236-1234' } })).status).toBe(422);
      expect((await options({ address: { ...inZip, line1: '  ' } })).status).toBe(422);
      expect((await options({ address: { ...inZip, extra: 1 } })).status).toBe(422);
      located.set('10 Test Avenue', await eastOfCenter(1000));
      const response = await options({ address: { ...inZip, line1: '  10   Test   Avenue ', region: ' md ' } });
      expect(response.body).toMatchObject({ delivery: true });
      expect(seen).toEqual([{ line1: '10 Test Avenue', region: 'MD' }]);
    });

    it('checks the listing before the circle', async () => {
      const response = await options({ listingId: C.listings.maamoul, address: await at(1) });
      expect(response.body).toMatchObject({ delivery: false, pickup: true, reason: 'listing_not_delivered' });
      expect(calls).toEqual([]);
    });

    it('is not an oracle for other makers listings or unknown makers', async () => {
      expect((await options({ listingId: C.listings.ghorayeba, address: inZip })).status).toBe(404);
      expect((await options({ makerId: C.makers.b, listingId: C.listings.ghorayeba, address: inZip })).body).toMatchObject({ delivery: false, reason: 'delivery_not_offered' });
      expect((await options({ makerId: '00000000-0000-4000-8000-000000000000', address: inZip })).status).toBe(404);
    });
  });

  it('offers no delivery when the maker does not deliver, and still offers pickup', async () => {
    await zipPolicy({ enabled: false });
    expect((await options({ address: inZip })).body).toMatchObject({ delivery: false, pickup: true, reason: 'delivery_not_offered', message: { en: 'Pickup available' } });
  });

  it('re-evaluates on every address change and keeps nothing between requests', async () => {
    await zipPolicy(); await circle(10, 'inclusive');
    const near = await at(2, 'near');
    const far = await at(7, 'far');
    expect((await options({ address: near })).body).toMatchObject({ delivery: true });
    expect((await options({ address: far })).body).toMatchObject({ delivery: false, reason: 'outside_circle' });
    expect((await options({ address: near })).body).toMatchObject({ delivery: true });
    expect(calls).toEqual(['near', 'far', 'near']);
  });

  it('needs a signed-in account and a strict body', async () => {
    await zipPolicy();
    expect((await options({ address: inZip }, null)).status).toBe(401);
    expect((await options({ address: inZip, latitude: 1 })).status).toBe(422);
    expect((await api(sb, P.buyer1, 'POST', '/v1/fulfillment/options', { makerId: C.makers.a, address: inZip })).status).toBe(422);
  });

  it('leaves the existing public and maker fulfillment routes as they were', async () => {
    const revision = await zipPolicy(); await circle(10, 'inclusive');
    const view = await api(sb, null, 'GET', `/v1/makers/${C.makers.a}/fulfillment`);
    expect(view.status).toBe(200);
    expect(view.body).toEqual({
      makerId: C.makers.a, pickupLocality: 'Perry Hall, MD',
      delivery: { enabled: true, listingIds: [C.listings.brownies], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45, revision },
    });
    assertNoPrivateData(view);
    const put = await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies], postalCodes: ['21236', '21128'], feeMinor: 450, etaMinutes: 45 });
    expect(put.body).toMatchObject({ makerId: C.makers.a, revision: revision + 1 });
    assertNoPrivateData(put);
  });

  describe('a circle whose centre is gone', () => {
    // The schema refuses a current circle without a point (delivery_zones_circle_needs_point, delivery_zones_erasure), so the only way to
    // reach the guard is to lift those two constraints for this test. Both are put back afterwards, because the test database is shared.
    it('cannot grant delivery: no centre means no distance, so the answer is pickup only and the locator is not asked', async () => {
      await zipPolicy(); await circle(10, 'inclusive');
      await pool().query('ALTER TABLE delivery_zones DROP CONSTRAINT delivery_zones_circle_needs_point, DROP CONSTRAINT delivery_zones_erasure');
      try {
        await pool().query('UPDATE delivery_zones SET dispatch_latitude = NULL, dispatch_longitude = NULL, erased_at = $2 WHERE maker_id = $1 AND superseded_at IS NULL', [C.makers.a, sb.clock.now()]);
        const response = await options({ address: await at(1) });
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ delivery: false, pickup: true, reason: 'coverage_unavailable', message: { en: 'Pickup available' }, zoneVersion: 1 });
        expect(calls).toEqual([]);
        assertNoPrivateData(response);
      } finally {
        await resetDb(pool()); // delivery_zones forbids DELETE; the shared reset empties it, so the constraints can be put back
        await pool().query(`ALTER TABLE delivery_zones
          ADD CONSTRAINT delivery_zones_circle_needs_point CHECK (diameter IS NULL OR dispatch_latitude IS NOT NULL OR erased_at IS NOT NULL),
          ADD CONSTRAINT delivery_zones_erasure CHECK (erased_at IS NULL OR (superseded_at IS NOT NULL AND dispatch_latitude IS NULL AND dispatch_longitude IS NULL))`);
      }
    });
  });

  describe('a listing a customer cannot see', () => {
    it.each(['draft', 'incomplete', 'paused', 'archived', 'restricted'])('treats a %s listing as not found, as public discovery does, and never as eligible', async (status) => {
      await zipPolicy(); await circle(10, 'inclusive');
      await pool().query('UPDATE listings SET status = $2 WHERE id = $1', [C.listings.brownies, status]);
      const response = await options({ address: await at(1) });
      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({ error: { code: 'listing_not_found' } });
      expect(calls).toEqual([]);
      assertNoPrivateData(response);
    });

    it('answers the same for an archived listing as for a listing that does not exist', async () => {
      await zipPolicy();
      await pool().query(`UPDATE listings SET status = 'archived' WHERE id = $1`, [C.listings.brownies]);
      const archived = await options({ address: inZip });
      const missing = await options({ listingId: '00000000-0000-4000-8000-000000000000', address: inZip });
      expect(archived.status).toBe(missing.status);
      expect(archived.body).toEqual(missing.body);
    });
  });

  describe('the distance rule', () => {
    it('uses PostGIS geodesic distance on the WGS84 spheroid, accurate far below the 0.01-mile fixture step', async () => {
      const target = await eastOfCenter(5 * MILE);
      const metres = await withTx(pool(), (tx) => distanceMetres(tx, CENTER, target));
      expect(Math.abs(metres - 5 * MILE)).toBeLessThan(1e-6); // a micrometre; 0.01 mile is 16 m
    });

    it('would not be safe on a sphere: the great-circle formula is out by more than the fixture step at 5 miles', async () => {
      const target = await eastOfCenter(5 * MILE);
      const metres = await withTx(pool(), (tx) => distanceMetres(tx, CENTER, target));
      const rad = (d: number) => d * Math.PI / 180;
      const a = Math.sin(rad(target.latitude - CENTER.latitude) / 2) ** 2
        + Math.cos(rad(CENTER.latitude)) * Math.cos(rad(target.latitude)) * Math.sin(rad(target.longitude - CENTER.longitude) / 2) ** 2;
      const sphere = 2 * 6_371_008.8 * Math.asin(Math.sqrt(a));
      const error = Math.abs(sphere - metres);
      expect(error).toBeGreaterThan(0.01 * MILE); // so a spherical shortcut would flip the 4.99 / 5.01 fixtures' margin
    });
  });
});

describe('decideCircle (pure rule)', () => {
  const radius = 5 * MILE;
  it.each([
    ['inclusive', radius - 16, 'inside'], ['inclusive', radius, 'inside'], ['inclusive', radius + 16, 'outside'],
    ['exclusive', radius - 16, 'inside'], ['exclusive', radius, 'outside'], ['exclusive', radius + 16, 'outside'],
  ])('%s at %s m from the edge is %s', (policy, distance, expected) => {
    expect(decideCircle({ distanceMetres: distance, radiusMetres: radius, policy })).toBe(expected);
  });
  it('treats float noise of a nanometre on the edge as the edge, not as a side', () => {
    expect(decideCircle({ distanceMetres: radius + 1e-9, radiusMetres: radius, policy: 'inclusive' })).toBe('inside');
    expect(decideCircle({ distanceMetres: radius - 1e-9, radiusMetres: radius, policy: 'exclusive' })).toBe('outside');
  });
  it.each([NaN, Infinity, -1])('cannot decide on distance %s', (distance) => {
    expect(decideCircle({ distanceMetres: distance, radiusMetres: radius, policy: 'inclusive' })).toBe('unknown');
  });
  it.each([NaN, 0, -5])('cannot decide on radius %s', (r) => {
    expect(decideCircle({ distanceMetres: 1, radiusMetres: r, policy: 'inclusive' })).toBe('unknown');
  });
  it('cannot decide on an unrecognised policy', () => {
    expect(decideCircle({ distanceMetres: 1, radiusMetres: radius, policy: 'Inclusive ' })).toBe('policy_unknown');
  });
});
