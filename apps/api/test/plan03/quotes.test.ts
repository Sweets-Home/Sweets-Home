import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Pool } from '../../src/db/pool';
import { withTx } from '../../src/db/pool';
import { addressDigest, recordDeliveryTerms } from '../../src/modules/fulfillment/pricing';
import type { MediaFacts, ProofDeps } from '../../src/modules/handoff/proof';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { digest } from '../../src/platform/idempotency';
import { accept, api, deliverEvent, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-05 · Immutable quote checkout (R11.01).

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
const EXPIRED = { en: 'Quote expired', ar: 'انتهت صلاحية العرض' };
const ALLERGY = 'Zz-synthetic severe cashew reaction';
const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
type Row = Record<string, any>;

describe('P03-05 immutable quote checkout', () => {
  let sb: Sandbox;
  let db: Pool;
  let cake: string; // maker A's published dated listing version
  let box: string; // maker B's

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, key?: string) =>
    api(sb, person, method, url, body, key ? { idempotencyKey: key } : {});
  async function expectStatus(result: Promise<{ status: number; body: any }>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  async function refused(result: Promise<{ status: number; body: any }>, status: number, code: string) {
    const body = await expectStatus(result, status);
    expect(body.error.code, JSON.stringify(body)).toBe(code);
    return body.error;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const orderRow = async (id: string) => (await rows('SELECT * FROM seller_orders WHERE id = $1', id))[0];
  const slotRow = async (id: string) => (await rows('SELECT * FROM capacity_slots WHERE id = $1', id))[0];
  const consentRow = async (id: string) => (await rows('SELECT * FROM quote_consents WHERE id = $1', id))[0];
  const holds = async () => (await rows('SELECT (SELECT count(*) FROM slot_holds)::int + (SELECT count(*) FROM reservations)::int AS n'))[0].n as number;
  const publishedVersion = async (listingId: string) => (await rows(
    'SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', listingId))[0].id as string;

  async function slot(date: string, index = 1, listing: string = C.listings.brownies): Promise<string> {
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${listing}/slots?date=${date}`), 200)).slots[index].id;
  }
  const newInquiry = async (over: Row = {}, person: string = P.buyer1) => (await expectStatus(call(person, 'POST', '/v1/inquiries', {
    makerId: C.makers.a, occasion: 'birthday', portions: 12, handoff: 'pickup', ...over,
  }), 201)).id as string;
  const terms = (slotId: string, over: Row = {}) => ({
    expectedVersion: 0, slotId, handoff: 'pickup', priceMinor: 2000, description: 'Two-layer cake with a blue ribbon',
    lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1 }], ...over,
  });
  const publish = (inquiryId: string, body: Row, person: string | null = P.makerA, key?: string) => call(person, 'POST', `/v1/inquiries/${inquiryId}/quotes`, body, key);
  const agree = (inquiryId: string, quote: Row, person: string | null = P.buyer1) =>
    call(person, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: quote.version });
  const quotes = (inquiryId: string, person: string = P.buyer1) => expectStatus(call(person, 'GET', `/v1/inquiries/${inquiryId}/quotes`), 200);
  const seller = (quoteConsentId: string, over: Row = {}) => ({ makerId: C.makers.a, quoteConsentId, ...over });
  const preview = (sellers: Row[], person: string = P.buyer1) => expectStatus(call(person, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers }), 200);
  const submit = (quote: Row, over: Row = {}, person: string = P.buyer1) => call(person, 'POST', '/v1/checkouts', {
    marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.offers),
    offers: quote.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })), ...over,
  });
  /** An inquiry with a quote the customer has accepted. */
  async function agreed(slotId: string, over: Row = {}, inquiry: Row = {}) {
    const inquiryId = await newInquiry(inquiry);
    const quote = await expectStatus(publish(inquiryId, terms(slotId, over)), 201);
    const { consentId } = await expectStatus(agree(inquiryId, quote), 201);
    return { inquiryId, quote, consentId: consentId as string };
  }
  async function placed(slotId: string, over: Row = {}, fulfillment?: Row) {
    const deal = await agreed(slotId, over);
    const offer = await preview([seller(deal.consentId, fulfillment ? { fulfillment } : {})]);
    expect(offer.unavailable, JSON.stringify(offer)).toEqual([]);
    const orderId = (await expectStatus(submit(offer), 201)).orders[0].sellerOrderId as string;
    return { ...deal, orderId };
  }
  async function confirm(orderId: string) {
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed' });
  }
  const cancel = async (orderId: string) => expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: (await orderRow(orderId)).version }), 200);

  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests in order, each on its own connection, while a third connection holds the inquiry row. */
  async function behindInquiry<T>(inquiryId: string, requests: (() => Promise<T>)[], beforeRelease: () => void = () => undefined): Promise<T[]> {
    const holder = await db.connect();
    const running: Promise<T>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM inquiries WHERE id = $1 FOR UPDATE', [inquiryId]);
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
  /** The settled outcome of a checkout, whether it was answered inline or finished in the background. */
  const outcome = (response: any, person: string = P.buyer1) => {
    const body = response.body.error ?? response.body;
    return expectStatus(call(person, 'GET', `/v1/checkout-intents/${body.clientIntentId}`), 200);
  };

  async function setOptions(person: string, listingId: string, title: string, options: Row[]) {
    const revised = await expectStatus(call(person, 'PUT', `/v1/listings/${listingId}`, { title }), 200);
    await expectStatus(call(person, 'PUT', `/v1/listings/${listingId}/options`, { expectedVersion: revised.version, options }), 200);
    await expectStatus(call(person, 'POST', `/v1/listings/${listingId}/publish`, {}), 200);
    return publishedVersion(listingId);
  }
  const variant = (over: Row = {}) => ({
    optionKey: 'cake-8in', label: '8-inch cake (synthetic)', priceMinor: 2400, ingredients: ['flour', 'eggs'], allergensDeclared: ['egg', 'pistachio'], crossContact: ['sesame'],
    allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['custom'], workUnits: 1, ...over,
  });
  const policy = (version: number, total: number, perMaker: number) => db.query(
    `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
       max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
     VALUES ($1, $2, $3, 120, 10, 'latest_preparation_start', $4, $5, $6, 'SANDBOX FIXTURE', $3)`, [MARKET, version, sb.clock.now(), total, perMaker, P.founderA]);
  let calendar = 0;
  const saveCalendar = async (over: Row = {}) => {
    const response = await call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: calendar, ...over });
    if (response.status === 200) calendar = response.body.version;
    return response;
  };
  const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((day) => [day,
    [{ start: '09:00', end: '13:00', limitUnits: 40 }, { start: '14:00', end: '18:00', limitUnits: 40 }]]));

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' })); // Monday 10:00 in New York
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    const calendarBody = { zone: 'America/New_York', weeklyHours: hours, leadMinutes: 120, cutoffRule: {} };
    await expectStatus(saveCalendar(calendarBody), 200);
    await expectStatus(call(P.makerB, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, ...calendarBody }), 200);
    cake = await setOptions(P.makerA, C.listings.brownies, 'Brownie cake (dated)', [variant()]);
    box = await setOptions(P.makerB, C.listings.ghorayeba, 'Ghorayeba (dated)', [variant({ optionKey: 'box', orderTypes: ['preorder'] })]);
    // SANDBOX FIXTURE preorder policy, as in preorder.test.ts; not founder policy.
    await policy(1, 20, 20);
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', {
      enabled: true, listingIds: [C.listings.brownies], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45,
    }), 200);
    await expectStatus(call(P.makerB, 'POST', `/v1/listings/${C.listings.ghorayeba}/stock`, { quantity: 50, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  // Each case starts after the duplicate-basket window of the one before.
  beforeEach(() => { sb.clock.advance(31 * MIN); });

  describe('publishing', () => {
    it('gives the card example: 2000 product, 120 service fee, 500 delivery, 0 tax, 2620 in all', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry({ handoff: 'delivery' });
      const before = await holds();
      const body = await expectStatus(publish(inquiryId, terms(slotId, { handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '21236' })), 201);
      expect(body).toEqual({
        quoteId: expect.any(String), version: 1, currency: 'USD', productMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 500, taxMinor: 0, totalMinor: 2620,
        expiresAt: new Date(sb.clock.now().getTime() + 24 * HOUR).toISOString(),
      });
      expect(await holds()).toBe(before); // negotiation holds nothing
      expect(await slotRow(slotId)).toMatchObject({ held: 0, committed: 0 });
      expect(await rows(`SELECT kind, payload FROM notifications WHERE recipient_id = $1 AND event_key = $2`, P.buyer1, `quote.published:${body.quoteId}`))
        .toEqual([{ kind: 'quote.published', payload: { inquiryId, quoteId: body.quoteId, version: 1 } }]);
    });

    it('stores and shows the whole agreement, with the option allergens added to the listing list', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry({ allergyNotes: ALLERGY });
      const { quoteId } = await expectStatus(publish(inquiryId, terms(slotId, {
        lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1, addedAllergens: ['Cashew', 'egg'], addedCrossContact: ['peanut'] }],
      })), 201);
      const [listing] = await rows('SELECT allergens_declared AS allergens, cross_contact AS cross FROM listing_versions WHERE id = $1', cake);
      const { currentVersion, quotes: [quote] } = await quotes(inquiryId);
      expect(currentVersion).toBe(1);
      expect(quote).toMatchObject({
        quoteId, version: 1, state: 'current', description: 'Two-layer cake with a blue ribbon', portions: 12, referenceMedia: [], handoff: 'pickup',
        schedule: { slotId, startsAt: '2027-01-20T19:00:00.000Z', endsAt: '2027-01-20T23:00:00.000Z', zone: 'America/New_York' }, allergyNotes: ALLERGY,
        totals: { productMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 }, consent: null,
      });
      expect(quote.lines).toEqual([expect.objectContaining({ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1, unitPriceMinor: 2000 })]);
      expect(quote.lines[0].allergensDeclared).toEqual([...new Set([...listing.allergens, 'egg', 'pistachio', 'cashew'])].sort());
      expect(quote.lines[0].crossContact).toEqual([...new Set([...listing.cross, 'sesame', 'peanut'])].sort());
      expect(listing.allergens.some((name: string) => !['egg', 'pistachio', 'cashew'].includes(name))).toBe(true); // the fixture proves the union
      expect(JSON.stringify(quote)).not.toContain('latestPreparationStart'); // the lead time is the maker's own
      const [forMaker] = (await quotes(inquiryId, P.makerA)).quotes;
      expect(forMaker).toMatchObject({ latestPreparationStart: '2027-01-20T17:00:00.000Z', allergyNotes: ALLERGY });
    });

    it('is for the inquiry maker only', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry();
      await refused(publish(inquiryId, terms(slotId), P.buyer1), 403, 'forbidden');
      await refused(publish(inquiryId, terms(slotId), P.makerB), 404, 'inquiry_not_found');
      await refused(publish(randomUUID(), terms(slotId)), 404, 'inquiry_not_found');
      await refused(publish(inquiryId, terms(slotId), null), 401, 'unauthenticated');
      await refused(call(P.buyer2, 'GET', `/v1/inquiries/${inquiryId}/quotes`), 404, 'inquiry_not_found');
      expect((await quotes(inquiryId)).quotes).toEqual([]);
    });

    it('refuses what could not be sold, and any amount the client should not set', async () => {
      const slotId = await slot('2027-01-20');
      const other = await slot('2027-01-20', 1, C.listings.ghorayeba);
      const inquiryId = await newInquiry();
      const bad = async (over: Row, status: number, code: string) => refused(publish(inquiryId, terms(slotId, over)), status, code);
      const line = (over: Row) => ({ lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1, ...over }] });
      await bad({ serviceFeeMinor: 0 }, 422, 'invalid_request');
      await bad({ totalMinor: 1 }, 422, 'invalid_request');
      await bad({ deliveryMinor: 500 }, 422, 'invalid_request'); // a pickup has no delivery fee
      await bad({ handoff: 'delivery', deliveryMinor: 500 }, 422, 'invalid_request'); // the ZIP it was priced for is missing
      await bad({ handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '10001' }, 409, 'delivery_unavailable');
      await bad(line({ quantity: 3 }), 422, 'line_prices_required'); // 2000 does not divide by 3
      await bad(line({ unitPriceMinor: 1999 }), 422, 'quote_total_mismatch');
      await bad(line({ optionKey: 'cake-giant' }), 409, 'option_unavailable');
      await bad(line({ listingVersionId: box, optionKey: 'box' }), 422, 'listing_not_found'); // another maker's
      await bad(line({ listingVersionId: C.versions.brownies }), 409, 'listing_version_changed');
      await bad({ slotId: other }, 409, 'slot_unavailable');
      await bad({ description: 'Call me on 410-555-0123' }, 422, 'contact_not_allowed');
      await bad({ expectedVersion: 1 }, 409, 'quote_changed');
      expect((await quotes(inquiryId)).quotes).toEqual([]);
    });

    it('expires after 24 hours or at the latest preparation start, whichever comes first', async () => {
      const today = sb.clock.now().toISOString().slice(0, 10);
      expect(today).toBe('2027-01-04');
      const inquiryId = await newInquiry();
      const soon = await expectStatus(publish(inquiryId, terms(await slot('2027-01-05', 0))), 201);
      expect(soon.expiresAt).toBe('2027-01-05T12:00:00.000Z'); // 09:00 in New York less two hours of lead time
    });

    it('counts as the first reply to the inquiry', async () => {
      const inquiryId = await newInquiry();
      await expectStatus(publish(inquiryId, terms(await slot('2027-01-20'))), 201);
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/inquiries/${inquiryId}`), 200)).firstReplyAt).toBe(sb.clock.now().toISOString());
    });

    it('never changes a published version: a change is a new version that says what changed', async () => {
      const inquiryId = await newInquiry();
      const slotId = await slot('2027-01-20');
      await expectStatus(publish(inquiryId, terms(slotId)), 201);
      const [before] = await rows('SELECT * FROM quote_versions WHERE inquiry_id = $1', inquiryId);
      const next = await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion: 1, priceMinor: 2100, portions: 14 })), 201);
      expect(next).toMatchObject({ version: 2, totalMinor: 2226 });
      const [first, second] = await rows('SELECT * FROM quote_versions WHERE inquiry_id = $1 ORDER BY version', inquiryId);
      expect(first).toEqual(before);
      expect(second.terms_digest).not.toBe(first.terms_digest);
      const view = await quotes(inquiryId);
      expect(view.quotes.map((q: Row) => [q.version, q.state])).toEqual([[2, 'current'], [1, 'replaced']]);
      // Names only: both versions are in the same answer, so their content is not repeated.
      expect(view.quotes[0].changes).toEqual(['portions', 'lines', 'productMinor', 'serviceFeeMinor', 'totalMinor']);
      expect(view.quotes[1].changes).toEqual([]);
    });

    it('lets one of two simultaneous edits win', async () => {
      const inquiryId = await newInquiry();
      const slotId = await slot('2027-01-20');
      const [a, b] = await behindInquiry(inquiryId, [() => publish(inquiryId, terms(slotId)), () => publish(inquiryId, terms(slotId, { priceMinor: 2100 }))]);
      expect([a.status, b.status]).toEqual([201, 409]);
      expect(b.body.error).toMatchObject({ code: 'quote_changed', currentVersion: 1 });
    });
  });

  describe('limits on what a quote can say and on who can send it', () => {
    it('stops at 20 versions for one inquiry, also when two are sent together, and the last can still be accepted', async () => {
      const inquiryId = await newInquiry();
      const slotId = await slot('2027-01-20');
      for (let version = 0; version < 19; version += 1) await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion: version })), 201);
      const [a, b] = await behindInquiry(inquiryId, [() => publish(inquiryId, terms(slotId, { expectedVersion: 19 })), () => publish(inquiryId, terms(slotId, { expectedVersion: 19 }))]);
      expect([a.status, b.status]).toEqual([201, 409]);
      expect(b.body.error).toMatchObject({ code: 'quote_limit_reached', limit: 20 });
      expect(await refused(publish(inquiryId, terms(slotId, { expectedVersion: 20 })), 409, 'quote_limit_reached')).toMatchObject({ limit: 20 });
      expect((await rows('SELECT count(*)::int AS n FROM quote_versions WHERE inquiry_id = $1', inquiryId))[0].n).toBe(20);
      await expectStatus(agree(inquiryId, a.body), 201);
      await expectStatus(publish(await newInquiry(), terms(slotId)), 201); // the limit is per inquiry
    });

    it('needs words a person can see, and keeps the marks Arabic text uses', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry();
      for (const hidden of ['\u200d', '\u200c \u200f', '\u3164', '\u2800', '\u034f\ufe0f', '\u200b\u2060']) {
        await refused(publish(inquiryId, terms(slotId, { description: hidden })), 422, 'invalid_text');
      }
      const arabic = 'كعكة\u200f من طبقتين، مي\u200cخواهم \u200eA1';
      await expectStatus(publish(inquiryId, terms(slotId, { description: arabic })), 201);
      expect((await quotes(inquiryId)).quotes[0].description).toBe(arabic);
    });

    it.each(['addedAllergens', 'addedCrossContact'])('refuses a name in %s that hides a character', async (field) => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry();
      const named = (name: string) => publish(inquiryId, terms(slotId, { lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1, [field]: [name] }] }));
      for (const hidden of ['\u200d', 'pea\u200bnut', 'pea\u00adnut', 'pea\u200dnut', 'pea\u202enut', 'pea\u2028nut', 'pea\u2029nut', 'pea\u3164nut', 'pea\u034fnut', 'pea\nnut', 'pea\u0085nut', '\u2800']) {
        await refused(named(hidden), 422, 'invalid_request');
      }
      await expectStatus(named('فول سوداني'), 201);
    });

    it('gives one name to allergen names that look the same, from the maker or the listing, and leaves Arabic alone', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry();
      const nuts = ['pine nut', 'pine\u00a0nut', 'pine  nut', 'Pine\u2003\u202fnut'];
      const arabic = ['\u0641\u0633\u062a\u0642 \u062d\u0644\u0628\u064a', '\u062c\u0648\u0632', '\u062c\u0648\u0632 \u0647\u0646\u062f', '\u0645\u0643\u0633\u0651\u064e\u0631\u0627\u062a'];
      const added = [...nuts, 'caf\u00e9', 'cafe\u0301', 'CAFE\u0301', ...arabic];
      const read = async (names: string[], expectedVersion: number) => {
        await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion, lines: [{
          listingVersionId: cake, optionKey: 'cake-8in', quantity: 1, addedAllergens: names, addedCrossContact: names,
        }] })), 201);
        const { allergensDeclared, crossContact } = (await quotes(inquiryId)).quotes.find((quote: Row) => quote.version === expectedVersion + 1).lines[0];
        return [allergensDeclared, crossContact] as string[][];
      };
      const plain = await read([], 0);
      const expected = plain.map((names) => [...names, 'pine nut', 'caf\u00e9', ...arabic.map((name) => name.normalize('NFC'))].sort());
      expect(await read(added, 1)).toEqual(expected);
      // Typed by the maker in the listing, in the other form of each.
      cake = await setOptions(P.makerA, C.listings.brownies, 'Brownie cake (dated)', [variant({
        allergensDeclared: ['egg', 'pistachio', 'pine\u00a0nut', 'cafe\u0301'], crossContact: ['sesame', 'pine\u00a0nut', 'cafe\u0301'],
      })]);
      expect(await read(added, 2)).toEqual(expected);
      cake = await setOptions(P.makerA, C.listings.brownies, 'Brownie cake (dated)', [variant()]);
    });

    it('takes a restricted maker\'s quote, a paused market\'s and a paused listing\'s for none', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry();
      const during = async (table: string, column: string, id: string, state: string, code: string) => {
        await db.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [id, state]);
        try { await refused(publish(inquiryId, terms(slotId)), 409, code); } finally { await db.query(`UPDATE ${table} SET ${column} = 'active' WHERE id = $1`, [id]); }
      };
      await during('makers', 'status', C.makers.a, 'restricted', 'maker_unavailable');
      await during('markets', 'state', MARKET, 'paused', 'maker_unavailable');
      await during('listings', 'status', C.listings.brownies, 'paused', 'listing_unavailable');
      await expectStatus(publish(inquiryId, terms(slotId)), 201);
    });

    it('starts the 24 hours when it holds the locks, not when it was asked', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry();
      const [sent] = await behindInquiry(inquiryId, [() => publish(inquiryId, terms(slotId))], () => sb.clock.advance(10 * MIN));
      expect(sent).toMatchObject({ status: 201, body: { expiresAt: new Date(sb.clock.now().getTime() + 24 * HOUR).toISOString() } });
    });

    it('delivers only what the maker delivers, and asks for no more work than the slot has in all', async () => {
      const slotId = await slot('2027-01-20');
      const inquiryId = await newInquiry();
      const other = { lines: [{ listingVersionId: C.versions.maamoul, optionKey: 'any', quantity: 1 }], handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '21236' };
      await refused(publish(inquiryId, terms(slotId, other)), 409, 'method_unavailable');
      const two = { priceMinor: 4000, lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 2 }] };
      const [{ limit_units: limit }] = await rows('SELECT limit_units FROM capacity_slots WHERE id = $1', slotId);
      await db.query('UPDATE capacity_slots SET limit_units = 1 WHERE id = $1', [slotId]);
      try { await refused(publish(inquiryId, terms(slotId, two)), 409, 'slot_too_small'); } finally {
        await db.query('UPDATE capacity_slots SET limit_units = $2 WHERE id = $1', [slotId, limit]);
      }
      await expectStatus(publish(inquiryId, terms(slotId, two)), 201);
    });

    it('keeps the agreed preparation start when the maker shortens the lead time', async () => {
      const slotId = await slot('2027-01-20');
      const { quote, consentId } = await agreed(slotId);
      await expectStatus(saveCalendar({ leadMinutes: 30 }), 200);
      try {
        const orderId = (await expectStatus(submit(await preview([seller(consentId)])), 201)).orders[0].sellerOrderId;
        const [{ deadline_at: agreedStart }] = await rows('SELECT deadline_at FROM quote_versions WHERE id = $1', quote.quoteId);
        expect(agreedStart).toEqual(new Date('2027-01-20T17:00:00.000Z'));
        const [{ snapshot }] = await rows('SELECT snapshot FROM order_schedule_terms WHERE seller_order_id = $1', orderId);
        expect(snapshot).toMatchObject({ latestPreparationStart: '2027-01-20T17:00:00.000Z', paymentCutoffAt: '2027-01-20T17:00:00.000Z' });
        await cancel(orderId);
      } finally { await expectStatus(saveCalendar({ leadMinutes: 120 }), 200); }
    });

    it('sells custom work through a quote only', async () => {
      const slotId = await slot('2027-01-20');
      const plain = { makerId: C.makers.a, kind: 'preorder', slotId, lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 1 }] };
      expect(await preview([plain])).toMatchObject({ offers: [], unavailable: [{ code: 'option_unavailable' }] });
      expect((await preview([seller((await agreed(slotId)).consentId)])).offers).toHaveLength(1);
    });
  });

  describe('accepting', () => {
    it('is the customer agreeing to the exact current version, once', async () => {
      const inquiryId = await newInquiry();
      const quote = await expectStatus(publish(inquiryId, terms(await slot('2027-01-20'))), 201);
      await refused(agree(inquiryId, quote, P.makerA), 403, 'forbidden');
      await refused(agree(inquiryId, quote, P.buyer2), 404, 'inquiry_not_found');
      await refused(agree(inquiryId, { ...quote, quoteId: randomUUID() }), 404, 'quote_not_found');
      expect((await refused(agree(inquiryId, { ...quote, version: 2 }), 409, 'quote_changed')).currentVersion).toBe(1);
      const { consentId } = await expectStatus(agree(inquiryId, quote), 201);
      expect(await expectStatus(agree(inquiryId, quote), 200)).toEqual({ consentId, quoteId: quote.quoteId, version: 1 }); // a lost answer is asked again
      const [stored] = await rows('SELECT terms_digest FROM quote_versions WHERE id = $1', quote.quoteId);
      expect(await consentRow(consentId)).toMatchObject({ customer_id: P.buyer1, terms_digest: stored.terms_digest, consumed_session_id: null });
      expect((await quotes(inquiryId)).quotes[0].consent).toEqual({ consentId, consentedAt: sb.clock.now().toISOString(), used: false });
    });

    it('refuses a replaced version', async () => {
      const inquiryId = await newInquiry();
      const slotId = await slot('2027-01-20');
      const old = await expectStatus(publish(inquiryId, terms(slotId)), 201);
      await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion: 1 })), 201);
      expect((await refused(agree(inquiryId, old), 409, 'quote_changed')).currentVersion).toBe(2);
    });

    it('judges expiry when it holds the lock, not when it was asked', async () => {
      const inquiryId = await newInquiry();
      const quote = await expectStatus(publish(inquiryId, terms(await slot('2027-01-20'))), 201);
      const at = sb.clock.now();
      sb.clock.set(new Date(Date.parse(quote.expiresAt) - 1).toISOString());
      const [late] = await behindInquiry(inquiryId, [() => agree(inquiryId, quote)], () => sb.clock.set(quote.expiresAt));
      expect(late.status, JSON.stringify(late.body)).toBe(409);
      expect(late.body.error).toMatchObject({ code: 'quote_expired', message: EXPIRED });
      const [shown] = (await quotes(inquiryId)).quotes;
      expect(shown).toMatchObject({ state: 'expired', message: EXPIRED });
      // Only a fresh version can be accepted.
      const fresh = await expectStatus(publish(inquiryId, terms(await slot('2027-01-20'), { expectedVersion: 1 })), 201);
      await expectStatus(agree(inquiryId, fresh), 201);
      expect(sb.clock.now().getTime()).toBeGreaterThan(at.getTime());
    });
  });

  describe('checkout', () => {
    it('takes lines and prices from the quote, holds the slot only at submit and stores the agreed disclosures', async () => {
      const slotId = await slot('2027-01-21');
      const before = await slotRow(slotId);
      const { inquiryId, quote, consentId } = await agreed(slotId);
      const offer = await preview([seller(consentId)]);
      expect(offer.unavailable).toEqual([]);
      expect(offer.offers[0]).toMatchObject({
        kind: 'preorder', slotId, quoteConsentId: consentId, quoteVersionId: quote.quoteId, netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, totalMinor: 2120,
        lines: [{ listingVersionId: cake, quantity: 1, unitPriceMinor: 2000 }],
      });
      expect((await slotRow(slotId)).held).toBe(before.held);
      // The client names the consent and nothing else.
      for (const extra of [{ lines: [{ listingVersionId: cake, quantity: 1 }] }, { slotId }, { kind: 'preorder' }, { priceMinor: 1 }]) {
        await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [seller(consentId, extra)] }), 422);
      }
      const receipt = await expectStatus(submit(offer), 201);
      const orderId = receipt.orders[0].sellerOrderId;
      expect(await orderRow(orderId)).toMatchObject({
        status: 'held', order_type: 'preorder', net_product_minor: 2000, service_fee_minor: 120, commission_minor: 320, total_minor: 2120,
        buffer_ends_at: new Date(sb.clock.now().getTime() + 5 * MIN),
      });
      expect((await slotRow(slotId)).held).toBe(before.held + 1);
      expect(await consentRow(consentId)).toMatchObject({ consumed_session_id: receipt.sessionId, consumed_at: sb.clock.now() });
      const [shown] = (await quotes(inquiryId)).quotes;
      const [item] = await rows('SELECT unit_price_minor, allergens_declared, cross_contact FROM item_snapshots WHERE seller_order_id = $1', orderId);
      expect(item).toEqual({ unit_price_minor: 2000, allergens_declared: shown.lines[0].allergensDeclared, cross_contact: shown.lines[0].crossContact });
      const view = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200);
      expect(view.quote).toEqual({ inquiryId, quoteId: quote.quoteId, version: 1 });
      // The inquiry is linked only by confirmation, and the maker is not told of an order they cannot see yet.
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/inquiries/${inquiryId}`), 200)).orderId).toBeNull();
      const forMaker = JSON.stringify(await quotes(inquiryId, P.makerA));
      expect(forMaker).not.toContain('used');
      expect(forMaker).not.toContain(orderId);
      await cancel(orderId);
      expect((await slotRow(slotId)).held).toBe(before.held);
    });

    it('spreads a quote over several priced lines and quantities', async () => {
      const slotId = await slot('2027-01-21');
      const { consentId } = await agreed(slotId, { priceMinor: 4000, lines: [{ listingVersionId: cake, optionKey: 'cake-8in', quantity: 2 }] });
      const offer = await preview([seller(consentId)]);
      expect(offer.offers[0]).toMatchObject({ totalMinor: 4240, lines: [{ quantity: 2, unitPriceMinor: 2000, netMinor: 4000 }] });
    });

    it('goes to the maker by hand after the buffer: nothing is confirmed or charged by itself', async () => {
      const { orderId } = await placed(await slot('2027-01-21'));
      const charges = sb.fake.chargeCount();
      sb.clock.advance(5 * MIN - 1);
      await drain(sb, { fenced: true });
      await expectStatus(call(P.makerA, 'GET', `/v1/orders/${orderId}`), 404);
      sb.clock.advance(1);
      await drain(sb, { fenced: true });
      await drain(sb);
      expect(await orderRow(orderId)).toMatchObject({ status: 'maker_pending', payment_status: 'none' });
      expect(sb.fake.chargeCount()).toBe(charges);
      await cancel(orderId);
    });

    it.each([
      ['an allergen', (_slot: string) => ({ lines: [{ listingVersionId: '', optionKey: 'cake-8in', quantity: 1, addedAllergens: ['walnut'] }] })],
      ['the window', (slotId: string) => ({ slotId })],
      ['nothing at all', () => ({})],
    ])('loses the consent when a new version at the same total changes %s, at preview and at submit', async (_name, change) => {
      const slotId = await slot('2027-01-22');
      const over: Row = change(await slot('2027-01-22', 0));
      if (over.lines) over.lines[0].listingVersionId = cake;
      const { inquiryId, quote, consentId } = await agreed(slotId);
      const offer = await preview([seller(consentId)]);
      const next = await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion: 1, ...over })), 201);
      expect(next.totalMinor).toBe(quote.totalMinor);
      const stale = await expectStatus(submit(offer), 409);
      expect(stale.error.rejected).toEqual([expect.objectContaining({ makerId: C.makers.a, code: 'quote_changed', currentVersion: 2 })]);
      expect((await preview([seller(consentId)])).unavailable).toEqual([expect.objectContaining({ code: 'quote_changed', currentVersion: 2 })]);
      expect((await consentRow(consentId)).consumed_at).toBeNull();
    });

    it('needs a fresh quote when the listing or the date terms moved after it was sent', async () => {
      const slotId = await slot('2027-01-22');
      const { consentId } = await agreed(slotId);
      const offer = await preview([seller(consentId)]);
      const old = cake;
      cake = await setOptions(P.makerA, C.listings.brownies, 'Brownie cake (dated, revised)', [variant({ allergensDeclared: ['egg', 'pistachio', 'peanut'] })]);
      expect((await expectStatus(submit(offer), 409)).error.rejected).toEqual([expect.objectContaining({ code: 'quote_outdated', reason: 'listing' })]);
      expect(cake).not.toBe(old);
      const again = await agreed(slotId);
      await expectStatus(saveCalendar({ cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
      expect((await preview([seller(again.consentId)])).unavailable).toEqual([expect.objectContaining({ code: 'quote_outdated', reason: 'schedule' })]);
      await expectStatus(saveCalendar({ cutoffRule: {} }), 200);
    });

    it('takes no other customer\'s consent and no other maker\'s', async () => {
      const { consentId } = await agreed(await slot('2027-01-22'));
      for (const [s, person] of [[seller(consentId), P.buyer2], [seller(consentId, { makerId: C.makers.b }), P.buyer1], [seller(randomUUID()), P.buyer1]] as const) {
        expect((await preview([s], person)).unavailable).toEqual([expect.objectContaining({ code: 'quote_consent_not_found' })]);
      }
    });

    it('judges expiry at the moment the admission holds the lock', async () => {
      const slotId = await slot('2027-01-26');
      const { inquiryId, quote, consentId } = await agreed(slotId);
      sb.clock.set(new Date(Date.parse(quote.expiresAt) - 5 * MIN).toISOString());
      const offer = await preview([seller(consentId)]);
      expect(offer.offers[0].expiresAt).toBe(quote.expiresAt); // never shown as open longer than the quote
      const before = await slotRow(slotId);
      sb.clock.set(new Date(Date.parse(quote.expiresAt) - 1).toISOString());
      const [response] = await behindInquiry(inquiryId, [() => submit(offer)], () => sb.clock.set(quote.expiresAt));
      expect((await outcome(response)).rejected).toEqual([expect.objectContaining({ code: 'quote_expired', message: EXPIRED })]);
      expect(await slotRow(slotId)).toEqual(before);
      expect((await preview([seller(consentId)])).unavailable).toEqual([expect.objectContaining({ code: 'quote_expired', message: EXPIRED })]);
    });

    it('accepts one millisecond before the expiry', async () => {
      const { quote, consentId } = await agreed(await slot('2027-01-26'));
      sb.clock.set(new Date(Date.parse(quote.expiresAt) - 1).toISOString());
      const receipt = await expectStatus(submit(await preview([seller(consentId)])), 201);
      await cancel(receipt.orders[0].sellerOrderId);
    });

    it('uses one consent for one checkout when two arrive together, and leaves the other maker\'s order alone', async () => {
      const slotId = await slot('2027-01-26');
      const { inquiryId, consentId } = await agreed(slotId);
      const alone = await preview([seller(consentId)]);
      const both = await preview([seller(consentId), { makerId: C.makers.b, lines: [{ listingVersionId: box, quantity: 1 }] }]);
      expect(both.offers, JSON.stringify(both)).toHaveLength(2);
      const before = await slotRow(slotId);
      const [a, b] = await behindInquiry(inquiryId, [() => submit(alone), () => submit(both)]);
      const [first, second] = [await outcome(a), await outcome(b)];
      expect(first.orders).toHaveLength(1);
      expect(second.orders.map((o: Row) => o.makerId)).toEqual([C.makers.b]);
      expect(second.rejected).toEqual([expect.objectContaining({ makerId: C.makers.a, code: 'quote_consent_used' })]);
      expect((await slotRow(slotId)).held).toBe(before.held + 1);
      expect(await consentRow(consentId)).toMatchObject({ consumed_session_id: first.sessionId });
      expect((await preview([seller(consentId)])).unavailable).toEqual([expect.objectContaining({ code: 'quote_consent_used' })]);
      await cancel(first.orders[0].sellerOrderId);
      await cancel(second.orders[0].sellerOrderId);
      // A used consent stays used after the order ends; the maker sends a fresh version.
      expect((await preview([seller(consentId)])).unavailable).toEqual([expect.objectContaining({ code: 'quote_consent_used' })]);
    });

    it('leaves the consent unused when the slot is full', async () => {
      const slotId = await slot('2027-01-26', 0);
      const { consentId } = await agreed(slotId);
      const offer = await preview([seller(consentId)]);
      await db.query('UPDATE capacity_slots SET limit_units = held + committed WHERE id = $1', [slotId]);
      const code = (await expectStatus(submit(offer), 409)).error.rejected[0].code;
      expect(['slot_full', 'slot_closed']).toContain(code);
      expect((await consentRow(consentId)).consumed_at).toBeNull();
      await db.query('UPDATE capacity_slots SET limit_units = 40 WHERE id = $1', [slotId]);
    });

    it('gives a new version sent first the win over a checkout waiting behind it', async () => {
      const slotId = await slot('2027-01-26');
      const { inquiryId, consentId } = await agreed(slotId);
      const offer = await preview([seller(consentId)]);
      const [edit, checkout] = await behindInquiry<any>(inquiryId, [() => publish(inquiryId, terms(slotId, { expectedVersion: 1 })), () => submit(offer)]);
      expect(edit.status).toBe(201);
      expect((await outcome(checkout)).rejected).toEqual([expect.objectContaining({ code: 'quote_changed' })]);
    });

    it('closes an order still in its buffer when the maker replaces the quote, uncharged and unseen by the maker', async () => {
      const slotId = await slot('2027-01-26');
      const before = await slotRow(slotId);
      const { inquiryId, orderId } = await placed(slotId);
      const charges = sb.fake.chargeCount();
      // The answer to the maker does not hint at the order they cannot see.
      const next = await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion: 1, priceMinor: 2500 })), 201);
      expect(JSON.stringify(next)).not.toContain(orderId);
      // The replaced order still counts until it closes, so the new version cannot make a second one.
      const second = await expectStatus(agree(inquiryId, next), 201);
      expect((await preview([seller(second.consentId)])).unavailable).toEqual([expect.objectContaining({ code: 'quote_order_in_progress', orderId })]);
      await releaseToMaker(sb);
      expect(await orderRow(orderId)).toMatchObject({ status: 'expired', cancel_reason: 'quote_changed', response_deadline_at: null });
      expect((await slotRow(slotId)).held).toBe(before.held);
      expect(sb.fake.chargeCount()).toBe(charges);
      await expectStatus(call(P.makerA, 'GET', `/v1/orders/${orderId}`), 404);
      expect(await rows('SELECT kind FROM notifications WHERE event_key = $1', `order.expired:${orderId}`)).toEqual([{ kind: 'order.expired' }]);
      sb.clock.advance(31 * MIN);
      const receipt = await expectStatus(submit(await preview([seller(second.consentId)])), 201);
      await cancel(receipt.orders[0].sellerOrderId);
    });

    it('asks the maker to answer the order before replacing the quote it was made from', async () => {
      const slotId = await slot('2027-01-26');
      const { inquiryId, orderId } = await placed(slotId);
      await releaseToMaker(sb);
      await refused(publish(inquiryId, terms(slotId, { expectedVersion: 1 })), 409, 'quote_in_checkout');
      await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/decline`, { expectedVersion: (await orderRow(orderId)).version, reason: 'Sending a new quote' }), 200);
      await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion: 1 })), 201);
    });

    it('returns the money when the quote is no longer the agreed one at the moment of confirmation', async () => {
      const slotId = await slot('2027-01-26');
      const before = await slotRow(slotId);
      const { inquiryId, orderId } = await placed(slotId);
      await releaseToMaker(sb);
      sb.fake.scriptCharges('processing');
      expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
      await drain(sb);
      // No route can do this while an order is with the maker. It stands for any writer that breaks that rule.
      await db.query('UPDATE inquiries SET current_quote_version = NULL WHERE id = $1', [inquiryId]);
      const [{ provider_object_id: charge }] = await rows('SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      const refunds = sb.fake.calls.createRefund.length;
      sb.fake.settleCharge(charge, 'succeeded');
      await deliverEvent(sb, 'charge.updated', charge);
      await drain(sb);
      expect(await orderRow(orderId)).toMatchObject({ status: 'canceled', cancel_reason: 'payment_return_required', confirmed_at: null });
      expect(sb.fake.calls.createRefund.length).toBe(refunds + 1);
      expect(await slotRow(slotId)).toMatchObject({ held: before.held, committed: before.committed });
      expect((await rows('SELECT seller_order_id FROM inquiries WHERE id = $1', inquiryId))[0].seller_order_id).toBeNull();
    });
  });

  describe('delivery', () => {
    const quoted = { handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '21236' };
    const to = (over: Row = {}) => ({ fulfillment: { method: 'delivery', address: { ...address, ...over } } });

    it('charges the quoted fee on its own line, pays commission on the product only and stores fee, address and window', async () => {
      const slotId = await slot('2027-01-28');
      const { quote, orderId } = await placed(slotId, quoted, to().fulfillment);
      expect(await orderRow(orderId)).toMatchObject({
        method: 'delivery', net_product_minor: 2000, service_fee_minor: 120, delivery_minor: 500, total_minor: 2620, commission_minor: 320, maker_payable_minor: 2180,
      });
      const [stored] = await rows('SELECT * FROM delivery_terms WHERE seller_order_id = $1', orderId);
      expect(stored).toMatchObject({
        version: 1, fee_minor: 500, address, address_digest: addressDigest(address), policy_version: `maker-quote-v${quote.version}`,
        eta_starts_at: new Date('2027-01-28T19:00:00.000Z'), eta_ends_at: new Date('2027-01-28T23:00:00.000Z'),
      });
      await confirm(orderId);
      expect(await rows(`SELECT p.amount_minor::int AS amount FROM postings p JOIN journals j ON j.id = p.journal_id
        WHERE j.seller_order_id = $1 AND j.kind = 'capture' AND p.account = 'liability:maker_payable'`, orderId)).toEqual([{ amount: -2180 }]);

      // The latest agreed version is the one shown.
      const order = await orderRow(orderId);
      const window = { startsAt: new Date('2027-01-29T14:00:00.000Z'), endsAt: new Date('2027-01-29T18:00:00.000Z') };
      await withTx(db, (tx) => recordDeliveryTerms(tx, {
        orderId, makerId: order.maker_id, marketId: order.market_id, customerId: order.customer_id, zoneVersion: null, address, currency: 'USD', feeMinor: 500, window,
        policyVersion: 'synthetic-second-version', now: sb.clock.now(),
      }));
      const view = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200);
      expect(view.delivery.agreedWindow).toEqual({ startsAt: window.startsAt.toISOString(), endsAt: window.endsAt.toISOString() });
    });

    it('is handed over by a door photo once, with the customer\'s permission for the current address, and pays the maker once', async () => {
      const uploads = new Map<string, MediaFacts>(); // TEST FAKE for the private media store, as in proof.test.ts
      (sb.deps as ProofDeps).proofMedia = { inspect: async (id) => uploads.get(id) ?? null, read: async () => null };
      const { orderId } = await placed(await slot('2027-01-28'), quoted, to().fulfillment);
      await confirm(orderId);
      const post = async (path: string, body: Row, person: string) =>
        call(person, 'POST', `/v1/orders/${orderId}/${path}`, { expectedVersion: (await orderRow(orderId)).version, ...body });
      const allow = async (destinationVersion: number) =>
        (await expectStatus(post('door-permission', { allow: true, destinationVersion }, P.buyer1), 200)).permissionId as string;
      const photo = (permissionId: string) => {
        const mediaId = randomUUID();
        uploads.set(mediaId, { ref: `private/synthetic/${mediaId}`, ownerId: P.makerA, orderId, state: 'ready', uploadedAt: sb.clock.now(), byteLength: 1024 });
        return post('handoffs/photo', { mediaId, permissionId }, P.makerA);
      };
      try {
        expect(await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoffs`), 200)).toMatchObject({ state: 'awaiting_handoff', destinationVersion: 1 });
        const first = await allow(1);
        await expectStatus(post('start-delivery', {}, P.makerA), 200);

        // The agreed address is replaced: the first permission was for another door.
        const order = await orderRow(orderId);
        await withTx(db, (tx) => recordDeliveryTerms(tx, {
          orderId, makerId: order.maker_id, marketId: order.market_id, customerId: order.customer_id, zoneVersion: null,
          address: { ...address, line1: '99 Other Road' }, currency: 'USD', feeMinor: 500, policyVersion: 'synthetic-second-version', now: sb.clock.now(),
          window: { startsAt: new Date('2027-01-28T19:00:00.000Z'), endsAt: new Date('2027-01-28T23:00:00.000Z') },
        }));
        // A door photo counts from the start of the agreed window (P03-13-FIX). Later cases need the earlier clock back.
        const before = sb.clock.now().toISOString();
        onTestFinished(() => { sb.clock.set(before); });
        sb.clock.set('2027-01-28T19:00:00.000Z');
        expect(await refused(photo(first), 409, 'door_permission_not_usable')).toMatchObject({ reason: 'destination_changed' });
        expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', completed_at: null });
        const second = await allow(2);
        expect(await expectStatus(photo(second), 200)).toMatchObject({ state: 'completed', method: 'door_photo', alreadyCompleted: false });
        expect(await expectStatus(photo(second), 200)).toMatchObject({ state: 'completed', method: 'door_photo', alreadyCompleted: true });
      } finally {
        delete (sb.deps as ProofDeps).proofMedia;
      }
      await drain(sb);
      const done = await orderRow(orderId);
      expect(done).toMatchObject({ status: 'completed', delivery_minor: 500, total_minor: 2620 });
      expect(await rows('SELECT method, completed_at FROM handoffs WHERE seller_order_id = $1', orderId)).toEqual([{ method: 'door_photo', completed_at: done.completed_at }]);
      expect(await rows('SELECT status, amount_minor::int AS amount, earned_at FROM payables WHERE seller_order_id = $1', orderId))
        .toEqual([{ status: 'earned', amount: 2180, earned_at: done.completed_at }]);
      expect(await rows('SELECT version, address, fee_minor FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version', orderId)).toEqual([
        { version: 1, address, fee_minor: 500 }, { version: 2, address: { ...address, line1: '99 Other Road' }, fee_minor: 500 },
      ]);
    });

    it('needs the address at preview, in the ZIP the maker priced, and the handoff the quote names', async () => {
      const { consentId } = await agreed(await slot('2027-01-28'), quoted);
      const code = async (over: Row, id = consentId) => (await preview([seller(id, over)])).unavailable[0]?.code;
      expect(await code({})).toBe('quote_handoff_mismatch');
      expect(await code({ fulfillment: { method: 'pickup' } })).toBe('quote_handoff_mismatch');
      expect(await code(to({ postalCode: '21128' }))).toBe('quote_address_mismatch');
      const pickup = await agreed(await slot('2027-01-28'));
      expect(await code(to(), pickup.consentId)).toBe('quote_handoff_mismatch');
      expect((await preview([seller(consentId, to())])).offers[0]).toMatchObject({ deliveryMinor: 500, totalMinor: 2620, fulfillment: { feeMinor: 500, address } });
    });

    it('keeps the quoted fee when the maker\'s flat fee changes, but asks for the changed settings to be agreed again', async () => {
      const { consentId } = await agreed(await slot('2027-01-28'), quoted);
      const offer = await preview([seller(consentId, to())]);
      await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies], postalCodes: ['21236'], feeMinor: 999, etaMinutes: 60 }), 200);
      const [rejected] = (await expectStatus(submit(offer), 409)).error.rejected;
      expect(rejected).toMatchObject({ code: 'offer_changed', offer: { deliveryMinor: 500, totalMinor: 2620, quoteConsentId: consentId } });
    });
  });

  describe('the conversation', () => {
    const say = (path: string, person: string, text: string) => expectStatus(call(person, 'POST', `${path}/messages`, { clientMessageId: randomUUID(), text }), 201);

    it.each([['the ordinary confirmation', false], ['the commission-snapshot confirmation', true]])('stays one thread through %s', async (_name, commission) => {
      const slotId = await slot('2027-01-29');
      const inquiryId = await newInquiry();
      await say(`/v1/inquiries/${inquiryId}`, P.buyer1, 'Could you make a blue cake?');
      const quote = await expectStatus(publish(inquiryId, terms(slotId)), 201);
      const { consentId } = await expectStatus(agree(inquiryId, quote), 201);
      await say(`/v1/inquiries/${inquiryId}`, P.makerA, 'The quote is ready');
      const orderId = (await expectStatus(submit(await preview([seller(consentId)])), 201)).orders[0].sellerOrderId as string;
      if (commission) {
        // Synthetic tier policy and plan, the P05-06 sandbox fixture. Not founder policy.
        await db.query(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,effective_at,timezone,author_id,reason,created_at)
          VALUES('global','global',1,3,5,'2026-12-07T05:00:00Z','America/New_York',$1,'fixture','2026-12-01T00:00:00Z')`, [P.founderA]);
        await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
          VALUES ('fixture','p03-05','basic',1,$1,'basic',$2,$2)`, [C.makers.a, sb.clock.now()]);
        await withTx(db, (tx) => enableSandboxCommission(tx, sb.deps, orderId));
      }
      const linked = async () => (await rows('SELECT seller_order_id FROM inquiries WHERE id = $1', inquiryId))[0].seller_order_id;
      await releaseToMaker(sb);
      expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
      expect(await linked()).toBeNull(); // accepted, not yet paid
      await drain(sb);
      expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed' });
      expect(await linked()).toBe(orderId);
      expect(await rows('SELECT applied_bps FROM commission_snapshots WHERE seller_order_id = $1', orderId)).toHaveLength(commission ? 1 : 0);
      await say(`/v1/inquiries/${inquiryId}`, P.buyer1, 'Thank you');
      await say(`/v1/orders/${orderId}`, P.makerA, 'See you then');
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads WHERE inquiry_id = $1 OR seller_order_id = $2', inquiryId, orderId))
        .toEqual([{ inquiry_id: inquiryId, seller_order_id: orderId }]);
      // A confirmed order changes through amendments (P03-06), not through another quote.
      await refused(publish(inquiryId, terms(slotId, { expectedVersion: 1 })), 409, 'inquiry_converted');
      await refused(agree(inquiryId, quote), 409, 'inquiry_converted');
    });
  });

  describe('private health data', () => {
    it('stays in the inquiry and the quote, and out of receipts, audit, notifications, jobs, offers and orders', async () => {
      const slotId = await slot('2027-01-29');
      const deal = await agreed(slotId, {}, { allergyNotes: ALLERGY });
      const receipt = await expectStatus(submit(await preview([seller(deal.consentId)])), 201);
      await releaseToMaker(sb);
      const holding: string[] = [];
      for (const { tablename } of await rows(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)) {
        if (JSON.stringify(await rows(`SELECT * FROM "${tablename}"`)).includes(ALLERGY)) holding.push(tablename);
      }
      expect(holding).toEqual(['inquiries', 'quote_versions']);
      await cancel(receipt.orders[0].sellerOrderId);
    });

    it('leaves nothing to guess from once the snapshot is erased', async () => {
      const inquiryId = await newInquiry({ allergyNotes: ALLERGY });
      await expectStatus(publish(inquiryId, terms(await slot('2027-01-29'))), 201);
      const [{ allergy_snapshot: snapshot }] = await rows('SELECT allergy_snapshot FROM quote_versions WHERE inquiry_id = $1', inquiryId);
      expect(snapshot).toEqual({ notes: ALLERGY, salt: expect.stringMatching(/^[0-9a-f]{32}$/) }); // the digest covers the notes only with this salt
    });

    it('leaves no way to guess an erased note from the inquiry\'s receipt', async () => {
      const key = randomUUID();
      const body = { makerId: C.makers.a, portions: 6, allergyNotes: 'nuts' };
      const first = await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', body, key), 201);
      await db.query('UPDATE inquiries SET allergy_notes = NULL WHERE id = $1', [first.id]);
      const receipt = async () => (await rows(`SELECT body_digest, response FROM commands WHERE verb = 'inquiry.create' AND idempotency_key = $1`, key))[0];
      const saved = await receipt();
      for (const guess of [{ params: {}, body }, body, 'nuts', { allergyNotes: 'nuts' }]) expect(saved.body_digest).not.toBe(digest(guess));
      expect(JSON.stringify(saved)).not.toContain('nuts');
      // The same request is still answered from the receipt, and another note under its key is still refused.
      expect(await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', body, key), 201)).toEqual({ ...first, allergyNotes: null });
      for (const other of ['nut', undefined]) await refused(call(P.buyer1, 'POST', '/v1/inquiries', { ...body, allergyNotes: other }, key), 409, 'idempotency_key_reused');

      // A receipt from before this change has the plain digest. It replays and refuses just the same, and is not rewritten here.
      const old = digest({ params: {}, body });
      await db.query(`UPDATE commands SET body_digest = $2 WHERE verb = 'inquiry.create' AND idempotency_key = $1`, [key, old]);
      expect((await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', body, key), 201)).id).toBe(first.id);
      for (const other of ['nut', undefined]) await refused(call(P.buyer1, 'POST', '/v1/inquiries', { ...body, allergyNotes: other }, key), 409, 'idempotency_key_reused');
      expect((await receipt()).body_digest).toBe(old);
      // Another person's key of the same name is their own.
      expect((await expectStatus(call(P.buyer2, 'POST', '/v1/inquiries', body, key), 201)).id).not.toBe(first.id);
    });

    it('rebuilds a replayed inquiry from its id, and still answers a receipt saved in the old form', async () => {
      const key = randomUUID();
      const body = { makerId: C.makers.a, portions: 6, allergyNotes: ALLERGY };
      const first = await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', body, key), 201);
      expect(first).toMatchObject({ role: 'customer', allergyNotes: ALLERGY });
      const receipt = async () => (await rows(`SELECT response FROM commands WHERE verb = 'inquiry.create' AND idempotency_key = $1`, key))[0].response;
      expect(await receipt()).toEqual({ inquiryId: first.id });
      expect(await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', body, key), 201)).toEqual(first);
      await db.query(`UPDATE commands SET response = $2 WHERE verb = 'inquiry.create' AND idempotency_key = $1`, [key, JSON.stringify(first)]);
      expect(await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', body, key), 201)).toEqual(first);
    });
  });

  // KNOWN LIMIT, handed to CX-4 and the owner of registration.ts in P03-05.md: the duplicate guard also remembers a refused submit.
  it('needs repeatOf to buy the new price within 30 minutes of a submit refused for the old one', async () => {
    const slotId = await slot('2027-02-02');
    const { inquiryId, consentId } = await agreed(slotId);
    const old = await preview([seller(consentId)]);
    const next = await expectStatus(publish(inquiryId, terms(slotId, { expectedVersion: 1, priceMinor: 2500 })), 201);
    expect((await expectStatus(submit(old), 409)).error.rejected).toEqual([expect.objectContaining({ code: 'quote_changed' })]);
    const fresh = await preview([seller((await expectStatus(agree(inquiryId, next), 201)).consentId)]);
    const { purchase } = await refused(submit(fresh), 409, 'purchase_in_progress');
    expect(purchase.orders).toEqual([]);
    const receipt = await expectStatus(submit(fresh, { repeatOf: purchase.clientIntentId }), 201);
    expect(await orderRow(receipt.orders[0].sellerOrderId)).toMatchObject({ status: 'held', total_minor: 2650 });
    await cancel(receipt.orders[0].sellerOrderId);
  });

  // KNOWN LIMIT, handed to the owner of inventory/slots.ts in P03-05.md. When it is fixed there, this expectation changes on purpose.
  it('still blocks other hours on a date that only an expired quote refers to', async () => {
    const inquiryId = await newInquiry();
    const quote = await expectStatus(publish(inquiryId, terms(await slot('2027-02-03'))), 201);
    sb.clock.set(new Date(Date.parse(quote.expiresAt) + HOUR).toISOString());
    const error = await refused(saveCalendar({ dateOverrides: [{ date: '2027-02-03', windows: [{ start: '13:00', end: '17:00', limitUnits: 40 }] }] }), 409, 'calendar_conflicts_slot');
    expect(error.slots).toHaveLength(1);
  });

  // Ahmed Salah's decision (2026-12-22, awaiting Abdulrahman Ibrahim): an order placed while its quote was valid goes ahead.
  it('confirms an order placed just before its quote expired, and still holds the maker to the reply deadline', async () => {
    const justBeforeExpiry = async (slotId: string) => {
      const { inquiryId, quote, consentId } = await agreed(slotId);
      sb.clock.set(new Date(Date.parse(quote.expiresAt) - 1).toISOString());
      const orderId = (await expectStatus(submit(await preview([seller(consentId)])), 201)).orders[0].sellerOrderId as string;
      await releaseToMaker(sb);
      expect(sb.clock.now().getTime()).toBeGreaterThan(Date.parse(quote.expiresAt));
      expect((await quotes(inquiryId)).quotes[0].state).toBe('expired');
      expect(await orderRow(orderId)).toMatchObject({ status: 'maker_pending' });
      return { inquiryId, orderId };
    };
    const late = await justBeforeExpiry(await slot('2027-02-10'));
    expect((await accept(sb, P.makerA, late.orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(late.orderId)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded', total_minor: 2120 });
    expect((await rows('SELECT seller_order_id FROM inquiries WHERE id = $1', late.inquiryId))[0].seller_order_id).toBe(late.orderId);

    sb.clock.advance(31 * MIN);
    const charges = sb.fake.chargeCount();
    const unanswered = await justBeforeExpiry(await slot('2027-02-10'));
    sb.clock.set((await orderRow(unanswered.orderId)).response_deadline_at.toISOString());
    await drain(sb);
    expect(await orderRow(unanswered.orderId)).toMatchObject({ status: 'expired', confirmed_at: null });
    expect(sb.fake.chargeCount()).toBe(charges);
  });

  it('counts a quote order against the unpaid preorder limits', async () => {
    await policy(2, 3, 1);
    const { orderId } = await placed(await slot('2027-02-04'));
    sb.clock.advance(MIN);
    const { consentId } = await agreed(await slot('2027-02-05'));
    const rejected = (await expectStatus(submit(await preview([seller(consentId)])), 409)).error.rejected;
    expect(rejected).toEqual([expect.objectContaining({ code: 'unpaid_limit_reached', scope: 'maker', limit: 1 })]);
    expect((await consentRow(consentId)).consumed_at).toBeNull();
    await cancel(orderId);
  });
});
