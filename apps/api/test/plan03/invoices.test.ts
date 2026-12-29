import { FinancePayouts, MakerPayouts } from '@sah/contracts';
import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { ACCOUNTS } from '../../src/modules/ledger/journals';
import type { CoverageDeps } from '../../src/modules/fulfillment/coverage';
import { inspectPayout, recordPayoutCycle } from '../../src/modules/ledger/payouts';
import { subscriptionEarnings } from '../../src/modules/ledger/payouts/subscription-earnings';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { ensureAgreement } from '../../src/modules/orders/invoices';
import { lockOrder } from '../../src/modules/orders/repo';
import { applyChargeSnapshot } from '../../src/modules/payments/attempts';
import { applyRefundSnapshot } from '../../src/modules/payments/refunds';
import { queueRevisionBacklog } from '../../src/modules/payments/revision-jobs';
import { queueSettlement } from '../../src/modules/payments/revision-settlement';
import { appliedChanges } from '../../src/modules/reconciliation/money-trail';
import { accept, api, deliverEvent, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-08 · The agreed change becomes the binding agreement, with its own invoice (R11.02, R11.03, R14). Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
const elsewhere = { ...address, line1: '99 Other Road' };
type Row = Record<string, any>;
type Reply = { status: number; body: any };

describe('P03-08 binding agreement and invoices', () => {
  let sb: Sandbox;
  let db: Pool;
  let cake: string;

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Reply> => api(sb, person, method, url, body);
  async function expectStatus(result: Promise<Reply>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const orderRow = async (id: string) => (await rows('SELECT * FROM seller_orders WHERE id = $1', id))[0];
  const stock = async () => (await rows('SELECT on_hand, held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0] as { on_hand: number; held: number };
  const slotRow = async (id: string) => (await rows('SELECT held, committed FROM capacity_slots WHERE id = $1', id))[0];
  const states = async (orderId: string) => (await rows('SELECT state FROM order_revisions WHERE seller_order_id = $1 ORDER BY version', orderId)).map((r) => r.state);
  const invoiceRows = (orderId: string) => rows('SELECT * FROM order_invoices WHERE seller_order_id = $1 ORDER BY version', orderId);
  const active = async (orderId: string) => (await rows('SELECT active_invoice_version AS v FROM order_agreements WHERE seller_order_id = $1', orderId))[0]?.v;
  const settlementId = async (revision: Row) => (await rows('SELECT id FROM revision_settlements WHERE revision_id = $1', revision.revisionId))[0].id as string;
  const topups = (orderId: string) => rows('SELECT * FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NOT NULL ORDER BY attempt_no', orderId);
  const refundsOf = async (orderId: string) => (await rows(`SELECT rr.reason, rr.amount_minor, rr.payment_attempt_id, rr.settled_at IS NOT NULL AS settled
     FROM refund_reservations rr WHERE rr.seller_order_id = $1 ORDER BY rr.created_at, rr.amount_minor DESC`, orderId));
  const returned = async (orderId: string) => (await refundsOf(orderId)).filter((r) => r.settled).reduce((sum, r) => sum + r.amount_minor, 0);
  async function balances(orderId: string): Promise<Record<string, number>> {
    return Object.fromEntries((await rows(`SELECT p.account, sum(p.amount_minor)::int AS total FROM postings p JOIN journals j ON j.id = p.journal_id
      WHERE j.seller_order_id = $1 GROUP BY 1 HAVING sum(p.amount_minor) <> 0 ORDER BY 1`, orderId)).map((r) => [r.account, r.total]));
  }
  const applied = (revision: Row) => rows(`SELECT p.account, p.amount_minor AS amount FROM journals j JOIN postings p ON p.journal_id = j.id
     WHERE j.economic_event_key = $1 ORDER BY 1`, `revision-applied:${revision.revisionId}`);
  const adjustments = (orderId: string, reason = 'order_change') => rows('SELECT amount_minor FROM maker_adjustments WHERE seller_order_id = $1 AND reason = $2 ORDER BY created_at', orderId, reason);
  const recognised = async (orderId: string) => (await rows(`SELECT x.outcome FROM ${appliedChanges} x WHERE x.order_id = $1 ORDER BY x.version`, orderId)).map((r) => r.outcome);
  const movements = async (orderId: string) => (await rows('SELECT kind, quantity FROM stock_movements WHERE seller_order_id = $1 ORDER BY at, kind', orderId)).map((r) => [r.kind, r.quantity]);
  const alerts = async (revision: Row) => [...new Set((await rows(`SELECT payload->>'reason' AS reason FROM notifications WHERE kind = 'finance.change_settlement_review' AND payload->>'revisionId' = $1`, revision.revisionId)).map((r) => r.reason))];
  /** What the original sale and its first payment say. No change ever rewrites them. */
  const original = async (orderId: string) => ({
    order: (await rows('SELECT net_product_minor, service_fee_minor, delivery_minor, tax_minor, total_minor, commission_minor, maker_payable_minor, terms FROM seller_orders WHERE id = $1', orderId))[0],
    items: await rows('SELECT * FROM item_snapshots WHERE seller_order_id = $1 ORDER BY id', orderId),
    payment: await rows('SELECT id, amount_minor, status FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NULL', orderId),
    payable: await rows('SELECT amount_minor FROM payables WHERE seller_order_id = $1', orderId),
    commission: await rows('SELECT * FROM commission_snapshots WHERE seller_order_id = $1', orderId),
  });

  // ---- true after every case ----
  let broken = false; // a case that spoils a hold on purpose repairs it itself
  async function booksAddUp() {
    expect(await rows('SELECT journal_id FROM postings GROUP BY 1 HAVING sum(amount_minor) <> 0')).toEqual([]);
    expect(await rows(`SELECT c.id FROM capacity_slots c WHERE
        (c.held, c.committed) <> (SELECT coalesce(sum(units) FILTER (WHERE state = 'held'), 0), coalesce(sum(units) FILTER (WHERE state = 'committed'), 0)
          FROM (SELECT slot_id, units, state FROM slot_holds UNION ALL SELECT slot_id, units, state FROM revision_holds) h WHERE h.slot_id = c.id)`)).toEqual([]);
    expect(await rows(`SELECT s.id FROM stock_items s WHERE s.held <> coalesce((SELECT sum(quantity) FROM reservations WHERE stock_item_id = s.id AND status = 'held'), 0)
        + coalesce((SELECT sum(units) FROM revision_holds WHERE stock_item_id = s.id AND state = 'held'), 0)`)).toEqual([]);
    // Activated, invoiced, in force and (where money differs) posted: all of it or none of it.
    expect(await rows(`SELECT r.id FROM order_revisions r LEFT JOIN order_invoices i ON i.revision_id = r.id WHERE (r.state = 'activated') <> (i.id IS NOT NULL)`)).toEqual([]);
    expect(await rows(`SELECT a.seller_order_id FROM order_agreements a WHERE a.active_invoice_version <> (SELECT max(version) FROM order_invoices i WHERE i.seller_order_id = a.seller_order_id)`)).toEqual([]);
    expect(await rows(`SELECT r.id FROM order_revisions r WHERE r.state = 'activated' AND r.proposed_snapshot->'totals' <> r.base_agreement->'totals'
      AND NOT EXISTS (SELECT 1 FROM ${appliedChanges} x WHERE x.revision_id = r.id)`)).toEqual([]);
    expect(await rows(`SELECT j.id FROM journals j WHERE j.kind = 'revision_applied' AND NOT EXISTS (SELECT 1 FROM ${appliedChanges} x WHERE x.journal_id = j.id)`)).toEqual([]);
    if (!broken) expect(await rows(`SELECT h.id FROM revision_holds h JOIN order_revisions r ON r.id = h.revision_id WHERE h.state = 'held' AND r.state NOT IN ('proposed', 'settling')`)).toEqual([]);
  }

  // ---- orders ----
  let day = Date.parse('2027-02-01T00:00:00Z'); // a Monday
  async function newSlot(): Promise<string> {
    day = Math.max(day, Math.floor(sb.clock.now().getTime() / (24 * HOUR)) * 24 * HOUR + 72 * HOUR);
    do day += 24 * HOUR; while ([0, 6].includes(new Date(day).getUTCDay()));
    const date = new Date(day).toISOString().slice(0, 10);
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`), 200)).slots[1].id;
  }
  async function submit(seller: Row): Promise<string> {
    const offer = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [seller] }), 200);
    const submitted = await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    const orderId = submitted.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded' });
    return orderId;
  }
  /** The card's order: 2000 product, 120 service fee, 500 delivery, 2620 in all. The maker's share is 2180 and the commission 320. */
  async function deliveryOrder(quantity = 1) {
    const slotId = await newSlot();
    const inquiryId = (await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', { makerId: C.makers.a, occasion: 'birthday', portions: 8, handoff: 'delivery' }), 201)).id;
    const quote = await expectStatus(call(P.makerA, 'POST', `/v1/inquiries/${inquiryId}/quotes`, {
      expectedVersion: 0, slotId, handoff: 'delivery', priceMinor: 2000 * quantity, deliveryMinor: 500, deliveryPostalCode: '21236', description: 'Two-layer cake',
      lines: [{ listingVersionId: cake, optionKey: 'cake', quantity }] }), 201);
    const { consentId } = await expectStatus(call(P.buyer1, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: 1 }), 201);
    return { slotId, orderId: await submit({ makerId: C.makers.a, quoteConsentId: consentId, fulfillment: { method: 'delivery', address } }) };
  }
  /** One ready box for pickup: 1800 product and 108 service fee, 1908 in all. Commission 288, the maker 1512. */
  const readyOrder = (quantity = 1) => placeConfirmedOrder(sb, P.buyer1, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 * quantity, quantity });
  /** Ready boxes the maker delivers: 1908 each and 450 for the delivery. */
  const readyDelivery = (quantity = 1) => submit({ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.maamoul, quantity }], fulfillment: { method: 'delivery', address } });
  const boxes = (quantity: number) => ({ lines: [{ listingVersionId: C.versions.maamoul, quantity }] });
  const cakes = (quantity: number) => ({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity }] });
  const command = async (orderId: string, verb: string, person: string, body: Row = {}) =>
    call(person, 'POST', `/v1/orders/${orderId}/${verb}`, { expectedVersion: (await orderRow(orderId)).version, ...body });
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    return expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
  }
  const makerCancel = (orderId: string, disposition = 'return_to_stock') => command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition });
  const depart = async (orderId: string) => expectStatus(command(orderId, 'start-delivery', P.makerA), 200);

  // ---- changes ----
  const vote = (orderId: string, revision: Row, person: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision: 'approve' });
  /** Both have approved; nothing has been sent to the bank yet. */
  async function agreed(orderId: string, body: Row): Promise<Row> {
    const expected = 1 + (await rows('SELECT count(*)::int AS n FROM order_revisions WHERE seller_order_id = $1', orderId))[0].n;
    const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: expected, note: 'Synthetic change' }), 201);
    const revision = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: expected, changeId, ...body }), 201);
    await expectStatus(vote(orderId, revision, P.buyer1), 200);
    expect(await expectStatus(vote(orderId, revision, P.makerA), 200)).toMatchObject({ state: 'settling' });
    return revision;
  }
  async function activated(orderId: string, body: Row): Promise<Row> {
    const revision = await agreed(orderId, body);
    await drain(sb);
    expect((await states(orderId)).at(-1)).toBe('activated');
    return revision;
  }
  /** The bank's result is recorded and the process stops before the change takes effect. */
  async function settledOnly(orderId: string, body: Row): Promise<Row> {
    const revision = await agreed(orderId, body);
    if (body.deltaMinor > 0) {
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [paid] = await topups(orderId).then((all) => all.slice(-1));
      sb.fake.settleCharge(paid.provider_object_id, 'succeeded');
      const snapshot = await sb.fake.retrievePayment(paid.provider_object_id);
      expect(await withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: paid.id, snapshot }))).toBe('settled');
    } else if (body.deltaMinor < 0) {
      sb.fake.scriptRefunds('pending');
      await drain(sb);
      const [sent] = await rows(`SELECT r.provider_object_id AS ref FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.remedy_key = $1`, `revision:${revision.revisionId}`);
      sb.fake.settleRefund(sent.ref, 'succeeded');
      const snapshot = await sb.fake.retrieveRefund(sent.ref);
      await withTx(db, (tx) => applyRefundSnapshot(tx, { snapshot, now: sb.clock.now() }));
    }
    expect(await rows('SELECT state FROM revision_settlements WHERE revision_id = $1', revision.revisionId)).toEqual([{ state: body.deltaMinor === 0 ? 'pending' : 'succeeded' }]);
    expect((await states(orderId)).at(-1)).toBe('settling');
    return revision;
  }
  const invoices = (orderId: string, person: string | null = P.buyer1) => call(person, 'GET', `/v1/orders/${orderId}/invoices`);
  const invoice = (orderId: string, version: number | string, person: string | null = P.buyer1) => call(person, 'GET', `/v1/orders/${orderId}/invoices/${version}`);
  const orderOf = (orderId: string, person: string = P.buyer1) => expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200);
  const makerIs = (status: string) => db.query('UPDATE makers SET status = $2 WHERE id = $1', [C.makers.a, status]);
  /** Work that waited in the queue is lost, as for a change that was settled before this version existed. */
  const loseJobs = async (revision: Row) => db.query(`UPDATE jobs SET status = 'dead' WHERE status = 'ready' AND payload->>'settlementId' = $1`, [await settlementId(revision)]);
  const later = async (ms: number) => { sb.clock.advance(ms); await drain(sb); };

  /** Changes records the database protects, to stand for a fault that must never be built on. */
  const forge = (sql: string, ...values: unknown[]) => withTx(db, async (tx) => {
    await tx.query("SET LOCAL session_replication_role = 'replica'");
    expect((await tx.query(sql, values)).rowCount).toBe(1);
  });
  const again = async (run: string) => { await withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), run)); await drain(sb); };

  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, all waiting behind the order this test holds. */
  async function behind(orderId: string, requests: (() => Promise<unknown>)[]): Promise<unknown[]> {
    const holder = await db.connect();
    const running: Promise<unknown>[] = [];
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
    await db.query('INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2)', [P.buyer1, 'pm_fake_second_card']);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:00', end: '13:00', limitUnits: 6 }, { start: '14:00', end: '18:00', limitUnits: 6 }]]));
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
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 200, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(31 * MIN); }); // past the duplicate-basket window of the case before
  afterEach(async () => {
    await makerIs('active');
    await db.query("UPDATE markets SET state = 'active' WHERE id = $1", [MARKET]);
    await booksAddUp();
  });

  describe('the revised invoice', () => {
    it('gives the card example: invoice 1 stays, invoice 2 is 300 more on 2620, and the difference is split as the order was', async () => {
      const { orderId } = await deliveryOrder();
      const before = await original(orderId);
      expect(await expectStatus(invoices(orderId), 200)).toMatchObject({ versions: [1], active: 1 });
      const revision = await activated(orderId, { deltaMinor: 300 });

      expect(await expectStatus(invoices(orderId), 200)).toMatchObject({ versions: [1, 2], active: 2 });
      const [{ operation_id: operationId }] = await rows('SELECT operation_id FROM revision_settlements WHERE revision_id = $1', revision.revisionId);
      const second = await expectStatus(invoice(orderId, 2), 200);
      expect(second).toMatchObject({ version: 2, previous: 1, oldMinor: 2620, deltaMinor: 300, totalMinor: 2920, operationId, currency: 'USD',
        label: { en: 'Revised invoice', ar: 'الفاتورة المعدّلة' }, totals: { netProductMinor: 2283, serviceFeeMinor: 137, deliveryMinor: 500, taxMinor: 0, totalMinor: 2920 } });
      expect(await expectStatus(invoice(orderId, 1), 200)).toMatchObject({ version: 1, previous: null, oldMinor: null, deltaMinor: 0, totalMinor: 2620,
        label: { en: 'Original invoice', ar: 'الفاتورة الأصلية' }, totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 500, taxMinor: 0, totalMinor: 2620 } });

      expect(await applied(revision)).toEqual([{ account: ACCOUNTS.makerPayable, amount: -238 }, { account: ACCOUNTS.revisionUnapplied, amount: 300 },
        { account: ACCOUNTS.commissionRevenue, amount: -45 }, { account: ACCOUNTS.serviceFeeRevenue, amount: -17 }]);
      expect(await adjustments(orderId)).toEqual([{ amount_minor: 238 }]);
      expect(await recognised(orderId)).toEqual(['activated']);
      expect(await original(orderId)).toEqual(before);
      expect(await rows(`SELECT aggregate_id, aggregate_version FROM outbox WHERE event_type = 'invoice.activated' AND payload->>'orderId' = $1`, orderId))
        .toEqual([{ aggregate_id: (await invoiceRows(orderId))[1].id, aggregate_version: 2 }]);
      expect((await rows(`SELECT recipient_id FROM notifications WHERE event_key = $1`, `order.change_activated:${revision.revisionId}`)).map((r) => r.recipient_id).sort()).toEqual([P.buyer1, P.makerA].sort());
    });

    it('keeps the approvals, the links and the food of both invoices', async () => {
      const orderId = await readyOrder();
      const revision = await activated(orderId, { ...boxes(2), deltaMinor: 1908 });
      const [first, second] = await invoiceRows(orderId);
      expect(first).toMatchObject({ version: 1, revision_id: null, total_minor: 1908, delta_minor: 0, lines: [expect.objectContaining({ listingId: C.listings.maamoul, quantity: 1, unitPriceMinor: 1800 })] });
      expect(first.issued_at).toEqual((await orderRow(orderId)).confirmed_at);
      expect(second).toMatchObject({ version: 2, revision_id: revision.revisionId, previous_invoice_id: first.id, original_invoice_id: first.id, old_total_minor: 1908, delta_minor: 1908, total_minor: 3816,
        customer_approved_by: P.buyer1, maker_approved_by: P.makerA, lines: [expect.objectContaining({ quantity: 2 })] });
      for (const row of [first, second]) expect(JSON.stringify(row.lines)).not.toMatch(/stockItemId|workUnits/);
    });

    it('takes a lower price the same way, with every sign turned', async () => {
      const orderId = await readyOrder();
      const revision = await activated(orderId, { deltaMinor: -300 });
      expect(await expectStatus(invoice(orderId, 2), 200)).toMatchObject({ previous: 1, oldMinor: 1908, deltaMinor: -300, totalMinor: 1608 });
      expect(await applied(revision)).toEqual([{ account: ACCOUNTS.makerPayable, amount: 238 }, { account: ACCOUNTS.revisionUnapplied, amount: -300 },
        { account: ACCOUNTS.commissionRevenue, amount: 45 }, { account: ACCOUNTS.serviceFeeRevenue, amount: 17 }]);
      expect(await adjustments(orderId)).toEqual([{ amount_minor: -238 }]);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it('issues an invoice and posts nothing when only the words changed', async () => {
      const orderId = await readyOrder();
      const revision = await activated(orderId, { deltaMinor: 0, description: 'Gift wrapped' });
      expect(await expectStatus(invoice(orderId, 2), 200)).toMatchObject({ previous: 1, oldMinor: 1908, deltaMinor: 0, totalMinor: 1908 });
      expect(await applied(revision)).toEqual([]);
      expect(await adjustments(orderId)).toEqual([]);
    });

    it('posts the shares of a change whose total is the same but whose delivery fee is not', async () => {
      const { orderId } = await deliveryOrder();
      const revision = await activated(orderId, { deltaMinor: 0, deliveryMinor: 288, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, unitPriceMinor: 2200 }] });
      expect(await applied(revision)).toEqual([{ account: ACCOUNTS.makerPayable, amount: 44 }, { account: ACCOUNTS.commissionRevenue, amount: -32 }, { account: ACCOUNTS.serviceFeeRevenue, amount: -12 }]);
      expect(await adjustments(orderId)).toEqual([{ amount_minor: -44 }]);
      expect(await recognised(orderId)).toEqual(['activated']);
    });

    it('chains several changes, up and down, each from the terms in force', async () => {
      const orderId = await readyOrder();
      const before = await original(orderId);
      await activated(orderId, { deltaMinor: 300 });
      await activated(orderId, { deltaMinor: -500 });
      await activated(orderId, { ...boxes(3), deltaMinor: 4016 }); // 1800 each again: 5724 in all
      expect(await expectStatus(invoices(orderId), 200)).toMatchObject({ versions: [1, 2, 3, 4], active: 4 });
      expect((await invoiceRows(orderId)).map((i) => [i.version, i.old_total_minor, i.delta_minor, i.total_minor]))
        .toEqual([[1, null, 0, 1908], [2, 1908, 300, 2208], [3, 2208, -500, 1708], [4, 1708, 4016, 5724]]);
      expect(await original(orderId)).toEqual(before);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it('shows what was confirmed as invoice 1, whatever the maker changes later and whenever it is first written', async () => {
      const orderId = await readyOrder();
      const seen = await expectStatus(invoice(orderId, 1), 200); // no row yet
      expect(await invoiceRows(orderId)).toEqual([]);
      const { version } = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.maamoul}`, { title: 'Renamed later', priceMinor: 9900 }), 200);
      expect(version).toBeGreaterThan(1);
      await db.query("UPDATE makers SET public_name = 'Renamed kitchen' WHERE id = $1", [C.makers.a]);
      await activated(orderId, { deltaMinor: 300 });
      const { serverNow: _a, active: _b, ...stored } = await expectStatus(invoice(orderId, 1), 200);
      const { serverNow: _c, active: _d, ...computed } = seen;
      expect(stored).toEqual(computed);
      expect(stored).toMatchObject({ totalMinor: 1908, lines: [{ quantity: 1, unitPriceMinor: 1800 }] });
      expect(stored.lines[0].title).not.toBe('Renamed later');
    });
  });

  describe('who can read it', () => {
    it('shows both parties the same invoice without funding details, and nobody else that it exists', async () => {
      const orderId = await readyOrder();
      await activated(orderId, { deltaMinor: 300 });
      for (const person of [P.buyer1, P.makerA]) {
        expect(await expectStatus(invoices(orderId, person), 200)).toMatchObject({ versions: [1, 2], active: 2 });
        for (const version of [1, 2]) {
          const body = JSON.stringify(await expectStatus(invoice(orderId, version, person), 200));
          expect(body).not.toMatch(/attempt|provider|payment_?method|card|journal|refund|commission|payable|stockItem|workUnits|approved_?by/i);
          for (const { id, provider_object_id: ref } of await rows('SELECT id, provider_object_id FROM payment_attempts WHERE seller_order_id = $1', orderId)) { expect(body).not.toContain(id); expect(body).not.toContain(ref); }
        }
      }
      for (const person of [P.buyer2, P.makerB, P.support, P.founderA]) {
        expect((await expectStatus(invoices(orderId, person), 404)).error.code).toBe('order_not_found');
        expect((await expectStatus(invoice(orderId, 2, person), 404)).error.code).toBe('order_not_found');
      }
      expect((await invoices(orderId, null)).status).toBe(401);
      expect((await expectStatus(invoice(orderId, 3), 404)).error.code).toBe('invoice_not_found');
      expect((await invoice(orderId, 0)).status).toBe(422);
    });

    it('has no invoice before the order is paid', async () => {
      const offer = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{ makerId: C.makers.a, ...boxes(1) , fulfillment: { method: 'pickup' } }] }), 200);
      const submitted = await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
        offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
      expect((await expectStatus(invoices(submitted.orders[0].sellerOrderId), 404)).error.code).toBe('invoice_not_found');
    });

    it('shows the terms in force on the order, with the line numbers the customer already has', async () => {
      const orderId = await readyOrder();
      const [line] = (await orderOf(orderId)).items;
      await activated(orderId, { ...boxes(2), deltaMinor: 2120 });
      const buyer = await orderOf(orderId);
      expect(buyer).toMatchObject({ totals: { totalMinor: 4028 }, items: [{ lineId: line.lineId, quantity: 2 }] });
      expect(buyer.items[0].netMinor).toBe(buyer.totals.netProductMinor);
      expect(buyer.totals).not.toHaveProperty('commissionMinor');
      expect(buyer).not.toHaveProperty('change');
      const { totals } = await orderOf(orderId, P.makerA);
      const [{ maker }] = await rows(`SELECT -sum(p.amount_minor)::int AS maker FROM postings p JOIN journals j ON j.id = p.journal_id WHERE j.seller_order_id = $1 AND p.account = $2`, orderId, ACCOUNTS.makerPayable);
      expect(totals.makerPayableMinor).toBe(maker);
      expect(totals.commissionMinor + totals.makerPayableMinor + totals.serviceFeeMinor).toBe(4028);
    });
  });

  describe('once, whatever repeats or stops', () => {
    it.each([['more', { ...boxes(2), deltaMinor: 1908 }], ['less', { deltaMinor: -300 }]] as const)('activates after a restart between the bank\'s answer and the new terms (%s)', async (_name, body) => {
      const orderId = await readyOrder();
      const revision = await settledOnly(orderId, body);
      expect(await invoiceRows(orderId)).toEqual([]);
      await drain(sb);
      expect(await states(orderId)).toEqual(['activated']);
      expect(await recognised(orderId)).toEqual(['activated']);
      expect(await alerts(revision)).toEqual([]);
    });

    it('writes one invoice, one capacity change and one posting for a repeated event, three workers and a late duplicate', async () => {
      const orderId = await readyOrder();
      const start = await stock();
      const revision = await settledOnly(orderId, { ...boxes(2), deltaMinor: 1908 });
      const [paid] = await topups(orderId);
      await Promise.all([drain(sb), drain(sb), drain(sb), withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'a')), withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'b'))]);
      await deliverEvent(sb, 'charge.updated', paid.provider_object_id, randomUUID());
      await deliverEvent(sb, 'charge.updated', paid.provider_object_id, randomUUID());
      await later(MIN);
      expect((await invoiceRows(orderId)).map((i) => i.version)).toEqual([1, 2]);
      expect(await applied(revision)).toHaveLength(4);
      expect(await adjustments(orderId)).toHaveLength(1);
      expect(await stock()).toEqual({ on_hand: start.on_hand - 1, held: start.held });
      expect((await movements(orderId)).filter(([kind]) => kind === 'revision_sale_commit')).toEqual([['revision_sale_commit', 1]]);
      expect(await topups(orderId)).toHaveLength(1);
    });

    it('finds changes that were settled before this version, in batches, and leaves every other change as it was', async () => {
      const [old, other, ended] = [await readyOrder(), await readyOrder(2), await readyOrder(3)];
      const waiting = await settledOnly(old, { deltaMinor: 300 });
      const lost = await settledOnly(ended, { ...boxes(2), deltaMinor: -1908 });
      const open = await agreed(other, { deltaMinor: 301 });
      await handOver(ended);
      for (const revision of [waiting, open, lost]) await loseJobs(revision);
      await withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'start', 1));
      await drain(sb);
      expect([await states(old), await states(other), await states(ended)]).toEqual([['activated'], ['settling'], ['settling']]);
      expect(await topups(other)).toEqual([]); // not paid yet, and this never starts a payment
      expect(await alerts(lost)).toEqual(['refunded_before_handover']);
      expect(await recognised(ended)).toEqual(['price_only']);
    });
  });

  it('goes on after a full batch of changes settled before this version', async () => {
    const orders = [await readyOrder(), await readyOrder(2)];
    for (const [i, orderId] of orders.entries()) await loseJobs(await settledOnly(orderId, { deltaMinor: 300 + i }));
    await withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'two', 1));
    await drain(sb);
    for (const orderId of orders) expect(await states(orderId)).toEqual(['activated']);
  });

  describe('a record that does not fit', () => {
    it('keeps nothing of a change whose posting the money readers do not recognise, until it is repaired', async () => {
      const orderId = await readyOrder();
      const revision = await settledOnly(orderId, { deltaMinor: 300 });
      const before = await balances(orderId);
      const [{ settled_at: settledAt }] = await rows('SELECT settled_at FROM revision_settlements WHERE revision_id = $1', revision.revisionId);
      const settled = (at: Date) => forge('UPDATE revision_settlements SET settled_at = $2 WHERE revision_id = $1', revision.revisionId, at);
      await settled(new Date(sb.clock.now().getTime() + HOUR)); // a posting before the money is not counted
      await drain(sb);
      expect([await states(orderId), await alerts(revision), await invoiceRows(orderId), await adjustments(orderId), await balances(orderId)]).toEqual([['settling'], ['activation_failed'], [], [], before]);
      await settled(settledAt);
      await again('posting repaired');
      expect([await states(orderId), await recognised(orderId)]).toEqual([['activated'], ['activated']]);
    });

    it.each([
      ['another version', 'base_version = base_version - 1', 'base_version = base_version + 1'],
      ['another split of the same total', `base_agreement = jsonb_set(base_agreement, '{totals,productMinor}', to_jsonb((base_agreement->'totals'->>'productMinor')::int - 1))`,
        `base_agreement = jsonb_set(base_agreement, '{totals,productMinor}', to_jsonb((base_agreement->'totals'->>'productMinor')::int + 1))`],
    ])('does not build on terms that are not in force: %s', async (_name, spoil, repair) => {
      const orderId = await readyOrder();
      await activated(orderId, { deltaMinor: 0, description: 'With a card' });
      const revision = await settledOnly(orderId, { deltaMinor: 0, description: 'With a ribbon' }); // posts nothing, so no reader of the money would notice
      await forge(`UPDATE order_revisions SET ${spoil} WHERE id = $1`, revision.revisionId);
      await drain(sb);
      expect([await states(orderId), await alerts(revision), (await invoiceRows(orderId)).length, await active(orderId)]).toEqual([['activated', 'settling'], ['activation_failed'], 2, 2]);
      await forge(`UPDATE order_revisions SET ${repair} WHERE id = $1`, revision.revisionId);
      await again(`terms repaired ${_name}`);
      expect([await states(orderId), await active(orderId)]).toEqual([['activated', 'activated'], 3]);
    });
  });

  describe('the maker just before it takes effect', () => {
    it('returns the extra money once and keeps the original order when the maker was suspended after the payment', async () => {
      const orderId = await readyOrder();
      const start = await stock();
      const revision = await settledOnly(orderId, { ...boxes(2), deltaMinor: 1908 });
      await makerIs('restricted');
      await drain(sb);
      await later(MIN);
      expect(await states(orderId)).toEqual(['failed']);
      expect(await refundsOf(orderId)).toEqual([expect.objectContaining({ amount_minor: 1908, settled: true, payment_attempt_id: (await topups(orderId))[0].id })]);
      expect(await invoiceRows(orderId)).toEqual([]);
      expect(await applied(revision)).toEqual([]);
      expect(await stock()).toEqual(start);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await orderOf(orderId)).toMatchObject({ status: 'confirmed', totals: { totalMinor: 1908 } });
      const seen = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/revisions/${revision.revisionId}/settlement`), 200);
      expect(seen).toMatchObject({ state: 'failed', reason: 'change_not_available', returned: true });
    });

    it.each<[string, Row, string]>([
      ['adds food', { lines: [{ listingVersionId: C.versions.maamoul, quantity: 2, unitPriceMinor: 900 }] }, 'failed'],
      ['changes only the words', { description: 'Gift wrapped' }, 'activated'],
    ])('asks also for a change without a price difference: one that %s', async (_name, body, state) => {
      const orderId = await readyOrder();
      await agreed(orderId, { deltaMinor: 0, ...body });
      await makerIs('restricted');
      await drain(sb);
      expect(await states(orderId)).toEqual([state]);
      expect(await refundsOf(orderId)).toEqual([]);
    });

    it('still gives a discount that has gone back', async () => {
      const orderId = await readyOrder();
      await settledOnly(orderId, { deltaMinor: -300 });
      await makerIs('restricted');
      await drain(sb);
      expect(await states(orderId)).toEqual(['activated']);
      expect(await expectStatus(invoices(orderId), 200)).toMatchObject({ active: 2 });
    });

    it('still gives fewer boxes at a higher price each, when the lower total has gone back', async () => {
      const orderId = await readyOrder(2);
      await settledOnly(orderId, { lines: [{ listingVersionId: C.versions.maamoul, quantity: 1, unitPriceMinor: 2000 }], deltaMinor: 2120 - 3816 });
      await makerIs('restricted');
      await drain(sb);
      expect([await states(orderId), await returned(orderId)]).toEqual([['activated'], 1696]);
    });

    it('is not undone by a later suspension, and not stopped by a paused market', async () => {
      const orderId = await readyOrder();
      await settledOnly(orderId, { deltaMinor: 300 });
      await db.query("UPDATE markets SET state = 'paused' WHERE id = $1", [MARKET]);
      await drain(sb);
      expect(await states(orderId)).toEqual(['activated']);
      await makerIs('restricted');
      await withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'again'));
      await later(HOUR);
      expect(await states(orderId)).toEqual(['activated']);
      expect(await refundsOf(orderId)).toEqual([]);
    });
  });

  describe('work and stock', () => {
    it('sells the extra boxes, and keeps boxes that are no longer wanted off sale', async () => {
      const orderId = await readyOrder(2);
      const start = await stock();
      await activated(orderId, { ...boxes(3), deltaMinor: 1908 });
      expect(await stock()).toEqual({ on_hand: start.on_hand - 1, held: start.held });
      await activated(orderId, { ...boxes(1), deltaMinor: -3816 });
      expect(await stock()).toEqual({ on_hand: start.on_hand - 1, held: start.held });
      expect((await movements(orderId)).sort()).toEqual([['revision_sale_commit', 1], ['sale_commit', 2]]);
    });

    it('gives a slot exactly the work of the terms in force', async () => {
      const { orderId, slotId } = await deliveryOrder();
      await activated(orderId, { ...cakes(3), deltaMinor: 4240 });
      expect(await slotRow(slotId)).toEqual({ held: 0, committed: 3 });
      await activated(orderId, { ...cakes(2), deltaMinor: -2120 });
      expect(await slotRow(slotId)).toEqual({ held: 0, committed: 2 });
      await activated(orderId, { ...cakes(4), deltaMinor: 4240 });
      expect(await slotRow(slotId)).toEqual({ held: 0, committed: 4 });
    });

    it('keeps the extra box through a long outage', async () => {
      const orderId = await readyOrder();
      const start = await stock();
      const revision = await settledOnly(orderId, { ...boxes(2), deltaMinor: 1908 });
      await loseJobs(revision);
      await later(72 * HOUR);
      expect(await stock()).toEqual({ on_hand: start.on_hand, held: start.held + 1 });
      await withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'outage'));
      await drain(sb);
      expect(await states(orderId)).toEqual(['activated']);
    });

    it('changes nothing and tells Finance when the extra food is no longer reserved, and can be tried again', async () => {
      const orderId = await readyOrder();
      const revision = await settledOnly(orderId, { ...boxes(2), deltaMinor: 1908 });
      const hold = (state: string, by: number) => withTx(db, async (tx) => {
        await tx.query(`UPDATE revision_holds SET state = $2, resolved_at = $3 WHERE revision_id = $1`, [revision.revisionId, state, state === 'held' ? null : sb.clock.now()]);
        await tx.query('UPDATE stock_items SET held = held + $2 WHERE id = $1', [STOCK_IDS.maamoul, by]);
      });
      await hold('released', -1);
      const before = await balances(orderId);
      await drain(sb);
      expect(await states(orderId)).toEqual(['settling']);
      expect(await alerts(revision)).toEqual(['activation_failed']);
      expect(await rows(`SELECT reason FROM audit_events WHERE action = 'order.change_settlement_review' AND subject_id = $1`, revision.revisionId)).toEqual([{ reason: 'activation_failed' }]);
      expect([await invoiceRows(orderId), await active(orderId), await balances(orderId)]).toEqual([[], undefined, before]);
      await withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'still broken'));
      await drain(sb);
      expect(await rows(`SELECT 1 FROM audit_events WHERE action = 'order.change_settlement_review' AND subject_id = $1`, revision.revisionId)).toHaveLength(1);
      await hold('held', 1);
      await withTx(db, (tx) => queueRevisionBacklog(tx, sb.clock.now(), 'repaired'));
      await drain(sb);
      expect(await states(orderId)).toEqual(['activated']);
      expect([(await topups(orderId)).length, (await invoiceRows(orderId)).length, (await adjustments(orderId)).length]).toEqual([1, 2, 1]);
    });
  });

  describe('ready food that is left over (the maker decides)', () => {
    const answer = (orderId: string, revision: Row, disposition: unknown = 'return_to_stock', person: string | null = P.makerA, key?: string) =>
      api(sb, person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/leftover`, { disposition }, { idempotencyKey: key }) as Promise<Reply>;
    const open = async (orderId: string) => (await orderOf(orderId, P.makerA)).leftovers as Row[] | undefined;
    const question = (revision: Row, quantity: number) => ({ revisionId: revision.revisionId, version: revision.version,
      items: [{ listingId: C.listings.maamoul, title: 'Date maamoul box', quantity }] });
    const fewer = (orderId: string, from: number, to: number) => activated(orderId, { ...boxes(to), deltaMinor: 1908 * (to - from) });
    const given = (orderId: string) => rows(`SELECT kind, quantity, revision_id, actor_id FROM stock_movements WHERE seller_order_id = $1 AND kind NOT IN ('sale_commit', 'revision_sale_commit') ORDER BY kind, quantity`, orderId);

    it('asks the maker once, and only the maker', async () => {
      const orderId = await readyOrder(3);
      const start = await stock();
      const revision = await fewer(orderId, 3, 1);
      expect(await open(orderId)).toEqual([question(revision, 2)]);
      const queue = (await expectStatus(call(P.makerA, 'GET', '/v1/maker/orders'), 200)).orders as Row[];
      expect(queue.find((order) => order.id === orderId)!.leftovers).toEqual([question(revision, 2)]);
      expect(await orderOf(orderId)).not.toHaveProperty('leftovers');
      await again('asked again');
      await later(48 * HOUR);
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'order.change_leftover' AND payload->>'orderId' = $1`, orderId))
        .toEqual([{ recipient_id: P.makerA, payload: { orderId, revisionId: revision.revisionId } }]);
      expect([await stock(), await given(orderId)]).toEqual([start, []]); // still off sale, and not thrown away
    });

    it('asks only when the change takes effect, and not again for a later change', async () => {
      const orderId = await readyOrder(2);
      const revision = await settledOnly(orderId, { ...boxes(1), deltaMinor: -1908 });
      expect(await open(orderId)).toBeUndefined();
      expect(await answer(orderId, revision)).toMatchObject({ status: 409, body: { error: { code: 'leftover_not_available' } } });
      await drain(sb);
      expect(await open(orderId)).toEqual([question(revision, 1)]);
      await activated(orderId, { deltaMinor: 300 });
      expect(await rows(`SELECT payload->>'revisionId' AS id FROM notifications WHERE kind = 'order.change_leftover' AND payload->>'orderId' = $1`, orderId)).toEqual([{ id: revision.revisionId }]);
    });

    it('asks nothing when no ready food is left over', async () => {
      const orderId = await readyOrder();
      const more = await activated(orderId, { ...boxes(2), deltaMinor: 1908 });
      const cheaper = await activated(orderId, { deltaMinor: -299 });
      const { orderId: cakeOrder } = await deliveryOrder(2);
      const less = await activated(cakeOrder, { ...cakes(1), deltaMinor: -2120 });
      for (const [id, revision] of [[orderId, more], [orderId, cheaper], [cakeOrder, less]] as const) {
        expect(await open(id)).toBeUndefined();
        expect(await answer(id, revision)).toMatchObject({ status: 409, body: { error: { code: 'leftover_not_available' } } });
      }
      expect(await rows(`SELECT 1 FROM notifications WHERE kind = 'order.change_leftover' AND payload->>'orderId' = ANY($1)`, [orderId, cakeOrder])).toEqual([]);
    });

    it.each([['return_to_stock', 1], ['waste', 0]] as const)('does what the maker says, on the record: %s', async (disposition, back) => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const start = await stock();
      const before = await balances(orderId);
      const reply = await expectStatus(answer(orderId, revision, disposition), 200);
      expect(reply).toMatchObject({ id: orderId, items: [{ quantity: 1 }] });
      expect(reply).not.toHaveProperty('leftovers');
      expect(await stock()).toEqual({ on_hand: start.on_hand + back, held: start.held });
      expect(await given(orderId)).toEqual([{ kind: `revision_${disposition}`, quantity: 1, revision_id: revision.revisionId, actor_id: P.makerA }]);
      expect(await rows(`SELECT actor_id, after FROM audit_events WHERE action = 'order.change_leftover_answered' AND subject_id = $1`, revision.revisionId))
        .toEqual([{ actor_id: P.makerA, after: { orderId, disposition, items: [{ stockItemId: STOCK_IDS.maamoul, quantity: 1 }] } }]);
      expect(await balances(orderId)).toEqual(before);
    });

    it('answers for every kind of food the change left out', async () => {
      const created = await expectStatus(call(P.makerA, 'POST', '/v1/listings', { title: 'Date biscuits', description: 'Synthetic', priceMinor: 1000, portion: '6 pieces', ingredients: ['flour', 'dates'],
        allergensDeclared: ['wheat'], crossContact: [], allergenInfoComplete: true, storage: 'Synthetic' }), 201);
      await expectStatus(call(P.makerA, 'POST', `/v1/listings/${created.listingId}/publish`, {}), 200);
      await expectStatus(call(P.makerA, 'POST', `/v1/listings/${created.listingId}/stock`, { quantity: 5, reason: 'Synthetic batch' }), 200);
      const [{ v: version, s: item }] = await rows('SELECT v.id AS v, s.id AS s FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version JOIN stock_items s ON s.listing_id = l.id WHERE l.id = $1', created.listingId);
      const biscuits = async () => (await rows('SELECT on_hand FROM stock_items WHERE id = $1', item))[0].on_hand;
      const orderId = await readyOrder(2);
      await activated(orderId, { lines: [{ ...boxes(2).lines[0], unitPriceMinor: 1800 }, { listingVersionId: version, quantity: 1, unitPriceMinor: 1000 }], deltaMinor: 1060 });
      const revision = await activated(orderId, { ...boxes(1), deltaMinor: -2968 }); // one box less, and no biscuits at all
      expect((await open(orderId))![0].items.map((line: Row) => [line.title, line.quantity]).sort()).toEqual([['Date biscuits', 1], ['Date maamoul box', 1]]);
      const start = await stock();
      expect(await biscuits()).toBe(4);
      await expectStatus(answer(orderId, revision), 200);
      expect([await stock(), await biscuits()]).toEqual([{ on_hand: start.on_hand + 1, held: start.held }, 5]);
      expect(await open(orderId)).toBeUndefined();
    });

    it('takes one answer: the same request again repeats the reply, another one is refused', async () => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const start = await stock();
      const key = randomUUID();
      const first = await expectStatus(answer(orderId, revision, 'return_to_stock', P.makerA, key), 200);
      expect(await expectStatus(answer(orderId, revision, 'return_to_stock', P.makerA, key), 200)).toMatchObject({ id: orderId, version: first.version });
      for (const other of ['waste', 'return_to_stock']) {
        expect(await answer(orderId, revision, other)).toMatchObject({ status: 409, body: { error: { code: 'leftover_already_answered', disposition: 'return_to_stock' } } });
      }
      expect(await stock()).toEqual({ on_hand: start.on_hand + 1, held: start.held });
      expect(await given(orderId)).toHaveLength(1);
    });

    it('keeps the first of two answers at the same moment', async () => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const start = await stock();
      const replies = await behind(orderId, [() => answer(orderId, revision, 'waste'), () => answer(orderId, revision)]) as Reply[];
      expect(replies.map((reply) => reply.status)).toEqual([200, 409]);
      expect([await stock(), (await given(orderId)).map((move) => move.kind)]).toEqual([start, ['revision_waste']]);
    });

    it('is only for the maker of this order, for a change of this order, in the two known words', async () => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const other = await readyOrder();
      const waiting = await settledOnly(other, { deltaMinor: 300 });
      expect((await answer(orderId, revision, 'waste', null)).status).toBe(401);
      for (const person of [P.buyer1, P.buyer2, P.makerB]) expect(await answer(orderId, revision, 'waste', person)).toMatchObject({ status: 404, body: { error: { code: 'order_not_found' } } });
      expect(await answer(other, revision)).toMatchObject({ status: 404, body: { error: { code: 'revision_not_found' } } });
      expect(await answer(orderId, { revisionId: randomUUID() })).toMatchObject({ status: 404, body: { error: { code: 'revision_not_found' } } });
      expect(await answer(other, waiting)).toMatchObject({ status: 409, body: { error: { code: 'leftover_not_available' } } });
      for (const word of ['sold', '', null]) expect((await answer(orderId, revision, word)).status).toBe(422);
      expect(await given(orderId)).toEqual([]);
    });

    it('holds nothing else up, and can be answered after the handover', async () => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      await handOver(orderId);
      await later(72 * HOUR);
      expect(await orderRow(orderId)).toMatchObject({ status: 'completed' });
      expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', orderId)).toEqual([{ status: 'earned' }]);
      expect(await open(orderId)).toEqual([question(revision, 1)]);
      const start = await stock();
      await expectStatus(answer(orderId, revision), 200);
      expect(await stock()).toEqual({ on_hand: start.on_hand + 1, held: start.held });
    });

    it('can be answered after the customer cancelled', async () => {
      const orderId = await readyDelivery(2);
      const revision = await fewer(orderId, 2, 1);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      const start = await stock();
      await expectStatus(answer(orderId, revision), 200);
      expect(await stock()).toEqual({ on_hand: start.on_hand + 1, held: start.held });
    });

    it('asks about each of several changes on its own, answered in any order', async () => {
      const orderId = await readyOrder(4);
      const start = await stock();
      const first = await fewer(orderId, 4, 2);
      const second = await fewer(orderId, 2, 1);
      expect(await open(orderId)).toEqual([question(first, 2), question(second, 1)]);
      await expectStatus(answer(orderId, second, 'waste'), 200);
      expect(await open(orderId)).toEqual([question(first, 2)]);
      await expectStatus(answer(orderId, first), 200);
      expect(await open(orderId)).toBeUndefined();
      expect(await stock()).toEqual({ on_hand: start.on_hand + 2, held: start.held });
    });

    it('lets a restricted maker count what is left', async () => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const start = await stock();
      await makerIs('restricted');
      expect(await open(orderId)).toEqual([question(revision, 1)]);
      await expectStatus(answer(orderId, revision), 200);
      expect(await stock()).toEqual({ on_hand: start.on_hand + 1, held: start.held });
    });

    // Boxes: bought, then the changes; what the maker says before the cancellation; and what the one choice at the cancellation covers.
    it.each<[string, number, number[], (string | null)[], number]>([
      ['one open question', 2, [1], [null], 2],
      ['two open questions', 4, [2, 1], [null, null], 4],
      ['more, and then fewer', 2, [3, 1], [null, null], 3],
      ['fewer, and then more again', 2, [1, 2], [null, null], 3],
      ['one of two answered: sell it again', 4, [2, 1], ['return_to_stock', null], 2],
      ['one of two answered: thrown away', 4, [2, 1], [null, 'waste'], 3],
      ['all answered', 2, [1], ['waste'], 1],
    ])('is covered once by the maker\'s own cancellation: %s', async (_name, bought, sizes, answers, covered) => {
      for (const choice of ['return_to_stock', 'waste']) {
        const orderId = await readyOrder(bought);
        const revisions: Row[] = [];
        let now = bought;
        for (const size of sizes) { revisions.push(await fewer(orderId, now, size)); now = size; }
        for (const [n, said] of answers.entries()) if (said) await expectStatus(answer(orderId, revisions[n], said), 200);
        const start = await stock();
        const before = await given(orderId);
        await expectStatus(makerCancel(orderId, choice), 200);
        await drain(sb);
        expect(await stock()).toEqual({ on_hand: start.on_hand + (choice === 'waste' ? 0 : covered), held: start.held });
        const after = await given(orderId);
        const sum = (list: Row[]) => list.reduce((total, move) => total + move.quantity, 0);
        expect(sum(after) - sum(before)).toBe(covered);
        expect(new Set(after.slice().filter((move) => !before.some((old) => old.revision_id === move.revision_id)).map((move) => move.kind.replace('revision_', '')))).toEqual(new Set([choice]));
        expect(await open(orderId)).toBeUndefined();
        for (const [n, size] of sizes.entries()) if (size < (sizes[n - 1] ?? bought)) {
          expect(await answer(orderId, revisions[n])).toMatchObject({ status: 409, body: { error: { code: 'leftover_already_answered', disposition: answers[n] ?? choice } } });
        }
        sb.clock.advance(31 * MIN);
      }
    });

    it.each([['the answer', true], ['the cancellation', false]])('counts the box once when the maker answers and cancels at the same moment, first %s', async (_name, answerFirst) => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const start = await stock();
      const { version } = await orderRow(orderId);
      const cancel = () => call(P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion: version, reason: 'Oven broken', disposition: 'return_to_stock' });
      const say = () => answer(orderId, revision);
      const replies = await behind(orderId, answerFirst ? [say, cancel] : [cancel, say]) as Reply[];
      expect(replies.map((reply) => reply.status)).toEqual(answerFirst ? [200, 200] : [200, 409]);
      expect(await stock()).toEqual({ on_hand: start.on_hand + 2, held: start.held });
    });

    it('waits for a stock count that is being changed, and reads the new one', async () => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const start = await stock();
      const holder = await db.connect();
      let reply: Promise<Reply>;
      try {
        await holder.query('BEGIN');
        await holder.query('UPDATE stock_items SET on_hand = 2147483647 WHERE id = $1', [STOCK_IDS.maamoul]);
        reply = answer(orderId, revision);
        await blocked(1);
        await holder.query('COMMIT');
        expect(await reply).toMatchObject({ status: 409, body: { error: { code: 'stock_capacity_exceeded' } } });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        await db.query('UPDATE stock_items SET on_hand = $2 WHERE id = $1', [STOCK_IDS.maamoul, start.on_hand]);
      }
      expect(await given(orderId)).toEqual([]);
    });

    it('changes nothing when the stock count would be too large', async () => {
      const orderId = await readyOrder(2);
      const revision = await fewer(orderId, 2, 1);
      const start = await stock();
      const set = (count: number) => db.query('UPDATE stock_items SET on_hand = $2 WHERE id = $1', [STOCK_IDS.maamoul, count]);
      await set(2_147_483_647);
      try {
        expect(await answer(orderId, revision)).toMatchObject({ status: 409, body: { error: { code: 'stock_capacity_exceeded' } } });
        await set(2_147_483_646);
        expect(await makerCancel(orderId)).toMatchObject({ status: 409, body: { error: { code: 'stock_capacity_exceeded' } } }); // two boxes, room for one
      } finally { await set(start.on_hand); }
      expect(await given(orderId)).toEqual([]);
      expect(await open(orderId)).toEqual([question(revision, 1)]);
    });
  });

  describe('a price without new terms', () => {
    it('posts an agreed discount after the handover, with no invoice, and only once', async () => {
      const orderId = await readyOrder();
      const revision = await settledOnly(orderId, { deltaMinor: -300 });
      await handOver(orderId);
      const { version } = await orderRow(orderId);
      await drain(sb);
      expect((await orderRow(orderId)).version).toBe(version); // no command on an order that has ended reads its price
      await withTx(db, async (tx) => queueSettlement(tx, { id: await settlementId(revision), orderId }, 'asked again', sb.clock.now(), sb.clock.now()));
      await drain(sb);
      expect(await rows('SELECT status FROM jobs WHERE operation_key = $1', `revision.settle:${await settlementId(revision)}:asked again`)).toEqual([{ status: 'done' }]);
      expect(await rows("SELECT 1 FROM audit_events WHERE action = 'order.change_price_applied' AND subject_id = $1", revision.revisionId)).toHaveLength(1);
      expect([await states(orderId), await invoiceRows(orderId), await alerts(revision)]).toEqual([['settling'], [], []]);
      expect(await recognised(orderId)).toEqual(['price_only']);
      expect(await adjustments(orderId)).toEqual([{ amount_minor: -238 }]);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it('posts it too when the customer cancels a delivery that has left', async () => {
      const orderId = await readyDelivery();
      const revision = await settledOnly(orderId, { deltaMinor: -300 });
      await depart(orderId);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect([await states(orderId), await recognised(orderId), await alerts(revision)]).toEqual([['settling'], ['price_only'], []]);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
      expect(await returned(orderId)).toBe(300);
    });

    it('posts nothing for a discount larger than the delivery fee of an order cancelled before it left', async () => {
      const orderId = await readyDelivery();
      const revision = await settledOnly(orderId, { deltaMinor: -600 });
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect(await applied(revision)).toEqual([]);
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.revisionUnapplied]: 150 }); // for Finance, as decided
      expect(await alerts(revision)).toEqual(['refunded_before_cancellation']);
    });
  });

  describe('less food that was paid back, and then all of it was handed over (DL-52)', () => {
    it.each<[string, () => Promise<string>, (id: string) => Promise<unknown>, string]>([
      ['handed over', () => readyOrder(2), (id) => handOver(id), 'refunded_before_handover'],
      ['cancelled by the customer after it left', () => readyDelivery(2), async (id) => { await depart(id); await expectStatus(command(id, 'cancel', P.buyer1), 200); }, 'refunded_before_cancellation'],
    ])('keeps the lower price at the maker\'s cost, tells Finance and makes no invoice: %s', async (_name, order, end, reason) => {
      const orderId = await order();
      const revision = await settledOnly(orderId, { ...boxes(1), deltaMinor: -1908 });
      await end(orderId);
      await drain(sb);
      await later(HOUR);
      expect(await states(orderId)).toEqual(['settling']);
      // None for the change. A cancellation writes the first invoice, which its decision names (P03-12).
      expect((await invoiceRows(orderId)).map((i) => [i.version, i.revision_id])).toEqual((await orderRow(orderId)).status === 'canceled' ? [[1, null]] : []);
      expect(await recognised(orderId)).toEqual(['price_only']);
      expect(await adjustments(orderId)).toEqual([{ amount_minor: -1512 }]);
      expect(await alerts(revision)).toEqual([reason]);
      expect(await movements(orderId)).toEqual([['sale_commit', 2]]); // all of the food was sold
    });
  });

  it('frees the extra food of a cheaper change that came too late', async () => {
    const orderId = await readyOrder();
    const start = await stock();
    const revision = await settledOnly(orderId, { lines: [{ listingVersionId: C.versions.maamoul, quantity: 2, unitPriceMinor: 700 }], deltaMinor: -424 });
    expect(await stock()).toEqual({ on_hand: start.on_hand, held: start.held + 1 });
    await handOver(orderId);
    await drain(sb);
    expect(await recognised(orderId)).toEqual(['price_only']);
    expect(await stock()).toEqual(start);
    expect(await rows('SELECT state FROM revision_holds WHERE revision_id = $1', revision.revisionId)).toEqual([{ state: 'released' }]);
  });

  describe('food that is already being handed over', () => {
    it.each<[string, () => Promise<string>, (id: string) => Promise<unknown>]>([
      ['has left', () => readyDelivery(), depart],
      ['is being confirmed', () => readyOrder(), (id) => rows(`INSERT INTO handoff_confirmations (seller_order_id, party, actor_id, confirmed_at) VALUES ($1, 'maker', $2, $3)`, id, P.makerA, sb.clock.now())],
    ])('does not change when it %s: the extra money goes back once', async (_name, place, begin) => {
      const orderId = await place();
      const start = await stock();
      await settledOnly(orderId, { ...boxes(2), deltaMinor: 1908 });
      await begin(orderId);
      await drain(sb);
      expect(await states(orderId)).toEqual(['failed']);
      expect(await returned(orderId)).toBe(1908);
      expect(await stock()).toEqual(start);
      expect(await invoiceRows(orderId)).toEqual([]);
    });

    it('still takes a price that changed alone', async () => {
      const orderId = await readyDelivery();
      await settledOnly(orderId, { deltaMinor: 300 });
      await depart(orderId);
      await drain(sb);
      expect(await states(orderId)).toEqual(['activated']);
      expect(await orderOf(orderId)).toMatchObject({ totals: { totalMinor: 2658 } });
    });
  });

  describe('where it goes', () => {
    it('writes the next delivery terms with the new address and fee and the agreed window', async () => {
      const { orderId } = await deliveryOrder();
      const [first] = await rows('SELECT * FROM delivery_terms WHERE seller_order_id = $1', orderId);
      await activated(orderId, { deltaMinor: 150, deliveryMinor: 650, address: elsewhere, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, unitPriceMinor: 2000 }] });
      const terms = await rows('SELECT * FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version', orderId);
      expect(terms).toHaveLength(2);
      expect(terms[1]).toMatchObject({ version: 2, fee_minor: 650, address: expect.objectContaining({ line1: '99 Other Road' }), eta_starts_at: first.eta_starts_at, eta_ends_at: first.eta_ends_at });
      expect(terms[0]).toEqual(first);
      for (const person of [P.buyer1, P.makerA]) expect(await orderOf(orderId, person)).toMatchObject({ fulfillment: { address: { line1: '99 Other Road' }, feeMinor: 650 }, totals: { deliveryMinor: 650 } });
      await activated(orderId, { deltaMinor: 300 }); // neither moved
      expect(await rows('SELECT 1 FROM delivery_terms WHERE seller_order_id = $1', orderId)).toHaveLength(2);
    });

    it('looks up the address in force for the next change, and does not keep the old delivery circle for a new address', async () => {
      const { orderId } = await deliveryOrder();
      const looked: string[] = [];
      const deps = sb.deps as CoverageDeps;
      deps.addressLocator = { locate: async (place) => { looked.push(place.line1); return { latitude: 39.37, longitude: -76.46 }; } };
      const { rows: [{ revision: zone }] } = await db.query(`INSERT INTO delivery_zones (maker_id, market_id, revision, dispatch_latitude, dispatch_longitude, boundary_policy, actor_id, created_at, diameter, diameter_unit)
        SELECT $1, $2, coalesce(max(revision), 0) + 1, 39.37, -76.46, 'inclusive', $3, $4, 10, 'mi' FROM delivery_zones WHERE maker_id = $1 RETURNING revision`, [C.makers.a, MARKET, P.makerA, sb.clock.now()]);
      const zones = async () => (await rows('SELECT zone_revision FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version', orderId)).map((r) => r.zone_revision);
      const line = { listingVersionId: cake, optionKey: 'cake', quantity: 1, unitPriceMinor: 2000 };
      try {
        await forge('UPDATE delivery_terms SET zone_revision = $2 WHERE seller_order_id = $1', orderId, zone); // as an offer inside the circle
        await activated(orderId, { deltaMinor: 100, deliveryMinor: 600, lines: [line] });
        await activated(orderId, { deltaMinor: 0, address: elsewhere });
        expect(await zones()).toEqual([zone, zone, null]);
        looked.length = 0;
        await activated(orderId, { deltaMinor: 300 });
        expect([...new Set(looked)]).toEqual(['99 Other Road']);
      } finally {
        delete deps.addressLocator;
        await db.query('UPDATE delivery_zones SET superseded_at = $2 WHERE maker_id = $1 AND superseded_at IS NULL', [C.makers.a, sb.clock.now()]);
      }
    });

    it('keeps the first agreed window in the new terms after an accepted move, and shows the new time', async () => {
      const { orderId } = await deliveryOrder();
      const revision = await settledOnly(orderId, { deltaMinor: 150, deliveryMinor: 650, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, unitPriceMinor: 2000 }] });
      // STAND-IN for P03-11: an accepted move, with the agreement row it will have written.
      const [moved] = await withTx(db, async (tx) => {
        const o = (await tx.query('SELECT * FROM seller_orders WHERE id = $1', [orderId])).rows[0];
        const { eta_starts_at: from, eta_ends_at: to } = (await tx.query('SELECT * FROM delivery_terms WHERE seller_order_id = $1', [orderId])).rows[0];
        const now = sb.clock.now();
        const plus = (at: Date) => new Date(at.getTime() + HOUR);
        const { rows: [proposal] } = await tx.query(`INSERT INTO window_proposals (seller_order_id, maker_id, market_id, sequence, old_starts_at, old_ends_at, starts_at, ends_at, expires_at, actor_id, created_at)
          VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8, $9, $10) RETURNING *`, [orderId, o.maker_id, o.market_id, from, to, plus(from), plus(to), plus(now), P.makerA, now]);
        return [proposal];
      });
      await db.query(`INSERT INTO window_responses (proposal_id, seller_order_id, market_id, customer_id, decision, decided_at, actor_id, created_at) VALUES ($1, $2, $3, $4, 'accept', $5, $4, $5)`,
        [moved.id, orderId, moved.market_id, P.buyer1, sb.clock.now()]);
      await db.query(`UPDATE jobs SET due_at = due_at + interval '1 hour' WHERE status = 'ready' AND payload->>'settlementId' = $1`, [await settlementId(revision)]);
      await withTx(db, async (tx) => { await ensureAgreement(tx, await lockOrder(tx, orderId), sb.clock.now()); });
      await db.query(`UPDATE order_agreements SET current_window_id = $2 WHERE seller_order_id = $1`, [orderId, moved.id]);
      await later(HOUR);
      expect(await states(orderId)).toEqual(['activated']);
      expect((await rows('SELECT eta_starts_at, eta_ends_at FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version DESC LIMIT 1', orderId))[0]).toEqual({ eta_starts_at: moved.old_starts_at, eta_ends_at: moved.old_ends_at });
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}`), 200)).delivery).toMatchObject({ agreedWindow: { startsAt: moved.starts_at.toISOString(), endsAt: moved.ends_at.toISOString() } });
    });

    it('ends the permission to leave the food at the old door, and says so', async () => {
      const orderId = await readyDelivery();
      const { permissionId } = await expectStatus(command(orderId, 'door-permission', P.buyer1, { allow: true, destinationVersion: 1 }), 200);
      await activated(orderId, { deltaMinor: 300 }); // the same door
      expect(await rows('SELECT revoked_at FROM door_permissions WHERE id = $1', permissionId)).toEqual([{ revoked_at: null }]);
      const revision = await activated(orderId, { deltaMinor: 0, address: elsewhere });
      expect(await rows('SELECT revoked_at IS NOT NULL AS revoked FROM door_permissions WHERE id = $1', permissionId)).toEqual([{ revoked: true }]);
      expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'handoff.door_permission_ended'`)).toEqual([{ recipient_id: P.buyer1, payload: { orderId, revisionId: revision.revisionId } }]);
      expect(await orderOf(orderId)).toMatchObject({ fulfillment: { address: { line1: '99 Other Road' } } });
    });
  });

  describe('a screen from before the change took effect', () => {
    const cheaperDelivery = { deltaMinor: -450, deliveryMinor: 0, lines: [{ ...boxes(1).lines[0], unitPriceMinor: 1800 }] };
    const old = async (orderId: string, person: string, verb: string, body: Row, revised: Row) => {
      const seen = await orderOf(orderId, person);
      await activated(orderId, revised);
      const send = (expectedVersion: number) => call(person, 'POST', `/v1/orders/${orderId}/${verb}`, { expectedVersion, ...body });
      const refused = await expectStatus(send(seen.version), 409);
      const now = (await orderOf(orderId, person)).version;
      expect(refused).toMatchObject({ error: { code: 'stale_version', version: now } });
      return () => expectStatus(send(now), 200);
    };

    it('does not let the maker leave with one box when two were agreed', async () => {
      const orderId = await readyDelivery(1);
      const again = await old(orderId, P.makerA, 'start-delivery', {}, { ...boxes(2), deltaMinor: 1908 });
      expect((await orderRow(orderId)).dispatched_at).toBeNull();
      expect((await again()).items).toMatchObject([{ quantity: 2 }]);
    });

    it('does not let the customer cancel for a delivery fee that is no longer there', async () => {
      const orderId = await readyDelivery(1);
      const again = await old(orderId, P.buyer1, 'cancel', {}, cheaperDelivery);
      expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed' });
      expect(await again()).toMatchObject({ status: 'canceled' });
      expect(await returned(orderId)).toBe(450);
    });

    it('does not let the maker cancel on the old terms', async () => {
      const orderId = await readyOrder(1);
      const again = await old(orderId, P.makerA, 'maker-cancel', { reason: 'Oven broken', disposition: 'waste' }, { deltaMinor: -300 });
      expect(await again()).toMatchObject({ status: 'canceled' });
    });

    it('does not turn a yes for the old door into a yes for the new one', async () => {
      const orderId = await readyDelivery(1);
      const { destinationVersion } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoffs`), 200);
      const again = await old(orderId, P.buyer1, 'door-permission', { allow: true, destinationVersion }, { deltaMinor: 0, address: elsewhere });
      const doors = () => rows('SELECT 1 FROM door_permissions WHERE seller_order_id = $1', orderId);
      expect(await doors()).toEqual([]);
      // A ready order has no delivery terms, so the number of its door stays the same: only the version of the order tells the two apart.
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoffs`), 200)).destinationVersion).toBe(destinationVersion);
      expect(await again()).toMatchObject({ allowed: true });
      expect(await doors()).toHaveLength(1);
    });

    it('still repeats the reply of a command that was sent before', async () => {
      const orderId = await readyDelivery(1);
      const { version } = await orderOf(orderId);
      const allow = () => api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/door-permission`, { expectedVersion: version, allow: true, destinationVersion: 1 }, { idempotencyKey: `door-${orderId}` });
      const first = await expectStatus(allow(), 200);
      await activated(orderId, { deltaMinor: -300 });
      expect(await expectStatus(allow(), 200)).toEqual(first);
      expect((await rows('SELECT revoked_at FROM door_permissions WHERE seller_order_id = $1', orderId))).toEqual([{ revoked_at: null }]);
    });

    it('raises the version once for each change in force, and not for one that is refused', async () => {
      const orderId = await readyOrder(1);
      const { version } = await orderRow(orderId);
      await activated(orderId, { deltaMinor: -100 });
      await activated(orderId, { deltaMinor: 100 });
      expect((await orderRow(orderId)).version).toBe(version + 2);
      await settledOnly(orderId, { deltaMinor: 100 });
      await makerIs('restricted');
      await drain(sb);
      expect(await states(orderId)).toEqual(['activated', 'activated', 'failed']);
      expect((await orderRow(orderId)).version).toBe(version + 2);
    });
  });

  it('shows the maker the same first payment again when a request is repeated after a change', async () => {
    const orderId = await readyOrder(2);
    const revision = await activated(orderId, { ...boxes(1), deltaMinor: -1908 });
    const answer = () => api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/leftover`, { disposition: 'waste' }, { idempotencyKey: `answer-${orderId}` });
    const first = await expectStatus(answer(), 200);
    expect(first).toMatchObject({ totals: { totalMinor: 1908 }, payment: { attempts: [{ amountMinor: 3816 }] } });
    expect((await expectStatus(answer(), 200)).payment).toEqual(first.payment);
  });

  describe('a cancellation after the change took effect', () => {
    it.each<[string, Row[], number[]]>([
      ['an increase', [{ deltaMinor: 300 }], [1908, 300]],
      ['a discount', [{ deltaMinor: -300 }], [300, 1608]],
      ['an increase and then a discount', [{ deltaMinor: 300 }, { deltaMinor: -500 }], [500, 1408, 300]],
    ])('by the maker returns and reverses the revised amounts: %s', async (_name, changes, refunds) => {
      const orderId = await readyOrder();
      for (const change of changes) await activated(orderId, change);
      await expectStatus(makerCancel(orderId), 200);
      await drain(sb);
      const all = await refundsOf(orderId);
      expect(all.map((r) => r.amount_minor).sort()).toEqual([...refunds].sort());
      expect(all.every((r) => r.settled)).toBe(true);
      const paid = (await rows(`SELECT sum(amount_minor)::int AS paid FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded'`, orderId))[0].paid;
      expect(await returned(orderId)).toBe(paid);
      const left = await balances(orderId);
      for (const account of [ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation, ACCOUNTS.commissionRevenue, ACCOUNTS.serviceFeeRevenue]) expect(left).not.toHaveProperty(account);
      // The maker owes only the cost of the first payment, as for any order they cancel.
      const [{ fee }] = await rows('SELECT coalesce(fee_minor, 0)::int AS fee FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NULL', orderId);
      expect(left[ACCOUNTS.makerPayable] ?? 0).toBe(fee);
      expect(await rows(`SELECT coalesce(sum(amount_minor), 0)::int AS sum FROM maker_adjustments WHERE seller_order_id = $1 AND reason IN ('order_change', 'order_change_reversed')`, orderId)).toEqual([{ sum: 0 }]);
      const told = await rows('SELECT payload FROM notifications WHERE event_key = $1', `order.canceled_by_maker:${orderId}`);
      expect(told[0].payload.refundMinor).toBe(paid - changes.reduce((sum, c) => sum + Math.max(0, -c.deltaMinor), 0));
    });

    it('by the maker leaves both payout pages readable, after a higher and after a lower price', async () => {
      const page = async (orderId: string) => {
        const maker = MakerPayouts.parse(await expectStatus(call(P.makerA, 'GET', '/v1/maker/payouts'), 200));
        const finance = FinancePayouts.parse(await expectStatus(call(P.founderA, 'GET', `/v1/ops/markets/${MARKET}/makers/${C.makers.a}/payouts`), 200));
        expect(finance.adjustments).toEqual(maker.adjustments);
        return { ...maker, lines: maker.lines.filter((l) => l.orderId === orderId), adjustments: maker.adjustments.filter((a) => a.orderId === orderId) };
      };
      const cancelled: [string, number][] = [];
      for (const [deltaMinor, amountMinor] of [[300, 238], [-300, -238]]) {
        sb.clock.advance(31 * MIN); // past the duplicate-basket window
        const orderId = await readyOrder();
        await activated(orderId, { deltaMinor });
        expect((await page(orderId)).adjustments).toMatchObject([{ amountMinor, reason: 'order_change', batchId: null, includedInPreview: false }]);
        await expectStatus(makerCancel(orderId), 200);
        await drain(sb);
        cancelled.push([orderId, amountMinor]);
      }
      const check = async () => {
        for (const [orderId, amountMinor] of cancelled) {
          const seen = await page(orderId);
          expect(seen).toMatchObject({ availableMinor: 0, lines: [{ state: 'reversed', amountMinor: 0 }] });
          expect(seen.adjustments).toEqual(expect.arrayContaining([expect.objectContaining({ amountMinor, reason: 'order_change', includedInPreview: false }),
            expect.objectContaining({ amountMinor: -amountMinor, reason: 'order_change_reversed' })]));
        }
      };
      await check();
      // The same once there is a payout calendar, so that a next payout is worked out.
      await withTx(sb.deps.pool, (tx) => recordPayoutCycle(tx, { makerId: C.makers.a, marketId: MARKET, currency: 'USD' }, { version: 'synthetic-v2', plan: 'basic',
        cadence: 'fortnightly', effectiveAt: sb.clock.now(), anchor: new Date(sb.clock.now().getTime() + 7 * 24 * HOUR).toISOString().slice(0, 10),
        cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
      await check();
      const next = await page(cancelled[0][0]);
      expect(next.nextRun).not.toBeNull();
      expect(next.scheduleReason).toBe('finance_review');
    });

    it('by the maker counts a further discount that is on its way', async () => {
      const orderId = await readyOrder();
      await activated(orderId, { deltaMinor: 300 });
      await settledOnly(orderId, { deltaMinor: -200 });
      await expectStatus(makerCancel(orderId), 200);
      await drain(sb);
      expect(await returned(orderId)).toBe(2208);
      expect(await states(orderId)).toEqual(['activated', 'failed']);
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.revisionUnapplied);
    });

    it.each<[string, Row, number]>([
      ['removed', { deliveryMinor: 0, deltaMinor: -500 }, 0],
      ['raised', { deliveryMinor: 650, deltaMinor: 150 }, 650],
    ])('by the customer returns the delivery fee in force when it was %s', async (_name, change, fee) => {
      const { orderId } = await deliveryOrder();
      await activated(orderId, { ...change, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1, unitPriceMinor: 2000 }] });
      const before = await returned(orderId);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect(await returned(orderId) - before).toBe(fee);
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.makerPayable]: -1680, [ACCOUNTS.commissionRevenue]: -320, [ACCOUNTS.serviceFeeRevenue]: -120 });
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
    });

    it('by the customer leaves no empty adjustment when the whole original share was the delivery fee', async () => {
      const orderId = await readyDelivery(); // the maker's share is 1512 + 450
      await activated(orderId, { deliveryMinor: 1962, deltaMinor: 1512, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1, unitPriceMinor: 1800 }] });
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect(await returned(orderId)).toBe(1962);
      expect(await adjustments(orderId, 'customer_late_cancel_retained')).toEqual([]);
      expect(await balances(orderId)).toMatchObject({ [ACCOUNTS.makerPayable]: -1512, [ACCOUNTS.commissionRevenue]: -288, [ACCOUNTS.serviceFeeRevenue]: -108 });
    });

    it('by the maker does not return a double payment twice', async () => {
      const orderId = await readyOrder();
      const revision = await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [first] = await topups(orderId);
      const declined = { ...await sb.fake.retrievePayment(first.provider_object_id), status: 'failed' as const, failureCode: 'card_declined' };
      expect(await withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: first.id, snapshot: declined }))).toBe('failed');
      sb.fake.scriptCharges('processing');
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/payment`, { expectedVersion: revision.version, paymentMethodRef: 'pm_fake_second_card' }), 202);
      await drain(sb);
      const second = (await topups(orderId))[1];
      const uncertain = vi.spyOn(sb.fake, 'cancelPayment').mockResolvedValue('uncertain');
      try {
        sb.fake.settleCharge(first.provider_object_id, 'succeeded'); // the bank corrects itself
        await deliverEvent(sb, 'charge.updated', first.provider_object_id);
        await later(20 * MIN);
      } finally { uncertain.mockRestore(); }
      sb.fake.settleCharge(second.provider_object_id, 'succeeded');
      await deliverEvent(sb, 'charge.updated', second.provider_object_id);
      for (let i = 0; i < 4; i++) await later(12 * HOUR);
      expect([await states(orderId), await returned(orderId)]).toEqual([['activated'], 300]);
      await expectStatus(makerCancel(orderId), 200);
      await drain(sb);
      expect(await returned(orderId)).toBe(1908 + 300 + 300); // everything that was paid, each payment once
      expect(await balances(orderId)).not.toHaveProperty(ACCOUNTS.refundObligation);
    });

    it('by the customer after departure returns nothing', async () => {
      const orderId = await readyDelivery();
      await activated(orderId, { deltaMinor: 300 });
      await depart(orderId);
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      expect(await returned(orderId)).toBe(0);
    });

    it('takes the rest of a delivery fee from the extra payment when the first one is used up', async () => {
      const orderId = await readyDelivery(); // 2358
      await activated(orderId, { deltaMinor: 1000 });
      await activated(orderId, { deltaMinor: -2100 }); // 258 left on the first payment
      await expectStatus(command(orderId, 'cancel', P.buyer1), 200);
      await drain(sb);
      const [first] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NULL', orderId);
      expect((await refundsOf(orderId)).slice(1).map((r) => [r.payment_attempt_id === first.id, r.amount_minor, r.settled])).toEqual([[true, 258, true], [false, 192, true]]);
    });
  });

  describe('at the same moment', () => {
    it.each<[string, boolean]>([['the cancellation is first', true], ['the change is first', false]])('a maker cancellation and the activation leave one full refund: %s', async (_name, cancelFirst) => {
      const orderId = await readyOrder();
      const revision = await settledOnly(orderId, { deltaMinor: 300 });
      const [paid] = await topups(orderId);
      const { version } = await orderRow(orderId);
      const cancel = () => call(P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion: version, reason: 'Oven broken', disposition: 'waste' });
      const work = () => drain(sb);
      const [reply] = (await behind(orderId, cancelFirst ? [cancel, work] : [work, cancel])).slice(cancelFirst ? 0 : 1) as Reply[];
      // The maker asked on the old terms. If the change is first, the maker sees the new ones and asks again.
      expect(reply.status).toBe(cancelFirst ? 200 : 409);
      if (!cancelFirst) await expectStatus(makerCancel(orderId, 'waste'), 200);
      await deliverEvent(sb, 'charge.updated', paid.provider_object_id, randomUUID()); // a duplicate, late success
      await later(MIN);
      expect(await orderRow(orderId)).toMatchObject({ status: 'canceled', cancel_reason: 'maker_canceled' });
      expect(await states(orderId)).toEqual([cancelFirst ? 'failed' : 'activated']);
      expect((await refundsOf(orderId)).map((r) => [r.amount_minor, r.settled]).sort()).toEqual([[1908, true], [300, true]].sort());
      const left = await balances(orderId);
      for (const account of [ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation, ACCOUNTS.commissionRevenue, ACCOUNTS.serviceFeeRevenue]) expect(left).not.toHaveProperty(account);
      // The settlement keeps its operation and its journal either way.
      expect(await rows('SELECT operation_id IS NOT NULL AS o, journal_id IS NOT NULL AS j FROM revision_settlements WHERE revision_id = $1', revision.revisionId)).toEqual([{ o: true, j: true }]);
    });

    // Found by Lina's review. Each order holds one of the two foods the other one needs next, unless the cancellation also locks what a change has sold, in the sorted step.
    it('a maker cancellation and the change of another order over the same two foods do not wait in a circle', async () => {
      const { listingId } = await expectStatus(call(P.makerA, 'POST', '/v1/listings', { title: 'Date biscuits', description: 'Synthetic', priceMinor: 1000, portion: '6 pieces', ingredients: ['flour', 'dates'],
        allergensDeclared: ['wheat'], crossContact: [], allergenInfoComplete: true, storage: 'Synthetic' }), 201);
      await expectStatus(call(P.makerA, 'POST', `/v1/listings/${listingId}/publish`, {}), 200);
      await expectStatus(call(P.makerA, 'POST', `/v1/listings/${listingId}/stock`, { quantity: 50, reason: 'Synthetic batch' }), 200);
      const [{ version: listingVersionId, item }] = await rows(`SELECT v.id AS version, s.id AS item FROM listings l
        JOIN listing_versions v ON v.listing_id = l.id AND v.version = l.published_version JOIN stock_items s ON s.listing_id = l.id WHERE l.id = $1`, listingId);
      expect(item > STOCK_IDS.maamoul).toBe(true); // the sorted step takes the maamoul first
      const [biscuits, box] = [{ listingVersionId, quantity: 1, unitPriceMinor: 1000 }, { ...boxes(1).lines[0], unitPriceMinor: 1800 }];
      const canceled = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId, expectedTotalMinor: 1060, quantity: 1 });
      await activated(canceled, { lines: [biscuits, box], deltaMinor: 1908 });
      const changed = await readyOrder();
      await settledOnly(changed, { lines: [box, biscuits], deltaMinor: 1060 });
      const deadlocks = async () => Number((await rows('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()'))[0].deadlocks);
      const [before, { version }] = [await deadlocks(), await orderRow(canceled)];
      const holder = await db.connect();
      let cancel: Promise<Reply>;
      let work: Promise<unknown>;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM stock_items WHERE id = $1 FOR UPDATE', [item]);
        cancel = call(P.makerA, 'POST', `/v1/orders/${canceled}/maker-cancel`, { expectedVersion: version, reason: 'Oven broken', disposition: 'return_to_stock' });
        void cancel.catch(() => undefined);
        await blocked(1);
        work = drain(sb);
        void work.catch(() => undefined);
        await blocked(2);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect((await cancel).status).toBe(200);
      await work;
      await new Promise((resolve) => setTimeout(resolve, 1500)); // PostgreSQL publishes its count with a delay
      expect(await deadlocks()).toBe(before);
      await later(MIN);
      expect(await states(changed)).toEqual(['activated']);
    });

    it('activates while the payouts and the subscription of the same maker are worked out', async () => {
      const scope = { makerId: C.makers.a, marketId: MARKET, currency: 'USD' };
      const anchor = new Date(sb.clock.now().getTime() + 7 * 24 * HOUR).toISOString().slice(0, 10);
      await withTx(db, (tx) => recordPayoutCycle(tx, scope, { version: 'synthetic-v1', plan: 'basic', cadence: 'fortnightly', effectiveAt: sb.clock.now(), anchor,
        cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
      const orders: string[] = [];
      for (let n = 1; n <= 3; n++) { const id = await readyOrder(n); await settledOnly(id, { ...boxes(n + 1), deltaMinor: 1908 }); orders.push(id); }
      const clock = () => sb.clock.now();
      const finance = () => [withTx(db, (tx) => inspectPayout(tx, scope, anchor, clock)), withTx(db, (tx) => subscriptionEarnings(tx, scope, sb.clock, sb.fake.account))];
      await Promise.all([drain(sb), drain(sb), ...Array.from({ length: 5 }, finance).flat()]); // a deadlock is thrown
      await drain(sb);
      for (const id of orders) expect(await states(id)).toEqual(['activated']);
      expect(await rows(`SELECT last_error FROM jobs WHERE last_error LIKE '%deadlock%'`)).toEqual([]);
    });
  });

  describe('a discount larger than the first payment can return', () => {
    it.each([[[] as Row[]], [[{ deltaMinor: 50 }]]])('ends the change and moves no money (after %j)', async (earlier) => {
      const orderId = await readyOrder();
      for (const change of earlier) await activated(orderId, change);
      await activated(orderId, { deltaMinor: 300 });
      const [before, last] = [await balances(orderId), await active(orderId)];
      const total = (await orderOf(orderId)).totals.totalMinor as number;
      const revision = await agreed(orderId, { deltaMinor: 258 - total }); // more than 1908
      await drain(sb);
      expect((await states(orderId)).at(-1)).toBe('failed');
      expect(await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/revisions/${revision.revisionId}/settlement`), 200)).toMatchObject({ state: 'failed', reason: 'refund_exceeds_payment' });
      expect([await balances(orderId), await active(orderId), await refundsOf(orderId)]).toEqual([before, last, []]);
      expect(await orderOf(orderId)).toMatchObject({ totals: { totalMinor: total } });
    });
  });
});
