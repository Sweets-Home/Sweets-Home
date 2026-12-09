import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { handleRefundSend, requestRefund } from '../../src/modules/payments/refunds';
import { StripePaymentProvider } from '../../src/modules/payments/stripe-provider';
import { runDueJobs } from '../../src/platform/jobs';
import { PAYMENT_POLICY } from '../../src/policy';
import { checkoutOne, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const account = 'acct_fixture';
const intentId = 'pi_fixture';
const captureCharge = 'ch_fixture';
const refundObjectId = 're_fixture';
const captureKey = 'payment.start:refund-fixture:1';
const safeWindow = 23 * 60 * 60_000;
let world: Sandbox | undefined;
afterEach(async () => { await world?.app.close(); });

async function fixture(options: { priorAge?: number; known?: boolean; captureWindow?: number | null; missingTime?: boolean } = {}) {
  const { sb } = await freshWorld();
  world = sb;
  const buyer = SANDBOX_IDS.people.buyer1;
  await setupPayment(sb, buyer);
  const { body } = await checkoutOne(sb, buyer, { makerId: CATALOG_IDS.makers.a,
    listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
  const orderId = body.orders[0].sellerOrderId as string;
  const captureId = randomUUID();
  const now = sb.clock.now();
  const recordedWindow = options.captureWindow === undefined ? safeWindow : options.captureWindow;
  const remedyKey = `refund-fixture:${orderId}`;
  const { refundId } = await withTx(sb.deps.pool, async (tx) => {
    await tx.query(`INSERT INTO payment_attempts (id, seller_order_id, attempt_no, operation_key, provider,
      provider_account, environment, provider_object_id, customer_ref, payment_method_ref, amount_minor, currency,
      status, dispatched_at, replay_window_ms, created_at, updated_at)
      VALUES ($1,$2,1,$3,'stripe',$4,'test',$5,'cus_fixture','pm_fixture',2120,'USD','succeeded',$6,$7,$6,$6)`,
    [captureId, orderId, captureKey, account, intentId, now, recordedWindow]);
    const requested = await requestRefund(tx, { remedyKey, sellerOrderId: orderId, attemptId: captureId, amountMinor: 1200,
      currency: 'USD', reason: 'fixture remedy', now });
    if (options.priorAge !== undefined || options.missingTime) {
      const original = options.missingTime ? null : new Date(now.getTime() - options.priorAge!);
      await tx.query("UPDATE refunds SET status = 'processing', dispatched_at = $2, provider_object_id = $3 WHERE id = $1",
        [requested.refundId, original, options.known ? refundObjectId : null]);
    }
    await tx.query("UPDATE jobs SET status = 'done' WHERE kind <> 'refund.send'");
    return requested;
  });
  const payment = { id: intentId, object: 'payment_intent', livemode: false, status: 'succeeded', amount: 2120,
    amount_received: 2120, currency: 'usd', customer: 'cus_fixture', payment_method: 'pm_fixture',
    metadata: { operation_key: captureKey }, latest_charge: { id: captureCharge, object: 'charge', livemode: false,
      payment_intent: intentId, paid: true, captured: true, amount_captured: 2120, currency: 'usd', balance_transaction: null } };
  const operationKey = `refund.send:${refundId}`;
  const refund = { id: refundObjectId, object: 'refund', amount: 1200, currency: 'usd', status: 'succeeded',
    payment_intent: payment, charge: captureCharge, metadata: { remedy_key: remedyKey, operation_key: operationKey, refund_attempt_id: refundId } };
  const hits: { path: string; method: string | undefined; key: string | null }[] = [];
  let afterCapture: () => void | Promise<void> = () => {};
  let refundPost = () => Response.json(refund);
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    hits.push({ path, method: init?.method, key: new Headers(init?.headers).get('idempotency-key') });
    if (path === '/v1/account') return Response.json({ id: account, object: 'account' });
    if (path === `/v1/payment_intents/${intentId}`) {
      await afterCapture();
      return Response.json(payment);
    }
    if (path === '/v1/refunds' && init?.method === 'POST') return refundPost();
    if (path === `/v1/refunds/${refundObjectId}` && init?.method === 'GET') return Response.json(refund);
    throw new Error('unexpected offline request');
  });
  const payments = await StripePaymentProvider.create('sk_test_fixture', 'whsec_fixture', Stripe.createFetchHttpClient(fetch));
  const deps = { ...sb.deps, payments, config: { ...sb.deps.config, PAYMENT_PROVIDER: 'stripe' as const } };
  async function state() {
    const refunds = await deps.pool.query(`SELECT r.status, r.dispatched_at, rr.settled_at AS reservation_settled_at
      FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1`, [orderId]);
    const holds = await deps.pool.query(`SELECT provider, provider_account, environment, provider_object_id, seller_order_id, reason
      FROM payment_reconciliation_exceptions WHERE seller_order_id = $1`, [orderId]);
    const journals = await deps.pool.query('SELECT kind FROM journals WHERE seller_order_id = $1', [orderId]);
    return { refunds: refunds.rows, holds: holds.rows, journals: journals.rows };
  }
  return { deps, clock: sb.clock, hits, orderId, refundId, operationKey, now, state,
    posts: () => hits.filter(({ method }) => method === 'POST'),
    afterCapture: (callback: () => void | Promise<void>) => { afterCapture = callback; },
    refundPost: (callback: () => Response) => { refundPost = callback; } };
}

async function expectHold(f: Awaited<ReturnType<typeof fixture>>, originally: Date | null) {
  const state = await f.state();
  expect(f.posts()).toEqual([]);
  expect(state.refunds).toEqual([{ status: 'processing', dispatched_at: originally, reservation_settled_at: null }]);
  expect(state.holds).toEqual([{ provider: 'stripe', provider_account: account, environment: 'test',
    provider_object_id: f.refundId, seller_order_id: f.orderId, reason: 'refund_dispatch_retention_uncertain' }]);
  expect(state.journals).toEqual([]);
}

describe('Refund dispatch retention with Stripe SDK and PostgreSQL', () => {
  it.each([0, 1])('holds a refund at the boundary plus %i ms after the adapter capture network preflight', async (over) => {
    const age = safeWindow - 1;
    const f = await fixture({ priorAge: age });
    let reads = 0;
    f.afterCapture(() => { if (++reads === 2) f.clock.advance(1 + over); });
    await runDueJobs(f.deps, jobHandlers);
    await expectHold(f, new Date(f.now.getTime() - age));
  });

  it.each([0, 1])('reads the clock after the guard lease transaction at the boundary plus %i ms', async (over) => {
    const age = safeWindow - 1;
    const f = await fixture({ priorAge: age });
    await runDueJobs(f.deps, { ...jobHandlers, 'refund.send': (job, deps, lease) => {
      let transactions = 0;
      return handleRefundSend(job, deps, { ...lease, withLease: async (work) => {
        const result = await lease.withLease(work);
        if (++transactions === 2) f.clock.advance(1 + over);
        return result;
      } });
    } });
    await expectHold(f, new Date(f.now.getTime() - age));
  });

  it('keeps the original dispatch and key after a lost reply when still strictly inside retention', async () => {
    const f = await fixture();
    f.refundPost(() => Response.json({ error: { type: 'api_error', message: 'fixture lost reply' } }, { status: 500 }));
    await runDueJobs(f.deps, jobHandlers);
    expect((await f.state()).refunds).toEqual([{ status: 'processing', dispatched_at: f.now, reservation_settled_at: null }]);
    f.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await runDueJobs(f.deps, jobHandlers);
    expect(f.posts().map(({ key }) => key)).toEqual([f.operationKey, f.operationKey]);
    expect((await f.state()).refunds).toEqual([{ status: 'processing', dispatched_at: f.now, reservation_settled_at: null }]);
  });

  it('retrieves a known refund after expiry with no POST and posts settlement once', async () => {
    const f = await fixture({ priorAge: safeWindow + 1, known: true });
    await runDueJobs(f.deps, jobHandlers);
    expect(f.hits).toHaveLength(2);
    expect(f.hits[1]).toEqual({ path: `/v1/refunds/${refundObjectId}`, method: 'GET', key: null });
    const state = await f.state();
    expect(state.refunds).toEqual([{ status: 'settled', dispatched_at: new Date(f.now.getTime() - safeWindow - 1), reservation_settled_at: f.now }]);
    expect(state.holds).toEqual([]);
    expect(state.journals).toEqual([{ kind: 'refund_settled' }]);
  });

  it('retries into retrieval when an authenticated refund ID arrives during the capture preflight', async () => {
    const f = await fixture({ priorAge: safeWindow - 1 });
    let reads = 0;
    f.afterCapture(async () => {
      if (++reads !== 2) return;
      await f.deps.pool.query('UPDATE refunds SET provider_object_id = $2 WHERE id = $1', [f.refundId, refundObjectId]);
      f.clock.advance(1);
    });
    await runDueJobs(f.deps, jobHandlers);
    expect(f.posts()).toEqual([]);
    expect((await f.state()).holds).toEqual([]);
    f.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await runDueJobs(f.deps, jobHandlers);
    expect(f.hits.at(-1)).toEqual({ path: `/v1/refunds/${refundObjectId}`, method: 'GET', key: null });
    expect((await f.state()).journals).toEqual([{ kind: 'refund_settled' }]);
  });

  it('holds a processing row with no original timestamp instead of assigning a fresh send time', async () => {
    const f = await fixture({ missingTime: true });
    await runDueJobs(f.deps, jobHandlers);
    await expectHold(f, null);
  });

  it('takes the order lock before refund rows when recording the retention exception', async () => {
    const f = await fixture({ priorAge: safeWindow });
    const holder = await f.deps.pool.connect();
    let worker: Promise<number> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [f.orderId]);
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      worker = runDueJobs(f.deps, jobHandlers);
      void worker.catch(() => undefined);
      await vi.waitFor(async () => {
        const blockers = await f.deps.pool.query('SELECT COUNT(*) AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        expect(blockers.rows[0].n).toBeGreaterThan(0);
      });
      // Settlement follows order -> capture -> refund. A hold waiting for the
      // order must leave the refund lock free for the transaction ahead of it.
      await holder.query('SELECT id FROM refunds WHERE id = $1 FOR UPDATE NOWAIT', [f.refundId]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await worker;
    }
    await expectHold(f, new Date(f.now.getTime() - safeWindow));
  });

  it('caps unknown replay by the recorded capture window even when Stripe currently advertises more', async () => {
    const f = await fixture({ priorAge: 2000, captureWindow: 2000 });
    await runDueJobs(f.deps, jobHandlers);
    await expectHold(f, new Date(f.now.getTime() - 2000));
  });
});
