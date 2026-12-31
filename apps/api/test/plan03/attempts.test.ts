import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { completeHandoff } from '../../src/modules/handoff/handoff';
import { handleFoodExpiry } from '../../src/modules/handoff/wait-jobs';
import type { MediaFacts, ProofDeps } from '../../src/modules/handoff/proof';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { lockOrder } from '../../src/modules/orders/repo';
import { accept, api, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-14, part A · Wait clocks, refusal, held food and how such an order ends. Synthetic people and food, fake payments.
// The maker is in New York and works 09:00 to 13:00 and 14:00 to 18:00, Monday to Friday. An agreed time is one of these two blocks.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const LONDON = SANDBOX_IDS.markets.london;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SITE = { latitude: 39.302155, longitude: -76.441733, accuracyMeters: 12.5 };
/** What only support may read. No answer to a side of the order, no message and no list may hold it. */
const SECRET = 'marker-7Q neighbour in flat 4 took the bag';
const JUDGED = 'marker-9Z the photo shows the green door';
type Row = Record<string, any>;
type Reply = { status: number; body: any };
interface Made { orderId: string; startsAt: Date; endsAt: Date }

describe('P03-14 wait clocks, refusal and held food', () => {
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
  const versionOf = async (id: string) => (await rows('SELECT version FROM seller_orders WHERE id = $1', id))[0].version as number;
  const statusOf = async (id: string) => (await rows('SELECT status FROM seller_orders WHERE id = $1', id))[0].status as string;
  const at = (time: Date | string | number, delta = 0) => sb.clock.set(new Date(new Date(time).getTime() + delta).toISOString());
  /** That clock time in New York on the day the test clock is on. This suite crosses both clock changes of the year. */
  const today = (time: string) => {
    const now = sb.clock.now();
    const zone = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'longOffset' }).formatToParts(now).find(({ type }) => type === 'timeZoneName')!.value.slice(3);
    return new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now)}T${time}:00.000${zone}`);
  };
  const plus = (time: Date, ms: number) => new Date(time.getTime() + ms).toISOString();

  // ---- orders ----
  const DELIVERY = { fulfillment: { method: 'delivery', address: { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' } } };
  async function confirmed(seller: Row): Promise<string> {
    sb.clock.advance(31 * MIN); // past the duplicate-basket window
    const offer = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{ makerId: C.makers.a, ...seller }] }), 200);
    const placed = await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    const orderId = placed.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await statusOf(orderId)).toBe('confirmed');
    return orderId;
  }
  function nextWorkday(days: number): string {
    let day = Math.floor(sb.clock.now().getTime() / DAY) * DAY + days * DAY;
    while ([0, 6].includes(new Date(day).getUTCDay())) day += DAY;
    return new Date(day).toISOString().slice(0, 10);
  }
  /** An order for a time on a later day. `morning` is 09:00 to 13:00, otherwise 14:00 to 18:00. */
  async function dated(over: Row = {}, morning = false): Promise<Made> {
    const { slots } = await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${nextWorkday(3)}`), 200);
    const slot = slots[morning ? 0 : 1];
    const orderId = await confirmed({ kind: 'preorder', slotId: slot.id, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }], ...over });
    return { orderId, startsAt: new Date(slot.startsAt), endsAt: new Date(slot.endsAt) };
  }
  /** A ready box, and then the start of the next working day. */
  async function box(over: Row = {}): Promise<string> {
    const orderId = await confirmed({ lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }], ...over });
    at(`${nextWorkday(1)}T14:00:00.000Z`);
    return orderId;
  }
  const depart = async (orderId: string) => expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: await versionOf(orderId) }), 200);
  /** A delivery for 14:00 to 18:00 that left at 13:30. */
  async function onTheWay(): Promise<Made> {
    const made = await dated(DELIVERY);
    at(made.startsAt, -30 * MIN);
    await depart(made.orderId);
    return made;
  }

  // ---- what people do ----
  const event = (orderId: string, kind: string, over: Row = {}, person: string = P.makerA, id = 'current', key?: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/attempts/${id}/events`, { kind, ...over }, key);
  const attemptsOfOrder = async (orderId: string) => (await seenBy(orderId, P.buyer1)).attempts.at(-1) as Row;
  const did = (orderId: string, kind: string, over: Row = {}, person: string = P.makerA) => expectStatus(event(orderId, kind, over, person), 200);
  const seenBy = (orderId: string, person: string) => expectStatus(call(person, 'GET', `/v1/orders/${orderId}/attempts`), 200);
  /** What both sides have reported on the latest attempt, as a reviewer sees it in the list. */
  const reportsOn = async (orderId: string) => (await rows(`SELECT count(*) FILTER (WHERE e.actor_id = o.customer_id)::int AS customer, count(*) FILTER (WHERE e.actor_id <> o.customer_id)::int AS maker
    FROM attempt_events e JOIN seller_orders o ON o.id = e.seller_order_id WHERE o.id = $1 AND e.kind IN ('refusal', 'problem')`, orderId))[0];
  const review = async (orderId: string, body: Row, person: string = P.support, id = 'current') =>
    call(person, 'POST', `/v1/ops/orders/${orderId}/attempts/${id}/review`, { note: JUDGED, reports: await reportsOn(orderId), ...body });
  const completeReview = async (orderId: string, over?: Row) => call(P.support, 'POST', `/v1/ops/orders/${orderId}/handoffs/complete-review`, { evidenceNote: JUDGED, ...(over ?? { reports: await reportsOn(orderId), decision: (await events(orderId, 'reviewed')).length }) });
  const HERE = { site: { basis: 'pickup_place' } };
  /** The customer said it on the phone just now. */
  const said = (over: Row = {}) => ({ site: { basis: 'customer_confirmed', confirmed: { channel: 'phone', at: sb.clock.now().toISOString(), ...over } } });
  /** The customer said it in the app, or nobody wrote down how. */
  const ADMITTED = { site: { basis: 'customer_confirmed' } };
  const UNCLEAR = { result: 'failed', fault: 'unclear' };
  const attemptOf = async (orderId: string) => (await rows('SELECT * FROM handoff_attempts WHERE seller_order_id = $1 ORDER BY sequence DESC LIMIT 1', orderId))[0];
  const events = (orderId: string, kind?: string) => rows('SELECT kind, details, actor_id, evidence_id FROM attempt_events WHERE seller_order_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY created_at, id', orderId, kind ?? null);
  const openRequest = async (orderId: string) => (await rows('SELECT requested_by FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', orderId))[0];
  const listed = async (orderId: string) => ((await expectStatus(call(P.support, 'GET', `/v1/ops/handoff-reviews?marketId=${MARKET}`), 200)).handoffReviews as Row[]).find((row) => row.sellerOrderId === orderId);
  const confirm = (orderId: string, person: string) => call(person, 'POST', `/v1/orders/${orderId}/handoffs/confirm`, {});
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    return call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code });
  }
  const supportCancel = async (orderId: string) => call(P.support, 'POST', `/v1/ops/orders/${orderId}/cancel-for-maker`, { expectedVersion: await versionOf(orderId), reason: 'Synthetic reason' });
  const makerCancel = async (orderId: string, disposition = 'waste') => call(P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion: await versionOf(orderId), reason: 'Synthetic reason', disposition });
  const cancel = async (orderId: string) => call(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: await versionOf(orderId) });
  /** TEST FAKE for the private photo store, which the product does not have yet. */
  const uploads = new Map<string, MediaFacts>();
  async function doorPhoto(orderId: string, accuracyMeters: number | undefined = SITE.accuracyMeters): Promise<string> {
    const mediaId = randomUUID();
    uploads.set(mediaId, { ref: `private/synthetic/${mediaId}`, ownerId: P.makerA, orderId, state: 'ready', uploadedAt: sb.clock.now(), byteLength: 8 });
    expect(await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/photo`, { expectedVersion: await versionOf(orderId), mediaId, location: { ...SITE, accuracyMeters } }), 200)).toMatchObject({ state: 'under_review' });
    return (await rows('SELECT id FROM handoff_proofs WHERE media_id = $1', mediaId))[0].id;
  }

  // ---- whole stories ----
  /** Nobody opens at 14:07. Everything a no-show needs is there, and it is 14:17. */
  async function nobodyOpened(): Promise<Made & { proofId: string }> {
    const made = await onTheWay();
    at(made.startsAt, 7 * MIN);
    await did(made.orderId, 'arrival');
    sb.clock.advance(2 * MIN);
    await did(made.orderId, 'contact');
    const proofId = await doorPhoto(made.orderId);
    at(made.startsAt, 17 * MIN);
    await drain(sb);
    return { ...made, proofId };
  }
  const photoOf = (proofId: string) => ({ site: { basis: 'photo', proofId } });
  /** The morning pickup of 09:00 to 13:00. Nobody came, and it is 13:30. */
  async function nobodyCame(morning = true): Promise<Made> {
    const made = await dated({}, morning);
    at(made.startsAt);
    await did(made.orderId, 'ready');
    at(made.endsAt, 5 * MIN);
    await did(made.orderId, 'contact');
    at(made.endsAt, 30 * MIN);
    await drain(sb);
    return made;
  }
  const noShow = (over: Row) => ({ result: 'no_show', fault: 'customer', ...over });

  /** The money of one order, by account, and what was asked of the bank. */
  async function books(orderId: string) {
    const accounts = Object.fromEntries((await rows(`SELECT p.account, sum(p.amount_minor)::int AS total FROM postings p JOIN journals j ON j.id = p.journal_id WHERE j.seller_order_id = $1 GROUP BY 1 HAVING sum(p.amount_minor) <> 0 ORDER BY 1`, orderId)).map((r) => [r.account, r.total]));
    return {
      accounts, payables: await rows('SELECT status, amount_minor FROM payables WHERE seller_order_id = $1', orderId),
      adjustments: await rows('SELECT reason, amount_minor FROM maker_adjustments WHERE seller_order_id = $1 ORDER BY 1, 2', orderId),
      refunds: await rows('SELECT amount_minor, reason FROM refund_reservations WHERE seller_order_id = $1 ORDER BY 1', orderId),
      payments: await rows('SELECT attempt_no, status, amount_minor FROM payment_attempts WHERE seller_order_id = $1 ORDER BY 1', orderId),
      decisions: await rows('SELECT product_minor, service_fee_minor, delivery_minor, tax_minor, refund_total_minor FROM cancel_decisions WHERE seller_order_id = $1', orderId),
    };
  }
  /** The food timer of an order alone, now. */
  async function runExpiry(orderId: string, attemptId?: string) {
    const [job] = await rows("SELECT * FROM jobs WHERE kind = 'handoff.food_expiry' AND payload->>'orderId' = $1 ORDER BY due_at LIMIT 1", orderId);
    if (attemptId) job.payload = { ...job.payload, attemptId };
    await handleFoodExpiry(job as any, sb.deps as any, { withLease: (write: Parameters<typeof withTx>[1]) => withTx(db, write), assertLease: async () => undefined } as any);
  }
  const score = (orderId: string) => rows('SELECT version, responsibility, outcome, eligible FROM fulfillment_decisions WHERE seller_order_id = $1', orderId);
  const stock = (orderId: string) => rows("SELECT kind, quantity, actor_id FROM stock_movements WHERE seller_order_id = $1 AND kind IN ('waste', 'return_to_stock')", orderId);

  // ---- races ----
  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, all waiting behind the order this test holds. */
  async function behind(orderId: string, requests: (() => Promise<any>)[]): Promise<any[]> {
    const holder = await db.connect();
    const running: Promise<any>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [orderId]);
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
  /** What the customer is told is at stake: when the order ends, what comes back and what stays paid. */
  const stake = async (orderId: string, endsAt: Date) => ({ endsAt: endsAt.toISOString(), returnMinor: 0, keptMinor: (await rows('SELECT total_minor FROM seller_orders WHERE id = $1', orderId))[0].total_minor });
  const told = (orderId: string, person: string) => rows(`SELECT payload FROM notifications WHERE kind = 'handoff.not_delivered' AND payload->>'orderId' = $1 AND recipient_id = $2 ORDER BY created_at, event_key`, orderId, person).then((all) => all.map(({ payload }) => payload));
  const shortened = (orderId: string) => rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'handoff.hold_shortened' AND payload->>'orderId' = $1 ORDER BY created_at, event_key`, orderId);
  const outcome = (reply: any) => (typeof reply === 'number' ? 'timer' : reply.status < 300 ? reply.status : `${reply.status} ${reply.body.error.code}`);

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' })); // Monday 10:00 in New York
    db = sb.deps.pool;
    (sb.deps as ProofDeps).proofMedia = { inspect: async (id) => uploads.get(id) ?? null, read: async () => null };
    await setupPayment(sb, P.buyer1);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 150, reason: 'Synthetic batch for this suite' }), 200);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:00', end: '13:00', limitUnits: 40 }, { start: '14:00', end: '18:00', limitUnits: 40 }]]));
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, zone: 'America/New_York', weeklyHours: hours, leadMinutes: 120, cutoffRule: {} }), 200);
    const { version } = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)' }), 200);
    await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: version, options: [{ optionKey: 'cake', label: 'Cake (synthetic)', priceMinor: 2000, ingredients: ['flour'],
      allergensDeclared: ['egg'], crossContact: [], allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 1 }] }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
    cake = (await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies))[0].id;
    // SANDBOX FIXTURE preorder policy, as in quotes.test.ts; not founder policy.
    await db.query(`INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
        max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at) VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies, C.listings.maamoul], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45 }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(MIN); });

  describe('the clock', () => {
    it.each([['arrives before the agreed time', -10, 10], ['arrives after it began', 7, 17]])('gives 10 minutes when the maker %s', async (_name, arrives, until) => {
      const { orderId, startsAt } = await onTheWay();
      at(startsAt, arrives * MIN);
      const eligibleAt = plus(startsAt, until * MIN);
      expect(await did(orderId, 'arrival')).toEqual({ state: 'awaiting_verification', eligibleAt, missing: ['contact', 'photo'] });
      at(eligibleAt, -SEC);
      await drain(sb);
      expect(await openRequest(orderId)).toBeUndefined();
      at(eligibleAt);
      await drain(sb);
      expect(await openRequest(orderId)).toEqual({ requested_by: P.makerA });
      expect(await events(orderId, 'review_opened')).toEqual([expect.objectContaining({ actor_id: null, details: { missing: ['contact', 'photo'] } })]);
      expect(await statusOf(orderId)).toBe('confirmed');
    });

    it('gives a pickup until 30 minutes after its agreed end, whenever the food was ready', async () => {
      const { orderId, startsAt, endsAt } = await dated({}, true);
      at(startsAt, -HOUR);
      expect(await did(orderId, 'ready')).toEqual({ state: 'waiting', eligibleAt: plus(endsAt, 30 * MIN), missing: ['contact'] });
      at(endsAt, 30 * MIN - SEC);
      await drain(sb);
      expect(await openRequest(orderId)).toBeUndefined();
      sb.clock.advance(SEC);
      await drain(sb);
      expect(await openRequest(orderId)).toBeDefined();
    });

    it('gives a ready delivery 10 minutes from the arrival', async () => {
      const orderId = await box(DELIVERY);
      await depart(orderId);
      sb.clock.advance(20 * MIN);
      expect(await did(orderId, 'arrival')).toMatchObject({ eligibleAt: plus(sb.clock.now(), 10 * MIN) });
    });

    it.each([['12:00', '18:30'], ['16:00', '18:30'], ['16:01', '18:31'], ['17:00', '19:30'], ['19:00', '21:30']])('gives a box that is ready at %s until %s, when the maker closes at 18:00', async (ready, until) => {
      const orderId = await box();
      at(today(ready));
      expect(await did(orderId, 'ready')).toMatchObject({ eligibleAt: today(until).toISOString() });
    });

    it('counts a repeated tap once: one time, one message, one timer', async () => {
      const { orderId, startsAt } = await onTheWay();
      at(startsAt);
      const first = await did(orderId, 'arrival');
      sb.clock.advance(3 * MIN);
      expect(await did(orderId, 'arrival')).toEqual(first);
      await did(orderId, 'contact');
      const { contacted_at: contactedAt } = await attemptOf(orderId);
      sb.clock.advance(MIN);
      await did(orderId, 'contact');
      expect(await attemptOf(orderId)).toMatchObject({ arrived_at: startsAt, notified_at: startsAt, contacted_at: contactedAt });
      expect((await events(orderId)).map(({ kind }) => kind)).toEqual(['arrival', 'contact']);
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'handoff.arrived' AND payload->>'orderId' = $1`, orderId))
        .toEqual([{ recipient_id: P.buyer1, payload: { orderId, eligibleAt: first.eligibleAt } }]);
      expect(await rows(`SELECT count(*)::int AS n FROM jobs WHERE kind = 'handoff.wait' AND payload->>'orderId' = $1`, orderId)).toEqual([{ n: 1 }]);
    });

    /** Both sides agree to the morning of the workday this many days from now. */
    async function agreeOn(orderId: string, days: number) {
      const { slots } = await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${nextWorkday(days)}`), 200);
      const { proposalId } = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/windows`, { expectedVersion: await versionOf(orderId), start: slots[0].startsAt, end: slots[0].endsAt }), 201);
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/windows/${proposalId}/respond`, { expectedVersion: await versionOf(orderId), decision: 'accept' }), 200);
      return { orderId, startsAt: new Date(slots[0].startsAt), endsAt: new Date(slots[0].endsAt), acceptedAt: sb.clock.now() };
    }
    const waits = (orderId: string) => rows(`SELECT due_at FROM jobs WHERE kind = 'handoff.wait' AND payload->>'orderId' = $1 ORDER BY due_at`, orderId);

    it.each([['with a new tap', true], ['without one', false]])('moves the review with the acceptance to an earlier day, %s', async (_name, tapped) => {
      const made = await dated();
      await did(made.orderId, 'ready');
      sb.clock.advance(MIN);
      const { orderId, startsAt, endsAt } = await agreeOn(made.orderId, 1);
      expect(endsAt.getTime()).toBeLessThan(made.startsAt.getTime() - 12 * HOUR);
      const eligibleAt = new Date(plus(endsAt, 30 * MIN));
      // Nobody has touched the order since: the time and its timer came with the acceptance.
      expect(await attemptOf(orderId)).toMatchObject({ eligible_at: eligibleAt, agreed_starts_at: startsAt, agreed_ends_at: endsAt });
      expect(await waits(orderId)).toEqual([{ due_at: eligibleAt }, { due_at: new Date(plus(made.endsAt, 30 * MIN)) }]);
      at(startsAt);
      if (tapped) { await did(orderId, 'ready'); await did(orderId, 'contact'); }
      at(eligibleAt, -SEC);
      await drain(sb);
      expect(await openRequest(orderId)).toBeUndefined();
      at(eligibleAt);
      await drain(sb);
      expect(await openRequest(orderId)).toBeDefined();
      if (tapped) {
        expect(await expectStatus(review(orderId, noShow(HERE)), 200)).toMatchObject({ holdUntil: today('18:00').toISOString() }); // that day's hold has not passed
        await expectStatus(handOver(orderId), 200);
      } else {
        // The old tap proves nothing, so nobody can blame the customer, and nothing ends by itself at the old time either.
        expect((await refused(review(orderId, noShow(HERE)), 409, 'no_show_not_proven')).missing).toEqual(['notice', 'contact']);
        at(made.endsAt, 30 * MIN);
        await drain(sb);
        expect(await events(orderId, 'review_opened')).toHaveLength(1);
        expect(await attemptOf(orderId)).toMatchObject({ result: null, disposition: null });
        expect(await statusOf(orderId)).toBe('confirmed');
        await expectStatus(handOver(orderId), 200);
      }
    });

    it('starts no clock for a pickup that nobody ever tapped, moved or not', async () => {
      const made = await dated();
      const { orderId, endsAt } = await agreeOn(made.orderId, 1);
      expect(await waits(orderId)).toEqual([]);
      for (const end of [endsAt, made.endsAt]) { at(end, 30 * MIN); await drain(sb); }
      expect(await openRequest(orderId)).toBeUndefined();
      expect(await attemptOf(orderId)).toBeUndefined();
      expect(await statusOf(orderId)).toBe('confirmed');
      await expectStatus(handOver(orderId), 200); // and Sara can still collect it

      const known = await dated(); // the attempt exists, without a tap
      await db.query('INSERT INTO handoff_attempts (seller_order_id, maker_id, market_id, sequence, agreed_starts_at, agreed_ends_at, created_at, updated_at) VALUES ($1, $2, $3, 1, $4, $5, $6, $6)',
        [known.orderId, C.makers.a, MARKET, known.startsAt, known.endsAt, sb.clock.now()]);
      await agreeOn(known.orderId, 1);
      expect(await waits(known.orderId)).toEqual([]);
      expect(await attemptOf(known.orderId)).toMatchObject({ eligible_at: null });
    });

    it('follows a time that both sides moved after the food was ready: an old timer opens nothing', async () => {
      const { orderId, startsAt, endsAt } = await dated();
      at(startsAt, -5 * HOUR);
      await did(orderId, 'ready');
      const later = await agreeOn(orderId, 2);
      at(endsAt, 30 * MIN);
      await drain(sb);
      expect(await openRequest(orderId)).toBeUndefined();
      const eligibleAt = plus(later.endsAt, 30 * MIN);
      expect((await attemptOf(orderId)).eligible_at.toISOString()).toBe(eligibleAt);
      at(eligibleAt);
      await drain(sb);
      expect(await openRequest(orderId)).toBeDefined();
    });

    describe('after both sides moved the time', () => {
      /** The food was ready for the first time, and the customer was tried. Then both sides agreed to the morning two workdays later. */
      async function moved() {
        const made = await dated();
        at(made.startsAt, -5 * HOUR);
        await did(made.orderId, 'ready');
        at(made.startsAt, MIN);
        await did(made.orderId, 'contact');
        sb.clock.advance(MIN);
        return agreeOn(made.orderId, 2);
      }

      it('does not count the taps for the earlier time', async () => {
        const { orderId, endsAt } = await moved();
        expect(await seenBy(orderId, P.makerA)).toMatchObject({ attempts: [{ notifiedAt: null, contactedAt: null, missing: ['notice', 'contact'] }], nextActions: ['report_ready', 'report_refusal', 'report_problem'] });
        await refused(event(orderId, 'contact'), 409, 'event_not_available'); // first the food is ready
        at(endsAt, 30 * MIN);
        await drain(sb);
        expect((await refused(review(orderId, noShow(HERE)), 409, 'no_show_not_proven')).missing).toEqual(['notice', 'contact']);
        await did(orderId, 'refusal', { reason: 'change_of_mind' });
        expect((await refused(review(orderId, { result: 'refused', fault: 'customer', ...HERE }), 409, 'refusal_not_proven')).missing).toEqual(['notice', 'customer_word']);
      });

      it('does not take a change of mind from between the two times', async () => {
        const { orderId, startsAt } = await moved(); // it was ready for the earlier time
        const refusal = { result: 'refused', fault: 'customer', ...HERE };
        sb.clock.advance(MIN);
        await did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
        at(startsAt);
        await did(orderId, 'ready');
        expect((await refused(review(orderId, refusal), 409, 'refusal_not_proven')).missing).toEqual(['customer_word']);
        await did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1); // in the same moment as the tap
        await expectStatus(review(orderId, refusal), 200);
      });

      it('counts a tap from after the acceptance, not one in the same moment, and tells the customer again', async () => {
        const { orderId, startsAt, endsAt } = await moved();
        expect((await did(orderId, 'ready')).missing).toContain('notice'); // nobody can say which came first
        sb.clock.advance(1);
        const tapped = sb.clock.now();
        expect(await did(orderId, 'ready')).toEqual({ state: 'waiting', eligibleAt: plus(endsAt, 30 * MIN), missing: ['contact'] });
        sb.clock.advance(MIN);
        await did(orderId, 'ready');
        at(startsAt);
        expect((await did(orderId, 'contact')).missing).toEqual([]);
        expect((await seenBy(orderId, P.buyer1)).attempts).toMatchObject([{ notifiedAt: tapped.toISOString(), contactedAt: sb.clock.now().toISOString(), eligibleAt: plus(endsAt, 30 * MIN) }]);
        expect((await events(orderId)).map(({ kind }) => kind)).toEqual(['ready', 'contact', 'ready', 'ready', 'contact']); // every tap stays on record
        expect(await rows(`SELECT payload->>'eligibleAt' AS until FROM notifications WHERE kind = 'handoff.ready' AND payload->>'orderId' = $1 ORDER BY created_at`, orderId)).toHaveLength(2);
      });

      it.each([['both', true, 'verified_no_show'], ['only ready', false, null]])('scores as support decided when the maker tapped again: %s', async (_name, contacted, wanted) => {
        const { orderId, startsAt, endsAt } = await moved();
        at(startsAt);
        await did(orderId, 'ready');
        if (contacted) await did(orderId, 'contact');
        at(endsAt, 30 * MIN);
        await drain(sb);
        if (!wanted) {
          expect((await refused(review(orderId, noShow(HERE)), 409, 'no_show_not_proven')).missing).toEqual(['contact']);
          return;
        }
        await expectStatus(review(orderId, noShow(HERE)), 200);
        at(today('18:00'));
        await drain(sb);
        expect(await score(orderId)).toEqual([{ version: 1, responsibility: 'customer', outcome: wanted, eligible: false }]);
        // The score names the tap that it relied on, not the one for the earlier time.
        const taps = await rows("SELECT id FROM attempt_events WHERE seller_order_id = $1 AND kind = 'ready' ORDER BY occurred_at", orderId);
        const [{ evidence_refs: refs }] = await rows('SELECT evidence_refs FROM fulfillment_decisions WHERE seller_order_id = $1', orderId);
        expect(refs.filter((ref: string) => ref.startsWith('ready:'))).toEqual([`ready:${taps[1].id}`]);
      });

      it('is not scored as a no-show on the taps for the earlier time, whatever a decision says', async () => {
        const { orderId, endsAt } = await moved();
        at(endsAt, 30 * MIN);
        await drain(sb);
        const { id } = await attemptOf(orderId);
        // A decision from before this rule: the score checks the same facts on its own.
        await db.query(`INSERT INTO attempt_events (attempt_id, seller_order_id, market_id, kind, evidence_id, occurred_at, details, actor_id, created_at)
          VALUES ($1, $2, $3, 'reviewed', gen_random_uuid(), $4, $5, $6, $4)`, [id, orderId, MARKET, sb.clock.now(), JSON.stringify({ decision: 1, reports: { customer: 0, maker: 0 }, result: 'no_show', fault: 'customer', basis: 'pickup_place', holdUntil: today('18:00') }), P.support]);
        await db.query('UPDATE handoff_attempts SET site_verified = true WHERE id = $1', [id]);
        await expectStatus(supportCancel(orderId), 200);
        expect(await score(orderId)).toEqual([expect.objectContaining({ outcome: 'pending_review' })]);
      });
    });

    it('decides nothing and moves no money', async () => {
      const made = await onTheWay();
      const before = await books(made.orderId);
      at(made.startsAt);
      await did(made.orderId, 'arrival');
      at(made.startsAt, 2 * HOUR); // the worker was down for a while
      await drain(sb);
      await drain(sb);
      expect(await books(made.orderId)).toEqual(before);
      expect(await attemptOf(made.orderId)).toMatchObject({ result: null });
      expect(await events(made.orderId, 'review_opened')).toHaveLength(1);
    });

    it('does nothing after a handover or a cancellation', async () => {
      for (const end of [handOver, cancel]) {
        const { orderId, startsAt } = await onTheWay();
        at(startsAt);
        await did(orderId, 'arrival');
        await expectStatus(end(orderId), 200);
        sb.clock.advance(HOUR);
        await drain(sb);
        expect(await events(orderId, 'review_opened')).toEqual([]);
        expect(await openRequest(orderId)).toBeUndefined();
      }
    });
  });

  describe('what each side can report', () => {
    it('refuses the event of another side, another method or another order', async () => {
      const { orderId, startsAt } = await dated(DELIVERY);
      at(startsAt, -30 * MIN);
      await refused(event(orderId, 'arrival'), 409, 'handoff_not_available'); // it has not left
      await depart(orderId);
      await refused(event(orderId, 'ready'), 409, 'event_not_available');
      await refused(event(orderId, 'contact'), 409, 'event_not_available'); // nothing was said to the customer yet
      await refused(event(orderId, 'hold', { until: plus(sb.clock.now(), HOUR) }), 409, 'event_not_available');
      for (const kind of ['arrival', 'contact']) await refused(event(orderId, kind, {}, P.buyer1), 403, 'forbidden');
      for (const person of [P.makerB, P.buyer2, P.support]) await refused(event(orderId, 'arrival', {}, person), 404, 'order_not_found');
      await expectStatus(event(orderId, 'arrival', { at: startsAt }), 422); // no client names a time
      await expectStatus(event(orderId, 'refusal', { reason: 'other' }), 422); // "other" needs words
      await did(orderId, 'arrival');
      const other = await onTheWay();
      await refused(event(other.orderId, 'arrival', {}, P.makerA, (await attemptOf(orderId)).id), 404, 'attempt_not_found');
      const proofId = await (async () => { at(other.startsAt); await did(other.orderId, 'arrival'); return doorPhoto(other.orderId); })();
      const third = await onTheWay();
      await refused(event(third.orderId, 'arrival', { proofId }), 409, 'proof_not_of_attempt');
      expect(await events(third.orderId)).toEqual([]);
      const pickup = await dated();
      await refused(event(pickup.orderId, 'arrival'), 409, 'event_not_available');
    });

    it('does not count a try to reach the customer after the wait', async () => {
      const { orderId, startsAt } = await onTheWay();
      at(startsAt);
      await did(orderId, 'arrival');
      at(startsAt, 10 * MIN + SEC);
      await refused(event(orderId, 'contact'), 409, 'event_not_available');
      expect(await attemptOf(orderId)).toMatchObject({ contacted_at: null });
    });

    it.each([['a pickup', false], ['a delivery', true]])('counts a try to reach the customer only from the agreed start, and says so when it is too early: %s', async (_name, delivery) => {
      const { orderId, startsAt, endsAt } = delivery ? await onTheWay() : await dated();
      at(startsAt, -10 * MIN);
      await did(orderId, delivery ? 'arrival' : 'ready');
      expect((await seenBy(orderId, P.makerA)).nextActions).not.toContain('contact');
      at(startsAt, -SEC);
      expect(await refused(event(orderId, 'contact'), 409, 'contact_too_early')).toMatchObject({ availableAt: startsAt.toISOString() });
      expect(await attemptOf(orderId)).toMatchObject({ contacted_at: null });
      expect(await events(orderId, 'contact')).toEqual([]);
      at(startsAt);
      expect((await seenBy(orderId, P.makerA)).nextActions).toContain('contact');
      expect((await did(orderId, 'contact')).missing).not.toContain('contact');
      at(delivery ? startsAt : endsAt, (delivery ? 10 : 30) * MIN);
      await expectStatus(event(orderId, 'problem', { reason: 'cannot_reach' }), 200);
      await expectStatus(review(orderId, noShow(delivery ? said() : HERE)), 200);
    });

    it('lets a box without an agreed time be asked about right after it is ready', async () => {
      const orderId = await box();
      await did(orderId, 'ready');
      expect((await did(orderId, 'contact')).missing).toEqual([]);
    });

    it('gives neither the review nor the score a try from before the agreed start', async () => {
      const { orderId, startsAt, endsAt } = await dated({}, true);
      at(startsAt, -10 * MIN);
      await did(orderId, 'ready');
      sb.clock.advance(MIN);
      // Written past the rule: both check the same facts on their own.
      await db.query('UPDATE handoff_attempts SET contacted_at = $2 WHERE seller_order_id = $1', [orderId, sb.clock.now()]);
      at(endsAt, 30 * MIN);
      await drain(sb);
      expect((await refused(review(orderId, noShow(HERE)), 409, 'no_show_not_proven')).missing).toEqual(['contact']);
      const { id } = await attemptOf(orderId);
      await db.query(`INSERT INTO attempt_events (attempt_id, seller_order_id, market_id, kind, evidence_id, occurred_at, details, actor_id, created_at)
        VALUES ($1, $2, $3, 'reviewed', gen_random_uuid(), $4, $5, $6, $4)`, [id, orderId, MARKET, sb.clock.now(), JSON.stringify({ decision: 1, reports: { customer: 0, maker: 0 }, result: 'no_show', fault: 'customer', basis: 'pickup_place', holdUntil: today('18:00') }), P.support]);
      await db.query('UPDATE handoff_attempts SET site_verified = true WHERE id = $1', [id]);
      await expectStatus(supportCancel(orderId), 200);
      expect(await score(orderId)).toEqual([expect.objectContaining({ outcome: 'pending_review' })]);
    });

    it.each([['the maker', P.makerA, 'refusal', 'change_of_mind'], ['the customer', P.buyer1, 'refusal', 'wrong_item'], ['the customer', P.buyer1, 'problem', 'late']])('opens a review at once when %s reports it (%#)', async (_who, person, kind, reason) => {
      const { orderId } = await onTheWay();
      const before = await books(orderId);
      expect(await did(orderId, kind, { reason, note: SECRET }, person)).toMatchObject({ state: 'under_review' });
      expect(await openRequest(orderId)).toEqual({ requested_by: person });
      expect(await events(orderId, kind)).toEqual([expect.objectContaining({ actor_id: person, details: { reason, note: SECRET } })]);
      expect(await books(orderId)).toEqual(before);
    });
  });

  describe('proof that nobody was there', () => {
    it('records a delivery with the door photo, and tells the maker what is missing until then', async () => {
      const { orderId, startsAt } = await onTheWay();
      at(startsAt);
      await did(orderId, 'arrival');
      expect(await seenBy(orderId, P.makerA)).toMatchObject({ attempts: [{ sequence: 1, state: 'waiting', missing: ['contact', 'photo'] }], nextActions: ['contact', 'send_photo', 'report_refusal', 'report_problem'],
        label: { en: 'Waiting for confirmation', ar: 'بانتظار التأكيد' } });
      const proofId = await doorPhoto(orderId);
      expect(await statusOf(orderId)).toBe('confirmed'); // a photo is evidence, not a delivery
      expect((await did(orderId, 'contact')).missing).toEqual([]);
      expect(await refused(review(orderId, noShow(photoOf(proofId))), 409, 'too_early')).toMatchObject({ eligibleAt: plus(startsAt, 10 * MIN) });
      at(startsAt, 10 * MIN);
      expect(await expectStatus(review(orderId, noShow(photoOf(proofId))), 200)).toEqual({ result: 'no_show', fault: 'customer', decision: 1, reports: { customer: 0, maker: 0 }, holdUntil: today('18:00').toISOString(), objectUntil: today('18:00').toISOString(), orderStatus: 'confirmed' });
      expect(await attemptOf(orderId)).toMatchObject({ result: null, site_verified: true, site_note: JUDGED }); // the result is written when the order ends
      expect(await events(orderId, 'reviewed')).toEqual([expect.objectContaining({ actor_id: P.support, evidence_id: proofId })]);
      await refused(review(orderId, noShow(photoOf(proofId))), 409, 'already_reviewed');
    });

    it('needs the photo of this attempt with its location, or the customer who admits it', async () => {
      const { orderId, startsAt } = await onTheWay();
      at(startsAt);
      await did(orderId, 'arrival');
      await did(orderId, 'contact');
      at(startsAt, 10 * MIN);
      await drain(sb);
      const missing = async (body: Row) => (await refused(review(orderId, noShow(body)), 409, 'no_show_not_proven')).missing;
      expect(await missing({})).toEqual(['photo']);
      const other = await nobodyOpened();
      await refused(review(orderId, noShow(photoOf(other.proofId))), 409, 'proof_not_of_attempt');
      await expectStatus(review(orderId, noShow({ site: { basis: 'photo' } })), 422);
      await refused(review(orderId, noShow(HERE)), 422, 'invalid_site');
      expect(await attemptOf(orderId)).toMatchObject({ result: null, site_verified: null });
      expect(await expectStatus(review(orderId, noShow(said())), 200)).toMatchObject({ result: 'no_show' });
    });

    it('is not proven without a location, even with a photo', async () => {
      const { orderId, proofId } = await nobodyOpened();
      await withTx(db, async (tx) => { // a photo from before the rule that every such photo carries one
        await tx.query("SET LOCAL session_replication_role = 'replica'");
        await tx.query('UPDATE handoff_proofs SET latitude = NULL, longitude = NULL, accuracy_meters = NULL WHERE id = $1', [proofId]);
      });
      expect((await refused(review(orderId, noShow(photoOf(proofId))), 409, 'no_show_not_proven')).missing).toEqual(['photo']);
    });

    it('names every missing fact of a delivery and of a pickup', async () => {
      const late = await onTheWay();
      at(late.endsAt, MIN);
      await did(late.orderId, 'arrival');
      at(late.endsAt, HOUR);
      await drain(sb);
      expect((await refused(review(late.orderId, noShow({})), 409, 'no_show_not_proven')).missing).toEqual(['in_time', 'contact', 'photo']);
      const never = await onTheWay();
      await did(never.orderId, 'problem', { reason: 'late' }, P.buyer1);
      expect((await refused(review(never.orderId, noShow(said())), 409, 'no_show_not_proven')).missing).toEqual(['notice', 'contact']);
      const pickup = await dated({}, true);
      at(pickup.endsAt, MIN);
      await did(pickup.orderId, 'ready');
      at(pickup.endsAt, HOUR);
      await drain(sb);
      expect((await refused(review(pickup.orderId, noShow(HERE)), 409, 'no_show_not_proven')).missing).toEqual(['in_time', 'contact']);
    });

    it('allows only the faults that fit, and no fault of the customer without the place', async () => {
      const { orderId, proofId } = await nobodyOpened();
      for (const body of [{ result: 'no_show', fault: 'maker' }, { result: 'no_show', fault: 'unclear' }, { result: 'failed', fault: 'customer' }]) await refused(review(orderId, { ...body, ...photoOf(proofId) }), 422, 'invalid_result');
      expect((await refused(review(orderId, { result: 'refused', fault: 'customer' }), 409, 'refusal_not_proven')).missing).toEqual(['report', 'photo']);
      await did(orderId, 'refusal', { reason: 'change_of_mind' });
      expect((await refused(review(orderId, { result: 'refused', fault: 'customer' }), 409, 'refusal_not_proven')).missing).toEqual(['photo']);
      await expectStatus(review(orderId, { result: 'refused', fault: 'customer', note: ' ' }), 422);
      expect(await expectStatus(review(orderId, { result: 'refused', fault: 'customer', ...photoOf(proofId) }), 200)).toMatchObject({ result: 'refused', orderStatus: 'confirmed' });
    });

    it('is no refusal of a pickup that was never marked ready, whoever says so, and also after closing', async () => {
      const { orderId, startsAt } = await dated({}, true);
      const missing = async (over: Row = HERE) => (await refused(review(orderId, { result: 'refused', fault: 'customer', ...over }), 409, 'refusal_not_proven')).missing;
      at(startsAt, -HOUR);
      await did(orderId, 'problem', { reason: 'cannot_reach' }); // opens the review, and says nothing about a refusal
      expect(await missing()).toEqual(['notice', 'report', 'agreed_start', 'customer_word']);
      expect(await missing({})).toEqual(['notice', 'report', 'agreed_start', 'site']);
      await did(orderId, 'refusal', { reason: 'change_of_mind' });
      expect(await missing()).toEqual(['notice', 'agreed_start', 'customer_word']);
      at(today('19:00'));
      expect(await missing()).toEqual(['notice', 'customer_word']);
      await did(orderId, 'ready');
      expect(await missing()).toEqual(['customer_word']); // the maker's word and their own address prove no refusal
      expect(await expectStatus(review(orderId, { result: 'refused', fault: 'customer', ...said() }), 200)).toMatchObject({ result: 'refused' });
    });

    it('is a refusal of a pickup when the customer said so in the app', async () => {
      for (const site of [HERE, ADMITTED]) {
        const { orderId, startsAt } = await dated({}, true);
        at(startsAt);
        await did(orderId, 'ready');
        await did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
        expect(await expectStatus(review(orderId, { result: 'refused', fault: 'customer', ...site }), 200)).toMatchObject({ result: 'refused' });
      }
    });

    it('takes only a change of mind by the customer as their admission of a refusal', async () => {
      const { orderId } = await nobodyOpened();
      const refusal = { result: 'refused', fault: 'customer' };
      const missing = async () => (await refused(review(orderId, { ...refusal, ...ADMITTED }), 409, 'refusal_not_proven')).missing;
      await did(orderId, 'refusal', { reason: 'change_of_mind' }); // the maker says so
      expect(await missing()).toEqual(['customer_word']);
      for (const reason of ['wrong_item', 'damaged']) await did(orderId, 'refusal', { reason }, P.buyer1);
      await did(orderId, 'refusal', { reason: 'other', note: SECRET }, P.buyer1);
      await did(orderId, 'problem', { reason: 'cannot_reach' }, P.buyer1);
      expect(await missing()).toEqual(['customer_word']);
      await did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
      await expectStatus(review(orderId, { ...refusal, ...ADMITTED }), 200);
    });

    it('takes a change of mind only from after the maker was there', async () => {
      const { orderId, startsAt } = await onTheWay();
      const refusal = { result: 'refused', fault: 'customer', ...ADMITTED };
      await did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
      sb.clock.advance(1);
      await did(orderId, 'arrival');
      at(startsAt);
      expect((await refused(review(orderId, refusal), 409, 'refusal_not_proven')).missing).toEqual(['customer_word']);
      await did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
      await expectStatus(review(orderId, refusal), 200);
    });

    it('is no refusal before the agreed time begins: refused one second before, accepted at that second', async () => {
      const { orderId, startsAt } = await onTheWay();
      sb.clock.advance(MIN); // one minute after the maker left
      await did(orderId, 'refusal', { reason: 'change_of_mind' });
      expect((await refused(review(orderId, { result: 'refused', fault: 'customer', ...said() }), 409, 'refusal_not_proven')).missing).toEqual(['notice', 'agreed_start']);
      await did(orderId, 'arrival');
      at(startsAt, -SEC);
      expect((await refused(review(orderId, { result: 'refused', fault: 'customer', ...said() }), 409, 'refusal_not_proven')).missing).toEqual(['agreed_start']);
      at(startsAt);
      await expectStatus(review(orderId, { result: 'refused', fault: 'customer', ...said() }), 200);
    });

    it('takes no word of the customer that nobody can trace', async () => {
      const { orderId } = await nobodyOpened();
      const missing = async (body: Row, code: string) => (await refused(review(orderId, { ...body, ...ADMITTED }), 409, code)).missing;
      expect(await missing(noShow({}), 'no_show_not_proven')).toEqual(['customer_word']);
      expect(await missing({ result: 'refused', fault: 'customer' }, 'refusal_not_proven')).toEqual(['report', 'customer_word']);
      expect(await missing({ result: 'failed', fault: 'maker' }, 'confirmation_missing')).toEqual(['customer_word']);
      await did(orderId, 'problem', { reason: 'cannot_reach' }); // the maker's own report is not the customer's word
      expect(await missing(noShow({}), 'no_show_not_proven')).toEqual(['customer_word']);
      for (const confirmed of [{ channel: 'phone' }, { at: sb.clock.now().toISOString() }, { channel: 'rumour', at: sb.clock.now().toISOString() }]) {
        await expectStatus(review(orderId, noShow({ site: { basis: 'customer_confirmed', confirmed } })), 422);
      }
      // "I am at home" is no admission, and nor is any other report: for a no-show the reviewer always says how and when they heard it.
      await did(orderId, 'problem', { reason: 'cannot_reach' }, P.buyer1);
      await did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
      expect(await missing(noShow({}), 'no_show_not_proven')).toEqual(['customer_word']);
      await expectStatus(review(orderId, noShow(said())), 200);
    });

    it('takes the report of a customer as their word against the maker', async () => {
      const { orderId } = await nobodyOpened();
      await did(orderId, 'problem', { reason: 'wrong_place' }, P.buyer1);
      await expectStatus(review(orderId, { result: 'failed', fault: 'maker', ...ADMITTED }), 200);
    });

    it('keeps how and when the customer said it for the logged evidence, and only the basis in the audit row', async () => {
      const { orderId, startsAt } = await nobodyOpened(); // the maker arrived at 14:07
      const arrived = new Date(plus(startsAt, 7 * MIN));
      for (const time of [plus(arrived, -SEC), plus(sb.clock.now(), SEC)]) await refused(review(orderId, noShow(said({ at: time }))), 422, 'invalid_confirmation');
      await expectStatus(review(orderId, noShow(said({ at: arrived.toISOString() }))), 200);
      const seen = await expectStatus(call(P.support, 'GET', `/v1/ops/orders/${orderId}/handoffs/evidence?purpose=checking`), 200);
      expect(seen.decisions).toEqual([expect.objectContaining({ attempt: 1, result: 'no_show', fault: 'customer', basis: 'customer_confirmed', confirmed: { channel: 'phone', at: arrived.toISOString() }, reviewerId: P.support, note: JUDGED })]);
      const [{ after }] = await rows("SELECT after FROM audit_events WHERE subject_id = $1 AND action = 'handoff.attempt_reviewed'", orderId);
      expect(after).toMatchObject({ basis: 'customer_confirmed' });
      expect(JSON.stringify(after)).not.toMatch(/phone|T\d\d:/);
    });

    it('needs an open review', async () => {
      const { orderId } = await onTheWay();
      await refused(review(orderId, UNCLEAR), 409, 'review_not_open');
    });

    it('respects what each side has confirmed', async () => {
      const maker = await nobodyOpened();
      await expectStatus(confirm(maker.orderId, P.makerA), 200);
      await refused(review(maker.orderId, noShow(photoOf(maker.proofId))), 409, 'handoff_confirmed');
      await refused(review(maker.orderId, { result: 'refused', fault: 'maker' }), 409, 'handoff_confirmed');
      await expectStatus(review(maker.orderId, UNCLEAR), 200);
      const customer = await nobodyOpened();
      await expectStatus(confirm(customer.orderId, P.buyer1), 200);
      await refused(review(customer.orderId, UNCLEAR), 409, 'handoff_confirmed');
    });
  });

  describe('who may decide', () => {
    async function person(role: string, marketId: string | null) {
      const id = randomUUID();
      await db.query(`INSERT INTO persons (id, display_name, email, preferred_language) VALUES ($1, 'Staff (synthetic)', $2, 'en')`, [id, `${id}@example.test`]);
      await grant(id, role, marketId);
      return id;
    }
    const grant = (id: string, role: string, marketId: string | null) => db.query('INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, $2, $3, $4)', [id, role, marketId, sb.clock.now()]);
    const revoke = (id: string) => db.query("UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'Synthetic' WHERE person_id = $1 AND revoked_at IS NULL", [id, sb.clock.now(), P.founderA]);

    it('is support or a lead of that market, never a side of the order', async () => {
      const { orderId } = await nobodyOpened();
      for (const role of ['OPS', 'FIN', 'COMP', 'OWN']) await refused(review(orderId, UNCLEAR, await person(role, role === 'OWN' ? null : MARKET)), 403, 'missing_grant');
      await refused(review(orderId, UNCLEAR, await person('SUP', LONDON)), 403, 'missing_grant');
      await refused(review(orderId, UNCLEAR, P.buyer2), 403, 'missing_grant');
      for (const side of [P.buyer1, P.makerA]) {
        await grant(side, 'SUP', MARKET);
        await refused(review(orderId, UNCLEAR, side), 403, 'reviewer_is_party');
        await revoke(side);
      }
      expect(await attemptOf(orderId)).toMatchObject({ result: null });
      expect(await expectStatus(review(orderId, UNCLEAR, await person('LEAD', MARKET)), 200)).toMatchObject({ result: 'failed' });
    });

    it('is asked again after the wait for the order', async () => {
      const { orderId } = await nobodyOpened();
      const staff = await person('SUP', MARKET);
      const holder = await db.connect();
      let waiting: Promise<Reply>;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [orderId]);
        waiting = review(orderId, UNCLEAR, staff);
        await blocked(1);
        await revoke(staff);
      } finally { await holder.query('ROLLBACK'); holder.release(); }
      await refused(waiting!, 403, 'missing_grant');
    });

    it('sees the attempts as staff, and nobody else does', async () => {
      const { orderId } = await nobodyOpened();
      await expectStatus(review(orderId, UNCLEAR), 200);
      for (const role of ['OPS', 'SUP', 'LEAD']) expect(await seenBy(orderId, await person(role, MARKET))).toMatchObject({ attempts: [{ result: 'failed', fault: 'unclear' }] });
      for (const stranger of [P.makerB, P.buyer2, await person('FIN', MARKET), await person('SUP', LONDON)]) await refused(call(stranger, 'GET', `/v1/orders/${orderId}/attempts`), 404, 'order_not_found');
    });
  });

  describe('food that was not handed over', () => {
    it('is kept until the maker closes, and then the order ends once', async () => {
      const { orderId } = await nobodyCame();
      expect(await expectStatus(review(orderId, noShow(HERE)), 200)).toMatchObject({ holdUntil: today('18:00').toISOString(), orderStatus: 'confirmed' });
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'held', result: 'no_show', fault: 'customer', holdUntil: today('18:00').toISOString() } });
      at(today('18:00'), -SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      sb.clock.advance(SEC);
      await drain(sb);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
      expect(await attemptOf(orderId)).toMatchObject({ result: 'no_show', disposition: 'expired', resolved_at: sb.clock.now() });
      expect(await listed(orderId)).toBeUndefined();
      expect(await rows('SELECT resolved_by FROM handoff_review_requests WHERE seller_order_id = $1', orderId)).toEqual([{ resolved_by: P.support }]);
      expect(await rows('SELECT trigger_kind, actor_id FROM cancel_decisions WHERE seller_order_id = $1', orderId)).toEqual([{ trigger_kind: 'customer_no_show', actor_id: null }]);
      for (const person of [P.buyer1, P.makerA]) {
        expect(await expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200)).toMatchObject({ status: 'canceled', cancellation: { kind: 'customer_no_show', refundDueMinor: 0 } });
      }
    });

    it('can still be collected at 16:00, at no extra cost', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      const before = await books(orderId);
      await refused(review(orderId, UNCLEAR), 409, 'already_reviewed');
      at(today('16:00'));
      await expectStatus(handOver(orderId), 200);
      expect((await books(orderId)).payments).toEqual(before.payments);
      expect(await attemptOf(orderId)).toMatchObject({ result: 'completed' });
      at(today('18:00'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('completed');
    });

    it('is refused from the first moment after closing, even when the job is late', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      at(today('18:00'));
      for (const late of [handOver(orderId), confirm(orderId, P.buyer1), confirm(orderId, P.makerA)]) await refused(late, 409, 'food_expired');
      expect(await rows('SELECT 1 FROM handoff_confirmations WHERE seller_order_id = $1', orderId)).toEqual([]);
      const view = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200);
      expect(view.nextActions).toEqual([]);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision' } }); // the timer should have ended it. Support sees that it did not
    });

    it('keeps the review time of a box when the maker changes their hours after "ready"', async () => {
      const orderId = await box();
      at(today('12:00'));
      expect(await did(orderId, 'ready')).toMatchObject({ eligibleAt: today('18:30').toISOString() });
      const hours = async (end: string | null) => {
        const [{ version }] = await rows('SELECT version FROM maker_calendars WHERE maker_id = $1', C.makers.a);
        const day = end ? [{ start: '09:00', end, limitUnits: 40 }] : [{ start: '09:00', end: '13:00', limitUnits: 40 }, { start: '14:00', end: '18:00', limitUnits: 40 }];
        await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: version, zone: 'America/New_York', weeklyHours: Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, day])), leadMinutes: 120, cutoffRule: {} }), 200);
      };
      await hours('15:00');
      try {
        expect(await did(orderId, 'contact')).toMatchObject({ eligibleAt: today('18:30').toISOString() });
        at(today('15:30'));
        await drain(sb);
        expect(await openRequest(orderId)).toBeUndefined();
        expect((await attemptOf(orderId)).eligible_at).toEqual(today('18:30'));
      } finally { await hours(null); }
    });

    it('stays for the customer until the review time of a box that was ready late', async () => {
      const orderId = await box();
      at(today('17:00'));
      await did(orderId, 'ready');
      await did(orderId, 'contact');
      await did(orderId, 'refusal', { reason: 'change_of_mind' });
      at(today('17:30'));
      // Mona closes at 18:00, and nobody may look at a no-show before 19:30.
      expect(await expectStatus(review(orderId, { result: 'refused', fault: 'customer', ...said() }), 200)).toMatchObject({ holdUntil: today('19:30').toISOString() });
      await refused(event(orderId, 'hold', { until: today('19:29').toISOString() }), 422, 'hold_too_early');
      at(today('19:30'), -SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      await expectStatus(handOver(orderId), 200);
    });

    it('stays for the customer after the review time for as long as nobody has decided, and expires with a late decision', async () => {
      // Both end at 18:00 or later: an agreed time that ends when the maker closes, and a box that was ready at 17:00.
      const pickup = await nobodyCame(false);
      expect(sb.clock.now()).toEqual(today('18:30'));
      sb.clock.advance(40 * MIN);
      await drain(sb);
      await expectStatus(handOver(pickup.orderId), 200);

      const orderId = await box();
      at(today('17:00'));
      await did(orderId, 'ready');
      await did(orderId, 'contact');
      at(today('19:40'));
      await drain(sb);
      expect(await expectStatus(review(orderId, noShow(HERE)), 200)).toMatchObject({ holdUntil: today('19:30').toISOString() });
      await refused(handOver(orderId), 409, 'food_expired');
      at(today('20:40'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('can be given up earlier by the maker, and never later', async () => {
      const { orderId } = await nobodyOpened();
      await drain(sb);
      await refused(event(orderId, 'hold', { until: today('16:00').toISOString() }), 409, 'event_not_available');
      await expectStatus(review(orderId, noShow(said())), 200);
      await refused(event(orderId, 'hold', { until: today('18:01').toISOString() }), 422, 'hold_too_late');
      await refused(event(orderId, 'hold', { until: today('16:00').toISOString() }, P.buyer1), 403, 'forbidden');
      expect(await did(orderId, 'hold', { until: today('16:00').toISOString() })).toEqual({ state: 'held', holdUntil: today('16:00').toISOString() });
      await refused(event(orderId, 'hold', { until: today('17:00').toISOString() }), 422, 'hold_too_late');
      at(today('16:00'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('is given up only with 60 minutes for the customer, to the second', async () => {
      const { orderId } = await nobodyOpened(); // it is 14:17
      await expectStatus(review(orderId, noShow(said())), 200);
      const earliest = plus(sb.clock.now(), HOUR);
      expect(await refused(event(orderId, 'hold', { until: plus(sb.clock.now(), HOUR - SEC) }), 422, 'hold_too_early')).toMatchObject({ earliest });
      expect(await did(orderId, 'hold', { until: earliest })).toMatchObject({ holdUntil: earliest });
      expect(await shortened(orderId)).toEqual([{ recipient_id: P.buyer1, payload: { orderId, holdUntil: earliest, objectUntil: earliest, ...await stake(orderId, new Date(earliest)) } }]);
      expect((await seenBy(orderId, P.makerA)).nextActions).toEqual([]); // nothing earlier is left
      at(earliest, -SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      sb.clock.advance(SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('tells the customer the new time to object, and a report after it is refused', async () => {
      const { orderId } = await nobodyOpened(); // it is 14:17
      await expectStatus(review(orderId, noShow(said())), 200);
      expect((await told(orderId, P.buyer1))[0]).toMatchObject({ objectUntil: today('18:00').toISOString() });
      const until = today('15:30');
      await did(orderId, 'hold', { until: until.toISOString() });
      expect((await shortened(orderId))[0].payload).toMatchObject({ endsAt: until.toISOString(), objectUntil: until.toISOString() });
      at(until);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
      expect((await event(orderId, 'problem', { reason: 'late' }, P.buyer1)).status).toBe(409);
    });

    it('names no time to object when the maker gives it up after a final decision', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await did(orderId, 'problem', { reason: 'late' }, P.buyer1);
      await expectStatus(review(orderId, noShow(HERE)), 200);
      const until = today('16:00');
      await did(orderId, 'hold', { until: until.toISOString() });
      expect(await shortened(orderId)).toEqual([{ recipient_id: P.buyer1, payload: { orderId, holdUntil: until.toISOString(), ...await stake(orderId, until) } }]);
    });

    it('says that money is at stake, without amounts, when they cannot be worked out, and support can still decide', async () => {
      const { orderId } = await nobodyOpened();
      const name = (from: string, to: string) => withTx(db, async (tx) => { // the books are append-only, so the test forges the gap
        await tx.query("SET LOCAL session_replication_role = 'replica'");
        expect((await tx.query("UPDATE journals SET economic_event_key = replace(economic_event_key, $2, $3) WHERE seller_order_id = $1 AND kind = 'capture'", [orderId, from, to])).rowCount).toBe(1);
      });
      await name('capture:', 'lost:');
      await expectStatus(review(orderId, noShow(said())), 200);
      const closing = today('18:00').toISOString();
      expect(await told(orderId, P.buyer1)).toEqual([{ orderId, holdUntil: closing, objectUntil: closing, endsAt: closing, amountsUnknown: true }]);
      expect(await told(orderId, P.makerA)).toEqual([{ orderId, holdUntil: closing }]);
      const until = today('16:00').toISOString();
      await did(orderId, 'hold', { until });
      expect((await shortened(orderId)).map(({ payload }) => payload)).toEqual([{ orderId, holdUntil: until, objectUntil: until, endsAt: until, amountsUnknown: true }]);
      await name('lost:', 'capture:');
    });

    it('is given up at most three times, each by a whole minute', async () => {
      const { orderId } = await nobodyOpened();
      await expectStatus(review(orderId, noShow(said())), 200);
      await refused(event(orderId, 'hold', { until: today('18:00').toISOString() }), 422, 'hold_too_late');
      await refused(event(orderId, 'hold', { until: plus(today('17:59'), SEC) }), 422, 'hold_too_late');
      for (const until of ['17:59', '17:58', '17:57']) {
        expect((await seenBy(orderId, P.makerA)).nextActions).toEqual(['shorten_hold']);
        await did(orderId, 'hold', { until: today(until).toISOString() });
      }
      expect((await seenBy(orderId, P.makerA)).nextActions).toEqual([]);
      expect(await refused(event(orderId, 'hold', { until: today('17:00').toISOString() }), 409, 'hold_limit')).toMatchObject({ limit: 3 });
      expect(await events(orderId, 'hold')).toHaveLength(3);
      expect((await attemptsOfOrder(orderId)).holdUntil).toBe(today('17:57').toISOString());
    });

    it.each([['maker', 'refused'], ['unclear', 'failed']])('waits for support after a result with fault %s, in their list, and never ends by itself', async (fault, result) => {
      for (const made of [await nobodyOpened(), await nobodyCame()]) {
        const { orderId } = made;
        expect(await expectStatus(review(orderId, { result, fault }), 200)).toMatchObject({ orderStatus: 'confirmed' });
        sb.clock.advance(3 * DAY);
        await drain(sb);
        expect(await statusOf(orderId)).toBe('confirmed');
        expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision', fault } });
        expect((await expectStatus(call(P.support, 'GET', `/v1/ops/maker-cancellations?marketId=${MARKET}`), 200)).orders.map((o: Row) => o.sellerOrderId)).toContain(orderId);
        await expectStatus(supportCancel(orderId), 200);
        await drain(sb);
        expect(await rows('SELECT refund_total_minor = o.total_minor AS whole FROM cancel_decisions d JOIN seller_orders o ON o.id = d.seller_order_id WHERE o.id = $1', orderId)).toEqual([{ whole: true }]);
        expect(await attemptOf(orderId)).toMatchObject({ result });
      }
    });

    it('never goes back on sale after it expired', async () => {
      const waiting = await box();
      at(today('12:00'));
      await did(waiting, 'ready');
      await did(waiting, 'problem', { reason: 'other', note: SECRET });
      await expectStatus(review(waiting, UNCLEAR), 200);
      at(today('18:30'));
      await drain(sb);
      expect(await attemptOf(waiting)).toMatchObject({ disposition: 'expired', result: null });
      expect(await stock(waiting)).toEqual([]);
      await expectStatus(makerCancel(waiting, 'return_to_stock'), 200);
      expect(await stock(waiting)).toEqual([{ kind: 'waste', quantity: 1, actor_id: P.makerA }]);
      await drain(sb);

      const held = await box();
      at(today('12:00'));
      await did(held, 'ready');
      await did(held, 'problem', { reason: 'cannot_reach' });
      await expectStatus(review(held, UNCLEAR), 200);
      await expectStatus(makerCancel(held, 'return_to_stock'), 200); // it is 12:00: the box is still good
      expect(await stock(held)).toEqual([{ kind: 'return_to_stock', quantity: 1, actor_id: P.makerA }]);
      await drain(sb);

      const gone = await box();
      at(today('12:00'));
      await did(gone, 'ready');
      await did(gone, 'contact');
      at(today('18:30'));
      await refused(review(gone, noShow(HERE)), 409, 'review_not_open'); // the timer opens it
      await drain(sb);
      await expectStatus(review(gone, noShow(HERE)), 200);
      at(today('19:30'));
      await drain(sb);
      expect(await stock(gone)).toEqual([{ kind: 'waste', quantity: 1, actor_id: P.support }]);
    });

    it('is not ended while one side says that it was handed over: support decides', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await expectStatus(confirm(orderId, P.makerA), 200);
      at(today('18:00'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await attemptOf(orderId)).toMatchObject({ disposition: null });
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision' } });
      await expectStatus(confirm(orderId, P.buyer1), 200);
      expect(await statusOf(orderId)).toBe('completed');
    });

    it('cannot be used to get everything back with a free-cancel right', async () => {
      const made = await dated({}, true);
      const { slots } = await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${nextWorkday(6)}`), 200);
      const { proposalId } = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${made.orderId}/windows`, { expectedVersion: await versionOf(made.orderId), start: slots[0].startsAt, end: slots[0].endsAt }), 201);
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${made.orderId}/windows/${proposalId}/respond`, { expectedVersion: await versionOf(made.orderId), decision: 'reject' }), 200);
      at(made.startsAt);
      await did(made.orderId, 'ready');
      await did(made.orderId, 'contact');
      at(made.endsAt, 30 * MIN);
      await drain(sb);
      await refused(cancel(made.orderId), 409, 'cancel_needs_support'); // the review is open
      await expectStatus(review(made.orderId, noShow(HERE)), 200);
      await refused(cancel(made.orderId), 409, 'cancel_needs_support');
      await refused(call(P.makerA, 'POST', `/v1/orders/${made.orderId}/windows`, { expectedVersion: await versionOf(made.orderId), start: slots[1].startsAt, end: slots[1].endsAt }), 409, 'window_not_available');
      at(today('18:00'));
      await drain(sb);
      expect(await rows('SELECT trigger_kind, refund_total_minor FROM cancel_decisions WHERE seller_order_id = $1', made.orderId)).toEqual([{ trigger_kind: 'customer_no_show', refund_total_minor: 0 }]);
      expect(await rows("SELECT after->'retainedMakerMinor' AS kept FROM audit_events WHERE subject_id = $1 AND action = 'order.ended_not_collected'", made.orderId)).toEqual([{ kept: expect.any(Number) }]);
      expect((await books(made.orderId)).payables).toEqual([expect.objectContaining({ status: 'reversed' })]);
    });

    it('is not ended by the timer of another attempt', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      at(today('18:00'));
      await runExpiry(orderId, randomUUID());
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await attemptOf(orderId)).toMatchObject({ disposition: null, result: null });
      await runExpiry(orderId);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('is not handed over by a review after the attempt has its result', async () => {
      const { orderId } = await nobodyOpened();
      // Part B will close an attempt while the order goes on. Nothing in part A does.
      await db.query("UPDATE handoff_attempts SET result = 'no_show', resolved_at = $2 WHERE seller_order_id = $1", [orderId, sb.clock.now()]);
      await refused(completeReview(orderId), 409, 'no_open_attempt');
      for (const [person, kind, over] of [[P.makerA, 'arrival', {}], [P.makerA, 'contact', {}], [P.makerA, 'problem', { reason: 'late' }], [P.buyer1, 'refusal', { reason: 'change_of_mind' }]] as const) {
        expect(await refused(event(orderId, kind, over, person), 409, 'attempt_closed')).toMatchObject({ result: 'no_show' });
      }
      // Every route checks before. The one place that completes an order checks for itself, for whoever calls it next.
      await expect(withTx(db, async (tx) => completeHandoff({ tx, order: await lockOrder(tx, orderId), personId: P.makerA, party: 'maker', now: sb.clock.now(), completedMethod: null } as any, 'code')))
        .rejects.toMatchObject({ code: 'no_open_attempt' });
      expect(await statusOf(orderId)).toBe('confirmed');
      expect((await books(orderId)).payables).toEqual([expect.objectContaining({ status: 'pending' })]);
    });
  });

  describe('the hour after a decision', () => {
    const objects = (orderId: string) => event(orderId, 'problem', { reason: 'late' }, P.buyer1);
    /** Support decides late in the day: before closing with 30 minutes left, after closing, or about a box that was brought after closing. */
    async function lateDecision(kind: string) {
      let orderId: string;
      let body = noShow(HERE);
      if (kind === 'a delivery that failed after closing') {
        orderId = await box(DELIVERY);
        at(today('18:50'));
        await depart(orderId);
        at(today('19:00'));
        await did(orderId, 'arrival');
        await did(orderId, 'contact');
        body = noShow(photoOf(await doorPhoto(orderId)));
        at(today('19:10'));
      } else {
        ({ orderId } = await nobodyCame(kind === 'before closing'));
        if (kind === 'before closing') at(today('17:30'));
      }
      await drain(sb);
      const decidedAt = sb.clock.now();
      const holdUntil = today(kind === 'a pickup after closing' ? '18:30' : '18:00');
      const until = new Date(plus(decidedAt, HOUR));
      expect(await expectStatus(review(orderId, body), 200)).toMatchObject({ holdUntil: holdUntil.toISOString(), objectUntil: until.toISOString(), orderStatus: 'confirmed' });
      return { orderId, body, holdUntil, until };
    }
    const kinds = ['before closing', 'a pickup after closing', 'a delivery that failed after closing'];

    it.each(kinds)('keeps the order open for 60 minutes, to the second, while the food has expired: %s', async (kind) => {
      const { orderId, holdUntil, until } = await lateDecision(kind);
      const before = await books(orderId);
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'handoff.not_delivered' AND payload->>'orderId' = $1 ORDER BY recipient_id = $2 DESC`, orderId, P.buyer1))
        .toEqual([{ recipient_id: P.buyer1, payload: { orderId, holdUntil: holdUntil.toISOString(), objectUntil: until.toISOString(), ...await stake(orderId, until) } }, { recipient_id: P.makerA, payload: { orderId, holdUntil: holdUntil.toISOString() } }]);
      if (sb.clock.now() < holdUntil) at(holdUntil);
      await drain(sb);
      await refused(handOver(orderId), 409, kind.startsWith('a delivery') ? 'no_open_attempt' : 'food_expired');
      expect(await attemptOf(orderId)).toMatchObject({ disposition: 'expired', result: null });
      expect(await seenBy(orderId, P.buyer1)).toMatchObject({ attempts: [{ state: 'expired', objectUntil: until.toISOString() }], nextActions: ['report_refusal', 'report_problem'] });
      expect((await seenBy(orderId, P.makerA)).nextActions).toEqual([]);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'held', objectUntil: until.toISOString() } }); // support has nothing to do
      at(until, -SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await books(orderId)).toEqual(before);
      at(until);
      await drain(sb);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
      expect(await rows('SELECT refund_total_minor FROM cancel_decisions WHERE seller_order_id = $1', orderId)).toEqual([{ refund_total_minor: 0 }]);
      expect((await books(orderId)).payables).toEqual([expect.objectContaining({ status: 'reversed' })]);
    });

    it.each(kinds)('hears the customer until its last second, and then support decides once more: %s', async (kind) => {
      const { orderId, body, until } = await lateDecision(kind);
      at(until, -SEC);
      await drain(sb);
      expect(await expectStatus(objects(orderId), 200)).toEqual({ state: 'under_review' });
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision', reports: { customer: 1 } } });
      at(until);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      sb.clock.advance(HOUR);
      expect(await expectStatus(review(orderId, body), 200)).toMatchObject({ decision: 2, objectUntil: null });
      expect(await seenBy(orderId, P.buyer1)).toMatchObject({ attempts: [{ objectUntil: null }], nextActions: [] });
      await refused(objects(orderId), 409, 'food_expired');
      await drain(sb); // no further hour
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('never ends before a time that the customer was already promised, also after a quick second decision', async () => {
      const { orderId, body, until } = await lateDecision('before closing'); // 17:30, so 18:30 was promised
      sb.clock.advance(2 * MIN);
      await objects(orderId);
      sb.clock.advance(MIN);
      expect(await expectStatus(review(orderId, body), 200)).toMatchObject({ decision: 2, objectUntil: null });
      expect((await told(orderId, P.buyer1))[1]).toEqual({ orderId, holdUntil: today('18:00').toISOString(), ...await stake(orderId, until) });
      at(today('18:00'));
      await drain(sb);
      expect(await attemptOf(orderId)).toMatchObject({ disposition: 'expired' }); // the food does not wait for it
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'held' } });
      expect((await seenBy(orderId, P.buyer1)).nextActions).toEqual([]);
      await refused(objects(orderId), 409, 'food_expired'); // the second decision stands
      // A timer that an earlier decision has used is never needed again: each decision has its own.
      expect((await rows(`SELECT operation_key AS key FROM jobs WHERE kind = 'handoff.food_expiry' AND payload->>'orderId' = $1 AND due_at = $2`, orderId, until)).map(({ key }) => key)).toEqual([expect.stringMatching(/Z:2$/)]);
      at(until, -SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      at(until);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    /** After closing support could not tell, the customer reported something, and 10 minutes later support blames the customer for the first time. */
    async function blamedLate() {
      const { orderId } = await nobodyCame(false); // 18:30
      await expectStatus(review(orderId, UNCLEAR), 200);
      await objects(orderId);
      sb.clock.advance(10 * MIN);
      const until = new Date(plus(sb.clock.now(), HOUR));
      expect(await expectStatus(review(orderId, noShow(HERE)), 200)).toMatchObject({ decision: 2, objectUntil: until.toISOString() });
      await drain(sb);
      return { orderId, until };
    }

    it('starts with the first decision against the customer, also when that is the second one', async () => {
      const { orderId, until } = await blamedLate();
      expect(await told(orderId, P.buyer1)).toEqual([{ orderId, holdUntil: today('18:30').toISOString(), objectUntil: today('19:30').toISOString() }, // nothing at stake yet
        { orderId, holdUntil: today('18:30').toISOString(), objectUntil: until.toISOString(), ...await stake(orderId, until) }]);
      expect(await seenBy(orderId, P.buyer1)).toMatchObject({ attempts: [{ objectUntil: until.toISOString() }], nextActions: ['report_refusal', 'report_problem'] });
      at(until, -SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      at(until);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it.each(['before', 'after'])('leads to one more decision, and that is the last: decided %s the end of the hour', async (when) => {
      const { orderId, until } = await blamedLate();
      sb.clock.advance(MIN);
      await objects(orderId);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision' } });
      at(until, when === 'before' ? -MIN : MIN);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await expectStatus(review(orderId, noShow(HERE)), 200)).toMatchObject({ decision: 3, objectUntil: null });
      // Never an end that has already passed.
      expect((await told(orderId, P.buyer1))[2]).toEqual({ orderId, holdUntil: today('18:30').toISOString(), ...await stake(orderId, when === 'before' ? until : sb.clock.now()) });
      await refused(objects(orderId), 409, 'food_expired');
      await refused(review(orderId, UNCLEAR), 409, 'already_reviewed');
      await drain(sb);
      expect(await statusOf(orderId)).toBe(when === 'before' ? 'confirmed' : 'canceled');
      at(until, MIN);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('has two decisions at most when neither blames the customer', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, UNCLEAR), 200);
      await objects(orderId);
      expect(await expectStatus(review(orderId, { result: 'failed', fault: 'maker' }), 200)).toMatchObject({ decision: 2, objectUntil: null });
      await objects(orderId); // stored, and it changes nothing
      await refused(review(orderId, noShow(HERE)), 409, 'already_reviewed');
      for (const payload of await told(orderId, P.buyer1)) expect(Object.keys(payload)).not.toContain('returnMinor');
    });

    it('is over at its end, even when the job is late, and a late or repeated job ends the order once', async () => {
      const { orderId, until } = await lateDecision('before closing');
      at(until);
      await refused(objects(orderId), 409, 'food_expired');
      expect((await seenBy(orderId, P.buyer1)).nextActions).toEqual([]);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision' } }); // the timer should have ended it
      sb.clock.advance(5 * HOUR); // nothing ran since 17:30
      for (let n = 0; n < 2; n++) await runExpiry(orderId);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
      expect(await rows('SELECT trigger_kind FROM cancel_decisions WHERE seller_order_id = $1', orderId)).toEqual([{ trigger_kind: 'customer_no_show' }]);
      expect(await rows(`SELECT count(*)::int AS n FROM notifications WHERE kind = 'order.ended_not_collected' AND payload->>'orderId' = $1`, orderId)).toEqual([{ n: 2 }]);
    });

    it('does not end one millisecond early, whoever starts the timer', async () => {
      const { orderId, until } = await lateDecision('before closing');
      at(until, -1);
      await runExpiry(orderId);
      expect(await statusOf(orderId)).toBe('confirmed');
      at(until);
      await runExpiry(orderId);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('tries again a day later when the last try to end the order has failed, and ends it once', async () => {
      const { orderId, until } = await lateDecision('before closing');
      const before = await books(orderId);
      await db.query(`CREATE FUNCTION synthetic_stop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$`);
      await db.query('CREATE TRIGGER synthetic_stop BEFORE INSERT ON cancel_decisions FOR EACH ROW EXECUTE FUNCTION synthetic_stop()');
      const timers = () => rows(`SELECT status, due_at FROM jobs WHERE kind = 'handoff.food_expiry' AND payload->>'orderId' = $1 AND status <> 'done' ORDER BY due_at`, orderId);
      try {
        at(today('18:00'));
        await drain(sb);
        at(until);
        for (let n = 0; n < 7; n++) { await drain(sb); sb.clock.advance(6 * MIN); }
        expect(await timers()).toHaveLength(1); // the worker repeats it by itself, and nothing else is planned
        await drain(sb);
      } finally {
        await db.query('DROP TRIGGER synthetic_stop ON cancel_decisions');
        await db.query('DROP FUNCTION synthetic_stop()');
      }
      const failedAt = sb.clock.now();
      expect((await timers()).map(({ status, due_at: due }) => [status, due.getTime() > failedAt.getTime() - 1])).toEqual([['dead', false], ['ready', true]]); // the failure stays visible
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await books(orderId)).toEqual(before);
      at(failedAt, DAY - 1);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      at(failedAt, DAY);
      await drain(sb);
      await drain(sb);
      expect(await rows('SELECT trigger_kind, refund_total_minor FROM cancel_decisions WHERE seller_order_id = $1', orderId)).toEqual([{ trigger_kind: 'customer_no_show', refund_total_minor: 0 }]);
    });

    it('asks for one more timer, however often the first one runs', async () => {
      const { orderId, holdUntil, until } = await lateDecision('before closing');
      at(holdUntil);
      for (let n = 0; n < 3; n++) await runExpiry(orderId);
      expect(await rows(`SELECT due_at FROM jobs WHERE kind = 'handoff.food_expiry' AND payload->>'orderId' = $1 ORDER BY due_at`, orderId)).toEqual([{ due_at: holdUntil }, { due_at: until }]);
    });

    it.each([['support', supportCancel, 'waste'], ['the maker', (id: string) => makerCancel(id, 'return_to_stock'), 'waste']] as const)('does not stop a cancellation by %s, and the food stays waste', async (_who, cancels, kind) => {
      const orderId = await box();
      at(today('12:00'));
      await did(orderId, 'ready');
      await did(orderId, 'contact');
      at(today('18:30'));
      await drain(sb);
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await drain(sb);
      expect(await attemptOf(orderId)).toMatchObject({ disposition: 'expired' });
      await expectStatus(cancels(orderId), 200);
      at(today('19:30'));
      await drain(sb);
      expect(await rows('SELECT refund_total_minor = o.total_minor AS whole FROM cancel_decisions d JOIN seller_orders o ON o.id = d.seller_order_id WHERE o.id = $1', orderId)).toEqual([{ whole: true }]);
      expect((await stock(orderId)).map((row) => row.kind)).toEqual([kind]);
    });

    it.each(['the report', 'the timer'])('a customer who objects in its last second, %s first', async (first) => {
      const { orderId, holdUntil, until } = await lateDecision('before closing');
      at(holdUntil);
      await drain(sb);
      at(until, -SEC);
      const pair = first === 'the timer' ? [() => { at(until); return drain(sb); }, () => objects(orderId)] : [() => objects(orderId), () => drain(sb)];
      const seen = (await (first === 'the timer' ? behind(orderId, pair) : Promise.all([pair[0]()]).then(async (done) => { at(until); return [...done, await pair[1]()]; }))).map(outcome);
      expect(seen).toEqual(first === 'the timer' ? ['timer', '409 handoff_not_available'] : [200, 'timer']);
      expect(await statusOf(orderId)).toBe(first === 'the timer' ? 'canceled' : 'confirmed');
    });
  });

  describe('a customer who disagrees with the decision', () => {
    const objects = (orderId: string) => did(orderId, 'problem', { reason: 'other', note: SECRET }, P.buyer1);
    /** Support decided that nobody was there, and at 16:00 the customer says otherwise. */
    async function contested(delivery: boolean) {
      const made = delivery ? await nobodyOpened() : await nobodyCame();
      const verdict = noShow(delivery ? photoOf((made as { proofId?: string }).proofId!) : HERE);
      await expectStatus(review(made.orderId, verdict), 200);
      at(today('16:00'));
      expect(await objects(made.orderId)).toEqual({ state: 'under_review' });
      return { orderId: made.orderId, verdict };
    }
    const both = [['a delivery', true], ['a pickup', false]] as const;

    it.each(both)('stops the ending until support has decided again: %s', async (_name, delivery) => {
      const { orderId, verdict } = await contested(delivery);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision', result: 'no_show', reports: { customer: 1, maker: 0 } } });
      expect((await seenBy(orderId, P.makerA)).nextActions).toEqual([]); // the food is not given up while support looks again
      await refused(event(orderId, 'hold', { until: today('17:30').toISOString() }), 409, 'event_not_available');
      at(today('18:00'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await attemptOf(orderId)).toMatchObject({ disposition: 'expired', result: null });
      sb.clock.advance(DAY);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision' } });
      // Confirmed after the hold: the order ends then, on the end that was set before.
      expect(await expectStatus(review(orderId, { ...verdict, note: 'marker-second' }), 200)).toMatchObject({ decision: 2, reports: { customer: 1, maker: 0 }, orderStatus: 'confirmed' });
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
      expect(await attemptOf(orderId)).toMatchObject({ result: 'no_show' });
      expect(await rows('SELECT trigger_kind, refund_total_minor FROM cancel_decisions WHERE seller_order_id = $1', orderId)).toEqual([{ trigger_kind: 'customer_no_show', refund_total_minor: 0 }]);
      expect(await score(orderId)).toEqual([expect.objectContaining({ outcome: 'verified_no_show' })]);
    });

    it.each(both)('keeps the end of the hold when support confirms before it: %s', async (_name, delivery) => {
      const { orderId, verdict } = await contested(delivery);
      await did(orderId, 'problem', { reason: 'late' }, P.buyer1);
      expect(await expectStatus(review(orderId, verdict), 200)).toMatchObject({ decision: 2, holdUntil: today('18:00').toISOString() });
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'held' } });
      // Another report is stored and shown. It does not stop the ending, and nobody decides a third time.
      sb.clock.advance(MIN);
      await objects(orderId);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'held', reports: { customer: 3, maker: 0 } } });
      await refused(review(orderId, UNCLEAR), 409, 'already_reviewed');
      at(today('18:00'), -SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      sb.clock.advance(SEC);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it('keeps a shorter end that the maker had named, and ends the order at once when that has passed', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await did(orderId, 'hold', { until: today('17:00').toISOString() });
      at(today('16:00'));
      await objects(orderId);
      at(today('17:30'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await expectStatus(review(orderId, noShow(HERE)), 200)).toMatchObject({ decision: 2, holdUntil: today('17:00').toISOString() });
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    it.each([['maker', 'refused', 'maker_failure'], ['unclear', 'failed', 'pending_review']])('gives everything back after support changes it to %s', async (fault, result, counted) => {
      for (const [, delivery] of both) {
        const { orderId } = await contested(delivery);
        await expectStatus(review(orderId, { result, fault }), 200);
        at(today('18:00'));
        await drain(sb);
        expect(await statusOf(orderId)).toBe('confirmed');
        expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision', result, fault } });
        await expectStatus(supportCancel(orderId), 200);
        await drain(sb);
        expect(await rows('SELECT refund_total_minor = o.total_minor AS whole FROM cancel_decisions d JOIN seller_orders o ON o.id = d.seller_order_id WHERE o.id = $1', orderId)).toEqual([{ whole: true }]);
        expect(await attemptOf(orderId)).toMatchObject({ result });
        expect(await score(orderId)).toEqual([expect.objectContaining({ outcome: counted })]);
      }
    });

    it('is never an admission, whatever it says, at any decision', async () => {
      const { orderId } = await nobodyOpened();
      const sorry = () => did(orderId, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
      const refusal = (site: Row) => review(orderId, { result: 'refused', fault: 'customer', ...site });
      await expectStatus(review(orderId, UNCLEAR), 200);
      await sorry(); // in the same moment as the decision
      expect((await refused(refusal(ADMITTED), 409, 'refusal_not_proven')).missing).toEqual(['customer_word']);
      sb.clock.advance(MIN);
      await sorry();
      expect((await refused(refusal(ADMITTED), 409, 'refusal_not_proven')).missing).toEqual(['customer_word']);
      expect((await refused(review(orderId, noShow(ADMITTED)), 409, 'no_show_not_proven')).missing).toEqual(['customer_word']);
      expect(await expectStatus(refusal(said()), 200)).toMatchObject({ decision: 2 });
      sb.clock.advance(MIN);
      await sorry();
      expect((await refused(refusal(ADMITTED), 409, 'refusal_not_proven')).missing).toEqual(['customer_word']);
      expect(await expectStatus(refusal(said()), 200)).toMatchObject({ decision: 3 });
    });

    it('can still be told once by a customer who had used all their reports', async () => {
      const { orderId } = await nobodyCame();
      for (let n = 0; n < 10; n++) await objects(orderId);
      await refused(event(orderId, 'problem', { reason: 'late' }, P.buyer1), 409, 'report_limit');
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await objects(orderId);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision', reports: { customer: 11 } } });
      await refused(event(orderId, 'problem', { reason: 'late' }, P.buyer1), 409, 'report_limit');
    });

    it('must have been seen by the reviewer who records a handover', async () => {
      const { orderId } = await contested(false);
      for (const over of [{}, { reports: { customer: 0, maker: 0 } }]) expect(await refused(completeReview(orderId, over), 409, 'reports_changed')).toMatchObject({ reports: { customer: 1, maker: 0 } });
      const seen = { reports: { customer: 1, maker: 0 } };
      expect((await behind(orderId, [() => objects(orderId), () => completeReview(orderId, seen)])).map((reply) => (reply.state ? 200 : outcome(reply)))).toEqual([200, '409 reports_changed']);
      await expectStatus(completeReview(orderId), 200);
      expect(await statusOf(orderId)).toBe('completed');
    });

    it('and so must a report by the maker', async () => {
      const { orderId } = await nobodyCame();
      await did(orderId, 'problem', { reason: 'cannot_reach' });
      expect(await refused(completeReview(orderId, {}), 409, 'reports_changed')).toMatchObject({ reports: { customer: 0, maker: 1 } });
      await expectStatus(completeReview(orderId), 200);
    });

    it('must also have seen the last decision to record a handover', async () => {
      const { orderId } = await contested(true);
      const seen = { reports: { customer: 1, maker: 0 } };
      expect(await listed(orderId)).toMatchObject({ attempt: { decision: 1 } });
      expect(await refused(completeReview(orderId, seen), 409, 'decision_changed')).toMatchObject({ decision: 1 }); // whoever names none has seen none
      const decides = () => call(P.support, 'POST', `/v1/ops/orders/${orderId}/attempts/current/review`, { note: JUDGED, ...seen, result: 'failed', fault: 'maker' });
      expect((await behind(orderId, [decides, () => completeReview(orderId, { ...seen, decision: 1 })])).map(outcome)).toEqual([200, '409 decision_changed']);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await listed(orderId)).toMatchObject({ attempt: { decision: 2 } });
      expect(await refused(completeReview(orderId, { ...seen, decision: 3 }), 409, 'decision_changed')).toMatchObject({ decision: 2 });
      await expectStatus(completeReview(orderId, { ...seen, decision: -1 }), 422);
      await expectStatus(completeReview(orderId, { ...seen, decision: 2 }), 200);
      expect(await statusOf(orderId)).toBe('completed');
    });

    it.each(both)('lets support record that it was handed over after all, also after the hold: %s', async (_name, delivery) => {
      const { orderId } = await contested(delivery);
      at(today('19:00'));
      await drain(sb);
      await expectStatus(completeReview(orderId), 200);
      expect(await statusOf(orderId)).toBe('completed');
      expect(await attemptOf(orderId)).toMatchObject({ result: 'completed' });
      expect((await books(orderId)).payables).toEqual([expect.objectContaining({ status: 'earned' })]);
    });

    it('keeps every decision with its reviewer, its words and the numbers it saw', async () => {
      const { orderId, verdict } = await contested(true);
      const second = randomUUID();
      await db.query(`INSERT INTO persons (id, display_name, email, preferred_language) VALUES ($1, 'Second reviewer (synthetic)', $2, 'en')`, [second, `${second}@example.test`]);
      await db.query("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'LEAD', $2, $3)", [second, MARKET, sb.clock.now()]);
      await expectStatus(review(orderId, { ...verdict, note: 'marker-second' }, second), 200); // the same photo again
      const seen = await expectStatus(call(P.support, 'GET', `/v1/ops/orders/${orderId}/handoffs/evidence?purpose=checking`), 200);
      expect(seen.decisions).toEqual([
        expect.objectContaining({ decision: 1, reviewerId: P.support, note: JUDGED, reports: { customer: 0, maker: 0 } }),
        expect.objectContaining({ decision: 2, reviewerId: second, note: 'marker-second', reports: { customer: 1, maker: 0 } })]);
      expect(await rows("SELECT actor_id, after->'decision' AS decision, after->'reports' AS reports FROM audit_events WHERE subject_id = $1 AND action = 'handoff.attempt_reviewed' ORDER BY at", orderId))
        .toEqual([{ actor_id: P.support, decision: 1, reports: { customer: 0, maker: 0 } }, { actor_id: second, decision: 2, reports: { customer: 1, maker: 0 } }]);
      expect(await rows(`SELECT count(*)::int AS n FROM notifications WHERE kind = 'handoff.not_delivered' AND payload->>'orderId' = $1 GROUP BY recipient_id`, orderId)).toEqual([{ n: 2 }, { n: 2 }]);
    });

    it('is heard until the last second of the hold, not after it, and only within the limit', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      expect((await seenBy(orderId, P.buyer1)).nextActions).toEqual(['report_refusal', 'report_problem']);
      await refused(event(orderId, 'problem', { reason: 'other', note: SECRET }), 409, 'already_reviewed'); // the maker had their say before the decision
      at(today('18:00'), -SEC);
      for (let n = 0; n < 10; n++) await objects(orderId);
      await refused(event(orderId, 'problem', { reason: 'late' }, P.buyer1), 409, 'report_limit');
      const other = await nobodyCame();
      await expectStatus(review(other.orderId, noShow(HERE)), 200);
      at(today('18:00'));
      await refused(event(other.orderId, 'problem', { reason: 'late' }, P.buyer1), 409, 'food_expired');
      expect((await seenBy(other.orderId, P.buyer1)).nextActions).toEqual([]);
      await drain(sb);
      expect(await statusOf(other.orderId)).toBe('canceled');
    });

    it('does not open a delivery again: no code, no confirmation and no photo after the decision', async () => {
      const { orderId } = await contested(true);
      await refused(handOver(orderId), 409, 'no_open_attempt');
      for (const person of [P.buyer1, P.makerA]) await refused(confirm(orderId, person), 409, 'no_open_attempt');
      const mediaId = randomUUID();
      uploads.set(mediaId, { ref: `private/synthetic/${mediaId}`, ownerId: P.makerA, orderId, state: 'ready', uploadedAt: sb.clock.now(), byteLength: 8 });
      await refused(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/photo`, { expectedVersion: await versionOf(orderId), mediaId, location: SITE }), 409, 'no_open_attempt');
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200)).nextActions).toEqual([]);
    });
  });

  describe('the numbers that a reviewer saw', () => {
    it('are asked for, and refused with the new ones when they changed', async () => {
      const { orderId } = await nobodyOpened();
      expect(await listed(orderId)).toMatchObject({ attempt: { reports: { customer: 0, maker: 0 } } });
      const seen = { customer: 0, maker: 0 };
      await expectStatus(review(orderId, { ...UNCLEAR, reports: undefined }), 422);
      await did(orderId, 'problem', { reason: 'cannot_reach' });
      expect(await refused(review(orderId, { ...UNCLEAR, reports: seen }), 409, 'reports_changed')).toMatchObject({ reports: { customer: 0, maker: 1 } });
      await did(orderId, 'refusal', { reason: 'wrong_item' }, P.buyer1);
      expect(await refused(review(orderId, { ...UNCLEAR, reports: { customer: 0, maker: 1 } }), 409, 'reports_changed')).toMatchObject({ reports: { customer: 1, maker: 1 } });
      expect(await refused(review(orderId, { ...UNCLEAR, reports: { customer: 1, maker: 0 } }), 409, 'reports_changed')).toMatchObject({ reports: { customer: 1, maker: 1 } });
      expect(await events(orderId, 'reviewed')).toEqual([]);
      expect(await expectStatus(review(orderId, { ...UNCLEAR, reports: { customer: 1, maker: 1 } }), 200)).toMatchObject({ reports: { customer: 1, maker: 1 } });
      for (const person of [P.buyer1, P.makerA]) expect(JSON.stringify(await seenBy(orderId, person))).not.toContain('"reports"');
    });
  });

  describe('the money and the score', () => {
    /** The agreed price falls or rises before the handover. */
    async function repriced(orderId: string, deltaMinor: number) {
      const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: 1, note: 'Synthetic change' }), 201);
      const { revisionId, version } = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: 1, changeId, deltaMinor }), 201);
      for (const person of [P.buyer1, P.makerA]) await expectStatus(call(person, 'POST', `/v1/orders/${orderId}/revisions/${revisionId}/votes`, { expectedVersion: version, decision: 'approve' }), 200);
    }
    type Ends = 'late cancel' | 'no-show' | 'refusal';
    async function ended(delivery: boolean, ends: Ends, change: number | null, settled: boolean) {
      const made = await dated(delivery ? DELIVERY : {}, !delivery);
      at(made.startsAt, -30 * MIN);
      if (change && settled) { await repriced(made.orderId, change); await drain(sb); }
      if (change && !settled) await repriced(made.orderId, change);
      if (delivery) await depart(made.orderId);
      const stillOpen = async () => { // the discount was agreed and nothing of it was sent
        if (change && !settled) expect(await rows('SELECT r.state, (SELECT count(*)::int FROM refund_reservations f WHERE f.seller_order_id = $1) AS sent FROM order_revisions r WHERE r.seller_order_id = $1', made.orderId)).toEqual([{ state: 'settling', sent: 0 }]);
      };
      if (ends === 'late cancel') { await stillOpen(); await expectStatus(cancel(made.orderId), 200); } else {
        at(made.startsAt);
        await did(made.orderId, delivery ? 'arrival' : 'ready');
        await did(made.orderId, 'contact');
        await did(made.orderId, 'refusal', { reason: 'change_of_mind' });
        at(delivery ? made.startsAt : made.endsAt, 30 * MIN);
        await expectStatus(review(made.orderId, { result: ends === 'no-show' ? 'no_show' : 'refused', fault: 'customer', ...(delivery || ends !== 'no-show' ? said() : HERE) }), 200);
        at(today('18:00'));
        await stillOpen();
        await runExpiry(made.orderId); // before the job that would send the discount
        // What the order keeps counts the discount, also when nothing of it was sent.
        expect(await rows("SELECT (o.total_minor - (a.after->>'keptMinor')::int) AS less FROM audit_events a JOIN seller_orders o ON o.id = $1 WHERE a.subject_id = o.id AND a.action = 'order.ended_not_collected'", made.orderId))
          .toEqual([{ less: change && !settled ? -change : expect.any(Number) }]);
        // The customer was told the same amounts before.
        const [{ after }] = await rows("SELECT after FROM audit_events WHERE subject_id = $1 AND action = 'order.ended_not_collected'", made.orderId);
        expect((await told(made.orderId, P.buyer1))[0]).toMatchObject({ returnMinor: after.returnMinor, keptMinor: after.keptMinor });
      }
      expect(await statusOf(made.orderId)).toBe('canceled');
      await drain(sb);
      if (change && !settled) expect((await books(made.orderId)).refunds).toEqual([expect.objectContaining({ amount_minor: -change })]);
      return books(made.orderId);
    }
    it.each<[string, boolean, number | null, boolean]>([
      ['a pickup', false, null, true], ['a delivery', true, null, true], ['a pickup that became cheaper', false, -300, true], ['a pickup that became dearer', false, 300, true],
      ['a delivery with a discount that is still open', true, -300, false], ['a pickup with a discount that is still open', false, -300, false],
    ])('leaves exactly the money of a late cancellation: %s', async (_name, delivery, change, settled) => {
      const late = await ended(delivery, 'late cancel', change, settled);
      expect(late.decisions).toEqual([{ product_minor: 0, service_fee_minor: 0, delivery_minor: 0, tax_minor: 0, refund_total_minor: 0 }]);
      expect(late.payables).toEqual([expect.objectContaining({ status: 'reversed' })]);
      for (const ends of ['no-show', 'refusal'] as const) expect(await ended(delivery, ends, change, settled)).toEqual(late);
    });

    it.each([['at closing', '13:30', '18:00'], ['at the end of the hour', '17:30', '18:30']])('waits while the bank disputes the payment, and tries again a day later: %s', async (_name, decided, ends) => {
      const { orderId } = await nobodyCame();
      at(today(decided));
      await expectStatus(review(orderId, noShow(HERE)), 200);
      const [{ id: paymentId }] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      const eventId = randomUUID();
      const replica = (sql: string, values: unknown[]) => withTx(db, async (tx) => { await tx.query("SET LOCAL session_replication_role = 'replica'"); await tx.query(sql, values); });
      await replica(`INSERT INTO payout_recovery_events (event_id, payment_attempt_id, seller_order_id, currency, actor_id, recorded_at, event, proof) VALUES ($1, $2, $3, 'USD', $4, $5, $6, '{}')`,
        [eventId, paymentId, orderId, P.founderA, sb.clock.now(), JSON.stringify({ id: eventId, actor: P.founderA, kind: 'dispute', disputeRef: randomUUID() })]);
      const before = await books(orderId);
      at(today('18:00'));
      await drain(sb);
      at(today(ends));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('confirmed');
      expect(await books(orderId)).toEqual(before);
      expect(await attemptOf(orderId)).toMatchObject({ disposition: 'expired' });
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision' } });
      await replica('DELETE FROM payout_recovery_events WHERE event_id = $1', [eventId]);
      sb.clock.advance(DAY);
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
    });

    const NO_SHOW = [{ version: 1, responsibility: 'customer', outcome: 'verified_no_show', eligible: false }];
    const CUSTOMER = [{ version: 1, responsibility: 'customer', outcome: 'customer_canceled', eligible: false }];
    const MAKER = [{ version: 1, responsibility: 'maker', outcome: 'maker_failure', eligible: true }];
    const NOBODY = [{ version: 1, responsibility: 'unresolved', outcome: 'pending_review', eligible: false }];
    const closing = async () => { at(today('18:00')); };
    it.each<[string, Row, (orderId: string) => Promise<unknown>, Row[]]>([
      ['a no-show, and the food expires', { result: 'no_show', fault: 'customer' }, closing, NO_SHOW],
      ['a no-show, and support cancels for the maker', { result: 'no_show', fault: 'customer' }, (id) => expectStatus(supportCancel(id), 200), NO_SHOW],
      ['a no-show, and the maker cancels', { result: 'no_show', fault: 'customer' }, (id) => expectStatus(makerCancel(id), 200), NO_SHOW],
      ['a refusal by the customer', { result: 'refused', fault: 'customer' }, closing, CUSTOMER],
      ['damaged food', { result: 'refused', fault: 'maker' }, (id) => expectStatus(supportCancel(id), 200), MAKER],
      ['the wrong place', { result: 'failed', fault: 'maker' }, (id) => expectStatus(makerCancel(id), 200), MAKER],
      ['nobody can tell', { result: 'failed', fault: 'unclear' }, (id) => expectStatus(supportCancel(id), 200), NOBODY],
    ])('counts once, when the order ends: %s', async (_name, verdict, end, wanted) => {
      const delivery = await nobodyOpened();
      if (verdict.result === 'refused') await did(delivery.orderId, 'refusal', { reason: 'other', note: SECRET });
      await expectStatus(review(delivery.orderId, { ...verdict, ...(verdict.fault === 'customer' ? said() : {}) }), 200);
      expect(await score(delivery.orderId)).toEqual([]);
      await end(delivery.orderId);
      await drain(sb);
      expect(await score(delivery.orderId)).toEqual(wanted);
      const second = await nobodyCame();
      if (verdict.result === 'refused') await did(second.orderId, 'refusal', { reason: 'other', note: SECRET });
      await expectStatus(review(second.orderId, { ...verdict, ...(verdict.fault === 'customer' ? verdict.result === 'refused' ? said() : HERE : {}) }), 200);
      expect(await score(second.orderId)).toEqual([]);
      await end(second.orderId);
      await drain(sb);
      expect(await score(second.orderId)).toEqual(wanted);
    });

    it('is not recorded for a ready box', async () => {
      const orderId = await box();
      at(today('12:00'));
      await did(orderId, 'ready');
      await did(orderId, 'contact');
      at(today('18:30'));
      await drain(sb);
      await expectStatus(review(orderId, noShow(HERE)), 200);
      at(today('19:30'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe('canceled');
      expect(await score(orderId)).toEqual([]);
    });
  });

  describe('two at once', () => {
    it.each(['the handover', 'the timer'])('a handover and the timer, %s first', async (first) => {
      const { orderId, startsAt } = await onTheWay();
      at(startsAt);
      await did(orderId, 'arrival');
      const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
      at(startsAt, 10 * MIN - SEC);
      await drain(sb); // only the wait is left
      at(startsAt, 10 * MIN);
      const pair = [() => call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), () => drain(sb)];
      const seen = (await behind(orderId, first === 'the timer' ? pair.reverse() : pair)).map(outcome);
      expect(seen.sort()).toEqual([200, 'timer']);
      expect(await statusOf(orderId)).toBe('completed');
      expect(await events(orderId, 'review_opened')).toHaveLength(first === 'the timer' ? 1 : 0);
      expect(await openRequest(orderId)).toBeUndefined();
    });

    it('two decisions, two taps, and a decision against a handover or a cancellation', async () => {
      const twice = await nobodyOpened();
      expect((await behind(twice.orderId, [() => review(twice.orderId, noShow(photoOf(twice.proofId))), () => review(twice.orderId, UNCLEAR)])).map(outcome)).toEqual([200, '409 already_reviewed']);
      const taps = await onTheWay();
      at(taps.startsAt);
      expect((await behind(taps.orderId, [() => event(taps.orderId, 'arrival'), () => event(taps.orderId, 'arrival')])).map(outcome)).toEqual([200, 200]);
      expect(await events(taps.orderId, 'arrival')).toHaveLength(1);
      const handed = await nobodyOpened();
      expect((await behind(handed.orderId, [() => review(handed.orderId, noShow(photoOf(handed.proofId))), () => confirm(handed.orderId, P.buyer1)])).map(outcome)).toEqual([200, '409 no_open_attempt']);
      const canceled = await nobodyOpened();
      expect((await behind(canceled.orderId, [() => supportCancelNow(canceled.orderId), () => review(canceled.orderId, noShow(photoOf(canceled.proofId)))])).map(outcome)).toEqual([200, '409 handoff_not_available']);
      expect(await rows('SELECT result FROM handoff_attempts WHERE seller_order_id = $1', canceled.orderId)).toEqual([{ result: 'failed' }]);
    });
    const versions = new Map<string, number>();
    async function supportCancelNow(orderId: string) {
      versions.set(orderId, versions.get(orderId) ?? await versionOf(orderId));
      return call(P.support, 'POST', `/v1/ops/orders/${orderId}/cancel-for-maker`, { expectedVersion: versions.get(orderId), reason: 'Synthetic reason' });
    }

    it.each(['the report', 'the timer'])('a customer who reports in the second in which the food expires, %s first', async (first) => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await drain(sb);
      at(today('18:00'), -SEC);
      // The report leaves in time and waits for the order. The clock that counts is the one after the wait.
      const pair = [() => event(orderId, 'problem', { reason: 'late' }, P.buyer1), () => { at(today('18:00')); return drain(sb); }];
      const seen = (await behind(orderId, first === 'the timer' ? pair.reverse() : pair)).map(outcome);
      expect(seen).toEqual(first === 'the timer' ? ['timer', '409 handoff_not_available'] : ['409 food_expired', 'timer']);
      expect(await statusOf(orderId)).toBe('canceled');
      expect(await events(orderId, 'problem')).toEqual([]);
    });

    it.each(['the report', 'the decision'])('a customer who reports again while support decides again, %s first', async (first) => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await did(orderId, 'problem', { reason: 'late' }, P.buyer1);
      const pair = [() => event(orderId, 'problem', { reason: 'late' }, P.buyer1), () => call(P.support, 'POST', `/v1/ops/orders/${orderId}/attempts/current/review`, { ...noShow(HERE), note: JUDGED, reports: { customer: 1, maker: 0 } })];
      const seen = (await behind(orderId, first === 'the decision' ? pair.reverse() : pair)).map(outcome);
      expect(seen).toEqual(first === 'the decision' ? [200, 200] : [200, '409 reports_changed']);
      at(today('18:00'));
      await drain(sb);
      expect(await statusOf(orderId)).toBe(first === 'the decision' ? 'canceled' : 'confirmed');
    });

    it('a customer who reports during the first decision is heard either way', async () => {
      for (const first of ['the report', 'the decision']) {
        const { orderId } = await nobodyCame();
        const pair = [() => event(orderId, 'problem', { reason: 'late' }, P.buyer1), () => call(P.support, 'POST', `/v1/ops/orders/${orderId}/attempts/current/review`, { ...noShow(HERE), note: JUDGED, reports: { customer: 0, maker: 0 } })];
        const seen = (await behind(orderId, first === 'the decision' ? pair.reverse() : pair)).map(outcome);
        expect(seen).toEqual(first === 'the decision' ? [200, 200] : [200, '409 reports_changed']);
        at(today('18:00'));
        await drain(sb);
        expect(await statusOf(orderId)).toBe('confirmed');
      }
    });

    it('replays a decision with the same key, once', async () => {
      const { orderId, proofId } = await nobodyOpened();
      const send = () => call(P.support, 'POST', `/v1/ops/orders/${orderId}/attempts/current/review`, { ...noShow(photoOf(proofId)), note: JUDGED, reports: { customer: 0, maker: 0 } }, 'same-key-for-review');
      const first = await expectStatus(send(), 200);
      expect(await expectStatus(send(), 200)).toEqual(first);
      expect(await events(orderId, 'reviewed')).toHaveLength(1);
    });
  });

  describe('what stays with support', () => {
    it('keeps notes, reasons, fault, photo reference and location from both sides, from messages and from lists', async () => {
      const { orderId, proofId } = await nobodyOpened();
      await did(orderId, 'problem', { reason: 'cannot_reach', note: SECRET });
      const answer = await expectStatus(review(orderId, noShow(photoOf(proofId))), 200);
      const found: unknown[] = [answer, await listed(orderId)];
      for (const person of [P.buyer1, P.makerA]) {
        const seen = await seenBy(orderId, person);
        expect(seen.attempts[0]).toMatchObject({ result: 'no_show', state: 'held', holdUntil: today('18:00').toISOString() });
        expect(seen.attempts[0]).not.toHaveProperty('fault');
        const page = await expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200);
        expect(JSON.stringify(page)).toContain('Test Avenue'); // the order page always showed the address to its two sides. Nothing else may
        found.push(seen, JSON.parse(JSON.stringify(page).replaceAll('10 Test Avenue', '')), await expectStatus(call(person, 'GET', `/v1/orders/${orderId}/handoffs`), 200));
      }
      expect((await seenBy(orderId, P.buyer1)).attempts[0]).not.toHaveProperty('missing');
      found.push(await rows(`SELECT kind, payload FROM notifications WHERE payload->>'orderId' = $1`, orderId));
      found.push(await rows('SELECT payload FROM outbox WHERE aggregate_id = $1', orderId), await rows('SELECT action, reason, after FROM audit_events WHERE subject_id = $1', orderId));
      expect(JSON.stringify(found)).not.toMatch(/marker-|cannot_reach|39\.30|76\.44|private\/synthetic|Test Avenue/);
    });

    it('gives support the reports of both sides in the evidence view, and logs it', async () => {
      const { orderId, proofId } = await nobodyOpened();
      await did(orderId, 'problem', { reason: 'cannot_reach', note: SECRET });
      await refused(call(P.support, 'GET', `/v1/ops/orders/${orderId}/handoffs/evidence`), 422, 'purpose_required');
      const seen = await expectStatus(call(P.support, 'GET', `/v1/ops/orders/${orderId}/handoffs/evidence?purpose=checking`), 200);
      expect(seen).toMatchObject({ proofs: [{ proofId, attempt: 1, location: SITE }], reports: [{ attempt: 1, by: 'maker', kind: 'problem', reason: 'cannot_reach', note: SECRET }], reviewNote: null });
      await expectStatus(review(orderId, noShow(photoOf(proofId))), 200);
      expect((await expectStatus(call(P.support, 'GET', `/v1/ops/orders/${orderId}/handoffs/evidence?purpose=checking`), 200)).reviewNote).toBe(JUDGED);
      expect(await rows("SELECT actor_id, after->'proofs' AS proofs, after->'reports' AS reports, after->'note' AS note FROM audit_events WHERE subject_id = $1 AND action = 'handoff.evidence_viewed' ORDER BY after->>'note'", orderId))
        .toEqual([{ actor_id: P.support, proofs: 1, reports: 1, note: false }, { actor_id: P.support, proofs: 1, reports: 1, note: true }]);
    });

    it('warns support about a location that is too rough or says nothing about itself, and shows the arrival beside the photo', async () => {
      const { orderId, startsAt } = await onTheWay();
      await did(orderId, 'arrival');
      const arrivedAt = sb.clock.now().toISOString();
      at(startsAt, 3 * MIN);
      for (const accuracy of [0, 50, 50.1]) { await doorPhoto(orderId, accuracy); sb.clock.advance(SEC); }
      const mediaId = randomUUID();
      uploads.set(mediaId, { ref: `private/synthetic/${mediaId}`, ownerId: P.makerA, orderId, state: 'ready', uploadedAt: sb.clock.now(), byteLength: 8 });
      const { accuracyMeters: _none, ...bare } = SITE;
      await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/photo`, { expectedVersion: await versionOf(orderId), mediaId, location: bare }), 200);
      const { proofs } = await expectStatus(call(P.support, 'GET', `/v1/ops/orders/${orderId}/handoffs/evidence?purpose=checking`), 200);
      expect(proofs.map((proof: Row) => proof.accuracyWarning)).toEqual([null, null, 'poor', 'missing']);
      expect(proofs.map((proof: Row) => [proof.submittedAt, proof.arrivedAt])).toEqual([0, 1, 2, 3].map((n) => [plus(startsAt, 3 * MIN + n * SEC), arrivedAt]));
      for (const person of [P.buyer1, P.makerA]) expect(JSON.stringify(await expectStatus(call(person, 'GET', `/v1/orders/${orderId}/handoffs`), 200))).not.toMatch(/accuracyWarning|arrivedAt/);
    });

    /** The state for the customer and the maker on both pages, with the label of the handoff page. All four must be the same word. */
    const everywhere = async (orderId: string) => {
      const states: string[] = [];
      let label: Row | null = null;
      for (const person of [P.buyer1, P.makerA]) {
        const page = await expectStatus(call(person, 'GET', `/v1/orders/${orderId}/handoffs`), 200);
        label = page.label;
        states.push(page.state, (await seenBy(orderId, person)).attempts.at(-1).state);
      }
      expect(label !== null).toBe(states[0] === 'under_review'); // only that one says "Under review"
      return [...new Set(states)];
    };

    it('gives the same state on both pages from the review to the end', async () => {
      const { orderId } = await nobodyCame(); // the wait is over and nobody has decided
      expect(await everywhere(orderId)).toEqual(['under_review']);
      at(today('17:30'));
      await expectStatus(review(orderId, noShow(HERE)), 200);
      expect(await everywhere(orderId)).toEqual(['held']); // nobody has to do anything
      at(today('18:00'));
      expect(await everywhere(orderId)).toEqual(['expired']); // also before the job has run
      await drain(sb);
      expect(await everywhere(orderId)).toEqual(['expired']);
      at(today('18:30'), -1);
      await did(orderId, 'problem', { reason: 'late' }, P.buyer1);
      expect(await everywhere(orderId)).toEqual(['under_review']); // support decides again, whatever became of the food
      at(today('18:30'));
      expect(await everywhere(orderId)).toEqual(['under_review']);
    });

    it.each([['maker', 'before'], ['maker', 'after'], ['unclear', 'after']])('stays under review on both pages after a decision with fault %s, %s the food expires', async (fault, when) => {
      const { orderId } = await nobodyOpened();
      await expectStatus(review(orderId, { result: 'failed', fault }), 200);
      if (when === 'after') { at(today('18:00')); await drain(sb); }
      expect(await everywhere(orderId)).toEqual(['under_review']);
    });

    it('is under review on both pages when a side says during the hold that the food was handed over', async () => {
      const { orderId } = await nobodyCame();
      await expectStatus(review(orderId, noShow(HERE)), 200);
      await expectStatus(confirm(orderId, P.makerA), 200);
      expect(await listed(orderId)).toMatchObject({ attempt: { state: 'needs_decision' } });
      expect(await everywhere(orderId)).toEqual(['under_review']);
    });

    it('tells both sides what happens next, without blame', async () => {
      const { orderId, proofId } = await nobodyOpened();
      await expectStatus(review(orderId, noShow(photoOf(proofId))), 200);
      const holdUntil = today('18:00').toISOString();
      const atStake = await stake(orderId, today('18:00'));
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'handoff.not_delivered' AND payload->>'orderId' = $1 ORDER BY recipient_id`, orderId))
        .toEqual([P.buyer1, P.makerA].sort().map((id) => ({ recipient_id: id, payload: { orderId, holdUntil, ...(id === P.buyer1 ? { objectUntil: holdUntil, ...atStake } : {}) } })));
      at(holdUntil);
      await drain(sb);
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'order.ended_not_collected' AND payload->>'orderId' = $1 ORDER BY recipient_id`, orderId))
        .toEqual([P.buyer1, P.makerA].sort().map((id) => ({ recipient_id: id, payload: { orderId, returnMinor: 0 } })));
    });
  });

  describe('a day without hours', () => {
    it('closes at 20:00 by the clock on the wall, also on the day the clocks change', async () => {
      const orderId = await box();
      at('2030-03-10T16:00:00.000Z'); // a Sunday, 12:00 in New York, where the clock went forward that night
      expect(await did(orderId, 'ready')).toMatchObject({ eligibleAt: '2030-03-11T00:30:00.000Z' });
      await did(orderId, 'refusal', { reason: 'change_of_mind' });
      expect(await expectStatus(review(orderId, { result: 'refused', fault: 'customer', ...said() }), 200)).toMatchObject({ holdUntil: '2030-03-11T00:30:00.000Z' });
      const second = await confirmed({ lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }], ...DELIVERY });
      await depart(second);
      await did(second, 'arrival');
      await did(second, 'refusal', { reason: 'change_of_mind' }, P.buyer1);
      expect(await expectStatus(review(second, { result: 'refused', fault: 'customer', ...ADMITTED }), 200)).toMatchObject({ holdUntil: '2030-03-11T00:00:00.000Z' });
    });
  });
});
