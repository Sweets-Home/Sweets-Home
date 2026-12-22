import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool } from '../../src/db/pool';
import { releaseSlotHolds } from '../../src/modules/inventory/slots';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { getPreorderPolicy } from '../../src/modules/orders/preorder-policy';
import { termChanges } from '../../src/modules/orders/offers';
import { pickOption, slotTermsOf } from '../../src/modules/orders/preorder';
import { FakeClock } from '../../src/platform/clock';
import { accept, api, createSandbox, deliverEvent, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, seedPeopleAndMarkets, seedWorld } from '../../src/sandbox/seed';
import { createRunDatabase, dropRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
type Row = Record<string, any>;

// SANDBOX FIXTURE, not founder policy. Hours, lead time and cutoff are calendar data. The policy values mirror Ahmed Salah's
// decisions of 2026-12-21 (2 elapsed hours to reply, payment by the latest preparation start, 3 unpaid preorders per customer and
// 1 per maker) and of 2026-12-22 (replies close 10 minutes before the latest preparation start), all awaiting Abdulrahman
// Ibrahim's confirmation. Nothing outside the tests installs them.
const FIXTURE_POLICY = {
  manual_response_minutes: 120, reply_close_margin_minutes: 10, payment_cutoff: 'latest_preparation_start', max_unpaid_total: 3, max_unpaid_per_maker: 1,
};

/** Adds the market's next fixture version, created `now` and starting then unless said otherwise. Returns how orders name it. */
async function installPolicy(db: Pool, marketId: string, now: Date, over: Partial<typeof FIXTURE_POLICY> & { effectiveAt?: Date } = {}): Promise<string> {
  const { effectiveAt = now, ...values } = over;
  const policy = { ...FIXTURE_POLICY, ...values };
  const { rows: [row] } = await db.query<{ version: number }>(
    `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
       max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
     SELECT $1::uuid, COALESCE(max(version), 0) + 1, $2::timestamptz, $3::int, $4::int, $5::text, $6::int, $7::int, $8::uuid, 'SANDBOX FIXTURE', $9::timestamptz
     FROM preorder_policies WHERE market_id = $1::uuid
     RETURNING version`,
    [marketId, effectiveAt, policy.manual_response_minutes, policy.reply_close_margin_minutes, policy.payment_cutoff, policy.max_unpaid_total,
      policy.max_unpaid_per_maker, SANDBOX_IDS.people.founderA, now],
  );
  return `preorder-v${row.version}`;
}
const ZONE = 'America/New_York';
const win = (start: string, end: string, limitUnits: number) => ({ start, end, limitUnits });
const weekly = () => Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((day) => [day, [win('09:00', '13:00', 6), win('14:00', '18:00', 4)]]));
const cake = {
  optionKey: 'cake-8in', label: '8-inch cake (synthetic)', priceMinor: 2400, ingredients: ['flour', 'eggs'], allergensDeclared: ['wheat', 'egg'],
  crossContact: ['sesame'], allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 3,
};
const mini = { ...cake, optionKey: 'cake-mini', label: 'Mini cake (synthetic)', priceMinor: 900, methods: ['pickup'], workUnits: 1 };
const tray = { ...cake, optionKey: 'tray-12', label: 'Tray of 12 (synthetic)', priceMinor: 1800, workUnits: 2 };
const sample = { ...cake, optionKey: 'sample', label: 'Tasting piece (synthetic)', priceMinor: 300, workUnits: 0 };

describe('P03-03 review findings', () => {
  let sb: Sandbox;
  let db: Pool;
  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) => api(sb, person, method, url, body);
  async function expectStatus(result: Promise<{ status: number; body: any }>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const at = (iso: string) => sb.clock.set(iso);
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
  /** A slot of one local date, read on the setup clock so it exists whatever time a case then sets. */
  const slotCache = new Map<string, Row>();
  async function slotAt(listingId: string, date: string, index: number): Promise<Row> {
    const key = `${listingId}:${date}:${index}`;
    if (!slotCache.has(key)) {
      const saved = sb.clock.now().toISOString();
      at('2027-01-04T15:00:00.000Z');
      const read = await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${listingId}/slots?date=${date}`), 200);
      at(saved);
      slotCache.set(key, read.slots[index]);
    }
    return slotCache.get(key)!;
  }
  const slotRow = async (id: string) => (await db.query('SELECT * FROM capacity_slots WHERE id = $1', [id])).rows[0] as Row;
  const holdsOf = async (orderId: string) => (await db.query('SELECT * FROM slot_holds WHERE seller_order_id = $1 ORDER BY created_at', [orderId])).rows as Row[];
  const orderRow = async (id: string) => (await db.query('SELECT * FROM seller_orders WHERE id = $1', [id])).rows[0] as Row;
  const charges = () => sb.fake.calls.createCharge.length;
  const refunds = () => sb.fake.calls.createRefund.length;
  const seller = (makerId: string, slotId: string, listingVersionId: string, optionKey: string, quantity = 1) => ({
    makerId, kind: 'preorder', slotId, lines: [{ listingVersionId, quantity, optionKey }],
  });
  const preview = (person: string, sellers: Row[]) => call(person, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers });
  const submit = (person: string, quote: { body: any }) => call(person, 'POST', '/v1/checkouts', {
    marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.body.offers),
    offers: quote.body.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })),
  });
  async function place(person: string, sellers: Row[]) {
    const quote = await preview(person, sellers);
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.unavailable, JSON.stringify(quote.body)).toEqual([]);
    const response = await submit(person, quote);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body.orders[0].sellerOrderId as string;
  }
  const dropExpiryJobs = (id: string) => db.query("DELETE FROM jobs WHERE kind = 'order.retry_expiry' AND payload->>'orderId' = $1", [id]);
  const attemptOf = async (id: string) => (await db.query('SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1 ORDER BY attempt_no DESC', [id])).rows[0].provider_object_id as string;
  const cancelOrder = async (person: string, id: string) =>
    expectStatus(call(person, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: (await orderRow(id)).version }), 200);

  /** Barrier: returns once at least `n` connections of this test database are blocked on a lock. */
  const waitForBlocked = (n: number) => vi.waitFor(async () => {
    const { rows: [row] } = await db.query("SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
    expect(row.blocked).toBeGreaterThanOrEqual(n);
  }, { timeout: 5000, interval: 20 });
  /** The settled outcome of a submit, whether it answered at once or finished in the background. */
  async function settled(person: string, response: { body: any }) {
    await settleAdmissions();
    return expectStatus(call(person, 'GET', `/v1/checkout-intents/${response.body.clientIntentId ?? response.body.error.clientIntentId}`), 200);
  }

  let ghorayeba: string;
  let brownies: string;

  beforeAll(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
    at('2027-01-04T15:00:00.000Z');
    await expectStatus(saveCalendar(P.makerA, { weeklyHours: weekly(), leadMinutes: 120, cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
    await expectStatus(saveCalendar(P.makerB, { weeklyHours: weekly(), leadMinutes: 60, cutoffRule: {} }), 200);
    await setOptions(P.makerA, C.listings.brownies, [cake, mini], 'Brownie cake (dated)');
    await setOptions(P.makerB, C.listings.ghorayeba, [tray, sample], 'Ghorayeba tray (dated)');
    await installPolicy(db, MARKET, sb.clock.now());
    brownies = await publishedVersion(C.listings.brownies);
    ghorayeba = await publishedVersion(C.listings.ghorayeba);
  }, 240_000);

  afterAll(async () => {
    await sb?.app.close();
  });

  // An unused scripted outcome would leak into the next case.
  beforeEach(() => { (sb.fake as unknown as { chargeScript: unknown[] }).chargeScript.length = 0; });

  /**
   * An order of maker B on its 14:00 slot of `date`, released at 17:45Z and accepted at `acceptAt`. Preparation must start by 18:00Z,
   * so replies close at 17:50Z.
   */
  async function acceptedAtCutoff(buyer: string, date: string, acceptAt: string, option = 'tray-12') {
    const slot = await slotAt(C.listings.ghorayeba, date, 1);
    at(`${date}T17:40:00.000Z`);
    const id = await place(buyer, [seller(C.makers.b, slot.id, ghorayeba, option)]);
    at(`${date}T17:45:00.000Z`);
    await drain(sb, { fenced: true });
    expect(await orderRow(id)).toMatchObject({ status: 'maker_pending' });
    at(acceptAt);
    const accepted = await accept(sb, P.makerB, id);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    return { id, slot };
  }

  describe('payment cutoff is the latest preparation start (decision A)', () => {
    it('gives the payment the same end as the maker had to start: no retry runs past it', async () => {
      sb.fake.scriptCharges('fail', 'succeed');
      const { id, slot } = await acceptedAtCutoff(P.buyer1, '2027-01-20', '2027-01-20T17:49:00.000Z');
      expect((await orderRow(id)).retry_deadline_at).toEqual(new Date('2027-01-20T18:00:00Z')); // fixed at release, never later than the cutoff
      at('2027-01-20T17:57:00.000Z'); // the payment worker runs late, three minutes before preparation must start
      await drain(sb);
      expect((await orderRow(id)).retry_deadline_at).toEqual(new Date('2027-01-20T18:00:00Z')); // the retry window is capped there
      expect(await orderRow(id)).toMatchObject({ status: 'accepted', payment_status: 'definite_failure' });
      expect(charges()).toBe(1);
      // The retry would arrive at 18:04, four minutes after the maker had to start. It must not confirm the order.
      at('2027-01-20T18:04:00.000Z');
      const retry = await call(P.buyer1, 'POST', `/v1/orders/${id}/payment-retry`, {});
      expect(retry.status, JSON.stringify(retry.body)).toBe(410);
      expect(retry.body.error.code).toBe('retry_window_expired');
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'canceled', cancel_reason: 'payment_retry_expired' });
      expect(await holdsOf(id)).toEqual([expect.objectContaining({ state: 'released' })]);
      expect(await slotRow(slot.id)).toMatchObject({ held: 0, committed: 0 });
      expect(charges()).toBe(1);
    });

    it('returns a charge that was still processing when the slot ended, once, and keeps the slot free', async () => {
      sb.fake.scriptCharges('processing');
      const { id, slot } = await acceptedAtCutoff(P.buyer2, '2027-01-21', '2027-01-21T17:49:00.000Z');
      await drain(sb);
      expect(await orderRow(id)).toMatchObject({ status: 'accepted', payment_status: 'processing' });
      at('2027-01-21T18:00:00.000Z'); // the cutoff: the order closes and the work is released
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'canceled', cancel_reason: 'payment_retry_expired' });
      expect(await slotRow(slot.id)).toMatchObject({ held: 0, committed: 0 });
      const pi = await attemptOf(id);
      const before = refunds();
      at('2027-01-22T18:00:00.000Z'); // a day after the slot ended
      sb.fake.settleCharge(pi, 'succeeded');
      await deliverEvent(sb, 'charge.updated', pi);
      await drain(sb);
      await deliverEvent(sb, 'charge.updated', pi);
      await drain(sb);
      expect(await orderRow(id)).toMatchObject({ status: 'canceled' });
      expect(await slotRow(slot.id)).toMatchObject({ held: 0, committed: 0 });
      expect(await holdsOf(id)).toEqual([expect.objectContaining({ state: 'released' })]);
      expect(refunds() - before).toBe(1);
    });

    it('sends no new charge when the payment worker runs a day late', async () => {
      const { id, slot } = await acceptedAtCutoff(P.buyer1, '2027-01-22', '2027-01-22T17:49:00.000Z');
      await dropExpiryJobs(id); // leave only the dispatch to decide
      const before = charges();
      at('2027-01-23T17:50:00.000Z');
      await drain(sb);
      expect(charges()).toBe(before);
      expect(await orderRow(id)).toMatchObject({ status: 'canceled' });
      expect(await holdsOf(id)).toEqual([expect.objectContaining({ state: 'released' })]);
      expect(await slotRow(slot.id)).toMatchObject({ held: 0, committed: 0 });
    });

    it('treats the cutoff instant itself as closed and the millisecond before it as open', async () => {
      const open = await acceptedAtCutoff(P.buyer1, '2027-01-25', '2027-01-25T17:49:00.000Z');
      const sent = charges();
      at('2027-01-25T17:59:59.999Z');
      await drain(sb);
      expect(charges()).toBe(sent + 1);
      expect(await orderRow(open.id)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded' });
      expect(await slotRow(open.slot.id)).toMatchObject({ held: 0, committed: 2 });

      const closed = await acceptedAtCutoff(P.buyer2, '2027-01-26', '2027-01-26T17:49:00.000Z');
      await dropExpiryJobs(closed.id);
      const before = charges();
      at('2027-01-26T18:00:00.000Z');
      await drain(sb);
      expect(charges()).toBe(before);
      expect(await orderRow(closed.id)).toMatchObject({ status: 'canceled' });
      expect(await slotRow(closed.slot.id)).toMatchObject({ held: 0, committed: 0 });
    });

    it.each([['a declined card', 'fail', '2027-01-28'], ['a bank step', 'requires_action', '2027-01-29']] as const)(
      'keeps the ordinary five-minute retry window after %s, well before the cutoff', async (_what, script, date) => {
        sb.fake.scriptCharges(script);
        const { id, slot } = await acceptedAtCutoff(P.buyer2, date, `${date}T17:46:00.000Z`);
        await drain(sb);
        expect((await orderRow(id)).retry_deadline_at).toEqual(new Date(`${date}T17:51:00Z`)); // not the 18:00 cutoff
        at(`${date}T17:51:00.000Z`);
        await drain(sb, { fenced: true });
        expect(await orderRow(id)).toMatchObject({ status: 'canceled', cancel_reason: 'payment_retry_expired' });
        expect(await slotRow(slot.id)).toMatchObject({ held: 0, committed: 0 });
      });

    it('lets a capture racing the cutoff on two connections end in one outcome: returned once, slot free', async () => {
      sb.fake.scriptCharges('processing');
      const { id, slot } = await acceptedAtCutoff(P.buyer1, '2027-01-27', '2027-01-27T17:49:00.000Z');
      await drain(sb);
      const pi = await attemptOf(id);
      sb.fake.settleCharge(pi, 'succeeded');
      at('2027-01-27T17:59:59.000Z');
      await deliverEvent(sb, 'charge.updated', pi);
      const before = refunds();
      const holder = await db.connect();
      let work: Promise<unknown> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [id]);
        const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        work = drain(sb);
        void work.catch(() => undefined);
        await vi.waitFor(async () => {
          const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
          expect(n).toBeGreaterThan(0);
        }, { timeout: 3500, interval: 25 });
        at('2027-01-27T18:00:00.000Z'); // the clock passes the cutoff while the capture waits for the lock
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      await work;
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'canceled' });
      expect(await slotRow(slot.id)).toMatchObject({ held: 0, committed: 0 });
      expect(refunds() - before).toBe(1);
    });
  });

  describe('the maker replies within two elapsed hours, and at the latest ten minutes before preparation must start', () => {
    /** A request of maker B for its 14:00 slot of `date`, released by the worker exactly at `releaseAt`. */
    async function releasedAt(date: string, releaseAt: string) {
      const slot = await slotAt(C.listings.ghorayeba, date, 1);
      at(new Date(Date.parse(releaseAt) - 5 * 60_000).toISOString());
      const id = await place(P.buyer1, [seller(C.makers.b, slot.id, ghorayeba, 'sample')]);
      at(releaseAt);
      await drain(sb, { fenced: true });
      return id;
    }

    // Both releases are on a Sunday night, when maker B is closed: hours, closures and the clock change do not enter into it.
    it.each([
      ['spring forward', '2027-03-16', '2027-03-14T06:30:00.000Z', '2027-03-14T08:30:00.000Z'], // 01:30 EST; two hours later the clock reads 04:30
      ['fall back', '2027-11-09', '2027-11-07T05:30:00.000Z', '2027-11-07T07:30:00.000Z'], // 01:30 EDT; two hours later the clock reads 02:30
    ] as const)('counts two elapsed hours across %s, and the request then expires', async (_change, date, releaseAt, deadline) => {
      const id = await releasedAt(date, releaseAt);
      expect((await orderRow(id)).response_deadline_at).toEqual(new Date(deadline));
      at(new Date(Date.parse(deadline) - 1).toISOString());
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'maker_pending' });
      at(deadline);
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'expired' });
    });

    it('closes replies ten minutes before preparation must start, and payment only at the start itself', async () => {
      const slot = await slotAt(C.listings.ghorayeba, '2027-03-04', 1);
      at('2027-03-04T17:30:00.000Z');
      const id = await place(P.buyer1, [seller(C.makers.b, slot.id, ghorayeba, 'sample')]);
      at('2027-03-04T17:35:00.000Z');
      await drain(sb, { fenced: true });
      // Two hours would run to 19:35. Preparation must start by 18:00, so replies close at 17:50 and payment at 18:00.
      expect(await orderRow(id)).toMatchObject({ response_deadline_at: new Date('2027-03-04T17:50:00Z'), retry_deadline_at: new Date('2027-03-04T18:00:00Z') });
      expect((await db.query('SELECT snapshot FROM order_schedule_terms WHERE seller_order_id = $1', [id])).rows[0].snapshot)
        .toMatchObject({ manualResponseMs: 7_200_000, replyCloseMarginMs: 600_000, paymentCutoffAt: '2027-03-04T18:00:00.000Z' });
      at('2027-03-04T17:49:59.999Z');
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'maker_pending' });
      at('2027-03-04T17:50:00.000Z');
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'expired' });
    });

    it('offers and admits a slot only while the buffer leaves the maker some time to reply', async () => {
      const slot = await slotAt(C.listings.ghorayeba, '2027-03-05', 1);
      const codeAt = async (iso: string) => {
        at(iso);
        return (await expectStatus(preview(P.buyer1, [seller(C.makers.b, slot.id, ghorayeba, 'sample')]), 200)).unavailable[0]?.code;
      };
      // Replies close at 17:50. A request made at 17:45 would reach the maker exactly then; one made a millisecond earlier leaves one.
      expect(await codeAt('2027-03-05T17:45:00.000Z')).toBe('preparation_window_closed');
      expect(await codeAt('2027-03-05T17:44:59.999Z')).toBeUndefined();
      const id = await place(P.buyer1, [seller(C.makers.b, slot.id, ghorayeba, 'sample')]);
      at('2027-03-05T17:49:59.999Z');
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'maker_pending', response_deadline_at: new Date('2027-03-05T17:50:00Z') });
      await cancelOrder(P.buyer1, id);

      const other = await slotAt(C.listings.ghorayeba, '2027-03-12', 1);
      at('2027-03-12T17:44:59.999Z');
      const quote = await preview(P.buyer1, [seller(C.makers.b, other.id, ghorayeba, 'sample')]);
      expect(quote.body.unavailable).toEqual([]);
      at('2027-03-12T17:45:00.000Z');
      const late = await submit(P.buyer1, quote);
      expect(late.status, JSON.stringify(late.body)).toBe(409);
      expect(late.body.error.rejected[0]).toMatchObject({ makerId: C.makers.b, code: 'preparation_window_closed' });
    });

    it('closes a request the worker releases once replies have closed: unseen, uncharged and with its hold given back', async () => {
      const slot = await slotAt(C.listings.ghorayeba, '2027-02-04', 1);
      const before = charges();
      at('2027-02-04T17:40:00.000Z');
      const id = await place(P.buyer1, [seller(C.makers.b, slot.id, ghorayeba, 'tray-12')]);
      expect(await slotRow(slot.id)).toMatchObject({ held: 2 });
      at('2027-02-04T17:50:00.000Z'); // the buffer ended at 17:45, but the worker runs ten minutes before preparation must start
      await drain(sb, { fenced: true });
      expect(await orderRow(id)).toMatchObject({ status: 'expired', cancel_reason: 'preparation_window_closed', response_deadline_at: null });
      expect(await slotRow(slot.id)).toMatchObject({ held: 0, committed: 0 });
      expect((await call(P.makerB, 'GET', `/v1/orders/${id}`)).status).toBe(404);
      expect(charges()).toBe(before);
    });
  });

  describe('capture needs the live hold to match the order (finding 6)', () => {
    it('returns the money when the hold was released before the capture, and when the order has no schedule record', async () => {
      for (const [index, how] of (['released hold', 'missing schedule record'] as const).entries()) {
        sb.fake.scriptCharges('processing');
        const date = ['2027-03-02', '2027-03-03'][index];
        const { id, slot } = await acceptedAtCutoff(index ? P.buyer1 : P.buyer2, date, `${date}T17:49:00.000Z`);
        await drain(sb);
        expect(await slotRow(slot.id)).toMatchObject({ held: 2, committed: 0 });
        if (how === 'released hold') {
          await withTx(db, (tx) => releaseSlotHolds(tx, { sellerOrderId: id, now: sb.clock.now() })); // what a later amendment ticket will do
        } else {
          await db.query('ALTER TABLE order_schedule_terms DISABLE TRIGGER order_schedule_terms_append_only');
          await db.query('DELETE FROM order_schedule_terms WHERE seller_order_id = $1', [id]);
          await db.query('ALTER TABLE order_schedule_terms ENABLE TRIGGER order_schedule_terms_append_only');
        }
        const pi = await attemptOf(id);
        const before = refunds();
        sb.fake.settleCharge(pi, 'succeeded');
        await deliverEvent(sb, 'charge.updated', pi);
        await drain(sb);
        expect(await orderRow(id), how).toMatchObject({ status: 'canceled' });
        expect((await orderRow(id)).confirmed_at, how).toBeNull();
        expect(refunds() - before, how).toBe(1);
        expect((await slotRow(slot.id)).committed, how).toBe(0);
      }
    });
  });

  describe('a slot the calendar no longer offers (finding 3)', () => {
    it('refuses a closed date for any variant, even one that needs no work units, and names it as closed rather than full', async () => {
      const kept = await slotAt(C.listings.ghorayeba, '2027-02-01', 1);
      const gone = await slotAt(C.listings.ghorayeba, '2027-02-02', 1);
      at('2027-01-25T15:00:00.000Z');
      // An order that takes no work still refers to its slot, so closing the date keeps the slot (at limit 0).
      const taken = await place(P.buyer1, [seller(C.makers.b, kept.id, ghorayeba, 'sample')]);
      expect(await holdsOf(taken)).toEqual([]);
      const version = (await call(P.makerB, 'GET', '/v1/maker/calendar')).body.version;
      await expectStatus(call(P.makerB, 'PUT', '/v1/maker/calendar', { expectedVersion: version, zone: ZONE, blackouts: ['2027-02-01', '2027-02-02'] }), 200);
      expect(await slotRow(kept.id)).toMatchObject({ limit_units: 0 });
      expect((await db.query('SELECT 1 FROM capacity_slots WHERE id = $1', [gone.id])).rowCount).toBe(0);

      const code = async (slotId: string, optionKey: string) => (await expectStatus(preview(P.buyer2, [seller(C.makers.b, slotId, ghorayeba, optionKey)]), 200)).unavailable[0]?.code;
      expect(await code(kept.id, 'sample')).toBe('slot_closed'); // the free variant used to be sold on a closed date
      expect(await code(kept.id, 'tray-12')).toBe('slot_closed'); // and a full-looking closed slot is not "full"
      expect(await code(gone.id, 'sample')).toBe('slot_unavailable');
      // The same holds at submit: an offer previewed while the date was open cannot be admitted once it is closed.
      await cancelOrder(P.buyer1, taken);
    });

    it('does not admit an order previewed before the date was closed', async () => {
      const slot = await slotAt(C.listings.ghorayeba, '2027-02-03', 1);
      at('2027-01-25T15:00:00.000Z');
      const quote = await preview(P.buyer2, [seller(C.makers.b, slot.id, ghorayeba, 'sample')]);
      expect(quote.body.unavailable).toEqual([]);
      const version = (await call(P.makerB, 'GET', '/v1/maker/calendar')).body.version;
      await expectStatus(call(P.makerB, 'PUT', '/v1/maker/calendar', { expectedVersion: version, zone: ZONE, blackouts: ['2027-02-01', '2027-02-02', '2027-02-03'] }), 200);
      const response = await submit(P.buyer2, quote);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.error.rejected[0]).toMatchObject({ makerId: C.makers.b, code: 'slot_unavailable' });
      expect((await db.query("SELECT count(*)::int AS n FROM seller_orders WHERE customer_id = $1 AND order_type = 'preorder' AND status = 'held'", [P.buyer2])).rows[0].n).toBe(0);
    });
  });

  describe('the loser of a race gets somewhere to go (findings 8 and 9)', () => {
    it('offers the same alternatives as the slots read and discloses no work units of the full slot', async () => {
      at('2027-01-04T15:00:00.000Z');
      const slot = await slotAt(C.listings.brownies, '2027-02-16', 0); // 09:00-13:00, six work units
      const wantsAll = (person: string) => preview(person, [seller(C.makers.a, slot.id, brownies, 'cake-8in', 2)]);
      const [a, b] = await Promise.all([wantsAll(P.buyer1), wantsAll(P.buyer2)]);
      const [x, y] = await Promise.all([submit(P.buyer1, a), submit(P.buyer2, b)]);
      expect([x.status, y.status].sort()).toEqual([201, 409]);
      const loser = x.status === 409 ? x : y;
      const rejected = loser.body.error.rejected[0];
      expect(rejected).toMatchObject({ code: 'slot_full', slotId: slot.id, prompt: { code: 'choose_another_time', en: 'Choose another time', ar: 'اختر وقتًا آخر' } });
      expect(JSON.stringify(loser.body)).not.toContain('"remaining"');
      expect(rejected.alternatives.length).toBeGreaterThan(0);
      expect(rejected.alternatives.length).toBeLessThanOrEqual(5);
      for (const alternative of rejected.alternatives) {
        expect(alternative.id).not.toBe(slot.id);
        expect(alternative).toMatchObject({ date: expect.stringMatching(/^2027-/), startsAt: expect.any(String), available: expect.any(Number), options: expect.any(Array) });
        const row = await slotRow(alternative.id);
        expect(row.limit_units - row.held - row.committed).toBeGreaterThanOrEqual(6); // the whole order must fit
      }
      expect(JSON.stringify(loser.body)).not.toContain('remainingUnits'); // exact work units stay out of the answer
      // The intent keeps the same answer and nothing raw.
      const intent = await expectStatus(call(x.status === 409 ? P.buyer1 : P.buyer2, 'GET', `/v1/checkout-intents/${loser.body.error.clientIntentId}`), 200);
      expect(intent.rejected[0].alternatives).toEqual(rejected.alternatives);
      expect(JSON.stringify(intent)).not.toContain('"remaining"');
      // A fresh preview of the full slot says the same, with the same alternatives.
      const again = await expectStatus(wantsAll(x.status === 409 ? P.buyer2 : P.buyer1), 200);
      expect(again.unavailable[0]).toMatchObject({ code: 'slot_full', slotId: slot.id, alternatives: rejected.alternatives });
      expect(JSON.stringify(again)).not.toContain('"remaining"');
      const winner = x.status === 201 ? { p: P.buyer1, r: x } : { p: P.buyer2, r: y };
      await cancelOrder(winner.p, winner.r.body.orders[0].sellerOrderId);
    });

    it('leaves out an alternative whose reply window has already closed', async () => {
      const morning = await slotAt(C.listings.ghorayeba, '2027-02-25', 0); // 09:00 (14:00Z): start by 13:00Z, so replies close at 12:50Z
      const afternoon = await slotAt(C.listings.ghorayeba, '2027-02-25', 1);
      at('2027-02-25T12:46:00.000Z');
      const winner = await place(P.buyer1, [seller(C.makers.b, afternoon.id, ghorayeba, 'tray-12', 2)]);
      const read = await expectStatus(call(P.buyer2, 'GET', `/v1/listings/${C.listings.ghorayeba}/slots?date=2027-02-25&option=tray-12`), 200);
      expect(read.slots.map((s: Row) => s.id)).toEqual([morning.id]); // the public read still lists it
      const { unavailable } = await expectStatus(preview(P.buyer2, [seller(C.makers.b, afternoon.id, ghorayeba, 'tray-12')]), 200);
      expect(unavailable[0]).toMatchObject({ code: 'slot_full' });
      expect(unavailable[0].alternatives.length).toBeGreaterThan(0);
      expect(unavailable[0].alternatives.map((s: Row) => s.id)).not.toContain(morning.id);
      await cancelOrder(P.buyer1, winner);
    });

    it('does not deadlock with a calendar save while a losing submit looks for alternatives', async () => {
      const slot = await slotAt(C.listings.ghorayeba, '2027-02-23', 1); // 14:00-18:00, four work units
      at('2027-01-04T15:00:00.000Z');
      const losing = await preview(P.buyer2, [seller(C.makers.b, slot.id, ghorayeba, 'tray-12')]);
      expect(losing.body.unavailable).toEqual([]);
      const winner = await place(P.buyer1, [seller(C.makers.b, slot.id, ghorayeba, 'tray-12', 2)]); // takes all four
      const version = (await call(P.makerB, 'GET', '/v1/maker/calendar')).body.version;

      const holder = await db.connect();
      let submitted: ReturnType<typeof submit>;
      let saved: ReturnType<typeof call>;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM capacity_slots WHERE id = $1 FOR UPDATE', [slot.id]);
        submitted = submit(P.buyer2, losing);
        await waitForBlocked(1); // the losing submit waits for the slot
        saved = call(P.makerB, 'PUT', '/v1/maker/calendar', { expectedVersion: version, zone: ZONE, leadMinutes: 60 });
        await waitForBlocked(2); // and the calendar save, which locks every future slot, waits as well
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      const save = await saved;
      expect(save.status, JSON.stringify(save.body)).toBe(200);
      const intent = await settled(P.buyer2, await submitted);
      expect(intent.orders).toEqual([]);
      expect(intent.rejected[0]).toMatchObject({ code: 'slot_full', slotId: slot.id });
      expect(intent.rejected[0].alternatives.length).toBeGreaterThan(0);
      await cancelOrder(P.buyer1, winner);
    });
  });

  describe('unpaid preorders are limited per customer (decision B)', () => {
    const free = async (buyer: string, date: string, option = 'sample') => {
      const slot = await slotAt(C.listings.ghorayeba, date, 1);
      return { slot, quote: await preview(buyer, [seller(C.makers.b, slot.id, ghorayeba, option)]) };
    };
    const tryPlace = async (buyer: string, date: string) => {
      const { quote } = await free(buyer, date);
      expect(quote.body.unavailable).toEqual([]);
      return submit(buyer, quote);
    };

    it('admits one of two simultaneous submits by a customer with one place left, and says which limit was hit', async () => {
      at('2027-01-04T15:00:00.000Z');
      const [qa, qb] = await Promise.all([free(P.buyer2, '2027-02-08'), free(P.buyer2, '2027-02-09')]);
      const [x, y] = await Promise.all([submit(P.buyer2, qa.quote), submit(P.buyer2, qb.quote)]);
      expect([x.status, y.status].sort(), JSON.stringify([x.body, y.body])).toEqual([201, 409]);
      const loser = x.status === 409 ? x : y;
      expect(loser.body.error.rejected[0]).toMatchObject({ makerId: C.makers.b, code: 'unpaid_limit_reached', scope: 'maker' });
      expect((await db.query("SELECT count(*)::int AS n FROM seller_orders WHERE customer_id = $1 AND status = 'held'", [P.buyer2])).rows[0].n).toBe(1);
      const winner = x.status === 201 ? x : y;
      await cancelOrder(P.buyer2, winner.body.orders[0].sellerOrderId); // leave the customer with no unpaid order
    });

    it.each([['paying', '2027-02-10', '2027-03-08'], ['being declined', '2027-02-11', '2027-03-09'], ['being cancelled', '2027-02-12', '2027-03-10'],
      ['expiring', '2027-02-15', '2027-03-11']] as const)('frees the place when the order stops being unpaid by %s', async (how, date, nextDate) => {
        at('2027-01-04T15:00:00.000Z');
        const first = await tryPlace(P.buyer2, date);
        expect(first.status, JSON.stringify(first.body)).toBe(201);
        const id = first.body.orders[0].sellerOrderId as string;
        // One place with this maker: a second order is refused while the first is unpaid.
        const refused = await tryPlace(P.buyer2, '2027-02-16'); // an identical basket within 30 minutes would be a repeat; use another date below
        expect(refused.status).toBe(409);
        expect(refused.body.error.rejected[0]).toMatchObject({ code: 'unpaid_limit_reached', scope: 'maker' });

        at('2027-01-04T15:06:00.000Z');
        await drain(sb, { fenced: true }); // release to the maker
        const view = await expectStatus(call(P.makerB, 'GET', `/v1/orders/${id}`), 200);
        if (how === 'paying') {
          const accepted = await call(P.makerB, 'POST', `/v1/orders/${id}/accept`, { expectedVersion: view.version });
          expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
          await drain(sb);
          expect(await orderRow(id)).toMatchObject({ status: 'confirmed' });
        } else if (how === 'being declined') {
          await expectStatus(call(P.makerB, 'POST', `/v1/orders/${id}/decline`, { expectedVersion: view.version, reason: 'Too busy' }), 200);
        } else if (how === 'being cancelled') {
          await cancelOrder(P.buyer2, id);
        } else {
          at('2027-01-04T17:06:00.000Z'); // past the two hours that began at 10:05
          await drain(sb, { fenced: true });
          expect(await orderRow(id)).toMatchObject({ status: 'expired' });
        }
        const next = await tryPlace(P.buyer2, nextDate);
        expect(next.status, JSON.stringify(next.body)).toBe(201);
        await cancelOrder(P.buyer2, next.body.orders[0].sellerOrderId);
      });

    it('limits the total as well as the count with one maker, under a later policy version', async () => {
      at('2027-01-04T15:08:00.000Z');
      await installPolicy(db, MARKET, sb.clock.now(), { max_unpaid_total: 3, max_unpaid_per_maker: 2 });
      // Buyer 1 starts clean: one with maker A, one with maker B, one more with A. A fourth is over the total of three.
      const placeA = async (date: string, index: number, option: string) => {
        const slot = await slotAt(C.listings.brownies, date, index);
        const quote = await preview(P.buyer1, [seller(C.makers.a, slot.id, brownies, option)]);
        expect(quote.body.unavailable, JSON.stringify(quote.body)).toEqual([]);
        return submit(P.buyer1, quote);
      };
      const one = await placeA('2027-02-17', 0, 'cake-mini');
      expect(one.status, JSON.stringify(one.body)).toBe(201);
      const two = await tryPlace(P.buyer1, '2027-02-11');
      expect(two.status, JSON.stringify(two.body)).toBe(201);
      const three = await placeA('2027-02-18', 0, 'cake-mini');
      expect(three.status, JSON.stringify(three.body)).toBe(201);
      const fourth = await tryPlace(P.buyer1, '2027-02-12');
      expect(fourth.status).toBe(409);
      expect(fourth.body.error.rejected[0]).toMatchObject({ code: 'unpaid_limit_reached', scope: 'total' });
      // Maker A's own limit is two, reached by orders one and three.
      const fifth = await placeA('2027-02-19', 0, 'cake-mini');
      expect(fifth.status).toBe(409);
      expect(fifth.body.error.rejected[0]).toMatchObject({ code: 'unpaid_limit_reached' });
    });

    it('counts one submit before the other when both are in flight at once, with nothing else making them queue', async () => {
      at('2027-01-04T15:09:00.000Z');
      await installPolicy(db, MARKET, sb.clock.now(), { max_unpaid_total: 1, max_unpaid_per_maker: 1 });
      // Two makers, two listings, two slots: only the customer is shared, so only the customer's own lock can order these two.
      const slotA = await slotAt(C.listings.brownies, '2027-02-24', 0);
      const slotB = await slotAt(C.listings.ghorayeba, '2027-02-24', 1);
      const quoteA = await preview(P.buyer2, [seller(C.makers.a, slotA.id, brownies, 'cake-mini')]);
      const quoteB = await preview(P.buyer2, [seller(C.makers.b, slotB.id, ghorayeba, 'sample')]);
      expect([quoteA.body.unavailable, quoteB.body.unavailable]).toEqual([[], []]);

      // Reads of orders go on, but no order can be written until both submits have got as far as they can. Without the customer's
      // lock both would have counted zero unpaid orders by then.
      const holder = await db.connect();
      let submits: Promise<{ status: number; body: any }[]>;
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE seller_orders IN SHARE MODE');
        submits = Promise.all([submit(P.buyer2, quoteA), submit(P.buyer2, quoteB)]);
        await waitForBlocked(2);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      const intents = [];
      for (const response of await submits) intents.push(await settled(P.buyer2, response));
      const { rows } = await db.query("SELECT id FROM seller_orders WHERE customer_id = $1 AND order_type = 'preorder' AND status IN ('held', 'maker_pending', 'accepted')", [P.buyer2]);
      expect(rows).toHaveLength(1);
      expect(intents.flatMap((intent) => intent.rejected)).toEqual([expect.objectContaining({ code: 'unpaid_limit_reached', scope: 'total' })]);
      await cancelOrder(P.buyer2, rows[0].id);
    });
  });

  describe('rules that had no test (finding 7)', () => {
    it('reports a changed cutoff on an unchanged slot as a schedule change, even at the same total', async () => {
      const slot = await slotAt(C.listings.brownies, '2027-02-22', 0);
      at('2027-01-04T15:00:00.000Z');
      const quote = await preview(P.buyer2, [seller(C.makers.a, slot.id, brownies, 'cake-mini')]);
      expect(quote.body.unavailable).toEqual([]);
      const before = quote.body.offers[0];
      const version = (await call(P.makerA, 'GET', '/v1/maker/calendar')).body.version;
      await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: version, zone: ZONE, cutoffRule: { daysBefore: 2, localTime: '12:00' } }), 200);
      const response = await submit(P.buyer2, quote);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      const rejected = response.body.error.rejected[0];
      expect(rejected).toMatchObject({ code: 'offer_changed', previousTotalMinor: before.totalMinor });
      expect(rejected.offer.totalMinor).toBe(before.totalMinor);
      expect(rejected.changes).toEqual([expect.objectContaining({ kind: 'schedule' })]);
      expect(rejected.changes[0].before.cutoffAt).not.toBe(rejected.changes[0].after.cutoffAt);
      expect(rejected.offer.slotTerms).not.toBe(before.slotTerms);
      await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: version + 1, zone: ZONE, cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
    });

    it('binds the cutoff, the window and the policy version into the slot terms', () => {
      const calendar = { id: 'c', marketId: 'm', version: 1, zone: ZONE, weeklyHours: {}, dateOverrides: [], blackouts: [], leadMinutes: 60, cutoffRule: { daysBefore: 1, localTime: '20:00' } } as any;
      const slot = { startsAt: new Date('2027-02-22T14:00:00Z'), endsAt: new Date('2027-02-22T18:00:00Z') };
      const base = slotTermsOf(calendar, slot, 'v1');
      expect(slotTermsOf(calendar, slot, 'v1')).toBe(base);
      expect(slotTermsOf({ ...calendar, cutoffRule: { daysBefore: 2, localTime: '12:00' } }, slot, 'v1')).not.toBe(base);
      expect(slotTermsOf({ ...calendar, cutoffRule: {} }, slot, 'v1')).not.toBe(base);
      expect(slotTermsOf({ ...calendar, leadMinutes: 600 }, slot, 'v1')).toBe(base); // lead time is the maker's own, not a buyer's term
      expect(slotTermsOf(calendar, { ...slot, endsAt: new Date('2027-02-22T19:00:00Z') }, 'v1')).not.toBe(base);
      expect(slotTermsOf(calendar, slot, 'v2')).not.toBe(base);
      const terms = { marketId: 'm', makerId: 'x', currency: 'USD', pricingPolicyVersion: 'p', pickupContextRevision: 1, pickup: { method: 'pickup', locality: 'L' },
        lines: [], netProductMinor: 0, serviceFeeMinor: 0, deliveryMinor: 0, taxMinor: 0, totalMinor: 0 } as any;
      const schedule = (slotId: string) => ({ slotId, startsAt: 'a', endsAt: 'b', zone: ZONE, cutoffAt: null, policyVersion: 'v1' });
      expect(termChanges({ ...terms, kind: 'preorder', slotId: 's1', slotTerms: 't', schedule: schedule('s1') },
        { ...terms, kind: 'preorder', slotId: 's2', slotTerms: 't', schedule: schedule('s2') })).toEqual([expect.objectContaining({ kind: 'schedule' })]);
      expect(termChanges({ ...terms, kind: 'preorder', slotId: 's1', slotTerms: 't', schedule: schedule('s1') },
        { ...terms, kind: 'preorder', slotId: 's1', slotTerms: 'u', schedule: schedule('s1') })).toEqual([expect.objectContaining({ kind: 'schedule' })]);
      expect(termChanges({ ...terms, kind: 'preorder', slotId: 's1', slotTerms: 't', schedule: schedule('s1') },
        { ...terms, kind: 'preorder', slotId: 's1', slotTerms: 't', schedule: schedule('s1') })).toEqual([]);
    });

    it('refuses a pickup-only variant for delivery and an unknown one for any method', async () => {
      await expect(pickOption(db, brownies, 'cake-mini', 'delivery')).rejects.toMatchObject({ code: 'option_unavailable' });
      await expect(pickOption(db, brownies, 'cake-mini', 'pickup')).resolves.toMatchObject({ optionKey: 'cake-mini' });
      await expect(pickOption(db, brownies, 'cake-8in', 'delivery')).resolves.toMatchObject({ optionKey: 'cake-8in' });
      await expect(pickOption(db, brownies, 'nope', 'pickup')).rejects.toMatchObject({ code: 'option_unavailable' });
    });

    it('rejects, at submit, a request whose preparation window closed after the preview', async () => {
      const slot = await slotAt(C.listings.ghorayeba, '2027-01-05', 1);
      at('2027-01-04T15:00:00.000Z'); // Monday 10:00; the 14:00 slot of Tuesday starts 28 hours ahead
      const quote = await preview(P.buyer2, [seller(C.makers.b, slot.id, ghorayeba, 'sample')]);
      expect(quote.body.unavailable).toEqual([]);
      const version = (await call(P.makerB, 'GET', '/v1/maker/calendar')).body.version;
      // 28 hours of lead time: the slot is still orderable (it starts exactly 28 hours ahead), but preparation had to start before the
      // five-minute buffer can end, so nobody could answer in time.
      await expectStatus(call(P.makerB, 'PUT', '/v1/maker/calendar', { expectedVersion: version, zone: ZONE, leadMinutes: 28 * 60 }), 200);
      const response = await submit(P.buyer2, quote);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.error.rejected[0]).toMatchObject({ makerId: C.makers.b, code: 'preparation_window_closed' });
      await expectStatus(call(P.makerB, 'PUT', '/v1/maker/calendar', { expectedVersion: version + 1, zone: ZONE, leadMinutes: 60 }), 200);
    });

    it('requires a stock item on a ready order line and allows none on a dated one', async () => {
      at('2027-01-04T15:00:00.000Z');
      const ready = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
      const copy = `INSERT INTO item_snapshots (id, seller_order_id, listing_id, listing_version_id, stock_item_id, title, quantity, unit_price_minor, gross_minor,
          discount_minor, net_minor, service_fee_minor, commission_minor, ingredients, allergens_declared, cross_contact)
        SELECT gen_random_uuid(), seller_order_id, listing_id, listing_version_id, NULL, title, quantity, unit_price_minor, gross_minor,
          discount_minor, net_minor, service_fee_minor, commission_minor, ingredients, allergens_declared, cross_contact
        FROM item_snapshots WHERE seller_order_id = $1`;
      await expect(db.query(copy, [ready])).rejects.toThrow(/ready order line must name its stock item/);
      const dated = (await db.query("SELECT seller_order_id FROM item_snapshots i JOIN seller_orders o ON o.id = i.seller_order_id WHERE o.order_type = 'preorder' LIMIT 1")).rows[0];
      expect(dated).toBeDefined();
    });
  });

  // Last, because a policy version must start after the one before it, so no earlier version can follow this one.
  it('takes the reply time and its margin from the policy in force when the order was admitted', async () => {
    const slot = await slotAt(C.listings.ghorayeba, '2027-12-07', 1); // Tuesday 14:00; preparation must start by 13:00 (18:00Z)
    at('2027-12-01T00:00:00.000Z');
    const version = await installPolicy(db, MARKET, sb.clock.now(), { manual_response_minutes: 30, reply_close_margin_minutes: 45 });
    const requestAt = async (iso: string) => {
      at(iso);
      const id = await place(P.buyer2, [seller(C.makers.b, slot.id, ghorayeba, 'sample')]);
      sb.clock.advance(5 * 60_000);
      await drain(sb, { fenced: true });
      const deadline = (await orderRow(id)).response_deadline_at;
      expect((await db.query('SELECT policy_version FROM order_schedule_terms WHERE seller_order_id = $1', [id])).rows[0].policy_version).toBe(version);
      await cancelOrder(P.buyer2, id);
      return deadline;
    };
    expect(await requestAt('2027-12-01T14:55:00.000Z')).toEqual(new Date('2027-12-01T15:30:00Z')); // thirty minutes from 15:00
    expect(await requestAt('2027-12-07T16:50:00.000Z')).toEqual(new Date('2027-12-07T17:15:00Z')); // forty-five minutes before 18:00
  });
});

describe('P03-03 without a preorder policy (finding 4)', () => {
  let sb: Sandbox;
  afterAll(async () => { await sb?.app.close(); });

  it('refuses a preorder at preview and leaves public slot reads alone', async () => {
    ({ sb } = await freshWorld());
    const db = sb.deps.pool;
    const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) => api(sb, person, method, url, body);
    await setupPayment(sb, P.buyer1);
    sb.clock.set('2027-01-04T15:00:00.000Z');
    const calendar = await call(P.makerB, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, zone: ZONE, weeklyHours: weekly(), leadMinutes: 60 });
    expect(calendar.status).toBe(200);
    const revised = await call(P.makerB, 'PUT', `/v1/listings/${C.listings.ghorayeba}`, { title: 'Ghorayeba tray (dated)' });
    await call(P.makerB, 'PUT', `/v1/listings/${C.listings.ghorayeba}/options`, { expectedVersion: revised.body.version, options: [tray] });
    await call(P.makerB, 'POST', `/v1/listings/${C.listings.ghorayeba}/publish`, {});
    const version = (await db.query('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', [C.listings.ghorayeba])).rows[0].id;

    const slots = await call(P.buyer1, 'GET', `/v1/listings/${C.listings.ghorayeba}/slots?date=2027-01-05`);
    expect(slots.status).toBe(200);
    expect(slots.body.slots).toHaveLength(2); // public reads do not depend on the policy
    const quote = await call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{
      makerId: C.makers.b, kind: 'preorder', slotId: slots.body.slots[1].id, lines: [{ listingVersionId: version, quantity: 1, optionKey: 'tray-12' }] }] });
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    expect(quote.body.offers).toEqual([]);
    expect(quote.body.unavailable).toEqual([{ makerId: C.makers.b, code: 'preorders_unavailable' }]);
    expect((await db.query('SELECT count(*)::int AS n FROM slot_holds')).rows[0].n).toBe(0);

    // A policy for another market is not this market's policy, and one that starts later is not yet in force.
    await installPolicy(db, SANDBOX_IDS.markets.london, sb.clock.now());
    const inForce = await installPolicy(db, MARKET, sb.clock.now(), { effectiveAt: new Date('2027-01-04T16:00:00Z') });
    const still = await call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{
      makerId: C.makers.b, kind: 'preorder', slotId: slots.body.slots[1].id, lines: [{ listingVersionId: version, quantity: 1, optionKey: 'tray-12' }] }] });
    expect(still.body.unavailable[0].code).toBe('preorders_unavailable');
    sb.clock.set('2027-01-04T16:00:00.000Z'); // its start
    const now = await call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{
      makerId: C.makers.b, kind: 'preorder', slotId: slots.body.slots[1].id, lines: [{ listingVersionId: version, quantity: 1, optionKey: 'tray-12' }] }] });
    expect(now.body.unavailable).toEqual([]);
    expect(now.body.offers[0].schedule.policyVersion).toBe(inForce);
  });
});

describe('P03-03 upgrade (migration 034)', () => {
  const migrationsDir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));

  /** The database itself must refuse the statement, for the stated reason (constraint name or trigger message). */
  async function refused(action: Promise<unknown>, by: string): Promise<void> {
    const error = await action.then(() => null, (e: Error & { constraint?: string }) => e);
    expect(error, `expected the database to refuse with ${by}`).not.toBeNull();
    expect(`${error!.constraint ?? ''} ${error!.message}`).toContain(by);
  }

  it('leaves ready orders unchanged, invents no policy, and keeps policies as an append-only chain of versions', async () => {
    const database = await createRunDatabase();
    const pool = createPool(database.url, 25);
    try {
      // The schema as it stood before 034, applied the way the runner applies it, with a paid ready order in it.
      await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
      for (const file of files.filter((f) => f < '034')) {
        const sql = await readFile(path.join(migrationsDir, file), 'utf8');
        await withTx(pool, async (tx) => {
          await tx.query(sql);
          await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
        });
      }
      await withTx(pool, seedPeopleAndMarkets);
      await withTx(pool, seedWorld);
      const sb = await createSandbox({ pool, clock: new FakeClock('2026-12-07T15:00:00.000Z') });
      try {
        await setupPayment(sb, P.buyer1);
        const order = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
        const rows = async () => {
          const all: Record<string, unknown> = {};
          for (const table of ['seller_orders', 'item_snapshots', 'stock_items', 'reservations', 'journals', 'postings', 'payables']) {
            all[table] = (await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY 1`)).rows;
          }
          return all;
        };
        const before = await rows();
        const readBefore = (await api(sb, P.buyer1, 'GET', `/v1/orders/${order}`)).body;

        const applied = await migrate(pool);
        expect(applied).toEqual(files.filter((f) => f >= '034')); // each once, in order
        expect(await migrate(pool)).toEqual([]);
        expect(await rows()).toEqual(before);
        expect((await api(sb, P.buyer1, 'GET', `/v1/orders/${order}`)).body).toStrictEqual(readBefore);
        expect((await pool.query('SELECT count(*)::int AS n FROM preorder_policies')).rows[0].n).toBe(0); // preorders stay off
      } finally {
        await sb.app.close();
      }

      const insert = (over: Row = {}) => {
        const row = {
          market_id: MARKET, version: 1, effective_at: '2027-01-01T00:00:00Z', manual_response_minutes: 120, reply_close_margin_minutes: 10,
          payment_cutoff: 'latest_preparation_start',
          max_unpaid_total: 3, max_unpaid_per_maker: 1, author_id: P.founderA, reason: 'Synthetic fixture', created_at: '2027-01-01T00:00:00Z', ...over,
        };
        const keys = Object.keys(row);
        return pool.query(`INSERT INTO preorder_policies (${keys.join(', ')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(', ')})`, Object.values(row));
      };
      const later = { effective_at: '2027-02-01T00:00:00Z' };
      await insert();
      await refused(insert({ ...later }), 'preorder_policies_version');
      await refused(insert({ ...later, version: 3 }), 'preorder_policies_chain');
      // Each version starts after the one before it, was created no earlier than it, and never starts before it was created.
      await refused(insert({ version: 2 }), 'preorder_policies_order'); // the same start
      await refused(insert({ version: 2, effective_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z' }), 'preorder_policies_order');
      await refused(insert({ ...later, version: 2, created_at: '2026-12-31T23:59:59Z' }), 'preorder_policies_order');
      await refused(insert({ ...later, version: 2, created_at: '2027-02-01T00:00:01Z' }), 'preorder_policies_not_backdated');
      // Every minutes and count setting is bounded.
      for (const [column, values, by] of [
        ['manual_response_minutes', [0, 10_081], 'preorder_policies_response'], ['reply_close_margin_minutes', [-1, 1_441], 'preorder_policies_margin'],
        ['max_unpaid_total', [0, 101], 'preorder_policies_unpaid'], ['max_unpaid_per_maker', [0, 4], 'preorder_policies_unpaid'],
      ] as const) {
        for (const value of values) await refused(insert({ ...later, version: 2, [column]: value }), by);
      }
      await refused(insert({ ...later, version: 2, payment_cutoff: 'whenever' }), 'payment_cutoff');
      await refused(insert({ ...later, version: 2, reason: '  ' }), 'reason');
      await refused(insert({ ...later, version: 2, author_id: null }), 'author_id');
      await refused(pool.query('UPDATE preorder_policies SET manual_response_minutes = 1'), 'append-only');
      await refused(pool.query('DELETE FROM preorder_policies'), 'append-only');
      await insert({ ...later, version: 2, manual_response_minutes: 10_080, reply_close_margin_minutes: 0 });
      expect(await getPreorderPolicy(pool, MARKET, new Date('2027-01-15T00:00:00Z'))).toMatchObject({ version: 'preorder-v1', manualResponseMs: 7_200_000, replyCloseMarginMs: 600_000 });
      expect(await getPreorderPolicy(pool, MARKET, new Date('2027-02-01T00:00:00Z'))).toMatchObject({ version: 'preorder-v2', manualResponseMs: 604_800_000, replyCloseMarginMs: 0 });
      expect(await getPreorderPolicy(pool, MARKET, new Date('2026-12-31T00:00:00Z'))).toBeNull();
    } finally {
      await pool.end();
      await dropRunDatabase(database.dbName, database);
    }
  }, 180_000);
});
