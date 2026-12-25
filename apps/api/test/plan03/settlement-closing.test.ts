import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { sources } from '../../src/modules/ledger/payouts/eligibility';
import { applyChargeSnapshot, chargeRequestFor, getAttempt, mayBlockKey, transmitAndApply } from '../../src/modules/payments/attempts';
import { ProviderReplayUnavailableError, ProviderUnavailableError } from '../../src/modules/payments/provider';
import { accept, api, checkoutOne, deliverEvent, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-FIX-7 · An extra payment of an agreed change that was marked as sent, never reached the bank, and may not be sent again.
// The worker then uses up its key at the bank with a payment that cannot charge ("block"), cancels that one, and ends the change.
// Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
type Row = Record<string, any>;

describe('P03-FIX-7 an extra payment that never reached the bank', () => {
  let sb: Sandbox;
  let db: Pool;

  const call = (person: string, method: 'GET' | 'POST', url: string, body?: unknown) => api(sb, person, method, url, body);
  async function expectStatus(result: ReturnType<typeof call>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const later = async (ms: number) => { sb.clock.advance(ms); await drain(sb); };
  const topup = async (revision: Row) => (await rows(`SELECT a.* FROM payment_attempts a JOIN revision_settlements s ON s.id = a.revision_settlement_id
    WHERE s.revision_id = $1`, revision.revisionId))[0];

  const order = () => placeConfirmedOrder(sb, P.buyer1, {
    makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908, quantity: 1 });
  /** One more box, agreed by both. No worker has run. */
  async function agreed(orderId: string): Promise<Row> {
    const { changeId } = await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/changes`, { expectedVersion: 1, note: 'Synthetic change' }), 201);
    const revision = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/revisions`, { expectedVersion: 1, changeId, deltaMinor: 1908,
      lines: [{ listingVersionId: C.versions.maamoul, quantity: 2, unitPriceMinor: 1800 }] }), 201);
    for (const person of [P.makerA, P.buyer1]) {
      await expectStatus(call(person, 'POST', `/v1/orders/${orderId}/revisions/${revision.revisionId}/votes`, { expectedVersion: revision.version, decision: 'approve' }), 200);
    }
    return revision;
  }
  /** The worker saves that it sends the payment, and the request is lost before the bank sees it. The bank knows nothing about it. */
  async function lostOnTheWay(revision: Row) {
    const lost = vi.spyOn(sb.fake, 'createCharge').mockImplementationOnce(async () => { throw new ProviderUnavailableError('synthetic: connection lost'); });
    try { await drain(sb); } finally { lost.mockRestore(); }
    expect(await topup(revision)).toMatchObject({ status: 'unknown', dispatched_at: expect.any(Date), provider_object_id: null });
  }
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }), 200);
    await drain(sb);
  }
  /** Until every job about the payment has finished or given up. */
  async function untilNothingRuns(revision: Row) {
    const { id } = await topup(revision);
    for (let i = 0; i < 40; i++) {
      await later(MIN);
      const open = await rows(`SELECT 1 FROM jobs WHERE status NOT IN ('done', 'dead') AND (payload->>'attemptId' = $1
        OR payload->>'settlementId' = (SELECT revision_settlement_id::text FROM payment_attempts WHERE id = $1::uuid))`, id);
      if (!open.length) return;
    }
    throw new Error('jobs about the payment are still open');
  }
  async function now(orderId: string, revision: Row) {
    const scope = { makerId: C.makers.a, marketId: MARKET, currency: 'USD' };
    const { payables } = await withTx(db, (tx) => sources(tx, scope, [orderId], sb.clock.now(), sb.clock.now()));
    return {
      change: (await rows('SELECT state FROM order_revisions WHERE id = $1', revision.revisionId))[0].state,
      payment: (await topup(revision)).status,
      extraBox: (await rows('SELECT state FROM revision_holds WHERE revision_id = $1', revision.revisionId)).map((hold) => hold.state),
      stockHeld: (await rows('SELECT held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0].held,
      payout: { earned: payables[0].status, held: payables[0].exception },
    };
  }

  const setMaker = (status: string) => db.query('UPDATE makers SET status = $2 WHERE id = $1', [C.makers.a, status]);
  /** Every reason why the same payment may not be sent again. */
  const REASONS: [string, (orderId: string) => Promise<unknown>][] = [
    ['the maker is suspended until the 5 minutes are over', async () => {
      await setMaker('restricted');
      try { for (let i = 0; i < 11; i++) await later(30 * SEC); } finally { await setMaker('active'); }
    }],
    ['nobody is restricted, and no worker runs until the 5 minutes are over', async () => { await later(6 * MIN); }],
    ['nobody is restricted, and the bank cannot be reached until the 5 minutes are over', async () => {
      const down = async () => { throw new ProviderUnavailableError('synthetic: bank unreachable'); };
      const spies = [vi.spyOn(sb.fake, 'createCharge').mockImplementation(down), vi.spyOn(sb.fake, 'reconcilePayment').mockResolvedValue({ status: 'uncertain' })];
      try { for (let i = 0; i < 11; i++) await later(30 * SEC); } finally { for (const spy of spies) spy.mockRestore(); }
    }],
    ['nobody is restricted, and the order is handed over at once', async (orderId) => { await handOver(orderId); }],
  ];

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 50, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(31 * MIN); }); // past the duplicate-basket window of the case before

  afterEach(() => { vi.restoreAllMocks(); });

  /** An agreed change whose extra payment was marked as sent and is unknown to the bank. */
  async function stuck() {
    const orderId = await order();
    const { held } = (await rows('SELECT held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0];
    const revision = await agreed(orderId);
    const charged = sb.fake.chargeCount();
    await lostOnTheWay(revision);
    return { orderId, revision, held, charged, attempt: await getAttempt(db, (await topup(revision)).id) };
  }
  type Case = Awaited<ReturnType<typeof stuck>>;
  const events = (revision: Row, ...kinds: string[]) => rows(`SELECT reason FROM audit_events WHERE action = ANY($2) AND subject_id = $1 ORDER BY at, id`, revision.revisionId, kinds)
    .then((found) => found.map(({ reason }) => reason));
  const alerts = (revision: Row) => events(revision, 'order.change_settlement_review');
  const reviewJob = async (attemptId: string) => (await rows(`SELECT status, attempts FROM jobs WHERE operation_key = $1`, `revision.review:${attemptId}`))[0];
  const exceptions = async (orderId: string) => (await rows('SELECT reason FROM payment_reconciliation_exceptions WHERE seller_order_id = $1 OR seller_order_id IS NULL', orderId)).map(({ reason }) => reason);
  const found = (attemptId: string) => sb.fake.reconcilePayment({ provider: 'fake', account: sb.fake.account, environment: 'test', attemptId });
  /** Closed: nothing was charged, nothing is held, both were told once, and the original request can never charge again. */
  async function expectClosed({ orderId, revision, held, charged, attempt }: Case) {
    const state = await now(orderId, revision);
    expect(state).toMatchObject({ change: 'failed', payment: 'definite_failure', extraBox: ['released'], stockHeld: held });
    expect(await rows(`SELECT count(*)::int AS n, count(DISTINCT recipient_id)::int AS people FROM notifications WHERE kind = 'order.change_failed' AND payload->>'revisionId' = $1`, revision.revisionId))
      .toEqual([{ n: 2, people: 2 }]);
    expect(await rows('SELECT 1 FROM refund_reservations WHERE seller_order_id = $1', orderId)).toEqual([]);
    expect(await exceptions(orderId)).toEqual([]);
    // The number of the blocking payment is in the audit record once, and not on the attempt.
    const used = await found(attempt.id);
    expect((await rows(`SELECT after FROM audit_events WHERE action = 'order.change_payment_blocked' AND subject_id = $1`, attempt.id)).map(({ after }) => after))
      .toEqual([{ orderId, providerObjectId: used.status === 'found' && used.payment.objectId, operationKey: attempt.operationKey }]);
    expect((await topup(revision)).provider_object_id).toBeNull();
    await expect(sb.fake.createCharge(chargeRequestFor(attempt))).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    expect(sb.fake.chargeCount()).toBe(charged);
    expect(await found(attempt.id)).toMatchObject({ status: 'found', payment: { status: 'canceled', block: true } });
  }
  /** The payment and the settlement of the change. */
  const settled = async (revision: Row) => [(await topup(revision)).status, (await rows('SELECT state FROM revision_settlements WHERE revision_id = $1', revision.revisionId))[0].state];
  const expectOpen = async ({ orderId, revision, charged }: Case) => {
    expect(await now(orderId, revision)).toMatchObject({ change: 'settling', payment: 'unknown', extraBox: ['held'] });
    expect(sb.fake.chargeCount()).toBe(charged);
  };

  it.each(REASONS)('does not stay open for good when %s', async (_why, forbid) => {
    const c = await stuck();
    await forbid(c.orderId);
    if ((await rows('SELECT status FROM seller_orders WHERE id = $1', c.orderId))[0].status !== 'completed') await handOver(c.orderId);
    await untilNothingRuns(c.revision);
    await later(72 * HOUR); // past the payout wait

    await expectClosed(c);
    expect((await now(c.orderId, c.revision)).payout).toEqual({ earned: 'earned', held: false });
    expect(await rows(`SELECT status, count(*)::int AS n FROM jobs WHERE kind = 'payment.reconcile' AND payload->>'attemptId' = $1 GROUP BY 1`, c.attempt.id)).toEqual([{ status: 'done', n: 1 }]);
    expect(await alerts(c.revision)).toEqual([]); // nothing is left for a person
  });

  it('never blocks while the payment may still be sent, on both sides of the 5 minutes', async () => {
    const block = vi.spyOn(sb.fake, 'blockCharge');
    // As at Stripe, a repeat of a request that the bank has never seen is a new payment.
    vi.spyOn(sb.fake, 'replayCreate').mockImplementation((request) => sb.fake.createCharge(request));
    /** The worker looks at 0:59, 1:29 and so on until 4:29, all during the suspension. */
    const suspended = async () => { await setMaker('restricted'); await later(59 * SEC); for (let i = 0; i < 7; i++) await later(30 * SEC); };
    try {
      // Lifted in time: at 4:59 the same payment is sent and applied, exactly once.
      const intime = await stuck();
      await suspended();
      await setMaker('active');
      await later(30 * SEC);
      expect(await settled(intime.revision)).toEqual(['succeeded', 'succeeded']);
      expect([sb.fake.chargeCount(), block.mock.calls.length]).toEqual([intime.charged + 1, 0]);

      // Still suspended at 4:59, and lifted at 5:00, when it is too late: closed.
      sb.clock.advance(31 * MIN);
      const late = await stuck();
      await suspended();
      await later(30 * SEC);
      expect(block).not.toHaveBeenCalled();
      await expectOpen(late);
      await setMaker('active');
      await later(SEC);
      expect(block).toHaveBeenCalledTimes(1);
      await expectClosed(late);
      await untilNothingRuns(late.revision);
      expect(block).toHaveBeenCalledTimes(1);
    } finally { await setMaker('active'); }
  });

  it('closes nothing without a clear answer, tells Finance once, and still closes by itself after a long outage', async () => {
    const c = await stuck();
    const down = [vi.spyOn(sb.fake, 'blockCharge').mockResolvedValue(null), vi.spyOn(sb.fake, 'reconcilePayment').mockResolvedValue({ status: 'uncertain' })];
    for (let i = 0; i < 20; i++) await later(MIN);
    for (let i = 0; i < 3; i++) await later(HOUR);
    expect(down[0].mock.calls.length).toBeGreaterThan(3);
    await expectOpen(c);
    expect(await alerts(c.revision)).toEqual(['outcome_unknown']);
    for (const spy of down) spy.mockRestore();
    await later(HOUR);
    await expectClosed(c);
    expect([await alerts(c.revision), (await reviewJob(c.attempt.id)).status]).toEqual([['outcome_unknown'], 'done']);
  });

  it('stops trying before the bank may forget the key, also when a lookup is slow', async () => {
    const c = await stuck();
    const block = vi.spyOn(sb.fake, 'blockCharge').mockResolvedValue(null);
    for (let i = 0; i < 20; i++) await later(MIN);
    for (let i = 0; i < 22; i++) await later(HOUR);
    const calls = block.mock.calls.length;
    block.mockRestore();
    const [job] = await rows('SELECT status, attempts, max_attempts FROM jobs WHERE operation_key = $1', `revision.review:${c.attempt.id}`);
    expect(job.status).toBe('done');
    expect(job.attempts).toBeLessThanOrEqual(job.max_attempts);
    expect(calls).toBeGreaterThan(20);

    // In time when the worker starts, too late when the lookup answers: counted from the first sending, right before the request.
    const edge = c.attempt.dispatchedAt!.getTime() + sb.fake.createReplayWindowMs - 10 * MIN;
    sb.clock.advance(edge - 1 - sb.clock.now().getTime());
    const again = vi.spyOn(sb.fake, 'blockCharge');
    vi.spyOn(sb.fake, 'reconcilePayment').mockImplementationOnce(async () => { sb.clock.advance(1); return { status: 'uncertain' }; });
    expect(await transmitAndApply(sb.deps, await getAttempt(db, c.attempt.id))).toBe('unknown');
    expect(again).not.toHaveBeenCalled();
    await expectOpen(c);
    expect(await alerts(c.revision)).toEqual(['outcome_unknown']);
  });

  it('counts from the first sending and only for an extra payment without a known object', () => {
    const at = new Date('2027-01-04T15:00:00.000Z');
    const sent = { revisionSettlementId: 'x', providerObjectId: null, dispatchedAt: at, replayWindowMs: 24 * HOUR };
    const may = (change: Partial<{ [K in keyof typeof sent]: unknown }>, ms: number, window = 23 * HOUR) => mayBlockKey({ ...sent, ...change } as typeof sent, window, new Date(at.getTime() + ms));
    expect([may({}, 0), may({}, 22 * HOUR + 50 * MIN - 1), may({}, 22 * HOUR + 50 * MIN), may({}, -1)]).toEqual([true, true, false, false]);
    expect([may({ replayWindowMs: HOUR }, 50 * MIN - 1), may({ replayWindowMs: HOUR }, 50 * MIN), may({}, 0, 0), may({ replayWindowMs: null }, 0)]).toEqual([true, false, false, false]);
    expect([may({ revisionSettlementId: null }, 0), may({ providerObjectId: 'pi_x' }, 0), may({ dispatchedAt: null }, 0)]).toEqual([false, false, false]);
  });

  it.each<[string, () => void]>([
    ['the answer to the block is lost', () => sb.fake.scriptBlocks('lost_response')],
    ['the cancellation is not confirmed', () => sb.fake.scriptCancellations('uncertain')],
    ['the answer to the cancellation is lost', () => sb.fake.scriptCancellations('lost_response')],
    ['the worker stops right after the block', () => { vi.spyOn(sb.fake, 'cancelPayment').mockImplementationOnce(async () => { throw new ProviderUnavailableError('synthetic: worker stopped'); }); }],
  ])('finishes a block that was left behind when %s', async (_why, interrupt) => {
    const c = await stuck();
    const block = vi.spyOn(sb.fake, 'blockCharge');
    interrupt();
    await untilNothingRuns(c.revision);
    expect(block).toHaveBeenCalledTimes(1); // the first one was found and cancelled, not made again
    await expectClosed(c);
    expect(await alerts(c.revision)).toEqual([]);
  });

  it('leaves the change open when the original did arrive, and applies what the bank then shows', async () => {
    const c = await stuck();
    const block = vi.spyOn(sb.fake, 'blockCharge');
    // The original arrives between the lookup and the block.
    vi.spyOn(sb.fake, 'reconcilePayment').mockImplementationOnce(async () => {
      await sb.fake.createCharge(chargeRequestFor(c.attempt));
      return { status: 'uncertain' };
    });
    sb.clock.advance(6 * MIN);
    expect(await transmitAndApply(sb.deps, c.attempt)).toBe('settled'); // paid under the agreed terms, as today for a success that is found late
    expect(await block.mock.results[0].value).toBeNull();
    await untilNothingRuns(c.revision);
    expect(await settled(c.revision)).toEqual(['succeeded', 'succeeded']);
    expect(sb.fake.chargeCount()).toBe(c.charged + 1);
  });

  it('refuses the request of an older worker that wakes up after the block', async () => {
    const orderId = await order();
    const { held } = (await rows('SELECT held FROM stock_items WHERE id = $1', STOCK_IDS.maamoul))[0];
    const revision = await agreed(orderId);
    const charged = sb.fake.chargeCount();
    const send = sb.fake.createCharge.bind(sb.fake);
    let answer: unknown;
    vi.spyOn(sb.fake, 'createCharge').mockImplementationOnce(async (request) => {
      sb.clock.advance(6 * MIN); // it slept with the request in hand; another worker closes the change meanwhile
      expect(await transmitAndApply(sb.deps, await getAttempt(db, (await topup(revision)).id))).toBe('failed');
      return send(request).catch((error) => { answer = error; throw error; });
    });
    await drain(sb);
    expect(answer).toBeInstanceOf(ProviderReplayUnavailableError);
    await untilNothingRuns(revision);
    await expectClosed({ orderId, revision, held, charged, attempt: await getAttempt(db, (await topup(revision)).id) });
  });

  it('is not disturbed by the bank\'s messages about the blocked payment, before, during and after', async () => {
    const c = await stuck();
    const cancel = sb.fake.cancelPayment.bind(sb.fake);
    let objectId = '';
    // During: the message about the new payment is handled between creating and cancelling it.
    vi.spyOn(sb.fake, 'cancelPayment').mockImplementationOnce(async (id) => {
      objectId = id;
      await deliverEvent(sb, 'charge.updated', id);
      await drain(sb);
      await expectOpen(c);
      const outcome = await cancel(id);
      await deliverEvent(sb, 'charge.updated', id); // before the worker has saved the cancellation
      await drain(sb);
      return outcome;
    });
    await later(6 * MIN);
    await untilNothingRuns(c.revision);
    await expectClosed(c);
    for (let i = 0; i < 2; i++) { await deliverEvent(sb, 'charge.updated', objectId); await drain(sb); }
    await expectClosed(c);
    expect(await events(c.revision, 'order.change_failed')).toEqual(['payment_window_ended']);
  });

  it('returns a real payment that arrives after the close, in full and once, and tells Finance once', async () => {
    const c = await stuck();
    await later(6 * MIN);
    await untilNothingRuns(c.revision);
    await expectClosed(c);
    const block = await found(c.attempt.id);
    if (block.status !== 'found') throw new Error('no block');

    // The bank has forgotten the key, and the original request arrives after all: a payment with another number.
    sb.clock.advance(48 * HOUR);
    sb.fake.forgetKey(c.attempt.operationKey);
    const paid = await sb.fake.createCharge(chargeRequestFor(c.attempt));
    expect(paid.objectId).not.toBe(block.payment.objectId);
    // The same message twice and a second worker, all at once; then messages about the block and the payment again.
    const [first, second] = [await deliverEvent(sb, 'charge.updated', paid.objectId, 'evt_late_a'), await deliverEvent(sb, 'charge.updated', paid.objectId, 'evt_late_a')];
    expect([first.status, second.status]).toEqual([200, 200]);
    const apply = () => withTx(db, (tx) => applyChargeSnapshot(tx, sb.deps, { attemptId: c.attempt.id, snapshot: paid }));
    expect((await Promise.all([apply(), apply()])).sort()).toEqual(['duplicate', 'refund_queued']);
    await drain(sb);
    for (const id of [block.payment.objectId, paid.objectId]) { await deliverEvent(sb, 'charge.updated', id); await drain(sb); }
    await untilNothingRuns(c.revision);

    expect(await rows('SELECT remedy_key, amount_minor, settled_at IS NOT NULL AS settled FROM refund_reservations WHERE seller_order_id = $1', c.orderId))
      .toEqual([{ remedy_key: `return-capture:${c.attempt.id}`, amount_minor: c.attempt.amountMinor, settled: true }]);
    expect(await alerts(c.revision)).toEqual(['paid_after_closing']);
    expect(await rows(`SELECT recipient_id, count(*)::int AS n FROM notifications WHERE kind = 'finance.change_settlement_review' AND payload->>'revisionId' = $1 GROUP BY 1`, c.revision.revisionId))
      .toEqual([{ recipient_id: P.founderA, n: 1 }]);
    expect(await exceptions(c.orderId)).toEqual([]);
    expect(await rows('SELECT status, provider_object_id FROM payment_attempts WHERE id = $1', c.attempt.id)).toEqual([{ status: 'succeeded', provider_object_id: paid.objectId }]);
    expect(await now(c.orderId, c.revision)).toMatchObject({ change: 'failed', extraBox: ['released'], stockHeld: c.held });
    expect(await events(c.revision, 'order.change_failed')).toEqual(['payment_window_ended']);
  });

  it('applies the real payment and not the block when a lookup finds both', async () => {
    const c = await stuck();
    sb.clock.advance(6 * MIN);
    await sb.fake.blockCharge(chargeRequestFor(c.attempt)); // left open by a worker that stopped
    sb.fake.forgetKey(c.attempt.operationKey);
    const paid = await sb.fake.createCharge(chargeRequestFor(c.attempt));
    await drain(sb);
    expect(await settled(c.revision)).toEqual(['succeeded', 'succeeded']);
    expect((await topup(c.revision)).provider_object_id).toBe(paid.objectId);
    expect(await exceptions(c.orderId)).toEqual([]);
  });

  it('is closed by the bank\'s message when no worker comes back', async () => {
    const c = await stuck();
    sb.clock.advance(6 * MIN);
    const block = (await sb.fake.blockCharge(chargeRequestFor(c.attempt)))!;
    await sb.fake.cancelPayment(block.objectId);
    await deliverEvent(sb, 'charge.updated', block.objectId);
    await untilNothingRuns(c.revision);
    await expectClosed(c);
  });

  it('is never used for the payment of an order itself', async () => {
    const block = vi.spyOn(sb.fake, 'blockCharge');
    const placed = await checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
    const orderId = placed.body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    vi.spyOn(sb.fake, 'createCharge').mockImplementation(async () => { throw new ProviderUnavailableError('synthetic: connection lost'); });
    vi.spyOn(sb.fake, 'replayCreate').mockImplementation(async () => { throw new ProviderUnavailableError('synthetic: connection lost'); });
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    for (let i = 0; i < 20; i++) await later(MIN);
    expect((await rows('SELECT status, revision_settlement_id FROM payment_attempts WHERE seller_order_id = $1', orderId))).toEqual([{ status: 'unknown', revision_settlement_id: null }]);
    expect(block).not.toHaveBeenCalled();
  });
});
