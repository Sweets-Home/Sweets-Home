import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { accountBalance, ACCOUNTS } from '../../src/modules/ledger/journals';
import { chargeMakerProcessorCost } from '../../src/modules/ledger/postings';
import { lockSources } from '../../src/modules/ledger/payouts/batch';
import { lockOrder } from '../../src/modules/orders/repo';
import { applyRecovery, readRecovery } from '../../src/modules/ledger/recovery';
import { applyRefundSnapshot } from '../../src/modules/payments/refunds';
import { runDueJobs } from '../../src/platform/jobs';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal, schedulePayout } from '../../src/modules/ledger/payouts';
import { accept, api, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-12B / P06-12AA. One finished sale and one cancellation, in fake money.
// Carry the verified cost once, or pay the retained adjustments, never the reversed sale.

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
const FEE = 85; // The fake provider reports 2.9% of 1908 plus 30.

interface Case {
  cancelled: string;
  order: 'pickup' | 'delivery' | 'dated'; change?: number; by: 'maker' | 'support_for_maker' | 'customer' | 'customer_free' | 'no_show' | 'refused';
  /** The delivery has left when the customer cancels. */
  left?: true;
  /** The bank takes a fee for the payment. */
  fee?: true;
  /** The run without a provider account. */
  noAccount?: true;
  /** What the maker keeps of the cancelled order. */
  kept: number;
  today: Payout;
}
const CASES: Case[] = [
  { cancelled: 'the maker, an unchanged pickup', order: 'pickup', by: 'maker', kept: 0, today: paid(SALE) },
  { cancelled: 'the maker, after a change of −3.00', order: 'pickup', change: -300, by: 'maker', kept: 0, today: paid(SALE) },
  { cancelled: 'the maker, an unchanged pickup with a bank fee', order: 'pickup', by: 'maker', fee: true, kept: 0, today: paid(SALE - FEE) },
  { cancelled: 'the maker, after a change of −3.00 with a bank fee', order: 'pickup', change: -300, by: 'maker', fee: true, kept: 0, today: paid(SALE - FEE) },
  { cancelled: 'the maker, after a change of −3.00, and the run has no provider account', order: 'pickup', change: -300, by: 'maker', noAccount: true, kept: 0, today: paid(SALE) },
  { cancelled: 'support for the maker, an unchanged pickup', order: 'pickup', by: 'support_for_maker', kept: 0, today: paid(SALE) },
  { cancelled: 'support for the maker, after a change of −3.00', order: 'pickup', change: -300, by: 'support_for_maker', kept: 0, today: paid(SALE) },
  { cancelled: 'support for the maker, an unchanged pickup with a bank fee', order: 'pickup', by: 'support_for_maker', fee: true, kept: 0, today: paid(SALE - FEE) },
  { cancelled: 'the customer with the free right', order: 'dated', by: 'customer_free', kept: 0, today: paid(SALE) },
  { cancelled: 'the customer with the free right, with a bank fee', order: 'dated', by: 'customer_free', fee: true, kept: 0, today: paid(SALE - FEE) },
  { cancelled: 'the customer, after a change of +3.00', order: 'pickup', change: 300, by: 'customer', kept: SALE + CHANGE, today: paid(2 * SALE + CHANGE) },
  { cancelled: 'the customer, after a change of −3.00', order: 'pickup', change: -300, by: 'customer', kept: SALE - CHANGE, today: paid(2 * SALE - CHANGE) },
  { cancelled: 'the customer, a confirmed pickup', order: 'pickup', by: 'customer', kept: SALE, today: paid(2 * SALE) },
  { cancelled: 'the customer, a delivery before it leaves', order: 'delivery', by: 'customer', kept: SALE, today: paid(2 * SALE) },
  // P03-14: nobody cancels. Support decided that it was the customer, the food expired, and the order ended by itself.
  { cancelled: 'nobody, a pickup that the customer did not collect', order: 'pickup', by: 'no_show', kept: SALE, today: paid(2 * SALE) },
  { cancelled: 'nobody, a pickup that the customer refused', order: 'pickup', by: 'refused', kept: SALE, today: paid(2 * SALE) },
  { cancelled: 'nobody, a delivery with nobody at the door', order: 'delivery', by: 'no_show', kept: SALE + 450, today: paid(2 * SALE + 450) },
  { cancelled: 'nobody, a delivery refused at the door', order: 'delivery', by: 'refused', kept: SALE + 450, today: paid(2 * SALE + 450) },
  { cancelled: 'nobody, a pickup not collected after a change of +3.00', order: 'pickup', change: 300, by: 'no_show', kept: SALE + CHANGE, today: paid(2 * SALE + CHANGE) },
  { cancelled: 'nobody, a delivery refused after a change of −3.00', order: 'delivery', change: -300, by: 'refused', kept: SALE + 450 - CHANGE, today: paid(2 * SALE + 450 - CHANGE) },
  // The same money as after a late cancellation by the customer. The bank fee is not the maker's in either.
  { cancelled: 'the customer, a delivery that has left', order: 'delivery', left: true, by: 'customer', kept: SALE + 450, today: paid(2 * SALE + 450) },
  { cancelled: 'the customer, a confirmed pickup with a bank fee', order: 'pickup', by: 'customer', fee: true, kept: SALE, today: paid(2 * SALE) },
  { cancelled: 'nobody, a pickup not collected with a bank fee', order: 'pickup', by: 'no_show', fee: true, kept: SALE, today: paid(2 * SALE) },
];
const ENDINGS = { no_show: 'customer_no_show', refused: 'customer_undelivered' } as const;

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
  const depart = async (orderId: string) => ok(P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: await versionOf(orderId) });
  /** The maker is there, and the customer does not come or says no. A delivery has left before. */
  async function attended(orderId: string, method: 'pickup' | 'delivery', result: 'no_show' | 'refused') {
    const event = (kind: string, over: Row = {}) => ok(P.makerA, 'POST', `/v1/orders/${orderId}/attempts/current/events`, { kind, ...over });
    const { eligibleAt } = await event(method === 'pickup' ? 'ready' : 'arrival');
    sb.clock.advance(60_000);
    await event('contact');
    if (result === 'refused') await event('refusal', { reason: 'change_of_mind' });
    else { sb.clock.set(eligibleAt); await drain(sb); }
  }
  async function decide(orderId: string, result: 'no_show' | 'refused' | 'failed', fault: 'customer' | 'unclear', customer = 0) {
    const [{ maker }] = await rows("SELECT count(*)::int AS maker FROM attempt_events WHERE seller_order_id = $1 AND kind = 'refusal'", orderId);
    const decision = await ok(P.support, 'POST', `/v1/ops/orders/${orderId}/attempts/current/review`, { result, fault, note: 'Synthetic', reports: { customer, maker },
      ...(fault === 'customer' ? { site: { basis: 'customer_confirmed', confirmed: { channel: 'phone', at: sb.clock.now().toISOString() } } } : {}) });
    await drain(sb);
    return decision;
  }
  const objects = async (orderId: string) => { sb.clock.advance(60_000); await ok(P.buyer1, 'POST', `/v1/orders/${orderId}/attempts/current/events`, { kind: 'problem', reason: 'late' }); };
  /** Support decides against the customer, and the order ends when the food has expired. */
  async function endsByItself(orderId: string, method: 'pickup' | 'delivery', result: 'no_show' | 'refused') {
    await attended(orderId, method, result);
    await decide(orderId, result, 'customer');
    sb.clock.advance(3 * 86_400_000);
    await drain(sb);
  }
  /** Both agree, and no money has moved yet. */
  async function agreed(orderId: string, deltaMinor: number) {
    const url = `/v1/orders/${orderId}`;
    const { changeId } = await ok(P.buyer1, 'POST', `${url}/changes`, { expectedVersion: 1, note: 'Synthetic change' });
    const { revisionId, version } = await ok(P.makerA, 'POST', `${url}/revisions`, { expectedVersion: 1, changeId, deltaMinor });
    for (const person of [P.buyer1, P.makerA]) await ok(person, 'POST', `${url}/revisions/${revisionId}/votes`, { expectedVersion: version, decision: 'approve' });
    return revisionId as string;
  }
  async function changed(orderId: string, deltaMinor: number) {
    const revisionId = await agreed(orderId, deltaMinor);
    await drain(sb);
    expect(await rows('SELECT state FROM order_revisions WHERE id = $1', revisionId)).toEqual([{ state: 'activated' }]);
  }
  /** The provider has the money of this sale, as it says before a payout. */
  async function funds(orderId: string, amountMinor?: number) {
    const [payable] = await rows('SELECT id, amount_minor FROM payables WHERE seller_order_id = $1', orderId);
    await tx((c) => recordPayoutSignal(c, scope, { kind: 'available', payableId: payable.id, reference: randomUUID(), observedAt: sb.clock.now(), amountMinor: amountMinor ?? payable.amount_minor }));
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
  async function world({ order, change, by, fee, kept, left }: Case, feeMinor = FEE,
    options: { increaseFunds?: number; cancelAt?: string; orderAt?: string } = {}) {
    if (!fee) Object.assign(sb.fake, { feeBps: 0, feeFixedMinor: 0 });
    await finishedSale();
    if (fee && feeMinor !== FEE) Object.assign(sb.fake, { feeBps: 0, feeFixedMinor: feeMinor });
    if (options.orderAt) sb.clock.set(options.orderAt);
    const orderId = order === 'pickup' ? await placeConfirmedOrder(sb, P.buyer1, MAAMOUL) : order === 'delivery' ? await delivery() : await refusedTime();
    await funds(orderId);
    if (change) await changed(orderId, change);
    sb.clock.advance(1);
    if (change && change > 0) {
      await funds(orderId, options.increaseFunds ?? SALE + CHANGE);
      sb.clock.advance(1);
    }
    if (options.cancelAt) sb.clock.set(options.cancelAt);
    const body = { expectedVersion: await versionOf(orderId) };
    if (by === 'maker') await ok(P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { ...body, reason: 'Oven broken', disposition: 'waste' });
    else if (by === 'support_for_maker') await ok(P.support, 'POST', `/v1/ops/orders/${orderId}/cancel-for-maker`, { ...body, reason: 'Oven broken' });
    else if (by === 'no_show' || by === 'refused') {
      if (order === 'delivery') await depart(orderId);
      await endsByItself(orderId, order === 'delivery' ? order : 'pickup', by);
    } else {
      if (left) await depart(orderId);
      await ok(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: await versionOf(orderId) });
    }
    await drain(sb);
    // The setup is what the row says: who cancelled, what the maker keeps, and what the bank took.
    expect((await rows('SELECT trigger_kind FROM cancel_decisions WHERE seller_order_id = $1', orderId))[0].trigger_kind)
      .toBe(by === 'no_show' || by === 'refused' ? ENDINGS[by] : by === 'customer' ? (left ? 'customer_after_departure' : order === 'delivery' ? 'customer_before_departure' : 'customer_pickup') : by);
    expect(await payables(orderId)).toEqual([{ status: 'reversed' }]);
    // The share of a price change has its own entry, so what is kept is everything booked for the maker except the bank fee.
    const [booked] = await rows(`SELECT coalesce(sum(amount_minor) FILTER (WHERE reason <> 'unrecovered_processor_cost'), 0)::int AS kept,
        coalesce(sum(amount_minor) FILTER (WHERE reason = 'unrecovered_processor_cost'), 0)::int AS fee FROM maker_adjustments WHERE seller_order_id = $1`, orderId);
    expect(booked.kept).toBe(kept);
    expect(booked.fee).toBe(fee && !kept ? -feeMinor : 0);
    return orderId;
  }
  async function run({ noAccount }: Case): Promise<Payout> {
    sb.clock.set('2027-02-01T06:00:00.000Z');
    const account = noAccount ? null : sb.fake.account;
    const seen = await tx((c) => inspectPayout(c, scope, RUN_DATE, () => sb.clock.now(), account));
    const batch = await tx((c) => schedulePayout(c, scope, RUN_DATE, () => sb.clock.now(), undefined, account));
    return { review: seen.requiresReview, paid: batch?.netMinor ?? null };
  }

  describe('P06-12AA signed cancellation adjustments', () => {
    for (const entry of CASES) {
      it(`cancelled by ${entry.cancelled}: ${(entry.today.paid! / 100).toFixed(2)} is paid`, async () => {
        await world(entry);
        expect(await run(entry)).toEqual(entry.today);
      });
    }
  });

  describe('P06-12AA sealed cancellation positions', () => {
    const clock = () => sb.clock.now();
    const cutoff = '2027-02-01T06:00:00.000Z';
    const inspect = () => tx(c => inspectPayout(c, scope, RUN_DATE, clock, sb.fake.account));
    const allocate = () => tx(c => schedulePayout(c, scope, RUN_DATE, clock, undefined, sb.fake.account));
    const fee = CASES.find(c => c.fee && c.change)!;
    const increase = CASES.find(c => c.by === 'customer' && c.change === 300)!;
    const reduction = CASES.find(c => c.by === 'customer' && c.change === -300)!;
    const beforeDeparture = CASES.find(c => c.order === 'delivery')!;

    const statements = () => Promise.all([ok(P.makerA, 'GET', '/v1/maker/payouts'),
      ok(P.founderA, 'GET', `/v1/ops/markets/${MARKET}/makers/${C.makers.a}/payouts`)]);
    const destination = () => tx(c => recordPayoutDestination(c, scope, { provider: 'fake', environment: 'test',
      account: sb.fake.account, destination: 'fake_maker', reference: randomUUID(), observedAt: clock(), verified: true }));

    it.each([SALE, SALE + CHANGE - 1])('rejects a retained increase with only %i cents before cutoff', async increaseFunds => {
      const orderId = await world(increase, FEE, { increaseFunds });
      sb.clock.set(cutoff);
      await funds(orderId, SALE + CHANGE); // Restored too late for this run.
      expect(await inspect()).toMatchObject({ requiresReview: true });
      expect(await allocate()).toBeNull();
      expect(await rows('SELECT 1 FROM payout_items')).toEqual([]);
    });

    it.each(['reservation', 'dispatch'])('rejects a one-cent postcutoff dip followed by a recovery before %s', async phase => {
      const orderId = await world(increase);
      const fake = new FakePayoutProvider(sb.fake.account);
      const bridge = sandboxBatchPayouts(sb.deps, fake);
      await destination();
      sb.clock.set(cutoff);
      const batch = phase === 'dispatch' ? await bridge.schedule(P.founderA, scope, RUN_DATE) : null;
      const command = { allocationId: batch?.batchId ?? '', attemptId: randomUUID(), replaces: null };
      if (phase === 'dispatch') {
        expect(batch).toMatchObject({ netMinor: 2 * SALE + CHANGE });
        sb.clock.set('2027-02-01T14:00:00Z');
        await bridge.queue(P.founderA, command);
      }
      sb.clock.advance(1);
      await funds(orderId, SALE + CHANGE - 1);
      sb.clock.advance(1);
      await funds(orderId, SALE + CHANGE);
      if (phase === 'dispatch') {
        sb.clock.advance(300_001);
        await runDueJobs(sb.deps, bridge.handlers);
        expect(fake.lookup('payout.send:' + command.attemptId)).toBeUndefined();
        expect(await rows('SELECT 1 FROM payout_settlements')).toEqual([]);
      } else {
        expect(await inspect()).toMatchObject({ requiresReview: true });
        expect(await allocate()).toBeNull();
      }
    });

    it.each([fee, increase])('keeps F5 principal separate from the transfer for $cancelled', async entry => {
      await world(entry);
      const fake = new FakePayoutProvider(sb.fake.account);
      const bridge = sandboxBatchPayouts(sb.deps, fake);
      await destination();
      sb.clock.set(cutoff);
      const batch = await bridge.schedule(P.founderA, scope, RUN_DATE);
      const command = { allocationId: batch!.batchId, attemptId: randomUUID(), replaces: null };
      sb.clock.set('2027-02-01T14:00:00Z');
      await bridge.queue(P.founderA, command);
      sb.clock.advance(300_001);
      await runDueJobs(sb.deps, bridge.handlers);
      const key = 'payout.send:' + command.attemptId;
      expect(fake.lookup(key)?.instruction.amountMinor).toBe(entry.today.paid);
      fake.report(key, { kind: 'paid', id: randomUUID() });
      await bridge.reconcile(P.founderA, command.attemptId);
      const [sale] = await rows(`SELECT l.seller_order_id AS "orderId",l.id AS "lineId",a.id AS "captureId",a.provider_object_id AS charge
        FROM item_snapshots l JOIN payables p ON p.seller_order_id=l.seller_order_id AND p.status='earned'
        JOIN payment_attempts a ON a.seller_order_id=l.seller_order_id AND a.status='succeeded'`);
      const target = { ...scope, sellerOrderId: sale.orderId, paymentAttemptId: sale.captureId,
        account: sb.fake.account, chargeRef: sale.charge };
      const read = () => tx(c => readRecovery(c, target, P.founderA, clock));
      sb.clock.advance(1000);
      const remedy = await ok(P.makerA, 'POST', `/v1/orders/${sale.orderId}/missing-items`, { lineId: sale.lineId });
      expect(remedy.amountMinor).toBe(1908);
      await drain(sb);
      const open = (id: string) => tx(c => applyRecovery(c, target,
        { kind: 'receivable', actor: P.founderA, id, refundId: remedy.refundId }, clock));
      await Promise.all([open('remedy'), open('remedy')]);
      await expect(open('duplicate')).rejects.toThrow(/duplicate paid correction/);
      expect(await read()).toMatchObject({ paidMinor: entry.today.paid, correctedProceedsMinor: 0,
        platformReversalMinor: 396, debts: [{ principalMinor: SALE, remainingMinor: SALE }] });
      expect(await rows('SELECT amount_minor FROM payout_recovery_groups')).toEqual([{ amount_minor: entry.today.paid }]);
      expect(await accountBalance(sb.deps.pool, ACCOUNTS.makerPayable, scope.makerId, scope.currency)).toBe(0);
      expect(await accountBalance(sb.deps.pool, 'asset:maker_receivable', scope.makerId, scope.currency)).toBe(SALE);
    });

    const pickup = CASES.find(c => c.by === 'customer' && c.order === 'pickup' && !c.change)!;
    const boundary = '2027-01-31T05:00:00.000Z';
    it.each([
      { reason: 'held', entry: pickup }, { reason: 'after_cutoff', entry: pickup },
      { reason: 'held', entry: reduction }, { reason: 'after_cutoff', entry: increase },
      { reason: 'after_cutoff', entry: beforeDeparture },
    ])('defers credit ($reason) for $entry.cancelled, pays the other sale and releases the entire group once', async ({ reason, entry }) => {
      const orderId = await world(entry, FEE, entry === beforeDeparture
        ? { orderAt: boundary } : { cancelAt: reason === 'after_cutoff' ? boundary : undefined });
      const [{ id: payableId }] = await rows('SELECT id FROM payables WHERE seller_order_id=$1', orderId);
      const holdRef = randomUUID();
      if (reason === 'held') await tx(c => recordPayoutSignal(c, scope, {
        kind: 'hold', payableId, reason: 'review', reference: holdRef, observedAt: clock(),
      }));
      sb.clock.set(cutoff);
      expect(await inspect()).toMatchObject({ requiresReview: false, availableMinor: SALE, adjustments: [] });
      for (const page of await statements()) {
        expect(page).toMatchObject({ scheduleReason: null, availableMinor: SALE });
        expect(page.adjustments.filter((a: Row) => a.deferredReason !== undefined)).toEqual([
          { adjustmentId: expect.any(String), orderId, reason: 'customer_late_cancel_retained', amountMinor: SALE,
            batchId: null, includedInPreview: false, deferredReason: reason },
        ]);
        expect(page.adjustments).toHaveLength(entry.change ? 2 : 1);
        expect(page.adjustments.every((a: Row) => a.includedInPreview === false && !a.batchId)).toBe(true);
      }
      expect(await allocate()).toMatchObject({ netMinor: SALE });
      expect(await rows('SELECT 1 FROM payout_items WHERE adjustment_id IS NOT NULL')).toEqual([]);
      for (const page of await statements()) {
        expect(page.availableMinor).toBe(0);
        expect(page.adjustments.every((a: Row) => !a.includedInPreview && !('deferredReason' in a))).toBe(true);
      }
      if (reason === 'held') await tx(c => recordPayoutSignal(c, scope, {
        kind: 'release', holdRef, reason: 'resolved', reference: randomUUID(), observedAt: clock(),
      }));
      await finishedSale();
      sb.clock.set('2027-02-15T06:00:00Z');
      for (const page of await statements()) {
        expect(page).toMatchObject({ scheduleReason: null, availableMinor: SALE + entry.kept });
        expect(page.adjustments.every((a: Row) => a.includedInPreview && !('deferredReason' in a))).toBe(true);
      }
      const reserve = () => tx(c => schedulePayout(c, scope, '2027-02-15', clock, undefined, sb.fake.account));
      const next = await reserve();
      expect(next).toMatchObject({ netMinor: SALE + entry.kept });
      expect(await reserve()).toEqual(next);
      expect(await rows('SELECT batch_id FROM payout_items WHERE adjustment_id IS NOT NULL'))
        .toEqual(Array(entry.change ? 2 : 1).fill({ batch_id: next!.batchId }));
    });

    it('keeps a disputed charge under review even when the positive adjustment is held', async () => {
      const orderId = await world(increase);
      const [{ id: payableId }] = await rows('SELECT id FROM payables WHERE seller_order_id=$1', orderId);
      await tx(c => recordPayoutSignal(c, scope, {
        kind: 'hold', payableId, reason: 'review', reference: randomUUID(), observedAt: clock(),
      }));
      // Simulate a dispute reported against the linked top-up. The recovery
      // API accepts imports only for completed sales, so insert a test fact.
      const event = { kind: 'dispute', id: randomUUID(), actor: P.founderA, disputeRef: randomUUID(),
        amountMinor: 300, reason: 'review', evidenceRef: randomUUID(), deadline: '2027-02-03T00:00:00Z' };
      expect((await sb.deps.pool.query(`INSERT INTO payout_recovery_events
        (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof)
        SELECT $2,id,seller_order_id,currency,$3,$4,$5,'{"refundProof":[]}' FROM payment_attempts
        WHERE seller_order_id=$1 AND revision_settlement_id IS NOT NULL`,
      [orderId, event.id, P.founderA, clock(), event])).rowCount).toBe(1);
      sb.clock.set(cutoff);
      expect(await inspect()).toMatchObject({ requiresReview: true });
      expect(await allocate()).toBeNull();
      for (const page of await statements()) {
        expect(page.scheduleReason).toBe('finance_review');
        expect(page.adjustments.some((a: Row) => 'deferredReason' in a)).toBe(false);
      }
    });

    it.each(['held', 'after_cutoff'])('does not defer a mandatory cost (%s) to pay the companion in full', async reason => {
      const orderId = await world(fee, FEE, { cancelAt: reason === 'after_cutoff' ? boundary : undefined });
      const [{ id: payableId }] = await rows('SELECT id FROM payables WHERE seller_order_id=$1', orderId);
      if (reason === 'held') await tx(c => recordPayoutSignal(c, scope, {
        kind: 'hold', payableId, reason: 'review', reference: randomUUID(), observedAt: clock(),
      }));
      sb.clock.set(cutoff);
      expect(await inspect()).toMatchObject({ requiresReview: true });
      expect(await allocate()).toBeNull();
      for (const page of await statements()) {
        expect(page.scheduleReason).toBe('finance_review');
        expect(page.adjustments.some((a: Row) => 'deferredReason' in a)).toBe(false);
      }
    });

    it('preserves an unbound batch fee and correction after a later sale', async () => {
      const orderId = await world(CASES.find(c => c.fee && !c.change && c.by === 'maker')!);
      sb.clock.advance(1);
      await tx(async c => chargeMakerProcessorCost(c, {
        order: await lockOrder(c, orderId), feeMinor: FEE + 5, now: clock(), observationKey: randomUUID(),
      }));
      sb.clock.set(cutoff);
      // A cost correction can enter a standalone simulation only.
      expect(await inspect()).toMatchObject({ requiresReview: true });
      expect(await allocate()).toBeNull();
      const batch = await tx(c => schedulePayout(c, scope, RUN_DATE, clock));
      expect(batch).toMatchObject({ netMinor: 1422 });
      const batchId = batch!.batchId;
      expect(await rows('SELECT 1 FROM payout_subscription_checks WHERE batch_id=$1', batchId)).toEqual([]);
      await expect(tx(c => lockSources(c, batchId, sb.fake.account, clock, true))).rejects.toThrow('Unbound cancellation payout');

      for (const availableMinor of [0, SALE]) {
        if (availableMinor) {
          await finishedSale();
          sb.clock.set('2027-02-15T06:00:00Z');
        }
        for (const page of await statements()) {
          expect(page).toMatchObject({ availableMinor, scheduleReason: availableMinor ? null : 'below_minimum',
            batches: [{ batchId, netMinor: 1422, state: 'scheduled' }] });
          expect(page.adjustments).toEqual([
            { adjustmentId: expect.any(String), orderId, batchId, reason: 'unrecovered_processor_cost', amountMinor: -FEE },
            { adjustmentId: expect.any(String), orderId, batchId, reason: 'processor_cost_correction', amountMinor: -5 },
          ]);
        }
      }
    });

    const byItself = (order: string, by: string) => CASES.find(c => c.order === order && c.by === by)!;
    const notCollected = byItself('pickup', 'no_show');
    const refusedAtDoor = byItself('delivery', 'refused');

    it.each([fee, increase, reduction, beforeDeparture, notCollected, refusedAtDoor])('settles once with a separate adjustment for $cancelled', async entry => {
      const orderId = await world(entry);
      const [{ id: payableId }] = await rows('SELECT id FROM payables WHERE seller_order_id=$1', orderId);
      const fake = new FakePayoutProvider(sb.fake.account);
      const bridge = sandboxBatchPayouts(sb.deps, fake);
      await destination();
      sb.clock.set(cutoff);
      const expected = entry.today.paid!;
      const signed = entry.fee ? [-FEE] : [entry.kept - Math.sign(entry.change ?? 0) * CHANGE, ...(entry.change ? [Math.sign(entry.change) * CHANGE] : [])];
      const preview = await inspect();
      expect(preview).toMatchObject({ availableMinor: expected, requiresReview: false });
      expect(preview.adjustments.map(a => a.amountMinor).sort()).toEqual([...signed].sort());
      for (const page of await statements()) {
        expect(page.availableMinor).toBe(expected);
        expect(page.lines.find((l: Row) => l.orderId === orderId)).toMatchObject({ state: 'reversed', amountMinor: 0, batchId: null });
        expect(page.adjustments.filter((a: Row) => a.includedInPreview).map((a: Row) => a.amountMinor).sort()).toEqual([...signed].sort());
      }
      const reserve = () => bridge.scheduleWithResiduals(P.founderA, scope, RUN_DATE);
      const [batch, again] = await Promise.all([reserve(), reserve()]);
      expect(batch).toMatchObject({ netMinor: expected });
      expect(again).toEqual(batch);
      const items = await rows('SELECT payable_id,adjustment_id,amount_minor FROM payout_items ORDER BY position');
      expect(items).toHaveLength(signed.length + 1);
      expect(items[0].payable_id).not.toBe(payableId);
      expect(items.slice(1).map(i => i.adjustment_id)).toEqual(preview.adjustments.map(a => a.adjustmentId));
      expect((await inspect()).adjustments).toEqual([]);

      sb.clock.set('2027-02-01T14:00:00Z');
      const command = { allocationId: batch!.batchId, attemptId: randomUUID(), replaces: null };
      const key = 'payout.send:' + command.attemptId;
      const queue = () => bridge.queue(P.founderA, command);
      const tick = async () => { sb.clock.advance(300_001); await runDueJobs(sb.deps, bridge.handlers); };
      await queue();
      const hold = async () => {
        const reference = randomUUID();
        await tx(c => recordPayoutSignal(c, scope, { kind: 'hold', payableId, reason: 'review', reference, observedAt: clock() }));
        return reference;
      };
      const holdRef = await hold();
      await tick();
      expect(fake.lookup(key)).toBeUndefined();
      await tx(c => recordPayoutSignal(c, scope, { kind: 'release', holdRef, reason: 'resolved', reference: randomUUID(), observedAt: clock() }));
      await tick();
      expect(fake.lookup(key)?.instruction.amountMinor).toBe(expected);
      await hold(); // A hold after sending cannot hide a verified payment.
      fake.report(key, { kind: 'paid', id: randomUUID() });
      const settle = () => bridge.reconcile(P.founderA, command.attemptId);
      await Promise.all([settle(), settle()]);
      await settle();
      expect(await rows('SELECT payable_id,proceeds_minor FROM payout_settlement_lines')).toEqual([
        { payable_id: items[0].payable_id, proceeds_minor: expected },
      ]);
      expect(await rows("SELECT economic_event_key FROM journals WHERE kind='payout_paid'"))
        .toEqual([{ economic_event_key: 'payout-paid:' + items[0].payable_id }]);
      expect(await accountBalance(sb.deps.pool, ACCOUNTS.makerPayable, scope.makerId, scope.currency)).toBe(0);
      for (const page of await statements()) {
        expect(page.batches).toMatchObject([{ state: 'paid', netMinor: expected }]);
        for (const a of page.adjustments.filter((a: Row) => a.batchId)) expect(a.includedInPreview).toBe(false);
        expect(page.adjustments.filter((a: Row) => a.batchId).map((a: Row) => a.amountMinor).sort()).toEqual([...signed].sort());
      }
    });

    it('carries a negative balance only to that maker and currency until another sale covers it', async () => {
      const highFee = 1600;
      await world(CASES.find(c => c.fee && !c.change && c.by === 'maker')!, highFee);
      Object.assign(sb.fake, { feeBps: 0, feeFixedMinor: 0 });
      const other = { ...scope, makerId: C.makers.b };
      await tx(c => recordPayoutCycle(c, other, { version: 'other', plan: 'basic', cadence: 'fortnightly', anchor: RUN_DATE,
        effectiveAt: new Date(JAN), cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
      const order = await placeConfirmedOrder(sb, P.buyer1, {
        makerId: C.makers.b, makerPersonId: P.makerB, listingVersionId: C.versions.ghorayeba, expectedTotalMinor: 1590,
      });
      const [{ id, amount_minor }] = await rows('SELECT id, amount_minor FROM payables WHERE seller_order_id=$1', order);
      await tx(c => recordPayoutSignal(c, other, { kind: 'available', reference: randomUUID(), observedAt: clock(),
        payableId: id, amountMinor: amount_minor }));
      const { code } = await ok(P.buyer1, 'GET', `/v1/orders/${order}/handoff-code`);
      await ok(P.makerB, 'POST', `/v1/orders/${order}/handoffs/code`, { code });
      sb.clock.set(cutoff);
      expect(await inspect()).toMatchObject({ requiresReview: false, availableMinor: SALE - highFee });
      expect(await allocate()).toBeNull();
      expect(await tx(c => schedulePayout(c, other, RUN_DATE, clock, undefined, sb.fake.account))).toMatchObject({ netMinor: amount_minor });
      for (const wrong of [{ currency: 'EUR' }, { marketId: randomUUID() }]) {
        await expect(tx(c => inspectPayout(c, { ...scope, ...wrong }, RUN_DATE, clock, sb.fake.account))).rejects.toThrow();
      }
      expect(await rows('SELECT amount_minor FROM payout_items WHERE adjustment_id IS NOT NULL')).toEqual([]);
      await finishedSale();
      sb.clock.set('2027-02-15T06:00:00Z');
      expect(await tx(c => schedulePayout(c, scope, '2027-02-15', clock, undefined, sb.fake.account)))
        .toMatchObject({ netMinor: 2 * SALE - highFee });
      expect(await rows('SELECT amount_minor FROM payout_items WHERE adjustment_id IS NOT NULL')).toEqual([{ amount_minor: -highFee }]);
    });

    it('does not infer a neutral pair without the settled price evidence', async () => {
      const id = await world(CASES.find(c => c.noAccount)!);
      sb.clock.set(cutoff);
      await tx(async c => {
        await c.query("UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1", [id]);
        expect(await inspectPayout(c, scope, RUN_DATE, clock)).toMatchObject({ requiresReview: true });
        expect(await schedulePayout(c, scope, RUN_DATE, clock)).toBeNull();
      });
    });

    it('stops the release if a refund is still pending at cutoff', async () => {
      sb.fake.scriptRefunds('pending');
      await world(beforeDeparture);
      sb.clock.set(cutoff);
      expect(await inspect()).toMatchObject({ requiresReview: true });
      expect(await allocate()).toBeNull();
    });

    it('carries the entire shortfall through a below-minimum run, then freezes exactly one fee', async () => {
      await world(fee);
      await tx(c => recordPayoutCycle(c, scope, { version: 'threshold', plan: 'basic', cadence: 'fortnightly', anchor: RUN_DATE,
        effectiveAt: new Date('2027-01-02T05:00:00Z'), cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: SALE }));
      sb.clock.set(cutoff);
      expect(await inspect()).toMatchObject({ requiresReview: false, availableMinor: SALE - FEE });
      expect(await allocate()).toBeNull();
      expect(await rows('SELECT 1 FROM payout_items')).toEqual([]);
      await finishedSale();
      sb.clock.set('2027-02-15T06:00:00Z');
      const reserve = () => tx(c => schedulePayout(c, scope, '2027-02-15', clock, undefined, sb.fake.account));
      expect(await reserve()).toMatchObject({ netMinor: 2 * SALE - FEE });
      expect(await reserve()).toMatchObject({ netMinor: 2 * SALE - FEE });
      expect(await rows('SELECT amount_minor FROM payout_items WHERE adjustment_id IS NOT NULL')).toEqual([{ amount_minor: -FEE }]);
    });

    describe('P03-14 an order that ended by itself', () => {
      const D = 'UPDATE cancel_decisions SET', T = 'UPDATE handoff_attempts SET', E = "UPDATE attempt_events SET", OF = ' WHERE seller_order_id=$1';
      const REVIEWED = OF + " AND kind='reviewed'";
      /** A second decision of support, as `reviewAttempt` writes one. */
      const again = (result: string, fault: string) => `INSERT INTO attempt_events (attempt_id,seller_order_id,market_id,kind,evidence_id,occurred_at,details,actor_id,created_at)
        SELECT attempt_id,seller_order_id,market_id,kind,gen_random_uuid(),occurred_at,details||'{"decision":2,"result":"${result}","fault":"${fault}"}',actor_id,created_at FROM attempt_events${REVIEWED}`;
      const FACTS: [string, string][] = [
        ['somebody cancelled it: the customer', `${D} actor_id=customer_id${OF}`],
        ['somebody cancelled it: support', `${D} actor_id='${P.support}'${OF}`],
        ['a cancellation by the customer names nobody', `${D} trigger_kind=(SELECT CASE method WHEN 'pickup' THEN 'customer_pickup' ELSE 'customer_after_departure' END FROM seller_orders WHERE id=$1)${OF}`],
        ['the other of the two endings', `${D} trigger_kind=CASE trigger_kind WHEN 'customer_no_show' THEN 'customer_undelivered' ELSE 'customer_no_show' END${OF}`],
        ['an ending that nobody knows', `${D} trigger_kind='customer_unknown'${OF}`],
        ['the reason of another cancellation', `UPDATE seller_orders SET cancel_reason=CASE method WHEN 'pickup' THEN 'customer_delivery_cancel_after_dispatch' ELSE 'customer_pickup_cancel' END WHERE id=$1`],
        ['the attempt was closed at another time', `${T} resolved_at=resolved_at-interval '1 second'${OF}`],
        ['the attempt has another result', `${T} result='failed'${OF}`],
        ['the attempt has another reason', `${T} reason='order_canceled'${OF}`],
        ['the place was not shown', `${T} site_verified=NULL${OF}`],
        ['the food did not expire', `${T} disposition=NULL${OF}`],
        ['no decision of support', `${E} kind='problem'${REVIEWED}`],
        ['the decision has another result', `${E} details=details||'{"result":"failed"}'${REVIEWED}`],
        ['the decision does not blame the customer', `${E} details=details||'{"fault":"maker"}'${REVIEWED}`],
        ['a later decision does not blame the customer', again('failed', 'maker')],
        ['the decision names nobody', `${E} actor_id=NULL${REVIEWED}`],
        ['the customer decided', `${E} actor_id='${P.buyer1}'${REVIEWED}`],
        ['the maker decided', `${E} actor_id='${P.makerA}'${REVIEWED}`],
        ['the decision came after the end', `${E} occurred_at=occurred_at+interval '30 days'${REVIEWED}`],
        ['the food was still held', `${E} details=details||'{"holdUntil":"2027-03-01T00:00:00Z"}'${REVIEWED}`],
        ['no hold', `${E} details=details-'holdUntil'${REVIEWED}`],
        ['a later attempt', `INSERT INTO handoff_attempts (seller_order_id,maker_id,market_id,sequence,created_at,updated_at) SELECT seller_order_id,maker_id,market_id,sequence+1,created_at,updated_at FROM handoff_attempts${OF}`],
      ];
      const DELIVERED: [string, string][] = [
        ['the order never left', 'UPDATE seller_orders SET dispatched_at=NULL WHERE id=$1'],
        ['the order left after it ended', "UPDATE seller_orders SET dispatched_at=terminal_at+interval '1 second' WHERE id=$1"],
        ['the ending names no departure', `${D} departure_id=NULL${OF}`],
        ['the attempt names no departure', `${T} departure_id=NULL${OF}`],
        ['money is owed for the delivery', `${D} delivery_minor=450,refund_total_minor=450${OF}`],
      ];
      it.each([notCollected, refusedAtDoor])('requires every fact of the ending: $cancelled', async entry => {
        const id = await world(entry);
        sb.clock.set(cutoff);
        await tx(async c => {
          const review = async () => (await inspectPayout(c, scope, RUN_DATE, clock, sb.fake.account)).requiresReview;
          await c.query("SET LOCAL session_replication_role='replica'"); // records that the database normally protects
          expect(await review()).toBe(false);
          const missed: string[] = [];
          for (const [name, sql] of entry.order === 'delivery' ? [...FACTS, ...DELIVERED] : FACTS) {
            await c.query('SAVEPOINT fact');
            expect((await c.query(sql, [id])).rowCount, name).toBe(1);
            const seen = await inspectPayout(c, scope, RUN_DATE, clock, sb.fake.account);
            if (!seen.requiresReview || seen.adjustments.length) missed.push(name);
            await c.query('ROLLBACK TO SAVEPOINT fact');
          }
          expect(missed).toEqual([]);
          expect(await review()).toBe(false);
          await c.query(FACTS[0][1], [id]);
          expect(await schedulePayout(c, scope, RUN_DATE, clock, undefined, sb.fake.account)).toBeNull();
        });
        expect(await rows('SELECT 1 FROM payout_batches')).toEqual([]);
      });

      /** One finished sale, and a delivery whose maker stands at the door of a customer who said no. */
      async function atTheDoor() {
        Object.assign(sb.fake, { feeBps: 0, feeFixedMinor: 0 });
        await finishedSale();
        const id = await delivery();
        await funds(id);
        await depart(id);
        await attended(id, 'delivery', 'refused');
        return id;
      }
      const ended = async (id: string) => {
        await drain(sb);
        expect(await rows('SELECT trigger_kind, actor_id, refund_total_minor FROM cancel_decisions WHERE seller_order_id=$1', id))
          .toEqual([{ trigger_kind: 'customer_undelivered', actor_id: null, refund_total_minor: 0 }]);
      };
      const KEPT = SALE + 450;

      it.each([['second', false], ['second, both against the customer', true], ['third', false]] as const)('pays after a %s decision', async (which, blamedFirst) => {
        const id = await atTheDoor();
        await decide(id, blamedFirst ? 'refused' : 'failed', blamedFirst ? 'customer' : 'unclear');
        await objects(id);
        let last = await decide(id, 'refused', 'customer', 1);
        if (which === 'third') { await objects(id); last = await decide(id, 'refused', 'customer', 2); }
        expect(last.decision).toBe(which === 'third' ? 3 : 2);
        sb.clock.advance(3 * 86_400_000);
        await ended(id);
        sb.clock.set(cutoff);
        expect(await inspect()).toMatchObject({ requiresReview: false, availableMinor: SALE + KEPT });
        expect(await allocate()).toMatchObject({ netMinor: SALE + KEPT });
      });

      it('pays after the maker has shortened the hold, from that time', async () => {
        const id = await atTheDoor();
        const { holdUntil } = await decide(id, 'refused', 'customer');
        const until = new Date(clock().getTime() + 2 * 3_600_000);
        expect(until.getTime()).toBeLessThan(Date.parse(holdUntil));
        await ok(P.makerA, 'POST', `/v1/orders/${id}/attempts/current/events`, { kind: 'hold', until: until.toISOString() });
        sb.clock.set(until.toISOString());
        await ended(id);
        expect(await rows('SELECT terminal_at FROM seller_orders WHERE id=$1', id)).toEqual([{ terminal_at: until }]); // the first hold is not over yet
        sb.clock.set(cutoff);
        expect(await allocate()).toMatchObject({ netMinor: SALE + KEPT });
      });

      /** The next run takes what is left, once, with another finished sale. A third run finds nothing. */
      async function nextRuns(left: number) {
        await finishedSale();
        sb.clock.set('2027-02-15T06:00:00Z');
        const reserve = (date: string) => tx(c => schedulePayout(c, scope, date, clock, undefined, sb.fake.account));
        expect(await reserve('2027-02-15')).toMatchObject({ netMinor: SALE + left });
        sb.clock.set('2027-03-01T06:00:00Z');
        expect(await reserve('2027-03-01')).toBeNull();
        expect(await rows('SELECT amount_minor FROM payout_items WHERE adjustment_id IS NOT NULL')).toEqual([{ amount_minor: KEPT }]);
        expect((await rows('SELECT sum(net_minor)::int AS paid FROM payout_batches'))[0].paid).toBe(2 * SALE + KEPT);
      }
      it.each([['just before', -1], ['at', 0]] as const)('pays once when the order ends %s the cutoff', async (_name, offset) => {
        const id = await atTheDoor();
        await decide(id, 'refused', 'customer');
        sb.clock.set(new Date(Date.parse(boundary) + offset).toISOString());
        await ended(id);
        sb.clock.set(cutoff);
        const now = offset < 0 ? KEPT : 0;
        expect(await inspect()).toMatchObject({ requiresReview: false, availableMinor: SALE + now });
        const batch = await allocate();
        expect(batch).toMatchObject({ netMinor: SALE + now });
        expect(await allocate()).toEqual(batch);
        await nextRuns(KEPT - now);
      });

      it.each(['the end of the order', 'the payout run'])('pays once when both run at the same moment and %s is first', async first => {
        const id = await atTheDoor();
        await decide(id, 'refused', 'customer');
        sb.clock.set(cutoff); // the worker was behind
        const holder = await sb.deps.pool.connect();
        const running: Promise<unknown>[] = [];
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM seller_orders WHERE maker_id=$1 FOR UPDATE', [C.makers.a]);
          for (const start of first === 'the payout run' ? [allocate, () => drain(sb)] : [() => drain(sb), allocate]) {
            const started = start();
            void started.catch(() => undefined);
            running.push(started);
            const waiting = `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`;
            await expect.poll(async () => (await rows(waiting))[0].n, { timeout: 20_000 }).toBe(running.length);
          }
        } finally {
          await holder.query('ROLLBACK');
          holder.release();
        }
        const results = await Promise.all(running);
        expect(results[first === 'the payout run' ? 0 : 1]).toMatchObject({ netMinor: SALE });
        await ended(id);
        expect(await allocate()).toMatchObject({ netMinor: SALE });
        await nextRuns(KEPT);
      });

      it('does not pay an ending that paid something back, even if every other record agrees', async () => {
        const id = await world(beforeDeparture); // the customer got the delivery fee back
        sb.clock.set(cutoff);
        await tx(async c => {
          await c.query("SET LOCAL session_replication_role='replica'");
          expect(await inspectPayout(c, scope, RUN_DATE, clock, sb.fake.account)).toMatchObject({ requiresReview: false });
          const departure = randomUUID();
          await c.query("UPDATE seller_orders SET cancel_reason='customer_delivery_cancel_after_dispatch', dispatched_at=confirmed_at WHERE id=$1", [id]);
          await c.query(`${D} trigger_kind='customer_undelivered', actor_id=NULL, departure_id=$2${OF}`, [id, departure]);
          await c.query(`DELETE FROM handoff_attempts${OF}`, [id]);
          const { rows: [attempt] } = await c.query(`INSERT INTO handoff_attempts (seller_order_id,maker_id,market_id,sequence,departure_id,site_verified,reason,result,disposition,resolved_at,created_at,updated_at)
            SELECT id,maker_id,market_id,1,$2,true,'customer','refused','expired',terminal_at,terminal_at,terminal_at FROM seller_orders WHERE id=$1 RETURNING id`, [id, departure]);
          await c.query(`INSERT INTO attempt_events (attempt_id,seller_order_id,market_id,kind,evidence_id,occurred_at,details,actor_id,created_at)
            SELECT $2,id,market_id,'reviewed',gen_random_uuid(),terminal_at,jsonb_build_object('decision',1,'result','refused','fault','customer','holdUntil',terminal_at),$3,terminal_at FROM seller_orders WHERE id=$1`,
          [id, attempt.id, P.support]);
          expect(await inspectPayout(c, scope, RUN_DATE, clock, sb.fake.account)).toMatchObject({ requiresReview: true, adjustments: [] });
        });
      });

      it('waits for a hold on its money, and pays the other sale', async () => {
        const id = await world(notCollected);
        const [{ id: payableId }] = await rows('SELECT id FROM payables WHERE seller_order_id=$1', id);
        await tx(c => recordPayoutSignal(c, scope, { kind: 'hold', payableId, reason: 'review', reference: randomUUID(), observedAt: clock() }));
        sb.clock.set(cutoff);
        expect(await inspect()).toMatchObject({ requiresReview: false, availableMinor: SALE, adjustments: [], reviewAdjustments: [] });
        expect(await allocate()).toMatchObject({ netMinor: SALE });
      });

      it.each(['customer', 'no_show', 'refused'] as const)('leaves only the price change to Finance when a discount was still open at the departure: %s', async by => {
        Object.assign(sb.fake, { feeBps: 0, feeFixedMinor: 0 });
        await finishedSale();
        const id = await delivery();
        await funds(id);
        const revisionId = await agreed(id, -300);
        sb.fake.scriptRefunds('pending');
        await depart(id);
        if (by === 'customer') await ok(P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: await versionOf(id) });
        else await endsByItself(id, 'delivery', by);
        await drain(sb);
        // The bank pays the discount back only now.
        const [{ ref }] = await rows(`SELECT r.provider_object_id AS ref FROM refunds r JOIN refund_reservations b ON b.id=r.reservation_id WHERE b.seller_order_id=$1`, id);
        sb.fake.settleRefund(ref, 'succeeded');
        const snapshot = await sb.fake.retrieveRefund(ref);
        await tx(c => applyRefundSnapshot(c, { snapshot, now: clock() }));
        await drain(sb);
        sb.clock.advance(86_400_000);
        await drain(sb);
        expect(await rows('SELECT state FROM order_revisions WHERE id=$1', revisionId)).toEqual([{ state: 'settling' }]);
        expect(await rows('SELECT trigger_kind FROM cancel_decisions WHERE seller_order_id=$1', id)).toEqual([{ trigger_kind: by === 'customer' ? 'customer_after_departure' : ENDINGS[by] }]);
        expect(await rows('SELECT reason, amount_minor FROM maker_adjustments WHERE seller_order_id=$1 ORDER BY amount_minor', id))
          .toEqual([{ reason: 'order_change', amount_minor: -CHANGE }, { reason: 'customer_late_cancel_retained', amount_minor: SALE + 450 }]);
        sb.clock.set(cutoff);
        const seen = await inspect();
        expect(seen).toMatchObject({ requiresReview: true, adjustments: [] });
        expect(seen.reviewAdjustments.map(a => a.reason)).toEqual(['order_change']);
        if (by === 'customer') return;
        await tx(async c => { // the same proof is asked for here
          await c.query("SET LOCAL session_replication_role='replica'");
          for (const sql of [`${T} site_verified=NULL${OF}`, `${D} actor_id=customer_id${OF}`]) {
            await c.query('SAVEPOINT fact');
            await c.query(sql, [id]);
            expect((await inspectPayout(c, scope, RUN_DATE, clock, sb.fake.account)).reviewAdjustments.map(a => a.reason).sort()).toEqual(['customer_late_cancel_retained', 'order_change']);
            await c.query('ROLLBACK TO SAVEPOINT fact');
          }
        });
      });
    });

    it.each([fee, increase, reduction, beforeDeparture, notCollected, refusedAtDoor])('requires intact evidence on $cancelled', async entry => {
      const id = await world(entry);
      sb.clock.set(cutoff);
      await tx(async c => {
        const review = async (account = sb.fake.account) => {
          expect(await inspectPayout(c, scope, RUN_DATE, clock, account)).toMatchObject({ requiresReview: true });
          expect(await schedulePayout(c, scope, RUN_DATE, clock, undefined, account)).toBeNull();
        };
        await review('other_account');
        for (const sql of [
          "UPDATE payment_attempts SET fee_minor=NULL WHERE seller_order_id=$1 AND revision_settlement_id IS NULL",
          "UPDATE payment_attempts SET resolved_at=resolved_at+interval '1 second' WHERE seller_order_id=$1 AND revision_settlement_id IS NULL",
          "UPDATE seller_orders SET cancel_reason='unknown' WHERE id=$1",
          ...(entry.change ? ["UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1"] : []),
          `INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
            SELECT 'not-backed',maker_id,id,currency,1,'customer_late_cancel_retained',terminal_at FROM seller_orders WHERE id=$1`,
        ]) {
          await c.query('SAVEPOINT mismatch');
          expect((await c.query(sql, [id])).rowCount).toBeGreaterThan(0);
          await review();
          await c.query('ROLLBACK TO SAVEPOINT mismatch');
        }
        const [{ id: payableId }] = await rows('SELECT id FROM payables WHERE seller_order_id=$1', id);
        await recordPayoutSignal(c, scope, { kind: 'unavailable', payableId, reference: randomUUID(), observedAt: clock(), amountMinor: 0 });
        await review();
      });
      expect(await rows('SELECT 1 FROM payout_batches')).toEqual([]);
    });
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
