import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { windowOpensAt } from '../../src/modules/handoff/handoff';
import { recordOutcome } from '../../src/modules/operations/trust/outcomes';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { lockOrder } from '../../src/modules/orders/repo';
import { cancellationSnapshot, windowInForce } from '../../src/modules/orders/reschedule';
import { runDueJobs } from '../../src/platform/jobs';
import { accept, api, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-11 · Replacement windows (R12). Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const UNTIL_ACCEPTED = 'free-cancel-until-accepted-v1';
const UNTIL_DELIVERY = 'free-cancel-until-delivery-v1';
const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
type Row = Record<string, any>;
type Reply = { status: number; body: any };
interface Place { id: string; startsAt: string; endsAt: string }

describe('P03-11 replacement windows', () => {
  let sb: Sandbox;
  let db: Pool;
  let cake: string;
  let calendarVersion = 1;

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
  const versionOf = async (id: string) => (await orderRow(id)).version as number;
  const slotRow = async (id: string) => (await rows('SELECT limit_units, held, committed FROM capacity_slots WHERE id = $1', id))[0];
  const agreement = async (id: string) => (await rows('SELECT * FROM order_agreements WHERE seller_order_id = $1', id))[0];
  const answers = (id: string) => rows('SELECT r.* FROM window_responses r JOIN window_proposals p ON p.id = r.proposal_id WHERE r.seller_order_id = $1 ORDER BY p.sequence', id);
  const proposals = (id: string) => rows('SELECT * FROM window_proposals WHERE seller_order_id = $1 ORDER BY sequence', id);
  const states = async (id: string) => (await rows('SELECT state FROM order_revisions WHERE seller_order_id = $1 ORDER BY version', id)).map((r) => r.state);
  const notices = (id: string, kind: string) => rows(`SELECT recipient_id, payload FROM notifications WHERE kind = $1 AND payload->>'orderId' = $2 ORDER BY created_at, recipient_id`, kind, id);
  const at = (time: string | Date | number, delta = 0) => sb.clock.set(new Date(new Date(time).getTime() + delta).toISOString());

  async function countersAddUp() {
    expect(await rows(`SELECT c.id FROM capacity_slots c WHERE
        (c.held, c.committed) <> (SELECT coalesce(sum(units) FILTER (WHERE state = 'held'), 0), coalesce(sum(units) FILTER (WHERE state = 'committed'), 0)
          FROM (SELECT slot_id, units, state FROM slot_holds UNION ALL SELECT slot_id, units, state FROM revision_holds) h WHERE h.slot_id = c.id)`)).toEqual([]);
    expect(await rows('SELECT id FROM capacity_slots WHERE held + committed > limit_units')).toEqual([]);
    expect(await rows('SELECT journal_id FROM postings GROUP BY 1 HAVING sum(amount_minor) <> 0')).toEqual([]);
    // All of an order's agreed work is in the slot of its window in force, and nowhere else.
    expect(await rows(`SELECT h.seller_order_id FROM (SELECT seller_order_id, slot_id FROM slot_holds WHERE state = 'committed'
          UNION SELECT seller_order_id, slot_id FROM revision_holds WHERE state = 'committed' AND slot_id IS NOT NULL) h
        JOIN order_schedule_terms t ON t.seller_order_id = h.seller_order_id LEFT JOIN order_agreements a ON a.seller_order_id = h.seller_order_id
        LEFT JOIN window_proposals w ON w.id = a.current_window_id WHERE h.slot_id <> coalesce(w.slot_id, t.slot_id)`)).toEqual([]);
  }

  // ---- times and orders ----
  let day = Date.parse('2027-02-01T00:00:00Z'); // a Monday
  const onDate = async (date: string): Promise<Place[]> => (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`), 200)).slots;
  /** The two windows, 09:00 to 13:00 and 14:00 to 18:00, of a weekday no other case uses. */
  async function newDay(): Promise<[Place, Place]> {
    day = Math.max(day, Math.floor(sb.clock.now().getTime() / DAY) * DAY + 72 * HOUR);
    do day += DAY; while ([0, 6].includes(new Date(day).getUTCDay()));
    const [morning, afternoon] = await onDate(new Date(day).toISOString().slice(0, 10));
    return [morning, afternoon];
  }
  const newPlace = async () => (await newDay())[1];
  async function order(place: Place, over: Row = {}, person: string = P.buyer1): Promise<string> {
    const delivery = over.handoff === 'delivery';
    const inquiryId = (await expectStatus(call(person, 'POST', '/v1/inquiries', { makerId: C.makers.a, occasion: 'birthday', portions: 8, handoff: over.handoff ?? 'pickup' }), 201)).id;
    const quote = await expectStatus(call(P.makerA, 'POST', `/v1/inquiries/${inquiryId}/quotes`, {
      expectedVersion: 0, slotId: place.id, handoff: 'pickup', priceMinor: 2000, description: 'Two-layer cake', lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }], ...over }), 201);
    const { consentId } = await expectStatus(call(person, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: 1 }), 201);
    const offer = await expectStatus(call(person, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [
      { makerId: C.makers.a, quoteConsentId: consentId, ...(delivery ? { fulfillment: { method: 'delivery', address } } : {}) }] }), 200);
    const submitted = await expectStatus(call(person, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    const orderId = submitted.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded' });
    return orderId;
  }
  const DELIVERY = { handoff: 'delivery', deliveryMinor: 500, deliveryPostalCode: '21236' };
  /** An order on its own day, and the place it has. */
  async function dated(over: Row = {}, person?: string) {
    const from = await newPlace();
    return { from, orderId: await order(from, over, person) };
  }
  const readyOrder = () => placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908, quantity: 1 });

  // ---- windows ----
  const propose = async (orderId: string, to: Pick<Place, 'startsAt' | 'endsAt'>, over: Row = {}, person: string | null = P.makerA, key?: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/windows`, { expectedVersion: await versionOf(orderId), start: to.startsAt, end: to.endsAt, ...over }, key);
  const respond = async (orderId: string, proposalId: string, decision: string, over: Row = {}, person: string | null = P.buyer1, key?: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/windows/${proposalId}/respond`, { expectedVersion: await versionOf(orderId), decision, ...over }, key);
  const offered = async (orderId: string, to: Place) => (await expectStatus(propose(orderId, to), 201)).proposalId as string;
  async function answered(orderId: string, to: Place, decision: 'accept' | 'reject', person?: string) {
    const proposalId = await offered(orderId, to);
    return { ...await expectStatus(respond(orderId, proposalId, decision, {}, person), 200), proposalId } as Row;
  }
  const windows = (orderId: string, person: string | null = P.buyer1, query = '') => call(person, 'GET', `/v1/orders/${orderId}/windows${query}`);
  const history = async (orderId: string, person?: string) => expectStatus(windows(orderId, person), 200);
  const view = (orderId: string, person: string = P.buyer1) => expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200);
  const span = (place: Pick<Place, 'startsAt' | 'endsAt'>) => ({ startsAt: place.startsAt, endsAt: place.endsAt });

  const command = async (orderId: string, verb: string, person: string, body: Row = {}) =>
    call(person, 'POST', `/v1/orders/${orderId}/${verb}`, { expectedVersion: await versionOf(orderId), ...body });
  const depart = (orderId: string, body: Row = {}) => command(orderId, 'start-delivery', P.makerA, body);
  const cancel = (orderId: string, body: Row = {}) => command(orderId, 'cancel', P.buyer1, body);
  const makerCancel = (orderId: string, body: Row = {}) => command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition: 'waste', ...body });
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    return expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
  }
  const outcome = async (orderId: string, late = false) => (await withTx(db, (tx) => recordOutcome(tx, sb.clock, { schemaVersion: 1, eventId: randomUUID(), sellerOrderId: orderId, version: 1,
    decidedAt: sb.clock.now().toISOString(), responsibility: late ? 'maker' : 'none', evidenceRefs: [randomUUID()],
    finding: { kind: 'delivered', provenMissing: 0, meaningful: true, materialDelay: late, replacement: 'none' } }))).outcome;

  // ---- changes of food and price (P03-06 to P03-08) ----
  const cakes = (quantity: number) => ({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity }] });
  const vote = (orderId: string, revision: Row, person: string, decision = 'approve') =>
    call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision });
  async function change(orderId: string, body: Row): Promise<Row> {
    const expected = 1 + (await rows('SELECT count(*)::int AS n FROM order_revisions WHERE seller_order_id = $1', orderId))[0].n;
    const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: expected, note: 'Synthetic change' }), 201);
    return expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: expected, changeId, ...body }), 201);
  }
  async function agreed(orderId: string, body: Row): Promise<Row> {
    const revision = await change(orderId, body);
    await expectStatus(vote(orderId, revision, P.buyer1), 200);
    expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
    return revision;
  }
  async function changed(orderId: string, body: Row): Promise<void> {
    await agreed(orderId, body);
    await drain(sb);
    expect((await states(orderId)).at(-1)).toBe('activated');
  }

  /** Changes the maker's calendar for the length of the work, and puts it back. */
  async function calendar<T>(over: Row, work: () => Promise<T>, back: Row = { dateOverrides: [], blackouts: [] }): Promise<T> {
    const save = async (body: Row) => { calendarVersion = (await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: calendarVersion, ...body }), 200)).version; };
    await save(over);
    try { return await work(); } finally { await save(back); }
  }

  /** What a refused acceptance must leave exactly as it was. */
  const KEPT = {
    order: 'SELECT * FROM seller_orders WHERE id = $1', schedule: 'SELECT * FROM order_schedule_terms WHERE seller_order_id = $1',
    delivery: 'SELECT * FROM delivery_terms WHERE seller_order_id = $1', holds: 'SELECT * FROM slot_holds WHERE seller_order_id = $1 ORDER BY id',
    changes: 'SELECT * FROM order_revisions WHERE seller_order_id = $1 ORDER BY version', extras: 'SELECT * FROM revision_holds WHERE seller_order_id = $1 ORDER BY id',
    agreement: 'SELECT * FROM order_agreements WHERE seller_order_id = $1', proposals: 'SELECT * FROM window_proposals WHERE seller_order_id = $1 ORDER BY sequence',
    answers: 'SELECT * FROM window_responses WHERE seller_order_id = $1', payments: 'SELECT * FROM payment_attempts WHERE seller_order_id = $1 ORDER BY id',
    journals: 'SELECT * FROM journals WHERE seller_order_id = $1 ORDER BY id', payables: 'SELECT * FROM payables WHERE seller_order_id = $1',
    refunds: 'SELECT * FROM refund_reservations WHERE seller_order_id = $1', invoices: 'SELECT * FROM order_invoices WHERE seller_order_id = $1',
  };
  async function kept(orderId: string) {
    const out: Record<string, Row[]> = {};
    for (const [name, sql] of Object.entries(KEPT)) out[name] = await rows(sql, orderId);
    return out;
  }
  const money = async (orderId: string) => { const { payments, journals, payables, refunds } = await kept(orderId); return { payments, journals, payables, refunds }; };

  // ---- races ----
  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, each on its own connection, all waiting behind rows this test holds. */
  async function behind(lock: { table: 'seller_orders' | 'capacity_slots'; id: string }, requests: (() => Promise<Reply>)[], beforeRelease: () => void = () => undefined): Promise<Reply[]> {
    const holder = await db.connect();
    const running: Promise<Reply>[] = [];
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
  const onSlot = (place: Place) => ({ table: 'capacity_slots' as const, id: place.id });
  const seen = (replies: Reply[]) => replies.map((reply) => (reply.status < 300 ? reply.status : `${reply.status} ${reply.body.error.code}`));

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
      variant({ optionKey: 'cake' }), variant({ optionKey: 'candle', label: 'Candle (synthetic)', workUnits: 0 })] }), 200);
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
  afterEach(async () => {
    delete sb.deps.rescheduleRule;
    await db.query("UPDATE makers SET status = 'active' WHERE id = $1", [C.makers.a]);
    await db.query("UPDATE markets SET state = 'active' WHERE id = $1", [MARKET]);
    await db.query("UPDATE listings SET status = 'active' WHERE id = $1", [C.listings.brownies]);
    await countersAddUp();
  });

  describe('a new time, refused and then accepted', () => {
    it('keeps the old time after a refusal, moves the order at the acceptance, and keeps both in the history', async () => {
      const { orderId, from } = await dated();
      const [one, two] = [await newPlace(), await newPlace()];
      const before = await money(orderId);
      const start = await versionOf(orderId);

      const first = await expectStatus(propose(orderId, one), 201);
      expect(first).toEqual({ proposalId: expect.any(String), version: start + 1, expiresAt: new Date(Date.parse(from.startsAt) + 5 * MIN).toISOString() });
      expect(await slotRow(one.id)).toMatchObject({ held: 0, committed: 0 }); // a proposal reserves nothing
      expect(await view(orderId)).toMatchObject({ schedule: { slotId: from.id }, windowProposal: { proposalId: first.proposalId, ...span(one), expiresAt: first.expiresAt } });
      expect(await notices(orderId, 'order.window_proposed')).toEqual([{ recipient_id: P.buyer1, payload: { orderId, proposalId: first.proposalId, ...span(one), expiresAt: first.expiresAt } }]);

      sb.clock.advance(MIN);
      const refusedAt = sb.clock.now();
      expect(await expectStatus(respond(orderId, first.proposalId, 'reject'), 200))
        .toEqual({ proposalId: first.proposalId, decision: 'reject', freeCancel: true, final: false, version: start + 2, window: { proposalId: null, ...span(from) } });
      expect(await agreement(orderId)).toMatchObject({ first_refusal_at: refusedAt, reschedule_rule_version: UNTIL_ACCEPTED, current_window_id: null, active_invoice_version: 1 });
      expect(await slotRow(from.id)).toMatchObject({ held: 0, committed: 1 });
      expect(await view(orderId)).toMatchObject({ schedule: { slotId: from.id }, freeCancel: { entitled: true, available: true, since: refusedAt.toISOString() } });
      expect((await view(orderId)).windowProposal).toBeUndefined();
      expect(await notices(orderId, 'order.window_refused')).toEqual([{ recipient_id: P.makerA, payload: { orderId, proposalId: first.proposalId, final: false } }]);

      sb.clock.advance(MIN);
      const second = await answered(orderId, two, 'accept');
      expect(second).toEqual({ proposalId: second.proposalId, decision: 'accept', freeCancel: false, final: false, version: start + 4, window: { proposalId: second.proposalId, ...span(two) } });
      expect(await agreement(orderId)).toMatchObject({ first_refusal_at: refusedAt, current_window_id: second.proposalId });
      expect([await slotRow(from.id), await slotRow(one.id), await slotRow(two.id)]).toMatchObject([{ held: 0, committed: 0 }, { held: 0, committed: 0 }, { held: 0, committed: 1 }]);
      expect((await view(orderId)).freeCancel).toBeUndefined();
      expect(await notices(orderId, 'order.window_accepted')).toEqual([{ recipient_id: P.makerA, payload: { orderId, proposalId: second.proposalId, ...span(two) } }]);

      for (const person of [P.buyer1, P.makerA]) {
        const read = await history(orderId, person);
        expect(read).toMatchObject({ orderId, window: { proposalId: second.proposalId, ...span(two) }, open: null, freeCancel: { entitled: false, since: null }, older: null });
        expect(read.freeCancel).toEqual({ entitled: false, since: null, ...(person === P.buyer1 ? { available: false } : {}) }); // whether it can be used now is the customer's business
        expect(read.proposals).toMatchObject([
          { proposalId: first.proposalId, sequence: 1, old: span(from), ...span(one), state: 'refused', decidedAt: refusedAt.toISOString() },
          { proposalId: second.proposalId, sequence: 2, old: span(from), ...span(two), state: 'accepted' }]);
        expect(read.canPropose).toBe(person === P.makerA ? true : undefined);
        expect(JSON.stringify(read)).not.toMatch(/units|limit|held|committed/i);
      }
      expect(await money(orderId)).toEqual(before);
      expect((await rows(`SELECT action FROM audit_events WHERE subject_id = $1 AND action LIKE 'order.window%' ORDER BY at, action`, orderId)).map((r) => r.action))
        .toEqual(['order.window_proposed', 'order.window_refused', 'order.window_accepted', 'order.window_proposed']);
    });

    it('replays an old refusal without giving the right back, with the same key and with a new one', async () => {
      const { orderId } = await dated();
      const first = await offered(orderId, await newPlace());
      const key = randomUUID();
      const version = await versionOf(orderId);
      const receipt = await expectStatus(respond(orderId, first, 'reject', { expectedVersion: version }, P.buyer1, key), 200);
      const accepted = await answered(orderId, await newPlace(), 'accept');
      const before = await kept(orderId);
      // The same key returns the first receipt, as everywhere. It changes nothing, and the reads say what holds now.
      expect(await expectStatus(respond(orderId, first, 'reject', { expectedVersion: version }, P.buyer1, key), 200)).toEqual(receipt);
      for (const expectedVersion of [version, await versionOf(orderId)]) {
        expect(await expectStatus(respond(orderId, first, 'reject', { expectedVersion }), 200)).toMatchObject({ decision: 'reject', freeCancel: false, window: { proposalId: accepted.proposalId } });
      }
      expect(await kept(orderId)).toEqual(before);
      expect((await history(orderId)).freeCancel).toEqual({ entitled: false, available: false, since: null });
      expect(await refused(respond(orderId, first, 'accept'), 409, 'already_answered')).toMatchObject({ decision: 'reject' });
      expect(await refused(respond(orderId, accepted.proposalId, 'reject'), 409, 'already_answered')).toMatchObject({ decision: 'accept' });
      expect(await expectStatus(respond(orderId, accepted.proposalId, 'accept'), 200)).toMatchObject({ freeCancel: false });
      expect(await kept(orderId)).toEqual(before);
    });

    it('replaces an unanswered time with the next one, and accepts only the newest', async () => {
      const { orderId } = await dated();
      const [one, two] = [await newPlace(), await newPlace()];
      const first = await offered(orderId, one);
      const second = await offered(orderId, two);
      for (const decision of ['accept', 'reject']) await refused(respond(orderId, first, decision), 409, 'window_replaced');
      expect((await history(orderId)).proposals.map((p: Row) => p.state)).toEqual(['replaced', 'open']);
      expect(await expectStatus(respond(orderId, second, 'accept'), 200)).toMatchObject({ window: span(two) });
      expect(await answers(orderId)).toHaveLength(1);
    });

    it('has no limit on proposals, and returns the history a page at a time', async () => {
      const { orderId } = await dated();
      const [one, two] = [await newPlace(), await newPlace()];
      for (let n = 0; n < 23; n += 1) await offered(orderId, n % 2 ? one : two);
      const page = await history(orderId);
      expect(page.proposals.map((p: Row) => p.sequence)).toEqual(Array.from({ length: 20 }, (_, n) => n + 4));
      expect(page.older).toBe(4);
      const rest = await expectStatus(windows(orderId, P.buyer1, '?before=4'), 200);
      expect(rest.proposals.map((p: Row) => p.sequence)).toEqual([1, 2, 3]);
      expect(rest).toMatchObject({ older: null, open: page.open });
      expect((await windows(orderId, P.buyer1, '?before=x')).status).toBe(422);
    });
  });

  describe('which times the maker can offer', () => {
    it('takes only a whole window that is open in the calendar, has not started and is a different one', async () => {
      const { orderId, from } = await dated();
      const to = await newPlace();
      const shifted = (place: Place, start: number, end: number) => ({ startsAt: new Date(Date.parse(place.startsAt) + start).toISOString(), endsAt: new Date(Date.parse(place.endsAt) + end).toISOString() });
      await refused(propose(orderId, from), 422, 'window_unchanged');
      for (const other of [shifted(to, HOUR, 0), shifted(to, 0, -HOUR), shifted(to, 7 * HOUR, 7 * HOUR), shifted(to, 800 * DAY, 800 * DAY)]) await refused(propose(orderId, other), 409, 'slot_unavailable');
      await refused(propose(orderId, shifted(to, -400 * DAY, -400 * DAY)), 422, 'window_in_past');
      await refused(propose(orderId, { startsAt: to.endsAt, endsAt: to.startsAt }), 422, 'invalid_request');
      await refused(propose(orderId, { startsAt: '2027-05-05T14:00', endsAt: '2027-05-05T18:00' }), 422, 'invalid_request');
      const date = to.startsAt.slice(0, 10);
      await calendar({ blackouts: [date] }, () => refused(propose(orderId, to), 409, 'slot_unavailable'));
      expect(await proposals(orderId)).toEqual([]);
      expect(await agreement(orderId)).toBeUndefined();
    });

    it('sends a price to the change of the order, and refuses any other field', async () => {
      const { orderId } = await dated();
      const to = await newPlace();
      for (const field of ['priceMinor', 'deltaMinor', 'totalMinor', 'deliveryMinor', 'feeMinor', 'lines']) await refused(propose(orderId, to, { [field]: 1 }), 422, 'price_change_separate');
      for (const over of [{ slotId: to.id }, { note: 'x' }, { expectedVersion: undefined }, { expectedVersion: 0 }]) await refused(propose(orderId, to, over), 422, 'invalid_request');
      const id = await offered(orderId, to);
      for (const over of [{ decision: 'maybe' }, { reason: 'x' }, { freeCancel: true }, { expectedVersion: undefined }]) await refused(respond(orderId, id, 'accept', over), 422, 'invalid_request');
    });

    it('refuses a full window at once, and tells the maker how much is left', async () => {
      const to = await newPlace();
      await order(to, cakes(4), P.buyer2);
      const { orderId } = await dated();
      expect(await refused(propose(orderId, to), 409, 'slot_full')).toMatchObject({ slotId: to.id, remaining: 0 });
    });

    it('moves an order within the day although its ordering and preparation times have passed', async () => {
      const [morning, afternoon] = await newDay();
      const orderId = await order(morning);
      at(morning.startsAt, -30 * MIN); // orders closed the evening before, and preparation for the afternoon had to start by noon
      const before = sb.clock.now();
      at(afternoon.startsAt, -30 * MIN);
      expect(before < sb.clock.now()).toBe(true);
      const id = await offered(orderId, afternoon);
      expect(await expectStatus(respond(orderId, id, 'accept'), 200)).toMatchObject({ window: span(afternoon) });
    });

    it('never offers or accepts a time that has begun, to the millisecond', async () => {
      const [morning, afternoon] = await newDay();
      const orderId = await order(morning);
      at(afternoon.startsAt, -2);
      const { proposalId, expiresAt } = await expectStatus(propose(orderId, afternoon), 201);
      expect(expiresAt).toBe(afternoon.startsAt);
      at(afternoon.startsAt);
      await refused(respond(orderId, proposalId, 'accept'), 409, 'window_expired');
      await refused(propose(orderId, afternoon), 422, 'window_in_past');
      expect(await slotRow(morning.id)).toMatchObject({ committed: 1 });
    });

    it('lets a restricted maker, a stopped product and a paused market still move what was agreed', async () => {
      const { orderId } = await dated();
      const places = [await newPlace(), await newPlace(), await newPlace()]; // looked up first: the public list hides a stopped maker's times
      for (const [table, column, value, id] of [['makers', 'status', 'restricted', C.makers.a], ['listings', 'status', 'restricted', C.listings.brownies], ['markets', 'state', 'paused', MARKET]]) {
        await db.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1`, [id, value]);
        expect(await answered(orderId, places.shift()!, 'accept')).toMatchObject({ decision: 'accept' });
      }
    });

    it('counts the hours of a clock change as they are', async () => {
      const [, friday] = await onDate('2027-03-12');
      const orderId = await order(friday);
      const [, monday] = await onDate('2027-03-15');
      expect([friday.startsAt, monday.startsAt]).toEqual(['2027-03-12T19:00:00.000Z', '2027-03-15T18:00:00.000Z']);
      await answered(orderId, monday, 'accept');
      expect((await view(orderId, P.makerA)).schedule).toMatchObject({ slotId: monday.id, startsAt: monday.startsAt, endsAt: monday.endsAt, receivingStartsAt: monday.startsAt, receivingEndsAt: monday.endsAt,
        zone: 'America/New_York', cutoffAt: '2027-03-15T00:00:00.000Z', latestPreparationStart: '2027-03-15T16:00:00.000Z' });
      // 01:30 happens twice on this night. Only the reading the maker's calendar names is open.
      await calendar({ dateOverrides: [{ date: '2027-11-07', windows: [{ start: '01:30-05:00', end: '04:00', limitUnits: 2 }] }] }, async () => {
        await refused(propose(orderId, { startsAt: '2027-11-07T05:30:00.000Z', endsAt: '2027-11-07T09:00:00.000Z' }), 409, 'slot_unavailable');
        const id = (await expectStatus(propose(orderId, { startsAt: '2027-11-07T06:30:00.000Z', endsAt: '2027-11-07T09:00:00.000Z' }), 201)).proposalId;
        await expectStatus(respond(orderId, id, 'reject'), 200);
      });
    });
  });

  describe('time to answer', () => {
    it('is until five minutes after the agreed start, to the millisecond', async () => {
      const [one, two] = [await dated(), await dated({}, P.buyer2)];
      const to = await newPlace();
      const [a, b] = [await offered(one.orderId, to), await offered(two.orderId, to)];
      at(one.from.startsAt, 5 * MIN - 1);
      expect(await expectStatus(respond(one.orderId, a, 'accept'), 200)).toMatchObject({ window: span(to) });
      at(two.from.startsAt, 5 * MIN);
      for (const decision of ['accept', 'reject']) await refused(respond(two.orderId, b, decision, {}, P.buyer2), 409, 'window_expired');
      expect(await answers(two.orderId)).toEqual([]);
      expect((await history(two.orderId, P.buyer2)).proposals[0].state).toBe('expired');
    });

    it('is five minutes from the proposal once the agreed time has started', async () => {
      const { orderId, from } = await dated();
      const to = await newPlace();
      at(from.startsAt);
      const { proposalId, expiresAt } = await expectStatus(propose(orderId, to), 201);
      expect(expiresAt).toBe(new Date(Date.parse(from.startsAt) + 5 * MIN).toISOString());
      sb.clock.advance(HOUR);
      await refused(respond(orderId, proposalId, 'accept'), 409, 'window_expired');
      const again = await expectStatus(propose(orderId, to), 201);
      expect(Date.parse(again.expiresAt) - sb.clock.now().getTime()).toBe(5 * MIN);
      await expectStatus(respond(orderId, again.proposalId, 'accept'), 200);
    });

    it('ends when an earlier new time begins', async () => {
      const [morning, afternoon] = await newDay();
      const orderId = await order(afternoon);
      expect((await expectStatus(propose(orderId, morning), 201)).expiresAt).toBe(morning.startsAt);
      expect(await expectStatus(respond(orderId, (await proposals(orderId))[0].id, 'accept'), 200)).toMatchObject({ window: span(morning) });
    });

    it('gives no right when nobody answers, and says once that nobody did', async () => {
      const { orderId, from } = await dated();
      const id = await offered(orderId, await newPlace());
      at(from.startsAt, 5 * MIN - 1);
      await drain(sb);
      expect(await notices(orderId, 'order.window_expired')).toEqual([]);
      at(from.startsAt, 5 * MIN);
      const before = await kept(orderId);
      await drain(sb);
      await drain(sb);
      expect(await kept(orderId)).toEqual(before);
      expect((await notices(orderId, 'order.window_expired')).map((n) => [n.recipient_id, n.payload])).toEqual([P.buyer1, P.makerA].sort().map((person) => [person, { orderId, proposalId: id }]));
      expect(await history(orderId)).toMatchObject({ freeCancel: { entitled: false }, window: { proposalId: null, ...span(from) }, open: null });
      expect(await agreement(orderId)).toMatchObject({ first_refusal_at: null, current_window_id: null });
    });

    it('lets an old timer change nothing and say nothing', async () => {
      const orders = [await dated(), await dated(), await dated(DELIVERY)];
      const to = await newPlace();
      const [answeredOne, replaced, left] = orders.map((o) => o.orderId);
      for (const id of [answeredOne, replaced, left]) await offered(id, to);
      await expectStatus(respond(answeredOne, (await proposals(answeredOne))[0].id, 'accept'), 200);
      at(orders[1].from.startsAt, -HOUR);
      await expectStatus(depart(left), 200);
      const latest = await offered(replaced, to);
      const kinds = await rows(`SELECT id, payload FROM jobs WHERE kind = 'order.window_expiry' AND payload->>'orderId' = ANY($1::text[])`, [answeredOne, replaced, left]);
      expect(kinds).toHaveLength(4);
      at(orders[2].from.startsAt, 6 * MIN);
      const before = [await kept(answeredOne), await kept(left)];
      await drain(sb);
      expect([await kept(answeredOne), await kept(left)]).toEqual(before);
      expect([await notices(answeredOne, 'order.window_expired'), await notices(left, 'order.window_expired')]).toEqual([[], []]);
      expect((await notices(replaced, 'order.window_expired')).map((n) => n.payload.proposalId)).toEqual([latest, latest]);
      expect(Object.keys(jobHandlers)).toContain('order.window_expiry');
      expect(await runDueJobs(sb.deps, jobHandlers)).toBe(0);
    });
  });

  describe('the right to cancel for free', () => {
    it('stays open through more refusals and keeps the first refusal', async () => {
      const { orderId } = await dated();
      const since = sb.clock.now().toISOString();
      await answered(orderId, await newPlace(), 'reject');
      sb.clock.advance(HOUR);
      await answered(orderId, await newPlace(), 'reject');
      expect((await history(orderId)).freeCancel).toEqual({ entitled: true, available: true, since });
      await offered(orderId, await newPlace()); // another time on offer does not take it away
      expect((await history(orderId, P.makerA)).freeCancel).toEqual({ entitled: true, since });
      expect((await agreement(orderId)).first_refusal_at.toISOString()).toBe(since);
    });

    it('stays until delivery under the other rule, whatever the customer accepts later', async () => {
      sb.deps.rescheduleRule = () => UNTIL_DELIVERY;
      const { orderId } = await dated();
      const since = sb.clock.now().toISOString();
      await answered(orderId, await newPlace(), 'reject');
      const to = await newPlace();
      expect(await answered(orderId, to, 'accept')).toMatchObject({ freeCancel: true, window: span(to) });
      expect((await history(orderId)).freeCancel).toEqual({ entitled: true, available: true, since });
      at(to.startsAt);
      await handOver(orderId);
      expect((await history(orderId)).freeCancel).toEqual({ entitled: false, available: false, since: null });
      expect((await view(orderId)).freeCancel).toBeUndefined();
    });

    it('keeps the rule an order started with when the market changes its rule', async () => {
      const [old, fresh] = [await dated(), await dated()];
      await answered(old.orderId, await newPlace(), 'reject');
      sb.deps.rescheduleRule = async (_db, marketId) => (marketId === MARKET ? UNTIL_DELIVERY : UNTIL_ACCEPTED);
      await answered(fresh.orderId, await newPlace(), 'reject');
      expect([await answered(old.orderId, await newPlace(), 'accept'), await answered(fresh.orderId, await newPlace(), 'accept')]).toMatchObject([{ freeCancel: false }, { freeCancel: true }]);
      delete sb.deps.rescheduleRule;
      expect([(await history(old.orderId)).freeCancel.entitled, (await history(fresh.orderId)).freeCancel.entitled]).toEqual([false, true]);
      expect([(await agreement(old.orderId)).reschedule_rule_version, (await agreement(fresh.orderId)).reschedule_rule_version]).toEqual([UNTIL_ACCEPTED, UNTIL_DELIVERY]);
    });

    it('replaces the paid cancellation while it is open, and changes nothing the maker does', async () => {
      const [{ orderId, from }, plain] = [await dated(DELIVERY), await dated(DELIVERY)];
      expect((await view(orderId)).nextActions).toContain('cancel');
      await answered(orderId, await newPlace(), 'reject');
      const before = await money(orderId);
      expect(await view(orderId)).toMatchObject({ cancelPreview: { refundDueMinor: 2620, keptMinor: 0 }, nextActions: expect.arrayContaining(['cancel']) });
      expect(await money(orderId)).toEqual(before);
      expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', cancel_requested_at: null });
      // The maker's own actions are what they are for an order without a refusal.
      expect((await view(orderId, P.makerA)).nextActions).toEqual((await view(plain.orderId, P.makerA)).nextActions);
      const { orderId: refusedOne } = await dated(DELIVERY);
      await answered(refusedOne, await newPlace(), 'reject');
      const [mine, other] = [await makerCancel(refusedOne), await makerCancel(plain.orderId)];
      expect([mine.status, mine.body.cancelReason]).toEqual([200, 'maker_canceled']);
      expect([other.status, other.body.cancelReason]).toEqual([200, 'maker_canceled']);
      // It outlives a departure at the old time.
      at(from.startsAt);
      expect(await expectStatus(depart(orderId), 200)).toMatchObject({ delivery: { agreedWindow: span(from) } });
      expect((await history(orderId)).freeCancel).toMatchObject({ entitled: true, available: true });
      expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: 2620, keptMinor: 0 });
      await handOver(orderId);
      expect((await history(orderId)).freeCancel.entitled).toBe(false);
    });

    it('gives the paid cancellation back when an accepted time ends it', async () => {
      const { orderId } = await dated(DELIVERY);
      await answered(orderId, await newPlace(), 'reject');
      await answered(orderId, await newPlace(), 'accept');
      expect((await view(orderId)).nextActions).toContain('cancel');
      expect(await expectStatus(cancel(orderId), 200)).toMatchObject({ status: 'canceled' });
      expect((await history(orderId)).freeCancel.entitled).toBe(false);
    });

    it('is the same for a pickup, whose paid cancellation returns nothing', async () => {
      const [{ orderId }, paid] = [await dated(), await dated()];
      expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: 0, keptMinor: 2120 });
      await answered(orderId, await newPlace(), 'reject');
      expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: 2120, keptMinor: 0 });
      expect(await expectStatus(cancel(orderId), 200)).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_right' });
      expect(await expectStatus(cancel(paid.orderId), 200)).toMatchObject({ status: 'canceled', cancelReason: 'customer_pickup_cancel' });
    });
  });

  // Ahmed Salah's decision of 2026-12-29: whoever refuses a time after an accepted one keeps the accepted one, and nobody can move it again.
  describe('a refusal after an accepted time', () => {
    /** An order that moved once, and then a refusal of another time. */
    async function closed(over: Row = {}) {
      const { orderId } = await dated(over);
      const to = await newPlace();
      const moved = await answered(orderId, to, 'accept');
      return { orderId, to, moved, last: await answered(orderId, await newPlace(), 'reject') };
    }

    it('makes the accepted time final and gives no right to cancel for free', async () => {
      const { orderId } = await dated();
      const [to, other, third] = [await newPlace(), await newPlace(), await newPlace()];
      expect(await history(orderId, P.makerA)).toMatchObject({ final: false, refusalIsFinal: false, canPropose: true });
      await answered(orderId, await newPlace(), 'reject'); // before any acceptance: the right, and no end to the offers
      expect(await history(orderId, P.makerA)).toMatchObject({ final: false, refusalIsFinal: false, canPropose: true, freeCancel: { entitled: true } });
      const moved = await answered(orderId, to, 'accept');
      // The maker can read what a refusal will do before the next offer, and the customer before the answer.
      for (const person of [P.makerA, P.buyer1]) expect(await history(orderId, person)).toMatchObject({ final: false, refusalIsFinal: true });
      const id = await offered(orderId, other);
      expect((await view(orderId)).windowProposal).toMatchObject({ proposalId: id, refusalIsFinal: true });
      expect((await history(orderId)).open).toMatchObject({ proposalId: id, refusalIsFinal: true });

      const slots = [await slotRow(to.id), await slotRow(other.id)];
      expect(await expectStatus(respond(orderId, id, 'reject'), 200)).toMatchObject({ decision: 'reject', freeCancel: false, final: true, window: { proposalId: moved.proposalId, ...span(to) } });
      expect([await slotRow(to.id), await slotRow(other.id)]).toEqual(slots);
      expect((await notices(orderId, 'order.window_refused')).map((n) => n.payload.final)).toEqual([false, true]);
      const before = await kept(orderId);
      const error = await refused(propose(orderId, third), 409, 'window_final');
      expect(error).toMatchObject({ window: span(to) });
      await refused(propose(orderId, to), 409, 'window_final');
      expect(await kept(orderId)).toEqual(before);
      expect(await history(orderId, P.makerA)).toMatchObject({ final: true, refusalIsFinal: false, canPropose: false, window: { proposalId: moved.proposalId }, freeCancel: { entitled: false, since: null } });
      expect((await view(orderId)).freeCancel).toBeUndefined();
      // Repeating the answer says the same.
      expect(await expectStatus(respond(orderId, id, 'reject'), 200)).toMatchObject({ freeCancel: false, final: true });
      expect(await kept(orderId)).toEqual(before);
    });

    it('leaves the normal cancellation as it is for this order', async () => {
      const { orderId } = await closed(DELIVERY);
      expect((await view(orderId)).nextActions).toContain('cancel');
      expect(await expectStatus(cancel(orderId), 200)).toMatchObject({ status: 'canceled' });
      const pickup = await closed();
      expect((await view(pickup.orderId)).cancelPreview).toEqual({ refundDueMinor: 0, keptMinor: 2120 });
      expect(await expectStatus(cancel(pickup.orderId), 200)).toMatchObject({ status: 'canceled', cancelReason: 'customer_pickup_cancel' });
    });

    it('does not close the offers when an offer ran out or was replaced', async () => {
      const { orderId } = await dated();
      const to = await newPlace();
      await answered(orderId, to, 'accept');
      await offered(orderId, await newPlace());
      const second = await offered(orderId, await newPlace());
      expect(await history(orderId, P.makerA)).toMatchObject({ final: false, canPropose: true });
      at((await proposals(orderId)).find((p) => p.id === second)!.expires_at);
      await drain(sb);
      expect(await history(orderId, P.makerA)).toMatchObject({ final: false, refusalIsFinal: true, canPropose: true });
      expect(await answered(orderId, await newPlace(), 'accept')).toMatchObject({ final: false });
      expect(await answered(orderId, await newPlace(), 'reject')).toMatchObject({ final: true });
    });

    it('is final under the other rule too, where the free right stays', async () => {
      sb.deps.rescheduleRule = () => UNTIL_DELIVERY;
      const { orderId } = await dated();
      const since = sb.clock.now().toISOString();
      await answered(orderId, await newPlace(), 'reject');
      const to = await newPlace();
      await answered(orderId, to, 'accept');
      expect(await answered(orderId, await newPlace(), 'reject')).toMatchObject({ freeCancel: true, final: true, window: span(to) });
      expect(await history(orderId)).toMatchObject({ final: true, freeCancel: { entitled: true, since } });
      await refused(propose(orderId, await newPlace()), 409, 'window_final');
    });

    it('takes the first of the refusal and a new offer that would replace the refused one', async () => {
      for (const refusalFirst of [true, false]) {
        const { orderId } = await dated();
        await answered(orderId, await newPlace(), 'accept');
        const third = await newPlace();
        const id = await offered(orderId, await newPlace());
        const version = await versionOf(orderId);
        // The one that comes second knows the version the first one leaves, so only the rule itself can refuse it.
        const reject = () => respond(orderId, id, 'reject', { expectedVersion: version + (refusalFirst ? 0 : 1) });
        const offer = () => propose(orderId, third, { expectedVersion: version + (refusalFirst ? 1 : 0) });
        expect(seen(await behind(onOrder(orderId), refusalFirst ? [reject, offer] : [offer, reject]))).toEqual(refusalFirst ? [200, '409 window_final'] : [201, '409 window_replaced']);
        expect(await history(orderId, P.makerA)).toMatchObject({ final: refusalFirst, canPropose: !refusalFirst });
        expect((await answers(orderId)).map((r) => r.decision)).toEqual(refusalFirst ? ['accept', 'reject'] : ['accept']);
      }
    });

    it('still changes the food and still hands it over at the final time', async () => {
      const { orderId, to } = await closed(DELIVERY);
      await changed(orderId, { ...cakes(2), deltaMinor: 2120 });
      expect(await slotRow(to.id)).toMatchObject({ held: 0, committed: 2 });
      at(to.startsAt);
      expect(await expectStatus(depart(orderId), 200)).toMatchObject({ delivery: { agreedWindow: span(to) } });
      await handOver(orderId);
      expect(await outcome(orderId)).toBe('complete');
    });

    // The maker accepted this time too, and the customer has refused another. The maker needs support for this (P03-12).
    it.each([['pickup', {}], ['delivery', DELIVERY], ['order that takes no work', { candle: true }], ['changed order', { changed: true }]] as [string, Row][])(
      'cannot be cancelled by the maker alone: %s', async (_name, { changed: grows, candle, ...over }) => {
        const lines = candle ? { lines: [{ listingVersionId: cake, optionKey: 'candle', quantity: 1 }] } : {};
        const { orderId } = await closed({ ...over, ...lines });
        if (grows) await changed(orderId, { ...cakes(2), deltaMinor: 2120 });
        const before = await kept(orderId);
        for (const disposition of ['waste', 'return_to_stock']) await refused(makerCancel(orderId, { disposition }), 409, 'maker_cancel_needs_support');
        expect(await kept(orderId)).toEqual(before);
        expect(await rows('SELECT 1 FROM reservations WHERE seller_order_id = $1', orderId)).toEqual([]);
      });
  });

  describe('the work in the kitchen', () => {
    it('moves all of the work of an order that grew, that shrank, and back again', async () => {
      for (const [quantity, to, delta] of [[1, 3, 4240], [3, 1, -4240]]) {
        const { orderId, from } = await dated({ priceMinor: 2000 * quantity, ...cakes(quantity) });
        await changed(orderId, { ...cakes(to), deltaMinor: delta });
        expect(await slotRow(from.id)).toMatchObject({ held: 0, committed: to });
        const place = await newPlace();
        await answered(orderId, place, 'accept');
        expect([await slotRow(from.id), await slotRow(place.id)]).toMatchObject([{ held: 0, committed: 0 }, { held: 0, committed: to }]);
        await answered(orderId, from, 'accept');
        expect([await slotRow(from.id), await slotRow(place.id)]).toMatchObject([{ held: 0, committed: to }, { held: 0, committed: 0 }]);
        expect((await view(orderId)).schedule.slotId).toBe(from.id);
      }
    });

    it('moves an order that takes no work, also into a full window', async () => {
      const to = await newPlace();
      const { orderId, from } = await dated({ lines: [{ listingVersionId: cake, optionKey: 'candle', quantity: 1 }] });
      await order(to, cakes(4), P.buyer2);
      await answered(orderId, to, 'accept');
      expect([await slotRow(from.id), await slotRow(to.id)]).toMatchObject([{ held: 0, committed: 0 }, { held: 0, committed: 4 }]);
      expect((await view(orderId)).schedule.slotId).toBe(to.id);
    });

    it('leaves everything as it was when the last place is gone, and shows the customer no numbers', async () => {
      const { orderId, from } = await dated(cakes(2));
      await answered(orderId, await newPlace(), 'reject');
      const to = await newPlace();
      const id = await offered(orderId, to);
      await order(to, { priceMinor: 6000, ...cakes(3) }, P.buyer2);
      const [before, key] = [await kept(orderId), randomUUID()];
      const error = await refused(respond(orderId, id, 'accept', {}, P.buyer1, key), 409, 'slot_full');
      expect(Object.keys(error).sort()).toEqual(['code', 'messageKey']);
      expect(await kept(orderId)).toEqual(before);
      expect([await slotRow(from.id), await slotRow(to.id)]).toMatchObject([{ committed: 2 }, { committed: 3 }]);
      expect((await history(orderId))).toMatchObject({ open: { proposalId: id }, freeCancel: { entitled: true } });
    });

    it('refuses a time the maker has closed since, also for an order that takes no work', async () => {
      const [one, two] = [await dated(), await dated({ lines: [{ listingVersionId: cake, optionKey: 'candle', quantity: 1 }] })];
      const to = await newPlace();
      const [a, b] = [await offered(one.orderId, to), await offered(two.orderId, to)];
      await calendar({ blackouts: [to.startsAt.slice(0, 10)] }, async () => {
        const before = await kept(one.orderId);
        await refused(respond(one.orderId, a, 'accept'), 409, 'slot_closed');
        await refused(respond(two.orderId, b, 'accept'), 409, 'slot_closed');
        expect(await kept(one.orderId)).toEqual(before);
      });
      await expectStatus(respond(one.orderId, a, 'accept'), 200); // open again
    });
  });

  describe('one window everywhere', () => {
    it.each([['pickup', {}], ['delivery', DELIVERY]] as [string, Row][])('counts a %s against the new time and not the old one', async (method, over) => {
      const { orderId, from } = await dated(over);
      const terms = await rows('SELECT * FROM delivery_terms WHERE seller_order_id = $1', orderId);
      const to = await newPlace();
      const moved = await answered(orderId, to, 'accept');
      expect(await rows('SELECT * FROM delivery_terms WHERE seller_order_id = $1', orderId)).toEqual(terms); // a new time alone is no new destination
      for (const person of [P.buyer1, P.makerA]) {
        const seenBy = await view(orderId, person);
        expect(seenBy.schedule).toMatchObject({ slotId: to.id, ...span(to), receivingStartsAt: to.startsAt, receivingEndsAt: to.endsAt });
        if (method === 'delivery') expect(seenBy.delivery).toMatchObject({ agreedWindow: span(to) });
      }
      const [listed] = (await expectStatus(call(P.makerA, 'GET', '/v1/maker/orders'), 200)).orders.filter((o: Row) => o.id === orderId);
      if (listed) expect(listed.schedule.slotId).toBe(to.id);
      at(from.startsAt, HOUR);
      if (method === 'delivery') {
        expect(await expectStatus(depart(orderId), 200)).toMatchObject({ delivery: { agreedWindow: span(to), arrivesEarly: true } });
        expect((await notices(orderId, 'delivery.started'))[0].payload).toMatchObject({ agreedWindow: span(to), arrivesEarly: true });
        expect(await withTx(db, async (tx) => windowOpensAt(tx, await lockOrder(tx, orderId)))).toEqual(new Date(to.startsAt));
      }
      at(to.startsAt, HOUR);
      await handOver(orderId);
      expect((await rows('SELECT window_proposal_id, agreed_starts_at, agreed_ends_at FROM handoff_attempts WHERE seller_order_id = $1', orderId)))
        .toEqual([{ window_proposal_id: moved.proposalId, agreed_starts_at: new Date(to.startsAt), agreed_ends_at: new Date(to.endsAt) }]);
      expect(await outcome(orderId)).toBe('complete');
      expect(await history(orderId)).toMatchObject({ window: { proposalId: moved.proposalId, ...span(to) }, open: null });
    });

    it('scores a delivery that was moved, then changed in price, then moved again', async () => {
      const { orderId } = await dated(DELIVERY);
      const [first] = await rows('SELECT * FROM delivery_terms WHERE seller_order_id = $1', orderId);
      await answered(orderId, await newPlace(), 'reject');
      await answered(orderId, await newPlace(), 'accept');
      await changed(orderId, { deltaMinor: 150, deliveryMinor: 650, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, unitPriceMinor: 2000 }] });
      const terms = await rows('SELECT version, fee_minor, eta_starts_at, eta_ends_at FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version', orderId);
      expect(terms).toMatchObject([{ version: 1, fee_minor: 500 }, { version: 2, fee_minor: 650, eta_starts_at: first.eta_starts_at, eta_ends_at: first.eta_ends_at }]);
      const last = await newPlace();
      await answered(orderId, last, 'accept');
      at(last.startsAt, HOUR);
      expect(await expectStatus(depart(orderId), 200)).toMatchObject({ delivery: { agreedWindow: span(last) } });
      await handOver(orderId);
      expect(await outcome(orderId)).toBe('complete');
    });

    // 09:00 to 13:00, moved to 14:00 to 18:00 of the same day and handed over at 15:00.
    it.each([['pickup', {}], ['delivery', DELIVERY]] as const)('scores a %s as late when its new time was offered after the agreed one had ended', async (method, over) => {
      for (const [delta, late] of [[-1, false], [0, false], [30 * MIN, true]] as const) {
        const [morning, afternoon] = await newDay();
        const orderId = await order(morning, over);
        at(morning.endsAt, delta);
        await answered(orderId, afternoon, 'accept');
        at(afternoon.startsAt, HOUR);
        if (method === 'delivery') await expectStatus(depart(orderId), 200);
        await handOver(orderId);
        expect(await outcome(orderId, late), String(delta)).toBe(late ? 'late_usable' : 'complete');
      }
    });

    it('gives an order that never moved its first agreed time', async () => {
      const { orderId, from } = await dated();
      expect(await withTx(db, async (tx) => windowInForce(tx, await lockOrder(tx, orderId)))).toMatchObject({ proposalId: null, slotId: from.id, startsAt: new Date(from.startsAt) });
      expect(await history(orderId)).toMatchObject({ proposals: [], window: { proposalId: null, ...span(from) }, open: null, freeCancel: { entitled: false } });
      const ready = await readyOrder();
      expect(await withTx(db, async (tx) => windowInForce(tx, await lockOrder(tx, ready)))).toBeNull();
    });
  });

  describe('together with a change of the order', () => {
    it('ends a change that is still open, frees its extra work and tells both', async () => {
      const { orderId, from } = await dated();
      const to = await newPlace();
      const revision = await change(orderId, { ...cakes(2), deltaMinor: 2120 });
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
      expect(await slotRow(from.id)).toMatchObject({ held: 1, committed: 1 });
      await answered(orderId, to, 'accept');
      expect(await states(orderId)).toEqual(['superseded']);
      expect([await slotRow(from.id), await slotRow(to.id)]).toMatchObject([{ held: 0, committed: 0 }, { held: 0, committed: 1 }]);
      expect((await notices(orderId, 'order.change_ended_by_move')).map((n) => [n.recipient_id, n.payload])).toEqual([P.buyer1, P.makerA].sort().map((person) => [person, { orderId, revisionId: revision.revisionId, version: revision.version }]));
      await refused(vote(orderId, revision, P.makerA), 409, 'revision_closed');
      at(from.startsAt, 6 * MIN); // the change's own timers find nothing to do
      await drain(sb);
      expect(await states(orderId)).toEqual(['superseded']);
      // Sent again, it takes its extra work from the new slot and has until the new time.
      const again = await change(orderId, { ...cakes(2), deltaMinor: 2120 });
      expect(again.deadlineAt).toBe(new Date(Date.parse(to.startsAt) + 5 * MIN).toISOString());
      expect(await slotRow(to.id)).toMatchObject({ held: 1, committed: 1 });
      await expectStatus(vote(orderId, again, P.buyer1), 200);
      await expectStatus(vote(orderId, again, P.makerA), 200);
      await drain(sb);
      expect(await states(orderId)).toEqual(['superseded', 'activated']);
      expect([await slotRow(from.id), await slotRow(to.id)]).toMatchObject([{ held: 0, committed: 0 }, { held: 0, committed: 2 }]);
    });

    it('waits while an agreed change waits for its money, and still takes a refusal', async () => {
      const [one, two] = [await dated(), await dated()];
      const to = await newPlace();
      const [a, b] = [await offered(one.orderId, to), await offered(two.orderId, to)];
      for (const { orderId } of [one, two]) await agreed(orderId, { ...cakes(2), deltaMinor: 2120 });
      const before = await kept(one.orderId);
      await refused(respond(one.orderId, a, 'accept'), 409, 'change_settling');
      await refused(propose(one.orderId, await newPlace()), 409, 'change_settling');
      expect((await history(one.orderId, P.makerA)).canPropose).toBe(false);
      expect(await kept(one.orderId)).toEqual(before);
      expect(await expectStatus(respond(two.orderId, b, 'reject'), 200)).toMatchObject({ freeCancel: true });
      expect(await states(two.orderId)).toEqual(['settling']);
      // Once the money is settled the time can be accepted, and it takes the larger order along.
      await drain(sb);
      expect(await states(one.orderId)).toEqual(['activated']);
      await expectStatus(respond(one.orderId, a, 'accept'), 200);
      expect(await slotRow(to.id)).toMatchObject({ held: 0, committed: 2 });
    });

    it('leaves an open change alone when the new time is refused', async () => {
      const { orderId, from } = await dated();
      const revision = await change(orderId, { ...cakes(2), deltaMinor: 2120 });
      await answered(orderId, await newPlace(), 'reject');
      expect(await states(orderId)).toEqual(['proposed']);
      expect(await slotRow(from.id)).toMatchObject({ held: 1, committed: 1 });
      await expectStatus(vote(orderId, revision, P.buyer1), 200);
    });
  });

  describe('who, when and from which screen', () => {
    it('lets only the maker offer and only the customer answer', async () => {
      const { orderId } = await dated();
      const to = await newPlace();
      await refused(propose(orderId, to, {}, P.buyer1), 403, 'forbidden');
      const id = await offered(orderId, to);
      for (const decision of ['accept', 'reject']) await refused(respond(orderId, id, decision, {}, P.makerA), 403, 'forbidden');
      expect(await answers(orderId)).toEqual([]);
    });

    it('answers everyone else as if the order did not exist', async () => {
      const { orderId } = await dated();
      const to = await newPlace();
      const id = await offered(orderId, to);
      const missing = randomUUID();
      const version = await versionOf(orderId);
      for (const person of [P.buyer2, P.makerB, P.support, P.founderA, P.founderB]) {
        const attempts = (order: string) => [propose2(order), respond2(order, 'accept'), respond2(order, 'reject'), windows(order, person)];
        const propose2 = (order: string) => call(person, 'POST', `/v1/orders/${order}/windows`, { expectedVersion: version, start: to.startsAt, end: to.endsAt });
        const respond2 = (order: string, decision: string) => call(person, 'POST', `/v1/orders/${order}/windows/${id}/respond`, { expectedVersion: version, decision });
        for (const [index, attempt] of attempts(orderId).entries()) {
          const [real, absent] = [await attempt, await attempts(missing)[index]];
          expect([real.status, real.body]).toEqual([404, absent.body]);
          expect(real.body.error.code).toBe('order_not_found');
        }
      }
      expect((await windows(orderId, null)).status).toBe(401);
      const other = await dated({}, P.buyer2);
      await refused(respond(other.orderId, id, 'accept', {}, P.buyer2), 404, 'window_proposal_not_found');
      expect(await answers(orderId)).toEqual([]);
    });

    it('refuses a ready order, one that has left, one being handed over and one that has ended', async () => {
      const ready = await readyOrder();
      const to = await newPlace();
      await refused(propose(ready, to), 409, 'window_not_available');
      expect(await history(ready, P.makerA)).toMatchObject({ window: null, proposals: [], canPropose: false });

      const [left, begun, ended] = [(await dated(DELIVERY)).orderId, (await dated()).orderId, (await dated()).orderId];
      const waiting = [await offered(left, to), await offered(begun, to), await offered(ended, to)];
      await expectStatus(depart(left), 200);
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${begun}/handoffs/confirm`, {}), 200);
      await handOver(ended);
      for (const [index, orderId] of [left, begun, ended].entries()) {
        const before = await kept(orderId);
        await refused(propose(orderId, to), 409, 'window_not_available');
        for (const decision of ['accept', 'reject']) await refused(respond(orderId, waiting[index], decision), 409, 'window_not_available');
        expect(await history(orderId, P.makerA)).toMatchObject({ canPropose: false, open: null, proposals: [{ state: 'void' }] });
        expect((await view(orderId)).windowProposal).toBeUndefined();
        expect(await kept(orderId)).toEqual(before);
      }
    });

    it('refuses every command from a screen of before the proposal, the answer or the move', async () => {
      const { orderId } = await dated(DELIVERY);
      const to = await newPlace();
      const stale: number[] = [await versionOf(orderId)];
      const id = await offered(orderId, to);
      stale.push(await versionOf(orderId));
      await expectStatus(respond(orderId, id, 'accept'), 200);
      const before = await kept(orderId);
      for (const expectedVersion of stale) {
        for (const attempt of [
          depart(orderId, { expectedVersion }), cancel(orderId, { expectedVersion }), makerCancel(orderId, { expectedVersion }), propose(orderId, await newPlace(), { expectedVersion }),
          command(orderId, 'door-permission', P.buyer1, { expectedVersion, allow: true, destinationVersion: 1 })]) {
          expect(await refused(attempt, 409, 'stale_version')).toMatchObject({ version: await versionOf(orderId) });
        }
      }
      const next = await offered(orderId, await newPlace());
      await refused(respond(orderId, next, 'accept', { expectedVersion: before.order[0].version }), 409, 'stale_version');
      await refused(respond(orderId, next, 'reject', { expectedVersion: before.order[0].version }), 409, 'stale_version');
    });

    it('needs an idempotency key, and repeats a proposal only once', async () => {
      const { orderId } = await dated();
      const [to, key, expectedVersion] = [await newPlace(), randomUUID(), await versionOf(orderId)];
      const first = await expectStatus(propose(orderId, to, { expectedVersion }, P.makerA, key), 201);
      expect(await expectStatus(propose(orderId, to, { expectedVersion }, P.makerA, key), 201)).toEqual(first);
      await refused(propose(orderId, await newPlace(), { expectedVersion }, P.makerA, key), 409, 'idempotency_key_reused');
      expect(await proposals(orderId)).toHaveLength(1);
    });
  });

  describe('two at once', () => {
    it('takes one of an acceptance and a refusal, whichever came first', async () => {
      for (const [first, second] of [['accept', 'reject'], ['reject', 'accept']]) {
        const { orderId, from } = await dated();
        const to = await newPlace();
        const id = await offered(orderId, to);
        expect(seen(await behind(onOrder(orderId), [() => respond(orderId, id, first), () => respond(orderId, id, second)]))).toEqual([200, '409 already_answered']);
        expect((await answers(orderId)).map((r) => r.decision)).toEqual([first]);
        expect(await slotRow((first === 'accept' ? to : from).id)).toMatchObject({ committed: 1 });
      }
    });

    it('gives the last place to one of two orders and leaves the other where it was', async () => {
      const to = await newPlace();
      await order(to, { priceMinor: 6000, ...cakes(3) }, P.buyer2);
      const [one, two] = [await dated(), await dated()];
      const [a, b] = [await offered(one.orderId, to), await offered(two.orderId, to)];
      const before = await kept(two.orderId);
      expect(seen(await behind(onSlot(to), [() => respond(one.orderId, a, 'accept'), () => respond(two.orderId, b, 'accept')]))).toEqual([200, '409 slot_full']);
      expect([await slotRow(to.id), await slotRow(one.from.id), await slotRow(two.from.id)]).toMatchObject([{ committed: 4 }, { committed: 0 }, { committed: 1 }]);
      expect(await kept(two.orderId)).toEqual(before);
    });

    it('lets two orders swap places without waiting for each other', async () => {
      for (const held of [0, 1]) {
        const [one, two] = [await dated(), await dated()];
        const [a, b] = [await offered(one.orderId, two.from), await offered(two.orderId, one.from)];
        expect(seen(await behind(onSlot([one, two][held].from), [() => respond(one.orderId, a, 'accept'), () => respond(two.orderId, b, 'accept')]))).toEqual([200, 200]);
        expect([(await view(one.orderId)).schedule.slotId, (await view(two.orderId)).schedule.slotId]).toEqual([two.from.id, one.from.id]);
      }
    });

    it('lets only the first of a move and a departure, a cancellation or a maker cancellation act', async () => {
      const others: [string, (orderId: string, expectedVersion: number) => Promise<Reply>, (number | string)[]][] = [
        ['departure', (id, expectedVersion) => depart(id, { expectedVersion }), [200, '409 stale_version']],
        ['cancellation', (id, expectedVersion) => cancel(id, { expectedVersion }), [200, '409 stale_version']],
      ];
      for (const [name, act, expected] of others) {
        for (const moveFirst of [true, false]) {
          const { orderId, from } = await dated(DELIVERY);
          const to = await newPlace();
          const id = await offered(orderId, to);
          const version = await versionOf(orderId);
          const requests = [() => respond(orderId, id, 'accept', { expectedVersion: version }), () => act(orderId, version)];
          expect(seen(await behind(onOrder(orderId), moveFirst ? requests : requests.reverse())), `${name} ${moveFirst}`).toEqual(expected);
          expect((await history(orderId)).window, `${name} ${moveFirst}`).toMatchObject(span(moveFirst ? to : from));
          expect(await answers(orderId)).toHaveLength(moveFirst ? 1 : 0);
        }
      }
      const { orderId } = await dated();
      const id = await offered(orderId, await newPlace());
      const version = await versionOf(orderId);
      expect(seen(await behind(onOrder(orderId), [() => respond(orderId, id, 'accept', { expectedVersion: version }), () => makerCancel(orderId, { expectedVersion: version })]))).toEqual([200, '409 stale_version']);
    });

    it('settles a move against the last approval of a change, both ways round', async () => {
      for (const moveFirst of [true, false]) {
        const { orderId, from } = await dated();
        const to = await newPlace();
        const id = await offered(orderId, to);
        const revision = await change(orderId, { ...cakes(2), deltaMinor: 2120 });
        await expectStatus(vote(orderId, revision, P.buyer1), 200);
        const requests = [() => respond(orderId, id, 'accept'), () => vote(orderId, revision, P.makerA)];
        expect(seen(await behind(onOrder(orderId), moveFirst ? requests : requests.reverse()))).toEqual([200, moveFirst ? '409 revision_closed' : '409 change_settling']);
        await drain(sb);
        expect(await states(orderId)).toEqual([moveFirst ? 'superseded' : 'activated']);
        expect([await slotRow(from.id), await slotRow(to.id)]).toMatchObject(moveFirst ? [{ held: 0, committed: 0 }, { held: 0, committed: 1 }] : [{ held: 0, committed: 2 }, { held: 0, committed: 0 }]);
      }
    });

    it('settles a move against a calendar that closes the new day, both ways round', async () => {
      for (const moveFirst of [true, false]) {
        const { orderId, from } = await dated();
        const to = await newPlace();
        const id = await offered(orderId, to);
        const close = () => call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: calendarVersion, blackouts: [to.startsAt.slice(0, 10)] });
        const requests = [() => respond(orderId, id, 'accept'), close];
        const results = await behind(onSlot(to), moveFirst ? requests : requests.reverse());
        expect(seen(results)).toEqual([200, moveFirst ? '409 below_commitments' : '409 slot_closed']);
        expect((await history(orderId)).window).toMatchObject(span(moveFirst ? to : from));
        if (!moveFirst) calendarVersion = (await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: results[0].body.version, blackouts: [] }), 200)).version;
      }
    });

    it('reads the clock after it has waited', async () => {
      const [one, two] = [await dated(), await dated()];
      const to = await newPlace();
      const [a, b] = [await offered(one.orderId, to), await offered(two.orderId, to)];
      at(one.from.startsAt, 5 * MIN - 1);
      expect(seen(await behind(onSlot(to), [() => respond(one.orderId, a, 'accept')], () => sb.clock.advance(1)))).toEqual(['409 window_expired']);
      at(two.from.startsAt, 5 * MIN - 1);
      expect(seen(await behind(onOrder(two.orderId), [() => respond(two.orderId, b, 'reject')], () => sb.clock.advance(1)))).toEqual(['409 window_expired']);
    });
  });

  describe('what a cancellation will read (P03-12)', () => {
    const snapshot = (orderId: string) => withTx(db, async (tx) => cancellationSnapshot(tx, await lockOrder(tx, orderId), sb.clock.now()));

    it('gives the terms, the right, the departure and the money in one place', async () => {
      const { orderId, from } = await dated(DELIVERY);
      expect(await snapshot(orderId)).toMatchObject({ orderId, version: await versionOf(orderId), customerId: P.buyer1, makerId: C.makers.a, confirmedAt: expect.any(Date), departure: null,
        window: { proposalId: null, slotId: from.id }, firstRefusalAt: null, refusalResponseId: null, rule: null, freeCancel: false, windowFinal: false, change: null, settlements: [],
        invoice: { version: 1, productMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 500, taxMinor: 0, totalMinor: 2620 } });
      await changed(orderId, { ...cakes(2), deltaMinor: 2120 });
      const refusedAt = sb.clock.now();
      await answered(orderId, await newPlace(), 'reject');
      sb.clock.advance(MIN);
      await answered(orderId, await newPlace(), 'reject');
      const [first] = await answers(orderId);
      const open = await change(orderId, { ...cakes(3), deltaMinor: 2120 });
      at(from.startsAt);
      expect(await snapshot(orderId)).toMatchObject({ change: { revisionId: open.revisionId, state: 'proposed' } });
      await expectStatus(depart(orderId), 200);
      const found = await snapshot(orderId);
      expect(found).toMatchObject({ departure: { id: expect.any(String), departedAt: new Date(from.startsAt) }, firstRefusalAt: refusedAt, refusalResponseId: first.id, rule: UNTIL_ACCEPTED, freeCancel: true, change: null,
        invoice: { version: 2, productMinor: 4000, totalMinor: 4740 },
        settlements: [{ state: 'succeeded', amountMinor: 2120, revisionState: 'activated', operationId: expect.any(String), payments: [{ status: 'succeeded', amountMinor: 2120, providerRef: expect.any(String) }] }] });
      expect(found.invoice.lines).toHaveLength(1);
      await handOver(orderId);
      expect(await snapshot(orderId)).toMatchObject({ freeCancel: false, refusalResponseId: null, windowFinal: false });
    });

    it('says that the time is final', async () => {
      const { orderId } = await dated();
      const refusedAt = sb.clock.now();
      await answered(orderId, await newPlace(), 'reject');
      const moved = await answered(orderId, await newPlace(), 'accept');
      expect(await snapshot(orderId)).toMatchObject({ windowFinal: false, freeCancel: false });
      await answered(orderId, await newPlace(), 'reject');
      expect(await snapshot(orderId)).toMatchObject({ windowFinal: true, window: { proposalId: moved.proposalId }, freeCancel: false, refusalResponseId: null, firstRefusalAt: refusedAt });
    });
  });
});
