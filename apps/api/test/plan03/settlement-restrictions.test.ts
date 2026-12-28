import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { ACCOUNTS } from '../../src/modules/ledger/journals';
import { sources } from '../../src/modules/ledger/payouts/eligibility';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { applyChargeSnapshot, transmitAndApply } from '../../src/modules/payments/attempts';
import { ProviderUnavailableError } from '../../src/modules/payments/provider';
import { advanceSettlement } from '../../src/modules/payments/revision-settlement';
import { api, checkoutOne, deliverEvent, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-5 · A maker restricted between the last approval of a change and its extra payment (Abdulrahman Ibrahim's decisions 8 and 9 of
// 2026-12-24). Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const OTHER_CARD = 'pm_fake_second_card';
/** What the customer, and the operation both sides can read, are told for every reason that is about the maker, the market or a product. */
const NEUTRAL = 'change_not_available';
type Row = Record<string, any>;
type Reply = { status: number; body: any };
type Undo = () => Promise<unknown>;

describe('P03-FIX-5 a restriction between the last approval and the charge', () => {
  let sb: Sandbox;
  let db: Pool;

  const call = (person: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, key?: string): Promise<Reply> =>
    api(sb, person, method, url, body, key ? { idempotencyKey: key } : {});
  async function expectStatus(result: Promise<Reply>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const refused = async (result: Promise<Reply>, status: number, code: string) => expect((await expectStatus(result, status)).error.code).toBe(code);
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const topups = (revision: Row) => rows(`SELECT a.* FROM payment_attempts a JOIN revision_settlements s ON s.id = a.revision_settlement_id
     WHERE s.revision_id = $1 ORDER BY a.attempt_no`, revision.revisionId);
  const statuses = async (revision: Row) => (await topups(revision)).map((a) => a.status);
  const settlementId = async (revision: Row) => (await rows('SELECT id FROM revision_settlements WHERE revision_id = $1', revision.revisionId))[0].id as string;
  const holds = async (revision: Row) => (await rows('SELECT state FROM revision_holds WHERE revision_id = $1', revision.revisionId)).map((r) => r.state);
  const stock = async () => (await rows('SELECT on_hand, held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0];
  const charges = () => sb.fake.calls.createCharge.length;
  const refunds = (orderId: string) => rows(`SELECT remedy_key, amount_minor, settled_at IS NOT NULL AS settled FROM refund_reservations WHERE seller_order_id = $1`, orderId);
  const balance = async (orderId: string, account: string) => (await rows(`SELECT coalesce(sum(p.amount_minor), 0)::int AS total FROM postings p JOIN journals j ON j.id = p.journal_id
     WHERE j.seller_order_id = $1 AND p.account = $2`, orderId, account))[0].total;

  /** Everything the original sale stands on. */
  async function original(orderId: string) {
    const out: Record<string, Row[]> = { order: await rows('SELECT to_jsonb(o) - \'version\' AS row FROM seller_orders o WHERE id = $1', orderId) };
    for (const table of ['item_snapshots', 'reservations', 'payables', 'commission_snapshots', 'order_invoices', 'maker_adjustments']) {
      out[table] = await rows(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE seller_order_id = $1 ORDER BY 1`, orderId);
    }
    out.capture = await rows(`SELECT p.account, p.amount_minor FROM journals j JOIN postings p ON p.journal_id = j.id WHERE j.seller_order_id = $1 AND j.kind = 'capture' ORDER BY 1, 2`, orderId);
    return out;
  }
  async function booksAddUp() {
    expect(await rows('SELECT journal_id FROM postings GROUP BY 1 HAVING sum(amount_minor) <> 0')).toEqual([]);
    expect(await rows(`SELECT s.id FROM stock_items s WHERE s.held <> coalesce((SELECT sum(quantity) FROM reservations WHERE stock_item_id = s.id AND status = 'held'), 0)
        + coalesce((SELECT sum(units) FROM revision_holds WHERE stock_item_id = s.id AND state = 'held'), 0)`)).toEqual([]);
    expect(await rows(`SELECT h.id FROM revision_holds h JOIN order_revisions r ON r.id = h.revision_id WHERE h.state = 'held' AND r.state NOT IN ('proposed', 'settling')`)).toEqual([]);
    expect(await rows(`SELECT a.id FROM payment_attempts a JOIN revision_settlements s ON s.id = a.revision_settlement_id JOIN order_revisions r ON r.id = s.revision_id
      WHERE a.status = 'succeeded' AND r.state = 'failed'
        AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c JOIN refund_reservations rr ON rr.id = c.refund_reservation_id
          WHERE c.payment_attempt_id = a.id AND rr.amount_minor = a.amount_minor)`)).toEqual([]);
    expect(await rows(`SELECT kind, last_error FROM jobs WHERE status = 'dead'`)).toEqual([]);
  }

  // ---- orders and changes ----
  /** One ready box for pickup: 1800 product and 108 service fee, 1908 in all. */
  const readyOrder = (quantity = 1) => placeConfirmedOrder(sb, P.buyer1, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 * quantity, quantity });
  const DEARER = { deltaMinor: 300 };
  const line = (listingVersionId: string, quantity: number, unitPriceMinor: number) => ({ listingVersionId, quantity, unitPriceMinor });
  const ANOTHER_BOX = { deltaMinor: 1908, lines: [line(C.versions.maamoul, 2, 1800)] };
  const NEW_PRODUCT = { deltaMinor: 2120, lines: [line(C.versions.maamoul, 1, 1800), line(C.versions.brownies, 1, 2000)] };
  const at = (orderId: string, revision: Row) => `/v1/orders/${orderId}/revisions/${revision.revisionId}`;
  /** Both have approved; no worker has run. */
  async function agreed(orderId: string, body: Row): Promise<Row> {
    const expectedVersion = 1 + (await rows('SELECT count(*)::int AS n FROM order_revisions WHERE seller_order_id = $1', orderId))[0].n;
    const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion, note: 'Synthetic change' }), 201);
    const revision = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion, changeId, ...body }), 201);
    for (const person of [P.makerA, P.buyer1]) await expectStatus(call(person, 'POST', `${at(orderId, revision)}/votes`, { expectedVersion: revision.version, decision: 'approve' }), 200);
    return revision;
  }
  const look = (orderId: string, revision: Row, person: string = P.buyer1) => expectStatus(call(person, 'GET', `${at(orderId, revision)}/settlement`), 200);
  const pay = (orderId: string, revision: Row, key?: string) => call(P.buyer1, 'POST', `${at(orderId, revision)}/payment`, { expectedVersion: revision.version, paymentMethodRef: OTHER_CARD }, key);
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
    await drain(sb);
  }
  const later = async (ms: number) => { sb.clock.advance(ms); await drain(sb); };
  async function bankSays(attempt: Row, answer: 'succeeded' | 'failed') {
    sb.fake.settleCharge(attempt.provider_object_id, answer);
    await deliverEvent(sb, 'charge.updated', attempt.provider_object_id);
    await deliverEvent(sb, 'charge.updated', attempt.provider_object_id);
    await drain(sb);
  }

  // ---- what stops a change. STAND-INS: the founders' own route is used in the last part; nothing in the product stops a listing yet. ----
  const setMaker = (status: string) => db.query('UPDATE makers SET status = $2 WHERE id = $1', [C.makers.a, status]);
  const suspended = async (): Promise<Undo> => { await setMaker('restricted'); return () => setMaker('active'); };
  const marketPaused = async (): Promise<Undo> => { await db.query(`UPDATE markets SET state = 'paused' WHERE id = $1`, [MARKET]); return () => db.query(`UPDATE markets SET state = 'active' WHERE id = $1`, [MARKET]); };
  const listingIs = (status: string, id: string = C.listings.maamoul) => async (): Promise<Undo> => {
    await db.query('UPDATE listings SET status = $2 WHERE id = $1', [id, status]);
    return () => db.query(`UPDATE listings SET status = 'active' WHERE id = $1`, [id]);
  };
  async function during<T>(stop: () => Promise<Undo>, work: () => Promise<T>): Promise<T> {
    const undo = await stop();
    try { return await work(); } finally { await undo(); }
  }

  /** The change ended, nothing is held, both were told once, and only the maker can read why. */
  async function ended(orderId: string, revision: Row, reason: string) {
    expect(await rows('SELECT state FROM order_revisions WHERE id = $1', revision.revisionId)).toEqual([{ state: 'failed' }]);
    expect((await holds(revision)).filter((state) => state !== 'released')).toEqual([]);
    const customer = await look(orderId, revision);
    expect(customer).toMatchObject({ state: 'failed', reason: NEUTRAL });
    expect(await look(orderId, revision, P.makerA)).toMatchObject({ state: 'failed', reason });
    for (const person of [P.buyer1, P.makerA]) {
      expect((await expectStatus(call(person, 'GET', `/v1/operations/${customer.operationId}`), 200)).result).toMatchObject({ code: NEUTRAL });
    }
    const told = await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'order.change_failed' AND payload->>'revisionId' = $1 ORDER BY recipient_id`, revision.revisionId);
    expect(told.map((n) => n.recipient_id)).toEqual([P.buyer1, P.makerA].sort());
    for (const { payload } of told) expect(payload).toEqual({ orderId, revisionId: revision.revisionId, version: revision.version });
    // Nothing the customer can read or has received names the cause.
    const seen = [customer, ...await Promise.all([`/v1/orders/${orderId}`, `/v1/orders/${orderId}/changes`, at(orderId, revision)].map((url) => expectStatus(call(P.buyer1, 'GET', url), 200))),
      await rows('SELECT kind, payload FROM notifications WHERE recipient_id = $1', P.buyer1)];
    expect(JSON.stringify(seen)).not.toMatch(/maker_restricted|maker_unavailable|listing_stopped/);
  }
  const maySettleAgain = async (orderId: string) => {
    const next = await agreed(orderId, DEARER);
    await drain(sb);
    expect(await look(orderId, next)).toMatchObject({ state: 'succeeded' });
  };

  // ---- races ----
  const blocked = (n: number) => vi.waitFor(async () => {
    expect((await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`))[0].waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, each on its own connection, all waiting behind a row this test holds. */
  async function behind(table: 'makers' | 'listings' | 'stock_items', id: string, requests: (() => Promise<unknown>)[]): Promise<any[]> {
    const holder = await db.connect();
    const running: Promise<unknown>[] = [];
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
  /** Both founders decide through the governance route. Returns the second decision, which suspends the maker. */
  async function suspension() {
    const responseDueAt = new Date(sb.clock.now().getTime() + 1000).toISOString();
    const request = await expectStatus(call(P.founderA, 'POST', '/v1/ops/governance', { action: 'suspend', makerId: C.makers.a, marketId: MARKET, evidenceRef: randomUUID(), responseDueAt,
      reason: 'Zz-synthetic review' }), 201);
    sb.clock.advance(2000);
    const decide = (founder: string) => call(founder, 'POST', `/v1/ops/governance/${request.requestId}/decisions`, { termsHash: request.termsHash, decision: 'approve', reason: 'Zz-synthetic review' });
    await expectStatus(decide(P.founderA), 200);
    return () => decide(P.founderB);
  }
  const lift = () => db.query(`UPDATE makers SET status = 'active', suspension_request_id = NULL WHERE id = $1`, [C.makers.a]);
  const advance = async (revision: Row) => { const id = await settlementId(revision); return withTx(db, (tx) => advanceSettlement(tx, sb.deps, id)); };

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await db.query('INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2)', [P.buyer1, OTHER_CARD]);
    for (const listing of [C.listings.maamoul, C.listings.brownies]) await expectStatus(call(P.makerA, 'POST', `/v1/listings/${listing}/stock`, { quantity: 100, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(31 * MIN); }); // past the duplicate-basket window of the case before
  afterEach(booksAddUp);

  describe('nothing is charged', () => {
    it.each<[string, Row, () => Promise<Undo>, string]>([
      ['the maker is restricted, for a higher price', DEARER, suspended, 'maker_restricted'],
      ['the maker is restricted, for more food', ANOTHER_BOX, suspended, 'maker_restricted'],
      ['the market is paused, for more food', ANOTHER_BOX, marketPaused, 'maker_unavailable'],
      ['the product there is more of is stopped', ANOTHER_BOX, listingIs('restricted'), 'listing_stopped'],
      ['the product there is more of is withdrawn', ANOTHER_BOX, listingIs('archived'), 'listing_stopped'],
      ['the new product is stopped', NEW_PRODUCT, listingIs('restricted', C.listings.brownies), 'listing_stopped'],
    ])('when %s before the first charge', async (_what, change, stop, reason) => {
      const orderId = await readyOrder();
      const [before, free] = [await original(orderId), await stock()];
      const revision = await agreed(orderId, change);
      const sent = charges();
      await during(stop, () => drain(sb));
      expect([charges() - sent, await topups(revision)]).toEqual([0, []]);
      await ended(orderId, revision, reason);
      expect(await original(orderId)).toEqual(before);
      expect(await stock()).toEqual(free);
      await maySettleAgain(orderId);
    });

    it('and the original order can be handed over while the maker is restricted, and paid out', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      await during(suspended, async () => { await drain(sb); await handOver(orderId); });
      await ended(orderId, revision, 'maker_restricted');
      const scope = { makerId: C.makers.a, marketId: MARKET, currency: 'USD' };
      const { payables } = await withTx(db, (tx) => sources(tx, scope, [orderId], sb.clock.now(), sb.clock.now()));
      expect(payables).toMatchObject([{ orderId, status: 'earned', exception: false, handoff: true, captured: true }]);
    });

    it('when the maker is restricted after the payment is prepared and before it is sent', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      expect(await advance(revision)).toMatchObject({ status: 'processing', dispatchedAt: null });
      const sent = charges();
      await during(suspended, () => drain(sb));
      expect([charges() - sent, await statuses(revision)]).toEqual([0, ['suppressed']]);
      await ended(orderId, revision, 'maker_restricted');
      await maySettleAgain(orderId);
    });

    it('when the customer tries again, and the refusal ends the change at once', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      sb.fake.scriptCharges('fail');
      await drain(sb);
      const sent = charges();
      const key = randomUUID();
      await during(suspended, async () => {
        const answer = await expectStatus(pay(orderId, revision, key), 409);
        expect(answer).toEqual({ error: { code: 'change_closed', messageKey: 'errors.change_closed' } });
        await ended(orderId, revision, 'maker_restricted'); // before any worker runs
        expect(await expectStatus(pay(orderId, revision, key), 409)).toEqual(answer);
      });
      expect(await expectStatus(pay(orderId, revision, key), 409)).toMatchObject({ error: { code: 'change_closed' } }); // still ended once it is lifted
      await refused(pay(orderId, revision), 409, 'change_closed');
      await later(6 * MIN);
      expect([charges() - sent, await statuses(revision)]).toEqual([0, ['definite_failure']]);
      await ended(orderId, revision, 'maker_restricted');
      await maySettleAgain(orderId);
    });

    it.each<[string, () => Promise<Undo>, string]>([
      ['the market is paused', marketPaused, 'maker_unavailable'], ['the product is stopped', listingIs('restricted'), 'listing_stopped'],
    ])('when %s before a prepared payment is sent, or when the customer tries again', async (_what, stop, reason) => {
      const prepared = await readyOrder();
      const first = await agreed(prepared, ANOTHER_BOX);
      await advance(first);
      const sent = charges();
      await during(stop, () => drain(sb));
      expect([charges() - sent, await statuses(first)]).toEqual([0, ['suppressed']]);
      await ended(prepared, first, reason);
      sb.clock.advance(31 * MIN);
      const declined = await readyOrder();
      const second = await agreed(declined, ANOTHER_BOX);
      sb.fake.scriptCharges('fail');
      await drain(sb);
      const tried = charges();
      await during(stop, () => refused(pay(declined, second), 409, 'change_closed'));
      expect([charges() - tried, await statuses(second)]).toEqual([0, ['definite_failure']]);
      await ended(declined, second, reason);
    });

    it('but a card that is not the customer\'s is refused first, and ends nothing', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      sb.fake.scriptCharges('fail');
      await drain(sb);
      const wrongCard = () => call(P.buyer1, 'POST', `${at(orderId, revision)}/payment`, { expectedVersion: revision.version, paymentMethodRef: 'pm_fake_stranger' });
      await during(suspended, () => refused(wrongCard(), 422, 'payment_method_not_owned'));
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required', step: 'pay' });
      await expectStatus(pay(orderId, revision), 202); // the restriction was lifted in time
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });

    it('when the maker is restricted after the customer asked to try again and before it is sent', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      sb.fake.scriptCharges('fail');
      await drain(sb);
      await expectStatus(pay(orderId, revision), 202);
      const sent = charges();
      await during(suspended, () => drain(sb));
      expect([charges() - sent, await statuses(revision)]).toEqual([0, ['definite_failure', 'suppressed']]);
      await ended(orderId, revision, 'maker_restricted');
    });

    it('and a customer without a usable card is not asked for one', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      await db.query(`UPDATE payment_methods SET payment_method_ref = 'pm_fake_hidden' WHERE person_id = $1 AND payment_method_ref = 'pm_fake_visa'`, [P.buyer1]);
      try { await during(suspended, () => drain(sb)); }
      finally { await db.query(`UPDATE payment_methods SET payment_method_ref = 'pm_fake_visa' WHERE person_id = $1 AND payment_method_ref = 'pm_fake_hidden'`, [P.buyer1]); }
      await ended(orderId, revision, 'maker_restricted');
      expect(await rows(`SELECT 1 FROM notifications WHERE kind = 'order.change_payment_needed' AND payload->>'revisionId' = $1`, revision.revisionId)).toEqual([]);
    });

    it('once, however many workers look at it', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      const sent = charges();
      await during(suspended, () => Promise.all([drain(sb), drain(sb), drain(sb)]));
      await later(6 * MIN); // the end of the customer's time is a second wake-up
      expect(charges()).toBe(sent);
      await ended(orderId, revision, 'maker_restricted');
      expect(await rows(`SELECT 1 FROM audit_events WHERE action = 'order.change_failed' AND subject_id = $1`, revision.revisionId)).toHaveLength(1);
    });
  });

  describe('what is still allowed', () => {
    it.each<[string, Row, () => Promise<Undo>]>([
      ['more of a product the maker has paused', ANOTHER_BOX, listingIs('paused')],
      ['a higher price in a paused market', DEARER, marketPaused],
      ['a higher price of a stopped product', DEARER, listingIs('restricted')],
    ])('%s is charged, as at the last approval', async (_what, change, stop) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, change);
      await during(stop, () => drain(sb));
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await rows('SELECT state FROM order_revisions WHERE id = $1', revision.revisionId)).toEqual([{ state: 'activated' }]); // P03-08 asks about the maker only
      expect(await balance(orderId, ACCOUNTS.revisionUnapplied)).toBe(0);
    });

    it.each<[string, Row]>([
      ['a lower price', { deltaMinor: -318, lines: [line(C.versions.maamoul, 2, 1650)] }], ['less food', { deltaMinor: -1908, lines: [line(C.versions.maamoul, 1, 1800)] }],
    ])('%s still goes back to the customer of a restricted maker', async (_what, change) => {
      const orderId = await readyOrder(2);
      const revision = await agreed(orderId, change);
      await during(suspended, () => drain(sb));
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await refunds(orderId)).toMatchObject([{ amount_minor: -change.deltaMinor, settled: true }]);
    });

    it('a restriction that was lifted before the charge changes nothing', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      await (await suspended())();
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });
  });

  describe('a payment that was already sent', () => {
    /** The whole extra payment went back once, and the order is what it was. */
    async function givenBack(orderId: string, revision: Row, attempt: Row, before: unknown) {
      await ended(orderId, revision, 'maker_restricted');
      expect(await look(orderId, revision)).toMatchObject({ returned: true });
      expect(await look(orderId, revision, P.makerA)).not.toHaveProperty('returned');
      expect(await refunds(orderId)).toEqual([{ remedy_key: `return-capture:${attempt.id}`, amount_minor: attempt.amount_minor, settled: true }]);
      for (const account of [ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation]) expect(await balance(orderId, account), account).toBe(0);
      expect(await original(orderId)).toEqual(before);
    }

    it('is returned when it succeeds while the maker is restricted, and the original order stays', async () => {
      const orderId = await readyOrder();
      const before = await original(orderId);
      const revision = await agreed(orderId, ANOTHER_BOX);
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const sent = charges();
      const [attempt] = await topups(revision);
      await during(suspended, async () => {
        await later(MIN); // looked up, not interrupted
        expect([await statuses(revision), await holds(revision)]).toEqual([['processing'], ['held']]);
        expect((await sb.fake.retrievePayment(attempt.provider_object_id)).status).toBe('processing');
        await bankSays(attempt, 'succeeded');
      });
      expect(charges()).toBe(sent);
      await givenBack(orderId, revision, attempt, before);
      await maySettleAgain(orderId);
    });

    it('becomes part of the change when the restriction was lifted before it succeeds', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      sb.fake.scriptCharges('processing');
      await drain(sb);
      await during(suspended, () => later(MIN));
      await bankSays((await topups(revision))[0], 'succeeded');
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await refunds(orderId)).toEqual([]);
    });

    it.each<[string, () => Promise<Undo>]>([['the market is paused', marketPaused], ['the product is stopped', listingIs('restricted')]])('is kept when it succeeds while %s, as before', async (_what, stop) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      sb.fake.scriptCharges('processing');
      await drain(sb);
      await during(stop, async () => bankSays((await topups(revision))[0], 'succeeded'));
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await refunds(orderId)).toEqual([]);
    });

    it('can finish its bank step, and is returned then', async () => {
      const orderId = await readyOrder();
      const before = await original(orderId);
      const revision = await agreed(orderId, DEARER);
      sb.fake.scriptCharges('requires_action');
      await drain(sb);
      const [attempt] = await topups(revision);
      await during(suspended, async () => {
        await drain(sb);
        expect(await look(orderId, revision)).toMatchObject({ state: 'action_required', step: 'authenticate' });
        await expectStatus(call(P.buyer1, 'GET', `${at(orderId, revision)}/payment-action`), 200);
        await bankSays(attempt, 'succeeded');
      });
      await givenBack(orderId, revision, attempt, before);
    });

    it('ends with the customer\'s time when the bank step is not finished', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      sb.fake.scriptCharges('requires_action');
      await drain(sb);
      await during(suspended, () => later(5 * MIN));
      expect((await sb.fake.retrievePayment((await topups(revision))[0].provider_object_id)).status).toBe('canceled');
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'payment_window_ended' });
      expect(await refunds(orderId)).toEqual([]);
    });

    it('is found and returned when its answer was lost, and never charged again', async () => {
      const orderId = await readyOrder();
      const before = await original(orderId);
      const revision = await agreed(orderId, ANOTHER_BOX);
      sb.fake.scriptCharges('lost_response');
      await drain(sb);
      const captured = sb.fake.chargeCount();
      expect(await look(orderId, revision)).toMatchObject({ state: 'unknown' });
      await during(suspended, () => later(MIN));
      expect(sb.fake.chargeCount()).toBe(captured);
      await givenBack(orderId, revision, (await topups(revision))[0], before);
    });

    it('is only looked up, and not sent again, when it may never have reached the bank', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      const create = sb.fake.createCharge.bind(sb.fake);
      sb.fake.scriptCharges('transport_error');
      const lost = vi.spyOn(sb.fake, 'createCharge').mockImplementationOnce((request) => create(request).catch(() => { throw new ProviderUnavailableError('synthetic: no answer'); }));
      try { await drain(sb); } finally { lost.mockRestore(); }
      const captured = sb.fake.chargeCount();
      await during(suspended, () => later(MIN));
      expect([sb.fake.chargeCount() - captured, await statuses(revision), await holds(revision)]).toEqual([0, ['unknown'], ['held']]);
      await later(2 * MIN); // lifted within the customer's time: the same request may be repeated under its own key, as before
      expect([sb.fake.chargeCount() - captured, await statuses(revision)]).toEqual([1, ['succeeded']]);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });

    it.each([['while the change still waits for the customer', false], ['after the restriction has ended the change', true]])('is returned when the bank corrects a decline to paid %s', async (_when, closed) => {
      const orderId = await readyOrder();
      const before = await original(orderId);
      const revision = await agreed(orderId, DEARER);
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [attempt] = await topups(revision);
      const snapshot = { ...await sb.fake.retrievePayment(attempt.provider_object_id), status: 'failed' as const, failureCode: 'card_declined' };
      expect(await withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: attempt.id, snapshot }))).toBe('failed');
      await during(suspended, async () => {
        if (closed) await refused(pay(orderId, revision), 409, 'change_closed');
        await bankSays(attempt, 'succeeded');
      });
      await givenBack(orderId, revision, attempt, before);
    });

    it('that settled before the restriction stays as it was', async () => { // P03-08: it is in force, and a later restriction does not undo it
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      await drain(sb);
      const [attempt] = await topups(revision);
      await during(suspended, async () => {
        for (let copy = 0; copy < 2; copy++) await deliverEvent(sb, 'charge.updated', attempt.provider_object_id);
        await later(6 * MIN);
      });
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await rows('SELECT state FROM order_revisions WHERE id = $1', revision.revisionId)).toEqual([{ state: 'activated' }]);
      expect(await refunds(orderId)).toEqual([]);
    });
  });

  describe('at the same moment as a suspension by both founders', () => {
    it('a suspension that is first stops the payment from being prepared', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      const suspend = await suspension();
      const sent = charges();
      try {
        const [done] = await behind('makers', C.makers.a, [suspend, () => drain(sb)]);
        expect(done.body.status).toBe('suspended');
        await drain(sb);
        expect([charges() - sent, await topups(revision)]).toEqual([0, []]);
        await ended(orderId, revision, 'maker_restricted');
        expect(JSON.stringify(await look(orderId, revision, P.makerA))).not.toContain('Zz-synthetic');
      } finally { await lift(); }
    });

    it.each([['first', true], ['second', false]] as const)('a suspension that is %s, against the moment it is sent', async (_order, first) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      await advance(revision);
      const suspend = await suspension();
      const sent = charges();
      if (!first) sb.fake.scriptCharges('processing');
      try {
        const answers = await behind('makers', C.makers.a, first ? [suspend, () => drain(sb)] : [() => drain(sb), suspend]);
        expect(answers[first ? 0 : 1].body.status).toBe('suspended');
        expect([charges() - sent, await statuses(revision)]).toEqual(first ? [0, ['suppressed']] : [1, ['processing']]);
        if (!first) await bankSays((await topups(revision))[0], 'succeeded'); // it was sent, so its money arrives, and goes back
        await ended(orderId, revision, 'maker_restricted');
        expect(await refunds(orderId)).toMatchObject(first ? [] : [{ amount_minor: DEARER.deltaMinor, settled: true }]);
      } finally { await lift(); }
    });

    it.each([['first', true], ['second', false]] as const)('a suspension that is %s, against the customer\'s new try', async (_order, first) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      sb.fake.scriptCharges('fail');
      await drain(sb);
      const suspend = await suspension();
      const sent = charges();
      try {
        const retry = () => pay(orderId, revision);
        const answers = await behind('makers', C.makers.a, first ? [suspend, retry] : [retry, suspend]);
        expect(answers.map((a) => a.status)).toEqual(first ? [200, 409] : [202, 200]);
        await drain(sb); // where the try was first, the suspension came before it was sent
        expect(charges()).toBe(sent);
        await ended(orderId, revision, 'maker_restricted');
      } finally { await lift(); }
    });

    it.each([['first', true], ['second', false]] as const)('a suspension that is %s, against the success', async (_order, first) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [attempt] = await topups(revision);
      sb.fake.settleCharge(attempt.provider_object_id, 'succeeded');
      const snapshot = await sb.fake.retrievePayment(attempt.provider_object_id);
      const suspend = await suspension();
      try {
        const success = () => withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: attempt.id, snapshot }));
        const [a, b] = await behind('makers', C.makers.a, first ? [suspend, success] : [success, suspend]);
        expect(first ? b : a).toBe(first ? 'refund_queued' : 'settled');
        await drain(sb);
        // P03-08 asks once more just before the change takes effect, so the second suspension also stops it.
        expect(await refunds(orderId)).toHaveLength(1);
        if (first) await ended(orderId, revision, 'maker_restricted');
        else { // the payment itself had succeeded, and its operation keeps saying so
          expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: NEUTRAL, returned: true });
          expect(await look(orderId, revision, P.makerA)).toMatchObject({ state: 'failed', reason: 'maker_restricted' });
          expect(await rows('SELECT state FROM order_revisions WHERE id = $1', revision.revisionId)).toEqual([{ state: 'failed' }]);
          expect((await holds(revision)).filter((state) => state !== 'released')).toEqual([]);
        }
      } finally { await lift(); }
    });

    it('a stop of the product on its way stops the payment', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      const staff = await db.connect();
      const sent = charges();
      try {
        await staff.query('BEGIN');
        await staff.query(`UPDATE listings SET status = 'restricted' WHERE id = $1`, [C.listings.maamoul]);
        const waiting = drain(sb);
        await blocked(1);
        await staff.query('COMMIT');
        await waiting;
      } finally {
        await staff.query('ROLLBACK');
        staff.release();
        await db.query(`UPDATE listings SET status = 'active' WHERE id = $1`, [C.listings.maamoul]);
      }
      expect(charges()).toBe(sent);
      await ended(orderId, revision, 'listing_stopped');
    });

    /** Runs the work while this test holds the maker, and lets `ms` pass before it goes on. */
    async function whileWaiting<T>(ms: number, work: () => Promise<T>): Promise<T> {
      const holder = await db.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM makers WHERE id = $1 FOR UPDATE', [C.makers.a]);
        const waiting = work();
        void waiting.catch(() => undefined);
        await blocked(1);
        sb.clock.advance(ms);
        await holder.query('ROLLBACK');
        return await waiting;
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
    }
    it.each(['prepared', 'sent', 'tried again'] as const)('judges the customer\'s time after the wait for the maker when a payment is %s', async (step) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      if (step === 'tried again') {
        sb.fake.scriptCharges('fail');
        await drain(sb);
        await refused(whileWaiting(5 * MIN, () => pay(orderId, revision)), 410, 'payment_window_expired');
        await refused(call(P.buyer1, 'POST', `${at(orderId, revision)}/payment`, { expectedVersion: revision.version, paymentMethodRef: 'pm_fake_stranger' }), 410, 'payment_window_expired');
        await drain(sb);
        expect(await statuses(revision)).toEqual(['definite_failure']);
      } else {
        const prepared = step === 'sent' ? (await advance(revision))! : null;
        const sent = charges();
        expect(await whileWaiting(5 * MIN, async () => (prepared ? transmitAndApply(sb.deps, prepared) : advance(revision)))).toBe(prepared ? 'suppressed' : null);
        expect(charges()).toBe(sent);
        expect(await statuses(revision)).toEqual(prepared ? ['suppressed'] : []);
      }
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'payment_window_ended' });
    });

    it('waits for the stock of the change before it holds the product or the maker, as a checkout does', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, ANOTHER_BOX);
      const holder = await db.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM stock_items WHERE id = $1 FOR UPDATE', [STOCK_IDS.maamoul]);
        const waiting = advance(revision);
        void waiting.catch(() => undefined);
        await blocked(1);
        await holder.query('SELECT id FROM listings WHERE id = $1 FOR UPDATE NOWAIT', [C.listings.maamoul]);
        await holder.query('SELECT id FROM makers WHERE id = $1 FOR UPDATE NOWAIT', [C.makers.a]);
        await holder.query('ROLLBACK');
        expect(await waiting).toMatchObject({ status: 'processing' });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });

    it('records the success at the time after the wait for the maker', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, DEARER);
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [attempt] = await topups(revision);
      sb.fake.settleCharge(attempt.provider_object_id, 'succeeded');
      const snapshot = await sb.fake.retrievePayment(attempt.provider_object_id);
      await whileWaiting(MIN, () => withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: attempt.id, snapshot })));
      expect((await topups(revision))[0].resolved_at).toEqual(sb.clock.now());
    });

    it.each(['makers', 'listings', 'stock_items'] as const)('queues behind %s with a checkout, a listing edit, a suspension and a cancellation without a deadlock', async (table) => {
      const [paying, canceled] = [await readyOrder(), await readyOrder(2)];
      sb.clock.advance(31 * MIN);
      const revision = await agreed(paying, ANOTHER_BOX);
      const other = await agreed(canceled, { deltaMinor: 3816, lines: [line(C.versions.maamoul, 4, 1800)] });
      const suspend = await suspension();
      const [{ version }] = await rows('SELECT version FROM seller_orders WHERE id = $1', canceled);
      const deadlocks = async () => Number((await rows(`SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()`))[0].deadlocks);
      const before = await deadlocks();
      const [first, second] = [await settlementId(revision), await settlementId(other)];
      const settle = (id: string) => withTx(db, (tx) => advanceSettlement(tx, sb.deps, id));
      const work: (() => Promise<unknown>)[] = [
        () => settle(first),
        () => call(P.makerA, 'PUT', `/v1/listings/${C.listings.maamoul}`, { title: 'Maamoul (edited)' }),
        () => checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.maamoul, expectedTotalMinor: 5724, quantity: 3 }),
        suspend,
        () => settle(second),
        () => call(P.makerA, 'POST', `/v1/orders/${canceled}/maker-cancel`, { expectedVersion: version, reason: 'Oven broken', disposition: 'waste' }),
      ];
      const id = { makers: C.makers.a, listings: C.listings.maamoul, stock_items: STOCK_IDS.maamoul }[table];
      const holder = await db.connect();
      const running: Promise<unknown>[] = [];
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT id FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
        for (const start of work) {
          const started = start();
          void started.catch(() => undefined);
          running.push(started);
          await new Promise((resolve) => { setTimeout(resolve, 60); }); // some wait for this row and some for each other
        }
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      try {
        const done = await Promise.allSettled(running);
        expect(done.filter((r) => r.status === 'rejected')).toEqual([]);
        for (const r of done) if (r.status === 'fulfilled' && r.value && typeof (r.value as Reply).status === 'number') expect((r.value as Reply).status, JSON.stringify((r.value as Reply).body)).toBeLessThan(500);
        await settleAdmissions();
        await drain(sb);
        expect(await deadlocks()).toBe(before);
        expect((await rows('SELECT status FROM seller_orders WHERE id = $1', canceled))[0].status).toBe('canceled');
      } finally { await lift(); }
      await later(6 * MIN);
    });
  });
});
