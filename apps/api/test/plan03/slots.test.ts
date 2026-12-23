import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { commitSlotHolds, holdRevisionExtras, holdSlotUnits, releaseRevisionHolds, releaseSlotHolds, resolveLocalInstant, secureRevisionHolds } from '../../src/modules/inventory/slots';
import { api, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
type Row = Record<string, any>;

// SANDBOX FIXTURE, not founder policy. Lead time and cutoff are data on the maker's calendar; these values only
// exercise the rules. No rush pricing exists anywhere in this suite.
const FIXTURE_ZONE = 'America/New_York';
const FIXTURE_LEAD_MINUTES = 120;
const FIXTURE_CUTOFF = { daysBefore: 1, localTime: '20:00' };
const window = (start: string, end: string, limitUnits: number) => ({ start, end, limitUnits });
const FIXTURE_WEEK = {
  mon: [window('09:00', '13:00', 6), window('14:00', '18:00', 4)],
  wed: [window('09:00', '13:00', 6)],
  sun: [window('02:00', '05:00', 3), window('09:00', '12:00', 3)],
};
const CHOOSE_ANOTHER = { code: 'choose_another_time', en: 'Choose another time', ar: 'اختر وقتًا آخر' };

const maamoul = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const cakeOption = {
  optionKey: 'cake-8in', label: '8-inch cake (synthetic)', priceMinor: 2400, ingredients: ['flour', 'cocoa', 'butter', 'eggs', 'sugar'],
  allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'], allergenInfoComplete: true, enabled: true,
  methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 3,
};
const miniOption = { ...cakeOption, optionKey: 'cake-mini', label: 'Mini cake (synthetic)', priceMinor: 900, methods: ['pickup'], workUnits: 1 };
const boxOption = {
  optionKey: 'box-12', label: 'Box of 12 (synthetic)', priceMinor: 1800, ingredients: ['semolina', 'dates', 'butter'],
  allergensDeclared: ['wheat', 'milk'], crossContact: ['sesame'], allergenInfoComplete: true, enabled: true,
  methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 1,
};
const chilledOption = { ...boxOption, optionKey: 'chilled', label: 'Chilled box (synthetic)', enabled: false };

describe('P03-02 availability and dated variants', () => {
  let sb: Sandbox;
  let db: Pool;
  let orderA: Row;
  let orderC: Row;
  let orderD: Row;

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) => api(sb, person, method, url, body);
  async function expectStatus(result: Promise<{ status: number; body: any }>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const calendar = (body: Record<string, unknown>, person: string | null = P.makerA) => call(person, 'PUT', '/v1/maker/calendar', body);
  const slotsFor = (listingId: string, query: string, person: string | null = P.buyer1) =>
    call(person, 'GET', `/v1/listings/${listingId}/slots?${query}`);
  const stockOf = async (listingId: string) =>
    (await db.query('SELECT on_hand - held AS available FROM stock_items WHERE listing_id = $1', [listingId])).rows[0].available as number;
  const slotRow = async (id: string) => (await db.query('SELECT * FROM capacity_slots WHERE id = $1', [id])).rows[0] as Row;
  const slotsOfMaker = async () => (await db.query(
    'SELECT id, limit_units, held, committed, version FROM capacity_slots WHERE maker_id = $1 ORDER BY starts_at, id', [C.makers.a])).rows;
  const loadOrder = async (id: string) => (await db.query('SELECT * FROM seller_orders WHERE id = $1', [id])).rows[0] as Row;
  const hold = (order: Row, slotId: string, units: number) => withTx(db, (tx) => holdSlotUnits(tx, {
    slotId, sellerOrderId: order.id, units, actorId: order.customer_id, expiresAt: null, now: sb.clock.now(),
  }));
  const release = (order: Row) => withTx(db, (tx) => releaseSlotHolds(tx, { sellerOrderId: order.id, now: sb.clock.now() }));
  const commit = (order: Row) => withTx(db, (tx) => commitSlotHolds(tx, { sellerOrderId: order.id, now: sb.clock.now() }));

  /** Revise a listing (a new immutable version), give that version its variants and publish it. */
  const putOptions = (listingId: string, expectedVersion: number, options: Row[], person: string | null = P.makerA) =>
    call(person, 'PUT', `/v1/listings/${listingId}/options`, { expectedVersion, options });
  async function publishWithOptions(listingId: string, options: Row[], title: string) {
    const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${listingId}`, { title }), 200);
    await expectStatus(putOptions(listingId, revised.version, options), 200);
    return expectStatus(call(P.makerA, 'POST', `/v1/listings/${listingId}/publish`, {}), 200);
  }

  beforeAll(async () => {
    ({ sb } = await freshWorld()); // fixture orders are placed at the sandbox's default time, then the clock moves
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    orderA = await loadOrder(await placeConfirmedOrder(sb, P.buyer1, maamoul));
    orderC = await loadOrder(await placeConfirmedOrder(sb, P.buyer2, maamoul));
    // The seeded brownie stock is one tray. Sell it to leave the listing with ready-sale stock 0 (and a stock row), and take
    // another tray in first so a second buyer can have order D. A buyer cannot repeat a listing.
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/stock`, { quantity: 1, reason: 'Synthetic fixture stock' }), 200);
    orderD = await loadOrder(await placeConfirmedOrder(sb, P.buyer1, brownies));
    await placeConfirmedOrder(sb, P.buyer2, brownies);
    sb.clock.set('2027-01-02T15:00:00.000Z'); // Saturday 10:00 in the fixture zone
    await publishWithOptions(C.listings.brownies, [cakeOption, miniOption], 'Brownie tray (dated)');
    await publishWithOptions(C.listings.maamoul, [boxOption, chilledOption], 'Date maamoul box (dated)');
  }, 180_000);

  afterAll(async () => {
    await sb?.app.close();
  });

  it('keeps maker calendars versioned and private to their maker', async () => {
    await expectStatus(calendar({ expectedVersion: 0, zone: FIXTURE_ZONE }), 422); // a first calendar must state its own lead time and hours
    await expectStatus(calendar({ expectedVersion: 0, zone: 'Mars/Olympus', weeklyHours: FIXTURE_WEEK, leadMinutes: 0 }), 422);
    await expectStatus(calendar({ expectedVersion: 0, zone: FIXTURE_ZONE, weeklyHours: { mon: [window('13:00', '09:00', 1)] }, leadMinutes: 0 }), 422);
    await expectStatus(calendar({ expectedVersion: 0, zone: FIXTURE_ZONE, weeklyHours: { mon: [window('09:00', '12:00', 1), window('11:00', '13:00', 1)] }, leadMinutes: 0 }), 422);
    await expectStatus(calendar({ expectedVersion: 0, zone: FIXTURE_ZONE, weeklyHours: FIXTURE_WEEK, leadMinutes: 0 }, null), 401);
    await expectStatus(calendar({ expectedVersion: 0, zone: FIXTURE_ZONE, weeklyHours: FIXTURE_WEEK, leadMinutes: 0 }, P.buyer1), 404);

    const first = await expectStatus(calendar({
      expectedVersion: 0, zone: FIXTURE_ZONE, weeklyHours: FIXTURE_WEEK, leadMinutes: FIXTURE_LEAD_MINUTES, cutoffRule: FIXTURE_CUTOFF,
    }), 200);
    expect(first).toEqual({ version: 1 });
    const second = await expectStatus(calendar({ expectedVersion: 1, blackouts: ['2027-01-03'], zone: FIXTURE_ZONE }), 200);
    expect(second).toEqual({ version: 2 });
    const stale = await expectStatus(calendar({ expectedVersion: 1, blackouts: [] }), 409);
    expect(stale.error).toMatchObject({ code: 'calendar_version_conflict', version: 2 });

    const mine = await expectStatus(call(P.makerA, 'GET', '/v1/maker/calendar'), 200);
    expect(mine).toMatchObject({ version: 2, zone: FIXTURE_ZONE, blackouts: ['2027-01-03'], leadMinutes: FIXTURE_LEAD_MINUTES, cutoffRule: FIXTURE_CUTOFF });
    await expectStatus(call(P.makerB, 'GET', '/v1/maker/calendar'), 404); // maker B has none, and cannot read maker A's
  });

  it('shows cakes and boxes on one shared slot, limited by remaining work only and not by ready-sale stock', async () => {
    const cakes = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-04'), 200);
    const boxes = await expectStatus(slotsFor(C.listings.maamoul, 'date=2027-01-04'), 200);
    expect(cakes.slots).toHaveLength(2);
    expect(cakes.slots.map((s: Row) => s.id)).toEqual(boxes.slots.map((s: Row) => s.id)); // one slot per time, shared by every product
    expect(cakes.slots[0]).toMatchObject({ startsAt: '2027-01-04T14:00:00.000Z', endsAt: '2027-01-04T18:00:00.000Z', remainingUnits: 6, version: 1 });

    // Founder decision (Ahmed Salah, 2026-12-21): dated slots are limited by work time only. The brownie listing has a ready-sale
    // stock row at 0, and still offers every slot. A cake needs 3 work units and a mini cake 1, so 6 remaining allow 2 and 6.
    expect(await stockOf(C.listings.brownies)).toBe(0);
    expect(cakes.slots[0].options).toEqual([{ optionKey: 'cake-8in', available: 2 }, { optionKey: 'cake-mini', available: 6 }]);
    expect(cakes.slots[1].options).toEqual([{ optionKey: 'cake-8in', available: 1 }, { optionKey: 'cake-mini', available: 4 }]); // limit 4
    expect(cakes.slots[0].available).toBe(6);
    expect(cakes.slots[0].available).toBe(cakes.slots[0].remainingUnits); // the best variant here costs one work unit
    // Adding ready stock changes nothing, and neither does the stock a ready sale takes.
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/stock`, { quantity: 9, reason: 'Synthetic fixture stock' }), 200);
    expect(await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-04'), 200)).toEqual(cakes);
    await db.query('UPDATE stock_items SET on_hand = held WHERE listing_id = $1', [C.listings.brownies]); // back to 0 for later cases
    expect(await stockOf(C.listings.brownies)).toBe(0);
    const only = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-04&option=cake-8in'), 200);
    expect(only.slots.map((s: Row) => s.available)).toEqual([2, 1]);
    const delivery = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-04&method=delivery'), 200);
    expect(delivery.slots[0].options).toEqual([{ optionKey: 'cake-8in', available: 2 }]); // the mini cake is pickup only
    expect(boxes.slots[0].options).toEqual([{ optionKey: 'box-12', available: 6 }]);
  });

  it('keeps a disabled chilled variant unavailable however much stock or capacity exists', async () => {
    const publicOptions = await expectStatus(call(null, 'GET', `/v1/listings/${C.listings.maamoul}/options`), 200);
    expect(publicOptions.options.map((o: Row) => o.optionKey)).toEqual(['box-12']);
    expect(JSON.stringify(publicOptions)).not.toContain('workUnits'); // kitchen effort stays private
    const own = await expectStatus(call(P.makerA, 'GET', `/v1/makers/me/listings/${C.listings.maamoul}/options`), 200);
    expect(own.options.find((o: Row) => o.optionKey === 'chilled')).toMatchObject({ enabled: false, workUnits: 1 });

    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 400, reason: 'Synthetic fixture stock' }), 200);
    const refused = await expectStatus(slotsFor(C.listings.maamoul, 'date=2027-01-04&option=chilled'), 422);
    expect(refused.error.code).toBe('option_unavailable');
    const boxes = await expectStatus(slotsFor(C.listings.maamoul, 'date=2027-01-04'), 200);
    expect(JSON.stringify(boxes)).not.toContain('chilled');
    await expectStatus(slotsFor(C.listings.maamoul, 'date=2027-01-04&option=nonexistent'), 422);
  });

  it('manages variants only on an unpublished listing version, and only for the owning maker', async () => {
    const maamoulId = C.listings.maamoul;
    const blocked = await expectStatus(putOptions(maamoulId, 2, [boxOption]), 409); // version 2 is the published one
    expect(blocked.error.code).toBe('listing_version_published');
    const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${maamoulId}`, { title: 'Date maamoul box (v3)' }), 200);
    expect(revised.version).toBe(3);
    await expectStatus(putOptions(maamoulId, 3, [boxOption], P.makerB), 404);
    await expectStatus(putOptions(maamoulId, 3, [boxOption], P.buyer1), 404);
    await expectStatus(putOptions(maamoulId, 3, [boxOption], null), 401);
    await expectStatus(putOptions(maamoulId, 3, [{ ...boxOption, methods: ['teleport'] }]), 422);
    await expectStatus(putOptions(maamoulId, 3, [{ ...boxOption, workUnits: -1 }]), 422);
    await expectStatus(putOptions(maamoulId, 3, [boxOption, boxOption]), 422);
    await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${maamoulId}/options`, { options: [boxOption] }), 422); // the version is required

    // A write aimed at another version of the listing than the current one is stale, and changes nothing.
    for (const stale of [2, 4]) {
      const refused = await expectStatus(putOptions(maamoulId, stale, [boxOption]), 409);
      expect(refused.error).toMatchObject({ code: 'listing_version_conflict', version: 3 });
    }
    expect((await db.query('SELECT count(*)::int AS n FROM listing_options o JOIN listing_versions v ON v.id = o.listing_version_id WHERE v.listing_id = $1 AND v.version = 3', [maamoulId])).rows[0].n).toBe(0);

    const set = await expectStatus(putOptions(maamoulId, 3, [boxOption]), 200);
    expect(set.options).toEqual([expect.objectContaining({ optionKey: 'box-12', disclosureVersion: 1, priceMinor: 1800, currency: 'USD' })]);
    const again = await expectStatus(putOptions(maamoulId, 3, [boxOption]), 409);
    expect(again.error.code).toBe('options_already_set');

    // Changed disclosure raises the disclosure version; an unchanged one keeps it. The published version is still the old one.
    const fourth = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${maamoulId}`, { title: 'Date maamoul box (v4)' }), 200);
    const changed = await expectStatus(putOptions(maamoulId, fourth.version, [{ ...boxOption, crossContact: ['sesame', 'peanut'] }]), 200);
    expect(changed.options[0].disclosureVersion).toBe(2);
    const live = await expectStatus(call(null, 'GET', `/v1/listings/${maamoulId}/options`), 200);
    expect(live.options.map((o: Row) => o.optionKey)).toEqual(['box-12']);
    expect(live.options[0].crossContact).toEqual(['sesame']); // buyers still see the published version
  });

  it('never adds capacity when a listing or a quote is edited', async () => {
    const before = await slotsOfMaker();
    const visible = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-04'), 200);

    // A new listing version with the same variants, published.
    await publishWithOptions(C.listings.brownies, [cakeOption, miniOption], 'Brownie tray (dated, edited)');
    const own = await expectStatus(call(P.makerA, 'GET', `/v1/makers/me/listings/${C.listings.brownies}/options`), 200);
    expect(own.options.map((o: Row) => o.disclosureVersion)).toEqual([1, 1]); // same disclosure, same number
    expect(await slotsOfMaker()).toEqual(before);
    expect(await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-04'), 200)).toEqual(visible);

    // Two versions of a quote on the same slot reserve nothing and change no limit.
    const target = visible.slots[0].id;
    const inquiry = (await db.query(
      `INSERT INTO inquiries (maker_id, market_id, customer_id, occasion, portions, reply_due_at, actor_id, created_at)
       VALUES ($1, $2, $3, 'birthday', 12, $4, $3, $5) RETURNING *`,
      [C.makers.a, MARKET, P.buyer1, '2027-01-03T03:00:00Z', sb.clock.now()],
    )).rows[0] as Row;
    for (const [version, priceMinor] of [[1, 2000], [2, 9000]] as const) {
      await withTx(db, async (tx) => {
        const { rows: [published] } = await tx.query(
          `INSERT INTO quote_versions (inquiry_id, version, maker_id, market_id, customer_id, slot_id, scope, line_count, handoff, currency,
             product_minor, service_fee_minor, delivery_minor, tax_minor, total_minor, terms_digest, policy_version, deadline_at, expires_at, actor_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, '{"note":"synthetic"}', 1, 'pickup', 'USD', $7, 0, 0, 0, $7, $8, 'sandbox-fixture-v1',
             $9, $10, $11, $12) RETURNING id`,
          [inquiry.id, version, C.makers.a, MARKET, P.buyer1, target, priceMinor, 'c'.repeat(64),
            '2027-01-03T15:00:00Z', '2027-01-04T15:00:00Z', P.makerA, sb.clock.now()]);
        await tx.query(
          `INSERT INTO quote_lines (quote_version_id, line_no, maker_id, market_id, listing_id, listing_version_id, quantity, actor_id, created_at)
           VALUES ($1, 1, $2, $3, $4, $5, 1, $6, $7)`,
          [published.id, C.makers.a, MARKET, C.listings.maamoul, C.versions.maamoul, P.makerA, sb.clock.now()]);
      });
    }
    expect(await slotsOfMaker()).toEqual(before);
    expect(await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-04'), 200)).toEqual(visible);
  });

  it('applies closures before overrides, and lets an override replace the weekly hours', async () => {
    // Monday 2027-01-18 is both a blackout and the subject of an override that would open it: the closure wins.
    const overrides = [
      { date: '2027-01-18', windows: [window('10:00', '12:00', 5)] },
      { date: '2027-01-25', windows: [window('10:00', '12:00', 5)] },
      { date: '2027-02-01', windows: [] },
    ];
    await expectStatus(calendar({ expectedVersion: 2, blackouts: ['2027-01-03', '2027-01-18'], dateOverrides: overrides }), 200);
    const closed = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-18'), 200);
    expect(closed.slots).toEqual([]);
    expect(closed.prompt).toEqual(CHOOSE_ANOTHER);

    const replaced = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-25'), 200);
    expect(replaced.slots.map((s: Row) => [s.startsAt, s.endsAt, s.remainingUnits])).toEqual([['2027-01-25T15:00:00.000Z', '2027-01-25T17:00:00.000Z', 5]]);
    const noHours = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-02-01'), 200);
    expect(noHours.slots).toEqual([]); // an override with no windows closes a normally open Monday
    const weekly = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-02-08'), 200);
    expect(weekly.slots).toHaveLength(2);

    // Removing the blackout lets the override apply.
    await expectStatus(calendar({ expectedVersion: 3, blackouts: ['2027-01-03'] }), 200);
    const reopened = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-18'), 200);
    expect(reopened.slots.map((s: Row) => [s.startsAt, s.remainingUnits])).toEqual([['2027-01-18T15:00:00.000Z', 5]]);
  });

  it('resolves local times across daylight saving changes', async () => {
    expect(resolveLocalInstant(FIXTURE_ZONE, '2027-03-14T02:30')).toEqual({ kind: 'nonexistent' });
    expect(resolveLocalInstant(FIXTURE_ZONE, '2027-03-14T03:30')).toEqual({ kind: 'ok', instant: new Date('2027-03-14T07:30:00.000Z') });
    expect(resolveLocalInstant(FIXTURE_ZONE, '2027-03-14T01:59')).toEqual({ kind: 'ok', instant: new Date('2027-03-14T06:59:00.000Z') });
    const ambiguous = resolveLocalInstant(FIXTURE_ZONE, '2027-11-07T01:30');
    expect(ambiguous).toEqual({ kind: 'ambiguous', candidates: [
      { offset: '-04:00', instant: new Date('2027-11-07T05:30:00.000Z') },
      { offset: '-05:00', instant: new Date('2027-11-07T06:30:00.000Z') },
    ] });
    expect(resolveLocalInstant(FIXTURE_ZONE, '2027-11-07T01:30', '-05:00')).toEqual({ kind: 'ok', instant: new Date('2027-11-07T06:30:00.000Z') });
    expect(resolveLocalInstant(FIXTURE_ZONE, '2027-11-07T01:30', '-07:00')).toEqual({ kind: 'offset_mismatch' });
    expect(resolveLocalInstant(FIXTURE_ZONE, '2027-11-07T03:30')).toEqual({ kind: 'ok', instant: new Date('2027-11-07T08:30:00.000Z') });
    expect(resolveLocalInstant(FIXTURE_ZONE, '2027-01-04T10:00', '-05:00')).toEqual({ kind: 'ok', instant: new Date('2027-01-04T15:00:00.000Z') });
  });

  it('offers no option for a nonexistent local time and needs an offset for an ambiguous one', async () => {
    // Sunday 2027-03-14 springs forward at 02:00. The weekly 02:00-05:00 window starts in the gap, so it is not offered.
    const gap = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-03-14'), 200);
    expect(gap.slots.map((s: Row) => s.startsAt)).toEqual(['2027-03-14T13:00:00.000Z']); // 09:00 EDT
    expect(gap.skipped).toEqual([{ start: '02:00', end: '05:00', reason: 'nonexistent_local_time' }]);

    const missing = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-03-14&time=02:30'), 200);
    expect(missing.slots).toEqual([]);
    expect(missing.reason).toBe('nonexistent_local_time');
    expect(missing.prompt).toEqual(CHOOSE_ANOTHER);
    expect(missing.alternatives.length).toBeGreaterThan(0);
    const real = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-03-14&time=10:00'), 200);
    expect(real.slots.map((s: Row) => s.startsAt)).toEqual(['2027-03-14T13:00:00.000Z']);

    // Sunday 2027-11-07 repeats 01:00-02:00. A window that starts in the repeated hour must state its offset.
    const fall = [{ date: '2027-11-07', windows: [window('01:00', '01:45', 2), window('09:00', '12:00', 2)] }];
    const version = (await expectStatus(call(P.makerA, 'GET', '/v1/maker/calendar'), 200)).version;
    await expectStatus(calendar({ expectedVersion: version, dateOverrides: fall }), 200);
    const unstated = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-11-07'), 200);
    expect(unstated.slots.map((s: Row) => s.startsAt)).toEqual(['2027-11-07T14:00:00.000Z']);
    expect(unstated.skipped).toEqual([{ start: '01:00', end: '01:45', reason: 'ambiguous_local_time' }]);
    await expectStatus(calendar({
      expectedVersion: version + 1,
      dateOverrides: [{ date: '2027-11-07', windows: [window('01:00-04:00', '01:45-04:00', 2), window('09:00', '12:00', 2)] }],
    }), 200);
    const stated = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-11-07'), 200);
    expect(stated.slots.map((s: Row) => s.startsAt)).toEqual(['2027-11-07T05:00:00.000Z', '2027-11-07T14:00:00.000Z']);

    const needsOffset = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-11-07&time=01:30'), 422);
    expect(needsOffset.error).toMatchObject({ code: 'ambiguous_local_time' });
    expect(needsOffset.error.candidates.map((c: Row) => c.offset)).toEqual(['-04:00', '-05:00']);
    const withOffset = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-11-07&time=01:30&offset=-04:00'), 200);
    expect(withOffset.slots.map((s: Row) => s.startsAt)).toEqual(['2027-11-07T05:00:00.000Z']);
    const wrong = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-11-07&time=01:30&offset=-07:00'), 422);
    expect(wrong.error.code).toBe('offset_mismatch');
  });

  it('gives the last work unit to one of a cake and a box racing on two connections, and the loser succeeds after release', async () => {
    const { slots } = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-11'), 200);
    const target = slots[1]; // 14:00-18:00, limit 4
    expect(target).toMatchObject({ remainingUnits: 4 });
    await hold(orderD, target.id, 3); // the slot has exactly one unit left

    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const attempt = (order: Row) => withTx(db, async (tx) => {
      await tx.query('SELECT 1'); // each side owns its connection and transaction before either asks for the unit
      arrived += 1;
      if (arrived === 2) open();
      await gate;
      return holdSlotUnits(tx, { slotId: target.id, sellerOrderId: order.id, units: 1, actorId: order.customer_id, expiresAt: null, now: sb.clock.now() });
    });
    const [cake, box] = await Promise.allSettled([attempt(orderA), attempt(orderC)]);
    const winners = [cake, box].filter((r) => r.status === 'fulfilled');
    const losers = [cake, box].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].reason).toMatchObject({ code: 'slot_full', httpStatus: 409 });

    // A third connection sees exactly one holder, and the counter agrees.
    const third = await db.connect();
    try {
      const holds = (await third.query(
        `SELECT seller_order_id, units, state FROM slot_holds WHERE slot_id = $1 AND state = 'held' ORDER BY units DESC`, [target.id])).rows;
      expect(holds).toHaveLength(2);
      expect(holds.map((h: Row) => h.units)).toEqual([3, 1]);
      expect((await third.query('SELECT held, committed FROM capacity_slots WHERE id = $1', [target.id])).rows[0]).toEqual({ held: 4, committed: 0 });
    } finally {
      third.release();
    }
    const [winnerOrder, loserOrder] = cake.status === 'fulfilled' ? [orderA, orderC] : [orderC, orderA];
    const full = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-11&option=cake-mini'), 200);
    expect(full.slots.map((s: Row) => s.id)).toEqual([slots[0].id]); // the full afternoon is no longer offered

    expect(await release(winnerOrder)).toBe(1);
    expect(await release(winnerOrder)).toBe(0); // releasing again releases nothing
    expect((await slotRow(target.id)).held).toBe(3);
    const replay = await hold(loserOrder, target.id, 1);
    expect(replay).toMatchObject({ units: 1, state: 'held', replayed: false });
    expect(await hold(loserOrder, target.id, 1)).toMatchObject({ holdId: replay.holdId, replayed: true }); // same command, same hold
    await expect(hold(loserOrder, target.id, 2)).rejects.toMatchObject({ code: 'slot_hold_changed' });
    expect((await slotRow(target.id))).toMatchObject({ held: 4, committed: 0 });
    expect(await commit(loserOrder)).toBe(1);
    expect(await commit(loserOrder)).toBe(0);
    expect((await slotRow(target.id))).toMatchObject({ held: 3, committed: 1 });
    await release(orderD);
    expect((await slotRow(target.id))).toMatchObject({ held: 0, committed: 1 });
  });

  it('blocks calendar edits that would drop capacity below existing commitments', async () => {
    const monday = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-02-15'), 200);
    const morning = monday.slots[0];
    await hold(orderA, morning.id, 2);
    await commit(orderA);
    await hold(orderC, morning.id, 1); // 2 committed + 1 held = 3 of 6
    const version = async () => (await expectStatus(call(P.makerA, 'GET', '/v1/maker/calendar'), 200)).version as number;
    const lowered = [{ date: '2027-02-15', windows: [window('09:00', '13:00', 2), window('14:00', '18:00', 4)] }];

    const tooLow = await expectStatus(calendar({ expectedVersion: await version(), dateOverrides: lowered }), 409);
    expect(tooLow.error.code).toBe('below_commitments');
    expect(tooLow.error.slots).toEqual([expect.objectContaining({ id: morning.id, committed: 2, held: 1, requestedLimit: 2 })]);
    const blackout = await expectStatus(calendar({ expectedVersion: await version(), blackouts: ['2027-01-03', '2027-02-15'] }), 409);
    expect(blackout.error.code).toBe('below_commitments');
    const closed = await expectStatus(calendar({ expectedVersion: await version(), dateOverrides: [{ date: '2027-02-15', windows: [] }] }), 409);
    expect(closed.error.code).toBe('below_commitments');
    const moved = await expectStatus(calendar({
      expectedVersion: await version(), dateOverrides: [{ date: '2027-02-15', windows: [window('10:00', '13:00', 6), window('14:00', '18:00', 4)] }],
    }), 409); // the committed work would lose its slot
    expect(moved.error.code).toBe('below_commitments');
    expect(await slotRow(morning.id)).toMatchObject({ limit_units: 6, held: 1, committed: 2, version: morning.version + 3 });

    // A refused edit changes nothing, and an edit that still covers the commitments goes through and changes the slot's limit.
    const exactly = [{ date: '2027-02-15', windows: [window('09:00', '13:00', 3), window('14:00', '18:00', 4)] }];
    await expectStatus(calendar({ expectedVersion: await version(), dateOverrides: exactly }), 200);
    const edited = await slotRow(morning.id);
    expect(edited).toMatchObject({ limit_units: 3, held: 1, committed: 2 });
    expect((await expectStatus(slotsFor(C.listings.brownies, 'date=2027-02-15&option=cake-mini'), 200)).slots.map((s: Row) => s.remainingUnits)).toEqual([4]);

    // Once the unit held is released the unused hours can close, but committed work cannot.
    await release(orderC);
    await expectStatus(calendar({ expectedVersion: await version(), dateOverrides: [{ date: '2027-02-15', windows: [window('09:00', '13:00', 2)] }] }), 200);
    const afternoon = await db.query('SELECT 1 FROM capacity_slots WHERE id = $1', [monday.slots[1].id]);
    expect(afternoon.rowCount).toBe(0); // a slot nobody holds or references is only a cache of the rules, so it goes
    await expectStatus(calendar({ expectedVersion: await version(), blackouts: ['2027-01-03', '2027-02-15'] }), 409);
  });

  /** An inquiry and one published quote on a slot. A quote references a slot without holding any of it. */
  async function quoteOn(slotId: string): Promise<void> {
    const inquiry = (await db.query(
      `INSERT INTO inquiries (maker_id, market_id, customer_id, occasion, portions, reply_due_at, actor_id, created_at)
       VALUES ($1, $2, $3, 'birthday', 12, $4, $3, $5) RETURNING id`,
      [C.makers.a, MARKET, P.buyer2, '2027-01-03T03:00:00Z', sb.clock.now()],
    )).rows[0] as Row;
    await withTx(db, async (tx) => {
      const { rows: [published] } = await tx.query(
        `INSERT INTO quote_versions (inquiry_id, version, maker_id, market_id, customer_id, slot_id, scope, line_count, handoff, currency,
           product_minor, service_fee_minor, delivery_minor, tax_minor, total_minor, terms_digest, policy_version, deadline_at, expires_at, actor_id, created_at)
         VALUES ($1, 1, $2, $3, $4, $5, '{"note":"synthetic"}', 1, 'pickup', 'USD', 2000, 0, 0, 0, 2000, $6, 'sandbox-fixture-v1',
           $7, $8, $9, $10) RETURNING id`,
        [inquiry.id, C.makers.a, MARKET, P.buyer2, slotId, 'd'.repeat(64), '2027-01-03T15:00:00Z', '2027-01-04T15:00:00Z', P.makerA, sb.clock.now()]);
      await tx.query(
        `INSERT INTO quote_lines (quote_version_id, line_no, maker_id, market_id, listing_id, listing_version_id, quantity, actor_id, created_at)
         VALUES ($1, 1, $2, $3, $4, $5, 1, $6, $7)`,
        [published.id, C.makers.a, MARKET, C.listings.maamoul, C.versions.maamoul, P.makerA, sb.clock.now()]);
    });
  }
  const calendarVersion = async () => (await expectStatus(call(P.makerA, 'GET', '/v1/maker/calendar'), 200)).version as number;

  it('refuses a calendar edit that would silently lose a window to a slot that is referenced but not held', async () => {
    const morning = (await expectStatus(slotsFor(C.listings.brownies, 'date=2027-03-01'), 200)).slots[0];
    expect(morning).toMatchObject({ startsAt: '2027-03-01T14:00:00.000Z', endsAt: '2027-03-01T18:00:00.000Z', remainingUnits: 6 });
    await quoteOn(morning.id);
    const before = await slotRow(morning.id);
    const version = await calendarVersion();
    const longer = [{ date: '2027-03-01', windows: [window('09:00', '13:30', 6), window('14:00', '18:00', 4)] }];

    const refused = await expectStatus(calendar({ expectedVersion: version, dateOverrides: longer }), 409);
    expect(refused.error.code).toBe('calendar_conflicts_slot');
    expect(refused.error.slots).toEqual([expect.objectContaining({
      id: morning.id, startsAt: '2027-03-01T14:00:00.000Z', endsAt: '2027-03-01T18:00:00.000Z', window: { start: '09:00', end: '13:30' },
    })]);
    expect(await calendarVersion()).toBe(version);
    expect(await slotRow(morning.id)).toEqual(before);

    // Dropping the morning keeps the referenced slot at 0, so a later window that overlaps it is refused as well.
    const closedMorning = [{ date: '2027-03-01', windows: [window('14:00', '18:00', 4)] }];
    await expectStatus(calendar({ expectedVersion: version, dateOverrides: closedMorning }), 200);
    expect(await slotRow(morning.id)).toMatchObject({ limit_units: 0 });
    const shown = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-03-01'), 200);
    expect(shown.slots.map((s: Row) => s.startsAt)).toEqual(['2027-03-01T19:00:00.000Z']);
    const again = await expectStatus(calendar({ expectedVersion: version + 1, dateOverrides: longer }), 409);
    expect(again.error.code).toBe('calendar_conflicts_slot');

    // The same window with another limit is not a conflict.
    await expectStatus(calendar({ expectedVersion: version + 1, dateOverrides: [{ date: '2027-03-01', windows: [window('09:00', '13:00', 5)] }] }), 200);
    expect(await slotRow(morning.id)).toMatchObject({ limit_units: 5 });
  });

  it('reports a window it cannot place instead of dropping it', async () => {
    // A leftover slot that overlaps the Monday 09:00-13:00 window with other bounds (10:00-12:00 local).
    await db.query(
      `INSERT INTO capacity_slots (maker_id, market_id, resource, starts_at, ends_at, limit_units, created_at, updated_at)
       VALUES ($1, $2, 'work', '2027-03-08T15:00:00Z', '2027-03-08T17:00:00Z', 1, $3, $3)`, [C.makers.a, MARKET, sb.clock.now()]);
    const shown = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-03-08'), 200);
    expect(shown.slots.map((s: Row) => s.startsAt)).toEqual(['2027-03-08T19:00:00.000Z']);
    expect(shown.skipped).toEqual([{ start: '09:00', end: '13:00', reason: 'conflicts_with_existing_slot' }]);
  });

  it('compares calendar windows by instant, so repeated-hour windows with different offsets do not collide', async () => {
    const day = '2027-11-07';
    const both = [{ date: day, windows: [window('01:00-04:00', '01:45-04:00', 2), window('01:00-05:00', '01:45-05:00', 2)] }];
    await expectStatus(calendar({ expectedVersion: await calendarVersion(), dateOverrides: both }), 200); // 05:00Z-05:45Z and 06:00Z-06:45Z
    const shown = await expectStatus(slotsFor(C.listings.brownies, `date=${day}`), 200);
    expect(shown.slots.map((s: Row) => s.startsAt)).toEqual(['2027-11-07T05:00:00.000Z', '2027-11-07T06:00:00.000Z']);
    expect(shown.skipped).toEqual([]);

    const overlapping = [{ date: day, windows: [window('01:00-04:00', '01:45-04:00', 2), window('01:30-04:00', '01:50-04:00', 2)] }];
    const refused = await expectStatus(calendar({ expectedVersion: await calendarVersion(), dateOverrides: overlapping }), 422);
    expect(refused.error).toMatchObject({ code: 'invalid_calendar', reason: 'windows_overlap' });
    // The same wall times without offsets are overlapping on a normal day.
    await expectStatus(calendar({ expectedVersion: await calendarVersion(), dateOverrides: [{ date: '2027-04-05', windows: [window('09:00', '11:00', 2), window('10:00', '12:00', 2)] }] }), 422);
  });

  it('bounds what an anonymous read may create: today through 366 days ahead', async () => {
    // The clock is Saturday 2027-01-02 in the fixture zone, so the last allowed date is 2028-01-03.
    const last = await expectStatus(slotsFor(C.listings.brownies, 'date=2028-01-03', null), 200);
    expect(last.slots.length).toBeGreaterThan(0); // a Monday with weekly hours
    const beyond = await expectStatus(slotsFor(C.listings.brownies, 'date=2028-01-04', null), 422);
    expect(beyond.error.code).toBe('date_out_of_range');
    const yesterday = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-01', null), 422);
    expect(yesterday.error.code).toBe('date_out_of_range');
    const today = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-02', null), 200);
    expect(today.slots).toEqual([]); // Saturday has no hours; the date itself is allowed
    const created = await db.query(`SELECT 1 FROM capacity_slots WHERE maker_id = $1 AND starts_at >= '2028-01-04T00:00:00Z'`, [C.makers.a]);
    expect(created.rowCount).toBe(0); // the refused read created nothing
  });

  it('applies lead time and cutoff from the calendar as data', async () => {
    // Wednesday 2027-01-06 09:00 EST. The cutoff rule is "20:00 on the day before", so Tuesday 20:00 EST = Wed 01:00Z.
    sb.clock.set('2027-01-06T00:59:00.000Z');
    const open = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-06'), 200);
    expect(open.slots).toHaveLength(1);
    // The cutoff moment itself is still orderable; the next millisecond is not. This pins the boundary as inclusive.
    sb.clock.set('2027-01-06T01:00:00.000Z');
    expect((await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-06'), 200)).slots).toHaveLength(1);
    sb.clock.set('2027-01-06T01:00:00.001Z');
    expect((await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-06'), 200)).slots).toEqual([]);
    sb.clock.set('2027-01-06T01:01:00.000Z');
    const late = await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-06'), 200);
    expect(late.slots).toEqual([]);
    expect(late.prompt).toEqual(CHOOSE_ANOTHER);
    expect(late.alternatives.length).toBeGreaterThan(0);
    for (const alternative of late.alternatives) {
      expect(alternative.available).toBeGreaterThan(0);
      expect(alternative.date).not.toBe('2027-01-06');
      expect(Date.parse(alternative.startsAt)).toBeGreaterThan(sb.clock.now().getTime());
    }
    expect(late.alternatives.length).toBeLessThanOrEqual(5);

    // Lead time is changed by data, not by code: 25 hours before Wednesday 09:00 is Tuesday 08:00 EST.
    const version = (await expectStatus(call(P.makerA, 'GET', '/v1/maker/calendar'), 200)).version as number;
    await expectStatus(calendar({ expectedVersion: version, cutoffRule: {}, leadMinutes: 25 * 60 }), 200);
    sb.clock.set('2027-01-05T13:01:00.000Z'); // 08:01 EST
    expect((await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-06'), 200)).slots).toEqual([]);
    sb.clock.set('2027-01-05T13:00:00.000Z'); // 08:00 EST
    expect((await expectStatus(slotsFor(C.listings.brownies, 'date=2027-01-06'), 200)).slots).toHaveLength(1);
    expect(JSON.stringify(late)).not.toMatch(/rush/i); // rush pricing is off
  });

  it('holds the extra work and stock of a proposed change all or nothing, and gives back exactly that once (P03-06)', async () => {
    const orderId = await placeConfirmedOrder(sb, P.buyer1, maamoul);
    const now = sb.clock.now();
    const makeSlot = async (day: string, limit: number) => (await db.query(
      `INSERT INTO capacity_slots (maker_id, market_id, resource, starts_at, ends_at, limit_units, created_at, updated_at)
       VALUES ($1, $2, 'work', $3::timestamptz, $3::timestamptz + interval '1 hour', $4, $5, $5) RETURNING id`, [C.makers.a, MARKET, `${day}T03:00:00Z`, limit, now])).rows[0].id as string;
    const slotId = await makeSlot('2030-05-01', 5);
    const { rows: [stock] } = await db.query('SELECT id, on_hand, held FROM stock_items WHERE listing_id = $1', [C.listings.maamoul]);
    await db.query('UPDATE stock_items SET on_hand = held + 4 WHERE id = $1', [stock.id]);
    const revision = async (version: number) => (await db.query(
      `INSERT INTO order_revisions (seller_order_id, maker_id, market_id, customer_id, version, base_version, base_agreement, proposed_snapshot, currency, delta_minor,
         terms_digest, policy_version, deadline_at, state, actor_id, created_at)
       SELECT id, maker_id, market_id, customer_id, $2, 1, '{}', '{}', currency, 0, repeat('a', 64), 'synthetic', $3::timestamptz + interval '1 day', 'proposed', $4, $3
       FROM seller_orders WHERE id = $1 RETURNING id`, [orderId, version, now, P.makerA])).rows[0].id as string;
    const scope = { sellerOrderId: orderId, makerId: C.makers.a, marketId: MARKET, actorId: P.makerA, expiresAt: new Date(now.getTime() + 86_400_000), now };
    const counters = async () => {
      const s = await slotRow(slotId);
      const { rows: [i] } = await db.query('SELECT held - $2::int AS held, on_hand FROM stock_items WHERE id = $1', [stock.id, stock.held]);
      return [s.held, s.committed, i.held];
    };
    const own = await withTx(db, (tx) => holdSlotUnits(tx, { slotId, sellerOrderId: orderId, units: 1, actorId: P.buyer1, expiresAt: null, now }));
    await withTx(db, (tx) => commitSlotHolds(tx, { sellerOrderId: orderId, now }));
    const first = await revision(2);

    // Either resource being short refuses both.
    const take = (revisionId: string, slotUnits: number, stockUnits: number) => withTx(db, (tx) =>
      holdRevisionExtras(tx, { ...scope, revisionId, slots: [{ slotId, units: slotUnits }], stock: [{ stockItemId: stock.id, units: stockUnits }] }));
    await expect(take(first, 5, 1)).rejects.toMatchObject({ code: 'slot_full', details: { slotId, remaining: 4 } });
    await expect(take(first, 1, 5)).rejects.toMatchObject({ code: 'insufficient_stock', details: { available: 4 } });
    await expect(take(first, 0, 1)).rejects.toMatchObject({ code: 'invalid_slot_units' });
    expect(await counters()).toEqual([0, 1, 0]);

    await take(first, 4, 3);
    expect(await counters()).toEqual([4, 1, 3]);
    await withTx(db, (tx) => secureRevisionHolds(tx, { revisionId: first, now }));
    expect(await counters()).toEqual([4, 1, 3]);
    expect((await db.query('SELECT DISTINCT expires_at FROM revision_holds WHERE revision_id = $1', [first])).rows).toEqual([{ expires_at: null }]);
    expect(await withTx(db, (tx) => releaseRevisionHolds(tx, { revisionId: first, now }))).toBe(2);
    expect(await withTx(db, (tx) => releaseRevisionHolds(tx, { revisionId: first, now }))).toBe(0);
    expect(await counters()).toEqual([0, 1, 0]);

    // Released extras come back all or nothing, whichever of the two is short.
    const secure = () => withTx(db, (tx) => secureRevisionHolds(tx, { revisionId: first, now }));
    for (const [sql, id, short, full] of [['UPDATE capacity_slots SET limit_units = $2 WHERE id = $1', slotId, 4, 5], ['UPDATE stock_items SET on_hand = held + $2 WHERE id = $1', stock.id, 2, 4]] as const) {
      await db.query(sql, [id, short]);
      await expect(secure()).rejects.toMatchObject({ code: 'extras_unavailable' });
      expect(await counters()).toEqual([0, 1, 0]);
      await db.query(sql, [id, full]);
    }
    await secure();
    await secure();
    expect(await counters()).toEqual([4, 1, 3]);
    await withTx(db, (tx) => releaseRevisionHolds(tx, { revisionId: first, now }));
    expect((await db.query('SELECT state, units FROM slot_holds WHERE id = $1', [own.holdId])).rows).toEqual([{ state: 'committed', units: 1 }]);

    // Two changes racing for the last units: one gets them.
    const [a, b] = [await revision(3), await revision(4)];
    const race = await Promise.allSettled([take(a, 3, 1), take(b, 3, 1)]);
    expect(race.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await counters()).toEqual([3, 1, 1]);
    for (const id of [a, b]) await withTx(db, (tx) => releaseRevisionHolds(tx, { revisionId: id, now }));
    await db.query('UPDATE stock_items SET on_hand = $2 WHERE id = $1', [stock.id, stock.on_hand]);
  });
});
