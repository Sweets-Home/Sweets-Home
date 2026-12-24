import { basketDigest } from '@sah/domain';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from '../../src/db/pool';
import type { CoverageDeps } from '../../src/modules/fulfillment/coverage';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { digest } from '../../src/platform/idempotency';
import { accept, api, createSandbox, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-06 · Amendment approvals (R11.01, R11.02). Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
const elsewhere = { ...address, line1: '99 Other Road' };
type Row = Record<string, any>;
type Reply = { status: number; body: any };

describe('P03-06 amendment approvals', () => {
  let sb: Sandbox;
  let db: Pool;
  let cake: string;

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, key?: string): Promise<Reply> =>
    api(sb, person, method, url, body, key ? { idempotencyKey: key } : {});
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
  const orderRow = async (id: string) => (await rows('SELECT * FROM seller_orders WHERE id = $1', id))[0];
  const slotRow = async (id: string) => (await rows('SELECT limit_units, held, committed FROM capacity_slots WHERE id = $1', id))[0];
  const stockRow = async (id: string) => (await rows('SELECT on_hand, held FROM stock_items WHERE id = $1', id))[0];
  const revisions = (orderId: string) => rows('SELECT * FROM order_revisions WHERE seller_order_id = $1 ORDER BY version', orderId);
  const states = async (orderId: string) => (await revisions(orderId)).map((r) => r.state);
  const extras = (orderId: string) => rows(
    `SELECT r.version, h.units, h.state, h.expires_at IS NULL AS open FROM revision_holds h JOIN order_revisions r ON r.id = h.revision_id
     WHERE h.seller_order_id = $1 ORDER BY r.version, h.resource`, orderId);

  // ---- a world where every counter must be the sum of its holds, whatever a case did ----
  async function countersAddUp() {
    expect(await rows(`SELECT c.id FROM capacity_slots c WHERE
        (c.held, c.committed) <> (SELECT coalesce(sum(units) FILTER (WHERE state = 'held'), 0), coalesce(sum(units) FILTER (WHERE state = 'committed'), 0)
          FROM (SELECT slot_id, units, state FROM slot_holds UNION ALL SELECT slot_id, units, state FROM revision_holds) h WHERE h.slot_id = c.id)`)).toEqual([]);
    expect(await rows(`SELECT s.id FROM stock_items s WHERE s.held <> coalesce((SELECT sum(quantity) FROM reservations WHERE stock_item_id = s.id AND status = 'held'), 0)
        + coalesce((SELECT sum(units) FROM revision_holds WHERE stock_item_id = s.id AND state = 'held'), 0)`)).toEqual([]);
    // Extras are held only while their proposal is open, where they have a time limit, and always once it waits for its money, where they have none.
    expect(await rows(`SELECT h.id FROM revision_holds h JOIN order_revisions r ON r.id = h.revision_id
      WHERE (h.state = 'held' AND r.state NOT IN ('proposed', 'settling')) OR (r.state = 'settling' AND h.state <> 'held')
        OR (h.state = 'held' AND (h.expires_at IS NULL) <> (r.state = 'settling'))`)).toEqual([]);
    // One settlement for each agreed change, and none for any other (P03-07).
    expect(await rows(`SELECT r.id FROM order_revisions r WHERE (SELECT count(*) FROM revision_settlements s WHERE s.revision_id = r.id) <> CASE WHEN r.state IN ('settling', 'failed', 'activated') THEN 1 ELSE 0 END`)).toEqual([]);
  }

  // ---- orders ----
  let day = Date.parse('2027-02-01T00:00:00Z'); // a Monday
  /** A slot no other case uses. */
  async function newSlot(): Promise<string> {
    day = Math.max(day, Math.floor(sb.clock.now().getTime() / (24 * HOUR)) * 24 * HOUR + 72 * HOUR);
    do day += 24 * HOUR; while ([0, 6].includes(new Date(day).getUTCDay()));
    const date = new Date(day).toISOString().slice(0, 10);
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`), 200)).slots[1].id;
  }
  async function paidQuote(slotId: string, over: Row = {}, person: string = P.buyer1): Promise<string> {
    const delivery = over.handoff === 'delivery';
    const inquiryId = (await expectStatus(call(person, 'POST', '/v1/inquiries', { makerId: C.makers.a, occasion: 'birthday', portions: 8, handoff: over.handoff ?? 'pickup' }), 201)).id;
    const quote = await expectStatus(call(P.makerA, 'POST', `/v1/inquiries/${inquiryId}/quotes`, {
      expectedVersion: 0, slotId, handoff: 'pickup', priceMinor: 2000, description: 'Two-layer cake', lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }], ...over,
    }), 201);
    const { consentId } = await expectStatus(call(person, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: 1 }), 201);
    const offer = await expectStatus(call(person, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [
      { makerId: C.makers.a, quoteConsentId: consentId, ...(delivery ? { fulfillment: { method: 'delivery', address } } : {}) }] }), 200);
    const submitted = await expectStatus(call(person, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    return submitted.orders[0].sellerOrderId;
  }
  async function confirm(orderId: string) {
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded' });
  }
  /** The card's order: 2000 product, 120 service fee, 500 delivery, 2620 in all. */
  async function deliveryOrder(person: string = P.buyer1) {
    const slotId = await newSlot();
    const orderId = await paidQuote(slotId, { handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '21236' }, person);
    await confirm(orderId);
    return { slotId, orderId };
  }
  async function datedOrder(over: Row = {}, person: string = P.buyer1, slot?: string) {
    const slotId = slot ?? await newSlot();
    const orderId = await paidQuote(slotId, over, person);
    await confirm(orderId);
    return { slotId, orderId };
  }
  const readyOrder = (person: string = P.buyer1, quantity = 1) => placeConfirmedOrder(sb, person, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 * quantity, quantity });

  const at = (time: Date | number) => sb.clock.advance(new Date(time).getTime() - sb.clock.now().getTime());
  /** When the order's agreed window starts. */
  const windowStart = async (orderId: string): Promise<Date> => (await rows('SELECT receiving_starts_at AS at FROM order_schedule_terms WHERE seller_order_id = $1', orderId))[0].at;

  // ---- changes ----
  const ask = (orderId: string, body: Row = {}, person: string | null = P.buyer1, key?: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: 1, note: '12 portions', ...body }, key);
  const propose = (orderId: string, body: Row, person: string | null = P.makerA, key?: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: 1, ...body }, key);
  const vote = (orderId: string, revision: Row, person: string | null, decision = 'approve', key?: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision }, key);
  const changes = (orderId: string, person: string | null = P.buyer1) => call(person, 'GET', `/v1/orders/${orderId}/changes`);
  const review = async (orderId: string, revision: Row, person: string = P.buyer1) =>
    expectStatus(call(person, 'GET', `/v1/orders/${orderId}/revisions/${revision.revisionId}`), 200);
  const two = (over: Row = {}) => ({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 2, ...over }] });
  /** An open proposal for a second cake at the same unit price: 2120 more, and one more unit of work. */
  async function open(orderId: string, body: Row = { ...two(), deltaMinor: 2120 }) {
    const { changeId } = await expectStatus(ask(orderId), 201);
    return { changeId, ...(await expectStatus(propose(orderId, { changeId, ...body }), 201)) } as Row;
  }

  // ---- what must not move before activation ----
  const BINDING = {
    order: 'SELECT * FROM seller_orders WHERE id = $1',
    items: 'SELECT * FROM item_snapshots WHERE seller_order_id = $1 ORDER BY id',
    options: 'SELECT * FROM order_line_options WHERE seller_order_id = $1 ORDER BY id',
    schedule: 'SELECT * FROM order_schedule_terms WHERE seller_order_id = $1',
    delivery: 'SELECT * FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version',
    door: 'SELECT * FROM door_permissions WHERE seller_order_id = $1',
    slotHolds: 'SELECT * FROM slot_holds WHERE seller_order_id = $1 ORDER BY id',
    reservations: 'SELECT * FROM reservations WHERE seller_order_id = $1 ORDER BY stock_item_id',
    movements: 'SELECT * FROM stock_movements WHERE seller_order_id = $1 ORDER BY id',
    // P03-07: the difference is its own payment and its own journals. The original ones stay as they were; settlement.test.ts proves the rest.
    payments: 'SELECT * FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NULL ORDER BY id',
    refunds: 'SELECT * FROM refund_reservations WHERE seller_order_id = $1 ORDER BY id',
    payables: 'SELECT * FROM payables WHERE seller_order_id = $1 ORDER BY id',
    journals: `SELECT j.id, p.account, p.amount_minor FROM journals j JOIN postings p ON p.journal_id = j.id WHERE j.seller_order_id = $1
      AND NOT EXISTS (SELECT 1 FROM payment_attempts a WHERE a.revision_settlement_id IS NOT NULL AND j.economic_event_key LIKE '%' || a.id) ORDER BY 1, 2, 3`,
    settlementsNobodyAgreed: `SELECT s.* FROM revision_settlements s JOIN order_revisions r ON r.id = s.revision_id
      WHERE s.seller_order_id = $1 AND r.state NOT IN ('settling', 'failed', 'activated')`,
    invoices: 'SELECT * FROM order_invoices WHERE seller_order_id = $1',
    agreements: 'SELECT * FROM order_agreements WHERE seller_order_id = $1',
  };
  async function binding(orderId: string) {
    const out: Record<string, Row[]> = {};
    for (const [name, sql] of Object.entries(BINDING)) out[name] = await rows(sql, orderId);
    return out;
  }

  // ---- races ----
  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, each on its own connection, all waiting behind a row this test holds. */
  async function behind<T>(lock: { table: 'seller_orders' | 'capacity_slots' | 'stock_items' | 'listings'; id: string }, requests: (() => Promise<T>)[], beforeRelease: () => void = () => undefined): Promise<T[]> {
    const holder = await db.connect();
    const running: Promise<T>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM ${lock.table} WHERE id = $1 FOR UPDATE`, [lock.id]);
      for (const request of requests) {
        const started = request();
        void started.catch(() => undefined);
        running.push(started);
        await blocked(running.length);
      }
      beforeRelease();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const results = await Promise.all(running);
    await settleAdmissions();
    return results;
  }
  const onOrder = (id: string) => ({ table: 'seller_orders' as const, id });

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:00', end: '13:00', limitUnits: 4 }, { start: '14:00', end: '18:00', limitUnits: 4 }]]));
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, zone: 'America/New_York', weeklyHours: hours, leadMinutes: 120, cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
    const variant = (over: Row) => ({ label: 'Cake (synthetic)', priceMinor: 2000, ingredients: ['flour', 'eggs'], allergensDeclared: ['egg'], crossContact: ['sesame'], allergenInfoComplete: true,
      enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['custom'], workUnits: 1, ...over });
    const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)' }), 200);
    await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: revised.version, options: [
      variant({ optionKey: 'cake' }),
      variant({ optionKey: 'nut-cake', label: 'Nut cake (synthetic)', ingredients: ['flour', 'eggs', 'cashew'], allergensDeclared: ['egg', 'cashew'], crossContact: ['sesame', 'peanut'], workUnits: 2 }),
    ] }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
    cake = (await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies))[0].id;
    // SANDBOX FIXTURE preorder policy, as in quotes.test.ts; not founder policy.
    await db.query(`INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
        max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at) VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies, C.listings.maamoul], postalCodes: ['21236', '21128'], feeMinor: 450, etaMinutes: 45 }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 100, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(31 * MIN); }); // past the duplicate-basket window of the case before
  afterEach(countersAddUp);

  describe('asking for a change', () => {
    it('takes a note from either party, tells the other, and moves nothing', async () => {
      const { orderId } = await datedOrder();
      const before = await binding(orderId);
      const first = await expectStatus(ask(orderId), 201);
      expect(first).toEqual({ changeId: expect.any(String) });
      sb.clock.advance(1000);
      const second = await expectStatus(ask(orderId, { note: 'Blue ribbon instead' }, P.makerA), 201);
      const view = await expectStatus(changes(orderId), 200);
      expect(view).toMatchObject({ currentVersion: 1, canChange: true, revisions: [] });
      expect(view.requests.map((r: Row) => [r.changeId, r.by, r.note])).toEqual([[second.changeId, 'maker', 'Blue ribbon instead'], [first.changeId, 'customer', '12 portions']]);
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE event_key = $1`, `order.change_requested:${first.changeId}`))
        .toEqual([{ recipient_id: P.makerA, payload: { orderId, changeId: first.changeId } }]);
      expect(await binding(orderId)).toEqual(before);
    });

    it.each(['deltaMinor', 'priceMinor', 'totalMinor', 'lines', 'deliveryMinor'])('refuses %s from the customer', async (field) => {
      const orderId = await readyOrder();
      await refused(ask(orderId, { [field]: 1 }), 422, 'invalid_request');
      expect((await expectStatus(changes(orderId), 200)).requests).toEqual([]);
    });

    it('hides contact details, refuses links and empty text, and keeps the words out of every other record', async () => {
      const orderId = await readyOrder();
      const secret = 'Zz-synthetic severe cashew reaction';
      const key = randomUUID();
      const { changeId } = await expectStatus(ask(orderId, { note: `${secret}, call 410-555-0123` }, P.buyer1, key), 201);
      const [stored] = await rows('SELECT note FROM order_change_requests WHERE id = $1', changeId);
      expect(stored.note).toContain('Contact hidden');
      expect(stored.note).not.toContain('555');
      await refused(ask(orderId, { note: 'see https://example.test/menu' }), 422, 'link_not_allowed');
      for (const note of ['   ', '\u200b\u2060', '\u3164']) expect((await ask(orderId, { note })).status).toBe(422);
      for (const table of ['audit_events', 'commands', 'notifications', 'jobs', 'outbox']) {
        expect(await rows(`SELECT 1 FROM ${table} t WHERE to_jsonb(t)::text LIKE '%Zz-synthetic%' OR to_jsonb(t)::text LIKE '%410-555%'`), table).toEqual([]);
      }
    });

    it('refuses to move the date or the window here', async () => {
      const { orderId } = await datedOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      for (const field of ['slotId', 'startsAt', 'endsAt', 'date', 'window']) {
        await refused(ask(orderId, { [field]: 'x' }), 422, 'window_change_separate');
        await refused(propose(orderId, { changeId, deltaMinor: 0, [field]: 'x' }), 422, 'window_change_separate');
      }
      await refused(propose(orderId, { changeId, deltaMinor: 0, handoff: 'delivery' }), 422, 'handoff_change_not_supported');
    });

    it('needs an idempotency key and the version last seen, and replays the first answer', async () => {
      const orderId = await readyOrder();
      await refused(ask(orderId, { expectedVersion: 2 }), 409, 'revision_changed');
      expect((await ask(orderId, { expectedVersion: undefined })).status).toBe(422);
      const key = randomUUID();
      const first = await expectStatus(ask(orderId, {}, P.buyer1, key), 201);
      expect(await expectStatus(ask(orderId, {}, P.buyer1, key), 201)).toEqual(first);
      await refused(ask(orderId, { note: 'other' }, P.buyer1, key), 409, 'idempotency_key_reused');
      expect((await expectStatus(changes(orderId), 200)).requests).toHaveLength(1);
    });

    it('has no limit on requests, and returns them a page at a time', async () => {
      const orderId = await readyOrder();
      const made: string[] = [];
      for (let n = 0; n < 45; n += 1) made.unshift((await expectStatus(ask(orderId), 201)).changeId);
      const page = async (query: string) => expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/changes${query}`), 200);
      const seen: string[] = [];
      let view = await page('');
      for (const size of [20, 20, 5]) {
        expect(view.requests).toHaveLength(size);
        seen.push(...view.requests.map((r: Row) => r.changeId));
        if (view.older.requests) view = await page(`?requestsBefore=${view.older.requests}`);
      }
      expect(view.older).toEqual({ requests: null, revisions: null });
      expect([...seen].sort()).toEqual([...made].sort()); // each once, also when all were sent in the same moment
      expect((await call(P.buyer1, 'GET', `/v1/orders/${orderId}/changes?limit=1000`)).status).toBe(422);
    });
  });

  describe('who may take part', () => {
    it('answers everyone but the two parties as if the order did not exist', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      const missing = randomUUID();
      for (const person of [P.buyer2, P.makerB, P.support, P.founderA, P.founderB]) {
        const attempts = (id: string) => [
          ask(id, {}, person), propose(id, { changeId: revision.changeId, deltaMinor: 0 }, person), vote(id, revision, person), vote(id, revision, person, 'reject'),
          changes(id, person), call(person, 'GET', `/v1/orders/${id}/revisions/${revision.revisionId}`),
        ];
        for (const [index, attempt] of attempts(orderId).entries()) {
          const [real, absent] = [await attempt, await attempts(missing)[index]];
          expect([real.status, real.body]).toEqual([404, absent.body]);
          expect(real.body.error.code).toBe('order_not_found');
        }
      }
      expect((await changes(orderId, null)).status).toBe(401);
      expect(await states(orderId)).toEqual(['proposed']);
      expect(await rows('SELECT 1 FROM revision_votes WHERE revision_id = $1', revision.revisionId)).toEqual([]);
    });

    it('lets only the maker name the terms and the difference', async () => {
      const { orderId } = await datedOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      await refused(propose(orderId, { changeId, ...two(), deltaMinor: 2120 }, P.buyer1), 403, 'forbidden');
      expect(await revisions(orderId)).toEqual([]);
    });

    it('refuses a change or a proposal of another order', async () => {
      const [a, b] = [await datedOrder(), await datedOrder({}, P.buyer2)];
      const mine = await open(a.orderId);
      await refused(propose(b.orderId, { changeId: mine.changeId, ...two(), deltaMinor: 2120 }), 404, 'change_not_found');
      await refused(vote(b.orderId, mine, P.makerA), 404, 'revision_not_found');
      await refused(call(P.makerA, 'GET', `/v1/orders/${b.orderId}/revisions/${mine.revisionId}`), 404, 'revision_not_found');
    });
  });

  describe('exact terms and their difference', () => {
    it('gives the card example: 300 more on 2620 is 2920, shown Current and Proposed side by side', async () => {
      const { orderId } = await deliveryOrder();
      const before = await binding(orderId);
      const { changeId } = await expectStatus(ask(orderId), 201);
      const revision = await expectStatus(propose(orderId, { changeId, deltaMinor: 300, portions: 12 }), 201);
      expect(revision).toEqual({ revisionId: expect.any(String), version: 2, state: 'proposed', currency: 'USD', deltaMinor: 300, totalMinor: 2920,
        deadlineAt: new Date((await windowStart(orderId)).getTime() + 5 * MIN).toISOString() });
      const view = await review(orderId, revision);
      expect(view).toMatchObject({
        revisionId: revision.revisionId, version: 2, baseVersion: 1, changeId, state: 'proposed', deltaMinor: 300, awaiting: ['customer', 'maker'],
        labels: { current: { en: 'Current', ar: 'الحالي' }, proposed: { en: 'Proposed', ar: 'المقترح' } },
        current: { portions: 8, description: 'Two-layer cake', totals: { productMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 500, taxMinor: 0, totalMinor: 2620 }, delivery: { address } },
        proposed: { portions: 12, description: 'Two-layer cake', totals: { productMinor: 2283, serviceFeeMinor: 137, deliveryMinor: 500, taxMinor: 0, totalMinor: 2920 }, delivery: { address } },
      });
      expect(view.current.lines).toEqual([expect.objectContaining({ title: 'Cake (dated)', optionKey: 'cake', quantity: 1, unitPriceMinor: 2000, allergensDeclared: expect.arrayContaining(['egg']) })]);
      expect(view.changes).toEqual(['lines', 'portions', 'productMinor', 'serviceFeeMinor', 'totalMinor']);
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE event_key = $1`, `order.change_proposed:${revision.revisionId}`))
        .toEqual([{ recipient_id: P.buyer1, payload: { orderId, revisionId: revision.revisionId, version: 2 } }]);
      expect(await binding(orderId)).toEqual(before);
    });

    it('takes a positive, a zero and a negative difference, and recomputes every part itself', async () => {
      const { orderId } = await deliveryOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      const cases = [
        [{ ...two(), deltaMinor: 2120 }, { productMinor: 4000, serviceFeeMinor: 240, deliveryMinor: 500, taxMinor: 0, totalMinor: 4740 }],
        [{ ...two({ unitPriceMinor: 1000 }), deltaMinor: 0 }, { productMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 500, taxMinor: 0, totalMinor: 2620 }],
        [{ deliveryMinor: 200, deltaMinor: -300 }, { productMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 200, taxMinor: 0, totalMinor: 2320 }],
      ] as const;
      for (const [index, [body, totals]] of cases.entries()) {
        const revision = await expectStatus(propose(orderId, { changeId, expectedVersion: index + 1, ...body }), 201);
        const view = await review(orderId, revision);
        expect([view.deltaMinor, view.proposed.totals]).toEqual([body.deltaMinor, totals]);
      }
    });

    it('refuses a difference that is not what the terms cost, and says which are possible', async () => {
      const { orderId } = await datedOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      const bad = (body: Row, status: number, code: string) => refused(propose(orderId, { changeId, ...body }), status, code);
      expect(await bad({ ...two({ unitPriceMinor: 2000 }), deltaMinor: 2000 }, 422, 'delta_mismatch')).toMatchObject({ computedDeltaMinor: 2120 });
      // Two cakes: each cent on the unit price is two cents of product, so 2119 cannot be reached.
      const { nearestMinor } = await bad({ ...two(), deltaMinor: 2119 }, 422, 'delta_not_reachable');
      expect(nearestMinor).toEqual([2118, 2120]);
      await bad({ deltaMinor: 0 }, 422, 'nothing_changed');
      await bad({ deltaMinor: -2120 }, 422, 'delta_not_reachable'); // something must still be sold
      await bad({ lines: [], deltaMinor: 0 }, 422, 'invalid_request');
      await bad({ ...two(), deltaMinor: 2120, serviceFeeMinor: 0 }, 422, 'invalid_request');
      await bad({ ...two(), deltaMinor: 2120, totalMinor: 4240 }, 422, 'invalid_request');
      await bad({ ...two(), deltaMinor: 2120.5 }, 422, 'invalid_request');
      await bad({ deliveryMinor: 100, deltaMinor: 100 }, 422, 'pickup_has_no_delivery');
      await bad({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }, { listingVersionId: cake, optionKey: 'nut-cake', quantity: 1 }], deltaMinor: 0 }, 422, 'duplicate_line');
      await bad({ lines: [{ listingVersionId: cake, optionKey: 'giant', quantity: 1 }], deltaMinor: 100 }, 409, 'option_unavailable');
      await bad({ lines: [{ listingVersionId: C.versions.ghorayeba, optionKey: 'cake', quantity: 1 }], deltaMinor: 100 }, 422, 'listing_not_found');
      await bad({ lines: [{ listingVersionId: C.versions.brownies, optionKey: 'cake', quantity: 1 }], deltaMinor: 100 }, 409, 'listing_version_changed');
      await bad({ deltaMinor: 300, description: 'Call 410-555-0123' }, 422, 'contact_not_allowed');
      await bad({ deltaMinor: 300, description: '\u200d' }, 422, 'invalid_text');
      expect(await revisions(orderId)).toEqual([]);
    });

    it('names every new allergen and disclosure apart from the rest', async () => {
      const { orderId } = await datedOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      const swapped = await expectStatus(propose(orderId, { changeId, deltaMinor: 0, lines: [{ listingVersionId: cake, optionKey: 'nut-cake', quantity: 1, unitPriceMinor: 2000, addedAllergens: ['Pistachio'] }] }), 201);
      const view = await review(orderId, swapped);
      expect(view.attention).toEqual({
        required: true,
        newAllergens: [{ title: 'Cake (dated)', names: ['cashew', 'pistachio'] }], newCrossContact: [{ title: 'Cake (dated)', names: ['peanut'] }],
        newIngredients: [{ title: 'Cake (dated)', names: ['cashew'] }], changedItems: [{ title: 'Cake (dated)', optionLabel: 'Nut cake (synthetic)' }],
      });
      const plain = await expectStatus(propose(orderId, { changeId, expectedVersion: 2, ...two(), deltaMinor: 2120 }), 201);
      expect((await review(orderId, plain)).attention).toEqual({ required: false, newAllergens: [], newCrossContact: [], newIngredients: [], changedItems: [] });
      for (const name of ['pea\u200bnut', 'pea\u202enut', '\u2800']) {
        await refused(propose(orderId, { changeId, expectedVersion: 3, deltaMinor: 100, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, addedAllergens: [name] }] }), 422, 'invalid_request');
      }
    });

    it('names what only the listing declares, not just the variant', async () => {
      const { orderId } = await datedOrder();
      const [{ published_version: sold }] = await rows('SELECT published_version FROM listings WHERE id = $1', C.listings.brownies);
      const next = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)', allergensDeclared: ['egg', 'pistachio'], crossContact: ['sesame', 'mustard'] }), 200);
      await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: next.version, options: [{ optionKey: 'cake', label: 'Cake (synthetic)', priceMinor: 2000,
        ingredients: ['flour', 'eggs'], allergensDeclared: ['egg'], crossContact: ['sesame'], allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['custom'], workUnits: 1 }] }), 200);
      await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
      try {
        const [{ id }] = await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies);
        const view = await review(orderId, await open(orderId, { deltaMinor: 0, lines: [{ listingVersionId: id, optionKey: 'cake', quantity: 1 }] }));
        expect(view.proposed.lines[0]).toMatchObject({ allergensDeclared: ['egg', 'pistachio'], crossContact: ['mustard', 'sesame'] });
        expect(view.attention).toMatchObject({ required: true, newAllergens: [{ names: ['pistachio'] }], newCrossContact: [{ names: ['mustard'] }] });
      } finally { await db.query('UPDATE listings SET published_version = $2 WHERE id = $1', [C.listings.brownies, sold]); }
    });

    it('keeps only a keyed digest of a note and of the terms, so a guess at either cannot be tested', async () => {
      const { orderId } = await deliveryOrder();
      const note = 'Zz-synthetic cashew reaction';
      const noteKey = randomUUID();
      const { changeId } = await expectStatus(ask(orderId, { note }, P.buyer1, noteKey), 201);
      const terms = { expectedVersion: 1, changeId, deltaMinor: 0, address: elsewhere };
      const termsKey = randomUUID();
      await expectStatus(propose(orderId, terms, P.makerA, termsKey), 201);
      for (const [key, body] of [[noteKey, { expectedVersion: 1, note }], [termsKey, terms]] as const) {
        const stored = (await rows('SELECT body_digest FROM commands WHERE idempotency_key = $1', key)).map((r) => r.body_digest);
        const receipt = (sealed: unknown) => digest({ params: { orderId }, body: sealed });
        const text = `order-change:${digest(body)}`;
        expect(stored).toEqual([receipt(createHmac('sha256', sb.deps.config.DEV_TOKEN_SECRET).update(text).digest('hex'))]);
        for (const plain of [body, digest(body), createHash('sha256').update(text).digest('hex')]) expect(stored).not.toContain(receipt(plain));
      }
    });

    it('can never drop an allergen from a product that stays', async () => {
      const { orderId } = await datedOrder({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, addedAllergens: ['Walnut'] }] });
      const revision = await open(orderId);
      const view = await review(orderId, revision);
      expect(view.current.lines[0].allergensDeclared).toContain('walnut');
      expect(view.proposed.lines[0].allergensDeclared).toEqual(view.current.lines[0].allergensDeclared);
    });

    it('makes allergens added for this customer stay when the variant changes', async () => {
      const { orderId } = await datedOrder({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, addedAllergens: ['Walnut'], addedCrossContact: ['Soy'] }] });
      const revision = await open(orderId, { deltaMinor: 0, lines: [{ listingVersionId: cake, optionKey: 'nut-cake', quantity: 1 }] });
      const [line] = (await review(orderId, revision)).proposed.lines;
      expect([line.allergensDeclared, line.crossContact]).toEqual([expect.arrayContaining(['cashew', 'walnut']), expect.arrayContaining(['peanut', 'soy'])]);
    });

    it('keeps the version the customer bought after the maker publishes a newer one', async () => {
      const orderId = await readyOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.maamoul}`, { title: 'Date maamoul box, renamed' }), 200);
      await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/publish`, {}), 200);
      const revision = await expectStatus(propose(orderId, { changeId, deltaMinor: 1908, lines: [{ listingVersionId: C.versions.maamoul, quantity: 2 }] }), 201);
      expect((await review(orderId, revision)).proposed.lines[0]).toMatchObject({ title: 'Date maamoul box', quantity: 2, unitPriceMinor: 1800 });
      // The rest of this suite buys the first version again.
      await db.query('UPDATE listings SET published_version = 1 WHERE id = $1', [C.listings.maamoul]);
      await expectStatus(vote(orderId, revision, P.buyer1, 'reject'), 200);
    });

    it('only stores a new address: the binding terms and the door permission stay as they are', async () => {
      const { orderId } = await deliveryOrder();
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/door-permission`, { expectedVersion: (await orderRow(orderId)).version, allow: true, destinationVersion: 1 }), 200);
      const before = await binding(orderId);
      expect([before.delivery.length, before.door.length]).toEqual([1, 1]);
      const { changeId } = await expectStatus(ask(orderId), 201);
      await refused(propose(orderId, { changeId, deltaMinor: 0, address: { ...elsewhere, postalCode: '10001' } }), 409, 'delivery_unavailable');
      const revision = await expectStatus(propose(orderId, { changeId, deltaMinor: 0, address: elsewhere }), 201);
      const view = await review(orderId, revision);
      expect([view.current.delivery.address, view.proposed.delivery.address, view.changes]).toEqual([address, elsewhere, ['address']]);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
      expect(await binding(orderId)).toEqual(before);
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoffs`), 200))).toMatchObject({ destinationVersion: 1, doorPermission: { usable: true } });
      for (const table of ['audit_events', 'commands', 'notifications', 'jobs', 'outbox']) {
        expect(await rows(`SELECT 1 FROM ${table} t WHERE to_jsonb(t)::text LIKE '%99 Other Road%'`), table).toEqual([]);
      }
    });

    it('never shows the customer the maker\'s own numbers', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      const text = JSON.stringify([await review(orderId, revision), await expectStatus(changes(orderId), 200)]);
      for (const word of ['workUnits', 'stockItemId', 'commission', 'latestPreparationStart', 'termsDigest', 'extraWork']) expect(text).not.toContain(word);
      expect(await review(orderId, revision, P.makerA)).toMatchObject({ extraWorkUnits: 1 });
    });
  });

  describe('two approvals of one version', () => {
    it('needs both, and the maker\'s proposal is not one of them', async () => {
      const { orderId, slotId } = await datedOrder();
      const before = await binding(orderId);
      const revision = await open(orderId);
      expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toEqual({ revisionId: revision.revisionId, version: 2, state: 'awaiting_other' });
      expect(await review(orderId, revision)).toMatchObject({ state: 'proposed', awaiting: ['maker'], votes: { customer: { decision: 'approve' }, maker: null } });
      expect(await states(orderId)).toEqual(['proposed']);
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toEqual({ revisionId: revision.revisionId, version: 2, state: 'settling' });
      expect(await rows('SELECT DISTINCT terms_digest FROM revision_votes WHERE revision_id = $1', revision.revisionId)).toEqual([{ terms_digest: (await revisions(orderId))[0].terms_digest }]);
      expect(await binding(orderId)).toEqual(before);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      const [settling] = await rows('SELECT recipient_id FROM notifications WHERE event_key = $1 AND recipient_id = $2', `order.change_agreed:${revision.revisionId}`, P.buyer1);
      expect(settling).toBeDefined();
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200))).toMatchObject({
        totals: { totalMinor: 2120 }, change: { revisionId: revision.revisionId, version: 2, state: 'settling', deltaMinor: 2120, awaiting: [] } });
    });

    it('activates nothing at a zero difference either', async () => {
      const { orderId } = await datedOrder();
      const before = await binding(orderId);
      const revision = await open(orderId, { deltaMinor: 0, description: 'Two-layer cake with a green ribbon' });
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toMatchObject({ state: 'settling' });
      await drain(sb);
      expect(await binding(orderId)).toEqual(before);
      expect(await extras(orderId)).toEqual([]);
    });

    it('voids earlier votes when the maker edits, also at the same total', async () => {
      const { orderId } = await datedOrder();
      const first = await open(orderId);
      await expectStatus(vote(orderId, first, P.buyer1), 200);
      const second = await expectStatus(propose(orderId, { changeId: first.changeId, expectedVersion: 2, ...two(), deltaMinor: 2120, description: 'Two cakes, one box' }), 201);
      expect(second).toMatchObject({ version: 3, deltaMinor: 2120 });
      expect(await refused(vote(orderId, first, P.makerA), 409, 'revision_changed')).toMatchObject({ currentVersion: 3 });
      expect(await expectStatus(vote(orderId, second, P.makerA), 200)).toMatchObject({ state: 'awaiting_other' });
      expect(await review(orderId, second)).toMatchObject({ votes: { customer: null }, awaiting: ['customer'] });
      expect(await states(orderId)).toEqual(['superseded', 'proposed']);
      const [a, b] = await revisions(orderId);
      expect(a.terms_digest).not.toBe(b.terms_digest);
    });

    it('takes one vote from each side: the same again is the same answer, another is refused', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      const key = randomUUID();
      const first = await expectStatus(vote(orderId, revision, P.buyer1, 'approve', key), 200);
      expect(await expectStatus(vote(orderId, revision, P.buyer1, 'approve', key), 200)).toEqual(first);
      expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toEqual(first);
      await refused(vote(orderId, revision, P.buyer1, 'reject'), 409, 'already_voted');
      await refused(vote(orderId, { ...revision, version: 3 }, P.makerA), 409, 'revision_changed');
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toMatchObject({ state: 'settling' });
      expect(await rows('SELECT party FROM revision_votes WHERE revision_id = $1 ORDER BY party', revision.revisionId)).toEqual([{ party: 'customer' }, { party: 'maker' }]);
    });

    it('ends at a refusal by either side, and a later proposal starts again', async () => {
      const { orderId, slotId } = await datedOrder();
      for (const [index, person] of [P.buyer1, P.makerA].entries()) {
        const { changeId } = await expectStatus(ask(orderId, { expectedVersion: index + 1 }), 201);
        const revision = await expectStatus(propose(orderId, { changeId, expectedVersion: index + 1, ...two(), deltaMinor: 2120 }), 201);
        expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
        expect(await expectStatus(vote(orderId, revision, person, 'reject'), 200)).toMatchObject({ state: 'rejected' });
        expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
        await refused(vote(orderId, revision, person === P.buyer1 ? P.makerA : P.buyer1), 409, 'revision_closed');
      }
      expect(await states(orderId)).toEqual(['rejected', 'rejected']);
    });

    it('allows one agreed change at a time', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      await refused(ask(orderId, { expectedVersion: 2 }), 409, 'change_settling');
      await refused(propose(orderId, { changeId: revision.changeId, expectedVersion: 2, ...two(), deltaMinor: 2120 }), 409, 'change_settling');
      await refused(vote(orderId, revision, P.buyer1, 'reject'), 409, 'already_voted');
      expect(await expectStatus(changes(orderId), 200)).toMatchObject({ canChange: false });
    });

    it('starts the next change from the terms in force once an earlier one is activated', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      // STAND-IN for P03-08, which activates.
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(`UPDATE order_revisions SET state = 'activated', resolved_at = now() WHERE id = $1`, [revision.revisionId]);
        const { rows: [hold] } = await client.query(`UPDATE revision_holds SET state = 'committed', resolved_at = now() WHERE revision_id = $1 RETURNING slot_id, units`, [revision.revisionId]);
        await client.query('UPDATE capacity_slots SET held = held - $2, committed = committed + $2 WHERE id = $1', [hold.slot_id, hold.units]);
        await client.query('COMMIT');
      } finally { client.release(); }
      const { changeId } = await expectStatus(ask(orderId, { expectedVersion: 2 }), 201);
      const next = await expectStatus(propose(orderId, { changeId, expectedVersion: 2, deltaMinor: 2120, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 3 }] }), 201);
      expect(await review(orderId, next)).toMatchObject({ version: 3, current: { totals: { totalMinor: 4240 } }, proposed: { totals: { totalMinor: 6360 } } });
      expect((await extras(orderId)).at(-1)).toMatchObject({ version: 3, units: 1, state: 'held' });
      await expectStatus(vote(orderId, next, P.buyer1, 'reject'), 200);
    });

    it('refuses the last approval when the terms it was compared with have moved', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      const other = await newSlot();
      // STAND-IN for P03-11, which moves an order to another slot.
      await db.query('ALTER TABLE order_schedule_terms DISABLE TRIGGER USER');
      await db.query('UPDATE order_schedule_terms SET slot_id = $2 WHERE seller_order_id = $1', [orderId, other]);
      await db.query('ALTER TABLE order_schedule_terms ENABLE TRIGGER USER');
      await refused(vote(orderId, revision, P.makerA), 409, 'agreement_changed');
      expect(await states(orderId)).toEqual(['proposed']);
    });

    it('has no limit on versions: one is open at a time, and the read is paged', async () => {
      const { orderId, slotId } = await datedOrder();
      let revision = await open(orderId);
      for (let version = 2; version < 26; version += 1) {
        revision = { ...revision, ...(await expectStatus(propose(orderId, { changeId: revision.changeId, expectedVersion: version, ...two(), deltaMinor: 2120 }), 201)) };
      }
      expect((await states(orderId)).filter((state) => state === 'proposed')).toHaveLength(1);
      expect((await extras(orderId)).filter((h) => h.state === 'held')).toHaveLength(1);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      const first = await expectStatus(changes(orderId), 200);
      expect([first.currentVersion, first.revisions.map((r: Row) => r.version)]).toEqual([26, Array.from({ length: 20 }, (_, n) => 26 - n)]);
      expect(first.older.revisions).toBe(7);
      const rest = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/changes?revisionsBefore=7`), 200);
      expect([rest.currentVersion, rest.revisions.map((r: Row) => r.version), rest.older.revisions]).toEqual([26, [6, 5, 4, 3, 2], null]);
      await expectStatus(vote(orderId, revision, P.makerA), 200);
    });
  });

  describe('extra capacity', () => {
    it('reserves only what is added, on top of the order\'s own work', async () => {
      const { orderId, slotId } = await datedOrder();
      const original = await rows(BINDING.slotHolds, orderId);
      const { changeId } = await expectStatus(ask(orderId), 201);
      const line = (over: Row) => ({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, ...over }] });
      const steps: [Row, number][] = [
        [{ ...line({ quantity: 4 }), deltaMinor: 6360 }, 3], // from 1 to 4
        [{ ...line({ quantity: 2 }), deltaMinor: 2120 }, 1], // edited down: two of the three go back
        [{ ...line({ optionKey: 'nut-cake', unitPriceMinor: 2000 }), deltaMinor: 0 }, 1], // another option, twice the work, same price
        [{ ...line({ unitPriceMinor: 1500 }), deltaMinor: -530 }, 0], // cheaper, no more work
      ];
      for (const [index, [body, extra]] of steps.entries()) {
        await expectStatus(propose(orderId, { changeId, expectedVersion: index + 1, ...body }), 201);
        expect(await slotRow(slotId)).toMatchObject({ held: extra, committed: 1 });
      }
      expect(await rows(BINDING.slotHolds, orderId)).toEqual(original);
    });

    it('takes all of it or none, and leaves the open proposal alone when it cannot', async () => {
      const { orderId, slotId } = await datedOrder();
      const revision = await open(orderId);
      const before = [await revisions(orderId), await extras(orderId), await slotRow(slotId)];
      const five = { lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 5 }], deltaMinor: 8480 };
      expect(await refused(propose(orderId, { changeId: revision.changeId, expectedVersion: 2, ...five }), 409, 'slot_full')).toMatchObject({ slotId, remaining: 3 });
      expect([await revisions(orderId), await extras(orderId), await slotRow(slotId)]).toEqual(before);
    });

    it('reserves ready-sale stock by the item, and gives back exactly that', async () => {
      const orderId = await readyOrder();
      const before = await stockRow(STOCK_IDS.maamoul);
      const { changeId } = await expectStatus(ask(orderId), 201);
      const boxes = (quantity: number) => ({ lines: [{ listingVersionId: C.versions.maamoul, quantity }], deltaMinor: 1908 * (quantity - 1) });
      const first = await expectStatus(propose(orderId, { changeId, ...boxes(3) }), 201);
      expect(await stockRow(STOCK_IDS.maamoul)).toEqual({ on_hand: before.on_hand, held: before.held + 2 });
      const second = await expectStatus(propose(orderId, { changeId, expectedVersion: first.version, ...boxes(2) }), 201);
      expect(await stockRow(STOCK_IDS.maamoul)).toEqual({ on_hand: before.on_hand, held: before.held + 1 });
      await expectStatus(vote(orderId, second, P.buyer1, 'reject'), 200);
      expect(await stockRow(STOCK_IDS.maamoul)).toEqual(before);
      expect((await extras(orderId)).map((h) => h.state)).toEqual(['released', 'released']);
      const all = before.on_hand - before.held;
      await db.query('UPDATE stock_items SET on_hand = held + 1 WHERE id = $1', [STOCK_IDS.maamoul]);
      expect(await refused(propose(orderId, { changeId, expectedVersion: 3, ...boxes(3) }), 409, 'insufficient_stock')).toMatchObject({ available: 1 });
      await db.query('UPDATE stock_items SET on_hand = held + $2 WHERE id = $1', [STOCK_IDS.maamoul, all]);
    });

    it('holds once for a proposal sent twice, and refuses its key for other terms', async () => {
      const { orderId, slotId } = await datedOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      const key = randomUUID();
      const body = { changeId, ...two(), deltaMinor: 2120 };
      const [first, again] = await Promise.all([propose(orderId, body, P.makerA, key), propose(orderId, body, P.makerA, key)]);
      expect([first.status, again.status, again.body]).toEqual([201, 201, first.body]);
      expect(await expectStatus(propose(orderId, body, P.makerA, key), 201)).toEqual(first.body);
      await refused(propose(orderId, { ...body, description: 'Other' }, P.makerA, key), 409, 'idempotency_key_reused');
      expect(await extras(orderId)).toEqual([{ version: 2, units: 1, state: 'held', open: false }]);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
    });

    it('and a calendar edit wait for each other and never lock up', async () => {
      const edit = async (limitUnits: number) => {
        const [calendar] = await rows('SELECT version, weekly_hours FROM maker_calendars WHERE maker_id = $1', C.makers.a);
        const weeklyHours = Object.fromEntries(Object.entries(calendar.weekly_hours as Row).map(([d, windows]) => [d, windows.map((w: Row) => ({ ...w, limitUnits }))]));
        return () => call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: calendar.version, weeklyHours });
      };
      const a = await datedOrder();
      const four = { lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 4 }], deltaMinor: 6360 };
      const { changeId } = await expectStatus(ask(a.orderId), 201);
      const [held, below] = await behind({ table: 'capacity_slots', id: a.slotId }, [() => propose(a.orderId, { changeId, ...four }), await edit(3)]);
      expect([held.status, below.status, below.body.error?.code]).toEqual([201, 409, 'below_commitments']);
      expect(await slotRow(a.slotId)).toMatchObject({ limit_units: 4, held: 3, committed: 1 });
      await expectStatus(vote(a.orderId, held.body, P.buyer1, 'reject'), 200);
    });

    it('gives the last unit to one of two orders', async () => {
      const slotId = await newSlot();
      const [a, b] = [await datedOrder({}, P.buyer1, slotId), await datedOrder({}, P.buyer2, slotId)];
      await db.query('UPDATE capacity_slots SET limit_units = 3 WHERE id = $1', [slotId]); // two sold, one left
      const change = async (orderId: string, person: string) => (await expectStatus(ask(orderId, {}, person), 201)).changeId;
      const [first, second] = [await change(a.orderId, P.buyer1), await change(b.orderId, P.buyer2)];
      const [won, lost] = await behind({ table: 'capacity_slots', id: slotId }, [
        () => propose(a.orderId, { changeId: first, ...two(), deltaMinor: 2120 }), () => propose(b.orderId, { changeId: second, ...two(), deltaMinor: 2120 })]);
      expect([won.status, lost.status, lost.body.error.code]).toEqual([201, 409, 'slot_full']);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 2 });
      // Once the winner lets go, the other can have it.
      await expectStatus(vote(a.orderId, won.body, P.buyer1, 'reject'), 200);
      await expectStatus(propose(b.orderId, { changeId: second, ...two(), deltaMinor: 2120 }), 201);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 2 });
    });

    it('counts against a calendar edit that would drop it', async () => {
      const { orderId, slotId } = await datedOrder();
      await open(orderId, { lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 4 }], deltaMinor: 6360 });
      const [calendar] = await rows('SELECT version, weekly_hours FROM maker_calendars WHERE maker_id = $1', C.makers.a);
      const smaller = Object.fromEntries(Object.entries(calendar.weekly_hours as Row).map(([d, windows]) => [d, windows.map((w: Row) => ({ ...w, limitUnits: 2 }))]));
      const error = await refused(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: calendar.version, weeklyHours: smaller }), 409, 'below_commitments');
      expect(error.slots).toContainEqual(expect.objectContaining({ id: slotId, held: 3, committed: 1, requestedLimit: 2 }));
    });

    it('adds work after orders for the slot have closed and after preparation had to start, within its real capacity', async () => {
      const { orderId, slotId } = await datedOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      const [{ cutoff_at: cutoff, latest }] = await rows(`SELECT cutoff_at, snapshot->>'latestPreparationStart' AS latest FROM order_schedule_terms WHERE seller_order_id = $1`, orderId);
      expect(cutoff.getTime()).toBeLessThan(Date.parse(latest));
      for (const [index, moment] of [cutoff, new Date(latest)].entries()) {
        at(moment);
        await refused(propose(orderId, { changeId, expectedVersion: index + 1, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 5 }], deltaMinor: 8480 }), 409, 'slot_full');
        const revision = await expectStatus(propose(orderId, { changeId, expectedVersion: index + 1, ...two(), deltaMinor: 2120 }), 201);
        expect(revision.deadlineAt).toBe(new Date((await windowStart(orderId)).getTime() + 5 * MIN).toISOString());
        expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      }
      const revision = (await expectStatus(changes(orderId), 200)).revisions[0];
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
    });
  });

  describe('when nobody answers', () => {
    it('can be answered until 5 minutes after the agreed window starts, to the millisecond, and then ends once', async () => {
      const { orderId, slotId } = await datedOrder();
      const start = (await windowStart(orderId)).getTime();
      at(start - HOUR);
      const revision = await open(orderId);
      expect(revision.deadlineAt).toBe(new Date(start + 5 * MIN).toISOString());
      at(start); // the window starts with the proposal open
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      at(start + 5 * MIN - 1);
      await drain(sb);
      expect(await states(orderId)).toEqual(['proposed']);
      expect(await slotRow(slotId)).toMatchObject({ held: 1 });
      at(start + 5 * MIN);
      await refused(vote(orderId, revision, P.makerA), 409, 'revision_expired'); // before any timer has run
      expect(await review(orderId, revision)).toMatchObject({ state: 'expired', awaiting: [] });
      await drain(sb);
      expect(await states(orderId)).toEqual(['expired']);
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
      expect((await rows('SELECT recipient_id FROM notifications WHERE event_key = $1', `order.change_expired:${revision.revisionId}`)).map((r) => r.recipient_id).sort()).toEqual([P.makerA, P.buyer1].sort());
      await db.query(`UPDATE jobs SET status = 'ready', due_at = $2 WHERE operation_key = $1`, [`order.change_expiry:${revision.revisionId}`, sb.clock.now()]);
      await drain(sb); // the same timer again
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
      expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed' });
    });

    it('accepts the last approval in the last millisecond', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      at(Date.parse(revision.deadlineAt) - 1);
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
    });

    it('gives a proposal made around or inside the window its 5 minutes', async () => {
      const { orderId } = await datedOrder();
      const start = (await windowStart(orderId)).getTime();
      const { changeId } = await expectStatus(ask(orderId), 201);
      const offers = [[start - 1, start + 5 * MIN], [start, start + 5 * MIN], [start + 1, start + 5 * MIN + 1], [start + 30 * MIN, start + 35 * MIN]];
      for (const [index, [moment, until]] of offers.entries()) {
        at(moment);
        const revision = await expectStatus(propose(orderId, { changeId, expectedVersion: index + 1, ...two(), deltaMinor: 2120 }), 201);
        expect(revision.deadlineAt).toBe(new Date(until).toISOString());
      }
      const last = (await expectStatus(changes(orderId), 200)).revisions[0];
      at(start + 35 * MIN);
      await refused(vote(orderId, last, P.buyer1), 409, 'revision_expired');
      // Afterwards the customer can still ask again, and the maker can still answer with a new proposal.
      expect(await expectStatus(changes(orderId), 200)).toMatchObject({ canChange: true });
      const again = await expectStatus(ask(orderId, { expectedVersion: 5 }), 201);
      const next = await expectStatus(propose(orderId, { changeId: again.changeId, expectedVersion: 5, ...two(), deltaMinor: 2120 }), 201);
      expect(next.deadlineAt).toBe(new Date(start + 40 * MIN).toISOString());
      await drain(sb);
      expect((await states(orderId)).at(-1)).toBe('proposed');
    });

    it('gives a ready order, which has no agreed window, the maker\'s 30 minutes, to the millisecond, and then gives its stock back', async () => {
      const orderId = await readyOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      const terms = { lines: [{ listingVersionId: C.versions.maamoul, quantity: 2 }], deltaMinor: 1908 };
      const held = async () => (await rows(`SELECT coalesce(sum(units), 0)::int AS units FROM revision_holds WHERE seller_order_id = $1 AND state = 'held'`, orderId))[0].units;
      const revision = await expectStatus(propose(orderId, { changeId, ...terms }), 201);
      expect(revision.deadlineAt).toBe(new Date(sb.clock.now().getTime() + 30 * MIN).toISOString());
      expect((await review(orderId, revision)).extras).toEqual({ needed: true, held: true, heldUntil: revision.deadlineAt });
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      sb.clock.advance(30 * MIN - 1);
      await drain(sb);
      expect([await states(orderId), await held()]).toEqual([['proposed'], 1]);
      sb.clock.advance(1);
      await refused(vote(orderId, revision, P.makerA), 409, 'revision_expired');
      await drain(sb);
      expect([await states(orderId), await held()]).toEqual([['expired'], 0]);
      const again = await expectStatus(propose(orderId, { changeId, expectedVersion: 2, ...terms }), 201);
      await expectStatus(vote(orderId, again, P.buyer1), 200);
      sb.clock.advance(30 * MIN - 1);
      expect(await expectStatus(vote(orderId, again, P.makerA), 200)).toMatchObject({ state: 'settling' });
    });

    it('never lets a timer release an agreed change, however late the money is', async () => {
      const { orderId, slotId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      sb.fake.scriptCharges('processing');
      await drain(sb); // sent, and the bank has not answered (P03-07)
      for (const wait of [15 * MIN, 24 * HOUR, Date.parse(revision.deadlineAt) - sb.clock.now().getTime()]) {
        sb.clock.advance(wait);
        await db.query(`UPDATE jobs SET status = 'ready', due_at = $2 WHERE operation_key = ANY($1)`, [['expiry', 'extras_release'].map((k) => `order.change_${k}:${revision.revisionId}`), sb.clock.now()]);
        await drain(sb);
        expect(await states(orderId)).toEqual(['settling']);
        expect(await extras(orderId)).toEqual([{ version: 2, units: 1, state: 'held', open: true }]);
        expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      }
    });

    it('carries on after a restart between the two approvals', async () => {
      const { orderId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      const old = sb;
      sb = await createSandbox({ pool: db, clock: old.clock, fake: old.fake });
      try {
        await drain(sb);
        expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toMatchObject({ state: 'settling' });
        expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toMatchObject({ state: 'settling' });
      } finally { await sb.app.close(); sb = old; }
    });
  });

  describe('extras nobody has agreed to within 2 hours', () => {
    /** An open proposal for one more unit, approved by the customer, whose 2 hours have passed. */
    async function released(slot?: string, person: string = P.buyer1) {
      const made = await datedOrder({}, person, slot);
      const { changeId } = await expectStatus(ask(made.orderId, {}, person), 201);
      const revision = await expectStatus(propose(made.orderId, { changeId, ...two(), deltaMinor: 2120 }), 201);
      await expectStatus(vote(made.orderId, revision, person), 200);
      return { ...made, revision, person };
    }

    it('are released once at 2 hours while the proposal stays open, and reserved again by the last approval', async () => {
      const { orderId, slotId, revision } = await released();
      const heldUntil = new Date(sb.clock.now().getTime() + 2 * HOUR).toISOString();
      for (const person of [P.buyer1, P.makerA]) expect((await review(orderId, revision, person)).extras).toEqual({ needed: true, held: true, heldUntil });
      sb.clock.advance(2 * HOUR - 1);
      await drain(sb);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      sb.clock.advance(1);
      await drain(sb);
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
      await db.query(`UPDATE jobs SET status = 'ready', due_at = $2 WHERE operation_key = $1`, [`order.change_extras_release:${revision.revisionId}`, sb.clock.now()]);
      await drain(sb);
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
      expect(await review(orderId, revision)).toMatchObject({ state: 'proposed', awaiting: ['maker'], extras: { needed: true, held: false, heldUntil: null } });
      const before = await binding(orderId);
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      expect(await extras(orderId)).toEqual([{ version: 2, units: 1, state: 'held', open: true }]);
      expect((await review(orderId, revision)).extras).toEqual({ needed: true, held: true, heldUntil: null });
      await drain(sb); // the difference is paid within its own 5 minutes (P03-07); after that no timer touches the extras
      sb.clock.advance(48 * HOUR);
      await drain(sb);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      expect(await binding(orderId)).toEqual(before);
    });

    it('are not released early by hand: a timer that runs too soon waits', async () => {
      const { slotId, revision } = await released();
      sb.clock.advance(2 * HOUR - 1);
      await db.query('UPDATE jobs SET due_at = $2 WHERE operation_key = $1', [`order.change_extras_release:${revision.revisionId}`, sb.clock.now()]);
      await drain(sb);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      sb.clock.advance(1);
      await drain(sb);
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
    });

    it('refuse the last approval when they are gone: no vote, no change, and it can succeed later', async () => {
      const { orderId, slotId, revision } = await released();
      sb.clock.advance(2 * HOUR);
      await drain(sb);
      const before = await binding(orderId);
      await db.query('UPDATE capacity_slots SET limit_units = 1 WHERE id = $1', [slotId]);
      const error = await refused(vote(orderId, revision, P.makerA), 409, 'extras_unavailable');
      expect(error).toEqual({ code: 'extras_unavailable', messageKey: 'errors.extras_unavailable' }); // the maker's capacity is not named
      expect(await rows('SELECT party FROM revision_votes WHERE revision_id = $1', revision.revisionId)).toEqual([{ party: 'customer' }]);
      expect([await states(orderId), await slotRow(slotId)]).toEqual([['proposed'], { limit_units: 1, held: 0, committed: 1 }]);
      expect(await binding(orderId)).toEqual(before);
      await db.query('UPDATE capacity_slots SET limit_units = 4 WHERE id = $1', [slotId]);
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
    });

    it('refuse the order whose rival took them first', async () => {
      const slotId = await newSlot();
      const [a, b] = [await released(slotId), await released(slotId, P.buyer2)];
      sb.clock.advance(2 * HOUR);
      await drain(sb);
      await db.query('UPDATE capacity_slots SET limit_units = 3 WHERE id = $1', [slotId]); // two sold, one free
      const [won, lost] = await behind({ table: 'capacity_slots', id: slotId }, [() => vote(a.orderId, a.revision, P.makerA), () => vote(b.orderId, b.revision, P.makerA)]);
      expect([won.body.state, lost.status, lost.body.error.code]).toEqual(['settling', 409, 'extras_unavailable']);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 2 });
      expect([await states(a.orderId), await states(b.orderId)]).toEqual([['settling'], ['proposed']]);
    });

    it('and the release timer: whichever is first decides, and the units are held once', async () => {
      const a = await released();
      sb.clock.advance(2 * HOUR);
      const [approved] = await behind<any>(onOrder(a.orderId), [() => vote(a.orderId, a.revision, P.makerA), () => drain(sb)]);
      expect(approved.body.state).toBe('settling');
      expect(await slotRow(a.slotId)).toMatchObject({ held: 1, committed: 1 });
      const b = await released();
      sb.clock.advance(2 * HOUR);
      const [, late] = await behind<any>(onOrder(b.orderId), [() => drain(sb), () => vote(b.orderId, b.revision, P.makerA)]);
      expect(late.body.state).toBe('settling');
      expect(await slotRow(b.slotId)).toMatchObject({ held: 1, committed: 1 });
      expect(await extras(b.orderId)).toEqual([{ version: 2, units: 1, state: 'held', open: true }]);
    });

    it('stay released when the proposal is refused, edited down or closed, and an edit holds its own', async () => {
      const { orderId, slotId, revision } = await released();
      sb.clock.advance(2 * HOUR);
      await drain(sb);
      const { changeId } = await expectStatus(ask(orderId, { expectedVersion: 2 }), 201);
      const next = await expectStatus(propose(orderId, { changeId, expectedVersion: 2, ...two(), deltaMinor: 2120 }), 201);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      sb.clock.advance(2 * HOUR);
      await drain(sb);
      await expectStatus(vote(orderId, next, P.buyer1, 'reject'), 200);
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
      expect(await states(orderId)).toEqual(['superseded', 'rejected']);
      expect(revision.version).toBe(2);
    });

    it('the time spent waiting for the slot counts towards the deadline', async () => {
      const { orderId, slotId, revision } = await released();
      sb.clock.advance(2 * HOUR);
      await drain(sb);
      at(Date.parse(revision.deadlineAt) - 1);
      const [late] = await behind({ table: 'capacity_slots', id: slotId }, [() => vote(orderId, revision, P.makerA)], () => sb.clock.advance(1));
      expect([late.status, late.body.error?.code]).toEqual([409, 'revision_expired']);
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
    });
  });

  describe('which orders can change', () => {
    it('refuses an order that is not paid and confirmed', async () => {
      const orderId = await paidQuote(await newSlot()); // still in its buffer
      await refused(ask(orderId), 409, 'change_not_available');
      await refused(ask(orderId, {}, P.makerA), 404, 'order_not_found'); // the maker has not been told of it
      await releaseToMaker(sb);
      for (const person of [P.buyer1, P.makerA]) expect(await refused(ask(orderId, {}, person), 409, 'change_not_available')).toMatchObject({ status: 'maker_pending' });
      expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
      await refused(ask(orderId), 409, 'change_not_available'); // payment not verified
      await drain(sb);
      await expectStatus(ask(orderId), 201);
    });

    it.each(['declined', 'expired', 'canceled'] as const)('refuses a %s order', async (status) => {
      const orderId = await paidQuote(await newSlot());
      if (status === 'canceled') await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: 1 }), 200);
      else {
        await releaseToMaker(sb);
        if (status === 'declined') await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/decline`, { expectedVersion: (await orderRow(orderId)).version, reason: 'Oven broken' }), 200);
        else { sb.clock.advance(3 * HOUR); await drain(sb); }
      }
      expect(await orderRow(orderId)).toMatchObject({ status });
      await refused(ask(orderId), 409, 'change_not_available');
    });

    const command = async (orderId: string, path: string, person: string, body: Row = {}) =>
      call(person, 'POST', `/v1/orders/${orderId}/${path}`, { expectedVersion: (await orderRow(orderId)).version, ...body });
    const both = async (orderId: string) => {
      for (const person of [P.buyer1, P.makerA]) await expectStatus(call(person, 'POST', `/v1/orders/${orderId}/handoffs/confirm`, {}), 200);
    };

    it.each([
      ['Start Delivery', async (orderId: string) => { await expectStatus(command(orderId, 'start-delivery', P.makerA), 200); }, 'confirmed'],
      ['a customer cancellation', async (orderId: string) => { await expectStatus(command(orderId, 'cancel', P.buyer1), 200); }, 'canceled'],
    ] as const)('closes an open proposal at %s and refuses any other', async (_name, act, status) => {
      const { orderId, slotId } = await deliveryOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      await act(orderId);
      expect(await orderRow(orderId)).toMatchObject({ status, total_minor: 2620 });
      expect(await states(orderId)).toEqual(['canceled']);
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
      await refused(vote(orderId, revision, P.makerA), 409, 'revision_closed');
      await refused(ask(orderId, { expectedVersion: 2 }), 409, 'change_not_available');
      await refused(propose(orderId, { changeId: revision.changeId, expectedVersion: 2, ...two(), deltaMinor: 2120 }), 409, 'change_not_available');
    });

    it('records a proposal whose time had passed as expired, whatever closes it before the timer', async () => {
      const replaced = await datedOrder();
      const first = await open(replaced.orderId);
      at(Date.parse(first.deadlineAt));
      await expectStatus(propose(replaced.orderId, { changeId: first.changeId, expectedVersion: 2, ...two(), deltaMinor: 2120 }), 201);
      expect(await states(replaced.orderId)).toEqual(['expired', 'proposed']);
      expect(await slotRow(replaced.slotId)).toMatchObject({ held: 1, committed: 1 });
      const orderId = await readyOrder();
      const late = await open(orderId, { lines: [{ listingVersionId: C.versions.maamoul, quantity: 2 }], deltaMinor: 1908 });
      at(Date.parse(late.deadlineAt));
      await expectStatus(command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition: 'return_to_stock' }), 200);
      expect(await states(orderId)).toEqual(['expired']);
      expect((await rows(`SELECT after->>'state' AS state FROM audit_events WHERE action = 'order.change_closed' AND subject_id = $1`, late.revisionId))).toEqual([{ state: 'expired' }]);
    });

    it('closes an open proposal at handoff, and from the first side\'s confirmation accepts no approval', async () => {
      const orderId = await readyOrder();
      const before = await stockRow(STOCK_IDS.maamoul);
      const revision = await open(orderId, { lines: [{ listingVersionId: C.versions.maamoul, quantity: 2 }], deltaMinor: 1908 });
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/handoffs/confirm`, {}), 200);
      await refused(vote(orderId, revision, P.makerA), 409, 'change_not_available');
      await refused(ask(orderId, { expectedVersion: 2 }), 409, 'change_not_available');
      await both(orderId);
      expect(await orderRow(orderId)).toMatchObject({ status: 'completed' });
      expect(await states(orderId)).toEqual(['canceled']);
      expect(await stockRow(STOCK_IDS.maamoul)).toEqual(before);
    });

    it('closes an open proposal when the maker cancels, and returns the original stock as before', async () => {
      const orderId = await readyOrder();
      const before = await stockRow(STOCK_IDS.maamoul);
      await open(orderId, { lines: [{ listingVersionId: C.versions.maamoul, quantity: 3 }], deltaMinor: 3816 });
      await expectStatus(command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition: 'return_to_stock' }), 200);
      expect(await states(orderId)).toEqual(['canceled']);
      expect(await stockRow(STOCK_IDS.maamoul)).toEqual({ on_hand: before.on_hand + 1, held: before.held });
    });

    it('leaves an agreed change and its extra work alone when the order is canceled, for its settlement to resolve', async () => {
      const { orderId, slotId } = await deliveryOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      expect(await states(orderId)).toEqual(['settling']);
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
    });

    it('refuses more work from a maker who may not sell now, and still allows less', async () => {
      const { orderId } = await datedOrder();
      const { changeId } = await expectStatus(ask(orderId), 201);
      await db.query(`UPDATE makers SET status = 'restricted' WHERE id = $1`, [C.makers.a]);
      try {
        await refused(propose(orderId, { changeId, ...two(), deltaMinor: 2120 }), 409, 'maker_unavailable');
        await expectStatus(propose(orderId, { changeId, deltaMinor: -106 }), 201);
      } finally { await db.query(`UPDATE makers SET status = 'active' WHERE id = $1`, [C.makers.a]); }
    });

    it('refuses the last approval of more work once the maker may no longer sell', async () => {
      const { orderId, slotId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      await db.query(`UPDATE makers SET status = 'restricted' WHERE id = $1`, [C.makers.a]);
      try {
        await refused(vote(orderId, revision, P.makerA), 409, 'maker_unavailable');
        expect(await states(orderId)).toEqual(['proposed']);
      } finally { await db.query(`UPDATE makers SET status = 'active' WHERE id = $1`, [C.makers.a]); }
      expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
    });

    describe('the last approval sells only what could be proposed now', () => {
      const nut = { listingVersionId: '', optionKey: 'nut-cake', quantity: 1 };
      const twoCakes = { lines: [{ listingVersionId: '', optionKey: 'cake', quantity: 2 }] };
      const status = (table: 'makers' | 'listings', id: string, value: string) => db.query(`UPDATE ${table} SET status = $2 WHERE id = $1`, [id, value]);
      const restricted = async () => { await status('makers', C.makers.a, 'restricted'); return () => status('makers', C.makers.a, 'active'); };
      const market = (state: string) => db.query('UPDATE markets SET state = $2 WHERE id = $1', [MARKET, state]);
      const marketPaused = async () => { await market('paused'); return () => market('active'); };
      const paused = async () => { await status('listings', C.listings.brownies, 'paused'); return () => status('listings', C.listings.brownies, 'active'); };
      /** A newer version with another allergen, published through the maker's own routes. */
      const republished = async () => {
        const [{ published_version: sold }] = await rows('SELECT published_version FROM listings WHERE id = $1', C.listings.brownies);
        const next = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)', allergensDeclared: ['egg', 'hazelnut'] }), 200);
        await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: next.version, options: ['cake', 'nut-cake'].map((optionKey) => ({
          optionKey, label: 'Cake (synthetic)', priceMinor: 2000, ingredients: ['flour', 'eggs', 'hazelnut'], allergensDeclared: ['egg', 'hazelnut'], crossContact: ['sesame'],
          allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['custom'], workUnits: 1 })) }), 200);
        await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
        return () => db.query('UPDATE listings SET published_version = $2 WHERE id = $1', [C.listings.brownies, sold]);
      };
      /** Delivery is still offered, but not to the address, or not for the cake. */
      const delivers = (over: Row = {}) => call(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies, C.listings.maamoul], postalCodes: ['21236', '21128'], feeMinor: 450, etaMinutes: 45, ...over });
      const delivering = (over: Row) => async () => { await expectStatus(delivers(over), 200); return () => expectStatus(delivers(), 200); };

      /** Proposed and approved by the maker; then something changes, and the customer approves. */
      async function lastApproval(orderId: string, body: Row, change: () => Promise<() => Promise<unknown>>) {
        const revision = await open(orderId, body);
        expect(await rows('SELECT id FROM revision_holds WHERE revision_id = $1', revision.revisionId)).toEqual([]); // nothing is held, so nothing else would notice
        await expectStatus(vote(orderId, revision, P.makerA), 200);
        const before = await binding(orderId);
        const undo = await change();
        let answer: Reply;
        try { answer = await vote(orderId, revision, P.buyer1); } finally { await undo(); }
        expect(await binding(orderId)).toEqual(before);
        return { revision, answer };
      }
      async function refusedThenAgreed(orderId: string, body: Row, change: () => Promise<() => Promise<unknown>>, code: string) {
        const { revision, answer } = await lastApproval(orderId, body, change);
        expect([answer.status, answer.body.error?.code]).toEqual([409, code]);
        expect(await rows('SELECT party FROM revision_votes WHERE revision_id = $1', revision.revisionId)).toEqual([{ party: 'maker' }]);
        expect(await states(orderId)).toEqual(['proposed']);
        expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toMatchObject({ state: 'settling' }); // once it can be sold again
      }
      const swap = () => ({ lines: [{ ...nut, listingVersionId: cake }], deltaMinor: 0 });
      const cakes = () => ({ lines: twoCakes.lines.map((line) => ({ ...line, listingVersionId: cake })) });

      it.each([
        // P03-FIX-4: the customer, who approves last here, is not told that it is about the maker.
        ['the maker is restricted', restricted, 'change_not_available'],
        ['the market is paused', marketPaused, 'change_not_available'],
        ['the listing is paused', paused, 'listing_unavailable'],
        ['the listing is published again with other allergens', republished, 'listing_version_changed'],
      ] as const)('not a swap for equal work once %s', async (_when, change, code) => {
        const { orderId } = await datedOrder(cakes());
        await refusedThenAgreed(orderId, swap(), change, code);
      });

      it('not a new address once the maker is restricted, or no longer delivers there', async () => {
        for (const [change, code] of [[restricted, 'change_not_available'], [delivering({ postalCodes: ['21128'] }), 'delivery_unavailable']] as const) {
          const { orderId } = await deliveryOrder();
          await refusedThenAgreed(orderId, { deltaMinor: 0, address: elsewhere }, change, code);
        }
      });

      it('not a new product on a delivery once the maker no longer delivers it', async () => {
        const slotId = await newSlot();
        const orderId = await paidQuote(slotId, { ...cakes(), handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '21236' });
        await confirm(orderId);
        await refusedThenAgreed(orderId, swap(), delivering({ listingIds: [C.listings.maamoul] }), 'delivery_unavailable');
      });

      it('but what the customer already bought is not checked again', async () => {
        for (const change of [paused, republished, restricted, delivering({ enabled: false, listingIds: [], postalCodes: [] })]) {
          const { orderId } = await deliveryOrder();
          const { answer } = await lastApproval(orderId, { deltaMinor: -106 }, change);
          expect([answer.status, answer.body.state], JSON.stringify(answer.body)).toEqual([200, 'settling']);
        }
      });

      // P03-FIX-4: Abdulrahman Ibrahim's decision 8 of 2026-12-24 replaced "a restricted maker may". The rest is in change-restrictions.test.ts.
      it('and a higher price alone is asked about too: a restricted maker may not propose it, nor may both agree on it', async () => {
        const { orderId } = await datedOrder();
        const { changeId } = await expectStatus(ask(orderId), 201);
        const undo = await restricted();
        try { await refused(propose(orderId, { changeId, deltaMinor: 212 }), 409, 'maker_restricted'); } finally { await undo(); }
        const again = await datedOrder();
        await refusedThenAgreed(again.orderId, { deltaMinor: 212 }, restricted, 'change_not_available');
      });

      it('but not more of a product already in the order after its maker paused it, while there is room', async () => {
        const { orderId, slotId } = await datedOrder();
        const { changeId } = await expectStatus(ask(orderId), 201);
        const undo = await paused();
        try {
          await refused(propose(orderId, { changeId, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 5 }], deltaMinor: 8480 }), 409, 'slot_full');
          const revision = await expectStatus(propose(orderId, { changeId, ...two(), deltaMinor: 2120 }), 201);
          await expectStatus(vote(orderId, revision, P.makerA), 200);
          expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toMatchObject({ state: 'settling' });
        } finally { await undo(); }
        expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      });

      it('and the time spent waiting for the listing counts towards the deadline', async () => {
        const { orderId } = await datedOrder(cakes());
        const revision = await open(orderId, swap());
        await expectStatus(vote(orderId, revision, P.makerA), 200);
        at(Date.parse(revision.deadlineAt) - 1);
        const [late] = await behind({ table: 'listings', id: C.listings.brownies }, [() => vote(orderId, revision, P.buyer1)], () => sb.clock.advance(1));
        expect([late.status, late.body.error?.code]).toEqual([409, 'revision_expired']);
      });

      it('looks the new address up before it locks the order, and only for a party', async () => {
        const home = { latitude: 39.37, longitude: -76.46 };
        const free: boolean[] = [];
        let door = home;
        const { orderId } = await deliveryOrder();
        (sb.deps as CoverageDeps).addressLocator = { locate: async () => {
          free.push(await db.query('SELECT 1 FROM seller_orders WHERE id = $1 FOR UPDATE NOWAIT', [orderId]).then(() => true, () => false));
          return door;
        } };
        const zone = (values: unknown[]) => db.query(`INSERT INTO delivery_zones (maker_id, market_id, revision, dispatch_latitude, dispatch_longitude, boundary_policy, actor_id, created_at, diameter, diameter_unit)
          SELECT $1, $2, COALESCE(max(revision), 0) + 1, $3, $4, 'inclusive', $5, $6, 10, 'mi' FROM delivery_zones WHERE maker_id = $1`, values);
        await zone([C.makers.a, MARKET, home.latitude, home.longitude, P.makerA, sb.clock.now()]);
        try {
          const revision = await open(orderId, { deltaMinor: 0, address: elsewhere });
          expect(free.splice(0)).toEqual([true]);
          await expectStatus(vote(orderId, revision, P.makerA), 200);
          expect(free.splice(0)).toEqual([true]);
          await refused(vote(orderId, revision, P.buyer2), 404, 'order_not_found');
          expect(free).toEqual([]);
          door = { latitude: 40.37, longitude: -76.46 }; // about 70 miles away
          expect(await refused(vote(orderId, revision, P.buyer1), 409, 'delivery_unavailable')).toMatchObject({ reason: 'outside_circle' });
          door = home;
          expect(await expectStatus(vote(orderId, revision, P.buyer1), 200)).toMatchObject({ state: 'settling' });
          expect(free).toEqual([true, true]);
        } finally {
          delete (sb.deps as CoverageDeps).addressLocator;
          await db.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1 AND superseded_at IS NULL', [C.makers.a, sb.clock.now()]);
        }
      });

      it('and it waits for a pause already on its way', async () => {
        const { orderId } = await datedOrder(cakes());
        const revision = await open(orderId, swap());
        await expectStatus(vote(orderId, revision, P.makerA), 200);
        const maker = await db.connect();
        try {
          await maker.query('BEGIN');
          await maker.query(`UPDATE listings SET status = 'paused' WHERE id = $1`, [C.listings.brownies]);
          const waiting = vote(orderId, revision, P.buyer1);
          void waiting.catch(() => undefined);
          await blocked(1);
          await maker.query('COMMIT');
          await refused(waiting, 409, 'listing_unavailable');
        } finally {
          await maker.query('ROLLBACK');
          maker.release();
          await status('listings', C.listings.brownies, 'active');
        }
        expect(await states(orderId)).toEqual(['proposed']);
      });
    });

    it('refuses an order that has been moved to another time, until its new slot can be used here', async () => {
      const { orderId, slotId } = await datedOrder();
      const revision = await open(orderId);
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      // STAND-IN for P03-11: the maker offered another window and the customer accepted it.
      const now = sb.clock.now();
      const [window] = await rows(`INSERT INTO window_proposals (seller_order_id, maker_id, market_id, sequence, old_starts_at, old_ends_at, starts_at, ends_at, slot_id, expires_at, actor_id, created_at)
        SELECT o.id, o.maker_id, o.market_id, 1, t.receiving_starts_at, t.receiving_ends_at, t.receiving_starts_at + interval '1 day', t.receiving_ends_at + interval '1 day', $2, $3::timestamptz + interval '1 day', $4, $3
        FROM seller_orders o JOIN order_schedule_terms t ON t.seller_order_id = o.id WHERE o.id = $1 RETURNING id`, orderId, await newSlot(), now, P.makerA);
      await rows(`INSERT INTO window_responses (proposal_id, seller_order_id, market_id, customer_id, decision, decided_at, actor_id, created_at) VALUES ($1, $2, $3, $4, 'accept', $5, $4, $5)`,
        window.id, orderId, MARKET, P.buyer1, now);
      expect(await refused(ask(orderId, { expectedVersion: 2 }), 409, 'change_not_available')).toMatchObject({ reason: 'rescheduled' });
      await refused(propose(orderId, { changeId: revision.changeId, expectedVersion: 2, ...two(), deltaMinor: 2120 }), 409, 'change_not_available');
      await refused(vote(orderId, revision, P.makerA), 409, 'change_not_available');
      expect(await expectStatus(changes(orderId), 200)).toMatchObject({ canChange: false });
      expect(await expectStatus(vote(orderId, revision, P.makerA, 'reject'), 200)).toMatchObject({ state: 'rejected' });
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 1 });
    });

    it('refuses while a handoff review is open', async () => {
      const orderId = await readyOrder();
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/handoffs/review-request`, { reason: 'Synthetic: no code' }), 200);
      expect(await refused(ask(orderId), 409, 'change_not_available')).toMatchObject({ reason: 'handoff_started' });
    });

    it('shows an order without changes exactly as before', async () => {
      const orderId = await readyOrder();
      expect(await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200)).not.toHaveProperty('change');
      await expectStatus(ask(orderId), 201);
      expect(await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200)).not.toHaveProperty('change');
    });
  });

  describe('the last approval against', () => {
    async function halfAgreed() {
      const made = await deliveryOrder();
      const revision = await open(made.orderId);
      await expectStatus(vote(made.orderId, revision, P.buyer1), 200);
      return { ...made, revision, version: (await orderRow(made.orderId)).version as number };
    }
    type World = Awaited<ReturnType<typeof halfAgreed>>;
    const finalVote = (w: World) => () => vote(w.orderId, w.revision, P.makerA);
    const edit = (w: World) => () => propose(w.orderId, { changeId: w.revision.changeId, expectedVersion: 2, deltaMinor: 0, description: 'Edited' });
    const cancel = (w: World) => () => call(P.buyer1, 'POST', `/v1/orders/${w.orderId}/cancel`, { expectedVersion: w.version });
    const depart = (w: World) => () => call(P.makerA, 'POST', `/v1/orders/${w.orderId}/start-delivery`, { expectedVersion: w.version });
    const reject = (w: World) => () => vote(w.orderId, w.revision, P.buyer1, 'reject');

    it('an edit: whichever is first decides', async () => {
      const a = await halfAgreed();
      const [approved, late] = await behind(onOrder(a.orderId), [finalVote(a), edit(a)]);
      expect([approved.body.state, late.status, late.body.error.code]).toEqual(['settling', 409, 'change_settling']);
      expect(await slotRow(a.slotId)).toMatchObject({ held: 1 });
      const b = await halfAgreed();
      const [edited, stale] = await behind(onOrder(b.orderId), [edit(b), finalVote(b)]);
      expect([edited.status, stale.status, stale.body.error.code]).toEqual([201, 409, 'revision_changed']);
      expect(await states(b.orderId)).toEqual(['superseded', 'proposed']);
      expect(await slotRow(b.slotId)).toMatchObject({ held: 0 });
    });

    it.each([['cancellation', cancel, 'canceled'], ['departure', depart, 'confirmed']] as const)('a %s: whichever is first decides', async (_name, act, status) => {
      const a = await halfAgreed();
      const [approved, after] = await behind(onOrder(a.orderId), [finalVote(a), act(a)]);
      expect([approved.body.state, after.status]).toEqual(['settling', 200]);
      expect(await states(a.orderId)).toEqual(['settling']);
      expect(await slotRow(a.slotId)).toMatchObject({ held: 1, committed: 1 });
      const b = await halfAgreed();
      const [first, late] = await behind(onOrder(b.orderId), [act(b), finalVote(b)]);
      expect([first.status, late.status, late.body.error.code]).toEqual([200, 409, 'revision_closed']);
      expect(await orderRow(b.orderId)).toMatchObject({ status });
      expect(await states(b.orderId)).toEqual(['canceled']);
      expect(await slotRow(b.slotId)).toMatchObject({ held: 0, committed: 1 });
    });

    it('a handoff: whichever is first decides', async () => {
      const make = async () => {
        const orderId = await readyOrder();
        const revision = await open(orderId, { lines: [{ listingVersionId: C.versions.maamoul, quantity: 2 }], deltaMinor: 1908 });
        await expectStatus(vote(orderId, revision, P.buyer1), 200);
        const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
        return { orderId, approve: () => vote(orderId, revision, P.makerA), hand: () => call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }) };
      };
      const a = await make();
      const [approved, handed] = await behind(onOrder(a.orderId), [a.approve, a.hand]);
      expect([approved.body.state, handed.status]).toEqual(['settling', 200]);
      expect(await extras(a.orderId)).toEqual([{ version: 2, units: 1, state: 'held', open: true }]);
      sb.clock.advance(31 * MIN);
      const b = await make();
      const [first, late] = await behind(onOrder(b.orderId), [b.hand, b.approve]);
      expect([first.status, late.status, late.body.error.code]).toEqual([200, 409, 'revision_closed']);
      expect((await extras(b.orderId)).map((h) => h.state)).toEqual(['released']);
    });

    it('the deadline: time spent waiting for the lock counts', async () => {
      const w = await halfAgreed();
      const until = w.revision.deadlineAt;
      sb.clock.advance(Date.parse(until) - sb.clock.now().getTime() - 1);
      const [late] = await behind(onOrder(w.orderId), [finalVote(w)], () => sb.clock.advance(1));
      expect([late.status, late.body.error.code]).toEqual([409, 'revision_expired']);
      await drain(sb);
      expect(await states(w.orderId)).toEqual(['expired']);
    });

    it('the expiry timer: whichever is first decides', async () => {
      const a = await halfAgreed();
      sb.clock.advance(Date.parse(a.revision.deadlineAt) - sb.clock.now().getTime() - 1);
      const job = () => db.query(`UPDATE jobs SET due_at = $2 WHERE operation_key = $1`, [`order.change_expiry:${a.revision.revisionId}`, new Date(0)]);
      await job();
      const [approved] = await behind<any>(onOrder(a.orderId), [finalVote(a), () => drain(sb)], () => sb.clock.advance(0));
      expect(approved.body.state).toBe('settling');
      sb.clock.advance(HOUR);
      await drain(sb);
      expect(await states(a.orderId)).toEqual(['settling']);
      const b = await halfAgreed();
      at(Date.parse(b.revision.deadlineAt));
      const [, late] = await behind<any>(onOrder(b.orderId), [() => drain(sb), finalVote(b)]);
      expect([late.status, late.body.error.code]).toEqual([409, 'revision_expired']);
      expect(await slotRow(b.slotId)).toMatchObject({ held: 0, committed: 1 });
    });

    it('a second change, a refusal and itself', async () => {
      const a = await halfAgreed();
      const [one, two_, no] = await behind(onOrder(a.orderId), [finalVote(a), finalVote(a), reject(a)]);
      expect([one.body.state, two_.body.state, no.body.error.code]).toEqual(['settling', 'settling', 'already_voted']);
      expect(await rows('SELECT count(*)::int AS n FROM revision_votes WHERE revision_id = $1', a.revision.revisionId)).toEqual([{ n: 2 }]);
      const b = await deliveryOrder();
      const { changeId } = await expectStatus(ask(b.orderId), 201);
      const [first, second] = await behind(onOrder(b.orderId), [
        () => propose(b.orderId, { changeId, ...two(), deltaMinor: 2120 }), () => propose(b.orderId, { changeId, deltaMinor: 300 })]);
      expect([first.status, second.status, second.body.error.code]).toEqual([201, 409, 'revision_changed']);
      expect(await slotRow(b.slotId)).toMatchObject({ held: 1, committed: 1 });
      const [yes, refusal] = await behind(onOrder(b.orderId), [() => vote(b.orderId, first.body, P.buyer1, 'reject'), () => vote(b.orderId, first.body, P.makerA)]);
      expect([yes.body.state, refusal.body.error.code]).toEqual(['rejected', 'revision_closed']);
      expect(await slotRow(b.slotId)).toMatchObject({ held: 0, committed: 1 });
    });
  });
});
