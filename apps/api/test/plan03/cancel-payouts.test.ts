import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal, schedulePayout } from '../../src/modules/ledger/payouts';
import { accept, api, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-12B · What the payouts do after a cancellation. Synthetic people and food, fake payments.
//
// A maker has one finished sale (15.12) and one cancelled order. This file changes no payout code and approves none. The first block states
// facts, and some of them are KNOWN FAULTS. The Plan 06 payout ticket fixes those: its tests then turn red here, and the fix changes `today`
// of that row to what is wanted and removes `fault`. The second block must stay green before and after.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const scope = { makerId: C.makers.a, marketId: MARKET, currency: 'USD' };
const JAN = '2027-01-01T05:00:00.000Z';
const RUN_DATE = '2027-02-01';
/** The maker's share of one box: 1800 less the 16 % commission. */
const SALE = 1512;
/** The maker's share of a change of 3.00: 2.83 of it is product, 0.17 is service fee, and the commission on the product is 0.45. */
const CHANGE = 238;
const MAAMOUL = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };

type Row = Record<string, any>;
type Payout = { review: boolean; paid: number | null };
const paid = (minor: number): Payout => ({ review: false, paid: minor });
const WAITS: Payout = { review: true, paid: null };

interface Case {
  cancelled: string;
  order: 'pickup' | 'delivery' | 'dated'; change?: number; by: 'maker' | 'support_for_maker' | 'customer' | 'customer_free';
  /** The bank takes a fee for the payment. */
  fee?: true;
  /** The run without a provider account. */
  noAccount?: true;
  /** What the maker keeps of the cancelled order. */
  kept: number;
  today: Payout;
  /** Only for a fault: what should happen instead. */
  fault?: string;
}
const FEE_TICKET = 'the finished sale is paid. How the bank fee is taken off is decided by the Plan 06 ticket';
const BOTH = 'the finished sale is paid, and what the maker keeps of the cancelled order';
const CASES: Case[] = [
  { cancelled: 'the maker, an unchanged pickup', order: 'pickup', by: 'maker', kept: 0, today: paid(SALE) },
  { cancelled: 'the maker, after a change of −3.00', order: 'pickup', change: -300, by: 'maker', kept: 0, today: paid(SALE) },
  { cancelled: 'the maker, an unchanged pickup with a bank fee', order: 'pickup', by: 'maker', fee: true, kept: 0, today: WAITS, fault: FEE_TICKET },
  { cancelled: 'the maker, after a change of −3.00 with a bank fee', order: 'pickup', change: -300, by: 'maker', fee: true, kept: 0, today: WAITS, fault: FEE_TICKET },
  { cancelled: 'the maker, after a change of −3.00, and the run has no provider account', order: 'pickup', change: -300, by: 'maker', noAccount: true, kept: 0, today: WAITS, fault: 'the finished sale is paid' },
  { cancelled: 'support for the maker, an unchanged pickup', order: 'pickup', by: 'support_for_maker', kept: 0, today: paid(SALE) },
  { cancelled: 'support for the maker, after a change of −3.00', order: 'pickup', change: -300, by: 'support_for_maker', kept: 0, today: paid(SALE) },
  { cancelled: 'support for the maker, an unchanged pickup with a bank fee', order: 'pickup', by: 'support_for_maker', fee: true, kept: 0, today: WAITS, fault: FEE_TICKET },
  { cancelled: 'the customer with the free right', order: 'dated', by: 'customer_free', kept: 0, today: paid(SALE) },
  { cancelled: 'the customer with the free right, with a bank fee', order: 'dated', by: 'customer_free', fee: true, kept: 0, today: WAITS, fault: FEE_TICKET },
  { cancelled: 'the customer, after a change of +3.00', order: 'pickup', change: 300, by: 'customer', kept: SALE + CHANGE, today: WAITS, fault: BOTH },
  { cancelled: 'the customer, after a change of −3.00', order: 'pickup', change: -300, by: 'customer', kept: SALE - CHANGE, today: WAITS, fault: BOTH },
  { cancelled: 'the customer, a confirmed pickup', order: 'pickup', by: 'customer', kept: SALE, today: paid(SALE), fault: BOTH },
  { cancelled: 'the customer, a delivery before it leaves', order: 'delivery', by: 'customer', kept: SALE, today: paid(SALE), fault: BOTH },
];

describe('P03-12B payouts after a cancellation', () => {
  let sb: Sandbox;
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const rows = async (sql: string, ...values: unknown[]) => (await sb.deps.pool.query(sql, values)).rows as Row[];
  async function ok(person: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Row> {
    const response = await api(sb, person, method, url, body);
    expect(response.status, `${url} ${JSON.stringify(response.body)}`).toBeLessThan(300);
    return response.body;
  }
  const versionOf = async (orderId: string) => (await rows('SELECT version FROM seller_orders WHERE id = $1', orderId))[0].version as number;

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: JAN }));
    await setupPayment(sb, P.buyer1);
    await tx((c) => recordPayoutCycle(c, scope, { version: 'basic1', plan: 'basic', cadence: 'fortnightly', anchor: RUN_DATE, effectiveAt: new Date(JAN),
      cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
  });
  afterEach(async () => { await sb?.app.close(); });

  async function submitted(seller: Row) {
    const offer = await ok(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{ makerId: C.makers.a, ...seller }] });
    const placed = await ok(P.buyer1, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) });
    await releaseToMaker(sb);
    const orderId = placed.orders[0].sellerOrderId as string;
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    return orderId;
  }
  async function delivery() {
    await ok(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.maamoul], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45 });
    return submitted({ lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }],
      fulfillment: { method: 'delivery', address: { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' } } });
  }
  /** An order for a time, whose customer has refused another one. */
  async function refusedTime() {
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:00', end: '13:00', limitUnits: 4 }]]));
    await ok(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, zone: 'America/New_York', weeklyHours: hours, leadMinutes: 120, cutoffRule: { daysBefore: 1, localTime: '20:00' } });
    const { version } = await ok(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)' });
    await ok(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: version, options: [{ optionKey: 'cake', label: 'Cake (synthetic)', priceMinor: 1800, ingredients: ['flour'],
      allergensDeclared: ['egg'], crossContact: [], allergenInfoComplete: true, enabled: true, methods: ['pickup'], orderTypes: ['preorder'], workUnits: 1 }] });
    await ok(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {});
    // SANDBOX FIXTURE preorder policy, as in quotes.test.ts; not founder policy.
    await sb.deps.pool.query(`INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
        max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at) VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    const [{ id: cake }] = await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies);
    const slotOn = async (date: string) => (await ok(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`)).slots[0];
    const orderId = await submitted({ kind: 'preorder', slotId: (await slotOn('2027-01-13')).id, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }] });
    const next = await slotOn('2027-01-14');
    const { proposalId } = await ok(P.makerA, 'POST', `/v1/orders/${orderId}/windows`, { expectedVersion: await versionOf(orderId), start: next.startsAt, end: next.endsAt });
    await ok(P.buyer1, 'POST', `/v1/orders/${orderId}/windows/${proposalId}/respond`, { expectedVersion: await versionOf(orderId), decision: 'reject' });
    return orderId;
  }
  async function changed(orderId: string, deltaMinor: number) {
    const url = `/v1/orders/${orderId}`;
    const { changeId } = await ok(P.buyer1, 'POST', `${url}/changes`, { expectedVersion: 1, note: 'Synthetic change' });
    const { revisionId, version } = await ok(P.makerA, 'POST', `${url}/revisions`, { expectedVersion: 1, changeId, deltaMinor });
    for (const person of [P.buyer1, P.makerA]) await ok(person, 'POST', `${url}/revisions/${revisionId}/votes`, { expectedVersion: version, decision: 'approve' });
    await drain(sb);
    expect(await rows('SELECT state FROM order_revisions WHERE id = $1', revisionId)).toEqual([{ state: 'activated' }]);
  }
  /** The provider has the money of this sale, as it says before a payout. */
  async function funds(orderId: string) {
    const [payable] = await rows('SELECT id, amount_minor FROM payables WHERE seller_order_id = $1', orderId);
    await tx((c) => recordPayoutSignal(c, scope, { kind: 'available', payableId: payable.id, reference: randomUUID(), observedAt: sb.clock.now(), amountMinor: payable.amount_minor }));
  }
  async function finishedSale() {
    const orderId = await placeConfirmedOrder(sb, P.buyer1, MAAMOUL);
    await funds(orderId);
    const { code } = await ok(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`);
    await ok(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code });
    sb.clock.advance(3_600_000);
    return orderId;
  }
  const payables = (orderId: string) => rows('SELECT status FROM payables WHERE seller_order_id = $1', orderId);

  /** One finished sale, one cancelled order, and the state of both before a payout runs. */
  async function world({ order, change, by, fee, kept }: Case) {
    if (!fee) Object.assign(sb.fake, { feeBps: 0, feeFixedMinor: 0 });
    await finishedSale();
    const orderId = order === 'pickup' ? await placeConfirmedOrder(sb, P.buyer1, MAAMOUL) : order === 'delivery' ? await delivery() : await refusedTime();
    await funds(orderId);
    if (change) await changed(orderId, change);
    sb.clock.advance(1);
    const body = { expectedVersion: await versionOf(orderId) };
    if (by === 'maker') await ok(P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { ...body, reason: 'Oven broken', disposition: 'waste' });
    else if (by === 'support_for_maker') await ok(P.support, 'POST', `/v1/ops/orders/${orderId}/cancel-for-maker`, { ...body, reason: 'Oven broken' });
    else await ok(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, body);
    await drain(sb);
    // The setup is what the row says: who cancelled, what the maker keeps, and what the bank took.
    expect((await rows('SELECT trigger_kind FROM cancel_decisions WHERE seller_order_id = $1', orderId))[0].trigger_kind)
      .toBe(by === 'customer' ? (order === 'delivery' ? 'customer_before_departure' : 'customer_pickup') : by);
    expect(await payables(orderId)).toEqual([{ status: 'reversed' }]);
    // The share of a price change has its own entry, so what is kept is everything booked for the maker except the bank fee.
    const [booked] = await rows(`SELECT coalesce(sum(amount_minor) FILTER (WHERE reason <> 'unrecovered_processor_cost'), 0)::int AS kept,
        coalesce(sum(amount_minor) FILTER (WHERE reason = 'unrecovered_processor_cost'), 0)::int AS fee FROM maker_adjustments WHERE seller_order_id = $1`, orderId);
    expect(booked.kept).toBe(kept);
    expect(booked.fee < 0).toBe(!!fee);
    return orderId;
  }
  async function run({ noAccount }: Case): Promise<Payout> {
    sb.clock.set('2027-02-01T06:00:00.000Z');
    const account = noAccount ? null : sb.fake.account;
    const seen = await tx((c) => inspectPayout(c, scope, RUN_DATE, () => sb.clock.now(), account));
    const batch = await tx((c) => schedulePayout(c, scope, RUN_DATE, () => sb.clock.now(), undefined, account));
    return { review: seen.requiresReview, paid: batch?.netMinor ?? null };
  }

  describe('what payouts do today; the Plan 06 payout ticket changes this', () => {
    for (const entry of CASES) {
      const says = entry.today.review ? 'nothing is paid and it waits for Finance' : `${(entry.today.paid! / 100).toFixed(2)} is paid`;
      it(`${entry.fault ? 'KNOWN FAULT today' : 'today'}: cancelled by ${entry.cancelled}: ${says}${entry.fault ? `. Wanted: ${entry.fault}` : ''}`, async () => {
        await world(entry);
        expect(await run(entry)).toEqual(entry.today);
      });
    }
  });

  describe('must stay true, also after that ticket', () => {
    it('without a cancelled order the finished sale is paid', async () => {
      await finishedSale();
      expect(await run(CASES[0])).toEqual(paid(SALE));
    });
    it.each(CASES.map((entry) => [entry.cancelled, entry] as const))('the cancelled sale itself is never paid, and a second run pays nothing more: %s', async (_name, entry) => {
      const orderId = await world(entry);
      const first = await run(entry);
      await run(entry);
      expect(await rows('SELECT i.payable_id FROM payout_items i JOIN payables p ON p.id = i.payable_id WHERE p.seller_order_id = $1', orderId)).toEqual([]);
      expect(await rows('SELECT net_minor FROM payout_batches')).toEqual(first.paid === null ? [] : [{ net_minor: first.paid }]);
      expect(first.paid ?? 0).toBeLessThanOrEqual(SALE + entry.kept);
    });
  });
});
