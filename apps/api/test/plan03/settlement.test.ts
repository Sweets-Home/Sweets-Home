import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../src/db/migrate';
import { createPool, withTx, type Pool, type Tx } from '../../src/db/pool';
import { ACCOUNTS } from '../../src/modules/ledger/journals';
import { lockRemedyCapture, remainingCash } from '../../src/modules/operations/remedy-cash';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { lockOrder } from '../../src/modules/orders/repo';
import { applyChargeSnapshot, getAttempt } from '../../src/modules/payments/attempts';
import { applyRefundSnapshot, requestRefund } from '../../src/modules/payments/refunds';
import { advanceSettlement, decideTopup, queueSettlement } from '../../src/modules/payments/revision-settlement';
import { accept, api, createSandbox, deliverEvent, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS as C, SANDBOX_IDS, seedWorld, STOCK_IDS } from '../../src/sandbox/seed';
import { createRunDatabase, dropRunDatabase } from '../helpers/run-db';
import { freshWorld } from '../helpers/sandbox';

// P03-07 · The price difference of an agreed change (R11.02, R11.03). Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
const OTHER_CARD = 'pm_fake_second_card';
type Row = Record<string, any>;
type Reply = { status: number; body: any };

describe('P03-07 revision settlement', () => {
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
  const slotRow = async (id: string) => (await rows('SELECT held, committed FROM capacity_slots WHERE id = $1', id))[0];
  const stockHeld = async () => (await rows('SELECT held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0].held as number;
  const revisionState = async (revision: Row) => (await rows('SELECT state FROM order_revisions WHERE id = $1', revision.revisionId))[0].state;
  const settlement = async (revision: Row) => (await rows('SELECT * FROM revision_settlements WHERE revision_id = $1', revision.revisionId))[0];
  const topups = (revision: Row) => rows(`SELECT a.* FROM payment_attempts a JOIN revision_settlements s ON s.id = a.revision_settlement_id
     WHERE s.revision_id = $1 ORDER BY a.attempt_no`, revision.revisionId);
  const refundsOf = (orderId: string) => rows(`SELECT rr.id, rr.remedy_key, rr.reason, rr.amount_minor, rr.credit_minor, rr.payment_attempt_id, rr.settled_at IS NOT NULL AS settled,
     (SELECT status FROM refunds WHERE reservation_id = rr.id ORDER BY attempt_no DESC LIMIT 1) AS status
     FROM refund_reservations rr WHERE rr.seller_order_id = $1 ORDER BY rr.created_at, rr.amount_minor`, orderId);
  /** What each account holds for one order. Nothing left is left out. */
  async function balances(orderId: string): Promise<Record<string, number>> {
    return Object.fromEntries((await rows(`SELECT p.account, sum(p.amount_minor)::int AS total FROM postings p JOIN journals j ON j.id = p.journal_id
      WHERE j.seller_order_id = $1 GROUP BY 1 HAVING sum(p.amount_minor) <> 0 ORDER BY 1`, orderId)).map((r) => [r.account, r.total]));
  }
  const journalOf = async (key: string) => (await rows(`SELECT j.kind, j.provider_ref, (SELECT json_object_agg(p.account, p.amount_minor) FROM postings p WHERE p.journal_id = j.id) AS lines
     FROM journals j WHERE economic_event_key = $1`, key))[0];
  /** Everything the original sale stands on. A settlement changes none of it. */
  async function original(orderId: string) {
    return {
      order: (await rows(`SELECT status, payment_status, payment_operation_id, net_product_minor, service_fee_minor, delivery_minor, tax_minor, total_minor, commission_minor,
        maker_payable_minor, terms FROM seller_orders WHERE id = $1`, orderId))[0],
      items: await rows('SELECT * FROM item_snapshots WHERE seller_order_id = $1 ORDER BY id', orderId),
      payment: await rows(`SELECT * FROM payment_attempts WHERE seller_order_id = $1 AND to_jsonb(payment_attempts)->>'revision_settlement_id' IS NULL ORDER BY id`, orderId),
      payable: await rows('SELECT * FROM payables WHERE seller_order_id = $1', orderId),
      commission: await rows('SELECT * FROM commission_snapshots WHERE seller_order_id = $1', orderId),
      invoices: await rows('SELECT * FROM order_invoices WHERE seller_order_id = $1', orderId),
      capture: await rows(`SELECT j.id, p.account, p.amount_minor FROM journals j JOIN postings p ON p.journal_id = j.id WHERE j.seller_order_id = $1 AND j.kind = 'capture' ORDER BY 2, 3`, orderId),
      adjustments: await rows('SELECT * FROM maker_adjustments WHERE seller_order_id = $1', orderId),
    };
  }

  // ---- true after every case ----
  async function booksAddUp() {
    expect(await rows('SELECT journal_id FROM postings GROUP BY 1 HAVING sum(amount_minor) <> 0')).toEqual([]);
    expect(await rows(`SELECT c.id FROM capacity_slots c WHERE
        (c.held, c.committed) <> (SELECT coalesce(sum(units) FILTER (WHERE state = 'held'), 0), coalesce(sum(units) FILTER (WHERE state = 'committed'), 0)
          FROM (SELECT slot_id, units, state FROM slot_holds UNION ALL SELECT slot_id, units, state FROM revision_holds) h WHERE h.slot_id = c.id)`)).toEqual([]);
    expect(await rows(`SELECT s.id FROM stock_items s WHERE s.held <> coalesce((SELECT sum(quantity) FROM reservations WHERE stock_item_id = s.id AND status = 'held'), 0)
        + coalesce((SELECT sum(units) FROM revision_holds WHERE stock_item_id = s.id AND state = 'held'), 0)`)).toEqual([]);
    expect(await rows(`SELECT h.id FROM revision_holds h JOIN order_revisions r ON r.id = h.revision_id
      WHERE (h.state = 'held' AND r.state NOT IN ('proposed', 'settling')) OR (r.state = 'settling' AND h.state <> 'held')`)).toEqual([]);
    // Every agreed change has exactly one settlement, and a refused one never keeps the customer's money.
    expect(await rows(`SELECT r.id FROM order_revisions r LEFT JOIN revision_settlements s ON s.revision_id = r.id WHERE r.state IN ('settling', 'failed') AND s.id IS NULL`)).toEqual([]);
    expect(await rows(`SELECT a.id FROM payment_attempts a JOIN revision_settlements s ON s.id = a.revision_settlement_id JOIN order_revisions r ON r.id = s.revision_id
      WHERE a.status = 'succeeded' AND r.state = 'failed'
        AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c JOIN refund_reservations rr ON rr.id = c.refund_reservation_id
          WHERE c.payment_attempt_id = a.id AND rr.amount_minor = a.amount_minor)`)).toEqual([]);
    // Never more than one extra payment kept for one change.
    expect(await rows(`SELECT revision_settlement_id FROM payment_attempts a WHERE revision_settlement_id IS NOT NULL AND status = 'succeeded'
      AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c WHERE c.payment_attempt_id = a.id) GROUP BY 1 HAVING count(*) > 1`)).toEqual([]);
  }

  // ---- orders ----
  let day = Date.parse('2027-02-01T00:00:00Z'); // a Monday
  async function newSlot(): Promise<string> {
    day = Math.max(day, Math.floor(sb.clock.now().getTime() / (24 * HOUR)) * 24 * HOUR + 72 * HOUR);
    do day += 24 * HOUR; while ([0, 6].includes(new Date(day).getUTCDay()));
    const date = new Date(day).toISOString().slice(0, 10);
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`), 200)).slots[1].id;
  }
  /** The card's order: 2000 product, 120 service fee, 500 delivery, 2620 in all. The maker's share is 2180 and the commission 320. */
  async function deliveryOrder() {
    const slotId = await newSlot();
    const inquiryId = (await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', { makerId: C.makers.a, occasion: 'birthday', portions: 8, handoff: 'delivery' }), 201)).id;
    const quote = await expectStatus(call(P.makerA, 'POST', `/v1/inquiries/${inquiryId}/quotes`, {
      expectedVersion: 0, slotId, handoff: 'delivery', priceMinor: 2000, deliveryMinor: 500, deliveryPostalCode: '21236', description: 'Two-layer cake',
      lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }] }), 201);
    const { consentId } = await expectStatus(call(P.buyer1, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: 1 }), 201);
    const offer = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [
      { makerId: C.makers.a, quoteConsentId: consentId, fulfillment: { method: 'delivery', address } }] }), 200);
    const submitted = await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    const orderId = submitted.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded', total_minor: 2620 });
    return { slotId, orderId };
  }
  /** One ready box for pickup: 1800 product and 108 service fee, 1908 in all. */
  const readyOrder = (quantity = 1) => placeConfirmedOrder(sb, P.buyer1, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 * quantity, quantity });
  /** Ready boxes the maker delivers: 1908 each and 450 for the delivery. */
  async function readyDelivery(quantity = 2) {
    const offer = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [
      { makerId: C.makers.a, lines: [{ listingVersionId: C.versions.maamoul, quantity }], fulfillment: { method: 'delivery', address } }] }), 200);
    const submitted = await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    const orderId = submitted.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', total_minor: 1908 * quantity + 450 });
    return orderId;
  }
  const boxes = (quantity: number) => ({ lines: [{ listingVersionId: C.versions.maamoul, quantity }] });
  const versionOf = async (orderId: string) => (await orderRow(orderId)).version;
  const command = async (orderId: string, verb: string, person: string, body: Row = {}) =>
    call(person, 'POST', `/v1/orders/${orderId}/${verb}`, { expectedVersion: await versionOf(orderId), ...body });
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    return expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
  }
  const makerCancel = async (orderId: string) => expectStatus(command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition: 'waste' }), 200);
  const depart = async (orderId: string) => expectStatus(command(orderId, 'start-delivery', P.makerA), 200);

  // ---- changes ----
  const vote = (orderId: string, revision: Row, person: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision: 'approve' });
  /** A change the customer has approved. The maker's approval completes it. */
  async function halfAgreed(orderId: string, body: Row): Promise<Row> {
    const expected = 1 + (await rows('SELECT count(*)::int AS n FROM order_revisions WHERE seller_order_id = $1', orderId))[0].n;
    const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: expected, note: 'Synthetic change' }), 201);
    const revision = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: expected, changeId, ...body }), 201);
    await expectStatus(vote(orderId, revision, P.buyer1), 200);
    return revision;
  }
  /** Both have approved; nothing has been sent to the bank yet. */
  async function agreed(orderId: string, body: Row): Promise<Row> {
    const revision = await halfAgreed(orderId, body);
    expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
    return revision;
  }
  /** STAND-IN for a stop just before P03-08 makes the paid change the agreement: that step's own job is lost. A later wake-up still does it. */
  const notYetActive = async (orderId: string, revision: Row) => {
    const { id } = await settlement(revision);
    await withTx(db, (tx) => queueSettlement(tx, { id, orderId }, 'activate', sb.clock.now(), sb.clock.now()));
    await db.query(`UPDATE jobs SET status = 'done' WHERE operation_key = $1`, [`revision.settle:${id}:activate`]);
  };
  /** The original sale after a change took effect: untouched, beside the invoices and the maker's adjustment of P03-08. */
  const withChange = (before: Awaited<ReturnType<typeof original>>, adjustments: number) =>
    ({ ...before, invoices: [expect.objectContaining({ version: 1 }), expect.objectContaining({ version: 2 })], adjustments: Array(adjustments).fill(expect.objectContaining({ reason: 'order_change' })) });
  const at = (orderId: string, revision: Row) => `/v1/orders/${orderId}/revisions/${revision.revisionId}`;
  const look = (orderId: string, revision: Row, person: string = P.buyer1) => expectStatus(call(person, 'GET', `${at(orderId, revision)}/settlement`), 200);
  const pay = (orderId: string, revision: Row, body: Row = {}, person: string | null = P.buyer1, key?: string) =>
    call(person, 'POST', `${at(orderId, revision)}/payment`, { expectedVersion: revision.version, paymentMethodRef: OTHER_CARD, ...body }, key);
  const financeAlerts = (revision: Row) => rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'finance.change_settlement_review' AND payload->>'revisionId' = $1`, revision.revisionId);
  /** The last send of the order's refund with this reason. */
  const refundRow = async (orderId: string, reason = 'order_change_reduction') => (await rows(`SELECT r.id, r.status, r.provider_object_id FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id
    WHERE rr.seller_order_id = $1 AND rr.reason = $2 ORDER BY r.attempt_no DESC LIMIT 1`, orderId, reason))[0];
  const retryRefund = (id: string) => call(P.founderA, 'POST', `/v1/ops/refunds/${id}/retry`, { reason: 'Verified failed send' });
  async function bankAnswers(refundRef: string, answer: 'succeeded' | 'failed') {
    sb.fake.settleRefund(refundRef, answer);
    expect((await deliverEvent(sb, 'refund.updated', refundRef)).status).toBe(200);
    await drain(sb);
  }
  const returned = async (orderId: string) => (await refundsOf(orderId)).filter((r) => r.settled).reduce((sum, r) => sum + r.amount_minor, 0);
  const alertReasons = async (revision: Row) => [...new Set((await financeAlerts(revision)).map((a) => a.payload.reason))].sort();
  const later = async (ms: number) => { sb.clock.advance(ms); await drain(sb); };

  /** The bank reports the first payment as declined, and corrects itself later. */
  async function wronglyDeclined(revision: Row): Promise<Row> {
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const [first] = await topups(revision);
    const snapshot = { ...await sb.fake.retrievePayment(first.provider_object_id), status: 'failed' as const, failureCode: 'card_declined' };
    expect(await withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: first.id, snapshot }))).toBe('failed');
    return first;
  }

  // ---- races ----
  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, each on its own connection, all waiting behind the order this test holds. */
  async function behind<T>(orderId: string, requests: (() => Promise<T>)[]): Promise<T[]> {
    const holder = await db.connect();
    const running: Promise<T>[] = [];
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

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await db.query('INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2)', [P.buyer1, OTHER_CARD]);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:00', end: '13:00', limitUnits: 4 }, { start: '14:00', end: '18:00', limitUnits: 4 }]]));
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, zone: 'America/New_York', weeklyHours: hours, leadMinutes: 120, cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
    const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)' }), 200);
    await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: revised.version, options: [
      { optionKey: 'cake', label: 'Cake (synthetic)', priceMinor: 2000, ingredients: ['flour', 'eggs'], allergensDeclared: ['egg'], crossContact: ['sesame'], allergenInfoComplete: true,
        enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['custom'], workUnits: 1 }] }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
    cake = (await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies))[0].id;
    // SANDBOX FIXTURE preorder policy, as in quotes.test.ts; not founder policy.
    await db.query(`INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
        max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at) VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies, C.listings.maamoul], postalCodes: ['21236', '21128'], feeMinor: 450, etaMinutes: 45 }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 100, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(async () => {
    sb.clock.advance(31 * MIN); // past the duplicate-basket window of the case before
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 6, reason: 'Synthetic batch for this case' }), 200);
  });
  afterEach(booksAddUp);

  describe('the customer owes more', () => {
    it('charges exactly the difference on the card used for the order, as its own recognised payment', async () => {
      const { orderId } = await deliveryOrder();
      const before = await original(orderId);
      const sent = sb.fake.calls.createCharge.length;
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const pending = await look(orderId, revision);
      expect(pending).toMatchObject({ operationId: expect.any(String), state: 'pending', deltaMinor: 300, label: { en: 'Payment pending', ar: 'الدفع قيد الانتظار' } });
      expect(sb.fake.calls.createCharge).toHaveLength(sent); // agreed, stored, and nothing sent from inside the approval
      const until = new Date(sb.clock.now().getTime() + 5 * MIN); // Ahmed Salah, 2026-12-24: 5 minutes from the last approval
      expect(await rows(`SELECT kind, status, due_at FROM jobs WHERE payload->>'settlementId' = $1 ORDER BY due_at`, (await settlement(revision)).id))
        .toEqual([{ kind: 'revision.settle', status: 'ready', due_at: sb.clock.now() }, { kind: 'revision.settle', status: 'ready', due_at: until }]);

      await drain(sb);
      expect(sb.fake.calls.createCharge.slice(sent).map((c) => [c.amountMinor, c.paymentMethodRef])).toEqual([[300, 'pm_fake_visa']]);
      expect(await look(orderId, revision)).toMatchObject({ operationId: pending.operationId, state: 'succeeded', deltaMinor: 300 });
      const [paid, ...none] = await topups(revision);
      expect(none).toEqual([]);
      expect(paid).toMatchObject({ status: 'succeeded', amount_minor: 300, attempt_no: 2, credit_reservation_id: null });
      expect(await settlement(revision)).toMatchObject({ state: 'succeeded', provider: 'fake', provider_ref: paid.provider_object_id, settled_at: sb.clock.now() });
      expect(await rows('SELECT payment_attempt_id, refund_reservation_id FROM revision_settlement_links WHERE settlement_id = $1', (await settlement(revision)).id))
        .toEqual([{ payment_attempt_id: paid.id, refund_reservation_id: null }]);
      expect(await journalOf(`capture:${paid.id}`)).toEqual({ kind: 'revision_topup', provider_ref: paid.provider_object_id, lines: { [ACCOUNTS.processorClearing]: 300, [ACCOUNTS.revisionUnapplied]: -300 } });
      expect(await original(orderId)).toEqual(withChange(before, 1));
      expect(await revisionState(revision)).toBe('activated'); // P03-08
      expect(await expectStatus(call(P.buyer1, 'GET', `/v1/operations/${pending.operationId}`), 200)).toMatchObject({ status: 'succeeded' });

      await deliverEvent(sb, 'charge.updated', paid.provider_object_id);
      await deliverEvent(sb, 'charge.updated', paid.provider_object_id);
      await later(HOUR);
      expect(sb.fake.calls.createCharge).toHaveLength(sent + 1);
      expect(await topups(revision)).toHaveLength(1);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await financeAlerts(revision)).toEqual([]);
    });

    it('is finished by a server that starts after the approval', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const restarted = await createSandbox({ pool: db, clock: sb.clock });
      try {
        await drain(restarted);
        expect(restarted.fake.calls.createCharge.map((c) => c.amountMinor)).toEqual([300]);
        await drain(sb);
      } finally { await restarted.app.close(); }
      expect(await settlement(revision)).toMatchObject({ state: 'succeeded' });
      expect(await topups(revision)).toHaveLength(1);
    });

    it('keeps the original order and offers one more try with any saved card after a decline', async () => {
      const { orderId, slotId } = await deliveryOrder();
      const before = await original(orderId);
      const revision = await agreed(orderId, { lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 2 }], deltaMinor: 2120 });
      sb.fake.scriptCharges('fail');
      await drain(sb);
      const until = new Date(sb.clock.now().getTime() + 5 * MIN).toISOString();
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required', step: 'pay', until, label: { en: 'Payment pending' } });
      expect(await look(orderId, revision, P.makerA)).not.toHaveProperty('until');
      expect(await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200)).toMatchObject({ status: 'confirmed', totals: { totalMinor: 2620 }, change: { state: 'settling' } });
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });

      const answer = await expectStatus(pay(orderId, revision), 202);
      expect(answer).toEqual({ operationId: (await settlement(revision)).operation_id, state: 'processing' });
      await drain(sb);
      expect((await topups(revision)).map((a) => [a.attempt_no, a.status, a.payment_method_ref])).toEqual([[2, 'definite_failure', 'pm_fake_visa'], [3, 'succeeded', OTHER_CARD]]);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      await later(10 * MIN); // the time limit of the first decline
      expect(await revisionState(revision)).toBe('activated');
      expect(await original(orderId)).toEqual(withChange(before, 1));
    });

    it('ends the change after the second decline, frees the extra work and leaves the order as it was', async () => {
      const { orderId, slotId } = await deliveryOrder();
      const before = await original(orderId);
      const revision = await agreed(orderId, { lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 2 }], deltaMinor: 2120 });
      sb.fake.scriptCharges('fail', 'fail');
      await drain(sb);
      await expectStatus(pay(orderId, revision), 202);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'payment_failed' });
      expect(await revisionState(revision)).toBe('failed');
      expect(await slotRow(slotId)).toEqual({ held: 0, committed: 1 });
      expect(await original(orderId)).toEqual(before);
      expect((await rows('SELECT recipient_id FROM notifications WHERE event_key = $1', `order.change_failed:${revision.revisionId}`)).map((r) => r.recipient_id).sort()).toEqual([P.makerA, P.buyer1].sort());
      await refused(pay(orderId, revision), 409, 'change_closed');
      expect(await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/changes`), 200)).toMatchObject({ canChange: true }); // another change can be agreed
    });

    it('counts the 5 minutes from the last approval, not from the decline', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const until = new Date(sb.clock.now().getTime() + 5 * MIN).toISOString();
      sb.clock.advance(3 * MIN); // a busy worker
      sb.fake.scriptCharges('fail');
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required', step: 'pay', until });
      await later(2 * MIN);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'payment_window_ended' });
    });

    it('sends nothing when the 5 minutes passed before any worker ran', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const sent = sb.fake.calls.createCharge.length;
      await later(5 * MIN);
      expect(sb.fake.calls.createCharge).toHaveLength(sent);
      expect(await topups(revision)).toEqual([]);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'payment_window_ended' });
    });

    it('ends the change when nobody pays within 5 minutes, to the millisecond', async () => {
      const orderId = await readyOrder();
      const held = await stockHeld();
      const revision = await agreed(orderId, { ...boxes(2), deltaMinor: 1908 });
      sb.fake.scriptCharges('fail');
      await drain(sb);
      await later(5 * MIN - 1);
      expect(await settlement(revision)).toMatchObject({ state: 'action_required' });
      expect(await stockHeld()).toBe(held + 1);
      sb.clock.advance(1);
      await refused(pay(orderId, revision), 410, 'payment_window_expired'); // before any timer has run
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'payment_window_ended' });
      expect(await revisionState(revision)).toBe('failed');
      expect(await stockHeld()).toBe(held);
    });

    it('treats a request that never reached the bank as a decline', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('transport_error');
      await drain(sb);
      expect(await topups(revision)).toMatchObject([{ status: 'definite_failure', failure_code: 'payment_not_dispatched' }]);
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required', step: 'pay' });
      await expectStatus(pay(orderId, revision), 202);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });

    it('waits for the bank step and finishes once the customer has done it', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('requires_action');
      await drain(sb);
      const [attempt] = await topups(revision);
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required', step: 'authenticate', until: new Date(sb.clock.now().getTime() + 5 * MIN).toISOString() });
      await refused(call(P.makerA, 'GET', `${at(orderId, revision)}/payment-action`), 404, 'order_not_found');
      await refused(pay(orderId, revision), 409, 'attempt_in_progress'); // another card would be a second charge
      const action = await expectStatus(call(P.buyer1, 'GET', `${at(orderId, revision)}/payment-action`), 200);
      expect(action).toMatchObject({ provider: 'fake', clientSecret: `${attempt.provider_object_id}_secret_sandbox` });
      sb.fake.settleCharge(attempt.provider_object_id, 'succeeded');
      expect(await expectStatus(call(P.buyer1, 'POST', `${at(orderId, revision)}/payment-action/complete`, {}), 202)).toMatchObject({ operationId: (await settlement(revision)).operation_id });
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      for (const table of ['audit_events', 'notifications', 'jobs', 'commands', 'revision_settlements']) {
        expect(await rows(`SELECT 1 FROM ${table} t WHERE to_jsonb(t)::text LIKE '%_secret_sandbox%'`), table).toEqual([]);
      }
    });

    it('cancels an unfinished bank step at the bank when its time is up', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('requires_action');
      await drain(sb);
      await later(5 * MIN);
      const [attempt] = await topups(revision);
      expect((await sb.fake.retrievePayment(attempt.provider_object_id)).status).toBe('canceled');
      expect(attempt).toMatchObject({ status: 'definite_failure', failure_code: 'payment_canceled' });
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'payment_window_ended' });
      await refused(call(P.buyer1, 'GET', `${at(orderId, revision)}/payment-action`), 409, 'payment_action_unavailable');
    });

    it('finds a payment whose answer was lost, and never charges again', async () => {
      const { orderId, slotId } = await deliveryOrder();
      const revision = await agreed(orderId, { lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 2 }], deltaMinor: 2120 });
      const captured = sb.fake.chargeCount();
      sb.fake.scriptCharges('lost_response');
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'unknown', label: { en: 'Payment pending' } });
      expect(await slotRow(slotId)).toMatchObject({ held: 1, committed: 1 });
      await refused(pay(orderId, revision), 409, 'attempt_in_progress');
      await later(MIN);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(sb.fake.chargeCount()).toBe(captured + 1);
      expect(await topups(revision)).toHaveLength(1);
      expect(await financeAlerts(revision)).toEqual([]);
    });

    it('keeps the extra food held while the result is unknown and tells Finance once, after 15 minutes', async () => {
      const orderId = await readyOrder();
      const held = await stockHeld();
      const before = await original(orderId);
      const revision = await agreed(orderId, { ...boxes(2), deltaMinor: 1908 });
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [attempt] = await topups(revision);
      const sent = sb.fake.calls.createCharge.length;
      await later(15 * MIN - 1);
      expect(await financeAlerts(revision)).toEqual([]);
      await later(1);
      const alerts = await financeAlerts(revision);
      expect(alerts.length).toBeGreaterThan(0);
      expect(new Set(alerts.map((a) => a.recipient_id)).size).toBe(alerts.length);
      expect(alerts[0].payload).toEqual({ orderId, revisionId: revision.revisionId, reason: 'outcome_unknown' });
      expect(await rows(`SELECT 1 FROM audit_events WHERE action = 'order.change_settlement_review' AND subject_id = $1`, revision.revisionId)).toHaveLength(1);
      await later(3 * HOUR);
      expect(await financeAlerts(revision)).toHaveLength(alerts.length);
      expect(await stockHeld()).toBe(held + 1);
      expect(await revisionState(revision)).toBe('settling');
      expect(sb.fake.calls.createCharge).toHaveLength(sent);
      expect(await original(orderId)).toEqual(before);
      sb.fake.settleCharge(attempt.provider_object_id, 'succeeded');
      await deliverEvent(sb, 'charge.updated', attempt.provider_object_id);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });

    it.each([
      ['the change has ended', false, 'failed'], ['the second try has paid', true, 'succeeded'],
    ])('returns a first payment that the bank reports as paid only after %s', async (_when, retried, state) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const first = await wronglyDeclined(revision);
      if (retried) await expectStatus(pay(orderId, revision), 202);
      await drain(sb);
      await later(5 * MIN);
      expect(await look(orderId, revision)).toMatchObject({ state });
      sb.fake.settleCharge(first.provider_object_id, 'succeeded');
      for (let copy = 0; copy < 2; copy++) await deliverEvent(sb, 'charge.updated', first.provider_object_id);
      await drain(sb);
      expect(await refundsOf(orderId)).toMatchObject([{ remedy_key: `return-capture:${first.id}`, amount_minor: 300, settled: true }]);
      expect(await look(orderId, revision)).toMatchObject({ state, returned: true });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it('keeps the change when the first payment turns out to be paid while the customer may still try again', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const first = await wronglyDeclined(revision);
      sb.fake.settleCharge(first.provider_object_id, 'succeeded');
      await deliverEvent(sb, 'charge.updated', first.provider_object_id);
      await drain(sb);
      await refused(pay(orderId, revision), 409, 'already_paid');
      await later(5 * MIN);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await refundsOf(orderId)).toEqual([]);
    });

    it('takes a payment only from the customer, for this version, on their own card, and no status from anyone', async () => {
      const other = await readyOrder(2);
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      await refused(pay(orderId, revision), 409, 'attempt_in_progress'); // the order's card is about to be tried
      sb.fake.scriptCharges('fail');
      await drain(sb);
      await refused(pay(orderId, revision, {}, P.makerA), 404, 'order_not_found');
      await refused(pay(orderId, revision, {}, P.buyer2), 404, 'order_not_found');
      await refused(pay(orderId, revision, {}, null), 401, 'unauthenticated');
      await refused(call(P.buyer2, 'GET', `${at(orderId, revision)}/settlement`), 404, 'order_not_found');
      await refused(pay(orderId, revision, { expectedVersion: 3 }), 409, 'revision_changed');
      await refused(pay(orderId, revision, { paymentMethodRef: 'pm_fake_stranger' }), 422, 'payment_method_not_owned');
      for (const extra of [{ state: 'succeeded' }, { amountMinor: 1 }, { deltaMinor: 1 }]) await refused(pay(orderId, revision, extra), 422, 'invalid_request');
      await refused(pay(other, revision), 404, 'revision_not_found');
      expect(await topups(revision)).toHaveLength(1);
      const key = randomUUID();
      const first = await expectStatus(pay(orderId, revision, {}, P.buyer1, key), 202);
      expect(await expectStatus(pay(orderId, revision, {}, P.buyer1, key), 202)).toEqual(first);
      await drain(sb);
      expect(await topups(revision)).toHaveLength(2);
    });

    it('makes one payment when two devices pay at the same moment', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('fail');
      await drain(sb);
      const [one, other] = await behind(orderId, [() => pay(orderId, revision), () => pay(orderId, revision, { paymentMethodRef: 'pm_fake_visa' })]);
      expect([one.status, other.status, other.body.error.code]).toEqual([202, 409, 'attempt_in_progress']);
      await drain(sb);
      expect((await topups(revision)).map((a) => a.status)).toEqual(['definite_failure', 'succeeded']);
    });

    it('collects nothing when the original payment has been returned or is under review', async () => {
      const reviewed = await readyOrder(2);
      const returned = await readyOrder();
      const [capture] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', returned);
      const first = await agreed(returned, { deltaMinor: 300 });
      await withTx(db, (tx) => requestRefund(tx, { remedyKey: `synthetic:${returned}`, sellerOrderId: returned, attemptId: capture.id, amountMinor: 1908, currency: 'USD', reason: 'manual_refund', now: sb.clock.now() }));
      const second = await agreed(reviewed, { deltaMinor: 301 }); // two boxes: every cent on one is two
      await db.query(`INSERT INTO payment_reconciliation_exceptions (exception_key, provider, provider_account, environment, provider_object_id, seller_order_id, reason, opened_at)
        VALUES ($1, 'fake', $2, 'test', 'pi_synthetic', $3, 'charge_amount_mismatch', $4)`, [randomUUID(), sb.fake.account, reviewed, sb.clock.now()]);
      const sent = sb.fake.calls.createCharge.length;
      await drain(sb);
      expect(sb.fake.calls.createCharge).toHaveLength(sent);
      expect(await look(returned, first)).toMatchObject({ state: 'failed', reason: 'original_payment_returned' });
      expect(await look(reviewed, second)).toMatchObject({ state: 'failed', reason: 'original_payment_under_review' });
    });
  });

  describe('what each side sees', () => {
    it('refuses an increase the bank would not charge before anyone approves it', async () => {
      const orderId = await readyOrder();
      const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: 1, note: 'Synthetic change' }), 201);
      const propose = (deltaMinor: number) => call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: 1, changeId, deltaMinor });
      for (const deltaMinor of [1, 49]) expect(await refused(propose(deltaMinor), 422, 'increase_below_minimum')).toMatchObject({ minimumMinor: 50, currency: 'USD' });
      expect(await rows('SELECT 1 FROM order_revisions WHERE seller_order_id = $1', orderId)).toEqual([]);
      const revision = await expectStatus(propose(50), 201);
      for (const person of [P.buyer1, P.makerA]) await expectStatus(vote(orderId, revision, person), 200);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded', deltaMinor: 50 });
    });

    it('ends a change below the minimum cleanly when it was agreed before the rule', async () => {
      const orderId = await readyOrder();
      const revision = await halfAgreed(orderId, { deltaMinor: 60 });
      await db.query('ALTER TABLE order_revisions DISABLE TRIGGER USER');
      try { await db.query('UPDATE order_revisions SET delta_minor = 30 WHERE id = $1', [revision.revisionId]); }
      finally { await db.query('ALTER TABLE order_revisions ENABLE TRIGGER USER'); }
      await expectStatus(vote(orderId, revision, P.makerA), 200);
      const sent = sb.fake.calls.createCharge.length;
      await drain(sb);
      expect(sb.fake.calls.createCharge).toHaveLength(sent);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'increase_below_minimum' });
      expect(await revisionState(revision)).toBe('failed');
    });

    it.each(['payment_failed', 'payment_window_ended', 'original_payment_returned', 'original_payment_under_review', 'refund_exceeds_payment'])('gives the maker one neutral reason for %s', async (reason) => {
      const orderId = await readyOrder();
      const [capture] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      const revision = await agreed(orderId, { deltaMinor: reason === 'refund_exceeds_payment' ? -300 : 300 });
      const refundFirst = (amountMinor: number) => withTx(db, (tx) => requestRefund(tx, { remedyKey: `synthetic:${orderId}`, sellerOrderId: orderId, attemptId: capture.id, amountMinor,
        currency: 'USD', reason: 'manual_refund', now: sb.clock.now() }));
      if (reason === 'payment_failed') sb.fake.scriptCharges('fail', 'fail');
      if (reason === 'payment_window_ended') sb.fake.scriptCharges('fail');
      if (reason === 'original_payment_returned') await refundFirst(1908);
      if (reason === 'refund_exceeds_payment') await refundFirst(1700);
      if (reason === 'original_payment_under_review') await db.query(`INSERT INTO payment_reconciliation_exceptions (exception_key, provider, provider_account, environment, provider_object_id, seller_order_id, reason, opened_at)
        VALUES ($1, 'fake', $2, 'test', 'pi_synthetic', $3, 'charge_amount_mismatch', $4)`, [randomUUID(), sb.fake.account, orderId, sb.clock.now()]);
      await drain(sb);
      if (reason === 'payment_failed') { await pay(orderId, revision); await drain(sb); }
      if (reason === 'payment_window_ended') await later(6 * MIN);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason });
      expect(await look(orderId, revision, P.makerA)).toMatchObject({ state: 'failed', reason: 'payment_not_completed' });
      const { operation_id: operation } = await settlement(revision);
      for (const person of [P.buyer1, P.makerA]) {
        expect((await expectStatus(call(person, 'GET', `/v1/operations/${operation}`), 200)).result).toMatchObject({ code: 'payment_not_completed' });
      }
    });

    it('shows the settlement on the order, and never lists the extra payment as a payment for the order', async () => {
      const orderId = await readyOrder();
      const paid = (await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200)).payment;
      const revision = await agreed(orderId, { deltaMinor: 300 });
      await notYetActive(orderId, revision);
      const { operation_id: operationId } = await settlement(revision);
      const change = async (person: string) => (await expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200)).change;
      for (const person of [P.buyer1, P.makerA]) {
        expect(await change(person)).toMatchObject({ state: 'settling', settlement: { operationId, state: 'pending', label: { en: 'Payment pending', ar: 'الدفع قيد الانتظار' } } });
      }
      sb.fake.scriptCharges('fail');
      await drain(sb);
      await expectStatus(pay(orderId, revision), 202);
      await drain(sb);
      expect(await change(P.buyer1)).toMatchObject({ settlement: { state: 'succeeded', label: { en: 'Payment received' } } });
      await handOver(orderId); // the change never became the agreement, so the extra payment goes back
      await drain(sb);
      for (const person of [P.buyer1, P.makerA]) {
        const { payment } = await expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200);
        expect(payment.attempts.map((a: Row) => [a.attemptNo, a.amountMinor, a.status])).toEqual([[1, 1908, 'succeeded']]);
        expect(payment.refunds).toEqual(paid.refunds);
      }
      const maker = await look(orderId, revision, P.makerA);
      for (const key of ['step', 'until', 'returned']) expect(maker).not.toHaveProperty(key);
    });

    it('never counts an extra payment in what the checkout charged, whether it settled or went back', async () => {
      const orderId = await readyOrder();
      const [{ intent }] = await rows('SELECT s.client_intent_id AS intent FROM checkout_sessions s JOIN seller_orders o ON o.session_id = s.id WHERE o.id = $1', orderId);
      const charged = async () => (await expectStatus(call(P.buyer1, 'GET', `/v1/checkout-intents/${intent}`), 200)).orders.map((o: Row) => [o.totalMinor, o.chargedMinor]);
      expect(await charged()).toEqual([[1908, 1908]]);
      const revision = await agreed(orderId, { deltaMinor: 300 });
      await notYetActive(orderId, revision);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await charged()).toEqual([[1908, 1908]]);
      await handOver(orderId);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', returned: true });
      expect(await charged()).toEqual([[1908, 1908]]);
    });

    it('settles one change at a time, and a later change after a declined one', async () => {
      const orderId = await readyOrder();
      const before = await original(orderId);
      const first = await agreed(orderId, { deltaMinor: 300 });
      await refused(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: first.version, note: 'Another one' }), 409, 'change_settling');
      sb.fake.scriptCharges('fail', 'fail');
      await drain(sb);
      await expectStatus(pay(orderId, first), 202);
      await drain(sb);
      const second = await agreed(orderId, { deltaMinor: 200 });
      const third = await drain(sb).then(() => look(orderId, second));
      expect(third).toMatchObject({ version: second.version, state: 'succeeded', deltaMinor: 200 });
      expect(await look(orderId, first)).toMatchObject({ state: 'failed', reason: 'payment_failed' });
      expect((await rows('SELECT attempt_no, amount_minor, status FROM payment_attempts WHERE seller_order_id = $1 ORDER BY 1', orderId)).map((a) => Object.values(a)))
        .toEqual([[1, 1908, 'succeeded'], [2, 300, 'definite_failure'], [3, 300, 'definite_failure'], [4, 200, 'succeeded']]);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await original(orderId)).toEqual(withChange(before, 1));
    });

    it('lists a settlement job that gave up to the staff of its own market', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const { id } = await settlement(revision);
      await db.query(`UPDATE jobs SET status = 'dead' WHERE kind = 'revision.settle' AND payload->>'settlementId' = $1`, [id]);
      const inbox = await expectStatus(call(P.founderA, 'GET', `/v1/ops/payment-review?marketId=${MARKET}&view=finance`), 200);
      expect(inbox.deadJobs.filter((j: Row) => j.operationKey.includes(id))).toMatchObject([1, 2].map(() => ({ kind: 'revision.settle', marketId: MARKET })));
      await db.query(`UPDATE jobs SET status = 'ready' WHERE kind = 'revision.settle' AND payload->>'settlementId' = $1`, [id]);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });
  });

  describe('nothing to pay', () => {
    it('records a receipt without a charge, a refund or a posting', async () => {
      const orderId = await readyOrder();
      const before = [await original(orderId), await balances(orderId), sb.fake.calls.createCharge.length, sb.fake.calls.createRefund.length];
      const revision = await agreed(orderId, { deltaMinor: 0, description: 'With a green ribbon' });
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded', deltaMinor: 0, receipt: 'no_charge' });
      expect(await settlement(revision)).toMatchObject({ state: 'succeeded', journal_id: null, provider_ref: null });
      expect(await rows('SELECT 1 FROM revision_settlement_links WHERE seller_order_id = $1', orderId)).toEqual([]);
      expect([await original(orderId), await balances(orderId), sb.fake.calls.createCharge.length, sb.fake.calls.createRefund.length]).toEqual([withChange(before[0] as Awaited<ReturnType<typeof original>>, 0), ...before.slice(1)]);
      await refused(pay(orderId, revision), 409, 'nothing_to_pay');
    });
  });

  describe('the customer owes less', () => {
    it('returns exactly the difference from the original payment, once', async () => {
      const { orderId } = await deliveryOrder();
      const before = await original(orderId);
      const revision = await agreed(orderId, { deltaMinor: -300 });
      expect(await look(orderId, revision)).toMatchObject({ state: 'pending', deltaMinor: -300, label: { en: 'Refund pending' } });
      await drain(sb);
      const [refund, ...none] = await refundsOf(orderId);
      expect(none).toEqual([]);
      expect(refund).toMatchObject({ amount_minor: 300, credit_minor: 0, reason: 'order_change_reduction', status: 'settled', settled: true, payment_attempt_id: before.payment[0].id });
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await journalOf(`revision:${revision.revisionId}`)).toMatchObject({ kind: 'revision_reduction', lines: { [ACCOUNTS.revisionUnapplied]: 300, [ACCOUNTS.refundObligation]: -300 } });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
      expect(await original(orderId)).toEqual(withChange(before, 1));
      const [sent] = await rows('SELECT provider_object_id FROM refunds WHERE reservation_id = $1', refund.id);
      await deliverEvent(sb, 'refund.updated', sent.provider_object_id);
      await later(HOUR);
      expect(await refundsOf(orderId)).toHaveLength(1);
      expect(await revisionState(revision)).toBe('activated');
    });

    it('sends a refund whose answer was lost only once', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      sb.fake.scriptRefunds('lost_response');
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'processing', label: { en: 'Refund pending' } });
      await later(MIN);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect((await sb.fake.listTransactions({ from: new Date(0), to: new Date(sb.clock.now().getTime() + HOUR) })).filter((t) => t.kind === 'refund' && t.amountMinor === -300)).not.toHaveLength(0);
      expect(await refundsOf(orderId)).toMatchObject([{ amount_minor: 300, settled: true }]);
      expect(await rows('SELECT 1 FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1', orderId)).toHaveLength(1);
    });

    it('tells Finance at once about a refund the bank refused, and finishes when Finance sends it again', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      sb.fake.scriptRefunds('fail');
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required' });
      expect(await look(orderId, revision)).not.toHaveProperty('step');
      const alerts = await financeAlerts(revision);
      expect(alerts[0].payload).toMatchObject({ reason: 'refund_failed' });
      expect(await revisionState(revision)).toBe('settling');
      const [failed] = await rows(`SELECT r.id FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1`, orderId);
      await expectStatus(call(P.founderA, 'POST', `/v1/ops/refunds/${failed.id}/retry`, { reason: 'Verified failed send' }), 201);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      expect(await refundsOf(orderId)).toMatchObject([{ amount_minor: 300, settled: true }]);
    });

    it('records and tells Finance once when the bank refuses the refund a second time', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      sb.fake.scriptRefunds('fail', 'fail');
      await drain(sb);
      const alerts = await financeAlerts(revision);
      const [failed] = await rows(`SELECT r.id FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1`, orderId);
      await expectStatus(call(P.founderA, 'POST', `/v1/ops/refunds/${failed.id}/retry`, { reason: 'Verified failed send' }), 201);
      await drain(sb);
      expect(await rows(`SELECT r.status FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1`, orderId))
        .toEqual(expect.arrayContaining([{ status: 'superseded' }, { status: 'failed' }]));
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required' });
      expect(await rows(`SELECT reason FROM audit_events WHERE action = 'order.change_settlement_review' AND subject_id = $1`, revision.revisionId)).toEqual([{ reason: 'refund_failed' }]);
      expect(await financeAlerts(revision)).toHaveLength(alerts.length);
    });

    it('tells Finance once when a refund stays unresolved for 15 minutes', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      sb.fake.scriptRefunds('pending');
      await drain(sb);
      await later(15 * MIN - 1);
      expect(await financeAlerts(revision)).toEqual([]);
      await later(1);
      const alerts = await financeAlerts(revision);
      expect(alerts[0].payload).toMatchObject({ reason: 'outcome_unknown' });
      await later(HOUR);
      expect(await financeAlerts(revision)).toHaveLength(alerts.length);
    });

    it('ends the change when earlier refunds leave too little of the original payment', async () => {
      const orderId = await readyOrder();
      const [capture] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      const revision = await agreed(orderId, { deltaMinor: -300 });
      await withTx(db, (tx) => requestRefund(tx, { remedyKey: `synthetic:${orderId}`, sellerOrderId: orderId, attemptId: capture.id, amountMinor: 1609, currency: 'USD', reason: 'manual_refund', now: sb.clock.now() }));
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'refund_exceeds_payment' });
      expect(await revisionState(revision)).toBe('failed');
      expect((await refundsOf(orderId)).map((r) => r.amount_minor)).toEqual([1609]);
    });
  });

  describe('the order ends or leaves first', () => {
    it('collects nothing once the food has been handed over', async () => {
      const orderId = await readyOrder();
      const held = await stockHeld();
      const revision = await agreed(orderId, { ...boxes(2), deltaMinor: 1908 });
      const sent = sb.fake.calls.createCharge.length;
      await handOver(orderId);
      await drain(sb);
      expect(sb.fake.calls.createCharge).toHaveLength(sent);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_ended' });
      expect(await revisionState(revision)).toBe('failed');
      expect(await stockHeld()).toBe(held);
      expect(await orderRow(orderId)).toMatchObject({ status: 'completed', total_minor: 1908 });
    });

    it.each(['handed over', 'cancelled by the maker'])('returns an extra payment in full that succeeds after the order was %s', async (how) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [attempt] = await topups(revision);
      if (how === 'handed over') await handOver(orderId); else await makerCancel(orderId);
      sb.fake.settleCharge(attempt.provider_object_id, 'succeeded');
      await deliverEvent(sb, 'charge.updated', attempt.provider_object_id);
      await later(MIN);
      await deliverEvent(sb, 'charge.updated', attempt.provider_object_id);
      await later(MIN);
      expect((await refundsOf(orderId)).filter((r) => r.payment_attempt_id === attempt.id)).toMatchObject([{ amount_minor: 300, status: 'settled', settled: true }]);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_ended', returned: true });
      expect(await revisionState(revision)).toBe('failed');
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
      expect(await journalOf(`capture:${attempt.id}`)).toMatchObject({ kind: 'capture_to_return' });
    });

    it('cancels an extra payment that is still open at the bank when the order ends', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('requires_action');
      await drain(sb);
      await handOver(orderId);
      await drain(sb);
      const [attempt] = await topups(revision);
      expect((await sb.fake.retrievePayment(attempt.provider_object_id)).status).toBe('canceled');
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_ended' });
    });

    it('returns an extra payment that succeeded but never became part of the order', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      await notYetActive(orderId, revision);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      const [attempt] = await topups(revision);
      await handOver(orderId);
      await drain(sb);
      expect(await refundsOf(orderId)).toMatchObject([{ remedy_key: `return-capture:${attempt.id}`, amount_minor: 300, settled: true }]);
      expect(await rows('SELECT payment_attempt_id FROM revision_settlement_compensations WHERE seller_order_id = $1', orderId)).toEqual([{ payment_attempt_id: attempt.id }]);
      expect(await revisionState(revision)).toBe('failed');
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_ended', returned: true });
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.makerPayable]: -(await orderRow(orderId)).maker_payable_minor });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      await later(HOUR);
      expect(await refundsOf(orderId)).toHaveLength(1);
    });

    it('tells Finance when the bank refuses to return an extra payment, and closes it once it is sent again', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      await notYetActive(orderId, revision);
      await drain(sb);
      sb.fake.scriptRefunds('fail');
      await handOver(orderId);
      await drain(sb);
      expect(await revisionState(revision)).toBe('failed');
      expect((await financeAlerts(revision))[0].payload).toMatchObject({ reason: 'refund_failed' });
      const [failed] = await rows(`SELECT r.id FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1`, orderId);
      await expectStatus(call(P.founderA, 'POST', `/v1/ops/refunds/${failed.id}/retry`, { reason: 'Verified failed send' }), 201);
      await drain(sb);
      expect(await refundsOf(orderId)).toMatchObject([{ amount_minor: 300, settled: true }]);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
    });

    it('stops an increase for more food at departure, and not one for the price alone', async () => {
      const more = await deliveryOrder();
      const food = await agreed(more.orderId, { lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 2 }], deltaMinor: 2120 });
      await depart(more.orderId);
      await drain(sb);
      expect(await look(more.orderId, food)).toMatchObject({ state: 'failed', reason: 'order_left' });
      expect(await slotRow(more.slotId)).toEqual({ held: 0, committed: 1 });
      sb.clock.advance(31 * MIN);
      const priced = await deliveryOrder();
      const price = await agreed(priced.orderId, { deltaMinor: 300 });
      await depart(priced.orderId);
      await drain(sb);
      expect(await look(priced.orderId, price)).toMatchObject({ state: 'succeeded' });
    });

    it('still returns an agreed discount after the handover, and nothing for less food', async () => {
      const discounted = await readyOrder();
      const discount = await agreed(discounted, { deltaMinor: -300 });
      await handOver(discounted);
      await drain(sb);
      expect(await look(discounted, discount)).toMatchObject({ state: 'succeeded' });
      expect(await refundsOf(discounted)).toMatchObject([{ amount_minor: 300, settled: true }]);
      sb.clock.advance(31 * MIN);
      const smaller = await readyOrder(2);
      const less = await agreed(smaller, { ...boxes(1), deltaMinor: -1908 });
      await handOver(smaller);
      await drain(sb);
      expect(await look(smaller, less)).toMatchObject({ state: 'failed', reason: 'order_ended' });
      expect(await refundsOf(smaller)).toEqual([]);
      expect(await orderRow(smaller)).toMatchObject({ status: 'completed', total_minor: 3816 });
    });

    it('asks Finance, once, when the original food was handed over after a refund for less food', async () => {
      const orderId = await readyOrder(2);
      const revision = await agreed(orderId, { ...boxes(1), deltaMinor: -1908 });
      await notYetActive(orderId, revision);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      await handOver(orderId);
      await drain(sb);
      const alerts = await financeAlerts(revision);
      expect(alerts[0].payload).toMatchObject({ reason: 'refunded_before_handover' });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied); // the lower price stands and is split (DL-52, P03-08)
      await later(HOUR);
      expect(await financeAlerts(revision)).toHaveLength(alerts.length);
      expect(await refundsOf(orderId)).toHaveLength(1);
    });

    it.each(['before', 'after'])('keeps the original price when the refund for less food is confirmed as failed %s the original food is handed over', async (when) => {
      const orderId = await readyOrder(2);
      const revision = await agreed(orderId, { ...boxes(1), deltaMinor: -1908 });
      sb.fake.scriptRefunds(when === 'before' ? 'fail' : 'pending');
      await drain(sb);
      await handOver(orderId);
      await drain(sb);
      const [refund] = await rows('SELECT r.id, r.provider_object_id FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1', orderId);
      if (when === 'after') {
        expect(await revisionState(revision)).toBe('settling');
        sb.fake.settleRefund(refund.provider_object_id, 'failed');
        expect((await deliverEvent(sb, 'refund.updated', refund.provider_object_id)).status).toBe(200);
        await drain(sb);
      }
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_ended' });
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.makerPayable]: -3024 });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
      // Nobody can send it again.
      await refused(call(P.founderA, 'POST', `/v1/ops/refunds/${refund.id}/retry`, { reason: 'Verified failed send' }), 409, 'refund_no_longer_owed');
      expect((await refundsOf(orderId)).map((r) => [r.status, r.settled])).toEqual([['failed', false]]);
    });

    it('still owes an agreed discount whose refund failed, also after the handover', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      sb.fake.scriptRefunds('fail');
      await drain(sb);
      await handOver(orderId);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'action_required' });
      const [refund] = await rows('SELECT r.id FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1', orderId);
      await expectStatus(call(P.founderA, 'POST', `/v1/ops/refunds/${refund.id}/retry`, { reason: 'Verified failed send' }), 201);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });

    // What stays owed depends on what the cancellation counted, never on whether the bank answers before or after it.
    describe.each([['before', 'refused'], ['after', 'refused'], ['before', 'paid'], ['after', 'paid']] as const)('the bank answers %s the cancellation: %s', (when, answer) => {
      it.each([
        ['maker', 'before', 'less food', -1908], ['maker', 'after', 'less food', -1908], ['customer', 'before', 'less food', -1908], ['customer', 'after', 'less food', -1908],
        ['maker', 'before', 'a lower price', -303], ['maker', 'after', 'a lower price', -303], ['customer', 'before', 'a lower price', -303], ['customer', 'after', 'a lower price', -303],
      ] as const)('the %s cancels %s departure, %s', async (who, departure, what, deltaMinor) => {
        const orderId = await readyDelivery();
        const revision = await agreed(orderId, { ...(what === 'less food' ? boxes(1) : {}), deltaMinor });
        sb.fake.scriptRefunds('pending');
        await drain(sb);
        if (departure === 'after') await depart(orderId);
        await drain(sb);
        const sent = await refundRow(orderId);
        const bank = () => bankAnswers(sent.provider_object_id, answer === 'paid' ? 'succeeded' : 'failed');
        if (when === 'before') await bank();
        if (who === 'maker') await makerCancel(orderId); else await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
        await drain(sb);
        if (when === 'after') await bank();

        const lessFoodLeft = what === 'less food' && departure === 'after';
        const dropped = answer === 'refused' && lessFoodLeft && (who === 'customer' || when === 'before');
        if (answer === 'refused') {
          if (dropped) await refused(retryRefund(sent.id), 409, 'refund_no_longer_owed');
          else {
            expect(await alertReasons(revision)).toContain('refund_failed');
            await expectStatus(retryRefund(sent.id), 201);
          }
          await drain(sb);
        }
        const reduction = dropped ? 0 : -deltaMinor;
        const counted = who === 'maker' ? 4266 : departure === 'before' ? 450 : 0;
        // P03-08: paid before the cancellation it took effect, and the fee or the price in force comes on top. A discount after departure is split.
        const active = when === 'before' && answer === 'paid' && !lessFoodLeft;
        expect(await returned(orderId)).toBe(active && who === 'customer' ? reduction + counted : Math.max(reduction, counted));
        const left = await balances(orderId);
        expect(left[ACCOUNTS.revisionUnapplied] ?? 0).toBe(active || counted === 0 ? 0 : Math.max(0, reduction - counted));
        expect(left).not.toHaveProperty(ACCOUNTS.refundObligation);
        expect(await look(orderId, revision)).toMatchObject({ state: dropped || (!active && counted >= reduction) ? 'failed' : 'succeeded' }); // counted in full: the change is closed
      });
    });

    it.each([['a lower price', -303, 303], ['less food', -1908, 0], ['a higher price', 303, 0]] as const)('%s, not sent yet when the customer cancels after departure', async (what, deltaMinor, given) => {
      const orderId = await readyDelivery();
      const revision = await agreed(orderId, { ...(what === 'less food' ? boxes(1) : {}), deltaMinor });
      await depart(orderId);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect(await returned(orderId)).toBe(given);
      expect(await topups(revision)).toEqual([]);
      expect(await look(orderId, revision)).toMatchObject({ state: given ? 'succeeded' : 'failed' });
      expect((await balances(orderId))[ACCOUNTS.revisionUnapplied] ?? 0).toBe(0); // the discount is split (P03-08)
      expect(await alertReasons(revision)).toEqual([]);
    });

    it('gives everything back when the maker cancels after a refund for less food was dropped', async () => {
      const orderId = await readyDelivery();
      const revision = await agreed(orderId, { ...boxes(1), deltaMinor: -1908 });
      sb.fake.scriptRefunds('fail');
      await drain(sb);
      await depart(orderId);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_left' });
      await makerCancel(orderId);
      await drain(sb);
      expect(await returned(orderId)).toBe(4266);
      for (const account of [ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation]) expect(await balances(orderId)).not.toHaveProperty(account);
      await refused(retryRefund((await refundRow(orderId)).id), 409, 'refund_no_longer_owed');
    });

    it('lets Finance return the whole payment after a refund for less food was dropped, and never more', async () => {
      const orderId = await readyOrder(2);
      await agreed(orderId, { ...boxes(1), deltaMinor: -1908 });
      sb.fake.scriptRefunds('fail');
      await drain(sb);
      await handOver(orderId);
      await drain(sb);
      const order = (tx: Tx) => lockOrder(tx, orderId);
      expect(await withTx(db, async (tx) => remainingCash(tx, await order(tx), await lockRemedyCapture(tx, await order(tx)), 'all'))).toBe(3816);
      const [capture] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      const ask = (key: string, amountMinor: number) => withTx(db, (tx) => requestRefund(tx, { remedyKey: `synthetic:${key}:${orderId}`, sellerOrderId: orderId, attemptId: capture.id, amountMinor,
        currency: 'USD', reason: 'manual_refund', now: sb.clock.now() }));
      await ask('all', 3816);
      await expect(ask('more', 1)).rejects.toMatchObject({ code: 'refund_exceeds_capture' });
    });

    it('counts a dropped refund again when the bank reports it as paid after all', async () => {
      const orderId = await readyDelivery();
      const revision = await agreed(orderId, { ...boxes(1), deltaMinor: -1908 });
      sb.fake.scriptRefunds('fail');
      await drain(sb);
      await depart(orderId);
      await drain(sb);
      const { provider_object_id: ref } = await refundRow(orderId);
      const snapshot = { ...await sb.fake.retrieveRefund(ref), status: 'succeeded' as const };
      expect(await withTx(db, (tx) => applyRefundSnapshot(tx, { snapshot, now: sb.clock.now() }))).toBe('mismatch');
      expect(await rows('SELECT reason, status FROM payment_reconciliation_exceptions WHERE seller_order_id = $1', orderId)).toEqual([{ reason: 'refund_success_after_failure', status: 'open' }]);
      const [capture] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      expect(await withTx(db, async (tx) => remainingCash(tx, await lockOrder(tx, orderId), { id: capture.id, amountMinor: 4266 }, 'all'))).toBe(2358);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed' });
      // A cancellation returns what is left and no more, and Finance sees the difference (P03-12).
      const canceled = await expectStatus(command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition: 'waste' }), 200);
      expect(canceled).toMatchObject({ status: 'canceled', cancellation: { kind: 'maker', refundDueMinor: 2358 } });
      expect((await rows('SELECT reason, status FROM payment_reconciliation_exceptions WHERE seller_order_id = $1 ORDER BY reason', orderId)))
        .toEqual([{ reason: 'cancel_refund_limited', status: 'open' }, { reason: 'refund_success_after_failure', status: 'open' }]);
      await drain(sb);
      expect(await returned(orderId)).toBe(2358);
      expect(1908 + await returned(orderId)).toBe(4266); // with the refund the bank paid after all: the whole payment, and not more
      expect(await rows('SELECT status FROM payment_reconciliation_exceptions WHERE seller_order_id = $1', orderId)).toEqual([{ status: 'open' }, { status: 'open' }]);
    });

    it.each([['at once', 'failed'], ['at once', 'succeeded'], ['after a look-up', 'failed'], ['after a look-up', 'succeeded']] as const)('returns a first payment the bank corrected to paid while the second was open (order ends %s, second payment %s)', async (when, answer) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { ...boxes(2), deltaMinor: 1908 });
      const active = when !== 'at once'; // the later look-up makes the change the agreement (P03-08); then only the second payment is one too many
      if (!active) await notYetActive(orderId, revision);
      const extras = () => rows('SELECT state FROM revision_holds WHERE revision_id = $1', revision.revisionId);
      expect(await extras()).toEqual([{ state: 'held' }]);
      const first = await wronglyDeclined(revision);
      sb.fake.scriptCharges('processing');
      await expectStatus(pay(orderId, revision), 202);
      await drain(sb);
      const second = (await topups(revision))[1];
      const uncertain = vi.spyOn(sb.fake, 'cancelPayment').mockResolvedValue('uncertain');
      try {
        await later(6 * MIN);
        sb.fake.settleCharge(first.provider_object_id, 'succeeded');
        await deliverEvent(sb, 'charge.updated', first.provider_object_id);
        await drain(sb);
        expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
        if (when !== 'at once') await later(20 * MIN);
        await handOver(orderId);
        await drain(sb);
      } finally { uncertain.mockRestore(); }
      // The order's end is enough: none of this waits for the second payment. A change that is not settling does not hold the payout.
      const back = async () => (await refundsOf(orderId)).map((r) => [r.payment_attempt_id, r.amount_minor, r.settled]).sort();
      expect(await back()).toEqual(active ? [] : [[first.id, 1908, true]]);
      expect(await revisionState(revision)).toBe(active ? 'activated' : 'failed');
      expect(await extras()).toEqual([{ state: active ? 'committed' : 'released' }]);
      sb.fake.settleCharge(second.provider_object_id, answer);
      await deliverEvent(sb, 'charge.updated', second.provider_object_id);
      for (let i = 0; i < 4; i++) await later(12 * HOUR);
      expect(await back()).toEqual([...(active ? [] : [[first.id, 1908, true]]), ...(answer === 'succeeded' ? [[second.id, 1908, true]] : [])].sort());
      expect(await look(orderId, revision)).toMatchObject(active ? { state: 'succeeded' } : { state: 'failed', reason: 'order_ended', returned: true });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it('ends the change and frees the extra food with a payment that is no longer sent', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { ...boxes(2), deltaMinor: 1908 });
      const [{ id }] = await rows('SELECT id FROM revision_settlements WHERE revision_id = $1', revision.revisionId);
      const attempt = (await withTx(db, (tx) => advanceSettlement(tx, sb.deps, id)))!;
      await handOver(orderId);
      const sent = sb.fake.calls.createCharge.length;
      // Nothing else runs here: the payment that is not sent must end the change by itself.
      expect(await withTx(db, async (tx) => decideTopup(tx, await lockOrder(tx, orderId), await getAttempt(tx, attempt.id, true), sb.clock.now()))).toBeNull();
      expect((await topups(revision)).map((a) => a.status)).toEqual(['suppressed']);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_ended' });
      expect(await revisionState(revision)).toBe('failed');
      expect(await rows('SELECT state FROM revision_holds WHERE revision_id = $1', revision.revisionId)).toEqual([{ state: 'released' }]);
      await drain(sb);
      expect(sb.fake.calls.createCharge).toHaveLength(sent);
    });

    it('judges a settled change again when a later payment of it ends without being sent', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const first = await wronglyDeclined(revision);
      await expectStatus(pay(orderId, revision), 202);
      sb.fake.settleCharge(first.provider_object_id, 'succeeded');
      const snapshot = await sb.fake.retrievePayment(first.provider_object_id);
      expect(await withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: first.id, snapshot }))).toBe('settled');
      await handOver(orderId);
      await db.query(`UPDATE jobs SET status = 'dead' WHERE kind = 'revision.settle' AND status = 'ready' AND payload->>'orderId' = $1`, [orderId]);
      const second = (await topups(revision))[1];
      expect(await withTx(db, async (tx) => decideTopup(tx, await lockOrder(tx, orderId), await getAttempt(tx, second.id, true), sb.clock.now()))).toBeNull();
      await drain(sb);
      expect((await topups(revision)).map((a) => a.status)).toEqual(['succeeded', 'suppressed']);
      expect((await refundsOf(orderId)).map((r) => [r.payment_attempt_id, r.settled])).toEqual([[first.id, true]]);
      expect(await revisionState(revision)).toBe('failed');
    });

    it.each(['failed', 'succeeded'] as const)('judges a settled change again when a later payment of it ends (%s), even if the order\'s own wake-up was lost', async (answer) => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      await notYetActive(orderId, revision);
      const first = await wronglyDeclined(revision);
      sb.fake.scriptCharges('processing');
      await expectStatus(pay(orderId, revision), 202);
      await drain(sb);
      const second = (await topups(revision))[1];
      sb.fake.settleCharge(first.provider_object_id, 'succeeded');
      await deliverEvent(sb, 'charge.updated', first.provider_object_id);
      await drain(sb);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
      await handOver(orderId);
      await db.query(`UPDATE jobs SET status = 'dead' WHERE kind = 'revision.settle' AND status = 'ready' AND payload->>'orderId' = $1`, [orderId]);
      sb.fake.settleCharge(second.provider_object_id, answer);
      await deliverEvent(sb, 'charge.updated', second.provider_object_id);
      await drain(sb);
      expect((await refundsOf(orderId)).map((r) => [r.payment_attempt_id, r.settled]).sort()).toEqual([[first.id, true], ...(answer === 'succeeded' ? [[second.id, true]] : [])].sort());
      expect(await revisionState(revision)).toBe('failed');
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it('counts a sent reduction against a cancellation by the maker', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      await notYetActive(orderId, revision);
      await drain(sb);
      await makerCancel(orderId);
      await drain(sb);
      expect((await refundsOf(orderId)).map((r) => [r.amount_minor, r.settled])).toEqual([[300, true], [1608, true]]);
      expect(await revisionState(revision)).toBe('failed');
      const left = await balances(orderId);
      for (const account of [ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation, ACCOUNTS.commissionRevenue, ACCOUNTS.serviceFeeRevenue]) expect(left).not.toHaveProperty(account);
      expect(await rows(`SELECT payload FROM notifications WHERE event_key = $1`, `order.canceled_by_maker:${orderId}`)).toMatchObject([{ payload: { refundMinor: 1608 } }]);
    });

    it('counts a reduction that is still on its way too', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      sb.fake.scriptRefunds('lost_response');
      await drain(sb);
      await makerCancel(orderId);
      await later(MIN);
      expect((await refundsOf(orderId)).map((r) => [r.amount_minor, r.settled])).toEqual([[300, true], [1608, true]]);
      expect(await revisionState(revision)).toBe('failed');
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
    });

    it('sends no reduction for an order the maker cancelled first', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      await makerCancel(orderId);
      await drain(sb);
      expect((await refundsOf(orderId)).map((r) => r.amount_minor)).toEqual([1908]);
      expect(await look(orderId, revision)).toMatchObject({ state: 'failed', reason: 'order_ended' });
    });

    it('counts a sent reduction against the delivery fee a customer gets back', async () => {
      const { orderId } = await deliveryOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      await notYetActive(orderId, revision);
      await drain(sb);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect((await refundsOf(orderId)).map((r) => [r.amount_minor, r.settled])).toEqual([[200, true], [300, true]]);
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.makerPayable]: -1680 });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await revisionState(revision)).toBe('failed');
    });

    it('returns nothing more when the reduction was larger than the delivery fee, and tells Finance about the rest', async () => {
      const { orderId } = await deliveryOrder();
      const revision = await agreed(orderId, { deltaMinor: -800 });
      await notYetActive(orderId, revision);
      await drain(sb);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect((await refundsOf(orderId)).map((r) => r.amount_minor)).toEqual([800]);
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.makerPayable]: -1680, [ACCOUNTS.revisionUnapplied]: 300 });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
      expect((await financeAlerts(revision))[0].payload).toMatchObject({ reason: 'refunded_before_cancellation' });
    });

    it('splits a reduction already sent when a customer cancels after departure', async () => {
      const { orderId } = await deliveryOrder();
      const revision = await agreed(orderId, { deltaMinor: -300 });
      await drain(sb);
      await depart(orderId);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect((await refundsOf(orderId)).map((r) => r.amount_minor)).toEqual([300]);
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.makerPayable]: -1942 });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await financeAlerts(revision)).toEqual([]);
    });
  });

  describe('at the same moment', () => {
    it('a handover and the first charge: whichever is first decides, and the customer never pays for food that was not agreed', async () => {
      const first = await readyOrder();
      const a = await agreed(first, { deltaMinor: 300 });
      await behind<unknown>(first, [() => handOver(first).catch((error) => error), () => drain(sb)]);
      await drain(sb);
      expect(await topups(a)).toEqual([]);
      expect(await look(first, a)).toMatchObject({ state: 'failed', reason: 'order_ended' });
      sb.clock.advance(31 * MIN);
      const second = await readyOrder();
      const b = await agreed(second, { deltaMinor: 300 });
      const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${second}/handoff-code`), 200);
      await behind<unknown>(second, [() => drain(sb), () => call(P.makerA, 'POST', `/v1/orders/${second}/handoffs/code`, { code })]);
      await later(MIN);
      expect(await orderRow(second)).toMatchObject({ status: 'completed' });
      expect(await revisionState(b)).toBe('failed');
      expect(await balances(second)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it('the last approval and a cancellation leave one refund of the whole order', async () => {
      const orderId = await readyOrder();
      const revision = await halfAgreed(orderId, { deltaMinor: -300 });
      const version = await versionOf(orderId);
      const [approved, canceled] = await behind(orderId, [() => vote(orderId, revision, P.makerA),
        () => call(P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion: version, reason: 'Oven broken', disposition: 'waste' })]);
      expect([approved.body.state, canceled.status]).toEqual(['settling', 200]);
      await drain(sb);
      expect((await refundsOf(orderId)).reduce((sum, r) => sum + r.amount_minor, 0)).toBe(1908);
      expect(await revisionState(revision)).toBe('failed');
    });

    it('two workers send one payment', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const sent = sb.fake.calls.createCharge.length;
      await Promise.all([drain(sb), drain(sb), drain(sb)]);
      await later(MIN);
      expect(sb.fake.calls.createCharge).toHaveLength(sent + 1);
      expect(await look(orderId, revision)).toMatchObject({ state: 'succeeded' });
    });
  });

  describe('the database', () => {
    it('accepts an extra payment only for the change that waits for it, and only with its link', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      const { id, operation_id: operation } = await settlement(revision);
      const insert = (over: Row = {}) => {
        const v: Row = { amount: 300, operation, settlement: id, ...over };
        return db.query(`INSERT INTO payment_attempts (seller_order_id, attempt_no, operation_key, operation_id, provider, provider_account, environment, customer_ref,
            payment_method_ref, amount_minor, currency, status, created_at, updated_at, revision_settlement_id)
          SELECT seller_order_id, 9, $2, $3, provider, provider_account, environment, customer_ref, payment_method_ref, $4, currency, 'processing', $5, $5, $6
          FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = 1`, [orderId, randomUUID(), v.operation, v.amount, sb.clock.now(), v.settlement]);
      };
      await expect(insert({ amount: 299 })).rejects.toThrow(/does not match an agreed change/);
      await expect(insert({ operation: null })).rejects.toThrow(/does not match an agreed change/);
      await expect(insert()).rejects.toThrow(/is not linked to its settlement/);
      await drain(sb);
      await expect(insert()).rejects.toThrow(/does not match an agreed change/);
      const [paid] = await topups(revision);
      await expect(db.query('UPDATE payment_attempts SET revision_settlement_id = NULL WHERE id = $1', [paid.id])).rejects.toThrow(/immutable/);
    });
  });

  // Random orders of events, checked only when nothing is left to happen. A failure names its seed: SETTLEMENT_SEED=<seed> repeats it alone.
  describe('any order of endings, payments and refunds', () => {
    const only = process.env.SETTLEMENT_SEED;
    const RESTRICTED = 1000; // P03-FIX-5: from here on the maker is also suspended and allowed again on the way
    const walks = Number(process.env.SETTLEMENT_WALKS ?? 40);
    const seeds = only ? [Number(only)] : [...Array.from({ length: walks }, (_, i) => i + 1), ...Array.from({ length: Math.ceil(walks / 2) }, (_, i) => RESTRICTED + i + 1)];

    it.each(seeds)('leaves nobody short and nothing held (seed %i)', async (seed) => {
      let state = seed * 2654435761 % 2147483648;
      const pick = <T>(options: readonly T[]): T => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return options[Math.floor(state / 65536) % options.length];
      };
      const scripts = sb.fake as unknown as { chargeScript: unknown[]; refundScript: unknown[] };
      const delivery = pick([true, true, false]);
      const orderId = delivery ? await readyDelivery() : await readyOrder(2);
      const total = (await orderRow(orderId)).total_minor as number;
      const terms = pick([{ deltaMinor: 301 }, { ...boxes(3), deltaMinor: 1908 }, { deltaMinor: -303 }, { deltaMinor: -1202 }, { ...boxes(1), deltaMinor: -1908 }, { ...boxes(1), deltaMinor: -1908 }]);
      const lessFood = 'lines' in terms && terms.deltaMinor < 0;
      const revision = await agreed(orderId, terms);
      if (seed % 2 === 0) await notYetActive(orderId, revision); // half of them only take effect at a later wake-up, or never
      if (terms.deltaMinor > 0) sb.fake.scriptCharges(...[1, 2, 3].map(() => pick(['succeed', 'fail', 'requires_action', 'processing', 'processing', 'lost_response'] as const)));
      sb.fake.scriptRefunds(...[1, 2, 3].map(() => pick(['succeed', 'pending', 'pending', 'fail', 'fail', 'lost_response', 'lost_pending_response'] as const)));
      const log: string[] = [`${delivery ? 'delivery' : 'pickup'} ${JSON.stringify(terms)}`];
      let wronglyCorrected = false;

      const openAtBank = async () => (await Promise.all((await topups(revision)).filter((a) => a.provider_object_id).map(async (a) =>
        ({ ref: a.provider_object_id as string, id: a.id as string, recorded: a.status as string, now: await sb.fake.retrievePayment(a.provider_object_id) })))).filter((a) => ['processing', 'requires_action'].includes(a.now.status));
      const refundsAtBank = async () => (await Promise.all((await rows(`SELECT r.id, r.provider_object_id AS ref FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id
        WHERE rr.seller_order_id = $1 AND r.provider_object_id IS NOT NULL`, orderId)).map(async (r) => ({ ref: r.ref as string, now: await sb.fake.retrieveRefund(r.ref) })))).filter((r) => r.now.status === 'pending');
      /** The customer, the maker or Finance may be refused; the server may not fail. */
      const ask = async (what: string, request: Promise<Reply>) => {
        const { status, body } = await request;
        log.push(`${what} ${status}${body?.error ? ` ${body.error.code}` : ''}`);
        expect(status, JSON.stringify(body)).toBeLessThan(500);
      };
      const events: Record<string, () => Promise<unknown>> = {
        work: () => drain(sb),
        minute: () => later(MIN),
        window: () => later(6 * MIN),
        review: () => later(16 * MIN),
        pay: () => ask('pay', pay(orderId, revision)),
        depart: () => ask('depart', command(orderId, 'start-delivery', P.makerA)),
        makerCancel: () => ask('maker cancel', command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition: pick(['waste', 'return_to_stock']) })),
        customerCancel: () => ask('customer cancel', command(orderId, 'cancel', P.buyer1)),
        handOver: async () => {
          const code = await call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`);
          if (code.status === 200) await ask('hand over', call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code: code.body.code }));
        },
        bankCharge: async () => {
          for (const { ref } of await openAtBank()) {
            const answer = pick(['succeeded', 'failed'] as const);
            log.push(`bank charge ${answer}`);
            sb.fake.settleCharge(ref, answer);
            expect((await deliverEvent(sb, 'charge.updated', ref)).status).toBe(200);
          }
        },
        // The bank reports a payment as declined and has not finished with it.
        bankWrong: async () => {
          for (const open of (await openAtBank()).filter((a) => a.recorded === 'processing')) {
            wronglyCorrected = true;
            log.push('bank wrongly declines');
            await withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: open.id, snapshot: { ...open.now, status: 'failed', failureCode: 'card_declined' } }));
          }
        },
        bankRefund: async () => {
          for (const { ref } of await refundsAtBank()) {
            const answer = pick(['succeeded', 'failed', 'failed'] as const);
            log.push(`bank refund ${answer}`);
            sb.fake.settleRefund(ref, answer);
            expect((await deliverEvent(sb, 'refund.updated', ref)).status).toBe(200);
          }
        },
        retry: async () => {
          for (const { id } of await rows(`SELECT r.id FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1 AND r.status = 'failed'`, orderId)) await ask('retry', retryRefund(id));
        },
      };
      // While the maker is suspended no charge starts. Checked where the suspension and its end were each alone, not in the middle of a send.
      const charges = () => sb.fake.chargeCount();
      let sentBefore: number | null = null;
      const maker = async (status: string) => {
        if (sentBefore !== null) expect(charges()).toBe(sentBefore);
        await db.query('UPDATE makers SET status = $2 WHERE id = $1', [C.makers.a, status]);
        sentBefore = status === 'restricted' && alone ? charges() : null;
      };
      let alone = true;
      events.suspend = () => maker('restricted');
      events.lift = () => maker('active');
      const endings = delivery ? ['makerCancel', 'customerCancel', 'handOver'] : ['makerCancel', 'handOver'];
      const steps = ['work', 'work', 'minute', 'window', 'review', 'pay', 'pay', 'bankCharge', 'bankWrong', 'bankRefund', 'bankRefund', 'retry', ...(delivery ? ['depart', 'depart'] : []), ...endings,
        ...(seed > RESTRICTED ? ['suspend', 'suspend', 'suspend', 'lift', 'lift'] : [])];
      const run = async (name: string) => { log.push(name); await events[name](); };
      try {
        if (pick([true, true, false])) await run('work');
        for (let i = 0; i < 9; i++) {
          if (pick([true, false, false])) { // two at the same moment, while the worker runs
            const pair = [pick(steps), pick(steps)].filter((name) => !['minute', 'window', 'review'].includes(name));
            alone = false;
            if (pair.includes('lift')) sentBefore = null;
            await Promise.all([...pair.map(run), drain(sb)]);
            await settleAdmissions();
            alone = true;
          } else await run(pick(steps));
        }
        while ((await orderRow(orderId)).status === 'confirmed') { // a delivery has to leave before it can be handed over
          if (delivery && !(await orderRow(orderId)).dispatched_at && pick([true, false])) await run('depart');
          await run(pick(endings));
        }
        log.push('settle');
        scripts.chargeScript.length = 0;
        for (let round = 0; round < 6; round++) {
          if (round === 3) scripts.refundScript.length = 0; // Finance's retries succeed in the end
          await events.bankCharge();
          await events.bankRefund();
          await drain(sb);
          await events.retry();
          await later(HOUR);
        }
        for (const { ref } of await refundsAtBank()) { sb.fake.settleRefund(ref, 'succeeded'); await deliverEvent(sb, 'refund.updated', ref); }
        await later(HOUR);

        // ---- at rest ----
        const order = await orderRow(orderId);
        const settled = await settlement(revision);
        const attempts = await rows('SELECT * FROM payment_attempts WHERE seller_order_id = $1', orderId);
        const refunds = await refundsOf(orderId);
        const reduction = refunds.find((r) => r.reason === 'order_change_reduction');
        const dropped = refunds.filter((r) => !r.settled);
        const sent = reduction?.settled ? -terms.deltaMinor : 0;
        // Only less food can be dropped, and only where the customer got the original food or a full refund.
        expect(dropped).toEqual(dropped.length ? [reduction] : []);
        if (dropped.length) {
          expect(lessFood).toBe(true);
          expect(order.status === 'completed' || !!order.dispatched_at).toBe(true);
          expect(settled).toMatchObject({ state: 'failed' });
        }
        // What the customer is out of, by the bank's own records and by ours.
        const cancelled = order.cancel_reason as string | null;
        const fee = delivery ? 450 : 0;
        const deliveryReturned = cancelled === 'customer_delivery_cancel_before_dispatch' ? fee : 0;
        // P03-08: a change in force is the price, with the delivery fee on top of it. A discount that came too late for that is still split.
        const state = await revisionState(revision);
        const active = state === 'activated';
        const applied = await rows('SELECT 1 FROM journals WHERE economic_event_key = $1', `revision-applied:${revision.revisionId}`);
        const splitLate = !active && sent > 0 && (order.status === 'completed' || cancelled === 'customer_delivery_cancel_after_dispatch');
        expect(applied).toHaveLength(active || splitLate ? 1 : 0);
        const owed = cancelled === 'maker_canceled' ? 0 : active ? total + terms.deltaMinor - deliveryReturned : total - Math.max(sent, deliveryReturned);
        let atBank = 0;
        for (const a of attempts) if (a.provider_object_id && (await sb.fake.retrievePayment(a.provider_object_id)).status === 'succeeded') atBank += a.amount_minor;
        for (const r of await rows(`SELECT r.provider_object_id AS ref FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1 AND r.provider_object_id IS NOT NULL`, orderId)) {
          const { status, amountMinor } = await sb.fake.retrieveRefund(r.ref);
          if (status === 'succeeded') atBank -= amountMinor;
        }
        expect(atBank).toBe(owed);
        expect(attempts.filter((a) => a.status === 'succeeded').reduce((sum, a) => sum + a.amount_minor, 0) - await returned(orderId)).toBe(owed);
        // An agreed discount is always given once the food was handed over, or the customer cancelled after it left.
        if ((order.status === 'completed' || cancelled === 'customer_delivery_cancel_after_dispatch') && terms.deltaMinor < 0 && !lessFood) expect(sent).toBe(-terms.deltaMinor);
        // Nothing is still open, and nothing waits without a documented reason.
        expect(attempts.filter((a) => ['processing', 'unknown', 'action_required'].includes(a.status))).toEqual([]);
        const waiting = cancelled === 'maker_canceled' || active || splitLate ? 0 : Math.max(0, sent - deliveryReturned);
        const left = await balances(orderId);
        expect(left[ACCOUNTS.revisionUnapplied] ?? 0).toBe(waiting);
        expect(left).not.toHaveProperty(ACCOUNTS.refundObligation);
        expect(state).toBe(active ? 'activated' : waiting || splitLate ? 'settling' : 'failed');
        if (waiting || splitLate) {
          expect(settled).toMatchObject({ state: 'succeeded' });
          const reasons = await alertReasons(revision);
          if (cancelled && (waiting || lessFood)) expect(reasons).toContain('refunded_before_cancellation');
          else if (lessFood) expect(reasons).toContain('refunded_before_handover');
        }
        expect(await rows(`SELECT kind, last_error FROM jobs WHERE status = 'dead' AND (payload->>'orderId' = $1 OR payload->>'settlementId' = $2)`, orderId, settled.id)).toEqual([]);
        expect(await rows(`SELECT reason FROM payment_reconciliation_exceptions WHERE seller_order_id = $1`, orderId)).toEqual([]);
      } catch (error) {
        throw new Error(`seed ${seed}${wronglyCorrected ? ' (with a corrected decline)' : ''}: ${log.join(' > ')}\n${error instanceof Error ? error.message : String(error)}`, { cause: error });
      } finally {
        await db.query(`UPDATE makers SET status = 'active' WHERE id = $1`, [C.makers.a]);
        scripts.chargeScript.length = 0;
        scripts.refundScript.length = 0;
      }
    }, 60_000);
  });
});

describe('P03-07 migration 037 on a database with orders', () => {
  /** A database at migration 036, with the sandbox's people and food. */
  async function before037(run: (pool: Pool, sb: Sandbox) => Promise<void>) {
    const database = await createRunDatabase();
    const pool = createPool(database.url, 10);
    try {
      const dir = fileURLToPath(new URL('../../src/db/migrations/', import.meta.url));
      await pool.query('CREATE TABLE schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql') && f < '037').sort()) {
        await withTx(pool, async (tx) => {
          await tx.query(await readFile(path.join(dir, file), 'utf8'));
          await tx.query('INSERT INTO schema_migrations (id) VALUES ($1)', [file]);
        });
      }
      await withTx(pool, seedWorld);
      const sb = await createSandbox({ pool, clock: new FakeClock('2026-12-07T15:00:00.000Z') });
      try { await run(pool, sb); } finally { await sb.app.close(); }
    } finally {
      await pool.end();
      await dropRunDatabase(database.dbName, database);
    }
  }

  /** This run applies 037, first and once. Later migrations may follow it. */
  async function applies037(pool: Parameters<typeof migrate>[0]) {
    const applied = await migrate(pool);
    expect(applied[0]).toBe('037_revision_settlement.sql');
    expect(applied.filter((file) => file.startsWith('037'))).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM schema_migrations WHERE id = '037_revision_settlement.sql'")).rows).toEqual([{ n: 1 }]);
  }

  it('ends changes agreed before it, without charging or refunding anybody', async () => {
    await before037(async (pool, sb) => {
      const P = SANDBOX_IDS.people;
      const ok = async (request: ReturnType<typeof api>, status: number): Promise<Row> => {
        const { status: got, body } = await request;
        expect(got, JSON.stringify(body)).toBe(status);
        return body as Row;
      };
      await setupPayment(sb, P.buyer1);
      const agreedBefore = [];
      for (const [quantity, change] of [[1, { deltaMinor: 1908, lines: [{ listingVersionId: C.versions.maamoul, quantity: 2 }] }], [1, { deltaMinor: -300 }], [1, { deltaMinor: 0, description: 'Two smaller boxes' }]] as const) {
        const orderId = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, quantity, expectedTotalMinor: 1908 });
        const { changeId } = await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: 1, note: 'Synthetic change' }), 201);
        const revision = await ok(api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: 1, changeId, ...change }), 201);
        await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision: 'approve' }), 200);
        // What the last approval wrote before this ticket: the vote, the state and a hold without an end. No settlement.
        await withTx(pool, async (tx) => {
          await tx.query(`INSERT INTO revision_votes (revision_id, seller_order_id, market_id, party, decision, terms_digest, decided_at, actor_id, created_at)
            SELECT id, seller_order_id, market_id, 'maker', 'approve', terms_digest, $2, $3, $2 FROM order_revisions WHERE id = $1`, [revision.revisionId, sb.clock.now(), P.makerA]);
          await tx.query("UPDATE order_revisions SET state = 'settling' WHERE id = $1", [revision.revisionId]);
          await tx.query('UPDATE revision_holds SET expires_at = NULL WHERE revision_id = $1', [revision.revisionId]);
        });
        agreedBefore.push({ orderId, revision, version: revision.version });
        sb.clock.advance(31 * 60_000);
      }
      const held = async () => (await pool.query('SELECT held FROM stock_items WHERE id = $1', [STOCK_IDS.maamoul])).rows[0].held;
      const heldBefore = await held();
      const sent = [sb.fake.calls.createCharge.length, sb.fake.calls.createRefund.length];

      await applies037(pool);
      await drain(sb);

      expect([sb.fake.calls.createCharge.length, sb.fake.calls.createRefund.length]).toEqual(sent);
      expect((await pool.query('SELECT count(*)::int AS n FROM refund_reservations')).rows).toEqual([{ n: 0 }]);
      expect((await pool.query("SELECT state FROM revision_holds")).rows).toEqual([{ state: 'released' }]);
      expect(heldBefore - await held()).toBe(1);
      const reasons = [];
      for (const { orderId, revision, version } of agreedBefore) {
        const seen = await ok(api(sb, P.buyer1, 'GET', `/v1/orders/${orderId}/revisions/${revision.revisionId}/settlement`), 200);
        reasons.push([seen.deltaMinor, seen.state, seen.reason]);
        expect((await pool.query('SELECT state FROM order_revisions WHERE id = $1', [revision.revisionId])).rows).toEqual([{ state: 'failed' }]);
        expect((await pool.query(`SELECT recipient_id FROM notifications WHERE kind = 'order.change_failed' AND payload->>'orderId' = $1`, [orderId])).rows).toHaveLength(2);
        await ok(api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: version, note: 'Again' }), 201);
      }
      expect(reasons).toEqual([[1908, 'failed', 'payment_window_ended'], [-300, 'failed', 'change_expired'], [0, 'failed', 'change_expired']]);
      expect(await migrate(pool)).toEqual([]);
    });
  }, 120_000);

  it('gives up after 5 seconds behind a long read, changes nothing, and works the next time', async () => {
    await before037(async (pool) => {
      const reader = await pool.connect();
      try {
        await reader.query('BEGIN');
        await reader.query('SELECT count(*) FROM payment_attempts');
        await expect(migrate(pool)).rejects.toThrow('lock timeout');
        expect((await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'revision_settlements' AND column_name = 'retry_deadline_at'")).rowCount).toBe(0);
      } finally {
        await reader.query('ROLLBACK');
        reader.release();
      }
      await applies037(pool);
      expect(await migrate(pool)).toEqual([]);
    });
  }, 120_000);
});
