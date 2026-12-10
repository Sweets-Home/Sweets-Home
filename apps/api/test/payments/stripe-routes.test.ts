import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { issueDevToken } from '../../src/http/auth';
import { jobHandlers } from '../../src/jobs/registry';
import { StripePaymentProvider } from '../../src/modules/payments/stripe-provider';
import { runDueJobs } from '../../src/platform/jobs';
import { PAYMENT_POLICY } from '../../src/policy';
import { accept, api, checkoutOne, releaseToMaker, setupPayment } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { buildServer } from '../../src/server';
import type { AppDeps } from '../../src/worker-deps';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const signingSecret = 'whsec_fixture';
const account = 'acct_fixture';
const firstCustomer = 'cus_first';
const firstSetup = 'seti_first';
const reply = (data: unknown) => Response.json(data);
const customer = (id: string) => ({ object: 'customer', id, livemode: false });
function setup(id: string, customerId: string, complete = false) {
  return { object: 'setup_intent', id, livemode: false, customer: customerId, usage: 'off_session',
    status: complete ? 'succeeded' : 'requires_payment_method', client_secret: `${id}_secret_fixture`,
    payment_method_types: ['card'], payment_method: complete ? { object: 'payment_method', id: 'pm_first',
      customer: customerId, type: 'card', livemode: false, card: { last4: '4242' } } : null };
}

async function fixture() {
  const { sb } = await freshWorld();
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => { throw new Error('unexpected offline request'); });
  fetch.mockResolvedValueOnce(reply({ object: 'account', id: account }));
  const payments = await StripePaymentProvider.create('sk_test_fixture', signingSecret, Stripe.createFetchHttpClient(fetch));
  const deps: AppDeps = { ...sb.deps, config: { ...sb.deps.config, PAYMENT_PROVIDER: 'stripe' }, payments };
  const app = await buildServer(deps);
  async function auth(personId: string) {
    return { authorization: `Bearer ${await issueDevToken(deps.config.DEV_TOKEN_SECRET, personId, deps.clock.now())}`,
      'idempotency-key': randomUUID() };
  }
  return { deps, app, auth, fetch, sb };
}

let world: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => { world = await fixture(); });
afterEach(async () => { await Promise.all([world?.app.close(), world?.sb.app.close()]); });

async function assertNoPaymentTransaction(deps: AppDeps) {
  const { rows: [state] } = await deps.pool.query<{ open: number }>(`SELECT COUNT(*) AS open FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle in transaction'
      AND (query LIKE '%payment_customers%' OR query LIKE '%persons%' OR query LIKE '%stripe-setup%')`);
  expect(state.open).toBe(0);
}

async function startStripeBankAction() {
  const { app, deps, fetch, sb } = world;
  const stripe = { ...sb, app, deps };
  const intentId = 'pi_worker_action';
  const clientSecret = `${intentId}_secret_fixture`;
  fetch.mockResolvedValueOnce(reply(customer(firstCustomer)))
    .mockResolvedValueOnce(reply(setup(firstSetup, firstCustomer)))
    .mockResolvedValueOnce(reply(setup(firstSetup, firstCustomer, true)));
  expect((await setupPayment(stripe, P.buyer1))).toBe('pm_first');
  const checkout = await checkoutOne(stripe, P.buyer1, { makerId: CATALOG_IDS.makers.a,
    listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120, paymentMethodRef: 'pm_first' });
  expect(checkout.status).toBe(201);
  const orderId = checkout.body.orders[0].sellerOrderId as string;
  await releaseToMaker(stripe);
  const accepted = await accept(stripe, P.makerA, orderId);
  expect(accepted.status).toBe(202);

  let providerPayment: Record<string, unknown> = {};
  fetch.mockImplementationOnce(async (input, init) => {
    expect({ method: init?.method, path: new URL(String(input)).pathname }).toEqual({ method: 'POST', path: '/v1/payment_intents' });
    const params = new URLSearchParams(String(init?.body));
    const metadata = Object.fromEntries([...params].flatMap(([key, value]) => {
      const field = /^metadata\[([^\]]+)\]$/.exec(key)?.[1];
      return field ? [[field, value]] : [];
    }));
    expect(params.get('payment_method')).toBe('pm_first');
    providerPayment = { id: intentId, object: 'payment_intent', livemode: false, status: 'requires_payment_method',
      amount: 2120, amount_received: 0, currency: 'usd', customer: firstCustomer, payment_method: null,
      metadata, latest_charge: null, last_payment_error: null, client_secret: clientSecret };
    return Response.json({ error: { type: 'card_error', code: 'authentication_required', payment_intent: providerPayment } }, { status: 402 });
  });
  await runDueJobs(deps, jobHandlers);

  const readState = async () => (await deps.pool.query(`SELECT a.status, a.failure_code, a.provider_object_id, a.last_error,
    o.payment_status, o.retry_deadline_at FROM payment_attempts a JOIN seller_orders o ON o.id = a.seller_order_id WHERE o.id = $1`, [orderId])).rows[0];
  expect(await readState()).toMatchObject({ status: 'action_required', failure_code: 'authentication_required',
    provider_object_id: intentId, payment_status: 'action_required' });
  const path = `/v1/orders/${orderId}/payment-action`;
  const createCount = () => fetch.mock.calls.filter(([target, init]) =>
    new URL(String(target)).pathname === '/v1/payment_intents' && init?.method === 'POST').length;
  return { stripe, readState, orderId, path, providerPayment, clientSecret, createCount };
}

describe('Stripe payment routes with PostgreSQL', () => {
  it('saves a scoped customer, verifies the attached card, and keeps SDK waits outside transactions', async () => {
    const { app, deps, fetch, auth } = world;
    fetch.mockImplementationOnce(async () => { await assertNoPaymentTransaction(deps); return reply(customer(firstCustomer)); })
      .mockImplementationOnce(async () => { await assertNoPaymentTransaction(deps); return reply(setup(firstSetup, firstCustomer)); })
      .mockImplementationOnce(async () => { await assertNoPaymentTransaction(deps); return reply(setup(firstSetup, firstCustomer, true)); });
    const headers = await auth(P.buyer1);
    const created = await app.inject({ method: 'POST', url: '/v1/payment-methods/setup', headers });
    expect(created.statusCode).toBe(200);
    expect(created.headers['cache-control']).toBe('no-store');
    expect(created.json()).toEqual({ provider: 'stripe', customerRef: firstCustomer, setupId: firstSetup, clientSecret: `${firstSetup}_secret_fixture` });
    const completed = await app.inject({ method: 'POST', url: '/v1/payment-methods/complete', headers, payload: { setupId: firstSetup } });
    expect(completed.statusCode).toBe(200);
    expect(completed.headers['cache-control']).toBe('no-store');
    expect(completed.json()).toEqual({ paymentMethodRef: 'pm_first' });
    const mapping = await deps.pool.query('SELECT provider, customer_ref, default_payment_method_ref FROM payment_customers WHERE person_id = $1', [P.buyer1]);
    expect(mapping.rows).toEqual([{ provider: 'stripe', customer_ref: firstCustomer, default_payment_method_ref: 'pm_first' }]);
    expect((await deps.pool.query('SELECT payment_method_ref FROM payment_methods WHERE person_id = $1', [P.buyer1])).rows)
      .toEqual([{ payment_method_ref: 'pm_first' }]);
  });

  it('rejects unauthenticated setup, a fake customer mapping, and a foreign Stripe SetupIntent', async () => {
    const { app, deps, fetch, auth } = world;
    const start = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/payment-methods/setup', headers });
    expect((await start({})).statusCode).toBe(401);
    await deps.pool.query('INSERT INTO payment_customers (person_id, provider, customer_ref, created_at) VALUES ($1, $2, $3, $4)',
      [P.buyer1, 'fake', 'cus_fake_old', deps.clock.now()]);
    const rejected = await start(await auth(P.buyer1));
    expect(rejected.statusCode).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(reply(customer('cus_second')))
      .mockResolvedValueOnce(reply(setup('seti_second', 'cus_second')))
      .mockResolvedValueOnce(reply(setup(firstSetup, firstCustomer, true)));
    const other = await auth(P.buyer2);
    expect((await start(other)).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/v1/payment-methods/complete', headers: other,
      payload: { setupId: firstSetup } })).statusCode).toBe(403);
    expect((await deps.pool.query('SELECT COUNT(*) AS count FROM payment_methods')).rows).toEqual([{ count: 0 }]);
  });

  it('commits one canonical mapping under simultaneous first setups and withholds the other secret', async () => {
    const { app, deps, fetch, auth } = world;
    let count = 0;
    let notifyBoth!: () => void;
    const both = new Promise<void>((resolve) => { notifyBoth = resolve; });
    fetch.mockImplementation(async (request, init) => {
      expect(init?.method).toBe('POST');
      const path = new URL(String(request)).pathname;
      if (path === '/v1/customers') {
        const id = `cus_race${++count}`;
        if (count === 2) notifyBoth();
        await both;
        return reply(customer(id));
      }
      const id = new URLSearchParams(String(init?.body)).get('customer')!;
      return reply(setup(`seti_${id}`, id));
    });
    const headers = await auth(P.buyer1);
    const results = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: '/v1/payment-methods/setup', headers })));
    expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
    const saved = (await deps.pool.query('SELECT customer_ref FROM payment_customers WHERE person_id = $1', [P.buyer1])).rows;
    const winner = results.find(({ statusCode }) => statusCode === 200)!;
    expect(saved).toEqual([{ customer_ref: winner.json().customerRef }]);
    expect(results.find(({ statusCode }) => statusCode === 409)?.body).not.toContain('_secret_');
  });

  it('rechecks the scoped customer mapping after the provider confirms an attached method', async () => {
    const { app, deps, fetch, auth } = world;
    await deps.pool.query("INSERT INTO payment_customers (person_id, provider, customer_ref, created_at) VALUES ($1, 'stripe', $2, $3)",
      [P.buyer1, firstCustomer, deps.clock.now()]);
    fetch.mockImplementationOnce(async () => {
      await deps.pool.query('UPDATE payment_customers SET customer_ref = $2 WHERE person_id = $1', [P.buyer1, 'cus_replaced']);
      return reply(setup(firstSetup, firstCustomer, true));
    });
    const response = await app.inject({ method: 'POST', url: '/v1/payment-methods/complete', headers: await auth(P.buyer1),
      payload: { setupId: firstSetup } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('payment_setup_customer_changed');
    expect((await deps.pool.query('SELECT payment_method_ref FROM payment_methods')).rows).toEqual([]);
  });

  it.each(['setup', 'complete'] as const)('rolls back Stripe %s when the buyer token expires during the final write', async (action) => {
    const { app, deps, fetch, auth, sb } = world;
    const completing = action === 'complete';
    if (completing) {
      await deps.pool.query("INSERT INTO payment_customers (person_id, provider, customer_ref, created_at) VALUES ($1, 'stripe', $2, $3)",
        [P.buyer1, firstCustomer, deps.clock.now()]);
      fetch.mockResolvedValueOnce(reply(setup(firstSetup, firstCustomer, true)));
    } else {
      fetch.mockResolvedValueOnce(reply(customer(firstCustomer))).mockResolvedValueOnce(reply(setup(firstSetup, firstCustomer)));
    }
    const event = completing ? 'UPDATE OF default_payment_method_ref' : 'INSERT';
    await deps.pool.query(`CREATE FUNCTION test_stripe_setup_pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(412083, 16); RETURN NEW; END $$;
      CREATE TRIGGER test_stripe_setup_pause BEFORE ${event} ON payment_customers
      FOR EACH ROW EXECUTE FUNCTION test_stripe_setup_pause()`);
    const headers = await auth(P.buyer1);
    const holder = await deps.pool.connect();
    let request: PromiseLike<{ statusCode: number; body: string }> | undefined;
    try {
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await holder.query('SELECT pg_advisory_lock(412083, 16)');
      request = Promise.resolve(app.inject({ method: 'POST', url: `/v1/payment-methods/${action}`, headers,
        payload: completing ? { setupId: firstSetup } : undefined }));
      await vi.waitFor(async () => {
        const blocked = await deps.pool.query('SELECT COUNT(*) AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        expect(blocked.rows[0].n).toBeGreaterThan(0);
      }, { timeout: 5000 });
      sb.clock.advance(8 * 60 * 60_000);
    } finally {
      await holder.query('SELECT pg_advisory_unlock(412083, 16)');
      holder.release();
      try { await request; } finally {
        await deps.pool.query('DROP TRIGGER test_stripe_setup_pause ON payment_customers; DROP FUNCTION test_stripe_setup_pause()');
      }
    }
    const response = await request;
    expect(response?.statusCode).toBe(401);
    expect(response?.body).not.toContain('_secret_');
    expect((await deps.pool.query('SELECT default_payment_method_ref FROM payment_customers WHERE person_id = $1', [P.buyer1])).rows)
      .toEqual(completing ? [{ default_payment_method_ref: null }] : []);
    expect((await deps.pool.query('SELECT payment_method_ref FROM payment_methods')).rows).toEqual([]);
  });

  it('serves the same bank action only to the buyer, nudges once, and rechecks the cutoff after Stripe waits', async () => {
    const { app, deps, fetch, auth, sb } = world;
    await setupPayment(sb, P.buyer1);
    const checkout = await checkoutOne(sb, P.buyer1, { makerId: CATALOG_IDS.makers.a,
      listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
    const orderId = checkout.body.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    const accepted = await accept(sb, P.makerA, orderId);
    expect(accepted.status).toBe(202);
    const operationId = accepted.body.operationId as string;
    const attemptId = randomUUID();
    const operationKey = `payment.start:${orderId}:1`;
    const now = sb.clock.now();
    const until = new Date(now.getTime() + 300_000);
    await withTx(deps.pool, async (tx) => {
      await tx.query(`INSERT INTO payment_attempts (id, seller_order_id, attempt_no, operation_key, operation_id, provider,
        provider_account, environment, provider_object_id, customer_ref, payment_method_ref, amount_minor, currency,
        status, dispatched_at, replay_window_ms, created_at, updated_at)
        VALUES ($1,$2,1,$3,$4,'stripe',$5,'test','pi_action','cus_first','pm_first',2120,'USD','action_required',$6,$7,$6,$6)`,
      [attemptId, orderId, operationKey, operationId, account, now, deps.payments.createReplayWindowMs]);
      await tx.query("UPDATE seller_orders SET payment_status = 'action_required', retry_deadline_at = $2 WHERE id = $1", [orderId, until]);
    });
    const path = `/v1/orders/${orderId}/payment-action`;
    expect((await app.inject({ method: 'GET', url: path, headers: await auth(P.buyer2) })).statusCode).toBe(404);
    const snapshot = { object: 'payment_intent', id: 'pi_action', livemode: false, status: 'requires_action',
      amount: 2120, amount_received: 0, currency: 'usd', customer: firstCustomer, payment_method: 'pm_first',
      metadata: { operation_key: operationKey, operation_id: operationId, attempt_id: attemptId, seller_order_id: orderId },
      latest_charge: null, client_secret: 'pi_action_secret_fixture' };
    fetch.mockImplementationOnce(async (target, init) => {
      expect(init?.method).toBe('GET');
      expect(new URL(String(target)).pathname).toBe('/v1/payment_intents/pi_action');
      const waiting = await deps.pool.query(`SELECT COUNT(*) AS open FROM pg_stat_activity WHERE datname = current_database()
        AND pid <> pg_backend_pid() AND state = 'idle in transaction' AND query LIKE '%FROM payment_attempts%'`);
      expect(waiting.rows).toEqual([{ open: 0 }]);
      return reply(snapshot);
    });
    const buyer = await auth(P.buyer1);
    const action = await app.inject({ method: 'GET', url: path, headers: buyer });
    expect(action.statusCode).toBe(200);
    expect(action.headers['cache-control']).toBe('no-store');
    expect(action.json()).toEqual({ provider: 'stripe', clientSecret: 'pi_action_secret_fixture', paymentMethodRef: 'pm_first', until: until.toISOString() });
    const nudge = () => app.inject({ method: 'POST', url: `${path}/complete`, payload: {}, headers: buyer });
    expect((await nudge()).json()).toEqual({ operationId });
    expect((await nudge()).headers['idempotent-replayed']).toBe('true');
    expect((await deps.pool.query('SELECT payload FROM jobs WHERE operation_key = $1', [`payment.action_complete:${attemptId}`])).rows)
      .toEqual([{ payload: { attemptId } }]);
    expect((await app.inject({ method: 'POST', url: `/v1/dev/orders/${orderId}/payment-action/approve`, headers: buyer })).statusCode).toBe(404);
    fetch.mockImplementationOnce(async () => { sb.clock.advance(300_000); return reply(snapshot); });
    const expired = await app.inject({ method: 'GET', url: path, headers: buyer });
    expect(expired.statusCode).toBe(409);
    expect(expired.body).not.toContain('_secret_');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('reads the worker-proven authentication action from the same intent with a nullable fresh error', async () => {
    const { stripe, path, providerPayment, clientSecret, readState, createCount } = await startStripeBankAction();
    const original = await readState();
    const count = world.fetch.mock.calls.length;
    expect((await api(stripe, P.buyer2, 'GET', path)).status).toBe(404);
    expect(world.fetch).toHaveBeenCalledTimes(count);
    world.fetch.mockResolvedValueOnce(reply(providerPayment));
    const action = await api(stripe, P.buyer1, 'GET', path);
    expect(action).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: {
      provider: 'stripe', clientSecret, paymentMethodRef: 'pm_first', until: original.retry_deadline_at.toISOString(),
    } });
    expect(await readState()).toEqual(original);
    expect(createCount()).toBe(1);
  });

  it('keeps the original action and deadline through verified processing events and unresolved reads', async () => {
    const { stripe, path, providerPayment, clientSecret, readState, createCount } = await startStripeBankAction();
    const { deps, sb, fetch, app } = world;
    const original = await readState();
    const payload = JSON.stringify({ id: 'evt_processing_fixture', object: 'event', type: 'payment_intent.payment_failed',
      livemode: false, account, data: { object: { id: original.provider_object_id, object: 'payment_intent', livemode: false } } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
    expect((await app.inject({ method: 'POST', url: '/v1/provider-events/stripe', payload,
      headers: { 'content-type': 'application/json', 'stripe-signature': signature } })).statusCode).toBe(200);
    fetch.mockResolvedValueOnce(reply(providerPayment));
    await runDueJobs(deps, jobHandlers);
    expect((await deps.pool.query('SELECT outcome FROM provider_events')).rows).toEqual([{ outcome: 'pending' }]);
    expect(await readState()).toEqual(original);

    fetch.mockResolvedValueOnce(Response.json({ error: { type: 'api_error' } }, { status: 500 }))
      .mockResolvedValueOnce(reply({ object: 'list', data: [], has_more: false }));
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await runDueJobs(deps, jobHandlers);
    expect(await readState()).toEqual({ ...original, last_error: 'provider_outcome_unknown' });
    expect((await deps.pool.query("SELECT status, last_error FROM jobs WHERE kind = 'payment.reconcile'")).rows)
      .toEqual([{ status: 'ready', last_error: 'original payment outcome unresolved' }]);

    fetch.mockResolvedValueOnce(reply(providerPayment));
    expect(await api(stripe, P.buyer1, 'GET', path)).toMatchObject({ status: 200, body: {
      clientSecret, until: original.retry_deadline_at.toISOString(), paymentMethodRef: 'pm_first',
    } });
    expect(createCount()).toBe(1);
  });

  it.each(['canceled', 'failed'] as const)('preserves the original bank deadline after verified %s and replay', async outcome => {
    const { stripe, path, providerPayment, orderId, readState, createCount } = await startStripeBankAction();
    const { deps, sb, fetch } = world;
    const original = await readState();
    sb.clock.advance(90_000);
    const failed = outcome === 'canceled'
      ? { ...providerPayment, status: 'canceled', cancellation_reason: 'requested_by_customer' }
      : { ...providerPayment, status: 'requires_payment_method',
          last_payment_error: { code: 'payment_intent_authentication_failure', decline_code: null } };
    expect((await api(stripe, P.buyer1, 'POST', `${path}/complete`, {})).status).toBe(202);
    fetch.mockResolvedValueOnce(reply(failed));
    await runDueJobs(deps, jobHandlers);
    expect(await readState()).toMatchObject({ status: 'definite_failure', payment_status: 'definite_failure',
      provider_object_id: original.provider_object_id, retry_deadline_at: original.retry_deadline_at });
    const attempts = await deps.pool.query('SELECT COUNT(*) AS count FROM payment_attempts WHERE seller_order_id = $1', [orderId]);
    expect(attempts.rows).toEqual([{ count: 1 }]);
    expect((await deps.pool.query("SELECT COUNT(*) AS count FROM journals WHERE seller_order_id = $1 AND kind = 'capture'", [orderId])).rows)
      .toEqual([{ count: 0 }]);
    expect(createCount()).toBe(1);
    sb.clock.advance(30_000);
    await runDueJobs(deps, jobHandlers);
    expect((await readState()).retry_deadline_at).toEqual(original.retry_deadline_at);
    sb.clock.set(original.retry_deadline_at.toISOString());
    await runDueJobs(deps, jobHandlers);
    expect((await api(stripe, P.buyer1, 'GET', `/v1/orders/${orderId}`)).body)
      .toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired' });
    expect(createCount()).toBe(1);
  });

  it('does not create a bank action from a formerly verified attempt already marked unknown', async () => {
    const { stripe, path, providerPayment, orderId, readState, createCount } = await startStripeBankAction();
    const { deps, sb, fetch } = world;
    await withTx(deps.pool, async (tx) => {
      await tx.query("UPDATE payment_attempts SET status = 'unknown' WHERE seller_order_id = $1", [orderId]);
      await tx.query("UPDATE seller_orders SET payment_status = 'unknown' WHERE id = $1", [orderId]);
    });
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    fetch.mockResolvedValueOnce(reply(providerPayment));
    await runDueJobs(deps, jobHandlers);
    expect(await readState()).toMatchObject({ status: 'unknown', failure_code: 'authentication_required', payment_status: 'unknown' });
    const requests = fetch.mock.calls.length;
    expect((await api(stripe, P.buyer1, 'GET', path)).status).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(requests);
    expect(createCount()).toBe(1);
  });

  it.each(['expired', 'canceled'] as const)('does not preserve an action when order eligibility becomes %s during a failing read', async (change) => {
    const { stripe, path, orderId, readState, createCount } = await startStripeBankAction();
    const { deps, sb, fetch } = world;
    const original = await readState();
    // Claim just before expiry so the simulated provider wait crosses the
    // order deadline while the reconciliation job's own lease remains valid.
    if (change === 'expired') sb.clock.set(new Date(original.retry_deadline_at.getTime() - 1).toISOString());
    else sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    fetch.mockImplementationOnce(async () => {
      if (change === 'expired') sb.clock.set(original.retry_deadline_at.toISOString());
      else await deps.pool.query('UPDATE seller_orders SET cancel_requested_at = $2 WHERE id = $1', [orderId, deps.clock.now()]);
      return Response.json({ error: { type: 'api_error' } }, { status: 500 });
    }).mockResolvedValueOnce(reply({ object: 'list', data: [], has_more: false }));
    await runDueJobs(deps, jobHandlers);
    expect(await readState()).toMatchObject({ status: 'unknown', payment_status: 'unknown', last_error: 'provider_outcome_unknown',
      retry_deadline_at: original.retry_deadline_at, provider_object_id: original.provider_object_id });
    expect((await api(stripe, P.buyer1, 'GET', path)).status).toBe(409);
    expect(createCount()).toBe(1);
  });

  it.each(['canceled', 'operation changed', 'proof removed'] as const)('withholds an in-flight action after the order became %s', async (change) => {
    const { stripe, path, providerPayment, orderId, createCount } = await startStripeBankAction();
    const { deps, fetch } = world;
    fetch.mockImplementationOnce(async () => {
      if (change === 'canceled') await deps.pool.query('UPDATE seller_orders SET cancel_requested_at = $2 WHERE id = $1', [orderId, deps.clock.now()]);
      if (change === 'operation changed') await deps.pool.query('UPDATE seller_orders SET payment_operation_id = NULL WHERE id = $1', [orderId]);
      if (change === 'proof removed') await deps.pool.query('UPDATE payment_attempts SET failure_code = NULL WHERE seller_order_id = $1', [orderId]);
      return reply({ ...providerPayment, status: 'requires_action', payment_method: 'pm_first' });
    });
    const result = await api(stripe, P.buyer1, 'GET', path);
    expect(result).toMatchObject({ status: 409, body: { error: { code: 'payment_action_unavailable' } } });
    expect(result.body).not.toHaveProperty('clientSecret');
    expect(createCount()).toBe(1);
  });

  it('verifies original Stripe webhook bytes and persists only the authenticated sandbox event once', async () => {
    const { app, deps, fetch } = world;
    const payload = JSON.stringify({ id: 'evt_fixture', object: 'event', type: 'refund.updated', livemode: false,
      data: { object: { id: 're_fixture', object: 'refund' } } });
    const sign = (value: string) => Stripe.webhooks.generateTestHeaderString({ payload: value, secret: signingSecret });
    const send = (body: string, signature: string) => app.inject({ method: 'POST', url: '/v1/provider-events/stripe',
      payload: Buffer.from(body), headers: { 'content-type': 'application/json', 'stripe-signature': signature } });
    expect((await send(`${payload} `, sign(payload))).statusCode).toBe(400);
    const foreign = payload.replace('"livemode":false', '"livemode":false,"account":"acct_other"');
    expect((await send(foreign, sign(foreign))).statusCode).toBe(400);
    expect((await send(payload, sign(payload))).json()).toEqual({ received: true, duplicate: false });
    expect((await send(payload, sign(payload))).json()).toEqual({ received: true, duplicate: true });
    const events = await deps.pool.query('SELECT provider, provider_account, environment, event_id, object_id FROM provider_events');
    expect(events.rows).toEqual([{ provider: 'stripe', provider_account: account, environment: 'test', event_id: 'evt_fixture', object_id: 're_fixture' }]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
