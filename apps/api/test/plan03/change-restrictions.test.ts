import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from '../../src/db/pool';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { accept, api, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-4 · What a restricted maker, or a product that was stopped, still allows on an order that exists (Abdulrahman Ibrahim's
// decisions 8 and 9 of 2026-12-24). Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
type Row = Record<string, any>;
type Reply = { status: number; body: any };
type Undo = () => Promise<unknown>;

describe('P03-FIX-4 changes under a restriction', () => {
  let sb: Sandbox;
  let db: Pool;
  let cake: string;
  let box: string;

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Reply> => api(sb, person, method, url, body);
  async function expectStatus(result: Promise<Reply>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  async function refused(result: Promise<Reply>, status: number, code: string) {
    const body = await expectStatus(result, status);
    expect(body.error.code, JSON.stringify(body)).toBe(code);
    return body.error;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const states = async (orderId: string) => (await rows('SELECT state FROM order_revisions WHERE seller_order_id = $1 ORDER BY version', orderId)).map((r) => r.state);
  const votesOn = async (revision: Row) => (await rows('SELECT party FROM revision_votes WHERE revision_id = $1 ORDER BY party', revision.revisionId)).map((r) => r.party);
  const extras = async (revision: Row) => (await rows('SELECT state FROM revision_holds WHERE revision_id = $1', revision.revisionId)).map((r) => r.state);
  const slotRow = async (id: string) => (await rows('SELECT held, committed FROM capacity_slots WHERE id = $1', id))[0];

  /** Every counter is the sum of its holds, whatever a case did. */
  async function countersAddUp() {
    expect(await rows(`SELECT c.id FROM capacity_slots c WHERE
        (c.held, c.committed) <> (SELECT coalesce(sum(units) FILTER (WHERE state = 'held'), 0), coalesce(sum(units) FILTER (WHERE state = 'committed'), 0)
          FROM (SELECT slot_id, units, state FROM slot_holds UNION ALL SELECT slot_id, units, state FROM revision_holds) h WHERE h.slot_id = c.id)`)).toEqual([]);
    expect(await rows(`SELECT s.id FROM stock_items s WHERE s.held <> coalesce((SELECT sum(quantity) FROM reservations WHERE stock_item_id = s.id AND status = 'held'), 0)
        + coalesce((SELECT sum(units) FROM revision_holds WHERE stock_item_id = s.id AND state = 'held'), 0)`)).toEqual([]);
  }

  // ---- orders ----
  let day = Date.parse('2027-02-01T00:00:00Z');
  async function newSlot(): Promise<string> {
    day = Math.max(day, Math.floor(sb.clock.now().getTime() / (24 * HOUR)) * 24 * HOUR + 72 * HOUR);
    do day += 24 * HOUR; while ([0, 6].includes(new Date(day).getUTCDay()));
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${new Date(day).toISOString().slice(0, 10)}`), 200)).slots[1].id;
  }
  async function submit(sellers: Row[]): Promise<string> {
    const offer = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers }), 200);
    const submitted = await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    const orderId = submitted.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect((await rows('SELECT status, payment_status FROM seller_orders WHERE id = $1', orderId))[0]).toEqual({ status: 'confirmed', payment_status: 'succeeded' });
    return orderId;
  }
  /** One cake for 2000 unless said otherwise: 2120 to pay on pickup. */
  async function datedOrder(over: Row = {}): Promise<{ orderId: string; slotId: string }> {
    const slotId = await newSlot();
    const delivery = over.handoff === 'delivery';
    const inquiryId = (await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', { makerId: C.makers.a, occasion: 'birthday', portions: 8, handoff: over.handoff ?? 'pickup' }), 201)).id;
    const quote = await expectStatus(call(P.makerA, 'POST', `/v1/inquiries/${inquiryId}/quotes`, {
      expectedVersion: 0, slotId, handoff: 'pickup', priceMinor: 2000, portions: 8, description: 'Two-layer cake', lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }], ...over }), 201);
    const { consentId } = await expectStatus(call(P.buyer1, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: 1 }), 201);
    return { slotId, orderId: await submit([{ makerId: C.makers.a, quoteConsentId: consentId, ...(delivery ? { fulfillment: { method: 'delivery', address } } : {}) }]) };
  }
  const deliveryOrder = () => datedOrder({ handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '21236' });
  const cakes = (quantity: number, unitPriceMinor = 1000) => ({ listingVersionId: cake, optionKey: 'cake', quantity, unitPriceMinor });
  const boxes = (quantity: number, unitPriceMinor = 1000) => ({ listingVersionId: box, optionKey: 'box', quantity, unitPriceMinor });
  /** Two cakes and one box, a thousand each: 3180 to pay. */
  const mixedOrder = () => datedOrder({ priceMinor: 3000, lines: [cakes(2), boxes(1)] });
  const readyOrder = (quantity = 1) => submit([{ makerId: C.makers.a, lines: [{ listingVersionId: box, quantity }] }]);
  /** Bought from the calendar, without a quote, so without an agreed size. */
  const preorder = async (quantity: number) => ({ orderId: await submit([{ makerId: C.makers.a, kind: 'preorder', slotId: await newSlot(), lines: [{ listingVersionId: cake, optionKey: 'cake', quantity }] }]) });

  // ---- changes ----
  const ask = async (orderId: string, expectedVersion = 1) => (await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion, note: 'A change, please' }), 201)).changeId as string;
  const propose = (orderId: string, changeId: string, body: Row) => call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: 1, changeId, ...body });
  const vote = (orderId: string, revision: Row, person: string, decision = 'approve') =>
    call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision });
  /** Proposed, and approved by one side. */
  async function halfAgreed(orderId: string, body: Row, first: string = P.makerA): Promise<Row> {
    const revision = await expectStatus(propose(orderId, await ask(orderId), body), 201);
    await expectStatus(vote(orderId, revision, first), 200);
    return revision;
  }
  async function agreed(orderId: string, body: Row) {
    expect(await expectStatus(vote(orderId, await halfAgreed(orderId, body), P.buyer1), 200)).toMatchObject({ state: 'settling' });
  }
  /** What the customer is told, whatever the reason was. */
  const NEUTRAL = { code: 'change_not_available', status: 'confirmed' };
  const told = (reply: Reply) => { const { messageKey: _k, ...error } = reply.body.error ?? {}; return { http: reply.status, error }; };

  // ---- what stops a change ----
  // STAND-INS: a suspension has its own route, used below. Nothing in the product pauses or stops a listing yet.
  const setMaker = (status: string) => db.query('UPDATE makers SET status = $2 WHERE id = $1', [C.makers.a, status]);
  const setListing = (id: string, status: string) => db.query('UPDATE listings SET status = $2 WHERE id = $1', [id, status]);
  const setMarket = (state: string) => db.query('UPDATE markets SET state = $2 WHERE id = $1', [MARKET, state]);
  const suspended = async (): Promise<Undo> => { await setMaker('restricted'); return () => setMaker('active'); };
  const marketPaused = async (): Promise<Undo> => { await setMarket('paused'); return () => setMarket('active'); };
  const listingIs = (status: string, id: string = C.listings.brownies) => async (): Promise<Undo> => { await setListing(id, status); return () => setListing(id, 'active'); };
  async function during<T>(stop: () => Promise<Undo>, work: () => Promise<T>): Promise<T> {
    const undo = await stop();
    try { return await work(); } finally { await undo(); }
  }
  const STOPPED = ['restricted', 'archived', 'draft', 'incomplete'] as const;

  // ---- what must not move ----
  const TABLES = ['item_snapshots', 'order_line_options', 'slot_holds', 'reservations', 'payment_attempts', 'refund_reservations', 'payables', 'journals'];
  async function binding(orderId: string) {
    const out: Record<string, Row[]> = { seller_orders: await rows('SELECT * FROM seller_orders WHERE id = $1', orderId) };
    for (const table of TABLES) out[table] = await rows(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE seller_order_id = $1 ORDER BY 1`, orderId);
    return out;
  }

  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, each waiting behind a row this test holds. */
  async function behind(table: 'seller_orders' | 'makers' | 'listings', id: string, requests: (() => Promise<Reply>)[]): Promise<Reply[]> {
    const holder = await db.connect();
    const running: Promise<Reply>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
      for (const request of requests) {
        const started = request();
        void started.catch(() => undefined);
        running.push(started);
        await blocked(running.length);
      }
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const results = await Promise.all(running);
    await settleAdmissions();
    return results;
  }

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:00', end: '13:00', limitUnits: 4 }, { start: '14:00', end: '18:00', limitUnits: 4 }]]));
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, zone: 'America/New_York', weeklyHours: hours, leadMinutes: 120, cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
    const variant = (optionKey: string) => ({ optionKey, label: `${optionKey} (synthetic)`, priceMinor: 2000, ingredients: ['flour', 'eggs'], allergensDeclared: ['egg'], crossContact: ['sesame'],
      allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['custom', 'preorder'], workUnits: 1 });
    const dated = async (listingId: string, title: string, keys: string[]) => {
      const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${listingId}`, { title }), 200);
      await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${listingId}/options`, { expectedVersion: revised.version, options: keys.map(variant) }), 200);
      return (await expectStatus(call(P.makerA, 'POST', `/v1/listings/${listingId}/publish`, {}), 200)).versionId as string;
    };
    cake = await dated(C.listings.brownies, 'Cake (dated)', ['cake', 'round-cake']);
    box = await dated(C.listings.maamoul, 'Maamoul box (dated)', ['box']);
    // SANDBOX FIXTURE preorder policy, as in quotes.test.ts; not founder policy.
    await db.query(`INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
        max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at) VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies, C.listings.maamoul], postalCodes: ['21236', '21128'], feeMinor: 450, etaMinutes: 45 }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 50, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(31 * MIN); });
  afterEach(countersAddUp);

  describe('a suspended maker cannot raise what an order costs (decision 8)', () => {
    const dearerCake = { deltaMinor: 212 };
    // [what, the order, the change]: each asks the customer for more, or moves money to the maker's delivery fee.
    const RISES: [string, () => Promise<{ orderId: string }>, () => Row][] = [
      ['a higher price alone', datedOrder, () => dearerCake],
      ['the smallest higher price', datedOrder, () => ({ deltaMinor: 50 })],
      ['a higher delivery fee alone', deliveryOrder, () => ({ deltaMinor: 100, deliveryMinor: 600 })],
      ['one product dearer and another cheaper, for more in all', mixedOrder, () => ({ deltaMinor: 106, lines: [cakes(2, 1100), boxes(1, 900)] })],
      ['only the second product dearer', mixedOrder, () => ({ deltaMinor: 106, lines: [cakes(2), boxes(1, 1100)] })],
      ['less food for more money', mixedOrder, () => ({ deltaMinor: 106, lines: [cakes(1, 2100), boxes(1)] })],
      ['a cheaper cake and a higher delivery fee, for the same total', deliveryOrder, () => ({ deltaMinor: 0, deliveryMinor: 606, lines: [cakes(1, 1900)] })],
      ['a cheaper cake and a higher delivery fee, for a lower total', deliveryOrder, () => ({ deltaMinor: -106, deliveryMinor: 606, lines: [cakes(1, 1800)] })],
      ['new words with the higher price', datedOrder, () => ({ deltaMinor: 212, description: 'Two-layer cake with sugar flowers' })],
    ];
    it.each(RISES)('not %s: refused when proposed, and at the last approval by either side', async (_what, make, terms) => {
      const body = terms();
      const { orderId } = await make();
      const changeId = await ask(orderId);
      const before = await binding(orderId);
      await during(suspended, () => refused(propose(orderId, changeId, body), 409, 'maker_restricted'));
      expect(await states(orderId)).toEqual([]);
      const revision = await expectStatus(propose(orderId, changeId, body), 201); // while the maker may
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      expect(told(await during(suspended, () => vote(orderId, revision, P.buyer1)))).toEqual({ http: 409, error: NEUTRAL });
      expect([await states(orderId), await votesOn(revision)]).toEqual([['proposed'], ['maker']]);
      expect(await binding(orderId)).toEqual(before);
    });

    it('and is told why when they approve last themselves', async () => {
      const { orderId } = await datedOrder();
      const revision = await halfAgreed(orderId, dearerCake, P.buyer1);
      await during(suspended, () => refused(vote(orderId, revision, P.makerA), 409, 'maker_restricted'));
      expect([await states(orderId), await votesOn(revision)]).toEqual([['proposed'], ['customer']]);
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' }); // once the suspension is lifted
    });

    it.each<[string, () => Promise<{ orderId: string }>, () => Row]>([
      ['a lower price', datedOrder, () => ({ deltaMinor: -106 })],
      ['a lower delivery fee', deliveryOrder, () => ({ deltaMinor: -100, deliveryMinor: 400 })],
      ['less food', mixedOrder, () => ({ deltaMinor: -1060, lines: [cakes(1), boxes(1)] })],
      ['one product less', mixedOrder, () => ({ deltaMinor: -1060, lines: [cakes(2)] })],
      ['an allergen the customer must know of', datedOrder, () => ({ deltaMinor: 0, lines: [{ ...cakes(1, 2000), addedAllergens: ['walnut'] }] })],
    ])('but still %s', async (_what, make, terms) => {
      const body = terms();
      const { orderId } = await make();
      await during(suspended, () => agreed(orderId, body));
    });

    // ---- less food (Ahmed Salah, 2026-12-25): no product may cost more by the piece, and a smaller size must lower the price with it ----
    const readyBoxes = (quantity: number, unitPriceMinor?: number) => ({ listingVersionId: box, quantity, ...(unitPriceMinor === undefined ? {} : { unitPriceMinor }) });
    const solved = (quantity: number) => [{ listingVersionId: cake, optionKey: 'cake', quantity }]; // the server finds the price
    const twoBoxes = async () => ({ orderId: await readyOrder(2) });
    const twoPreordered = () => preorder(2);
    const twoForSixteen = () => datedOrder({ portions: 16, lines: [cakes(2)] });
    const forSeven = () => datedOrder({ portions: 7 });
    const LESS_FOR_THE_SAME: [string, () => Promise<{ orderId: string }>, () => Row][] = [
      ['one box for the price of two, ready', twoBoxes, () => ({ deltaMinor: 0, lines: [readyBoxes(1)] })],
      ['one box a cent dearer by the piece, ready', twoBoxes, () => ({ deltaMinor: -1907, lines: [readyBoxes(1, 1801)] })],
      ['one cake for the price of two, preordered', twoPreordered, () => ({ deltaMinor: 0, lines: solved(1) })],
      ['one cake a cent dearer by the piece, preordered', twoPreordered, () => ({ deltaMinor: -2119, lines: solved(1) })],
      ['one cake for the price of two, custom', twoForSixteen, () => ({ deltaMinor: 0, lines: solved(1) })],
      ['the price moved to one product and the other removed', mixedOrder, () => ({ deltaMinor: 0, lines: [cakes(2, 1500)] })],
      ['the same total split over the products another way', mixedOrder, () => ({ deltaMinor: 0, lines: [cakes(2, 1100), boxes(1, 800)] })],
      ['only the second product dearer for the same total', mixedOrder, () => ({ deltaMinor: 0, lines: [cakes(2, 950), boxes(1, 1100)] })],
      ['one product a cent dearer for a lower total', mixedOrder, () => ({ deltaMinor: -104, lines: [cakes(2, 1001), boxes(1, 900)] })],
      ['a smaller cake for the same total', datedOrder, () => ({ deltaMinor: 0, portions: 6 })],
      ['a smaller cake a cent above its share', datedOrder, () => ({ deltaMinor: -529, portions: 6 })],
      ['a smaller cake at its share rounded up', forSeven, () => ({ deltaMinor: -1211, portions: 3, lines: [cakes(1, 858)] })],
      ['a smaller cake above its share, counting the unchanged delivery fee', deliveryOrder, () => ({ deltaMinor: -1059, portions: 4, lines: [cakes(1, 1001)] })],
      ['half the size with both cakes a cent above half', twoForSixteen, () => ({ deltaMinor: -1058, portions: 8, lines: [cakes(2, 501)] })],
      ['one of two cakes and a quarter of the size, for half the price', twoForSixteen, () => ({ deltaMinor: -1060, portions: 4, lines: [cakes(1)] })],
    ];
    it.each(LESS_FOR_THE_SAME)('nor give %s', async (_what, make, terms) => {
      const body = terms();
      const { orderId } = await make();
      const changeId = await ask(orderId);
      const before = await binding(orderId);
      await during(suspended, () => refused(propose(orderId, changeId, body), 409, 'maker_restricted'));
      expect(await states(orderId)).toEqual([]);
      // Proposed before the suspension, and approved after it by either side.
      const first = await expectStatus(propose(orderId, changeId, body), 201);
      await expectStatus(vote(orderId, first, P.makerA), 200);
      expect(told(await during(suspended, () => vote(orderId, first, P.buyer1)))).toEqual({ http: 409, error: NEUTRAL });
      const second = await expectStatus(propose(orderId, changeId, { ...body, expectedVersion: 2 }), 201);
      await expectStatus(vote(orderId, second, P.buyer1), 200);
      await during(suspended, () => refused(vote(orderId, second, P.makerA), 409, 'maker_restricted'));
      expect([await states(orderId), await votesOn(first), await votesOn(second)]).toEqual([['superseded', 'proposed'], ['maker'], ['customer']]);
      expect(await binding(orderId)).toEqual(before);
      expect(await expectStatus(vote(orderId, second, P.makerA), 200)).toMatchObject({ state: 'settling' }); // a maker who is not restricted may
    });

    it.each<[string, () => Promise<{ orderId: string }>, () => Row]>([
      ['one box of two at its price, ready', twoBoxes, () => ({ deltaMinor: -1908, lines: [readyBoxes(1)] })],
      ['one cake of two at its price, preordered', twoPreordered, () => ({ deltaMinor: -2120, lines: solved(1) })],
      ['one product removed and the other at its price', mixedOrder, () => ({ deltaMinor: -2120, lines: [boxes(1)] })],
      ['a smaller cake for exactly its share', datedOrder, () => ({ deltaMinor: -530, portions: 6 })],
      ['a smaller cake at its share rounded down', forSeven, () => ({ deltaMinor: -1212, portions: 3, lines: [cakes(1, 857)] })],
      ['a smaller cake at its share with the delivery fee unchanged', deliveryOrder, () => ({ deltaMinor: -1060, portions: 4 })],
      ['two cakes for 16 becoming one for 8 at half the price, not a quarter', twoForSixteen, () => ({ deltaMinor: -1060, portions: 8, lines: [cakes(1)] })],
    ])('but still %s, and the customer gets the difference back', async (_what, make, terms) => {
      const body = terms();
      const { orderId } = await make();
      await during(suspended, async () => {
        await agreed(orderId, body);
        await drain(sb);
      });
      expect(await rows('SELECT state, amount_minor FROM revision_settlements WHERE seller_order_id = $1', orderId)).toEqual([{ state: 'succeeded', amount_minor: body.deltaMinor }]);
      expect(await rows('SELECT amount_minor, settled_at IS NOT NULL AS settled FROM refund_reservations WHERE seller_order_id = $1', orderId)).toEqual([{ amount_minor: -body.deltaMinor, settled: true }]);
    });

    it('compares with the agreement in force, change after change', async () => {
      const { orderId } = await datedOrder({ portions: 16, priceMinor: 3000, lines: [cakes(2), boxes(1)] });
      let version = 1;
      const next = async (body: Row) => propose(orderId, await ask(orderId, version), { ...body, expectedVersion: version });
      async function inForce(body: Row) {
        const revision = await expectStatus(next(body), 201);
        for (const person of [P.makerA, P.buyer1]) await expectStatus(vote(orderId, revision, person), 200);
        await drain(sb);
        await db.query(`UPDATE order_revisions SET state = 'activated' WHERE id = $1`, [revision.revisionId]); // STAND-IN for P03-08
        version = revision.version;
      }
      await during(suspended, async () => {
        // A proposal nobody agreed on is not the agreement: a later one may ask for more than it did.
        const low = await expectStatus(next({ deltaMinor: -424, lines: [cakes(2, 800), boxes(1)] }), 201);
        version = low.version;
        await inForce({ deltaMinor: -212, lines: [cakes(2, 900), boxes(1)] });
        await refused(next({ deltaMinor: 0, lines: [cakes(2, 1000), boxes(1, 800)] }), 409, 'maker_restricted'); // 1000 was the first price, not the one in force
        await inForce({ deltaMinor: -1484, portions: 8, lines: [cakes(1, 900), boxes(1, 500)] }); // half of 2800
        await refused(next({ deltaMinor: -741, portions: 4, lines: [cakes(1, 701)] }), 409, 'maker_restricted'); // half again is 700
        await inForce({ deltaMinor: -742, portions: 4, lines: [cakes(1, 700)] });
      });
      expect(await states(orderId)).toEqual(['superseded', 'activated', 'activated', 'activated']);
    });

    it('a paused market does not stop a price that both agree on', async () => {
      const { orderId } = await datedOrder();
      await during(marketPaused, () => agreed(orderId, dearerCake));
    });

    it('keeps the original order as it was, gives the extra work back, and can still be handed over', async () => {
      const orderId = await readyOrder();
      const stock = (await rows('SELECT on_hand, held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0];
      const before = await binding(orderId);
      const revision = await halfAgreed(orderId, { deltaMinor: 1908, lines: [{ listingVersionId: box, quantity: 2 }] });
      expect(await extras(revision)).toEqual(['held']);
      await during(suspended, async () => {
        expect(told(await vote(orderId, revision, P.buyer1))).toEqual({ http: 409, error: NEUTRAL });
        expect(await binding(orderId)).toEqual(before);
        const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
        await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
      });
      expect((await rows('SELECT status, total_minor FROM seller_orders WHERE id = $1', orderId))[0]).toEqual({ status: 'completed', total_minor: 1908 });
      expect([await states(orderId), await extras(revision)]).toEqual([['canceled'], ['released']]);
      expect((await rows('SELECT on_hand, held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0]).toEqual(stock);
    });

    it('gives the extra work back at its time limit and at the deadline when the last approval was refused', async () => {
      const { orderId, slotId } = await datedOrder();
      const revision = await halfAgreed(orderId, { deltaMinor: 2120, lines: [cakes(2, 2000)] });
      expect(await slotRow(slotId)).toEqual({ held: 1, committed: 1 });
      await during(suspended, async () => {
        expect(told(await vote(orderId, revision, P.buyer1))).toEqual({ http: 409, error: NEUTRAL });
        sb.clock.advance(2 * HOUR);
        await drain(sb);
        expect([await states(orderId), await extras(revision), await slotRow(slotId)]).toEqual([['proposed'], ['released'], { held: 0, committed: 1 }]);
        sb.clock.advance(Date.parse(revision.deadlineAt) - sb.clock.now().getTime());
        await drain(sb);
        expect([await states(orderId), await slotRow(slotId)]).toEqual([['expired'], { held: 0, committed: 1 }]);
      });
    });
  });

  describe('more of a product already in the order (decision 9)', () => {
    // [what, the order, the change, the listing there is more of]
    const MORE: [string, () => Promise<{ orderId: string }>, () => Row, string][] = [
      ['one more cake', datedOrder, () => ({ deltaMinor: 2120, lines: [cakes(2, 2000)] }), C.listings.brownies],
      ['more pieces for the same total', datedOrder, () => ({ deltaMinor: 0, lines: [cakes(2, 1000)] }), C.listings.brownies],
      ['more pieces for less money', datedOrder, () => ({ deltaMinor: -424, lines: [cakes(2, 800)] }), C.listings.brownies],
      ['more boxes and fewer cakes, for the same work and total', mixedOrder, () => ({ deltaMinor: 0, lines: [cakes(1), boxes(2)] }), C.listings.maamoul],
      ['more boxes and fewer cakes, for less money', mixedOrder, () => ({ deltaMinor: -106, lines: [cakes(1, 900), boxes(2)] }), C.listings.maamoul],
      ['a bigger cake for the same total', datedOrder, () => ({ deltaMinor: 0, portions: 12 }), C.listings.brownies],
      ['a bigger cake for less money', datedOrder, () => ({ deltaMinor: -106, portions: 9 }), C.listings.brownies],
      ['one more box from stock', async () => ({ orderId: await readyOrder() }), () => ({ deltaMinor: 0, lines: [{ listingVersionId: box, quantity: 2, unitPriceMinor: 900 }] }), C.listings.maamoul],
      ['a size where none was agreed', async () => ({ orderId: await readyOrder() }), () => ({ deltaMinor: 0, portions: 20 }), C.listings.maamoul],
    ];

    it.each(MORE)('%s: yes while the maker has paused it, never once it is stopped, and only from a maker who may sell', async (_what, make, terms, listing) => {
      const body = terms();
      const { orderId } = await make();
      const changeId = await ask(orderId);
      const before = await binding(orderId);
      for (const state of STOPPED) {
        expect(await during(listingIs(state, listing), () => refused(propose(orderId, changeId, body), 409, 'listing_stopped')), state).toMatchObject({ listingId: listing });
      }
      for (const stop of [suspended, marketPaused]) await during(stop, () => refused(propose(orderId, changeId, body), 409, 'maker_unavailable'));
      expect(await states(orderId)).toEqual([]);

      const revision = await expectStatus(during(listingIs('paused', listing), () => propose(orderId, changeId, body)), 201);
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      for (const stop of [...STOPPED.map((state) => listingIs(state, listing)), suspended, marketPaused]) {
        expect(told(await during(stop, () => vote(orderId, revision, P.buyer1)))).toEqual({ http: 409, error: NEUTRAL });
      }
      expect([await states(orderId), await votesOn(revision)]).toEqual([['proposed'], ['maker']]);
      expect(await binding(orderId)).toEqual(before);
      expect(await expectStatus(during(listingIs('paused', listing), () => vote(orderId, revision, P.buyer1)), 200)).toMatchObject({ state: 'settling' });
    });

    it('tells the maker which product is stopped when they approve last', async () => {
      const { orderId } = await datedOrder();
      const revision = await halfAgreed(orderId, { deltaMinor: 2120, lines: [cakes(2, 2000)] }, P.buyer1);
      expect(await during(listingIs('restricted'), () => refused(vote(orderId, revision, P.makerA), 409, 'listing_stopped'))).toMatchObject({ listingId: C.listings.brownies });
      expect(await votesOn(revision)).toEqual(['customer']);
    });

    it('another variant or a newer version of it is a new product, and needs a listing that is on sale', async () => {
      const { orderId } = await datedOrder();
      const changeId = await ask(orderId);
      const variant = { deltaMinor: 0, lines: [{ ...cakes(1, 2000), optionKey: 'round-cake' }] };
      for (const state of ['paused', ...STOPPED]) await during(listingIs(state), () => refused(propose(orderId, changeId, variant), 409, 'listing_unavailable'));
      const [{ published_version: sold }] = await rows('SELECT published_version FROM listings WHERE id = $1', C.listings.brownies);
      const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake, renamed' }), 200);
      const { rows: [option] } = await db.query('SELECT 1 FROM listing_options WHERE listing_id = $1 LIMIT 1', [C.listings.brownies]);
      expect(option).toBeDefined();
      await db.query('UPDATE listings SET published_version = current_version WHERE id = $1', [C.listings.brownies]);
      try {
        const newer = { deltaMinor: 0, lines: [{ ...cakes(1, 2000), listingVersionId: revised.versionId }] };
        for (const state of ['paused', ...STOPPED]) await during(listingIs(state), () => refused(propose(orderId, changeId, newer), 409, 'listing_unavailable'));
      } finally { await db.query('UPDATE listings SET published_version = $2 WHERE id = $1', [C.listings.brownies, sold]); }
    });

    it('a stopped product does not hold back less of it, or more of another one', async () => {
      const less = await mixedOrder();
      await during(listingIs('restricted'), () => agreed(less.orderId, { deltaMinor: -1060, lines: [cakes(1), boxes(1)] }));
      const other = await mixedOrder();
      await during(listingIs('restricted'), () => agreed(other.orderId, { deltaMinor: 1060, lines: [cakes(2), boxes(2)] }));
    });

    it('a paused product still needs room', async () => {
      const { orderId } = await datedOrder();
      const changeId = await ask(orderId);
      await during(listingIs('paused'), () => refused(propose(orderId, changeId, { deltaMinor: 8480, lines: [cakes(5, 2000)] }), 409, 'slot_full'));
    });
  });

  describe('what the customer learns', () => {
    it('is the same whatever the reason, and nothing they can read or receive names it', async () => {
      const { orderId } = await datedOrder();
      const revision = await halfAgreed(orderId, { deltaMinor: 2120, lines: [cakes(2, 2000)] });
      const read = async () => {
        const seen = [];
        for (const url of [`/v1/orders/${orderId}`, `/v1/orders/${orderId}/changes`, `/v1/orders/${orderId}/revisions/${revision.revisionId}`]) seen.push(await expectStatus(call(P.buyer1, 'GET', url), 200));
        return JSON.stringify([seen, await rows('SELECT kind, payload FROM notifications WHERE recipient_id = $1 ORDER BY created_at, id', P.buyer1)]);
      };
      const before = await read();
      const answers = [];
      for (const stop of [suspended, marketPaused, listingIs('restricted'), listingIs('archived')]) {
        answers.push(await during(stop, async () => {
          const answer = told(await vote(orderId, revision, P.buyer1));
          expect(await read()).toBe(before);
          return answer;
        }));
      }
      expect(answers).toEqual(answers.map(() => ({ http: 409, error: NEUTRAL })));
    });
  });

  describe('at the same moment as the last approval', () => {
    /** Both founders decide through the governance route. Returns the second decision, which suspends the maker. */
    async function suspension() {
      const responseDueAt = new Date(sb.clock.now().getTime() + MIN).toISOString();
      const request = await expectStatus(call(P.founderA, 'POST', '/v1/ops/governance', { action: 'suspend', makerId: C.makers.a, marketId: MARKET, evidenceRef: randomUUID(), responseDueAt,
        reason: 'Zz-synthetic review' }), 201);
      sb.clock.advance(2 * MIN);
      const decide = (founder: string) => call(founder, 'POST', `/v1/ops/governance/${request.requestId}/decisions`, { termsHash: request.termsHash, decision: 'approve', reason: 'Zz-synthetic review' });
      await expectStatus(decide(P.founderA), 200);
      return () => decide(P.founderB);
    }
    const lift = () => db.query(`UPDATE makers SET status = 'active', suspension_request_id = NULL WHERE id = $1`, [C.makers.a]);
    const CHANGES: [string, () => Row][] = [['a higher price', () => ({ deltaMinor: 212 })], ['a smaller cake for the same total', () => ({ deltaMinor: 0, portions: 6 })], ['more food for the same total', () => ({ deltaMinor: 0, lines: [cakes(2, 1000)] })]];

    it.each(CHANGES)('a suspension that is first wins over %s', async (_what, body) => {
      const { orderId } = await datedOrder();
      const revision = await halfAgreed(orderId, body());
      const suspend = await suspension();
      try {
        const [done, late] = await behind('makers', C.makers.a, [suspend, () => vote(orderId, revision, P.buyer1)]);
        expect([done.status, done.body.status]).toEqual([200, 'suspended']);
        expect(told(late)).toEqual({ http: 409, error: NEUTRAL });
        expect(await states(orderId)).toEqual(['proposed']);
        expect(JSON.stringify(late.body)).not.toContain('Zz-synthetic');
      } finally { await lift(); }
    });

    it.each(CHANGES)('an approval of %s that is first stands, and the suspension follows', async (_what, body) => {
      const { orderId } = await datedOrder();
      const revision = await halfAgreed(orderId, body());
      const suspend = await suspension();
      try {
        const [approved, done] = await behind('makers', C.makers.a, [() => vote(orderId, revision, P.buyer1), suspend]);
        expect([approved.body.state, done.body.status]).toEqual(['settling', 'suspended']);
      } finally { await lift(); }
    });

    it('a proposal waits for a suspension on its way too', async () => {
      const { orderId } = await datedOrder();
      const changeId = await ask(orderId);
      const suspend = await suspension();
      try {
        const [, late] = await behind('makers', C.makers.a, [suspend, () => propose(orderId, changeId, { deltaMinor: 212 })]);
        expect([late.status, late.body.error?.code]).toEqual([409, 'maker_restricted']);
      } finally { await lift(); }
    });

    it.each(['proposal', 'last approval'] as const)('a stop of the product on its way wins over the %s', async (step) => {
      const { orderId } = await datedOrder();
      const body = { deltaMinor: 0, lines: [cakes(2, 1000)] };
      const changeId = await ask(orderId);
      const revision = step === 'proposal' ? null : await expectStatus(propose(orderId, changeId, body), 201);
      if (revision) await expectStatus(vote(orderId, revision, P.makerA), 200);
      const staff = await db.connect();
      try {
        await staff.query('BEGIN');
        await staff.query(`UPDATE listings SET status = 'restricted' WHERE id = $1`, [C.listings.brownies]);
        const waiting = revision ? vote(orderId, revision, P.buyer1) : propose(orderId, changeId, body);
        void waiting.catch(() => undefined);
        await blocked(1);
        await staff.query('COMMIT');
        expect((await waiting).body.error?.code).toBe(revision ? 'change_not_available' : 'listing_stopped');
      } finally {
        await staff.query('ROLLBACK');
        staff.release();
        await setListing(C.listings.brownies, 'active');
      }
      expect(await states(orderId)).toEqual(revision ? ['proposed'] : []);
    });

    it('queues with a cancellation, a publication and a suspension without a deadlock', async () => {
      const { orderId } = await deliveryOrder();
      const revision = await halfAgreed(orderId, { deltaMinor: 2120, lines: [cakes(2, 2000)] });
      const suspend = await suspension();
      const [{ version }] = await rows('SELECT version FROM seller_orders WHERE id = $1', orderId);
      try {
        const answers = await behind('listings', C.listings.brownies, [
          () => vote(orderId, revision, P.buyer1),
          () => call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)' }),
          suspend,
          () => call(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: version }),
        ]);
        expect(answers.map((answer) => answer.status), JSON.stringify(answers.map((a) => a.body))).toEqual([200, 200, 200, 200]);
      } finally { await lift(); }
    });
  });
});
