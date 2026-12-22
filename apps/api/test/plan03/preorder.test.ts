import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from '../../src/db/pool';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
type Row = Record<string, any>;

// SANDBOX FIXTURE, not founder policy. Hours, lead time and cutoff are data on each maker's calendar. The reply time
// comes from the policy row below: Ahmed Salah's decisions of 2026-12-21 (2 elapsed hours, replacing the "2 receiving-hours" of
// decision 2) and 2026-12-22 (closing 10 minutes before preparation must start), still awaiting Abdulrahman Ibrahim's confirmation.
const ZONE = 'America/New_York';
const win = (start: string, end: string, limitUnits: number) => ({ start, end, limitUnits });
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri'] as const;
const weekly = () => Object.fromEntries(WEEKDAYS.map((day) => [day, [win('09:00', '13:00', 6), win('14:00', '18:00', 4)]]));
const cake = {
  optionKey: 'cake-8in', label: '8-inch cake (synthetic)', priceMinor: 2400, ingredients: ['flour', 'cocoa', 'butter', 'eggs', 'sugar'],
  allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'], allergenInfoComplete: true, enabled: true,
  methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 3,
};
const mini = { ...cake, optionKey: 'cake-mini', label: 'Mini cake (synthetic)', priceMinor: 900, methods: ['pickup'], workUnits: 1 };
const tray = { ...cake, optionKey: 'tray-12', label: 'Tray of 12 (synthetic)', priceMinor: 1800, workUnits: 2 };
const maamoul = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };

// Fri 2027-01-15 12:25 in New York (UTC-5). The buffer ends at 12:30, half an hour before the calendar's 13:00 closure.
const SUBMIT_AT = '2027-01-15T17:25:00.000Z';
const RELEASE_AT = '2027-01-15T17:30:00.000Z';
const RESERVED = { code: 'reserved', en: 'Reserved', ar: 'محجوز' };

describe('P03-03 preorder admission and timers', () => {
  let sb: Sandbox;
  let db: Pool;
  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) => api(sb, person, method, url, body);
  async function expectStatus(result: Promise<{ status: number; body: any }>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const publishedVersion = async (listingId: string) => (await db.query(
    'SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', [listingId])).rows[0].id as string;
  async function setOptions(person: string, listingId: string, options: Row[], title: string) {
    const revised = await expectStatus(call(person, 'PUT', `/v1/listings/${listingId}`, { title }), 200);
    await expectStatus(call(person, 'PUT', `/v1/listings/${listingId}/options`, { expectedVersion: revised.version, options }), 200);
    await expectStatus(call(person, 'POST', `/v1/listings/${listingId}/publish`, {}), 200);
  }
  async function saveCalendar(person: string, body: Row) {
    const current = await call(person, 'GET', '/v1/maker/calendar');
    return call(person, 'PUT', '/v1/maker/calendar', { zone: ZONE, expectedVersion: current.status === 200 ? current.body.version : 0, ...body });
  }
  /** The slot ids of one local date, in time order. The read creates the slots the calendar calls for. */
  async function slotsOn(listingId: string, date: string): Promise<Row[]> {
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${listingId}/slots?date=${date}`), 200)).slots;
  }
  const slotRow = async (id: string) => (await db.query('SELECT * FROM capacity_slots WHERE id = $1', [id])).rows[0] as Row;
  const holdsOf = async (orderId: string) => (await db.query('SELECT * FROM slot_holds WHERE seller_order_id = $1 ORDER BY created_at', [orderId])).rows as Row[];
  const orderRow = async (id: string) => (await db.query('SELECT * FROM seller_orders WHERE id = $1', [id])).rows[0] as Row;

  const seller = (makerId: string, slotId: string, listingVersionId: string, optionKey: string | undefined, quantity = 1, extra: Row = {}) => ({
    makerId, kind: 'preorder', slotId, ...extra, lines: [{ listingVersionId, quantity, ...(optionKey ? { optionKey } : {}) }],
  });
  const preview = (person: string, sellers: Row[]) => call(person, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers });
  const submit = (person: string, quote: { body: any }, extra: Row = {}) => call(person, 'POST', '/v1/checkouts', {
    marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.body.offers),
    offers: quote.body.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })), ...extra,
  });
  async function place(person: string, sellers: Row[]) {
    const quote = await preview(person, sellers);
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.unavailable, JSON.stringify(quote.body)).toEqual([]);
    return { quote, response: await submit(person, quote) };
  }
  const orderIdOf = (response: { body: any }) => response.body.orders[0].sellerOrderId as string;

  let brownies: string; // published version of the brownie listing (maker A)
  let ghorayeba: string; // published version of maker B's listing
  let monA: Row[]; let tueA: Row[]; let wedA: Row[]; let thuA: Row[]; let friB: Row[]; let monB: Row[]; let tueB: Row[];
  let monOrder: string; // buyer 1, cake, Monday afternoon slot of maker A

  beforeAll(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    sb.clock.set('2027-01-04T15:00:00.000Z');
    await expectStatus(saveCalendar(P.makerA, { weeklyHours: weekly(), leadMinutes: 120, cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
    await expectStatus(saveCalendar(P.makerB, { weeklyHours: weekly(), leadMinutes: 60, cutoffRule: {} }), 200);
    await setOptions(P.makerA, C.listings.brownies, [cake, mini], 'Brownie cake (dated)');
    await setOptions(P.makerB, C.listings.ghorayeba, [tray], 'Ghorayeba tray (dated)');
    // Synthetic policy: two hours to reply, closing ten minutes before preparation must start. The unpaid limits are not under test
    // here, so this fixture allows many (they are tested in preorder-review.test.ts).
    await db.query(
      `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
         max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
       VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    brownies = await publishedVersion(C.listings.brownies);
    ghorayeba = await publishedVersion(C.listings.ghorayeba);
    monA = await slotsOn(C.listings.brownies, '2027-01-18');
    tueA = await slotsOn(C.listings.brownies, '2027-01-19');
    wedA = await slotsOn(C.listings.brownies, '2027-01-20');
    thuA = await slotsOn(C.listings.brownies, '2027-01-21');
    friB = await slotsOn(C.listings.ghorayeba, '2027-01-15');
    monB = await slotsOn(C.listings.ghorayeba, '2027-01-18');
    tueB = await slotsOn(C.listings.ghorayeba, '2027-01-19');
    sb.clock.set(SUBMIT_AT);
  }, 240_000);

  afterAll(async () => {
    await sb?.app.close();
  });

  it('previews a preorder without a hold and binds slot, option and disclosure versions to the offer', async () => {
    const quote = await expectStatus(preview(P.buyer1, [seller(C.makers.a, monA[1].id, brownies, 'cake-8in', 1, { slotVersion: monA[1].version })]), 200);
    expect(quote.unavailable).toEqual([]);
    const [offer] = quote.offers;
    expect(offer).toMatchObject({ kind: 'preorder', slotId: monA[1].id, makerId: C.makers.a, totalMinor: 2544, netProductMinor: 2400 });
    expect(offer.lines).toEqual([expect.objectContaining({
      listingVersionId: brownies, quantity: 1, optionKey: 'cake-8in', unitPriceMinor: 2400, disclosureVersion: 1,
      allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'], available: 1,
    })]);
    expect(offer.schedule).toMatchObject({ slotId: monA[1].id, startsAt: '2027-01-18T19:00:00.000Z', endsAt: '2027-01-18T23:00:00.000Z' });
    expect(typeof offer.slotTerms).toBe('string');
    // A preview holds nothing and starts no clock.
    expect(await slotRow(monA[1].id)).toMatchObject({ held: 0, committed: 0 });
    expect((await db.query('SELECT count(*)::int AS n FROM slot_holds')).rows[0].n).toBe(0);
    expect((await db.query('SELECT count(*)::int AS n FROM reservations')).rows[0].n).toBe(0);

    // The same request previews to the same slot terms; a different option or slot changes the digest the buyer consents to.
    const again = await expectStatus(preview(P.buyer1, [seller(C.makers.a, monA[1].id, brownies, 'cake-8in')]), 200);
    expect(again.offers[0].slotTerms).toBe(offer.slotTerms);
    const other = await expectStatus(preview(P.buyer1, [seller(C.makers.a, monA[1].id, brownies, 'cake-mini')]), 200);
    expect(other.offers[0].digest).not.toBe(offer.digest);
    expect(basketDigest(other.offers)).not.toBe(basketDigest(quote.offers));
  });

  it('refuses a request that cannot be a dated order, and says why per maker', async () => {
    sb.clock.set(SUBMIT_AT);
    const code = async (s: Row) => (await expectStatus(preview(P.buyer1, [s]), 200)).unavailable[0]?.code;
    expect(await code(seller(C.makers.a, monA[1].id, brownies, undefined))).toBe('option_required');
    expect(await code(seller(C.makers.a, monA[1].id, brownies, 'cake-giant'))).toBe('option_unavailable');
    expect(await code(seller(C.makers.a, friB[1].id, brownies, 'cake-8in'))).toBe('slot_unavailable'); // another maker's slot
    expect(await code(seller(C.makers.a, randomUUID(), brownies, 'cake-8in'))).toBe('slot_unavailable');
    expect(await code(seller(C.makers.a, monA[1].id, brownies, 'cake-8in', 2))).toBe('slot_full'); // 6 work units, 4 in the slot
    await expectStatus(preview(P.buyer1, [{ ...seller(C.makers.a, monA[1].id, brownies, 'cake-8in'), kind: 'ready' }]), 422); // a ready seller takes no slot
    expect(await slotsOn(C.listings.brownies, '2027-01-15')).toEqual([]); // the date is past its cutoff, so the read offers nothing
    const closed = (await db.query('SELECT id FROM capacity_slots WHERE maker_id = $1 AND starts_at = $2', [C.makers.a, '2027-01-15T19:00:00Z'])).rows[0].id;
    expect(await code(seller(C.makers.a, closed, brownies, 'cake-8in'))).toBe('slot_closed'); // Thursday 20:00 cutoff has passed
    await expectStatus(preview(P.buyer1, [{ makerId: C.makers.a, kind: 'preorder', lines: [{ listingVersionId: brownies, quantity: 1, optionKey: 'cake-8in' }] }]), 422); // a slot is required
    await expectStatus(preview(P.buyer1, [{ makerId: C.makers.a, slotId: monA[1].id, lines: [{ listingVersionId: brownies, quantity: 1, optionKey: 'cake-8in' }] }]), 422); // a slot needs its kind
    await expectStatus(preview(P.buyer1, [{ makerId: C.makers.a, lines: [{ listingVersionId: brownies, quantity: 1, optionKey: 'cake-8in' }] }]), 422); // a variant needs a preorder seller
  });

  it('holds at submit, hides the order from the maker for five minutes and routes it once at release', async () => {
    const { response } = await place(P.buyer1, [seller(C.makers.a, monA[1].id, brownies, 'cake-8in')]);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    monOrder = orderIdOf(response);
    expect(response.body.orders[0]).toMatchObject({ status: 'held', bufferEndsAt: RELEASE_AT, orderType: 'preorder', reservation: { label: RESERVED, deadlineAt: RELEASE_AT } });

    // Reserved: one hold on the slot for the work units, no ready-sale stock, no stock row needed.
    expect(await slotRow(monA[1].id)).toMatchObject({ held: 3, committed: 0 });
    expect(await holdsOf(monOrder)).toEqual([expect.objectContaining({ state: 'held', units: 3, slot_id: monA[1].id, expires_at: null, reservation_id: null })]);
    expect((await db.query('SELECT count(*)::int AS n FROM reservations WHERE seller_order_id = $1', [monOrder])).rows[0].n).toBe(0);
    expect(await orderRow(monOrder)).toMatchObject({ order_type: 'preorder', status: 'held' });
    const terms = (await db.query('SELECT * FROM order_schedule_terms WHERE seller_order_id = $1', [monOrder])).rows[0] as Row;
    expect(terms).toMatchObject({ slot_id: monA[1].id, receiving_starts_at: new Date('2027-01-18T19:00:00Z'), receiving_ends_at: new Date('2027-01-18T23:00:00Z') });
    expect(terms.cutoff_at).toEqual(new Date('2027-01-18T01:00:00Z')); // Sunday 20:00 New York
    expect(terms.policy_version).toBeTruthy();
    expect(terms.snapshot).toMatchObject({ optionKeys: ['cake-8in'] });
    const line = (await db.query('SELECT * FROM order_line_options WHERE seller_order_id = $1', [monOrder])).rows[0] as Row;
    expect(line).toMatchObject({ option_key: 'cake-8in', quantity: 1, unit_price_minor: 2400, work_units: 3 });
    expect((await db.query('SELECT stock_item_id FROM item_snapshots WHERE seller_order_id = $1', [monOrder])).rows[0].stock_item_id).toBeNull();
    const intent = await expectStatus(call(P.buyer1, 'GET', `/v1/checkout-intents/${response.body.clientIntentId}`), 200);
    expect(intent.orders[0]).toMatchObject({ sellerOrderId: monOrder, reservation: { label: RESERVED, deadlineAt: RELEASE_AT } });

    // 4:59: nothing is visible to the maker, and a worker run releases nothing.
    sb.clock.set('2027-01-15T17:29:59.000Z');
    await drain(sb, { fenced: true });
    expect(await orderRow(monOrder)).toMatchObject({ status: 'held' });
    expect((await call(P.makerA, 'GET', `/v1/orders/${monOrder}`)).status).toBe(404);
    expect((await expectStatus(call(P.makerA, 'GET', '/v1/maker/orders'), 200)).orders).toEqual([]);
    expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${monOrder}`), 200)).reservation).toMatchObject({ label: RESERVED, deadlineAt: RELEASE_AT });

    // 5:00: the request is routed once. The maker has two elapsed hours from 12:30, whatever the calendar's 13:00-14:00 closure.
    sb.clock.set(RELEASE_AT);
    await drain(sb, { fenced: true });
    await drain(sb, { fenced: true });
    const released = await orderRow(monOrder);
    expect(released).toMatchObject({ status: 'maker_pending' });
    expect(released.response_deadline_at).toEqual(new Date('2027-01-15T19:30:00Z'));
    expect((await db.query("SELECT count(*)::int AS n FROM outbox WHERE aggregate_id = $1 AND event_type = 'order.released_to_maker'", [monOrder])).rows[0].n).toBe(1);
    expect((await db.query("SELECT count(*)::int AS n FROM notifications WHERE event_key = $1", [`order.request_released:${monOrder}`])).rows[0].n).toBe(1);
    const makerSees = await expectStatus(call(P.makerA, 'GET', `/v1/orders/${monOrder}`), 200);
    expect(makerSees).toMatchObject({ status: 'maker_pending', deadlines: { responseDeadlineAt: '2027-01-15T19:30:00.000Z' } });
    expect(makerSees.schedule).toMatchObject({ slotId: monA[1].id, startsAt: '2027-01-18T19:00:00.000Z', latestPreparationStart: '2027-01-18T17:00:00.000Z' });
    const buyerSees = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${monOrder}`), 200);
    expect(buyerSees.schedule).toMatchObject({ slotId: monA[1].id, startsAt: '2027-01-18T19:00:00.000Z', cutoffAt: '2027-01-18T01:00:00.000Z' });
    expect(JSON.stringify(buyerSees)).not.toContain('latestPreparationStart'); // the maker's lead time is not the buyer's to see
    expect(JSON.stringify(buyerSees)).not.toContain('workUnits'); // nor is the kitchen effort
    expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${monOrder}`), 200)).reservation).toMatchObject({ label: RESERVED, deadlineAt: '2027-01-15T19:30:00.000Z' });
    expect(await slotRow(monA[1].id)).toMatchObject({ held: 3 }); // routing keeps the hold
  });

  it('keeps the ready manual response at thirty minutes', async () => {
    await setupPayment(sb, P.buyer2);
    const placed = await expectStatus(checkoutOne(sb, P.buyer2, maamoul), 201);
    const id = placed.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    const order = await orderRow(id);
    expect(order).toMatchObject({ status: 'maker_pending', order_type: 'ready' });
    expect(order.response_deadline_at).toEqual(new Date(sb.clock.now().getTime() + 30 * 60_000));
    expect((await expectStatus(getOrderAs(sb, P.buyer2, id), 200)).reservation).toBeUndefined();
    expect((await expectStatus(getOrderAs(sb, P.buyer2, id), 200)).schedule).toBeUndefined();
  });

  it('closes replies ten minutes before the latest preparation start, and rejects a request that cannot be answered in time', async () => {
    // Maker B needs 60 minutes of lead time before the 14:00 slot, so preparation must start by 13:00 (18:00 UTC).
    sb.clock.set(SUBMIT_AT);
    const { response } = await place(P.buyer2, [seller(C.makers.b, friB[1].id, ghorayeba, 'tray-12')]);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const id = orderIdOf(response);
    sb.clock.set(RELEASE_AT);
    await drain(sb, { fenced: true });
    // Two hours would run to 14:30, but replies close at 12:50.
    expect((await orderRow(id)).response_deadline_at).toEqual(new Date('2027-01-15T17:50:00Z'));
    await expectStatus(call(P.buyer2, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: (await orderRow(id)).version }), 200);
    expect(await holdsOf(id)).toEqual([expect.objectContaining({ state: 'released' })]);
    expect(await slotRow(friB[1].id)).toMatchObject({ held: 0, committed: 0 });

    // With 240 minutes of lead time the latest start (11:00) has passed before any release: the request is infeasible.
    sb.clock.set(SUBMIT_AT);
    await expectStatus(saveCalendar(P.makerB, { leadMinutes: 240 }), 200);
    const refused = await expectStatus(preview(P.buyer2, [seller(C.makers.b, friB[1].id, ghorayeba, 'tray-12')]), 200);
    expect(refused.unavailable[0]).toMatchObject({ makerId: C.makers.b, code: expect.stringMatching(/^(slot_closed|preparation_window_closed)$/) });
    await expectStatus(saveCalendar(P.makerB, { leadMinutes: 60 }), 200);
  });

  it('reports a same-price allergen change and treats a different slot as a different purchase', async () => {
    sb.clock.set(SUBMIT_AT);
    const quote = await expectStatus(preview(P.buyer2, [seller(C.makers.a, tueA[0].id, brownies, 'cake-8in')]), 200);
    const first = quote.offers[0];
    // The maker adds an allergen at the same price and publishes it.
    await setOptions(P.makerA, C.listings.brownies, [{ ...cake, allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'] }, mini], 'Brownie cake (peanut)');
    const rejected = await submit(P.buyer2, { body: quote });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(409);
    expect(rejected.body.error.rejected[0]).toMatchObject({
      makerId: C.makers.a, code: 'offer_changed', previousTotalMinor: first.totalMinor,
      changes: [expect.objectContaining({ kind: 'allergens', added: ['peanut'] })],
      offer: expect.objectContaining({ totalMinor: first.totalMinor }),
    });
    expect(rejected.body.error.rejected[0].offer.lines[0].disclosureVersion).toBe(2);
    expect(await slotRow(tueA[0].id)).toMatchObject({ held: 0 }); // the old terms took nothing
    brownies = await publishedVersion(C.listings.brownies);

    // Buyer 1 already holds Monday's cake. The same cake on Tuesday, at the same price, is another purchase; Monday again is not.
    const tuesday = await place(P.buyer1, [seller(C.makers.a, tueA[0].id, brownies, 'cake-8in')]);
    expect(tuesday.response.status, JSON.stringify(tuesday.response.body)).toBe(201);
    const mondayAgain = await preview(P.buyer1, [seller(C.makers.a, monA[1].id, brownies, 'cake-mini')]);
    const miniOrder = await submit(P.buyer1, mondayAgain);
    expect(miniOrder.status).toBe(201); // another option on the same slot is another purchase too
    await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderIdOf(tuesday.response)}/cancel`, { expectedVersion: 1 }), 200);
    await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderIdOf(miniOrder)}/cancel`, { expectedVersion: 1 }), 200);
    expect(await slotRow(tueA[0].id)).toMatchObject({ held: 0 });
    expect(await slotRow(monA[1].id)).toMatchObject({ held: 3 });
  });

  it('lets one maker fail without disturbing another maker in the same checkout', async () => {
    sb.clock.set(SUBMIT_AT);
    const quote = await expectStatus(preview(P.buyer2, [
      seller(C.makers.a, wedA[0].id, brownies, 'cake-8in', 2), // all 6 work units of Wednesday's morning
      seller(C.makers.b, friB[1].id, ghorayeba, 'tray-12'),
    ]), 200);
    expect(quote.unavailable).toEqual([]);
    // Buyer 1 takes Wednesday's whole morning first.
    const taken = await place(P.buyer1, [seller(C.makers.a, wedA[0].id, brownies, 'cake-8in', 2)]);
    expect(taken.response.status).toBe(201);
    expect(await slotRow(wedA[0].id)).toMatchObject({ held: 6 });

    const response = await submit(P.buyer2, { body: quote });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.orders.map((o: Row) => o.makerId)).toEqual([C.makers.b]);
    expect(response.body.rejected).toEqual([expect.objectContaining({ makerId: C.makers.a, code: 'slot_full' })]);
    expect(await slotRow(wedA[0].id)).toMatchObject({ held: 6 }); // the loser's hold did not survive, nor was anything added
    expect(await slotRow(friB[1].id)).toMatchObject({ held: 2 });
    const again = await expectStatus(call(P.buyer2, 'GET', `/v1/checkout-intents/${response.body.clientIntentId}`), 200);
    expect(again.orders).toHaveLength(1);
    expect(again.rejected).toHaveLength(1);
    await expectStatus(call(P.buyer2, 'POST', `/v1/orders/${orderIdOf(response)}/cancel`, { expectedVersion: 1 }), 200);
    await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderIdOf(taken.response)}/cancel`, { expectedVersion: 1 }), 200);
    expect(await slotRow(wedA[0].id)).toMatchObject({ held: 0 });
  });

  it('gives the last work units to one of two buyers racing on separate connections', async () => {
    sb.clock.set(SUBMIT_AT);
    const [a, b] = await Promise.all([
      preview(P.buyer1, [seller(C.makers.a, thuA[0].id, brownies, 'cake-8in', 2)]),
      preview(P.buyer2, [seller(C.makers.a, thuA[0].id, brownies, 'cake-8in', 2)]),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const [x, y] = await Promise.all([submit(P.buyer1, a), submit(P.buyer2, b)]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    const loser = x.status === 409 ? x : y;
    expect(loser.body.error.rejected[0]).toMatchObject({ code: 'slot_full' });
    expect(await slotRow(thuA[0].id)).toMatchObject({ held: 6, committed: 0 });
    expect((await db.query("SELECT count(*)::int AS n FROM slot_holds WHERE slot_id = $1 AND state = 'held'", [thuA[0].id])).rows[0].n).toBe(1);
    const winner = x.status === 201 ? x : y;
    await expectStatus(call(x.status === 201 ? P.buyer1 : P.buyer2, 'POST', `/v1/orders/${orderIdOf(winner)}/cancel`, { expectedVersion: 1 }), 200);
    expect(await slotRow(thuA[0].id)).toMatchObject({ held: 0 });
  });

  it('protects a held slot during payment, commits it once after verified payment and survives a replayed event', async () => {
    sb.clock.set('2027-01-15T18:00:00.000Z'); // 13:00, inside the maker's response window which ends 14:30 New York
    const view = await expectStatus(call(P.makerA, 'GET', `/v1/orders/${monOrder}`), 200);
    sb.fake.scriptCharges('processing');
    const accepted = await call(P.makerA, 'POST', `/v1/orders/${monOrder}/accept`, { expectedVersion: view.version });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    await drain(sb);
    expect(await orderRow(monOrder)).toMatchObject({ status: 'accepted', payment_status: 'processing' });

    // The hold stays through payment, and the maker cannot close the date under it.
    const closing = await saveCalendar(P.makerA, { blackouts: ['2027-01-18'] });
    expect(closing.status, JSON.stringify(closing.body)).toBe(409);
    expect(closing.body.error.code).toBe('below_commitments');
    expect(await slotRow(monA[1].id)).toMatchObject({ held: 3, committed: 0, limit_units: 4 });

    const attemptRow = (await db.query('SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1', [monOrder])).rows[0];
    sb.fake.settleCharge(attemptRow.provider_object_id, 'succeeded');
    await deliverEvent(sb, 'charge.updated', attemptRow.provider_object_id);
    await drain(sb);
    expect(await orderRow(monOrder)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded' });
    expect(await slotRow(monA[1].id)).toMatchObject({ held: 0, committed: 3 });
    expect(await holdsOf(monOrder)).toEqual([expect.objectContaining({ state: 'committed' })]);
    const journalsAfterCommit = (await db.query('SELECT count(*)::int AS n FROM journals WHERE seller_order_id = $1', [monOrder])).rows[0].n as number;
    expect(journalsAfterCommit).toBeGreaterThan(0);
    expect((await db.query('SELECT count(*)::int AS n FROM stock_movements WHERE seller_order_id = $1', [monOrder])).rows[0].n).toBe(0);

    // A crash after commit leaves the event and its job to run again. Nothing commits twice.
    await deliverEvent(sb, 'charge.updated', attemptRow.provider_object_id);
    await drain(sb);
    await drain(sb);
    expect(await slotRow(monA[1].id)).toMatchObject({ held: 0, committed: 3 });
    expect((await db.query("SELECT count(*)::int AS n FROM journals WHERE seller_order_id = $1", [monOrder])).rows[0].n).toBe(journalsAfterCommit);
    expect(sb.fake.chargeCount()).toBe(1);
  });

  it('returns a late capture and releases the slot when the customer cancelled during payment', async () => {
    const { response } = await place(P.buyer2, [seller(C.makers.b, monB[1].id, ghorayeba, 'tray-12')]);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const id = orderIdOf(response);
    await releaseToMaker(sb);
    sb.fake.scriptCharges('processing');
    const accepted = await accept(sb, P.makerB, id);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    await drain(sb);
    const cancelled = await call(P.buyer2, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: (await orderRow(id)).version });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(await slotRow(monB[1].id)).toMatchObject({ held: 2, committed: 0 }); // the charge may still land, so the hold stays until it is known

    const pi = (await db.query('SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1', [id])).rows[0].provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    await drain(sb);
    expect(await orderRow(id)).toMatchObject({ status: 'canceled' });
    expect(await slotRow(monB[1].id)).toMatchObject({ held: 0, committed: 0 });
    expect(await holdsOf(id)).toEqual([expect.objectContaining({ state: 'released' })]);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it('computes the deadline from the moment a late worker releases the order', async () => {
    sb.clock.set('2027-01-18T15:00:00.000Z'); // Monday 10:00 New York
    const fridayA = await slotsOn(C.listings.brownies, '2027-01-22');
    const { response } = await place(P.buyer1, [seller(C.makers.a, fridayA[1].id, brownies, 'cake-mini')]);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const id = orderIdOf(response);
    sb.clock.set('2027-01-18T16:00:00.000Z'); // the release job, due at 10:05, runs at 11:00
    await drain(sb, { fenced: true });
    // Two hours from 11:00, when the late worker releases it, end at 13:00 (18:00 UTC), not two hours after the buffer ended.
    expect((await orderRow(id)).response_deadline_at).toEqual(new Date('2027-01-18T18:00:00Z'));
    expect(await orderRow(id)).toMatchObject({ status: 'maker_pending' });
    // An unanswered request expires once and gives the work units back.
    sb.clock.set('2027-01-18T18:00:00.000Z');
    await drain(sb, { fenced: true });
    expect(await orderRow(id)).toMatchObject({ status: 'expired' });
    expect(await slotRow(fridayA[1].id)).toMatchObject({ held: 0, committed: 0 });
    await drain(sb, { fenced: true });
    expect(await holdsOf(id)).toEqual([expect.objectContaining({ state: 'released' })]);

    // A worker so late that preparation had to start before it ran cannot give the maker any time: the request closes at once.
    sb.clock.set('2027-01-19T17:30:00.000Z'); // Tuesday 12:30; maker B must start by 13:00 for the 14:00 slot
    const late = await place(P.buyer2, [seller(C.makers.b, tueB[1].id, ghorayeba, 'tray-12')]);
    expect(late.response.status, JSON.stringify(late.response.body)).toBe(201);
    const lateId = orderIdOf(late.response);
    expect(await slotRow(tueB[1].id)).toMatchObject({ held: 2 });
    sb.clock.set('2027-01-19T18:10:00.000Z');
    await drain(sb, { fenced: true });
    expect(await orderRow(lateId)).toMatchObject({ status: 'expired', cancel_reason: 'preparation_window_closed' });
    expect((await orderRow(lateId)).response_deadline_at).toBeNull();
    expect(await slotRow(tueB[1].id)).toMatchObject({ held: 0, committed: 0 });
    expect((await call(P.makerB, 'GET', `/v1/orders/${lateId}`)).status).toBe(404); // the maker never saw it
  });
});
