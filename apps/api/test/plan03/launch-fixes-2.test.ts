import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool } from '../../src/db/pool';
import { loadActor } from '../../src/modules/identity/actor';
import { getCalendar, holdRevisionExtras, holdSlotUnits, slotsForDate } from '../../src/modules/inventory/slots';
import { registerCheckout, settleAdmissions } from '../../src/modules/orders/checkout';
import { accept, api, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, seedPeopleAndMarkets, seedWorld } from '../../src/sandbox/seed';
import { createRunDatabase, dropRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-2 · A dead quote gives the maker's hours back, and a purchase that was wholly refused stops blocking the next one.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
type Row = Record<string, any>;
type Reply = { status: number; body: any };

describe('P03-FIX-2 with a running market', () => {
  let sb: Sandbox;
  let db: Pool;
  let cookies: string; // maker A's second ready listing
  let cake: string; // maker A's dated listing version, sold by quote and as an ordinary preorder

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Reply> => api(sb, person, method, url, body);
  async function expectStatus(result: Promise<Reply> | Reply, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  async function refused(result: Promise<Reply> | Reply, status: number, code: string) {
    const body = await expectStatus(result, status);
    expect(body.error.code, JSON.stringify(body)).toBe(code);
    return body.error;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const slotRow = async (id: string) => (await rows('SELECT * FROM capacity_slots WHERE id = $1', id))[0];
  const orderRow = async (id: string) => (await rows('SELECT * FROM seller_orders WHERE id = $1', id))[0];
  const total = async (table: 'seller_orders' | 'checkout_sessions' | 'slot_holds') => (await rows(`SELECT count(*)::int AS n FROM ${table}`))[0].n as number;

  let calendar = 0;
  let overrides: Row[] = [];
  const saveCalendar = async (over: Row = {}): Promise<Reply> => {
    const response = await call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: calendar, ...over });
    if (response.status === 200) calendar = response.body.version;
    return response;
  };
  /** New hours for one date. Other dates keep theirs, so one case never moves another's slots. */
  const saveHours = async (date: string, ...windows: [string, string][]): Promise<Reply> => {
    const next = [...overrides.filter((entry) => entry.date !== date), { date, windows: windows.map(([start, end]) => ({ start, end, limitUnits: 40 })) }];
    const response = await saveCalendar({ dateOverrides: next });
    if (response.status === 200) overrides = next;
    return response;
  };
  const slotsOn = async (date: string): Promise<Row[]> => (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`), 200)).slots;
  /** The afternoon slot, 14:00 to 18:00 in New York. */
  const slot = async (date: string): Promise<string> => (await slotsOn(date))[1].id;
  const publish = (inquiryId: string, slotId: string, over: Row = {}) => call(P.makerA, 'POST', `/v1/inquiries/${inquiryId}/quotes`, {
    expectedVersion: 0, slotId, handoff: 'pickup', priceMinor: 2000, description: 'Two-layer cake with a blue ribbon',
    lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1 }], ...over,
  });
  const newInquiry = async () => (await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', {
    makerId: C.makers.a, occasion: 'birthday', portions: 12, handoff: 'pickup',
  }), 201)).id as string;
  const agree = (inquiryId: string, quote: Row) => call(P.buyer1, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: quote.version });
  async function quoted(slotId: string) {
    const inquiryId = await newInquiry();
    return { inquiryId, quote: await expectStatus(publish(inquiryId, slotId), 201) as Row };
  }
  async function agreed(slotId: string) {
    const deal = await quoted(slotId);
    return { ...deal, consentId: (await expectStatus(agree(deal.inquiryId, deal.quote), 201)).consentId as string };
  }
  const at = (quote: Row, ms = 0) => sb.clock.set(new Date(Date.parse(quote.expiresAt) + ms).toISOString());

  const preview = (sellers: Row[]) => call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers });
  const offersFor = async (sellers: Row[]): Promise<Row[]> => {
    const body = await expectStatus(preview(sellers), 200);
    expect(body.unavailable ?? [], JSON.stringify(body)).toEqual([]);
    return body.offers;
  };
  const checkoutBody = (offers: Row[], over: Row = {}) => ({
    marketId: MARKET, clientIntentId: randomUUID() as string, basketDigest: basketDigest(offers as any),
    offers: offers.map((offer) => ({ offerId: offer.offerId, digest: offer.digest })), ...over,
  });
  const submit = (offers: Row[], over: Row = {}) => call(P.buyer1, 'POST', '/v1/checkouts', checkoutBody(offers, over));
  const byQuote = (quoteConsentId: string) => [{ makerId: C.makers.a, quoteConsentId }];
  const cancel = async (orderId: string) => expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: (await orderRow(orderId)).version }), 200);

  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /**
   * Starts the requests in order, each on its own connection, while another connection holds one row. Each starts when the one before is
   * waiting. `instant` is the time on the server that takes that request; the last is the time when the row is let go.
   */
  async function behind(lock: { table: 'capacity_slots' | 'inquiries' | 'listings'; id: string }, steps: { instant: number; request: () => Promise<Reply> }[], released: number): Promise<Reply[]> {
    const holder = await db.connect();
    const running: Promise<Reply>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM ${lock.table} WHERE id = $1 FOR UPDATE`, [lock.id]);
      for (const { instant, request } of steps) {
        sb.clock.set(new Date(instant).toISOString());
        const started = request();
        void started.catch(() => undefined);
        running.push(started);
        await blocked(running.length);
      }
      sb.clock.set(new Date(released).toISOString());
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const results = await Promise.all(running);
    await settleAdmissions();
    return results;
  }

  async function setOptions(person: string, listingId: string, title: string, options: Row[]) {
    const revised = await expectStatus(call(person, 'PUT', `/v1/listings/${listingId}`, { title }), 200);
    await expectStatus(call(person, 'PUT', `/v1/listings/${listingId}/options`, { expectedVersion: revised.version, options }), 200);
    await expectStatus(call(person, 'POST', `/v1/listings/${listingId}/publish`, {}), 200);
    return (await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', listingId))[0].id as string;
  }

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' })); // Monday 10:00 in New York
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    const day = [{ start: '09:00', end: '13:00', limitUnits: 40 }, { start: '14:00', end: '18:00', limitUnits: 40 }];
    await expectStatus(saveCalendar({
      zone: 'America/New_York', weeklyHours: { mon: day, tue: day, wed: day, thu: day, fri: day }, leadMinutes: 120, cutoffRule: {},
    }), 200);
    cake = await setOptions(P.makerA, C.listings.brownies, 'Brownie cake (dated)', [{
      optionKey: 'cake-8in', label: '8-inch cake (synthetic)', priceMinor: 2400, ingredients: ['flour', 'eggs'], allergensDeclared: ['egg'], crossContact: ['sesame'],
      allergenInfoComplete: true, enabled: true, methods: ['pickup'], orderTypes: ['preorder', 'custom'], workUnits: 1,
    }]);
    // SANDBOX FIXTURE preorder policy, as in quotes.test.ts; not founder policy.
    await db.query(
      `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
         max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
       VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    cookies = (await expectStatus(call(P.makerA, 'POST', '/v1/listings', {
      title: 'Date cookies (synthetic)', description: 'Synthetic sandbox listing', priceMinor: 900, portion: 'Six cookies', ingredients: ['flour', 'dates'],
      allergensDeclared: ['wheat'], crossContact: [], allergenInfoComplete: true, storage: 'Keep in a cool dry place',
    }), 201)).listingId;
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${cookies}/publish`, {}), 200);
    for (const [person, listing] of [[P.makerA, C.listings.maamoul], [P.makerA, cookies], [P.makerB, C.listings.ghorayeba]]) {
      await expectStatus(call(person, 'POST', `/v1/listings/${listing}/stock`, { quantity: 200, reason: 'Synthetic batch for this suite' }), 200);
    }
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  // Each case starts after the duplicate-basket window of the one before, and without its open orders: those block for as long as they are open.
  beforeEach(async () => {
    for (const { id } of await rows(`SELECT id FROM seller_orders WHERE status = 'held'`)) await cancel(id);
    sb.clock.advance(31 * MIN);
  });

  describe('hours of a date that only dead quotes refer to', () => {
    it('can change once the quote has expired, and the old quote still reads with its original time', async () => {
      const date = '2027-02-01';
      const old = await slot(date);
      const { inquiryId, quote } = await agreed(old);
      at(quote);
      await expectStatus(saveHours(date, ['13:00', '17:00']), 200);

      expect(await slotRow(old)).toMatchObject({ limit_units: 0, held: 0, committed: 0, retired_at: new Date(quote.expiresAt) });
      const offered = await slotsOn(date);
      expect(offered).toEqual([expect.objectContaining({ startsAt: '2027-02-01T18:00:00.000Z', endsAt: '2027-02-01T22:00:00.000Z', remainingUnits: 40 })]);
      expect(offered[0].id).not.toBe(old);
      const { quotes: [seen] } = await expectStatus(call(P.buyer1, 'GET', `/v1/inquiries/${inquiryId}/quotes`), 200);
      expect(seen).toMatchObject({ state: 'expired', schedule: { slotId: old, startsAt: '2027-02-01T19:00:00.000Z', endsAt: '2027-02-01T23:00:00.000Z' } });
      const found = await expectStatus(call(null, 'GET', `/v1/discovery?marketId=${MARKET}&date=${date}&time=13:30`), 200);
      expect(found.listings.map((listing: Row) => listing.listingId)).toEqual([C.listings.brownies]); // the search counts the new hours, not the old slot
      // The new hours can be quoted and sold.
      const next = await agreed(offered[0].id);
      const placed = await expectStatus(submit(await offersFor(byQuote(next.consentId))), 201);
      expect(await slotRow(offered[0].id)).toMatchObject({ held: 1 });
      await cancel(placed.orders[0].sellerOrderId);
    });

    it('waits for the last millisecond of a live quote, whether or not it was accepted', async () => {
      for (const [date, accepted] of [['2027-02-02', false], ['2027-02-03', true]] as const) {
        const old = await slot(date);
        const { quote } = accepted ? await agreed(old) : await quoted(old);
        const before = await slotRow(old);
        at(quote, -1);
        expect((await refused(saveHours(date, ['13:00', '17:00']), 409, 'calendar_conflicts_slot')).slots).toEqual([expect.objectContaining({ id: old })]);
        expect(await slotRow(old)).toEqual(before);
        at(quote);
        await expectStatus(saveHours(date, ['13:00', '17:00']), 200);
      }
    });

    it('can change when a newer version moved the quote to another date, and not on that other date', async () => {
      const [from, to] = [await slot('2027-02-04'), await slot('2027-02-05')];
      const { inquiryId } = await quoted(from);
      await expectStatus(publish(inquiryId, to, { expectedVersion: 1 }), 201);
      await expectStatus(saveHours('2027-02-04', ['13:00', '17:00']), 200);
      expect((await slotRow(from)).retired_at).not.toBeNull();
      await refused(saveHours('2027-02-05', ['13:00', '17:00']), 409, 'calendar_conflicts_slot');
      expect((await slotRow(to)).retired_at).toBeNull();
    });

    it('stays blocked by one live quote among dead ones', async () => {
      const id = await slot('2027-02-08');
      const { quote } = await quoted(id);
      at(quote, -HOUR);
      const { quote: live } = await quoted(id);
      at(quote);
      await refused(saveHours('2027-02-08', ['13:00', '17:00']), 409, 'calendar_conflicts_slot');
      at(live);
      await expectStatus(saveHours('2027-02-08', ['13:00', '17:00']), 200);
    });

    it('stays blocked by an order, also after it was cancelled and its quote expired', async () => {
      const id = await slot('2027-02-09');
      const { quote, consentId } = await agreed(id);
      const orderId = (await expectStatus(submit(await offersFor(byQuote(consentId))), 201)).orders[0].sellerOrderId;
      at(quote);
      await refused(saveHours('2027-02-09', ['13:00', '17:00']), 409, 'below_commitments');
      await cancel(orderId);
      expect(await slotRow(id)).toMatchObject({ held: 0, committed: 0 });
      await refused(saveHours('2027-02-09', ['13:00', '17:00']), 409, 'calendar_conflicts_slot');
      expect(await slotRow(id)).toMatchObject({ retired_at: null });
    });

    // Each of these alone, beside an expired quote. They are written directly, because the product always writes some of them together.
    it.each(['slot_holds', 'revision_holds', 'order_schedule_terms', 'window_proposals', 'redelivery_terms'] as const)('stays blocked by a row in %s', async (table) => {
      const date = { slot_holds: '2027-02-10', revision_holds: '2027-02-11', order_schedule_terms: '2027-02-12', window_proposals: '2027-02-15', redelivery_terms: '2027-02-16' }[table];
      const id = await slot(date);
      const { quote } = await quoted(id);
      const [offer] = await offersFor([{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] }]);
      const order = await orderRow((await expectStatus(submit([offer]), 201)).orders[0].sellerOrderId);
      const now = sb.clock.now();
      const later = new Date(now.getTime() + HOUR);
      const party = { seller_order_id: order.id, maker_id: order.maker_id, market_id: order.market_id };
      const insert = async (into: string, values: Row) => (await rows(
        `INSERT INTO ${into} (${Object.keys(values).join(', ')}) VALUES (${Object.keys(values).map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, ...Object.values(values)))[0];
      const mine = { actor_id: P.makerA, created_at: now };
      if (table === 'slot_holds') await insert(table, { ...party, slot_id: id, units: 1, state: 'released', resolved_at: now, ...mine });
      if (table === 'revision_holds') {
        const revision = await insert('order_revisions', { ...party, customer_id: order.customer_id, version: 2, base_version: 1, base_agreement: '{}', proposed_snapshot: '{}',
          currency: order.currency, delta_minor: 300, terms_digest: 'a'.repeat(64), policy_version: 'sandbox-fixture-v1', deadline_at: later, state: 'proposed', ...mine });
        await insert(table, { ...party, revision_id: revision.id, resource: `slot:${id}`, slot_id: id, units: 1, state: 'released', resolved_at: now, ...mine });
      }
      if (table === 'order_schedule_terms') await insert(table, { ...party, slot_id: id, policy_version: 'sandbox-fixture-v1', snapshot: '{}', ...mine });
      if (table === 'window_proposals') {
        await insert(table, { ...party, slot_id: id, sequence: 1, old_starts_at: now, old_ends_at: later, starts_at: now, ends_at: later, expires_at: later, ...mine });
      }
      if (table === 'redelivery_terms') {
        const attempt = await insert('handoff_attempts', { ...party, sequence: 1, created_at: now, updated_at: now });
        await insert(table, { ...party, attempt_id: attempt.id, slot_id: id, version: 1, currency: order.currency, fee_minor: 0, starts_at: now, ends_at: later,
          terms_digest: 'a'.repeat(64), policy_version: 'sandbox-fixture-v1', ...mine });
      }
      at(quote);
      expect((await refused(saveHours(date, ['13:00', '17:00']), 409, 'calendar_conflicts_slot')).slots).toEqual([expect.objectContaining({ id })]);
      expect(await slotRow(id)).toMatchObject({ retired_at: null });
    });
  });

  describe('a retired slot', () => {
    it('is not revived when the old hours are saved again: the date gets a new slot, offered once', async () => {
      const date = '2027-02-17';
      const before = await slotsOn(date);
      const old = before[1].id as string;
      const { quote } = await quoted(old);
      at(quote);
      await expectStatus(saveHours(date, ['13:00', '17:00']), 200);
      const retired = await slotRow(old);
      expect(retired.retired_at).not.toBeNull();
      await slotsOn(date); // creates the slot of the new hours
      await expectStatus(saveHours(date, ['09:00', '13:00'], ['14:00', '18:00']), 200);
      const again = await slotsOn(date);
      expect(again.map((entry) => [entry.startsAt, entry.endsAt, entry.remainingUnits])).toEqual(before.map((entry) => [entry.startsAt, entry.endsAt, entry.remainingUnits]));
      expect(again.map((entry) => entry.id)).not.toContain(old);
      expect(await slotRow(old)).toEqual(retired);
      const found = await expectStatus(call(null, 'GET', `/v1/discovery?marketId=${MARKET}&date=${date}&time=14:30`), 200);
      expect(found.listings.map((listing: Row) => listing.listingId)).toEqual([C.listings.brownies]);
      // The same interval can retire a second time.
      const { quote: second } = await quoted(again[1].id);
      at(second);
      await expectStatus(saveHours(date, ['13:00', '17:00']), 200);
      expect((await rows('SELECT count(*)::int AS n FROM capacity_slots WHERE starts_at = $1 AND retired_at IS NOT NULL', before[1].startsAt))[0].n).toBe(2);
    });

    it('cannot be quoted, sold, held or used for a change, also when the same hours are open again', async () => {
      const date = '2027-02-18';
      const old = await slot(date);
      const { quote } = await quoted(old);
      at(quote, -MIN);
      const stale = await offersFor([{ makerId: C.makers.a, kind: 'preorder', slotId: old, lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1 }] }]);
      at(quote);
      await expectStatus(saveHours(date, ['13:00', '17:00']), 200);
      await expectStatus(saveHours(date, ['09:00', '13:00'], ['14:00', '18:00']), 200);
      const retired = await slotRow(old);
      expect(retired.retired_at).not.toBeNull();

      // Not even as a slot without room, which the public list would hide.
      const listed = await withTx(db, async (tx) => slotsForDate(tx, C.makers.a, (await getCalendar(tx, C.makers.a))!, date, sb.clock.now()));
      expect(listed.slots).toHaveLength(2);
      expect(listed.slots.map((entry) => entry.id)).not.toContain(old);

      const placed = await expectStatus(submit(await offersFor([{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] }])), 201);
      const order = await orderRow(placed.orders[0].sellerOrderId);
      await refused(publish(await newInquiry(), old), 409, 'slot_unavailable');
      const holds = await total('slot_holds');
      expect((await expectStatus(submit(stale), 409)).error.rejected).toEqual([expect.objectContaining({ code: 'slot_unavailable' })]);
      const now = sb.clock.now();
      await expect(withTx(db, (tx) => holdSlotUnits(tx, { slotId: old, sellerOrderId: order.id, units: 1, actorId: P.buyer1, expiresAt: null, now })))
        .rejects.toMatchObject({ code: 'slot_not_found' });
      await expect(withTx(db, (tx) => holdRevisionExtras(tx, { revisionId: randomUUID(), sellerOrderId: order.id, makerId: C.makers.a, marketId: MARKET, actorId: P.makerA,
        expiresAt: now, now, slots: [{ slotId: old, units: 1 }], stock: [] }))).rejects.toMatchObject({ code: 'slot_not_found' });
      expect(await total('slot_holds')).toBe(holds);
      expect(await slotRow(old)).toEqual(retired);
    });
  });

  describe('at the same moment', () => {
    it('a checkout that reached the slot first keeps it, although its quote expires while the calendar waits', async () => {
      const id = await slot('2027-02-19');
      const { quote, consentId } = await agreed(id);
      const ends = Date.parse(quote.expiresAt);
      at(quote, -1);
      const offers = await offersFor(byQuote(consentId));
      const [bought, saved] = await behind({ table: 'capacity_slots', id }, [
        { instant: ends - 1, request: () => submit(offers) }, { instant: ends, request: () => saveHours('2027-02-19', ['13:00', '17:00']) },
      ], ends - 1);
      await refused(saved, 409, 'below_commitments');
      const intent = await expectStatus(call(P.buyer1, 'GET', `/v1/checkout-intents/${(bought.body.error ?? bought.body).clientIntentId}`), 200);
      expect(intent.orders).toHaveLength(1);
      expect(await slotRow(id)).toMatchObject({ held: 1, retired_at: null });
      await cancel(intent.orders[0].sellerOrderId);
    });

    it('a calendar that reached the slot first retires it, and the checkout gets nothing even if its server is a moment behind', async () => {
      const id = await slot('2027-02-22');
      const { quote, consentId } = await agreed(id);
      const ends = Date.parse(quote.expiresAt);
      at(quote, -1);
      const offers = await offersFor(byQuote(consentId));
      const orders = await total('seller_orders');
      const [saved, bought] = await behind({ table: 'capacity_slots', id }, [
        { instant: ends, request: () => saveHours('2027-02-22', ['13:00', '17:00']) }, { instant: ends - 1, request: () => submit(offers) },
      ], ends - 1);
      await expectStatus(saved, 200);
      const intent = await expectStatus(call(P.buyer1, 'GET', `/v1/checkout-intents/${(bought.body.error ?? bought.body).clientIntentId}`), 200);
      expect(intent).toMatchObject({ status: 'complete', orders: [], rejected: [{ code: 'slot_unavailable' }] });
      expect(await total('seller_orders')).toBe(orders);
      expect(await slotRow(id)).toMatchObject({ held: 0, committed: 0, retired_at: new Date(ends) });
      expect((await rows('SELECT consumed_at FROM quote_consents WHERE id = $1', consentId))[0].consumed_at).toBeNull();
    });

    it('an acceptance in the last millisecond buys nothing on a slot that was retired beside it', async () => {
      const id = await slot('2027-02-23');
      const { inquiryId, quote } = await quoted(id);
      const ends = Date.parse(quote.expiresAt);
      const holder = await db.connect();
      let accepting: Promise<Reply>;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM inquiries WHERE id = $1 FOR UPDATE', [inquiryId]);
        at(quote, -1);
        accepting = agree(inquiryId, quote);
        await blocked(1);
        await refused(saveHours('2027-02-23', ['13:00', '17:00']), 409, 'calendar_conflicts_slot'); // not expired yet
        at(quote);
        await expectStatus(saveHours('2027-02-23', ['13:00', '17:00']), 200);
        at(quote, -1);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      const { consentId } = await expectStatus(accepting!, 201);
      const unavailable = async () => (await expectStatus(preview(byQuote(consentId)), 200)).unavailable;
      expect(await unavailable()).toEqual([expect.objectContaining({ code: 'slot_unavailable' })]); // on a server a moment behind
      sb.clock.set(new Date(ends).toISOString());
      expect(await unavailable()).toEqual([expect.objectContaining({ code: 'quote_expired' })]);
      expect((await slotRow(id)).retired_at).not.toBeNull();
    });

    it('a new quote and new hours for its slot do not both succeed, whichever comes first', async () => {
      const first = await slot('2027-02-24');
      const { quote: dead } = await quoted(first);
      at(dead);
      const one = await newInquiry();
      const now = sb.clock.now().getTime();
      const [sent, kept] = await behind({ table: 'listings', id: C.listings.brownies }, [
        { instant: now, request: () => publish(one, first) }, { instant: now, request: () => saveHours('2027-02-24', ['13:00', '17:00']) },
      ], now);
      await expectStatus(sent, 201);
      await refused(kept, 409, 'calendar_conflicts_slot');
      expect((await slotRow(first)).retired_at).toBeNull();

      const second = await slot('2027-02-25');
      const { quote: gone } = await quoted(second);
      at(gone);
      const two = await newInquiry();
      const then = sb.clock.now().getTime();
      const [saved, late] = await behind({ table: 'capacity_slots', id: second }, [
        { instant: then, request: () => saveHours('2027-02-25', ['13:00', '17:00']) }, { instant: then, request: () => publish(two, second) },
      ], then);
      await expectStatus(saved, 200);
      await refused(late, 409, 'slot_unavailable');
      expect((await slotRow(second)).retired_at).not.toBeNull();
    });
  });

  describe('buying again after a purchase that was wholly refused', () => {
    type Basket = { makerId: string; lines: { listingId: string }[] };
    const A: Basket = { makerId: C.makers.a, lines: [{ listingId: C.listings.maamoul }] };
    const B: Basket = { makerId: C.makers.b, lines: [{ listingId: C.listings.ghorayeba }] };
    const published = async (listing: string) => (await rows(
      'SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', listing))[0].id as string;
    const basket = async (...makers: Basket[]) => offersFor(await Promise.all(makers.map(async ({ makerId, lines }) => ({
      makerId, lines: [{ listingVersionId: await published(lines[0].listingId), quantity: 1 }],
    }))));
    let price = 2000;
    const reprice = async (...makers: Basket[]) => {
      price += 1;
      for (const maker of makers) {
        const person = maker === A ? P.makerA : P.makerB;
        await expectStatus(call(person, 'PUT', `/v1/listings/${maker.lines[0].listingId}`, { priceMinor: price }), 200);
        await expectStatus(call(person, 'POST', `/v1/listings/${maker.lines[0].listingId}/publish`, {}), 200);
      }
    };
    /** A purchase whose every maker answered with a new price. */
    async function whollyRefused(...makers: Basket[]) {
      const offers = await basket(...makers);
      await reprice(...makers);
      const { error } = await expectStatus(submit(offers), 409);
      expect(error).toMatchObject({ code: 'checkout_rejected', orders: [], pendingMakers: [], needsAttention: [] });
      expect(error.rejected).toHaveLength(makers.length);
      return error as Row;
    }
    const revising = (purchase: Row, maker: Basket) => {
      const { offer } = purchase.rejected.find((entry: Row) => entry.makerId === maker.makerId);
      return { offers: [offer], over: { revises: { clientIntentId: purchase.clientIntentId, makerId: maker.makerId, offerDigest: offer.digest } } };
    };
    const revise = (purchase: Row, maker: Basket) => {
      const { offers, over } = revising(purchase, maker);
      return submit(offers, over);
    };
    const orderIds = (purchase: Row) => purchase.orders.map((order: Row) => order.sellerOrderId) as string[];
    /** Registers a purchase and leaves it undecided, as when admission is still running. */
    const register = (offers: Row[], over: Row = {}) => withTx(db, async (tx) => (await registerCheckout({
      tx, actor: await loadActor(tx, P.buyer1, sb.clock.now()), deps: sb.deps, now: sb.clock.now(),
    }, checkoutBody(offers, over))).body);

    it('goes through without repeatOf, for one maker and for several', async () => {
      for (const makers of [[A], [A, B]]) {
        const old = await whollyRefused(...makers);
        const orders = await total('seller_orders');
        const fresh = await expectStatus(submit(await basket(...makers)), 201);
        expect(fresh.clientIntentId).not.toBe(old.clientIntentId);
        expect(fresh.claimedBy).toBeUndefined();
        expect(fresh.orders).toHaveLength(makers.length);
        expect(await total('seller_orders')).toBe(orders + makers.length);
      }
    });

    it('goes through once: a second purchase after it is the first one', async () => {
      await whollyRefused(A);
      const orders = await total('seller_orders');
      const first = await expectStatus(submit(await basket(A)), 201);
      const second = await expectStatus(submit(await basket(A)), 201);
      expect(second).toMatchObject({ claimedBy: first.clientIntentId, sessionId: first.sessionId });
      expect(await total('seller_orders')).toBe(orders + 1);
    });

    it('goes through once when two arrive together', async () => {
      await whollyRefused(A, B);
      const orders = await total('seller_orders');
      const [phone, web] = [await basket(A, B), await basket(A, B)];
      const replies = await Promise.all([submit(phone), submit(web)]);
      await settleAdmissions();
      expect(replies.filter(({ body }) => body.claimedBy)).toHaveLength(1);
      expect(new Set(replies.map(({ body }) => body.sessionId)).size).toBe(1);
      expect(await total('seller_orders')).toBe(orders + 2);
    });

    it('is still blocked when one maker took the order and another refused', async () => {
      const offers = await basket(A, B);
      await reprice(B);
      const mixed = await expectStatus(submit(offers), 201);
      expect([mixed.orders.length, mixed.rejected.length]).toEqual([1, 1]);
      expect(await refused(submit(await basket(A, B)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: mixed.clientIntentId } });
    });

    it('is still blocked by a cancelled order, and by an older purchase behind a refused one', async () => {
      const bought = await expectStatus(submit(await basket(A)), 201);
      await cancel(orderIds(bought)[0]);
      const again = await basket(A);
      await reprice(A);
      // A deliberate repeat of it is refused, so the newest purchase of this basket has no order.
      expect((await expectStatus(submit(again, { repeatOf: bought.clientIntentId }), 409)).error.code).toBe('checkout_rejected');
      expect(await refused(submit(await basket(A)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: bought.clientIntentId } });
    });

    it('is still blocked while a maker is undecided or needs attention, also beside a refused one', async () => {
      const waiting = await register(await basket(A));
      const joined = await expectStatus(submit(await basket(A)), 201); // the same purchase, which this request also finishes
      expect(joined).toMatchObject({ claimedBy: waiting.receipt.clientIntentId, sessionId: waiting.receipt.sessionId });
      expect(joined.orders).toHaveLength(1);

      const offers = await basket(A, B);
      const half = await register(offers.map((offer) => (offer.makerId === A.makerId ? { ...offer, digest: 'd'.repeat(64) } : offer)));
      expect(half.receipt).toMatchObject({ rejected: [{ makerId: A.makerId }], pendingMakers: [B.makerId] });
      const blockedBy = async () => expect((await refused(submit(await basket(A, B)), 409, 'purchase_in_progress')).purchase.clientIntentId).toBe(half.receipt.clientIntentId);
      await blockedBy();
      await db.query(`UPDATE checkout_children SET status = 'needs_attention', decided_at = $2 WHERE session_id = $1 AND status = 'pending'`, [half.receipt.sessionId, sb.clock.now()]);
      await blockedBy();
      await db.query(`UPDATE checkout_children SET status = 'rejected', outcome = '{"code":"synthetic"}', decided_at = $2 WHERE session_id = $1 AND status = 'needs_attention'`, [half.receipt.sessionId, sb.clock.now()]);
      await expectStatus(submit(await basket(A, B)), 201);
    });

    it('is still blocked if an order names the refused purchase, whatever its makers say', async () => {
      const spare = await expectStatus(submit(await basket(B)), 201);
      const old = await whollyRefused(A);
      await db.query('UPDATE seller_orders SET session_id = $2 WHERE id = $1', [orderIds(spare)[0], old.sessionId]);
      await refused(submit(await basket(A)), 409, 'purchase_in_progress');
    });

    it('is blocked by an accepted revision of the refused purchase, also one made from a revision', async () => {
      const old = await whollyRefused(A, B);
      const { offers, over } = revising(old, A);
      await reprice(A);
      const again = (await expectStatus(submit(offers, over), 409)).error as Row; // the revision was refused too
      const bought = await expectStatus(revise(again, A), 201);
      const orders = await total('seller_orders');
      expect(await refused(submit(await basket(A, B)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: bought.clientIntentId } });
      expect(await total('seller_orders')).toBe(orders);
      expect(bought.orders).toHaveLength(1);
    });

    it('goes through when every revision was refused as well', async () => {
      const old = await whollyRefused(A);
      const { offers, over } = revising(old, A);
      await reprice(A);
      await expectStatus(submit(offers, over), 409);
      await expectStatus(submit(await basket(A)), 201);
    });

    it('stops a revision once the basket was bought afresh, also through a refused revision and in part', async () => {
      const single = await whollyRefused(A);
      const bought = await expectStatus(submit(await basket(A)), 201);
      const orders = await total('seller_orders');
      expect(await refused(revise(single, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: bought.clientIntentId });
      expect(await total('seller_orders')).toBe(orders);

      await cancel(bought.orders[0].sellerOrderId); // an open order for A alone would hold up the terms for A below
      sb.clock.advance(31 * MIN);
      const old = await whollyRefused(A, B);
      const { offers, over } = revising(old, A);
      await reprice(A);
      const again = (await expectStatus(submit(offers, over), 409)).error as Row;
      const both = await expectStatus(submit(await basket(A, B)), 201);
      for (const [purchase, maker] of [[old, B], [again, A]] as const) {
        expect(await refused(revise(purchase, maker), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: both.clientIntentId });
      }
      expect(await total('seller_orders')).toBe(orders + 2);
    });

    /** The same basket refused twice, as two devices would send it. Both refusals offer the same new terms. `gap` passes between them. */
    async function refusedTwice(makers: Basket[], gap = 0) {
      const late = await basket(...makers);
      const older = await whollyRefused(...makers);
      sb.clock.advance(gap);
      const newer = (await expectStatus(submit(late), 409)).error as Row;
      expect(newer).toMatchObject({ code: 'checkout_rejected', orders: [] });
      expect(newer.clientIntentId).not.toBe(older.clientIntentId);
      return { older, newer };
    }
    /** Runs `action`, lets the makers accept whatever it ordered, and counts the orders at each maker and all charges. */
    async function sold(action: () => Promise<unknown>) {
      const known = (await rows('SELECT id FROM seller_orders')).map((row) => row.id);
      const charges = sb.fake.chargeCount();
      await action();
      await settleAdmissions();
      const orders = await rows('SELECT id, maker_id FROM seller_orders WHERE NOT id = ANY($1::uuid[])', known);
      await releaseToMaker(sb);
      for (const { id, maker_id } of orders) expect((await accept(sb, maker_id === A.makerId ? P.makerA : P.makerB, id)).status).toBe(202);
      await drain(sb);
      const atA = orders.filter((order) => order.maker_id === A.makerId).length;
      return { A: atA, B: orders.length - atA, charges: sb.fake.chargeCount() - charges };
    }
    /** The same, for maker A alone. */
    async function bought(action: () => Promise<unknown>) {
      const all = await sold(action);
      return { orders: all.A, charges: all.charges - all.B };
    }

    describe.each([['one maker', [A]], ['two makers', [A, B]]] as [string, Basket[]][])('refused twice, then both revised, with %s', (_, makers) => {
      it.each(['older', 'newer'] as const)('buys once when the %s one is accepted first', async (which) => {
        const both = await refusedTwice(makers);
        const [first, second] = which === 'older' ? [both.older, both.newer] : [both.newer, both.older];
        expect(await bought(async () => {
          const receipt = await expectStatus(revise(first, A), 201);
          expect(await refused(revise(second, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
        })).toEqual({ orders: 1, charges: 1 });
      });

      it.each(['older', 'newer'] as const)('buys once when both are accepted together, the %s one sent first', async (which) => {
        const both = await refusedTwice(makers);
        const pair = which === 'older' ? [both.older, both.newer] : [both.newer, both.older];
        expect(await bought(async () => {
          const replies = await Promise.all(pair.map((purchase) => revise(purchase, A)));
          expect(replies.map((reply) => reply.status).sort()).toEqual([201, 409]);
        })).toEqual({ orders: 1, charges: 1 });
      });
    });

    it('buys once although the first refusal is over 30 minutes old when its new terms are accepted', async () => {
      const { older, newer } = await refusedTwice([A], 29 * MIN);
      sb.clock.advance(2 * MIN);
      expect(await bought(async () => {
        const expired = await refused(revise(older, A), 409, 'checkout_rejected'); // its offer has run out, and comes back with a new one
        expect(expired.rejected).toEqual([expect.objectContaining({ code: 'offer_expired' })]);
        await expectStatus(revise(expired, A), 201);
        await refused(revise(newer, A), 409, 'checkout_revision_not_available');
      })).toEqual({ orders: 1, charges: 1 });
    });

    /** Accepts new terms whose offer has run out, and returns the purchase that then carries the current ones. */
    const renewed = async (purchase: Row, maker: Basket) => {
      const expired = await refused(revise(purchase, maker), 409, 'checkout_rejected');
      expect(expired.rejected).toEqual([expect.objectContaining({ code: 'offer_expired' })]);
      return expired as Row;
    };

    describe.each([['one maker', [A]], ['two makers', [A, B]]] as [string, Basket[]][])('refused over 30 minutes ago, with %s', (_, makers) => {
      it('buys once when its new terms are accepted and the basket is then bought afresh', async () => {
        const old = await whollyRefused(...makers);
        sb.clock.advance(31 * MIN);
        expect(await bought(async () => {
          await expectStatus(revise(await renewed(old, A), A), 201);
          await refused(submit(await basket(...makers)), 409, 'purchase_in_progress');
        })).toEqual({ orders: 1, charges: 1 });
      });

      it.each(['revision', 'fresh purchase'] as const)('buys once when both arrive together, the %s sent first', async (which) => {
        const old = await whollyRefused(...makers);
        sb.clock.advance(31 * MIN);
        const current = await renewed(old, A);
        const fresh = await basket(...makers);
        const requests = [() => revise(current, A), () => submit(fresh)];
        if (which === 'fresh purchase') requests.reverse();
        expect(await bought(() => Promise.all(requests.map((request) => request())))).toEqual({ orders: 1, charges: 1 });
      });
    });

    it('counts the 30 minutes of a finished purchase from the newest thing bought or tried in it', async () => {
      const old = await whollyRefused(A, B);
      sb.clock.advance(20 * MIN);
      const receipt = await expectStatus(revise(await renewed(old, A), A), 201);
      await cancel(receipt.orders[0].sellerOrderId); // finished
      sb.clock.advance(29 * MIN);
      expect(await refused(submit(await basket(A, B)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: receipt.clientIntentId } });
      sb.clock.advance(2 * MIN);
      expect((await expectStatus(submit(await basket(A, B)), 201)).orders).toHaveLength(2);
    });

    it('counts them from a refused try as well, when something else in the purchase was bought', async () => {
      const offers = await basket(A, B);
      await reprice(B);
      const mixed = await expectStatus(submit(offers), 201);
      await cancel(mixed.orders[0].sellerOrderId);
      sb.clock.advance(20 * MIN);
      await renewed(mixed, B);
      sb.clock.advance(29 * MIN);
      expect(await refused(submit(await basket(A, B)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: mixed.clientIntentId } });
      sb.clock.advance(2 * MIN);
      expect((await expectStatus(submit(await basket(A, B)), 201)).orders).toHaveLength(2);
    });

    it('is blocked by an order from accepted terms for as long as it is open', async () => {
      const old = await whollyRefused(A, B);
      const receipt = await expectStatus(revise(old, A), 201);
      sb.clock.advance(31 * MIN);
      expect((await orderRow(receipt.orders[0].sellerOrderId)).status).toBe('held');
      expect(await refused(submit(await basket(A, B)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: receipt.clientIntentId } });
    });

    it('keeps to one of two refusals of the same basket, also for its other maker', async () => {
      const { older, newer } = await refusedTwice([A, B]);
      const receipt = await expectStatus(revise(older, B), 201);
      expect(await refused(revise(newer, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
      expect((await expectStatus(revise(older, A), 201)).orders).toHaveLength(1);
    });

    it('keeps to one of them also when its terms were tried once more in between', async () => {
      const { older, newer } = await refusedTwice([A, B]);
      const { offers, over } = revising(newer, A);
      await reprice(A);
      const again = (await expectStatus(submit(offers, over), 409)).error as Row;
      const receipt = await expectStatus(revise(older, B), 201);
      expect(await refused(revise(again, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
    });

    describe('one maker of a refused basket bought by itself', () => {
      /** The refusal whose terms for A are accepted: the first one, or a revision of it that was refused too. */
      const refusal = async (kind: string) => {
        const old = await whollyRefused(A, B);
        if (kind === 'refusal') return old;
        const { offers, over } = revising(old, A);
        await reprice(A);
        return (await expectStatus(submit(offers, over), 409)).error as Row;
      };
      describe.each(['refusal', 'refused revision'])('and the terms of a %s', (kind) => {
        it('buys once when the fresh purchase comes first', async () => {
          const old = await refusal(kind);
          expect(await bought(async () => {
            const fresh = await expectStatus(submit(await basket(A)), 201);
            expect(await refused(revise(old, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: fresh.clientIntentId });
          })).toEqual({ orders: 1, charges: 1 });
        });

        it('buys once when the new terms are accepted first', async () => {
          const old = await refusal(kind);
          expect(await bought(async () => {
            const receipt = await expectStatus(revise(old, A), 201);
            expect(await refused(submit(await basket(A)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: receipt.clientIntentId } });
          })).toEqual({ orders: 1, charges: 1 });
        });

        it.each([false, true])('buys once when both arrive together (fresh first: %s)', async (freshFirst) => {
          const old = await refusal(kind);
          const fresh = await basket(A);
          const requests = [() => revise(old, A), () => submit(fresh)];
          if (freshFirst) requests.reverse();
          expect(await bought(() => Promise.all(requests.map((request) => request())))).toEqual({ orders: 1, charges: 1 });
        });
      });

      it.each(['whole', 'part'] as const)('buys once when the part was refused too and both terms are accepted, those of the %s first', async (which) => {
        const late = await basket(A);
        const whole = await whollyRefused(A, B);
        const part = (await expectStatus(submit(late), 409)).error as Row;
        const [first, second] = which === 'whole' ? [whole, part] : [part, whole];
        expect(await bought(async () => {
          const receipt = await expectStatus(revise(first, A), 201);
          expect(await refused(revise(second, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
        })).toEqual({ orders: 1, charges: 1 });
      });

      it('leaves the other maker of the basket free, whichever was bought', async () => {
        const late = await basket(A);
        const whole = await whollyRefused(A, B);
        const part = (await expectStatus(submit(late), 409)).error as Row;
        expect((await expectStatus(revise(whole, B), 201)).orders).toHaveLength(1);
        expect((await expectStatus(revise(part, A), 201)).orders).toHaveLength(1);
      });

      it('is not hidden by having been bought as a repeat of something else', async () => {
        const late = await basket(A);
        const whole = await whollyRefused(A, B);
        const part = (await expectStatus(submit(late), 409)).error as Row;
        const repeat = await expectStatus(submit(await basket(A), { repeatOf: part.clientIntentId }), 201);
        expect(await refused(revise(whole, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: repeat.clientIntentId });
      });
    });

    /** Sends the requests together, held at the lock that every purchase of this customer takes, so that they queue up in this order. */
    async function inOrder(...requests: (() => Promise<Reply>)[]): Promise<Reply[]> {
      const holder = await db.connect();
      const running: Promise<Reply>[] = [];
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`checkout:purchases:${P.buyer1}:${MARKET}`]);
        for (const request of requests) {
          running.push(request());
          await blocked(running.length);
        }
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      return Promise.all(running);
    }

    // Ahmed Salah's decision (2026-12-23, awaiting Abdulrahman Ibrahim): old terms are not taken once the same food was bought in another basket.
    describe('the same food bought from the same maker in another basket', () => {
      const from = async ({ makerId }: Basket, ...lines: [listing: string, quantity: number][]) => ({
        makerId, lines: await Promise.all(lines.map(async ([listing, quantity]) => ({ listingVersionId: await published(listing), quantity }))),
      });
      const maamoul = C.listings.maamoul;
      const sweets = C.listings.ghorayeba;
      const withB = async () => offersFor([await from(A, [maamoul, 1]), await from(B, [sweets, 1])]);
      const withExtra = async () => offersFor([await from(A, [cookies, 1], [maamoul, 1])]);
      const both = async () => offersFor([await from(B, [sweets, 1]), await from(A, [maamoul, 3], [cookies, 2])]);
      const blockedBy = async (attempt: Promise<Reply>, other: Row) =>
        expect(await refused(attempt, 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: other.clientIntentId });
      it('also stops a repeat of the refused purchase, and the bigger basket it names can then be repeated with the smaller one', async () => {
        for (const bigger of [withB, withExtra, both]) {
          const old = await whollyRefused(A);
          const receipt = await expectStatus(submit(await bigger()), 201);
          const error = await refused(submit(await basket(A), { repeatOf: old.clientIntentId }), 409, 'purchase_in_progress');
          expect(error.purchase.clientIntentId).toBe(receipt.clientIntentId);
          expect((await expectStatus(submit(await basket(A), { repeatOf: receipt.clientIntentId }), 201)).orders).toHaveLength(1);
          for (const { id } of await rows(`SELECT id FROM seller_orders WHERE status = 'held'`)) await cancel(id);
          sb.clock.advance(31 * MIN);
        }
      });

      const allRefused = async (offers: Row[]) => {
        await reprice(A, B);
        const { error } = await expectStatus(submit(offers), 409);
        expect(error).toMatchObject({ code: 'checkout_rejected', orders: [] });
        return error as Row;
      };

      describe.each([['with another maker', withB], ['with an extra item', withExtra], ['with more of it, an extra item and another maker', both]])('%s', (_, other) => {
        it('is not bought again by accepting the old terms', async () => {
          const old = await whollyRefused(A);
          expect(await bought(async () => {
            const receipt = await expectStatus(submit(await other()), 201);
            await blockedBy(revise(old, A), receipt);
          })).toEqual({ orders: 1, charges: 1 });
        });

        it('is decided by which arrived first when both arrive together: the other basket', async () => {
          const old = await whollyRefused(A);
          const offers = await other();
          expect(await bought(async () => {
            const [receipt, late] = await inOrder(() => submit(offers), () => revise(old, A));
            await blockedBy(Promise.resolve(late), await expectStatus(receipt, 201));
          })).toEqual({ orders: 1, charges: 1 });
        });

        it('is decided by which arrived first when both arrive together: the old terms, after which another basket stays allowed', async () => {
          const old = await whollyRefused(A);
          const offers = await other();
          expect(await bought(async () => {
            for (const reply of await inOrder(() => revise(old, A), () => submit(offers))) await expectStatus(reply, 201);
          })).toEqual({ orders: 2, charges: 2 });
        });
      });

      it('holds back only that maker of a refused basket', async () => {
        const old = await whollyRefused(A, B);
        const receipt = await expectStatus(submit(await withExtra()), 201);
        await blockedBy(revise(old, A), receipt);
        expect((await expectStatus(revise(old, B), 201)).orders).toHaveLength(1);
      });

      it('was not bought if its maker refused, even though another maker of that basket took theirs', async () => {
        const late = await withB();
        const old = await whollyRefused(A);
        expect(await bought(async () => {
          const mixed = await expectStatus(submit(late), 201);
          expect(mixed).toMatchObject({ orders: [{ makerId: B.makerId }], rejected: [{ makerId: A.makerId }] });
          const receipt = await expectStatus(revise(old, A), 201);
          await blockedBy(revise(mixed, A), receipt);
        })).toEqual({ orders: 1, charges: 1 });
      });

      it('counts when it was bought by accepting new terms for the other basket, and names that acceptance', async () => {
        const late = await both();
        const old = await whollyRefused(A);
        const big = await allRefused(late);
        const current = (await expectStatus(revise(old, A), 409)).error as Row; // the price moved again, so this only returns the newest terms
        expect(current.rejected).toEqual([expect.objectContaining({ code: 'offer_changed' })]);
        expect(await bought(async () => {
          const receipt = await expectStatus(revise(big, A), 201);
          await blockedBy(revise(current, A), receipt);
        })).toEqual({ orders: 1, charges: 1 });
      });

      it('is still named as what was bought when the other maker of that basket was accepted later', async () => {
        const late = await both();
        const old = await whollyRefused(A);
        const big = await allRefused(late);
        const receipt = await expectStatus(revise(big, A), 201);
        await cancel(receipt.orders[0].sellerOrderId);
        sb.clock.advance(20 * MIN);
        await expectStatus(revise(await renewed(big, B), B), 201);
        sb.clock.advance(15 * MIN); // so only the other maker's part is still in progress
        await blockedBy(revise(old, A), receipt);
      });

      it('leaves the old terms free when only the other maker of that basket was accepted', async () => {
        const late = await both();
        const old = await whollyRefused(A);
        const big = await allRefused(late);
        await expectStatus(revise(big, B), 201);
        const current = (await expectStatus(revise(old, A), 409)).error as Row;
        expect(current).toMatchObject({ code: 'checkout_rejected' });
        expect((await expectStatus(revise(current, A), 201)).orders).toHaveLength(1);
      });

      it('counts while its maker is undecided or needs attention', async () => {
        const old = await whollyRefused(A);
        const { receipt } = await register(await withB());
        await blockedBy(revise(old, A), receipt);
        sb.clock.advance(31 * MIN); // for as long as it takes
        await blockedBy(revise(old, A), receipt);
        await db.query(`UPDATE checkout_children SET status = 'needs_attention', decided_at = $2 WHERE session_id = $1 AND maker_id = $3`, [receipt.sessionId, sb.clock.now(), A.makerId]);
        await blockedBy(revise(old, A), receipt);
        await db.query(`UPDATE checkout_children SET status = 'rejected', outcome = '{"code":"synthetic"}', decided_at = $2 WHERE session_id = $1`, [receipt.sessionId, sb.clock.now()]);
        expect((await expectStatus(revise(await renewed(old, A), A), 201)).orders).toHaveLength(1);
      });

      it('counts for 30 minutes once that purchase is finished, and for as long as it is open', async () => {
        const old = await whollyRefused(A);
        const { orders, ...receipt } = await expectStatus(submit(await withExtra()), 201);
        sb.clock.advance(31 * MIN);
        expect((await orderRow(orders[0].sellerOrderId)).status).toBe('held');
        await blockedBy(revise(old, A), receipt);
        await cancel(orders[0].sellerOrderId);
        expect((await expectStatus(revise(await renewed(old, A), A), 201)).orders).toHaveLength(1);

        sb.clock.advance(31 * MIN);
        for (const { id } of await rows(`SELECT id FROM seller_orders WHERE status = 'held'`)) await cancel(id);
        const next = await whollyRefused(A);
        const finished = await expectStatus(submit(await withExtra()), 201);
        await cancel(finished.orders[0].sellerOrderId);
        sb.clock.advance(29 * MIN);
        await blockedBy(revise(next, A), finished);
        sb.clock.advance(2 * MIN);
        expect((await expectStatus(revise(await renewed(next, A), A), 201)).orders).toHaveLength(1);
      });

      it('counts the 30 minutes from the newest thing tried anywhere in that purchase', async () => {
        const late = await both();
        const old = await whollyRefused(A);
        const big = await allRefused(late);
        const receipt = await expectStatus(revise(big, A), 201);
        await cancel(receipt.orders[0].sellerOrderId);
        sb.clock.advance(20 * MIN);
        await renewed(big, B);
        sb.clock.advance(29 * MIN);
        await blockedBy(revise(old, A), receipt);
        sb.clock.advance(2 * MIN);
        const current = (await expectStatus(revise(old, A), 409)).error as Row;
        expect(current.code).toBe('checkout_rejected');
        expect((await expectStatus(revise(current, A), 201)).orders).toHaveLength(1);
      });

      it('does not count when another customer bought it', async () => {
        await setupPayment(sb, P.buyer2);
        const old = await whollyRefused(A);
        const { offers } = await expectStatus(call(P.buyer2, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [await from(A, [maamoul, 1], [cookies, 1])] }), 200);
        const other = await expectStatus(call(P.buyer2, 'POST', '/v1/checkouts', checkoutBody(offers)), 201);
        expect((await expectStatus(revise(old, A), 201)).orders).toHaveLength(1);
        await expectStatus(call(P.buyer2, 'POST', `/v1/orders/${other.orders[0].sellerOrderId}/cancel`, { expectedVersion: 1 }), 200);
      });

      it.each([['fewer of it', [[C.listings.maamoul, 2]]], ['only one of two items', [[C.listings.maamoul, 1], ['cookies', 1]]]] as [string, [string, number][]][])(
        'does not count when %s was bought', async (_, wanted) => {
          const late = await offersFor([await from(A, ...wanted.map(([listing, quantity]) => [listing === 'cookies' ? cookies : listing, quantity] as [string, number]))]);
          await reprice(A);
          const old = (await expectStatus(submit(late), 409)).error as Row;
          await expectStatus(submit(await withB()), 201); // one box, and no cookies
          expect((await expectStatus(revise(old, A), 201)).orders).toHaveLength(1);
        });

      it('does not hold back a deliberate repeat of a bigger basket that went through', async () => {
        const once = await expectStatus(submit(await withExtra()), 201);
        const late = await withExtra();
        await reprice(A);
        sb.clock.advance(1000);
        const again = (await expectStatus(submit(late, { repeatOf: once.clientIntentId }), 409)).error as Row;
        expect((await expectStatus(revise(again, A), 201)).orders).toHaveLength(1);
      });

      it('means the same slot and variant for a dated order', async () => {
        const option = (optionKey: string, priceMinor: number) => ({
          optionKey, label: `${optionKey} (synthetic)`, priceMinor, ingredients: ['flour', 'eggs'], allergensDeclared: ['egg'], crossContact: ['sesame'],
          allergenInfoComplete: true, enabled: true, methods: ['pickup'], orderTypes: ['preorder', 'custom'], workUnits: 1,
        });
        const priced = async (minor: number) => { cake = await setOptions(P.makerA, C.listings.brownies, `Cake at ${minor}`, [option('cake-8in', minor), option('cake-10in', minor + 500)]); };
        const dated = async (slotId: string, optionKey = 'cake-8in') => ({ makerId: A.makerId, kind: 'preorder', slotId, lines: [{ listingVersionId: cake, optionKey, quantity: 1 }] });
        await priced(2500);
        const [day, nextDay] = [await slot('2027-03-16'), await slot('2027-03-17')];
        const late = await offersFor([await dated(day)]);
        await priced(2600);
        const old = (await expectStatus(submit(late), 409)).error as Row;
        const sweetsToo = await from(B, [sweets, 1]);
        for (const [slotId, optionKey] of [[nextDay, 'cake-8in'], [day, 'cake-10in']] as const) {
          await expectStatus(submit(await offersFor([await dated(slotId, optionKey), sweetsToo])), 201);
        }
        const same = await offersFor([await dated(day), sweetsToo]);
        const saved = await db.query('SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = $1', [A.makerId]);
        const receipt = await expectStatus(submit(same), 201);
        await blockedBy(revise(old, A), receipt);
        await cancel(receipt.orders.find((order: Row) => order.makerId === A.makerId).sellerOrderId);
        sb.clock.advance(31 * MIN);
        for (const { id } of await rows(`SELECT id FROM seller_orders WHERE status = 'held' AND session_id = $1`, receipt.sessionId)) await cancel(id);
        // The other day and the other variant are still open, and do not count.
        expect((await expectStatus(revise(await renewed(old, A), A), 201)).orders).toHaveLength(1);
        expect((await rows('SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = $1', A.makerId))[0].n).toBe(saved.rows[0].n + 2);
      });
    });

    // One wish, one order: the coordinator applied Ahmed Salah's decisions of 2026-12-23 to repeats as well, awaiting Abdulrahman Ibrahim.
    /** A repeat that is refused because `receipt` already bought the same. The answer has to name it, with a reason that the apps can show. */
    const stopped = async (attempt: Promise<Reply> | Reply, receipt: Row) => {
      const error = await refused(attempt, 409, 'purchase_in_progress');
      expect(error).toMatchObject({ purchase: { clientIntentId: receipt.clientIntentId }, differs: expect.arrayContaining([expect.any(String)]) });
      return error as Row;
    };
    const end = async (purchase: Row, how: 'declined' | 'canceled') => {
      if (how === 'canceled') for (const id of orderIds(purchase)) await cancel(id);
      else {
        await releaseToMaker(sb);
        for (const { sellerOrderId: id, makerId } of purchase.orders) {
          await expectStatus(call(makerId === A.makerId ? P.makerA : P.makerB, 'POST', `/v1/orders/${id}/decline`, { expectedVersion: (await orderRow(id)).version, reason: 'Oven broken' }), 200);
        }
      }
    };

    /** Ends what is open and passes the 30 minutes, so that the next round of a case starts afresh. */
    const clear = async () => {
      await end({ orders: (await rows(`SELECT id, maker_id FROM seller_orders WHERE status IN ('held', 'maker_pending')`)).map((order) => ({ sellerOrderId: order.id, makerId: order.maker_id })) }, 'declined');
      sb.clock.advance(31 * MIN);
    };

    describe.each([['one maker', [A]], ['two makers', [A, B]]] as [string, Basket[]][])('a refused purchase repeated with repeatOf, with %s', (_, makers) => {
      const repeating = async (purchase: Row) => {
        const offers = await basket(...makers);
        return () => submit(offers, { repeatOf: purchase.clientIntentId });
      };

      it('buys once when the repeat was bought and the old terms are accepted after it', async () => {
        const old = await whollyRefused(...makers);
        const repeat = await repeating(old);
        expect(await bought(async () => {
          const receipt = await expectStatus(repeat(), 201);
          expect(await refused(revise(old, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
        })).toEqual({ orders: 1, charges: 1 });
      });

      it.each(['old', 'repeated'] as const)('buys once when the repeat was refused too and both terms are accepted, the %s ones first', async (which) => {
        const late = await basket(...makers);
        const old = await whollyRefused(...makers);
        sb.clock.advance(1000);
        const repeated = (await expectStatus(submit(late, { repeatOf: old.clientIntentId }), 409)).error as Row;
        sb.clock.advance(1000);
        const [first, second] = which === 'old' ? [old, repeated] : [repeated, old];
        expect(await bought(async () => {
          const receipt = await expectStatus(revise(first, A), 201);
          expect(await refused(revise(second, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
        })).toEqual({ orders: 1, charges: 1 });
      });

      it('buys once when the old terms were accepted and the refused purchase is then repeated', async () => {
        const old = await whollyRefused(...makers);
        const repeat = await repeating(old);
        expect(await bought(async () => {
          const receipt = await expectStatus(revise(old, A), 201);
          sb.clock.advance(1000);
          await stopped(repeat(), receipt);
        })).toEqual({ orders: 1, charges: 1 });
      });

      it('buys once when it is repeated twice, one after the other or together', async () => {
        for (const together of [false, true]) {
          const old = await whollyRefused(...makers);
          const pair = [await repeating(old), await repeating(old)];
          expect(await bought(async () => {
            const [first, second] = together ? await inOrder(...pair) : [await pair[0](), await pair[1]()];
            await stopped(second, await expectStatus(first, 201));
          })).toEqual({ orders: 1, charges: 1 });
          sb.clock.advance(31 * MIN);
        }
      });

      it.each(['fresh', 'repeat'] as const)('buys once when it is repeated and the basket is bought afresh, one after the other or together, the %s one first', async (which) => {
        for (const together of [false, true]) {
          const old = await whollyRefused(...makers);
          const offers = await basket(...makers);
          const pair = [() => submit(offers), await repeating(old)];
          if (which === 'repeat') pair.reverse();
          expect(await bought(async () => {
            const [first, second] = together ? await inOrder(...pair) : [await pair[0](), await pair[1]()];
            const receipt = await expectStatus(first, 201);
            if (which === 'fresh') await stopped(second, receipt);
            else expect(await expectStatus(second, 201)).toMatchObject({ claimedBy: receipt.clientIntentId, sessionId: receipt.sessionId }); // answered with the same purchase
          })).toEqual({ orders: 1, charges: 1 });
          sb.clock.advance(31 * MIN);
        }
      });

      it('can be repeated until one goes through, also from a repeat, and then no more', async () => {
        const late = [await basket(...makers), await basket(...makers)];
        const old = await whollyRefused(...makers);
        const again = (await expectStatus(submit(late[0], { repeatOf: old.clientIntentId }), 409)).error as Row;
        const third = (await expectStatus(submit(late[1], { repeatOf: again.clientIntentId }), 409)).error as Row;
        const repeats = await Promise.all([again, old, again, third].map(repeating));
        expect(await bought(async () => {
          const receipt = await expectStatus(repeats[0](), 201);
          for (const repeat of repeats.slice(1)) await stopped(repeat(), receipt);
        })).toEqual({ orders: 1, charges: 1 });
      });

      it.each(['open', 'declined', 'canceled'] as const)('leaves a way to buy it again at once: repeating the purchase that the refusal names, its order %s', async (state) => {
        for (const how of ['fresh', 'terms'] as const) {
          const old = await whollyRefused(...makers);
          const first = await expectStatus(how === 'fresh' ? submit(await basket(...makers)) : revise(old, A), 201);
          if (state !== 'open') await end(first, state);
          await reprice(...makers); // so that a fresh purchase is not just answered with the first
          await stopped((await repeating(old))(), first);
          await stopped(submit(await basket(...makers)), first);
          const second = await expectStatus(submit(await basket(...makers), { repeatOf: first.clientIntentId }), 201);
          expect(second.orders).toHaveLength(makers.length);
          expect(second.claimedBy).toBeUndefined();
          for (const { id } of await rows(`SELECT id FROM seller_orders WHERE status = 'held'`)) await cancel(id);
          sb.clock.advance(31 * MIN);
        }
      });

      it('may be repeated again 30 minutes after what it led to is finished, and not while that is open', async () => {
        const old = await whollyRefused(...makers);
        const receipt = await expectStatus(revise(old, A), 201);
        sb.clock.advance(31 * MIN);
        await stopped((await repeating(old))(), receipt);
        await cancel(receipt.orders[0].sellerOrderId);
        expect((await expectStatus((await repeating(old))(), 201)).orders).toHaveLength(makers.length);
      });

      it.each(['repeat', 'terms'] as const)('decides by which arrived first when both arrive together: the %s', async (which) => {
        const old = await whollyRefused(...makers);
        const repeat = await repeating(old);
        const accepting = () => revise(old, A);
        expect(await bought(async () => {
          const [first, second] = await inOrder(...(which === 'repeat' ? [repeat, accepting] : [accepting, repeat]));
          const receipt = await expectStatus(first, 201);
          if (which === 'terms') await stopped(second, receipt);
          else expect(await refused(second, 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
        })).toEqual({ orders: 1, charges: 1 });
      });
    });

    it('takes a repeat of a refused repeat as the same second order, not as a third', async () => {
      const once = await expectStatus(submit(await basket(A)), 201);
      const [late, later] = [await basket(A), await basket(A)];
      await reprice(A);
      sb.clock.advance(1000);
      const second = (await expectStatus(submit(late, { repeatOf: once.clientIntentId }), 409)).error as Row;
      sb.clock.advance(1000);
      const again = (await expectStatus(submit(later, { repeatOf: second.clientIntentId }), 409)).error as Row;
      const receipt = await expectStatus(revise(again, A), 201); // beside the first order, which it is meant to repeat
      expect(await refused(revise(second, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
    });

    it('forgets a finished purchase after 30 minutes, also one bought by accepting new terms', async () => {
      for (const buy of [async () => submit(await basket(A)), async () => revise(await whollyRefused(A), A)]) {
        const { orders } = await expectStatus(buy(), 201);
        await cancel(orders[0].sellerOrderId);
        sb.clock.advance(29 * MIN);
        const { status, body } = await submit(await basket(A)); // the same terms are answered with the purchase itself, others with a refusal
        expect(status === 201 ? body.claimedBy : body.error.purchase.clientIntentId).toEqual(expect.any(String));
        sb.clock.advance(2 * MIN);
        const next = await expectStatus(submit(await basket(A)), 201);
        expect(next.orders).toHaveLength(1);
        expect(next.claimedBy).toBeUndefined();
        await cancel(next.orders[0].sellerOrderId);
        sb.clock.advance(31 * MIN);
      }
    });

    it('lets a second repeat of the same purchase be revised beside the first', async () => {
      const once = await expectStatus(submit(await basket(A)), 201);
      const late = await basket(A);
      sb.clock.advance(1000);
      await expectStatus(submit(await basket(A), { repeatOf: once.clientIntentId }), 201);
      await reprice(A);
      const again = (await expectStatus(submit(late, { repeatOf: once.clientIntentId }), 409)).error as Row;
      expect((await expectStatus(revise(again, A), 201)).orders).toHaveLength(1);
    });

    it('lets a refused deliberate repeat be revised, also a repeat of a repeat', async () => {
      const once = await expectStatus(submit(await basket(A)), 201);
      const [late, later] = [await basket(A), await basket(A)];
      await reprice(A);
      sb.clock.advance(1000);
      const twice = (await expectStatus(submit(late, { repeatOf: once.clientIntentId }), 409)).error as Row;
      const again = await expectStatus(revise(twice, A), 201);
      expect(again.orders).toHaveLength(1);
      sb.clock.advance(1000);
      const third = (await expectStatus(submit(later, { repeatOf: again.clientIntentId }), 409)).error as Row;
      expect((await expectStatus(revise(third, A), 201)).orders).toHaveLength(1);
    });

    it('does not exempt a repeat from a purchase it does not repeat', async () => {
      const [late, repeat] = [await basket(A), await basket(A)];
      const first = await whollyRefused(A);
      const other = (await expectStatus(submit(late), 409)).error as Row;
      const again = (await expectStatus(submit(repeat, { repeatOf: other.clientIntentId }), 409)).error as Row;
      const receipt = await expectStatus(revise(first, A), 201);
      expect(await refused(revise(again, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
    });

    it('still lets a refused purchase be revised after a fresh one that was refused too, but not after a repeat that was bought', async () => {
      const late = await basket(A);
      const old = await whollyRefused(A);
      await expectStatus(submit(late), 409); // the old price again, so refused as well
      await expectStatus(revise(old, A), 201);

      for (const { id } of await rows(`SELECT id FROM seller_orders WHERE status = 'held'`)) await cancel(id);
      sb.clock.advance(31 * MIN);
      const first = await whollyRefused(A);
      // Ahmed Salah's decision (2026-12-23, awaiting Abdulrahman Ibrahim): repeating a refused purchase is the same wish tried again.
      const repeat = await expectStatus(submit(await basket(A), { repeatOf: first.clientIntentId }), 201);
      expect(await refused(revise(first, A), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: repeat.clientIntentId });
    });

    it('is still blocked by a purchase that has no maker on record', async () => {
      const old = await whollyRefused(A);
      const odd = randomUUID();
      await withTx(db, async (tx) => {
        const { rows: [session] } = await tx.query(
          `INSERT INTO checkout_sessions (customer_id, market_id, client_intent_id, body_digest, payment_method_ref, basket_digest, basket_contents_digest, terms_digests,
             status, created_at, processing_receipt)
           SELECT customer_id, market_id, $2, body_digest, payment_method_ref, basket_digest, basket_contents_digest, terms_digests, status, created_at, processing_receipt
           FROM checkout_sessions WHERE client_intent_id = $1 RETURNING *`, [old.clientIntentId, odd]);
        const { rows: [head] } = await tx.query(
          `UPDATE purchase_claim_heads SET generation = generation + 1 WHERE customer_id = $1 AND market_id = $2 AND basket_contents_digest = $3 RETURNING generation`,
          [session.customer_id, session.market_id, session.basket_contents_digest]);
        await tx.query(
          `INSERT INTO purchase_claims (customer_id, market_id, basket_contents_digest, generation, session_id, basket_digest, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [session.customer_id, session.market_id, session.basket_contents_digest, head.generation, session.id, session.basket_digest, session.created_at]);
      });
      expect(await refused(submit(await basket(A)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: odd } });
    });

    it('lets only one of a revision and a fresh purchase through when they arrive together', async () => {
      for (let round = 0; round < 4; round += 1) {
        const old = await whollyRefused(A, B);
        const fresh = await basket(A, B);
        const before = (await rows('SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = $1', A.makerId))[0].n;
        const requests = [() => revise(old, A), () => submit(fresh)];
        if (round % 2) requests.reverse();
        await Promise.all(requests.map((request) => request()));
        await settleAdmissions();
        expect((await rows('SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = $1', A.makerId))[0].n).toBe(before + 1);
        for (const { id } of await rows(`SELECT id FROM seller_orders WHERE status = 'held'`)) await cancel(id);
        sb.clock.advance(31 * MIN);
      }
    });

    it.each(['a fresh purchase', 'new terms'] as const)('is not held back by an old finished purchase because a repeat of that was just refused: %s', async (which) => {
      const old = await expectStatus(submit(await basket(A)), 201);
      await cancel(old.orders[0].sellerOrderId);
      sb.clock.advance(31 * MIN);
      const late = await basket(A);
      const other = await whollyRefused(A);
      await refused(submit(late, { repeatOf: old.clientIntentId }), 409, 'checkout_rejected');
      const receipt = await expectStatus(which === 'new terms' ? revise(other, A) : submit(await basket(A)), 201);
      expect(receipt.orders).toHaveLength(1);
      expect(receipt.claimedBy).toBeUndefined();
      await cancel(receipt.orders[0].sellerOrderId);
      sb.clock.advance(31 * MIN);
    });

    it('lets the maker who refused be bought from the first purchase and from a deliberate repeat of it', async () => {
      const [offers, late] = [await basket(A, B), await basket(A, B)];
      await reprice(B);
      const first = await expectStatus(submit(offers), 201); // only A sells
      expect(first).toMatchObject({ orders: [{ makerId: A.makerId }], rejected: [{ makerId: B.makerId }] });
      sb.clock.advance(1000);
      const repeat = await expectStatus(submit(await basket(A, B), { repeatOf: first.clientIntentId }), 201);
      expect(repeat.orders).toHaveLength(2);
      const again = await expectStatus(submit(late, { repeatOf: first.clientIntentId }), 201); // B's old price once more
      expect(again.orders).toHaveLength(1);
      expect((await expectStatus(revise(first, B), 201)).orders).toHaveLength(1);
      expect((await expectStatus(revise(again, B), 201)).orders).toHaveLength(1);
    });

    // A repeat may name a purchase that sold only part of its basket. Then it asks for that part again, and for the rest as before.
    describe.each([['A', A, B], ['B', B, A]] as [string, Basket, Basket][])('the whole basket repeated from a purchase that sold only %s', (name, part, rest) => {
      const again = async (purchase: Row) => {
        const offers = await basket(A, B);
        return () => submit(offers, { repeatOf: purchase.clientIntentId });
      };
      /** Tries the terms of a refusal whose price has changed since, and returns the purchase that carries the current ones. */
      const priced = async (purchase: Row) => await refused(revise(purchase, rest), 409, 'checkout_rejected') as Row;
      const counted = (ofPart: number, ofRest: number) => ({ A: name === 'A' ? ofPart : ofRest, B: name === 'A' ? ofRest : ofPart, charges: ofPart + ofRest });
      const replaced = async (attempt: Promise<Reply> | Reply, by: Row) =>
        expect(await refused(attempt, 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: by.clientIntentId });

      it.each([false, true])('does not sell the rest again from the old terms (together: %s)', async (together) => {
        const old = await whollyRefused(A, B);
        expect(await sold(async () => {
          const accepted = await expectStatus(revise(old, part), 201);
          sb.clock.advance(1000);
          const steps = [await again(accepted), () => revise(old, rest)];
          const [repeat, terms] = together ? await inOrder(...steps) : [await steps[0](), await steps[1]()];
          const receipt = await expectStatus(repeat, 201);
          expect(receipt.orders).toHaveLength(2);
          await replaced(terms, receipt);
        })).toEqual(counted(2, 1));
      });

      it.each([false, true])('is stopped when the old terms sold the rest first (together: %s)', async (together) => {
        const old = await whollyRefused(A, B);
        expect(await sold(async () => {
          const accepted = await expectStatus(revise(old, part), 201);
          sb.clock.advance(1000);
          const steps = [() => revise(old, rest), await again(accepted)];
          const [terms, repeat] = together ? await inOrder(...steps) : [await steps[0](), await steps[1]()];
          await stopped(repeat, await expectStatus(terms, 201));
        })).toEqual(counted(1, 1));
      });

      it.each(['open', 'declined', 'canceled'] as const)('names what can then be repeated at once, also with both sold from the old terms, the orders %s', async (state) => {
        const old = await whollyRefused(A, B);
        const first = await expectStatus(revise(old, part), 201);
        sb.clock.advance(1000);
        const second = await expectStatus(revise(old, rest), 201);
        if (state !== 'open') await end({ orders: [...first.orders, ...second.orders] }, state);
        // The newest of the two, whichever way it is asked.
        await stopped(submit(await basket(A, B), { repeatOf: old.clientIntentId }), second);
        await stopped((await again(first))(), second);
        await reprice(A, B);
        await stopped(submit(await basket(A, B)), second);
        expect((await expectStatus((await again(second))(), 201)).orders).toHaveLength(2);
      });

      it('sells the rest once when the repeat was refused too, by either terms or by another repeat', async () => {
        for (const how of ['old terms', 'new terms', 'repeat'] as const) {
          const old = await whollyRefused(A, B);
          expect(await sold(async () => {
            const accepted = await expectStatus(revise(old, part), 201);
            sb.clock.advance(1000);
            const late = await again(accepted);
            await reprice(A, B);
            const failed = (await expectStatus(late(), 409)).error as Row;
            expect(failed.rejected).toHaveLength(2);
            sb.clock.advance(1000);
            if (how === 'repeat') {
              const receipt = await expectStatus((await again(failed))(), 201);
              await replaced(revise(failed, rest), receipt);
              await replaced(revise(old, rest), receipt);
            } else {
              const [one, other] = how === 'old terms' ? [await priced(old), failed] : [failed, old];
              const receipt = await expectStatus(revise(one, rest), 201);
              await replaced(revise(other, rest), receipt);
              await stopped((await again(failed))(), receipt);
            }
          })).toEqual(how === 'repeat' ? counted(2, 1) : counted(1, 1));
          await clear();
        }
      });

      it('leaves the rest free, once, when the repeat sold only the same part again', async () => {
        for (const from of ['old', 'repeat'] as const) {
          const old = await whollyRefused(A, B);
          const accepted = await expectStatus(revise(old, part), 201);
          sb.clock.advance(1000);
          const late = await again(accepted);
          await reprice(rest);
          const mixed = await expectStatus(late(), 201);
          expect(mixed).toMatchObject({ orders: [{ makerId: part.makerId }], rejected: [{ makerId: rest.makerId }] });
          sb.clock.advance(1000);
          const [one, other] = from === 'old' ? [await priced(old), mixed] : [mixed, old];
          const receipt = await expectStatus(revise(one, rest), 201);
          await replaced(revise(other, rest), receipt);
          await clear();
        }
      });

      it('is stopped when the whole basket was bought since, also together, and names that purchase', async () => {
        for (const how of ['open', 'declined', 'canceled', 'together'] as const) {
          const first = await expectStatus(submit(await basket(part)), 201);
          sb.clock.advance(1000);
          const offers = await basket(A, B);
          const repeat = await again(first);
          let whole: Row;
          if (how === 'together') {
            const [bothSold, stoppedOne] = await inOrder(() => submit(offers), repeat);
            whole = await expectStatus(bothSold, 201);
            await stopped(stoppedOne, whole);
          } else {
            whole = await expectStatus(submit(offers), 201);
            if (how !== 'open') await end(whole, how);
            await stopped(repeat(), whole);
          }
          expect((await expectStatus((await again(whole))(), 201)).orders).toHaveLength(2);
          await clear();
        }
      });

      it('is stopped when the rest was bought by itself since, and the newest of those purchases can be repeated', async () => {
        const old = await whollyRefused(A, B);
        const first = await expectStatus(submit(await basket(part)), 201);
        sb.clock.advance(1000);
        const second = await expectStatus(submit(await basket(rest)), 201);
        await stopped((await again(old))(), second);
        await stopped((await again(first))(), second);
        expect((await expectStatus((await again(second))(), 201)).orders).toHaveLength(2);
      });

      it('is stopped by the rest that is still open, also when what it repeats was finished long ago', async () => {
        await whollyRefused(A, B);
        const open = await expectStatus(submit(await basket(rest)), 201);
        sb.clock.advance(1000);
        const finished = await expectStatus(submit(await basket(part)), 201);
        await end(finished, 'canceled');
        sb.clock.advance(31 * MIN);
        await stopped((await again(finished))(), open);
        expect((await expectStatus((await again(open))(), 201)).orders).toHaveLength(2);
      });

      it('goes through, for the rest once, when only the same part was bought since', async () => {
        const old = await whollyRefused(A, B);
        const first = await expectStatus(submit(await basket(part)), 201);
        sb.clock.advance(1000);
        await expectStatus(submit(await basket(part), { repeatOf: first.clientIntentId }), 201);
        sb.clock.advance(1000);
        const receipt = await expectStatus((await again(first))(), 201);
        expect(receipt.orders).toHaveLength(2);
        await replaced(revise(old, rest), receipt);
      });

      it('names what can be repeated when one maker sold by the old terms and the other by itself', async () => {
        const old = await whollyRefused(A, B);
        const terms = await expectStatus(revise(old, part), 201);
        sb.clock.advance(1000);
        const alone = await expectStatus(submit(await basket(rest)), 201);
        await stopped((await again(old))(), terms);
        await stopped((await again(alone))(), terms);
        expect((await expectStatus((await again(terms))(), 201)).orders).toHaveLength(2);
      });
    });

    it('stops a repeat of a refused purchase when one of its makers already sold the same, and not when only another customer bought it', async () => {
      const old = await whollyRefused(A, B);
      const other = await expectStatus(call(P.buyer2, 'POST', '/v1/checkout/preview', {
        marketId: MARKET, sellers: [{ makerId: A.makerId, lines: [{ listingVersionId: await published(A.lines[0].listingId), quantity: 1 }] }],
      }), 200);
      const theirs = (await expectStatus(call(P.buyer2, 'POST', '/v1/checkouts', checkoutBody(other.offers)), 201)).orders[0].sellerOrderId;
      const late = await basket(A, B);
      await reprice(A, B);
      const again = (await expectStatus(submit(late, { repeatOf: old.clientIntentId }), 409)).error as Row; // refused for its price, not for the other customer
      expect(again.code).toBe('checkout_rejected');
      await expectStatus(call(P.buyer2, 'POST', `/v1/orders/${theirs}/cancel`, { expectedVersion: (await orderRow(theirs)).version }), 200);
      for (const maker of [A, B]) {
        const part = await expectStatus(submit(await basket(maker)), 201);
        const error = await stopped(submit(await basket(A, B), { repeatOf: old.clientIntentId }), part);
        const whole = await expectStatus(submit(await basket(A, B), { repeatOf: error.purchase.clientIntentId }), 201);
        expect(whole.orders).toHaveLength(2);
        for (const id of [...orderIds(part), ...orderIds(whole)]) await cancel(id);
        sb.clock.advance(31 * MIN);
      }
    });

    it('lets a refused purchase of one maker be repeated when that maker did not sell the bigger basket it came from either', async () => {
      const first = await basket(A, B);
      const old = await whollyRefused(A, B);
      const { offers, over } = revising(old, A);
      await reprice(A);
      const part = (await expectStatus(submit(offers, over), 409)).error as Row; // A's terms, refused as well
      const [current] = await basket(B);
      const other = await expectStatus(submit([first.find((offer) => offer.makerId === A.makerId)!, current]), 201); // only B sells
      expect(other).toMatchObject({ orders: [{ makerId: B.makerId }], rejected: [{ makerId: A.makerId }] });
      expect((await expectStatus(submit(await basket(A), { repeatOf: part.clientIntentId }), 201)).orders).toHaveLength(1);
    });

    it('names the newest purchase that sold the basket, and that itself rather than what was bought from its terms later', async () => {
      const once = await expectStatus(submit(await basket(A)), 201);
      sb.clock.advance(1000);
      const twice = await expectStatus(submit(await basket(A), { repeatOf: once.clientIntentId }), 201);
      await reprice(A);
      expect(await refused(submit(await basket(A)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: twice.clientIntentId } });

      const offers = await basket(A, B);
      await reprice(B);
      const mixed = await expectStatus(submit(offers), 201); // only A sells
      sb.clock.advance(1000);
      await expectStatus(revise(mixed, B), 201);
      expect(await refused(submit(await basket(A, B)), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: mixed.clientIntentId } });
    });

    it('still takes a repeat only for the same basket when nothing of that basket was refused', async () => {
      const large = async (...makers: Basket[]) => offersFor([
        { makerId: A.makerId, lines: [{ listingVersionId: await published(A.lines[0].listingId), quantity: 7 }] }, // an amount that no other case buys
        ...await Promise.all(makers.map(async (maker) => ({ makerId: maker.makerId, lines: [{ listingVersionId: await published(maker.lines[0].listingId), quantity: 1 }] }))),
      ]);
      const big = await expectStatus(submit(await large(B)), 201);
      await refused(submit(await large(), { repeatOf: big.clientIntentId }), 409, 'checkout_repeat_mismatch');

      const whole = await expectStatus(submit(await basket(A, B)), 201);
      const swapped = await offersFor([{ makerId: A.makerId, lines: [{ listingVersionId: await published(cookies), quantity: 1 }] }]);
      await refused(submit(swapped, { repeatOf: whole.clientIntentId }), 409, 'checkout_repeat_mismatch');
      const old = (await expectStatus(submit((await basket(A)).map((offer) => ({ ...offer, digest: 'd'.repeat(64) }))), 409)).error as Row;
      await refused(submit(await basket(A, B), { repeatOf: old.clientIntentId }), 409, 'checkout_repeat_mismatch'); // the refused one bought nothing
    });

    describe('a long chain of refused tries', () => {
      const LINKS = 300;
      const LIMIT = 5000; // milliseconds; far above the measured times, far below what a walk for each link takes
      /** Adds `LINKS` refused copies of a refused purchase, each repeating or revising the one before. Returns the last as if the server had. */
      const chained = async (old: Row, kind: 'repeat' | 'revision'): Promise<Row> => {
        const [{ id }] = await rows('SELECT id FROM checkout_sessions WHERE client_intent_id = $1', old.clientIntentId);
        await withTx(db, async (tx) => {
          await tx.query('CREATE TEMP TABLE link ON COMMIT DROP AS SELECT n, gen_random_uuid() AS id FROM generate_series(0, $1::int) n', [LINKS]);
          await tx.query('UPDATE link SET id = $1 WHERE n = 0', [id]);
          await tx.query(
            `INSERT INTO checkout_sessions (id, customer_id, market_id, client_intent_id, body_digest, payment_method_ref, basket_digest, basket_contents_digest,
               terms_digests, status, created_at, processing_receipt, repeat_of_session_id, revises_session_id, revises_maker_id, revises_offer_digest)
             SELECT l.id, s.customer_id, s.market_id, l.id, s.body_digest, s.payment_method_ref, s.basket_digest, s.basket_contents_digest,
               s.terms_digests, 'complete', s.created_at + l.n * interval '1 millisecond', s.processing_receipt,
               CASE WHEN $2 = 'repeat' THEN before.id END, CASE WHEN $2 = 'revision' THEN before.id END,
               CASE WHEN $2 = 'revision' THEN $3::uuid END, CASE WHEN $2 = 'revision' THEN s.basket_digest END
             FROM link l JOIN link before ON before.n = l.n - 1 JOIN checkout_sessions s ON s.id = $1 ORDER BY l.n`, [id, kind, A.makerId]);
          await tx.query(
            `INSERT INTO checkout_children (session_id, child_key, maker_id, offer_id, status, outcome, created_at, decided_at)
             SELECT l.id, l.id::text, c.maker_id, c.offer_id, 'rejected', c.outcome, c.created_at, c.decided_at
             FROM link l JOIN checkout_children c ON c.session_id = $1 WHERE l.n > 0`, [id]);
          await tx.query(
            `INSERT INTO purchase_claims (customer_id, market_id, basket_contents_digest, generation, session_id, basket_digest, created_at)
             SELECT h.customer_id, h.market_id, h.basket_contents_digest, h.generation + l.n, l.id, s.basket_digest, s.created_at
             FROM link l, checkout_sessions s JOIN purchase_claim_heads h USING (customer_id, market_id, basket_contents_digest) WHERE l.n > 0 AND s.id = $1`, [id]);
          await tx.query(
            `UPDATE purchase_claim_heads h SET generation = h.generation + $2 FROM checkout_sessions s
             WHERE s.id = $1 AND (h.customer_id, h.market_id, h.basket_contents_digest) = (s.customer_id, s.market_id, s.basket_contents_digest)`, [id, LINKS]);
        });
        sb.clock.advance(1000);
        return { ...old, clientIntentId: (await rows('SELECT client_intent_id FROM checkout_sessions WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1', P.buyer1))[0].client_intent_id };
      };
      const timed = async <T>(work: Promise<T>): Promise<T> => {
        const started = performance.now();
        const result = await work;
        expect(performance.now() - started).toBeLessThan(LIMIT);
        return result;
      };

      it.each(['repeat', 'revision'] as const)('does not slow down accepting new terms at either end of it, or a fresh purchase: %s', async (kind) => {
        const old = await whollyRefused(A);
        const last = await chained(old, kind);
        const receipt = await expectStatus(await timed(revise(last, A)), 201);
        expect(receipt.orders).toHaveLength(1);
        if (kind === 'repeat') expect(await refused(await timed(revise(old, A)), 409, 'checkout_revision_not_available')).toMatchObject({ replacedBy: receipt.clientIntentId });
        expect(await refused(await timed(submit(await basket(A), { repeatOf: old.clientIntentId })), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: receipt.clientIntentId } });
        expect(await refused(await timed(submit(await basket(A))), 409, 'purchase_in_progress')).toMatchObject({ purchase: { clientIntentId: receipt.clientIntentId } });
        await cancel(receipt.orders[0].sellerOrderId);
        sb.clock.advance(31 * MIN);
        expect((await expectStatus(await timed(submit(await basket(A))), 201)).orders).toHaveLength(1);
      }, 120_000);

      it.each(['repeat', 'revision'] as const)('gives one order for 30 copies sent together, and does not keep another customer waiting: %s', async (kind) => {
        const old = await whollyRefused(A);
        const last = await chained(old, kind);
        const before = await total('seller_orders');
        const copies = Array.from({ length: 30 }, () => revise(last, A));
        await new Promise((resolve) => { setTimeout(resolve, 200); });
        const other = await timed(call(P.buyer2, 'GET', '/v1/orders'));
        expect(other.status).toBe(200);
        // On a slow machine a copy may be told to try again, or that the purchase is still being placed. None makes a second order.
        for (const reply of await Promise.all(copies)) expect([201, 202, 503], JSON.stringify(reply.body)).toContain(reply.status);
        await settleAdmissions();
        expect(await total('seller_orders')).toBe(before + 1);
      }, 120_000);
    });

    it('answers 503 when it cannot decide in time, buys nothing, and takes the same request again', async () => {
      const old = await whollyRefused(A);
      const { offers, over } = revising(old, A);
      const fresh = await basket(A, B);
      const counts = async () => [await total('seller_orders'), await total('checkout_sessions')];
      const before = await counts();
      const accepting = checkoutBody(offers, over);
      const holder = await db.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE purchase_claim_heads IN ACCESS EXCLUSIVE MODE'); // both requests have to pass this
        const started = performance.now();
        const replies = await Promise.all([call(P.buyer1, 'POST', '/v1/checkouts', accepting), submit(fresh)]);
        for (const reply of replies) await refused(reply, 503, 'checkout_busy');
        expect(performance.now() - started).toBeLessThan(15_000);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect(await counts()).toEqual(before);
      expect((await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', accepting), 201)).orders).toHaveLength(1);
      expect(await counts()).toEqual([before[0] + 1, before[1] + 1]);
    }, 60_000);

    it('answers a retry of the refused request with its own result, and still allows a deliberate repeat of what was bought', async () => {
      const offers = await basket(A);
      await reprice(A);
      const clientIntentId = randomUUID();
      const old = (await expectStatus(submit(offers, { clientIntentId }), 409)).error;
      const fresh = await expectStatus(submit(await basket(A)), 201);
      expect(await refused(submit(offers, { clientIntentId }), 409, 'checkout_rejected')).toEqual(old);
      const orders = await total('seller_orders');
      const repeat = await expectStatus(submit(await basket(A), { repeatOf: fresh.clientIntentId }), 201);
      expect(repeat.sessionId).not.toBe(fresh.sessionId);
      expect(await total('seller_orders')).toBe(orders + 1);
    });
  });

  it('confirms and charges a purchase made after a refused one exactly once', async () => {
    const id = await slot('2027-03-10');
    const { inquiryId, consentId } = await agreed(id);
    const old = await offersFor(byQuote(consentId));
    const next = await expectStatus(publish(inquiryId, id, { expectedVersion: 1, priceMinor: 2500 }), 201);
    expect((await expectStatus(submit(old), 409)).error.rejected).toEqual([expect.objectContaining({ code: 'quote_changed' })]);
    const charges = sb.fake.chargeCount();
    const fresh = await offersFor(byQuote((await expectStatus(agree(inquiryId, next), 201)).consentId));
    const orderId = (await expectStatus(submit(fresh), 201)).orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', total_minor: 2650 });
    expect(sb.fake.chargeCount()).toBe(charges + 1);
  });
});

describe('migration 036', () => {
  const dir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));

  it('changes no stored row, keeps the old rules for live slots and frees the time of a retired one', async () => {
    const database = await createRunDatabase();
    const pool = createPool(database.url, 5);
    try {
      await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      for (const file of (await readdir(dir)).filter((name) => name.endsWith('.sql') && name < '036').sort()) {
        const sql = await readFile(path.join(dir, file), 'utf8');
        await withTx(pool, async (tx) => {
          await tx.query(sql);
          await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
        });
      }
      await withTx(pool, seedPeopleAndMarkets);
      await withTx(pool, seedWorld);
      const add = (startsAt: string, endsAt: string, limit = 4) => pool.query(
        `INSERT INTO capacity_slots (maker_id, market_id, resource, starts_at, ends_at, limit_units, created_at, updated_at)
         VALUES ($1, $2, 'work', $3, $4, $5, now(), now()) RETURNING id`, [C.makers.a, MARKET, startsAt, endsAt, limit]).then(({ rows: [row] }) => row.id as string);
      const open = await add('2027-01-05T14:00:00Z', '2027-01-05T18:00:00Z');
      await add('2027-01-06T14:00:00Z', '2027-01-06T18:00:00Z', 0);
      const stored = async () => (await pool.query(`SELECT to_jsonb(c) - 'retired_at' AS row FROM capacity_slots c ORDER BY starts_at`)).rows;
      const before = await stored();

      // A lock that does not come within 5 seconds ends it, with nothing changed. It can then be run again.
      const holder = await pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE capacity_slots IN ACCESS SHARE MODE');
        const started = Date.now();
        const outcome = await Promise.race([
          migrate(pool).then(() => 'migrated', (error) => error.message as string), new Promise<string>((resolve) => { setTimeout(() => resolve('still waiting'), 15_000); }),
        ]);
        expect(outcome).toContain('036_retired_slots.sql failed: canceling statement due to lock timeout');
        expect(Date.now() - started).toBeGreaterThan(4000);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect((await pool.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'capacity_slots' AND column_name = 'retired_at'`)).rowCount).toBe(0);

      expect(await migrate(pool)).toContain('036_retired_slots.sql');
      expect(await stored()).toEqual(before);
      expect((await pool.query('SELECT 1 FROM capacity_slots WHERE retired_at IS NOT NULL')).rowCount).toBe(0);

      const constraint = (action: Promise<unknown>) => action.then(() => null, (error) => error.constraint as string);
      expect(await constraint(add('2027-01-05T14:00:00Z', '2027-01-05T15:00:00Z'))).toMatch(/^capacity_slots_(start|no_overlap)$/);
      expect(await constraint(add('2027-01-05T15:00:00Z', '2027-01-05T19:00:00Z'))).toBe('capacity_slots_no_overlap');
      expect(await constraint(pool.query('UPDATE capacity_slots SET retired_at = now() WHERE id = $1', [open]))).toBe('capacity_slots_retired_empty');
      await pool.query('UPDATE capacity_slots SET retired_at = now(), limit_units = 0 WHERE id = $1', [open]);
      await add('2027-01-05T14:00:00Z', '2027-01-05T18:00:00Z');
    } finally {
      await pool.end();
      await dropRunDatabase(database.dbName, database);
    }
  }, 120_000);
});
