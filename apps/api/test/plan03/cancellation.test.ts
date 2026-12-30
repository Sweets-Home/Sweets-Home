import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { ensureFirstAttempt } from '../../src/modules/handoff/handoff';
import { ACCOUNTS } from '../../src/modules/ledger/journals';
import { readBeneficiaryQualification } from '../../src/modules/ledger/tiers/qualification';
import { creditBalance, moveCredit } from '../../src/modules/operations/credit';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { lockOrder } from '../../src/modules/orders/repo';
import { applyRefundSnapshot } from '../../src/modules/payments/refunds';
import { appliedChanges } from '../../src/modules/reconciliation/money-trail';
import { accept, api, deliverEvent, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { prepare } from '../payments/partial-refunds/fixture';

// P03-12 · Cancellation and refund reconciliation (R14, R12). Synthetic people and food, fake payments.
//
// The card's order: product 2000, service fee 120, delivery 800, no tax: 2920. Commission 320, the maker's share 2480 (1680 for a pickup).

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const UNTIL_DELIVERY = 'free-cancel-until-delivery-v1';
const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
type Row = Record<string, any>;
type Reply = { status: number; body: any };
interface Place { id: string; startsAt: string; endsAt: string }

describe('P03-12 cancellation', () => {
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
  const versionOf = async (id: string) => (await orderRow(id)).version as number;
  const slotRow = async (id: string) => (await rows('SELECT held, committed FROM capacity_slots WHERE id = $1', id))[0];
  const states = async (id: string) => (await rows('SELECT state FROM order_revisions WHERE seller_order_id = $1 ORDER BY version', id)).map((r) => r.state);
  const decisions = (id: string) => rows('SELECT * FROM cancel_decisions WHERE seller_order_id = $1', id);
  const linked = (id: string) => rows(`SELECT rr.id, rr.amount_minor, rr.reason FROM cancel_decision_refunds l JOIN refund_reservations rr ON rr.id = l.refund_reservation_id
    WHERE l.seller_order_id = $1 ORDER BY rr.amount_minor DESC`, id);
  const refundsOf = (id: string) => rows(`SELECT rr.id, rr.reason, rr.amount_minor, rr.credit_minor, rr.payment_attempt_id, rr.settled_at IS NOT NULL AS settled, r.id AS refund_id, r.status, r.provider_object_id AS ref,
      r.operation_key FROM refund_reservations rr JOIN LATERAL (SELECT * FROM refunds WHERE reservation_id = rr.id ORDER BY attempt_no DESC LIMIT 1) r ON true
    WHERE rr.seller_order_id = $1 ORDER BY rr.created_at, rr.amount_minor DESC`, id);
  const returned = async (id: string) => (await refundsOf(id)).filter((r) => r.settled).reduce((sum, r) => sum + r.amount_minor, 0);
  const notices = (id: string, kind: string) => rows(`SELECT recipient_id, payload FROM notifications WHERE kind = $1 AND payload->>'orderId' = $2 ORDER BY recipient_id`, kind, id);
  const adjustments = async (id: string) => Object.fromEntries((await rows('SELECT reason, sum(amount_minor)::int AS sum FROM maker_adjustments WHERE seller_order_id = $1 GROUP BY 1', id)).map((r) => [r.reason, r.sum]));
  const attempts = (id: string) => rows('SELECT result, reason, resolved_at, agreed_starts_at FROM handoff_attempts WHERE seller_order_id = $1', id);
  const outboxOf = async (id: string) => (await rows(`SELECT payload->>'reason' AS reason FROM outbox WHERE aggregate_id = $1 AND event_type = 'order.canceled'`, id)).map((r) => r.reason);
  const alerts = async (id: string) => (await rows(`SELECT DISTINCT payload->>'reason' AS reason FROM notifications WHERE kind LIKE 'finance.%' AND payload->>'orderId' = $1 ORDER BY 1`, id)).map((r) => r.reason);
  const processorFee = async (id: string) => (await rows('SELECT coalesce(fee_minor, 0)::int AS fee FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NULL AND status = $2', id, 'succeeded'))[0].fee as number;
  const at = (time: string | Date | number, delta = 0) => sb.clock.set(new Date(new Date(time).getTime() + delta).toISOString());

  /** What the books say about one order's money, by who has it. Every payment is in exactly one of the three. */
  async function split(orderId: string) {
    const totals = Object.fromEntries((await rows(`SELECT p.account, sum(p.amount_minor)::int AS total FROM postings p JOIN journals j ON j.id = p.journal_id WHERE j.seller_order_id = $1 GROUP BY 1`, orderId)).map((r) => [r.account, r.total]));
    const of = (...accounts: string[]) => accounts.reduce((sum, account) => sum + (totals[account] ?? 0), 0);
    const [{ captured }] = await rows(`SELECT coalesce(sum(a.amount_minor + coalesce(m.amount_minor, 0)), 0)::int AS captured FROM payment_attempts a LEFT JOIN mixed_order_credit m ON m.id = a.credit_reservation_id
      WHERE a.seller_order_id = $1 AND a.status = 'succeeded'`, orderId);
    return { captured, returned: await returned(orderId), owed: 0 - of(ACCOUNTS.refundObligation), waiting: 0 - of(ACCOUNTS.revisionUnapplied),
      kept: 0 - of(ACCOUNTS.makerPayable, ACCOUNTS.makerCostRecovery, ACCOUNTS.commissionRevenue, ACCOUNTS.serviceFeeRevenue, ACCOUNTS.taxPayable),
      maker: 0 - of(ACCOUNTS.makerPayable), commission: 0 - of(ACCOUNTS.commissionRevenue), serviceFee: 0 - of(ACCOUNTS.serviceFeeRevenue), tax: 0 - of(ACCOUNTS.taxPayable) };
  }

  /** True after every case. The money of an order is added up once, after the case that cancelled it. */
  const added = new Set<string>();
  async function booksAddUp() {
    expect(await rows('SELECT p.journal_id FROM postings p JOIN journals j ON j.id = p.journal_id GROUP BY 1, j.currency HAVING sum(p.amount_minor) <> 0')).toEqual([]);
    expect(await rows(`SELECT c.id FROM capacity_slots c WHERE
        (c.held, c.committed) <> (SELECT coalesce(sum(units) FILTER (WHERE state = 'held'), 0), coalesce(sum(units) FILTER (WHERE state = 'committed'), 0)
          FROM (SELECT slot_id, units, state FROM slot_holds UNION ALL SELECT slot_id, units, state FROM revision_holds) h WHERE h.slot_id = c.id)`)).toEqual([]);
    // A cancelled order that had been paid keeps no work, no open attempt and exactly one decision.
    const canceled = (await rows(`SELECT o.id FROM seller_orders o WHERE o.status = 'canceled' AND o.confirmed_at IS NOT NULL`)).filter(({ id }) => !added.has(id));
    expect(await rows(`SELECT o.id FROM seller_orders o WHERE o.status = 'canceled' AND o.confirmed_at IS NOT NULL AND (
        EXISTS (SELECT 1 FROM slot_holds h WHERE h.seller_order_id = o.id AND h.state <> 'released')
        OR EXISTS (SELECT 1 FROM revision_holds h JOIN order_revisions r ON r.id = h.revision_id WHERE h.seller_order_id = o.id AND h.slot_id IS NOT NULL AND h.state <> 'released' AND r.state <> 'settling')
        OR EXISTS (SELECT 1 FROM handoff_attempts a WHERE a.seller_order_id = o.id AND a.result IS NULL)
        OR 1 <> (SELECT count(*) FROM cancel_decisions d WHERE d.seller_order_id = o.id AND d.decided_at = o.terminal_at AND d.journal_id IS NOT NULL AND d.invoice_id IS NOT NULL))`)).toEqual([]);
    // Every payment is returned, still owed or kept. Nothing else.
    for (const { id } of canceled) {
      const { captured, returned: back, owed, waiting, kept } = await split(id);
      expect({ id, sum: back + owed + waiting + kept }).toEqual({ id, sum: captured });
      added.add(id);
    }
    expect(await rows(`SELECT j.id FROM journals j WHERE j.kind = 'revision_applied' AND NOT EXISTS (SELECT 1 FROM ${appliedChanges} x WHERE x.journal_id = j.id)`)).toEqual([]);
  }

  // ---- times and orders ----
  let day = Date.parse('2027-02-01T00:00:00Z'); // a Monday
  async function newPlace(): Promise<Place> {
    day = Math.max(day, Math.floor(sb.clock.now().getTime() / DAY) * DAY + 72 * HOUR);
    do day += DAY; while ([0, 6].includes(new Date(day).getUTCDay()));
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${new Date(day).toISOString().slice(0, 10)}`), 200)).slots[1];
  }
  const DELIVERY = { handoff: 'delivery', deliveryMinor: 800, deliveryPostalCode: '21236' };
  /** An order that has been requested and not yet accepted. */
  async function requested(over: Row = {}) {
    const from = await newPlace();
    const delivery = over.handoff === 'delivery';
    const inquiryId = (await expectStatus(call(P.buyer1, 'POST', '/v1/inquiries', { makerId: C.makers.a, occasion: 'birthday', portions: 8, handoff: over.handoff ?? 'pickup' }), 201)).id;
    const quote = await expectStatus(call(P.makerA, 'POST', `/v1/inquiries/${inquiryId}/quotes`, {
      expectedVersion: 0, slotId: from.id, handoff: 'pickup', priceMinor: 2000, description: 'Two-layer cake', lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }], ...over }), 201);
    const { consentId } = await expectStatus(call(P.buyer1, 'POST', `/v1/inquiries/${inquiryId}/quotes/${quote.quoteId}/accept`, { expectedVersion: 1 }), 201);
    return { from, ...await submitted({ makerId: C.makers.a, quoteConsentId: consentId, ...(delivery ? { fulfillment: { method: 'delivery', address } } : {}) }) };
  }
  async function submitted(seller: Row) {
    const offer = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [seller] }), 200);
    const placed = await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201);
    return { orderId: placed.orders[0].sellerOrderId as string };
  }
  async function confirm(orderId: string) {
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', payment_status: 'succeeded' });
  }
  /** An agreed, paid order for a time on its own day. */
  async function dated(over: Row = {}) {
    const made = await requested(over);
    await confirm(made.orderId);
    return made;
  }
  /** Part of the price is paid with store credit. */
  async function mixed(creditMinor: number, over: Row = {}) {
    const made = await requested(over);
    const scope = { marketId: MARKET, currency: 'USD' as const, orderId: made.orderId };
    const reserve = { ...scope, kind: 'reserve' as const, amountMinor: creditMinor, id: randomUUID(), tender: 'mixed' as const };
    await withTx(db, (tx) => moveCredit(tx, sb.deps, P.buyer1, reserve));
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, made.orderId)).status).toBe(202);
    await withTx(db, (tx) => moveCredit(tx, sb.deps, P.founderA, { ...scope, kind: 'apply' as const, id: randomUUID(), reservationId: reserve.id }));
    await drain(sb);
    expect(await orderRow(made.orderId)).toMatchObject({ status: 'confirmed', total_minor: 2920 });
    return made;
  }
  /** Ready boxes: 1800 product and 108 service fee each, 450 for a delivery. */
  const readyPickup = () => placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908, quantity: 1 });
  async function readyDelivery(quantity = 1) {
    const { orderId } = await submitted({ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.maamoul, quantity }], fulfillment: { method: 'delivery', address } });
    await confirm(orderId);
    return orderId;
  }

  // ---- windows ----
  const propose = async (orderId: string, to: Place) => call(P.makerA, 'POST', `/v1/orders/${orderId}/windows`, { expectedVersion: await versionOf(orderId), start: to.startsAt, end: to.endsAt });
  const offered = async (orderId: string, to?: Place) => (await expectStatus(propose(orderId, to ?? await newPlace()), 201)).proposalId as string;
  const respond = async (orderId: string, proposalId: string, decision: string, version?: number) =>
    call(P.buyer1, 'POST', `/v1/orders/${orderId}/windows/${proposalId}/respond`, { expectedVersion: version ?? await versionOf(orderId), decision });
  async function answered(orderId: string, decision: 'accept' | 'reject', to?: Place) {
    const place = to ?? await newPlace();
    return { ...await expectStatus(respond(orderId, await offered(orderId, place), decision), 200), place } as Row;
  }
  const view = (orderId: string, person: string = P.buyer1) => expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200);

  // ---- commands ----
  const command = async (orderId: string, verb: string, person: string, body: Row = {}, key?: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/${verb}`, { expectedVersion: await versionOf(orderId), ...body }, key);
  const cancel = (orderId: string, body: Row = {}, key?: string) => command(orderId, 'cancel', P.buyer1, body, key);
  const makerCancel = (orderId: string, body: Row = {}, key?: string) => command(orderId, 'maker-cancel', P.makerA, { reason: 'Oven broken', disposition: 'waste', ...body }, key);
  const supportCancel = async (orderId: string) => call(P.support, 'POST', `/v1/ops/orders/${orderId}/cancel-for-maker`, { expectedVersion: await versionOf(orderId), reason: 'The maker phoned: oven broken' });
  const FOR_MAKER = [['the maker', makerCancel], ['support for the maker', supportCancel]] as [string, (orderId: string) => Promise<Reply>][];
  const depart = (orderId: string, body: Row = {}) => command(orderId, 'start-delivery', P.makerA, body);
  const confirmHandoff = (orderId: string, person: string) => call(person, 'POST', `/v1/orders/${orderId}/handoffs/confirm`, {});
  const code = async (orderId: string) => (await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200)).code;
  const enterCode = (orderId: string, value: string) => call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code: value });
  /** A cancellation that must work, and then the bank's answers. */
  async function canceled(result: Promise<Reply>) {
    const body = await expectStatus(result, 200);
    expect(body.status).toBe('canceled');
    await drain(sb);
    return body;
  }

  // ---- changes of food and price ----
  const cakes = (quantity: number, unitPriceMinor = 2000) => ({ lines: [{ listingVersionId: cake, optionKey: 'cake', quantity, unitPriceMinor }] });
  const vote = (orderId: string, revision: Row, person: string) =>
    call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision: 'approve' });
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

  // ---- races ----
  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, each on its own connection, all waiting behind the rows this test holds. */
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
    await drain(sb);
    return results;
  }
  const seen = (replies: any[]) => replies.map((reply: Reply) => (reply.status < 300 ? reply.status : `${reply.status} ${reply.body.error.code}`));

  /** What a refused cancellation must leave exactly as it was. */
  async function kept(orderId: string) {
    const out: Row = {};
    for (const table of ['seller_orders', 'journals', 'payables', 'maker_adjustments', 'refund_reservations', 'slot_holds', 'revision_holds', 'handoff_attempts', 'cancel_decisions', 'order_agreements', 'window_responses']) {
      out[table] = await rows(`SELECT * FROM ${table} x WHERE ${table === 'seller_orders' ? 'id' : 'seller_order_id'} = $1 ORDER BY to_jsonb(x)::text`, orderId);
    }
    return out;
  }
  const forge = (sql: string, ...values: unknown[]) => withTx(db, async (tx) => {
    await tx.query("SET LOCAL session_replication_role = 'replica'");
    expect((await tx.query(sql, values)).rowCount).toBe(1);
  });
  /** What the product recorded for the maker's score. */
  const outcomes = (orderId: string) => rows(`SELECT version, responsibility, outcome, point_units, eligible, evidence_refs FROM fulfillment_decisions WHERE seller_order_id = $1`, orderId);
  const COUNTS = [{ version: 1, responsibility: 'maker', outcome: 'maker_failure', point_units: 0, eligible: true }];
  const COUNTS_NOT = [{ version: 1, responsibility: 'customer', outcome: 'customer_canceled', point_units: null, eligible: false }];

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    // A first sale, and a goodwill credit on it that the mixed payments use.
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 100, reason: 'Synthetic batch for this suite' }), 200);
    const source = await readyPickup();
    await expectStatus(enterCode(source, await code(source)), 200);
    const proposal = await expectStatus(call(P.support, 'POST', '/v1/ops/approvals/goodwill-credits', { orderId: source, amountMinor: 1500, reason: 'Synthetic allowance' }), 201);
    await expectStatus(call(P.founderB, 'POST', `/v1/ops/approvals/${proposal.requestId}/decisions`, { termsHash: proposal.termsHash, decision: 'approve' }), 200);
    await drain(sb);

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
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(31 * MIN); }); // past the duplicate-basket window of the case before
  afterEach(async () => {
    delete sb.deps.rescheduleRule;
    await booksAddUp();
  });

  describe('who gets what', () => {
    type Setting = { over?: Row; free?: boolean; left?: boolean; by?: 'maker' };
    const full = { back: 2920, commission: 0, serviceFee: 0, maker: 'fee' };
    it.each<[string, Setting, Row]>([
      ['a delivery before departure', { over: DELIVERY }, { kind: 'customer_before_departure', back: 800, commission: 320, serviceFee: 120, maker: 1680, reason: 'customer_delivery_cancel_before_dispatch' }],
      ['a delivery after departure', { over: DELIVERY, left: true }, { kind: 'customer_after_departure', back: 0, commission: 320, serviceFee: 120, maker: 2480, reason: 'customer_delivery_cancel_after_dispatch' }],
      ['a pickup', {}, { kind: 'customer_pickup', back: 0, commission: 320, serviceFee: 120, maker: 1680, reason: 'customer_pickup_cancel' }],
      ['a delivery with the free right', { over: DELIVERY, free: true }, { kind: 'customer_free', ...full, reason: 'maker_canceled' }],
      ['a delivery with the free right after departure', { over: DELIVERY, free: true, left: true }, { kind: 'customer_free', ...full, reason: 'maker_canceled' }],
      ['a pickup with the free right', { free: true }, { kind: 'customer_free', ...full, back: 2120, reason: 'maker_canceled' }],
      ['a delivery cancelled by the maker', { over: DELIVERY, by: 'maker' }, { kind: 'maker', ...full, reason: 'maker_canceled' }],
      ['a delivery cancelled by the maker after departure', { over: DELIVERY, by: 'maker', left: true }, { kind: 'maker', ...full, reason: 'maker_canceled' }],
      ['a delivery cancelled by the maker although the customer could cancel for free', { over: DELIVERY, by: 'maker', free: true }, { kind: 'maker', ...full, reason: 'maker_canceled' }],
      ['a pickup cancelled by the maker', { by: 'maker' }, { kind: 'maker', ...full, back: 2120, reason: 'maker_canceled' }],
    ])('%s', async (_name, { over = {}, free, left, by }, wanted) => {
      const { orderId, from } = await dated(over);
      const paid = over.deliveryMinor ? 2920 : 2120;
      if (free) await answered(orderId, 'reject');
      if (left) { at(from.startsAt); await expectStatus(depart(orderId), 200); }
      expect(await slotRow(from.id)).toEqual({ held: 0, committed: 1 });
      if (!by) expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: wanted.back, keptMinor: paid - wanted.back });
      const reply = await expectStatus(by ? makerCancel(orderId) : cancel(orderId), 200);
      const order = await orderRow(orderId);
      expect(order).toMatchObject({ status: 'canceled', cancel_reason: wanted.reason });
      // Before the bank has answered, the money is owed and nothing else.
      expect(await split(orderId)).toMatchObject({ captured: paid, returned: 0, owed: wanted.back });
      expect(reply.cancellation).toEqual({ kind: wanted.kind, refundDueMinor: wanted.back, refunds: wanted.back ? [{ amountMinor: wanted.back, status: 'queued' }] : [] });
      await drain(sb);

      const fee = await processorFee(orderId);
      expect(fee).toBeGreaterThan(0);
      expect(await split(orderId)).toEqual({ captured: paid, returned: wanted.back, owed: 0, waiting: 0, kept: paid - wanted.back, commission: wanted.commission, serviceFee: wanted.serviceFee, tax: 0,
        maker: wanted.maker === 'fee' ? -fee : wanted.maker });
      expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', orderId)).toEqual([{ status: 'reversed' }]);
      expect(await adjustments(orderId)).toEqual(wanted.maker === 'fee' ? { unrecovered_processor_cost: -fee } : { customer_late_cancel_retained: wanted.maker });
      expect(await slotRow(from.id)).toEqual({ held: 0, committed: 0 });

      const [decision, ...others] = await decisions(orderId);
      expect(others).toEqual([]);
      const whole = wanted.back === paid;
      const delivery = over.deliveryMinor ?? 0;
      expect(decision).toMatchObject({ trigger_kind: wanted.kind, actor_id: by ? P.makerA : P.buyer1, decided_at: order.terminal_at, refund_total_minor: wanted.back, support_case_id: null,
        product_minor: whole ? 2000 : 0, service_fee_minor: whole ? 120 : 0, delivery_minor: wanted.back ? delivery : 0, tax_minor: 0, currency: 'USD' });
      expect(decision.departure_id !== null).toBe(!!left);
      expect(decision.refusal_response_id !== null).toBe(!!free);
      expect((await linked(orderId)).map((r) => r.amount_minor)).toEqual(wanted.back ? [wanted.back] : []);
      expect(await rows('SELECT seller_order_id FROM journals WHERE id = $1', decision.journal_id)).toEqual([{ seller_order_id: orderId }]);
      expect(await rows(`SELECT version FROM order_invoices WHERE id = $1`, decision.invoice_id)).toEqual([{ version: 1 }]);

      expect((await view(orderId)).cancellation).toEqual({ kind: wanted.kind, refundDueMinor: wanted.back, refunds: wanted.back ? [{ amountMinor: wanted.back, status: 'settled' }] : [] });
      expect(await outboxOf(orderId)).toHaveLength(1);
      const told = wanted.kind === 'maker' ? 'order.canceled_by_maker' : wanted.kind === 'customer_free' ? 'order.canceled_free' : 'order.customer_late_cancel';
      expect((await notices(orderId, told)).map((n) => n.recipient_id).sort()).toEqual((by ? [P.buyer1] : [P.buyer1, P.makerA]).sort());
      const audit = await rows(`SELECT actor_id FROM audit_events WHERE subject_id = $1 AND action = $2`, orderId, wanted.kind === 'maker' ? 'order.canceled_by_maker' : wanted.kind === 'customer_free' ? 'order.canceled_free' : 'order.customer_late_cancel');
      expect(audit).toEqual([{ actor_id: by ? P.makerA : P.buyer1 }]);
    });

    it.each([['a free cancellation', cancel], ['support cancelled for the maker', supportCancel]] as [string, (orderId: string) => Promise<Reply>][])('charges the maker a bank fee that is reported only after %s, and the platform the fee of an extra payment', async (_name, act) => {
      sb.fake.deferFees = true;
      const { orderId } = await dated(DELIVERY).finally(() => { sb.fake.deferFees = false; });
      await answered(orderId, 'reject');
      await changed(orderId, { deltaMinor: 300 });
      await canceled(act(orderId));
      expect(await adjustments(orderId)).toMatchObject({ order_change: 238, order_change_reversed: -238 });
      expect(await adjustments(orderId)).not.toHaveProperty('unrecovered_processor_cost');
      const [first, extra] = await rows('SELECT provider_object_id AS ref, id FROM payment_attempts WHERE seller_order_id = $1 ORDER BY attempt_no', orderId);
      sb.fake.revealFee(first.ref);
      await deliverEvent(sb, 'charge.updated', first.ref, randomUUID());
      await drain(sb);
      const fee = await processorFee(orderId);
      expect(fee).toBeGreaterThan(0);
      expect((await rows('SELECT fee_minor FROM payment_attempts WHERE id = $1', extra.id))[0].fee_minor).toBeGreaterThan(0);
      expect(await adjustments(orderId)).toMatchObject({ unrecovered_processor_cost: -fee });
      expect((await split(orderId)).maker).toBe(-fee);
    });

    it('takes no amount and no departure time from the customer or the maker', async () => {
      const { orderId } = await dated(DELIVERY);
      const before = await kept(orderId);
      for (const extra of [{ amountMinor: 2920 }, { refundMinor: 2920 }, { departedAt: null }, { free: true }, { kind: 'customer_free' }]) {
        expect((await cancel(orderId, extra)).status).toBe(422);
        expect((await makerCancel(orderId, extra)).status).toBe(422);
      }
      expect(await kept(orderId)).toEqual(before);
    });
  });

  describe('with tax', () => {
    /** Product tax 100 and delivery tax 48: 3068 in all. Checkout charges no tax yet, so the order is a synthetic one. */
    async function taxed(bind = true) {
      const made = await prepare(sb, [{ unitPriceMinor: 2000, quantity: 1, productTaxMinor: 100 }], 0, 48);
      if (bind) await made.bind();
      expect((await accept(sb, P.makerA, made.orderId)).status).toBe(202);
      await drain(sb);
      expect(await orderRow(made.orderId)).toMatchObject({ status: 'confirmed', total_minor: 3068, tax_minor: 148 });
      return made.orderId;
    }
    it('returns the recorded tax of the delivery before departure, and keeps the tax of the food', async () => {
      const orderId = await taxed();
      expect(await view(orderId)).toMatchObject({ cancelPreview: { refundDueMinor: 848, keptMinor: 2220 }, nextActions: expect.arrayContaining(['cancel']) });
      await canceled(cancel(orderId));
      expect(await split(orderId)).toMatchObject({ returned: 848, owed: 0, tax: 100, maker: 1680, commission: 320, serviceFee: 120 });
      expect(await decisions(orderId)).toMatchObject([{ delivery_minor: 800, tax_minor: 48, refund_total_minor: 848 }]);
    });
    it('does not guess a share of the tax that nobody recorded', async () => {
      const orderId = await taxed(false);
      expect(await view(orderId)).not.toHaveProperty('cancelPreview');
      expect((await view(orderId)).nextActions).not.toContain('cancel');
      const before = await kept(orderId);
      await refused(cancel(orderId), 409, 'delivery_cancel_tax_review_required');
      expect(await kept(orderId)).toEqual(before);
      // After departure no tax goes back, so no share is needed.
      await expectStatus(depart(orderId), 200);
      await canceled(cancel(orderId));
      expect(await split(orderId)).toMatchObject({ returned: 0, tax: 148, maker: 2480 });
    });
    it.each(FOR_MAKER)('returns all of it when the order is cancelled by %s', async (_name, act) => {
      const orderId = await taxed(false);
      await canceled(act(orderId));
      expect(await split(orderId)).toMatchObject({ returned: 3068, owed: 0, tax: 0, commission: 0, serviceFee: 0 });
      expect(await decisions(orderId)).toMatchObject([{ product_minor: 2000, service_fee_minor: 120, delivery_minor: 800, tax_minor: 148 }]);
    });
  });

  describe('paid with a card and store credit', () => {
    const balance = async () => (await withTx(db, (tx) => creditBalance(tx, sb.deps, P.buyer1, { marketId: MARKET, currency: 'USD' }))).availableMinor;
    it('returns the delivery fee to the card before departure', async () => {
      const { orderId } = await mixed(500, DELIVERY);
      const before = await balance();
      await canceled(cancel(orderId));
      expect(await refundsOf(orderId)).toMatchObject([{ amount_minor: 800, credit_minor: 0, settled: true }]);
      expect(await split(orderId)).toMatchObject({ captured: 2920, returned: 800, owed: 0, maker: 1680 });
      expect(await balance()).toBe(before);
    });
    it.each(FOR_MAKER)('returns each part the way it was paid when the order is cancelled by %s', async (_name, act) => {
      const before = await balance();
      const { orderId } = await mixed(500, DELIVERY);
      await canceled(act(orderId));
      expect(await refundsOf(orderId)).toMatchObject([{ amount_minor: 2920, credit_minor: 500, settled: true }]);
      expect(await split(orderId)).toMatchObject({ captured: 2920, returned: 2920, owed: 0, kept: 0 });
      expect(await balance()).toBe(before);
    });
    it('returns each part the way it was paid when the cancellation is free', async () => {
      const before = await balance();
      const { orderId } = await mixed(500, DELIVERY);
      expect(await balance()).toBe(before - 500);
      await answered(orderId, 'reject');
      await canceled(cancel(orderId));
      expect(await refundsOf(orderId)).toMatchObject([{ amount_minor: 2920, credit_minor: 500, settled: true }]);
      expect(await split(orderId)).toMatchObject({ captured: 2920, returned: 2920, owed: 0, kept: 0 });
      expect(await balance()).toBe(before);
      expect((await view(orderId)).cancellation).toMatchObject({ refundDueMinor: 2920, refunds: [{ amountMinor: 2920, status: 'settled' }] });
      expect((await view(orderId, P.makerA)).cancellation.refunds).toEqual([{ amountMinor: 2920, status: 'settled' }]); // the maker sees no split
    });
  });

  describe('after a change of the order', () => {
    it.each<[string, Row, Row]>([
      ['a higher price', { deltaMinor: 300 }, { total: 3220, delivery: 800, maker: 1918 }],
      ['a lower price', { deltaMinor: -300 }, { total: 2620, delivery: 800, maker: 1442 }],
      ['a higher delivery fee', { deliveryMinor: 950, deltaMinor: 150, lines: 1 }, { total: 3070, delivery: 950, maker: 1680 }],
      ['no delivery fee', { deliveryMinor: 0, deltaMinor: -800, lines: 1 }, { total: 2120, delivery: 0, maker: 1680 }],
    ])('returns the price in force and never the original one: %s', async (_name, { lines, ...body }, wanted) => {
      const terms = { ...body, ...(lines ? cakes(1) : {}) };
      const [paidOne, freeOne] = [await dated(DELIVERY), await dated(DELIVERY)];
      for (const { orderId } of [paidOne, freeOne]) {
        await changed(orderId, terms);
        const settled = await returned(orderId);
        const free = orderId === freeOne.orderId;
        if (free) await answered(orderId, 'reject');
        const due = free ? wanted.total : wanted.delivery;
        expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: due, keptMinor: wanted.total - due });
        await canceled(cancel(orderId));
        expect(await returned(orderId) - settled).toBe(due);
        expect(await split(orderId)).toMatchObject({ owed: 0, waiting: 0, kept: wanted.total - due });
        if (!free) expect((await split(orderId)).maker).toBe(wanted.maker);
        expect(await decisions(orderId)).toMatchObject([{ refund_total_minor: due, delivery_minor: wanted.delivery }]);
        expect((await linked(orderId)).reduce((sum, r) => sum + r.amount_minor, 0)).toBe(due);
        expect(await rows('SELECT version FROM order_invoices WHERE id = $1', (await decisions(orderId))[0].invoice_id)).toEqual([{ version: 2 }]);
        const refunds = (await view(orderId)).cancellation?.refunds as Row[];
        expect(refunds.reduce((sum, r) => sum + r.amountMinor, 0)).toBe(due); // the payment summary hides the refund of an extra payment, this does not
      }
    });

    it('counts a reduction that is on its way before departure, and in a full refund', async () => {
      for (const free of [false, true]) {
        const { orderId } = await dated(DELIVERY);
        if (free) await answered(orderId, 'reject');
        await agreed(orderId, { deltaMinor: -300 });
        sb.fake.scriptRefunds('pending');
        await drain(sb);
        const due = free ? 2620 : 500;
        expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: due, keptMinor: free ? 0 : 2120 });
        await expectStatus(cancel(orderId), 200);
        expect((await view(orderId)).cancellation).toMatchObject({ refundDueMinor: due });
        const [reduction] = (await refundsOf(orderId)).filter((r) => r.reason === 'order_change_reduction');
        sb.fake.settleRefund(reduction.ref, 'succeeded');
        await deliverEvent(sb, 'refund.updated', reduction.ref);
        await drain(sb);
        expect(await split(orderId)).toMatchObject({ returned: free ? 2920 : 800, owed: 0, waiting: 0 });
        // The decision says what is owed in all. The reduction belongs to its change, so only the rest is linked.
        expect(await decisions(orderId)).toMatchObject([{ refund_total_minor: free ? 2920 : 800 }]);
        expect((await linked(orderId)).map((r) => r.amount_minor)).toEqual([due]);
        expect(await states(orderId)).toEqual(['failed']);
      }
    });

    it.each<[string, Row]>([['a pickup', {}], ['a delivery that has left', DELIVERY]])('still pays an agreed discount when nothing else goes back: %s', async (_name, over) => {
      const { orderId, from } = await dated(over);
      const total = over.deliveryMinor ? 2920 : 2120;
      if (over.deliveryMinor) { at(from.startsAt); await expectStatus(depart(orderId), 200); }
      if (over.deliveryMinor) {
        await rows('SELECT 1'); // a change is agreed before departure; see the settlement suite for the later one
        const second = await dated(over);
        await agreed(second.orderId, { deltaMinor: -300 });
        at(second.from.startsAt);
        await expectStatus(depart(second.orderId), 200);
        await discounted(second.orderId, total);
        return;
      }
      await agreed(orderId, { deltaMinor: -300 });
      await discounted(orderId, total);
    });
    async function discounted(orderId: string, total: number) {
      // Nothing of the discount was sent yet. The screen counts it all the same: that part is not kept.
      expect(await refundsOf(orderId)).toEqual([]);
      expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: 0, keptMinor: total - 300 });
      await canceled(cancel(orderId));
      expect(await returned(orderId)).toBe(300);
      expect(await split(orderId)).toMatchObject({ returned: 300, owed: 0, waiting: 0, kept: total - 300 });
      expect(await decisions(orderId)).toMatchObject([{ refund_total_minor: 0 }]);
      // The posting of the discount is explained, so the maker's payouts are not held by it.
      expect(await rows(`SELECT x.outcome FROM ${appliedChanges} x WHERE x.order_id = $1`, orderId)).toHaveLength(1);
      expect(await alerts(orderId)).toEqual([]);
    }

    it('returns an increase that was being paid, once, next to what the cancellation owes', async () => {
      const { orderId } = await dated(DELIVERY);
      await agreed(orderId, { deltaMinor: 300 });
      sb.fake.scriptCharges('processing');
      await drain(sb);
      const [extra] = await rows('SELECT provider_object_id AS ref FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NOT NULL', orderId);
      await expectStatus(cancel(orderId), 200);
      sb.fake.settleCharge(extra.ref, 'succeeded');
      await deliverEvent(sb, 'charge.updated', extra.ref);
      await drain(sb);
      expect((await refundsOf(orderId)).map((r) => r.amount_minor).sort()).toEqual([300, 800]);
      expect(await split(orderId)).toMatchObject({ captured: 3220, returned: 1100, owed: 0, waiting: 0, kept: 2120 });
      expect((await linked(orderId)).map((r) => r.amount_minor)).toEqual([800]);
      expect((await view(orderId)).cancellation).toMatchObject({ refundDueMinor: 800 });
    });

    // The bank says a refund failed, the order left and the refund was dropped. Later the bank says it was paid after all.
    it.each(['the maker', 'the customer for free'])('never returns more than a payment has left, and shows Finance the difference: %s', async (who) => {
      const { orderId, from } = await dated({ ...DELIVERY, priceMinor: 4000, ...cakes(2) }); // 4000 + 240 + 800
      if (who !== 'the maker') await answered(orderId, 'reject');
      await agreed(orderId, { ...cakes(1), deltaMinor: -2120 });
      sb.fake.scriptRefunds('fail');
      await drain(sb);
      at(from.startsAt);
      await expectStatus(depart(orderId), 200);
      await drain(sb);
      expect(await states(orderId)).toEqual(['failed']);
      const [dropped] = await refundsOf(orderId);
      const snapshot = { ...await sb.fake.retrieveRefund(dropped.ref), status: 'succeeded' as const };
      expect(await withTx(db, (tx) => applyRefundSnapshot(tx, { snapshot, now: sb.clock.now() }))).toBe('mismatch');

      if (who !== 'the maker') expect((await view(orderId)).cancelPreview).toEqual({ refundDueMinor: 2920, keptMinor: 0 });
      await canceled(who === 'the maker' ? makerCancel(orderId) : cancel(orderId));
      expect(await refundsOf(orderId)).toMatchObject([{ amount_minor: 2120, status: 'failed' }, { amount_minor: 2920, settled: true }]);
      // 50.40 was paid. 29.20 went back now. The 21.20 the bank sent without our books knowing stays owed on them, for Finance to close.
      expect(await split(orderId)).toMatchObject({ captured: 5040, returned: 2920, owed: 2120, waiting: 0, kept: 0 });
      expect((await rows(`SELECT reason FROM payment_reconciliation_exceptions WHERE seller_order_id = $1 AND status = 'open' ORDER BY reason`, orderId)).map((r) => r.reason))
        .toEqual(['cancel_refund_limited', 'refund_success_after_failure']);
      expect(await alerts(orderId)).toContain('cancel_refund_limited');
      // Finance finds the refund the bank already paid from the same row, and so does not send it again.
      const [paidAfterAll] = await rows(`SELECT id FROM payment_reconciliation_exceptions WHERE seller_order_id = $1 AND reason = 'refund_success_after_failure'`, orderId);
      expect(await rows(`SELECT after FROM audit_events WHERE subject_id = $1 AND action = 'order.cancel_refund_limited'`, orderId))
        .toEqual([{ after: { missingMinor: 2120, owedMinor: 5040, refundMinor: 2920, paidAfterFailureExceptionIds: [paidAfterAll.id] } }]);
      expect(await decisions(orderId)).toMatchObject([{ refund_total_minor: 5040 }]);
    });
  });

  describe('the free right', () => {
    it('is offered, used once, and shown as nobody else\'s cancellation', async () => {
      const { orderId } = await dated();
      expect((await view(orderId)).nextActions).not.toContain('cancel'); // a pickup returns nothing, so the app must warn first
      const { proposalId } = await answered(orderId, 'reject');
      expect(await view(orderId)).toMatchObject({ freeCancel: { entitled: true, available: true }, cancelPreview: { refundDueMinor: 2120, keptMinor: 0 }, nextActions: expect.arrayContaining(['cancel']) });
      expect((await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/windows`), 200)).freeCancel).toMatchObject({ entitled: true, available: true });
      expect(await view(orderId, P.makerA)).not.toHaveProperty('cancelPreview');
      await canceled(cancel(orderId));
      const [answer] = await rows('SELECT id FROM window_responses WHERE proposal_id = $1', proposalId);
      expect((await decisions(orderId))[0]).toMatchObject({ refusal_response_id: answer.id, policy_version: expect.stringContaining('free-cancel-until-accepted-v1') });
      // The stored reason is the one every payout reader knows. No screen may read it as the maker's own cancellation.
      for (const person of [P.buyer1, P.makerA]) {
        const shown = await view(orderId, person);
        expect(shown).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_right', cancellation: { kind: 'customer_free' } });
        expect(JSON.stringify(shown)).not.toContain('maker_canceled');
      }
      expect(await notices(orderId, 'order.canceled_by_maker')).toEqual([]);
      expect(await outboxOf(orderId)).toEqual(['customer_free_right']);
      expect(await rows(`SELECT 1 FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled_by_maker'`, orderId)).toEqual([]);
      // The maker's statement shows the bank's fee and no cancellation of theirs.
      expect(JSON.stringify(await expectStatus(call(P.makerA, 'GET', '/v1/maker/statement'), 200))).not.toContain('maker_canceled');
      expect(Object.keys(await adjustments(orderId))).toEqual(['unrecovered_processor_cost']);
      const own = await dated();
      await canceled(makerCancel(own.orderId));
      expect(await view(own.orderId)).toMatchObject({ cancelReason: 'maker_canceled', cancellation: { kind: 'maker' } });
    });

    it('is not shown to staff as the maker\'s cancellation in the timeline', async () => {
      const timeline = async (orderId: string) => (await expectStatus(call(P.support, 'GET', `/v1/ops/orders/${orderId}/timeline`), 200)).entries as Row[];
      const refundReasons = async (orderId: string) => (await timeline(orderId)).filter((entry) => entry.source === 'refund').map((entry) => entry.reason);
      const [free, own, late] = [await dated(), await dated(), await dated(DELIVERY)];
      await answered(free.orderId, 'reject');
      await canceled(cancel(free.orderId));
      await canceled(makerCancel(own.orderId));
      await canceled(cancel(late.orderId));
      expect(await refundReasons(free.orderId)).toEqual(['customer_free_right']);
      expect(JSON.stringify(await timeline(free.orderId))).not.toContain('maker_canceled');
      expect(await refundReasons(own.orderId)).toEqual(['maker_canceled']);
      expect(await refundReasons(late.orderId)).toEqual(['customer_delivery_canceled_before_dispatch']);
    });

    it('counts for the customer in the maker\'s score and the tiers, and the maker\'s own cancellation for the maker', async () => {
      const [free, own] = [await dated(DELIVERY), await dated(DELIVERY)];
      for (const { orderId } of [free, own]) {
        await answered(orderId, 'reject');
        await withTx(db, async (tx) => ensureFirstAttempt(tx, await lockOrder(tx, orderId), { actorId: null, now: sb.clock.now() }));
        sb.clock.advance(MIN);
      }
      const moved = await dated(DELIVERY);
      await withTx(db, async (tx) => ensureFirstAttempt(tx, await lockOrder(tx, moved.orderId), { actorId: null, now: sb.clock.now() }));
      sb.clock.advance(MIN);
      const { place } = await answered(moved.orderId, 'accept'); // the open attempt still has the old window
      await canceled(cancel(free.orderId));
      await canceled(makerCancel(own.orderId));
      await canceled(makerCancel(moved.orderId));
      for (const { orderId } of [free, own, moved]) {
        const [{ terminal_at }] = await rows('SELECT terminal_at FROM seller_orders WHERE id = $1', orderId);
        expect(await attempts(orderId)).toMatchObject([{ result: 'failed', reason: 'order_canceled', resolved_at: terminal_at }]);
      }
      expect((await attempts(moved.orderId))[0].agreed_starts_at.toISOString()).toBe(place.startsAt);
      expect(await outcomes(free.orderId)).toMatchObject(COUNTS_NOT);
      const [refusal] = await rows('SELECT id FROM window_responses WHERE seller_order_id = $1', own.orderId);
      const [recorded] = await outcomes(own.orderId);
      expect([recorded]).toMatchObject(COUNTS);
      expect(recorded.evidence_refs).toEqual(expect.arrayContaining([`evidence:${(await decisions(own.orderId))[0].id}`, `missed:${refusal.id}`]));
      // An attempt left open, or closed with the old window, would make this `pending_review` for ever.
      expect(await outcomes(moved.orderId)).toMatchObject(COUNTS);
      // A tier counts neither of them, for the same reason.
      for (const { orderId } of [free, own]) {
        // The commission record of Plan 05, which this world does not write.
        await rows(`WITH s AS (INSERT INTO commission_snapshots (seller_order_id, maker_id, market_id, customer_id, currency, source, rate_schedule_version, applied_bps, basis_minor, commission_minor, delivery_minor,
            maker_payable_minor, estimate_bps, estimate_commission_minor, decided_at, recorded_at)
          SELECT id, maker_id, market_id, customer_id, currency, 'marketplace', 'fixture', commission_bps, net_product_minor, commission_minor, delivery_minor, maker_payable_minor, 1600, 320, confirmed_at, confirmed_at
          FROM seller_orders WHERE id = $1 RETURNING id) INSERT INTO commission_snapshot_lines SELECT s.id, i.id, i.net_minor, i.commission_minor FROM s, item_snapshots i WHERE i.seller_order_id = $1`, orderId);
        expect(await withTx(db, async (tx) => readBeneficiaryQualification(tx, orderId, sb.clock.now()))).toMatchObject({ counts: false, reason: 'canceled' });
      }
    });

    it.each<[string, (orderId: string) => Promise<unknown>]>([
      ['nothing before it', async () => undefined],
      ['the maker\'s own confirmation', async (id) => { await expectStatus(depart(id), 200); await expectStatus(confirmHandoff(id, P.makerA), 200); }],
      ['a departure', (id) => expectStatus(depart(id), 200)],
      ['the customer\'s review request', async (id) => { await expectStatus(depart(id), 200); await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${id}/handoffs/review-request`, { reason: 'Nobody is here' }), 200); }],
      ['a refused time', (id) => answered(id, 'reject')],
      ['an accepted time', (id) => answered(id, 'accept')],
    ])('counts a maker\'s cancellation after %s once', async (_name, before) => {
      const { orderId } = await dated(DELIVERY);
      await before(orderId);
      const [body, key] = [{ expectedVersion: await versionOf(orderId) }, randomUUID()];
      for (let i = 0; i < 2; i++) await canceled(makerCancel(orderId, body, key));
      expect(await outcomes(orderId)).toMatchObject(COUNTS);
    });

    it('names no refusal once a later time was accepted', async () => {
      const { orderId } = await dated(DELIVERY);
      await answered(orderId, 'reject');
      await answered(orderId, 'accept');
      await canceled(makerCancel(orderId));
      const [recorded] = await outcomes(orderId);
      expect([recorded]).toMatchObject(COUNTS);
      expect(recorded.evidence_refs.filter((ref: string) => ref.startsWith('missed:'))).toEqual([]);
    });

    it('counts no cancellation of the customer, and records nothing for a ready order', async () => {
      const late = await dated(DELIVERY);
      await expectStatus(depart(late.orderId), 200);
      const pickup = await dated();
      for (const { orderId } of [late, pickup]) {
        await canceled(cancel(orderId));
        expect(await outcomes(orderId)).toMatchObject(COUNTS_NOT);
      }
      const byCustomer = await readyDelivery();
      sb.clock.advance(31 * MIN);
      const byMaker = await readyPickup();
      await canceled(cancel(byCustomer));
      await canceled(makerCancel(byMaker));
      for (const orderId of [byCustomer, byMaker]) expect(await outcomes(orderId)).toEqual([]);
    });

    it('stays until delivery under the other rule, and ends for good at an acceptance under this one', async () => {
      const ended = await dated(DELIVERY);
      await answered(ended.orderId, 'reject');
      await answered(ended.orderId, 'accept');
      await answered(ended.orderId, 'reject'); // final now, and still no right
      expect((await view(ended.orderId)).cancelPreview).toEqual({ refundDueMinor: 800, keptMinor: 2120 });
      await canceled(cancel(ended.orderId));
      expect(await returned(ended.orderId)).toBe(800);
      sb.deps.rescheduleRule = () => UNTIL_DELIVERY;
      const { orderId } = await dated(DELIVERY);
      await answered(orderId, 'reject');
      await answered(orderId, 'accept');
      await canceled(cancel(orderId));
      expect(await returned(orderId)).toBe(2920);
      expect((await decisions(orderId))[0]).toMatchObject({ trigger_kind: 'customer_free', policy_version: expect.stringContaining(UNTIL_DELIVERY) });
    });
  });

  describe('a time that is final', () => {
    async function final(over: Row = {}) {
      const { orderId } = await dated(over);
      const { place } = await answered(orderId, 'accept');
      await answered(orderId, 'reject');
      return { orderId, place: place as Place };
    }
    it.each<[string, Row]>([['a pickup', {}], ['a delivery', DELIVERY], ['an order that takes no work', { lines: [{ optionKey: 'candle', quantity: 1 }] }]])('sends the maker to support and leaves the customer\'s cancellation as it is: %s', async (_name, { lines, ...over }) => {
      const { orderId, place } = await final({ ...over, ...(lines ? { lines: [{ ...lines[0], listingVersionId: cake }] } : {}) });
      expect((await view(orderId, P.makerA)).nextActions).not.toContain('maker_cancel');
      const before = await kept(orderId);
      for (const disposition of ['waste', 'return_to_stock']) expect(await refused(makerCancel(orderId, { disposition }), 409, 'maker_cancel_needs_support')).toMatchObject({ supportAction: 'contact_support' });
      expect(await kept(orderId)).toEqual(before);
      await canceled(cancel(orderId));
      expect(await returned(orderId)).toBe(over.deliveryMinor ?? 0);
      expect(await slotRow(place.id)).toEqual({ held: 0, committed: 0 });
    });
    it('is judged under the lock, so a refusal that comes first stops the maker', async () => {
      const { orderId } = await dated();
      await answered(orderId, 'accept');
      const id = await offered(orderId);
      const version = await versionOf(orderId);
      expect(seen(await behind(orderId, [() => respond(orderId, id, 'reject', version), () => makerCancel(orderId, { expectedVersion: version + 1 })]))).toEqual([200, '409 maker_cancel_needs_support']);
      expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed' });
    });
  });

  describe('when the facts are in dispute', () => {
    it('sends a completed order to a support case', async () => {
      const { orderId, from } = await dated();
      at(from.startsAt);
      await expectStatus(enterCode(orderId, await code(orderId)), 200);
      const before = await kept(orderId);
      expect(await refused(cancel(orderId), 409, 'cancel_needs_support')).toMatchObject({ status: 'completed', supportAction: 'open_case' });
      expect(await refused(makerCancel(orderId), 409, 'maker_cancel_not_available')).toMatchObject({ status: 'completed', supportAction: 'open_case' });
      expect(await kept(orderId)).toEqual(before);
      expect((await view(orderId)).nextActions).not.toContain('cancel');
      expect(await view(orderId)).not.toHaveProperty('cancelPreview');
    });

    async function disputed(orderId: string, paymentId: string) {
      const event = { id: randomUUID(), actor: P.founderA, kind: 'dispute', disputeRef: randomUUID() };
      await forge(`INSERT INTO payout_recovery_events (event_id, payment_attempt_id, seller_order_id, currency, actor_id, recorded_at, event, proof) VALUES ($1, $2, $3, 'USD', $4, $5, $6, '{}')`,
        event.id, paymentId, orderId, P.founderA, sb.clock.now(), JSON.stringify(event));
    }
    it('refuses everyone while the bank disputes a payment, and does not tell the maker about it', async () => {
      const { orderId } = await dated(DELIVERY);
      await answered(orderId, 'reject');
      const seenByMaker = async () => [await view(orderId, P.makerA), await expectStatus(call(P.makerA, 'GET', `/v1/orders/${orderId}/windows`), 200)] as Row[];
      const [shown, listed] = await seenByMaker();
      expect(shown.nextActions).toContain('maker_cancel');
      const [payment] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      await disputed(orderId, payment.id);
      const before = await kept(orderId);
      expect(await refused(cancel(orderId), 409, 'cancel_needs_support')).toMatchObject({ reason: 'payment_disputed', supportAction: 'contact_support' });
      const told = await refused(makerCancel(orderId), 409, 'cancel_needs_support');
      expect(told).toMatchObject({ reason: 'needs_review', supportAction: 'contact_support' });
      expect(JSON.stringify(told)).not.toMatch(/disput|bank|payment/i);
      expect(await kept(orderId)).toEqual(before);
      expect(await view(orderId)).toMatchObject({ freeCancel: { entitled: true, available: false } });
      // The maker's screens differ in one thing only: the button is gone.
      expect(await seenByMaker()).toEqual([{ ...shown, nextActions: shown.nextActions.filter((action: string) => action !== 'maker_cancel') }, listed]);
    });

    it('refuses everyone also when the bank disputes only the extra payment of a change', async () => {
      const { orderId } = await dated(DELIVERY);
      await changed(orderId, { deltaMinor: 300 });
      expect(await view(orderId)).toMatchObject({ cancelPreview: { refundDueMinor: 800, keptMinor: 2420 } });
      const [extra] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1 AND revision_settlement_id IS NOT NULL', orderId);
      await disputed(orderId, extra.id);
      const before = await kept(orderId);
      expect(await refused(cancel(orderId), 409, 'cancel_needs_support')).toMatchObject({ reason: 'payment_disputed' });
      expect(await refused(makerCancel(orderId), 409, 'cancel_needs_support')).toMatchObject({ reason: 'needs_review' });
      expect(await kept(orderId)).toEqual(before);
      const [customer, maker] = [await view(orderId), await view(orderId, P.makerA)];
      expect(customer).not.toHaveProperty('cancelPreview');
      expect(customer.nextActions).not.toContain('cancel');
      expect(maker.nextActions).not.toContain('maker_cancel');
    });

    it.each([['confirmed by the maker', false], ['put to a review by the maker', true]])('lets the customer refuse a time after the handoff was %s, and keeps the right', async (_name, review) => {
      const { orderId, from } = await dated();
      at(from.startsAt, -HOUR);
      const id = await offered(orderId);
      const begin = () => review ? call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/review-request`, { reason: 'Synthetic question' }) : confirmHandoff(orderId, P.makerA);
      await expectStatus(begin(), 200);
      expect((await view(orderId)).windowProposal).toMatchObject({ proposalId: id, canAccept: false });
      await refused(respond(orderId, id, 'accept'), 409, 'window_not_available');
      expect(await expectStatus(respond(orderId, id, 'reject'), 200)).toMatchObject({ freeCancel: true });
      expect((await expectStatus(call(P.makerA, 'GET', `/v1/orders/${orderId}/windows`), 200))).toMatchObject({ canPropose: false, freeCancel: { entitled: true } });

      // One side says the food was handed over, so the customer cannot take all of the money back alone.
      expect(await view(orderId)).toMatchObject({ freeCancel: { entitled: true, available: false } });
      expect(await view(orderId)).not.toHaveProperty('cancelPreview');
      const before = await kept(orderId);
      expect(await refused(cancel(orderId), 409, 'cancel_needs_support')).toMatchObject({ reason: 'handoff_started', supportAction: 'contact_support' });
      expect(await kept(orderId)).toEqual(before);
      // The maker who began it can take it back by cancelling: only their own word stood against it.
      await canceled(makerCancel(orderId));
      expect(await returned(orderId)).toBe(2120);
      expect(await rows('SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', orderId)).toEqual([]);
    });

    describe('about the handoff', () => {
      type How = 'confirmation' | 'review request';
      const ORDERS = {
        'a ready pickup': { paid: 1908, make: async () => (await readyPickup()) as string },
        'a ready delivery that has left': { paid: 2358, make: async () => { const id = await readyDelivery(); await expectStatus(depart(id), 200); return id; } },
        'an order for a time': { paid: 2120, make: async () => { const { orderId, from } = await dated(); at(from.startsAt); return orderId; } },
      };
      type Kind = keyof typeof ORDERS;
      const KINDS = Object.keys(ORDERS) as Kind[];
      const claim = (orderId: string, person: string, how: How) => how === 'confirmation' ? confirmHandoff(orderId, person)
        : call(person, 'POST', `/v1/orders/${orderId}/handoffs/review-request`, { reason: 'Nobody is here' });
      /** An order with an open attempt and these claims, in this order. */
      async function claimed(kind: Kind, ...claims: [person: string, how: How][]) {
        const orderId = await ORDERS[kind].make();
        await withTx(db, async (tx) => ensureFirstAttempt(tx, await lockOrder(tx, orderId), { actorId: null, now: sb.clock.now() }));
        for (const [person, how] of claims) {
          sb.clock.advance(MIN);
          await expectStatus(claim(orderId, person, how), 200);
        }
        return orderId;
      }
      /** The maker cancels alone: everything goes back, and nothing about the handoff stays open. Returns what the audit row says. */
      async function makerReturnsAll(orderId: string, kind: Kind): Promise<Row> {
        expect(await attempts(orderId)).toMatchObject([{ result: null }]);
        expect((await view(orderId, P.makerA)).nextActions).toContain('maker_cancel');
        await canceled(makerCancel(orderId));
        expect(await returned(orderId)).toBe(ORDERS[kind].paid);
        expect(await attempts(orderId)).toMatchObject([{ result: 'failed', reason: 'order_canceled' }]);
        expect(await rows('SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', orderId)).toEqual([]);
        const audits = await rows(`SELECT after FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled_by_maker'`, orderId);
        expect(audits).toHaveLength(1);
        return audits[0].after;
      }
      async function refusedAsBefore(orderId: string, act: () => Promise<Reply>, reason: string) {
        const before = await kept(orderId);
        expect(await refused(act(), 409, 'cancel_needs_support')).toMatchObject({ reason, supportAction: 'contact_support' });
        expect(await kept(orderId)).toEqual(before);
      }
      const each = <A,>(values: readonly A[]) => KINDS.flatMap((kind) => values.map((value) => [kind, value] as const));
      const HOW = ['confirmation', 'review request'] as const;

      it.each(each(HOW))('%s: the maker\'s own %s lets the maker cancel', async (kind, how) => {
        const after = await makerReturnsAll(await claimed(kind, [P.makerA, how]), kind);
        expect(after).toMatchObject(how === 'confirmation' ? { handoffConfirmedBy: ['maker'], reviewRequestedBy: null } : { handoffConfirmedBy: [], reviewRequestedBy: 'maker' });
      });
      it.each(KINDS)('%s: the customer\'s review request lets the maker cancel', async (kind) => {
        const orderId = await claimed(kind, [P.buyer1, 'review request']);
        const [{ dispatched_at: leftAt }] = await rows('SELECT dispatched_at FROM seller_orders WHERE id = $1', orderId);
        const after = await makerReturnsAll(orderId, kind);
        // Who said what and when it left. Not the customer's own words, and no place.
        expect(after).toEqual({ disposition: 'waste', handoffConfirmedBy: [], reviewRequestedBy: 'customer', dispatchedAt: leftAt?.toISOString() ?? null });
        expect(leftAt !== null).toBe(kind === 'a ready delivery that has left');
      });
      it.each(KINDS)('%s: the customer\'s confirmation of the receipt sends the maker to support', async (kind) => {
        const orderId = await claimed(kind, [P.buyer1, 'confirmation']);
        await refusedAsBefore(orderId, () => makerCancel(orderId), 'needs_review');
        expect((await view(orderId, P.makerA)).nextActions).not.toContain('maker_cancel');
      });
      it.each(KINDS)('%s: it still does when the customer also asked for a review', async (kind) => {
        const orderId = await claimed(kind, [P.buyer1, 'review request'], [P.buyer1, 'confirmation']);
        await refusedAsBefore(orderId, () => makerCancel(orderId), 'needs_review');
      });
      it.each(each([['maker', 'confirmation'], ['maker', 'review request'], ['customer', 'confirmation'], ['customer', 'review request']] as const))('%s: the customer cannot cancel after a claim: %j', async (kind, [side, how]) => {
        const orderId = await claimed(kind, [side === 'maker' ? P.makerA : P.buyer1, how]);
        await refusedAsBefore(orderId, () => cancel(orderId), 'handoff_started');
      });
      it.each([[P.makerA, P.buyer1], [P.buyer1, P.makerA]])('it makes no difference to the maker who asked for a review first (%#)', async (first, second) => {
        const orderId = await claimed('an order for a time', [first, 'review request'], [second, 'review request']);
        expect(await rows('SELECT requested_by FROM handoff_review_requests WHERE seller_order_id = $1', orderId)).toEqual([{ requested_by: first }]); // only the first is recorded
        await makerReturnsAll(orderId, 'an order for a time');
      });
    });

    it('lets the time to refuse end as usual, tells both sides once, and gives nothing after it', async () => {
      const { orderId, from } = await dated();
      at(from.startsAt, -HOUR);
      const id = await offered(orderId);
      await expectStatus(confirmHandoff(orderId, P.makerA), 200);
      const [{ expires_at }] = await rows('SELECT expires_at FROM window_proposals WHERE id = $1', id);
      at(expires_at);
      await refused(respond(orderId, id, 'reject'), 409, 'window_expired');
      expect((await view(orderId)).freeCancel).toBeUndefined();
      for (const minutes of [1, 60]) { sb.clock.advance(minutes * MIN); await drain(sb); }
      expect((await notices(orderId, 'order.window_expired')).map((n) => n.recipient_id).sort()).toEqual([P.buyer1, P.makerA].sort());
    });

    it('keeps the maker from a started handoff that blocks for ever: the customer can bring in support, who sees it', async () => {
      const { orderId, from } = await dated();
      await answered(orderId, 'reject');
      at(from.startsAt);
      await expectStatus(confirmHandoff(orderId, P.makerA), 200);
      await refused(cancel(orderId), 409, 'cancel_needs_support');
      await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/handoffs/review-request`, { reason: 'I did not receive it' }), 200);
      const list = await expectStatus(call(P.support, 'GET', `/v1/ops/handoff-reviews?marketId=${MARKET}`), 200);
      expect(list.handoffReviews.map((r: Row) => r.sellerOrderId)).toContain(orderId);
      // The maker can still end it by giving everything back.
      await canceled(makerCancel(orderId));
      expect(await returned(orderId)).toBe(2120);
    });

    it('does not let a customer who confirmed the receipt cancel, or a time be refused after it', async () => {
      const { orderId, from } = await dated();
      const id = await offered(orderId);
      at(from.startsAt, -HOUR);
      await expectStatus(confirmHandoff(orderId, P.buyer1), 200);
      for (const decision of ['accept', 'reject']) await refused(respond(orderId, id, decision), 409, 'window_not_available');
      await refused(cancel(orderId), 409, 'cancel_needs_support');
      await refused(makerCancel(orderId), 409, 'cancel_needs_support');
    });
  });

  describe('the work in the kitchen', () => {
    it.each<[string, (made: { orderId: string; from: Place }) => Promise<Place>]>([
      ['that grew', async ({ orderId, from }) => { await changed(orderId, { ...cakes(3), deltaMinor: 4240 }); return from; }],
      ['that shrank', async ({ orderId, from }) => { await changed(orderId, { ...cakes(2), deltaMinor: 2120 }); await changed(orderId, { ...cakes(1), deltaMinor: -2120 }); return from; }],
      ['that grew and moved', async ({ orderId }) => { await changed(orderId, { ...cakes(2), deltaMinor: 2120 }); return (await answered(orderId, 'accept')).place; }],
      ['with a change still open', async ({ orderId, from }) => { await change(orderId, { ...cakes(2), deltaMinor: 2120 }); return from; }],
    ])('is free again, once, for an order %s', async (_name, prepareOrder) => {
      for (const by of [cancel, makerCancel]) {
        const made = await dated(DELIVERY);
        const place = await prepareOrder(made);
        expect((await slotRow(place.id)).committed).toBeGreaterThan(0);
        await canceled(by(made.orderId));
        expect([await slotRow(place.id), await slotRow(made.from.id)]).toEqual([{ held: 0, committed: 0 }, { held: 0, committed: 0 }]);
      }
    });
    it('is nothing for an order that takes none', async () => {
      const lines = [{ listingVersionId: cake, optionKey: 'candle', quantity: 1 }];
      const [mine, theirs] = [await dated({ lines }), await dated({ lines })];
      await canceled(cancel(mine.orderId));
      await canceled(makerCancel(theirs.orderId));
      expect(await returned(theirs.orderId)).toBe(2120);
    });
    it('writes no stock movement for a dated order, and records what the maker did with the food', async () => {
      const { orderId } = await dated();
      await canceled(makerCancel(orderId, { disposition: 'return_to_stock' }));
      expect(await rows('SELECT 1 FROM stock_movements WHERE seller_order_id = $1', orderId)).toEqual([]);
      expect(await rows(`SELECT after->>'disposition' AS d, reason FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled_by_maker'`, orderId)).toEqual([{ d: 'return_to_stock', reason: 'Oven broken' }]);
    });
    it('of two orders that share two slots is locked in one sorted step, so they do not wait in a circle', async () => {
      const [a, b] = [await dated(DELIVERY), await dated(DELIVERY)];
      for (const { orderId } of [a, b]) await changed(orderId, { ...cakes(2), deltaMinor: 2120 });
      // The added cake of each order is in the slot of the other. No route leaves an order in two slots today: a move takes all of its work along.
      for (const [order, slot] of [[a, b.from.id], [b, a.from.id]] as const) await forge('UPDATE revision_holds SET slot_id = $2 WHERE seller_order_id = $1', order.orderId, slot);
      const deadlocks = async () => Number((await rows('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()'))[0].deadlocks);
      const before = await deadlocks();
      const holder = await db.connect();
      const running: Promise<Reply>[] = [];
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM capacity_slots WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[a.from.id, b.from.id]]);
        running.push(cancel(a.orderId));
        await blocked(1);
        running.push(cancel(b.orderId));
        await blocked(2);
        sb.clock.advance(MIN);
      } finally { await holder.query('ROLLBACK'); holder.release(); }
      const released = sb.clock.now();
      expect(seen(await Promise.all(running))).toEqual([200, 200]);
      expect(await deadlocks()).toBe(before);
      for (const { orderId, from } of [a, b]) {
        expect(await slotRow(from.id)).toEqual({ held: 0, committed: 0 });
        expect((await orderRow(orderId)).terminal_at).toEqual(released); // the clock was read after the last lock
      }
      await drain(sb);
    });
    it('is given back by a cancellation while another order moves into its place', async () => {
      const [a, b] = [await dated(), await dated()];
      const deadlocks = async () => Number((await rows('SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()'))[0].deadlocks);
      const before = await deadlocks();
      const [toB, toA] = [await offered(a.orderId, b.from), await offered(b.orderId, a.from)];
      const holder = await db.connect();
      const running: Promise<Reply>[] = [];
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM capacity_slots WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[a.from.id, b.from.id]]);
        running.push(respond(a.orderId, toB, 'accept'));
        await blocked(1);
        running.push(cancel(b.orderId));
        await blocked(2);
      } finally { await holder.query('ROLLBACK'); holder.release(); }
      expect(seen(await Promise.all(running))).toEqual([200, 200]);
      expect(await deadlocks()).toBe(before);
      expect([await slotRow(a.from.id), await slotRow(b.from.id)]).toEqual([{ held: 0, committed: 0 }, { held: 0, committed: 1 }]);
      expect(toA).toBeTruthy();
      await drain(sb);
    });
  });

  describe('ready orders', () => {
    it('a pickup returns nothing, keeps the food off sale and is not offered without a warning', async () => {
      const orderId = await readyPickup();
      expect(await view(orderId)).toMatchObject({ cancelPreview: { refundDueMinor: 0, keptMinor: 1908 } });
      expect((await view(orderId)).nextActions).not.toContain('cancel');
      const [stock] = await rows('SELECT on_hand, held FROM stock_items WHERE listing_id = $1', C.listings.maamoul);
      await canceled(cancel(orderId));
      expect(await rows('SELECT on_hand, held FROM stock_items WHERE listing_id = $1', C.listings.maamoul)).toEqual([stock]);
      expect(await split(orderId)).toMatchObject({ returned: 0, maker: 1512, commission: 288, serviceFee: 108 });
    });
    it('still need a stock decision from the maker, and only once', async () => {
      const orderId = await readyDelivery();
      await canceled(makerCancel(orderId, { disposition: 'return_to_stock' }));
      expect(await rows('SELECT kind, quantity FROM stock_movements WHERE seller_order_id = $1 AND kind = $2', orderId, 'return_to_stock')).toEqual([{ kind: 'return_to_stock', quantity: 1 }]);
      expect(await returned(orderId)).toBe(2358);
    });
    it('are not cancelled by the maker when the record of what was sold is missing', async () => {
      const orderId = await readyDelivery();
      await forge('DELETE FROM reservations WHERE seller_order_id = $1', orderId);
      const before = await kept(orderId);
      await refused(makerCancel(orderId), 409, 'maker_cancel_stock_unavailable');
      expect(await kept(orderId)).toEqual(before);
    });
  });

  describe('repeated requests', () => {
    it('have one effect, with the same key, a new key and an old version', async () => {
      const { orderId } = await dated(DELIVERY);
      const version = await versionOf(orderId);
      const key = randomUUID();
      const first = await expectStatus(cancel(orderId, {}, key), 200);
      expect(await expectStatus(cancel(orderId, { expectedVersion: version }, key), 200)).toEqual(first);
      expect((await expectStatus(cancel(orderId), 200)).status).toBe('canceled');
      expect((await expectStatus(cancel(orderId, { expectedVersion: version }), 200)).status).toBe('canceled');
      await refused(makerCancel(orderId), 409, 'maker_cancel_not_available');
      await drain(sb);
      expect([(await decisions(orderId)).length, (await refundsOf(orderId)).length, await returned(orderId)]).toEqual([1, 1, 800]);
      const other = await dated(DELIVERY);
      await refused(cancel(other.orderId, { expectedVersion: 1 }), 409, 'stale_version');
      await refused(makerCancel(other.orderId, { expectedVersion: 1 }), 409, 'stale_version');
    });
    it('of strangers are refused', async () => {
      const { orderId } = await dated(DELIVERY);
      const expectedVersion = await versionOf(orderId);
      for (const person of [P.buyer2, P.makerA, P.makerB, P.support]) await refused(call(person, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion }), 404, 'order_not_found');
      for (const person of [P.buyer1, P.makerB, P.support]) expect((await call(person, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion, reason: 'Synthetic', disposition: 'waste' })).status).toBeGreaterThanOrEqual(403);
      expect(await orderRow(orderId)).toMatchObject({ status: 'confirmed', version: expectedVersion });
    });
  });

  describe('until the bank proves it', () => {
    const shown = async (orderId: string) => (await view(orderId)).cancellation.refunds.map((r: Row) => r.status);
    it('a refund that waits stays owed, and settles once', async () => {
      const { orderId } = await dated(DELIVERY);
      sb.fake.scriptRefunds('pending');
      await expectStatus(cancel(orderId), 200);
      expect(await shown(orderId)).toEqual(['queued']);
      const [{ operation_key }] = await refundsOf(orderId);
      await rows("UPDATE jobs SET status = 'dead' WHERE operation_key = $1", operation_key);
      expect(await shown(orderId)).toEqual(['due']); // owed, and nothing is sending it
      await rows("UPDATE jobs SET status = 'ready' WHERE operation_key = $1", operation_key);
      await drain(sb);
      expect(await shown(orderId)).toEqual(['processing']);
      expect(await split(orderId)).toMatchObject({ returned: 0, owed: 800 });
      const [{ ref }] = await refundsOf(orderId);
      sb.fake.settleRefund(ref, 'succeeded');
      for (let n = 0; n < 2; n += 1) await deliverEvent(sb, 'refund.updated', ref, randomUUID());
      await drain(sb);
      expect(await shown(orderId)).toEqual(['settled']);
      expect(await split(orderId)).toMatchObject({ returned: 800, owed: 0 });
      expect(await rows(`SELECT 1 FROM journals WHERE seller_order_id = $1 AND kind = 'refund_settled'`, orderId)).toHaveLength(1);
    });
    it('a lost answer is asked again with the same operation, and never sent twice', async () => {
      const { orderId } = await dated(DELIVERY);
      sb.fake.scriptRefunds('lost_response');
      await expectStatus(cancel(orderId), 200);
      const [{ operation_key }] = await refundsOf(orderId);
      await drain(sb);
      expect(await shown(orderId)).toEqual(['processing']);
      expect(await split(orderId)).toMatchObject({ returned: 0, owed: 800 });
      for (let n = 0; n < 4; n += 1) { sb.clock.advance(10 * MIN); await drain(sb); }
      expect(await shown(orderId)).toEqual(['settled']);
      expect(new Set(sb.fake.calls.createRefund.filter((r) => r.operationKey === operation_key).map((r) => r.refundAttemptId)).size).toBe(1);
      expect(await returned(orderId)).toBe(800);
    });
    it('a refused refund stays reserved and owed until Finance sends it again', async () => {
      const { orderId } = await dated(DELIVERY);
      await answered(orderId, 'reject');
      sb.fake.scriptRefunds('fail');
      await canceled(cancel(orderId));
      expect(await shown(orderId)).toEqual(['failed']);
      expect(await split(orderId)).toMatchObject({ returned: 0, owed: 2920 });
      const [failed] = await refundsOf(orderId);
      await expectStatus(call(P.founderA, 'POST', `/v1/ops/refunds/${failed.refund_id}/retry`, { reason: 'Synthetic retry' }), 201);
      expect(await shown(orderId)).toEqual(['queued']);
      await drain(sb);
      expect(await shown(orderId)).toEqual(['settled']);
      expect(await split(orderId)).toMatchObject({ returned: 2920, owed: 0, kept: 0 });
      expect((await linked(orderId)).map((r) => r.id)).toEqual([failed.id]); // the same obligation, a second try
    });
  });

  describe('at the same moment', () => {
    /** Runs two requests in this order. Each knows the version it will find, so only the rules can refuse it. */
    async function race(orderId: string, first: (version: number) => Promise<any>, second: (version: number) => Promise<any>) {
      const version = await versionOf(orderId);
      return behind(orderId, [() => first(version), () => second(version + 1)]);
    }

    it('a cancellation and the first payment: whoever is first, the customer pays for nothing or for what was confirmed', async () => {
      for (const cancelFirst of [true, false]) {
        const { orderId } = await requested(DELIVERY);
        await releaseToMaker(sb);
        sb.fake.scriptCharges('processing');
        expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
        await drain(sb);
        const [{ ref }] = await rows('SELECT provider_object_id AS ref FROM payment_attempts WHERE seller_order_id = $1', orderId);
        sb.fake.settleCharge(ref, 'succeeded');
        const pay = () => deliverEvent(sb, 'charge.updated', ref).then(() => drain(sb)).then(() => ({ status: 200, body: {} }));
        const version = await versionOf(orderId);
        const ask = (n: number) => () => cancel(orderId, { expectedVersion: n });
        if (cancelFirst) expect(seen(await behind(orderId, [ask(version), pay]))).toEqual([200, 200]);
        else {
          await pay();
          await refused(ask(version)(), 409, 'stale_version'); // the customer saw another order: unpaid
          await canceled(cancel(orderId));
        }
        const books = await split(orderId);
        expect(books).toMatchObject({ captured: 2920, returned: cancelFirst ? 2920 : 800, owed: 0 });
        expect(await decisions(orderId)).toHaveLength(cancelFirst ? 0 : 1);
        expect(await orderRow(orderId)).toMatchObject({ status: 'canceled' });
      }
    });

    it('a cancellation and the departure', async () => {
      for (const cancelFirst of [true, false]) {
        const { orderId, from } = await dated(DELIVERY);
        at(from.startsAt);
        const [stop, leave] = [(expectedVersion: number) => cancel(orderId, { expectedVersion }), (expectedVersion: number) => depart(orderId, { expectedVersion })];
        expect(seen(await race(orderId, cancelFirst ? stop : leave, cancelFirst ? leave : stop))).toEqual(cancelFirst ? [200, '409 delivery_not_available'] : [200, 200]);
        expect(await returned(orderId)).toBe(cancelFirst ? 800 : 0);
        expect(await decisions(orderId)).toMatchObject([{ trigger_kind: cancelFirst ? 'customer_before_departure' : 'customer_after_departure' }]);
      }
    });

    it.each(['accept', 'reject'])('a cancellation and the answer to a time: %s', async (decision) => {
      for (const cancelFirst of [true, false]) {
        const { orderId } = await dated(DELIVERY);
        if (decision === 'accept') await answered(orderId, 'reject'); // there is a right that the acceptance ends
        const id = await offered(orderId);
        const [stop, answer] = [(expectedVersion: number) => cancel(orderId, { expectedVersion }), (version: number) => respond(orderId, id, decision, version)];
        expect(seen(await race(orderId, cancelFirst ? stop : answer, cancelFirst ? answer : stop))).toEqual(cancelFirst ? [200, '409 window_not_available'] : [200, 200]);
        const free = decision === 'accept' ? cancelFirst : !cancelFirst;
        expect(await decisions(orderId)).toMatchObject([{ trigger_kind: free ? 'customer_free' : 'customer_before_departure' }]);
        expect(await returned(orderId)).toBe(free ? 2920 : 800);
      }
    });

    it('a cancellation and the last approval of a change', async () => {
      for (const cancelFirst of [true, false]) {
        const { orderId } = await dated(DELIVERY);
        const revision = await change(orderId, { ...cakes(2), deltaMinor: 2120 });
        await expectStatus(vote(orderId, revision, P.buyer1), 200);
        const version = await versionOf(orderId);
        const [stop, approve] = [() => cancel(orderId, { expectedVersion: version }), () => vote(orderId, revision, P.makerA)];
        const replies = await behind(orderId, cancelFirst ? [stop, approve] : [approve, stop]);
        expect(replies.map((r) => r.status < 300)).toEqual(cancelFirst ? [true, false] : [true, true]);
        expect(await split(orderId)).toMatchObject({ kept: 2120, owed: 0, waiting: 0 });
        expect(await states(orderId)).toEqual([cancelFirst ? 'canceled' : 'failed']);
      }
    });

    it('a cancellation and a change that takes effect', async () => {
      for (const cancelFirst of [true, false]) {
        const { orderId } = await dated(DELIVERY);
        await answered(orderId, 'reject');
        await agreed(orderId, { ...cakes(2), deltaMinor: 2120 });
        const version = await versionOf(orderId);
        const [stop, pay] = [() => cancel(orderId, { expectedVersion: version }), () => drain(sb).then(() => ({ status: 200, body: {} }))];
        const replies = await behind(orderId, cancelFirst ? [stop, pay] : [pay, stop]);
        if (seen(replies).includes('409 stale_version')) await canceled(cancel(orderId)); // the customer has now seen the new price
        const books = await split(orderId);
        expect(books).toMatchObject({ returned: books.captured, owed: 0, waiting: 0, kept: 0 });
        expect(await decisions(orderId)).toHaveLength(1);
      }
    });

    it('a cancellation and the handover', async () => {
      for (const cancelFirst of [true, false]) {
        const { orderId, from } = await dated();
        await answered(orderId, 'reject');
        at(from.startsAt);
        const value = await code(orderId);
        const [stop, hand] = [(expectedVersion: number) => cancel(orderId, { expectedVersion }), () => enterCode(orderId, value)];
        expect(seen(await race(orderId, cancelFirst ? stop : hand, cancelFirst ? hand : stop))).toEqual(cancelFirst ? [200, '409 handoff_not_available'] : [200, '409 cancel_needs_support']);
        expect(await returned(orderId)).toBe(cancelFirst ? 2120 : 0);
        expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', orderId)).toEqual([{ status: cancelFirst ? 'reversed' : 'earned' }]);
      }
    });

    it('the customer and the maker cancel: the first one decides, and there is one effect', async () => {
      for (const customerFirst of [true, false]) {
        const { orderId } = await dated(DELIVERY);
        const [mine, theirs] = [(expectedVersion: number) => cancel(orderId, { expectedVersion }), (expectedVersion: number) => makerCancel(orderId, { expectedVersion })];
        expect(seen(await race(orderId, customerFirst ? mine : theirs, customerFirst ? theirs : mine))).toEqual(customerFirst ? [200, '409 maker_cancel_not_available'] : [200, 200]);
        expect(await decisions(orderId)).toMatchObject([{ trigger_kind: customerFirst ? 'customer_before_departure' : 'maker' }]);
        expect(await returned(orderId)).toBe(customerFirst ? 800 : 2920);
        expect(await refundsOf(orderId)).toHaveLength(1);
      }
    });
  });

  it('lets the database refuse to link a refund that belongs to something else', async () => {
    const { orderId } = await dated(DELIVERY);
    await agreed(orderId, { deltaMinor: -300 });
    await drain(sb);
    await canceled(cancel(orderId));
    const [decision] = await decisions(orderId);
    const [reduction] = (await refundsOf(orderId)).filter((r) => r.reason === 'order_change_reduction');
    await expect(db.query(`INSERT INTO cancel_decision_refunds (decision_id, seller_order_id, market_id, currency, refund_reservation_id, created_at) VALUES ($1, $2, $3, 'USD', $4, $5)`,
      [decision.id, orderId, MARKET, reduction.id, sb.clock.now()])).rejects.toThrow('already claimed');
  });
});
