import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runRestoreDrill } from '../scripts/restore-drill';
import { withTx } from '../src/db/pool';
import { jobHandlers } from '../src/jobs/registry';
import { ACCOUNTS } from '../src/modules/ledger/journals';
import { requestRefund } from '../src/modules/payments/refunds';
import { controlTotals, diffTotals } from '../src/ops/control-totals';
import { FencedPaymentProvider } from '../src/ops/fenced-provider';
import { claimJobs, enqueueJob, runDueJobs } from '../src/platform/jobs';
import { ORDER_POLICY } from '../src/policy';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const maamoul = { ...brownies, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
const queues = '/v1/ops/health/queues';

describe('resilience with owned PostgreSQL', () => {
  let sb: Sandbox | undefined;

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: new Date(Date.now() - 20 * 60_000).toISOString() }));
    await setupPayment(sb, P.buyer1);
  });

  afterEach(async () => {
    await sb?.app.close();
    sb = undefined;
  });

  async function accepted(sandbox: Sandbox, item: Parameters<typeof checkoutOne>[2] = brownies) {
    const checkout = await checkoutOne(sandbox, P.buyer1, item);
    expect(checkout.status).toBe(201);
    const orderId: string = checkout.body.orders[0].sellerOrderId;
    await releaseToMaker(sandbox);
    expect((await accept(sandbox, P.makerA, orderId)).status).toBe(202);
    return orderId;
  }

  async function attempt(sandbox: Sandbox, orderId: string) {
    const { rows: [row] } = await sandbox.deps.pool.query<{ id: string; objectId: string }>(
      'SELECT id, provider_object_id AS "objectId" FROM payment_attempts WHERE seller_order_id = $1', [orderId],
    );
    return row;
  }

  it('reclaims a signed event after a worker crash and records one capture and payable', async () => {
    const sandbox = sb!;
    const orderId = await accepted(sandbox);
    sandbox.fake.scriptCharges('processing');
    await drain(sandbox);
    const { objectId } = await attempt(sandbox, orderId);
    sandbox.fake.settleCharge(objectId, 'succeeded');
    expect((await deliverEvent(sandbox, 'charge.updated', objectId, 'evt_restart')).body).toMatchObject({ received: true, duplicate: false });
    const [leased] = await claimJobs(sandbox.deps.pool, { now: sandbox.clock.now(), limit: 1, leaseMs: 1_000 });
    expect(leased.kind).toBe('provider_event.process');
    sandbox.clock.advance(1_001);
    await drain(sandbox);
    expect((await deliverEvent(sandbox, 'charge.updated', objectId, 'evt_restart')).body).toMatchObject({ duplicate: true });
    await drain(sandbox);
    expect((await getOrderAs(sandbox, P.buyer1, orderId)).body).toMatchObject({ status: 'confirmed' });
    const { rows: [event] } = await sandbox.deps.pool.query(`SELECT outcome, processed_at FROM provider_events WHERE event_id = 'evt_restart'`);
    expect(event).toMatchObject({ outcome: 'confirmed', processed_at: expect.any(Date) });
    expect((await sandbox.deps.pool.query('SELECT status, attempts FROM jobs WHERE id = $1', [leased.id])).rows)
      .toEqual([{ status: 'done', attempts: 2 }]);
    expect((await sandbox.deps.pool.query(`
      SELECT kind FROM journals WHERE seller_order_id = $1 ORDER BY kind`, [orderId])).rows)
      .toEqual([{ kind: 'capture' }, { kind: 'processing_fee' }]);
    expect(await controlTotals(sandbox.deps.pool)).toMatchObject({
      succeededCaptures: { count: 1, sumMinor: 2120 }, payablesByStatus: { pending: 1680 },
      ledgerByAccount: { [ACCOUNTS.processingExpense + ':USD']: 91 },
      journalCount: 2, unprocessedProviderEvents: 0,
    });
  });

  it('compares stable numeric totals and identifies a stock-only difference', async () => {
    const sandbox = sb!;
    await placeConfirmedOrder(sandbox, P.buyer1, brownies);
    const totals = await controlTotals(sandbox.deps.pool);
    expect(totals).toMatchObject({ ordersByStatus: { confirmed: 1 }, heldUnits: 0,
      ledgerByAccount: { 'asset:processor_clearing:USD': 2029 } });
    expect(diffTotals(totals, await controlTotals(sandbox.deps.pool))).toEqual([]);
    expect((await api(sandbox, P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`,
      { quantity: 1, reason: 'extra synthetic batch' })).status).toBe(200);
    expect(diffTotals(totals, await controlTotals(sandbox.deps.pool))).toEqual(['stockOnHandUnits']);
  });

  it('uses the configured fence even when a caller explicitly requests an unfenced job batch', async () => {
    const sandbox = sb!;
    const checkout = await checkoutOne(sandbox, P.buyer1, brownies);
    expect(checkout.status).toBe(201);
    const orderId = checkout.body.orders[0].sellerOrderId as string;
    const fence = new FencedPaymentProvider();
    const fencedDeps = { ...sandbox.deps, payments: fence, config: { ...sandbox.deps.config, RESTORE_FENCE: '1' as const } };
    sandbox.clock.advance(ORDER_POLICY.bufferMs);
    expect(await runDueJobs(fencedDeps, jobHandlers)).toBeGreaterThan(0);
    expect((await accept(sandbox, P.makerA, orderId)).status).toBe(202);
    const now = sandbox.clock.now();
    await enqueueJob(sandbox.deps.pool, { kind: 'fixture.unclassified', operationKey: 'restore:unclassified', payload: {}, dueAt: now, now });
    expect(await runDueJobs(fencedDeps, jobHandlers, { fenced: false })).toBe(0);
    expect(Object.values(fence.attempted).every(count => count === 0)).toBe(true);
    expect((await sandbox.deps.pool.query(`SELECT attempts, status FROM jobs WHERE operation_key = 'restore:unclassified'`)).rows)
      .toEqual([{ attempts: 0, status: 'ready' }]);
    expect(sandbox.fake.calls.createCharge).toHaveLength(0);
    await drain(sandbox);
    expect(sandbox.fake.calls.createCharge).toHaveLength(1);
    expect((await getOrderAs(sandbox, P.buyer1, orderId)).body).toMatchObject({ status: 'confirmed' });
  });

  it('reports due queue lag, dead jobs and unresolved attempts only to platform OWN or FIN', async () => {
    const sandbox = sb!;
    await accepted(sandbox);
    sandbox.fake.scriptCharges('lost_response');
    await drain(sandbox);
    const now = sandbox.clock.now();
    await sandbox.deps.pool.query(`INSERT INTO jobs (kind, operation_key, payload, status, due_at, created_at, updated_at)
      VALUES ('fixture.dead', 'fixture:dead', '{}', 'dead', $1, $1, $1)`, [now]);
    const health = await api(sandbox, P.founderA, 'GET', queues);
    expect(health).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: {
      oldestReadyJobAgeSeconds: 0, deadJobs: 1, unresolvedPayments: 1, oldestUnresolvedPaymentAgeSeconds: 0,
    } });
    sandbox.clock.advance(10 * 60_000);
    expect((await api(sandbox, P.founderA, 'GET', queues)).body).toEqual({
      oldestReadyJobAgeSeconds: 570, deadJobs: 1, unresolvedPayments: 1, oldestUnresolvedPaymentAgeSeconds: 600,
    });
    await sandbox.deps.pool.query(`INSERT INTO role_grants (person_id, role, market_id, granted_at)
      VALUES ($1, 'FIN', $2, $3)`, [P.support, SANDBOX_IDS.markets.pilot, now]);
    expect((await api(sandbox, P.support, 'GET', queues)).status).toBe(403);
    expect((await api(sandbox, P.buyer1, 'GET', queues)).status).toBe(403);
    expect((await api(sandbox, null, 'GET', queues)).status).toBe(401);
  });

  it('boots the real API and dedicated worker on restored pending charge, refund and event work without credentials or outbound calls', async () => {
    const sandbox = sb!;
    const captured = await placeConfirmedOrder(sandbox, P.buyer1, brownies);
    const { id, objectId } = await attempt(sandbox, captured);
    await accepted(sandbox, maamoul);
    await withTx(sandbox.deps.pool, tx => requestRefund(tx, {
      remedyKey: 'restore-fixture-refund', sellerOrderId: captured, attemptId: id, amountMinor: 100,
      currency: 'USD', reason: 'synthetic restore fixture', now: sandbox.clock.now(),
    }));
    expect((await deliverEvent(sandbox, 'charge.updated', objectId, 'evt_restore_pending')).status).toBe(200);
    const evidence = await runRestoreDrill(sandbox.deps.config);
    expect(evidence).toMatchObject({
      pass: true, differences: [], pendingProviderJobs: { 'payment.start': 1, 'refund.send': 1, 'provider_event.process': 1 },
      syntheticJobs: [], externalJobsChanged: false,
      api: { health: true, workerPolls: expect.any(Number), adapterAttempts: 0, outboundAttempts: 0 },
      worker: { workerPolls: expect.any(Number), adapterAttempts: 0, outboundAttempts: 0 },
      totals: { heldUnits: 1, succeededCaptures: { count: 1, sumMinor: 2120 },
        refundsByStatus: { due: 100 }, unprocessedProviderEvents: 1 },
    });
    expect(evidence.api?.workerPolls).toBeGreaterThan(0);
    expect(evidence.worker?.workerPolls).toBeGreaterThan(0);
    expect(diffTotals(evidence.totals, await controlTotals(sandbox.deps.pool))).toEqual([]);
  }, 60_000);
});
