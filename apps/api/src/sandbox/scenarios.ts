import { randomUUID } from 'node:crypto';
import { basketDigest } from '@sah/domain';
import { loadConfig, type Config } from '../config';
import { withTx, type Pool } from '../db/pool';
import { handoffCodeFor } from '../modules/handoff/code';
import { getAvailability } from '../modules/inventory/stock';
import { accountBalance, ACCOUNTS } from '../modules/ledger/journals';
import { settleAdmissions } from '../modules/orders/checkout';
import type { IntentView } from '../modules/orders/intents';
import { controlTotals, diffTotals } from '../ops/control-totals';
import { assertRunIdentity, ownRun, resetOwnedDatabase, type RunOwner } from '../ops/truncate';
import { FakeClock } from '../platform/clock';
import { ORDER_POLICY, PAYMENT_POLICY } from '../policy';
import { accept, api, checkoutOne, createSandbox, deliverEvent, drain, getOrderAs, placeConfirmedOrder,
  preview, releaseToMaker, setupPayment, type ApiResponse, type Sandbox } from './driver';
import { demoStart, fakeSandboxEnabled } from './offset-clock';
import { CATALOG_IDS, SANDBOX_IDS, seedWorld } from './seed';

export interface Check { id: string; title: string; pass: boolean; details: Record<string, unknown> }

const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const marketId = SANDBOX_IDS.markets.pilot;
const day = { marketId, localDate: '2026-12-07' };

class ScenarioCheckFailed extends Error {}

function verify(condition: unknown, expectation: string): asserts condition {
  if (!condition) throw new ScenarioCheckFailed(expectation);
}

function response<T>(result: ApiResponse<T>, status: number, step: string): T {
  verify(result.status === status && result.body !== undefined, `${step} HTTP ${result.status}, expected ${status}`);
  return result.body;
}

async function stock(sb: Sandbox) {
  return getAvailability(sb.deps.pool, C.listings.brownies);
}

async function paymentObject(pool: Pool, orderId: string, attemptNo = 1): Promise<string> {
  const { rows: [attempt] } = await pool.query<{ objectId: string | null }>(
    'SELECT provider_object_id AS "objectId" FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = $2',
    [orderId, attemptNo],
  );
  verify(attempt?.objectId, 'Expected a verified provider object for the payment attempt');
  return attempt.objectId;
}

async function journalCount(pool: Pool, kind: string): Promise<number> {
  return (await pool.query<{ n: number }>('SELECT count(*) AS n FROM journals WHERE kind = $1', [kind])).rows[0].n;
}

async function saleCount(pool: Pool): Promise<number> {
  return (await pool.query<{ n: number }>("SELECT count(*) AS n FROM stock_movements WHERE kind = 'sale_commit'")).rows[0].n;
}

async function checkoutBrownies(sb: Sandbox, personId: string): Promise<string> {
  const order = response(await checkoutOne(sb, personId, brownies), 201, 'Stock checkout').orders[0];
  verify(order?.sellerOrderId, 'Expected the registered seller order');
  return order.sellerOrderId;
}

async function signedCaptureReplay(sb: Sandbox) {
  const { pool } = sb.deps;
  const orderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
  const order = response(await getOrderAs(sb, P.buyer1, orderId), 200, 'Customer receipt');
  const providerObjectId = await paymentObject(pool, orderId);
  const before = await controlTotals(pool);
  const deliveries = [];
  for (let copy = 0; copy < 10; copy++) {
    deliveries.push(await deliverEvent(sb, 'charge.updated', providerObjectId, 'evt_s1_duplicate'));
  }
  await drain(sb);
  const statement = response(await api(sb, P.makerA, 'GET', '/v1/maker/statement'), 200, 'Maker statement');
  const line = statement.lines.find((item: { orderId?: string; sellerOrderId?: string }) =>
    (item.orderId ?? item.sellerOrderId) === orderId);
  const captures = await journalCount(pool, 'capture');
  const stockCommits = await saleCount(pool);
  verify(order.totals.totalMinor === 2120 && order.paymentStatus === 'succeeded'
    && line?.makerPayableMinor === 1680 && line.commissionMinor === 320 && before.payablesByStatus.pending === 1680,
  'Receipt, capture and maker statement did not agree');
  verify(deliveries.every(({ status, body }, index) => status === 200 && body.duplicate === (index > 0))
    && diffTotals(before, await controlTotals(pool)).length === 0 && captures === 1 && stockCommits === 1,
  'Signed event replay changed the financial or stock outcome');
  return { chargedMinor: 2120, payableMinor: 1680, captures, stockCommits, signedDeliveries: deliveries.length };
}

async function lastTray(sb: Sandbox) {
  const { pool } = sb.deps;
  const buyers = Array.from({ length: 100 }, () => randomUUID());
  await pool.query(
    `INSERT INTO persons (id, display_name, email)
     SELECT buyer, 'Scenario buyer ' || n, 'scenario-buyer-' || n || '@example.test'
     FROM unnest($1::uuid[]) WITH ORDINALITY AS fixture(buyer, n)`, [buyers],
  );
  const sellers = [{ makerId: brownies.makerId, lines: [{ listingVersionId: brownies.listingVersionId, quantity: 1 }] }];
  for (const buyer of buyers) await setupPayment(sb, buyer);
  // Obtain each buyer's own offer before any stock claim. Each submit still runs admission and stock locking.
  const intents = await Promise.all(buyers.map(async buyer => {
    const { offers, unavailable } = response(await preview(sb, buyer, { sellers }), 200, 'Last tray preview');
    verify(offers.length === 1 && unavailable.length === 0 && offers[0].totalMinor === 2120,
      'Every competing buyer needs the same available tray quote');
    return { buyer, clientIntentId: randomUUID(), offers, digest: basketDigest(offers) };
  }));
  const submits = await Promise.all(intents.map(({ buyer, clientIntentId, offers, digest }) => api(sb, buyer, 'POST', '/v1/checkouts', {
    marketId, clientIntentId, basketDigest: digest,
    offers: offers.map(({ offerId, digest: terms }: { offerId: string; digest: string }) => ({ offerId, digest: terms })),
  })));
  verify(submits.every(({ status, headers }) => [201, 202, 409].includes(status) && typeof headers.location === 'string'),
    'Every submit must return a durable checkout receipt');
  await settleAdmissions();
  sb.clock.advance(ORDER_POLICY.admitBackstopMs);
  await drain(sb, { fenced: true });
  const views = await Promise.all(intents.map(async intent => ({ buyer: intent.buyer,
    view: response(await api<IntentView>(sb, intent.buyer, 'GET', `/v1/checkout-intents/${intent.clientIntentId}`),
      200, 'Last tray receipt'),
  })));
  const settled = views.filter(({ view }) => view.status === 'complete').length;
  const winners = views.flatMap(({ buyer, view }) => view.orders.map(order => ({ buyer, order })));
  const hold = await stock(sb);
  verify(settled === buyers.length && winners.length === 1 && hold.onHand === 1 && hold.held === 1 && hold.available === 0,
    'The 100 admitted or rejected intents did not yield exactly one hold');
  const [winner] = winners;
  sb.clock.set(winner.order.bufferEndsAt);
  await drain(sb, { fenced: true });
  response(await accept(sb, P.makerA, winner.order.sellerOrderId), 202, 'Winning maker acceptance');
  await drain(sb);
  const confirmed = response(await getOrderAs(sb, winner.buyer, winner.order.sellerOrderId), 200, 'Winner receipt');
  const final = await stock(sb);
  const stockCommits = await saleCount(pool);
  verify(confirmed.status === 'confirmed' && confirmed.paymentStatus === 'succeeded'
    && final.onHand === 0 && final.held === 0 && final.available === 0
    && stockCommits === 1 && await journalCount(pool, 'capture') === 1,
  'The winning order did not make exactly one verified sale and capture');
  return { buyers: new Set(buyers).size, submitted: submits.length, settled, heldOrders: winners.length,
    processingReceipts: submits.filter(({ status }) => status === 202).length, stockCommits,
    finalOnHand: final.onHand, finalHeld: final.held };
}

async function cancelAndRelease(sb: Sandbox) {
  const first = await checkoutBrownies(sb, P.buyer1);
  sb.clock.advance(ORDER_POLICY.bufferMs - 1_000);
  await drain(sb, { fenced: true });
  const holding = response(await getOrderAs(sb, P.buyer1, first), 200, 'Free-cancel interval');
  verify((await getOrderAs(sb, P.makerA, first)).status === 404 && holding.nextActions.includes('cancel'),
    'The first order must stay private to the buyer and freely cancelable at 4:59');
  const canceled = response(await api(sb, P.buyer1, 'POST', `/v1/orders/${first}/cancel`, { expectedVersion: holding.version }),
    200, 'Free cancellation');
  verify(canceled.status === 'canceled' && (await stock(sb)).available === 1 && sb.fake.calls.createCharge.length === 0,
    'Free cancellation must release the tray without charging');
  const second = await checkoutBrownies(sb, P.buyer2);
  verify(first !== second, 'The release demonstration needs a fresh order');
  sb.clock.advance(ORDER_POLICY.bufferMs - 1_000);
  await drain(sb, { fenced: true });
  verify((await getOrderAs(sb, P.makerA, second)).status === 404, 'Fresh request became visible before 5:00');
  sb.clock.advance(1_000);
  await drain(sb, { fenced: true });
  const visible = response(await getOrderAs(sb, P.makerA, second), 200, 'Fresh release at 5:00');
  verify(visible.status === 'maker_pending' && Date.parse(visible.deadlines.responseDeadlineAt) - +sb.clock.now() === ORDER_POLICY.readyManualResponseMs,
    'Fresh request must release once with a full new maker window');
  verify((await getOrderAs(sb, P.makerA, first)).status === 404, 'The canceled request reached the maker');
  return { canceledAtSeconds: 299, freshReleaseAtSeconds: 300, chargedOrders: sb.fake.chargeCount() };
}

async function lateRetryRefund(sb: Sandbox) {
  sb.fake.scriptCharges('fail', 'processing');
  const orderId = await checkoutBrownies(sb, P.buyer1);
  await releaseToMaker(sb);
  response(await accept(sb, P.makerA, orderId), 202, 'Initial payment acceptance');
  await drain(sb);
  const attempted = response(await getOrderAs(sb, P.buyer1, orderId), 200, 'Verified definite failure');
  const deadline = attempted.deadlines.retryDeadlineAt;
  verify(attempted.paymentStatus === 'definite_failure' && typeof deadline === 'string'
    && Date.parse(deadline) - +sb.clock.now() === PAYMENT_POLICY.retryWindowMs && attempted.nextActions.includes('retry_payment'),
  'A definite failure must open its separate five-minute retry window');
  response(await api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/payment-retry`, {}), 202, 'Linked retry');
  await drain(sb);
  const providerObjectId = await paymentObject(sb.deps.pool, orderId, 2);
  sb.clock.set(deadline);
  await drain(sb, { fenced: true });
  verify((await stock(sb)).available === 1, 'The retry cutoff must release the original hold');
  sb.fake.settleCharge(providerObjectId, 'succeeded');
  const delivered = await deliverEvent(sb, 'charge.updated', providerObjectId, 'evt_s4_late');
  await drain(sb);
  const replay = await deliverEvent(sb, 'charge.updated', providerObjectId, 'evt_s4_late');
  await drain(sb);
  verify(delivered.status === 200 && delivered.body.duplicate === false
    && replay.status === 200 && replay.body.duplicate === true, 'Signed late event must be verified and deduplicated');
  const result = response(await getOrderAs(sb, P.buyer1, orderId), 200, 'Late retry receipt');
  const [refund] = result.payment.refunds;
  verify(result.status === 'canceled' && result.cancelReason === 'payment_retry_expired' && result.payment.refunds.length === 1
    && refund.amountMinor === 2120 && refund.status === 'settled' && sb.fake.calls.createRefund.length === 1
    && await journalCount(sb.deps.pool, 'capture_to_return') === 1 && await saleCount(sb.deps.pool) === 0,
  'The verified late capture must return once without committing stock');
  return { retryWindowSeconds: PAYMENT_POLICY.retryWindowMs / 1000, refunds: result.payment.refunds.length, refundedMinor: 2120 };
}

async function pickup(sb: Sandbox) {
  const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
  const handoff = `/v1/orders/${id}/handoffs/code`;
  const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
  const wrong = await api(sb, P.makerA, 'POST', handoff, { code: code === '000000' ? '111111' : '000000' });
  verify(wrong.status === 422 && (await controlTotals(sb.deps.pool)).payablesByStatus.pending === 1680,
    'An incorrect code must leave the payable pending');
  response(await api(sb, P.makerA, 'POST', handoff, { code }, { idempotencyKey: 'scenario-handoff-code' }), 200, 'Verified pickup');
  const replay = await api(sb, P.makerA, 'POST', handoff, { code }, { idempotencyKey: 'scenario-handoff-code' });
  const totals = await controlTotals(sb.deps.pool);
  const { rows: [payable] } = await sb.deps.pool.query<{ eligible: Date; earned: Date }>(
    'SELECT eligible_at AS eligible, earned_at AS earned FROM payables WHERE seller_order_id = $1', [id],
  );
  verify(replay.status === 200 && replay.headers['idempotent-replayed'] === 'true' && totals.payablesByStatus.earned === 1680
    && +payable.eligible - +payable.earned === 48 * 60 * 60_000,
  'Verified pickup must earn the original payable once with a 48-hour eligibility window');
  return { wrongCodeStatus: wrong.status, earnedMinor: 1680, eligibilityHours: 48 };
}

async function makerCancellation(sb: Sandbox) {
  const pool = sb.deps.pool;
  const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
  const maker = response(await getOrderAs(sb, P.makerA, id), 200, 'Maker order');
  response(await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`,
    { expectedVersion: maker.version, reason: 'Synthetic oven failure', disposition: 'waste' }), 200, 'Maker cancellation');
  await drain(sb);
  const customer = response(await getOrderAs(sb, P.buyer1, id), 200, 'Maker-cancel refund');
  const [refund] = customer.payment.refunds;
  verify(customer.status === 'canceled' && customer.payment.refunds.length === 1 && refund.amountMinor === 2120
    && refund.status === 'settled' && await accountBalance(pool, ACCOUNTS.commissionRevenue) === 0
    && (await controlTotals(pool)).payablesByStatus.reversed === 1680,
  'Maker cancellation must return the full charge and reverse the payable and commission');
  const cost = await accountBalance(pool, ACCOUNTS.makerPayable, C.makers.a);
  verify(cost === 91, 'Maker cancellation must leave only the actual processor fee');
  return { makerCancelRefundMinor: 2120, processorCostMinor: cost };
}

async function owedAndGoodwill(sb: Sandbox) {
  const pool = sb.deps.pool;
  const draft = response(await api(sb, P.makerA, 'POST', '/v1/listings', {
    title: 'Synthetic mini tray', description: 'Fixture for one whole missing line', priceMinor: 1132,
    portion: 'One tray', ingredients: ['flour'], allergensDeclared: ['wheat'], crossContact: [],
    allergenInfoComplete: true, storage: 'Synthetic listing storage',
  }), 201, 'Owed remedy fixture listing');
  const listed = response(await api(sb, P.makerA, 'POST', `/v1/listings/${draft.listingId}/publish`, {}),
    200, 'Published remedy listing');
  response(await api(sb, P.makerA, 'POST', `/v1/listings/${draft.listingId}/stock`, { quantity: 1, reason: 'Synthetic batch' }),
    200, 'Remedy fixture stock');
  const orderId = await placeConfirmedOrder(sb, P.buyer1, { ...brownies, listingVersionId: listed.versionId, expectedTotalMinor: 1200 });
  response(await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`,
    { code: handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId) }), 200, 'Remedy fixture pickup');
  const order = response(await getOrderAs(sb, P.buyer1, orderId), 200, 'Remedy order line');
  const owed = response(await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId: order.items[0].lineId }),
    200, 'Objective owed refund');
  const proposal = response(await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
    { orderId, amountMinor: 500, reason: 'Synthetic goodwill' }), 201, 'Goodwill proposal');
  const decide = (staff: string) => api(sb, staff, 'POST', `/v1/ops/approvals/${proposal.requestId}/decisions`,
    { termsHash: proposal.termsHash, decision: 'approve' });
  verify(owed.amountMinor === 1200 && proposal.aggregateMinor === 1700 && (await decide(P.support)).status === 403,
    'A $12 owed remedy must proceed and lift the $5 goodwill to supervisor approval');
  verify(response(await decide(P.founderB), 200, 'Supervisor decision').status === 'approved',
    'The $17 combined amount needs the supervisor decision');
  await drain(sb);
  const totals = await controlTotals(pool);
  verify(totals.refundsByStatus.settled === 1200 && sb.fake.calls.createRefund.length === 1
    && await accountBalance(pool, ACCOUNTS.customerCredit, P.buyer1) === -500 && await journalCount(pool, 'goodwill_credit') === 1
    && await journalCount(pool, 'missing_item_refund') === 1,
  'Owed cash and platform goodwill must be booked separately exactly once');
  return { owedRefundMinor: 1200, goodwillMinor: 500, approvalAggregateMinor: 1700 };
}

async function reconcileFee(sb: Sandbox) {
  await placeConfirmedOrder(sb, P.buyer1, brownies);
  const pool = sb.deps.pool;
  const [reported] = await sb.fake.listTransactions({ from: new Date('2026-12-07T05:00:00Z'), to: new Date('2026-12-08T05:00:00Z') });
  verify(reported?.kind === 'charge' && reported.feeMinor === 91, 'Expected the captured transaction with a 91-cent fee');
  sb.fake.setFee(reported.transactionId, 92);
  const run = async () => response(await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', day), 200, 'Reconciliation run');
  const first = await run();
  const [exception] = first.openExceptions;
  verify(first.timeZone === 'America/New_York' && first.rangeFrom === '2026-12-07T05:00:00.000Z'
    && first.rangeTo === '2026-12-08T05:00:00.000Z', 'Reconciliation must use the market-local business day');
  verify(first.openExceptions.length === 1 && exception.kind === 'net_mismatch' && exception.ownerId === P.founderA
    && exception.expectedMinor - exception.actualMinor === 1, 'The coherent one-cent difference must open a Finance-owned exception');
  const prior = await controlTotals(pool);
  const replay = await run();
  verify(replay.importedNew === 0 && replay.openExceptions[0]?.id === exception.id
    && diffTotals(prior, await controlTotals(pool)).length === 0, 'An identical report must retain the same exception without posting');
  response(await api(sb, P.founderA, 'POST', `/v1/ops/reconciliation/exceptions/${exception.id}/explain`,
    { explanation: 'Verified one-cent provider fee difference', feeCorrectionMinor: 1 }), 200, 'Finance correction');
  const final = await run();
  verify(final.matched === 1 && final.openExceptions.length === 0 && await accountBalance(pool, ACCOUNTS.processingExpense) === 92
    && await journalCount(pool, 'reconciliation_correction') === 1, 'Finance must reconcile the one-cent difference once');
  return { differenceMinor: 1, finalFeeMinor: 92, openExceptions: final.openExceptions.length };
}

export async function runScenarios(pool: Pool, opts: { config?: Config; owner?: RunOwner } = {}): Promise<Check[]> {
  const config = opts.config ?? loadConfig();
  if (!fakeSandboxEnabled(config)) throw new Error('Founder scenarios require an unfenced fake sandbox');
  const owner = opts.owner ?? ownRun();
  await assertRunIdentity(pool, owner);
  async function world(run: (sb: Sandbox) => Promise<Record<string, unknown>>) {
    await resetOwnedDatabase(pool, owner);
    await withTx(pool, seedWorld);
    const sb = await createSandbox({ pool, config, clock: new FakeClock(demoStart) });
    try {
      await setupPayment(sb, P.buyer1);
      await setupPayment(sb, P.buyer2);
      return await run(sb);
    } finally {
      await sb.app.close();
    }
  }
  const checks: Check[] = [];
  async function record(id: string, title: string, run: () => Promise<Record<string, unknown>>) {
    try { checks.push({ id, title, pass: true, details: await run() }); }
    catch (error) {
      // Route payloads and raw exceptions can contain synthetic provider IDs or configuration values.
      checks.push({ id, title, pass: false,
        details: { failure: error instanceof ScenarioCheckFailed ? error.message : 'Unexpected scenario error' } });
    }
  }
  await record('S1', 'Pickup charge, maker payable and signed event replay', () => world(signedCaptureReplay));
  for (let trial = 1; trial <= 3; trial++) {
    await record(`S2.${trial}`, '100 distinct buyers compete for one tray', () => world(lastTray));
  }
  await record('S3', 'Free cancellation at 4:59 and a fresh release at 5:00', () => world(cancelAndRelease));
  await record('S4', 'Separate retry window and one verified late-capture refund', () => world(lateRetryRefund));
  await record('S5', 'Pickup proof earns one payable', () => world(pickup));
  await record('S6', 'Maker cancellation, owed cash and separately approved goodwill', async () => ({
    ...await world(makerCancellation), ...await world(owedAndGoodwill),
  }));
  await record('S7', 'Reconciliation retains and resolves a one-cent difference', () => world(reconcileFee));
  return checks;
}

const acceptanceSources: Record<string, { checks: string[]; otherEvidence: string }> = {
  A01: { checks: [], otherEvidence: 'Checkout concurrency, lost-reply recovery and client receipts' },
  A02: { checks: [], otherEvidence: 'Payment cancellation before and during dispatch, plus client pending states' },
  A03: { checks: ['S4'], otherEvidence: 'Payment deadline races and integrated review' },
  A04: { checks: [], otherEvidence: 'Bank verification and decline on both clients with founder Stripe test evidence' },
  A05: { checks: ['S6'], otherEvidence: 'Fee revision and verified failed-refund retry evidence' },
  A06: { checks: ['S6'], otherEvidence: 'Distinct staff, scoped grants and revision/approval integration' },
  A07: { checks: [], otherEvidence: 'Two-maker basket journeys on mobile and web' },
  A08: { checks: ['S1', 'S6'], otherEvidence: 'Complete staff money trail and founder Stripe test record' },
  A09: { checks: ['S2.1', 'S2.2', 'S2.3', 'S3'], otherEvidence: 'Two-phone demo and integrated inventory review' },
  A10: { checks: ['S5'], otherEvidence: 'Integrated pickup and assistive-technology evidence on both clients' },
  A11: { checks: [], otherEvidence: 'Lease test, fenced restore and seeded founder rehearsal' },
  A12: { checks: ['S7'], otherEvidence: 'Late reports, local-day boundaries and reviewed integrated reconciliation' },
};

export function acceptanceSummary(checks: Check[]) {
  return Object.entries(acceptanceSources).map(([id, source]) => {
    const scenarioChecks = checks.filter(check => source.checks.includes(check.id)).map(({ id, pass }) => ({ id, pass }));
    return { id, scenarioChecks, otherEvidence: source.otherEvidence,
      status: scenarioChecks.some(({ pass }) => !pass) ? 'fail' as const : 'pending' as const };
  });
}
