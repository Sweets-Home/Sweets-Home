import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config';
import { withTx, type Pool } from '../src/db/pool';
import { jobHandlers } from '../src/jobs/registry';
import { getAvailability } from '../src/modules/inventory/stock';
import { ACCOUNTS, accountBalance } from '../src/modules/ledger/journals';
import { applyChargeSnapshot, chargeRecoveryMode, getAttempt, claimDispatch, prepareAttempt, chargeRequestFor, transmitAndApply, type AttemptRow } from '../src/modules/payments/attempts';
import { FakePaymentProvider } from '../src/modules/payments/fake-provider';
import type { PaymentProvider } from '../src/modules/payments/provider';
import { applyRefundSnapshot, requestRefund, resendRefund } from '../src/modules/payments/refunds';
import { drainJobs } from '../src/platform/jobs';
import { createPaymentProvider } from '../src/platform/payment-factory';
import { accept, api, checkoutOne, createSandbox, deliverEvent, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { PAYMENT_POLICY } from '../src/policy';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const original = new Date('2026-12-07T15:05:00.000Z');
const day = 24 * 60 * 60_000;
const unitConfig: Config = {
  APP_ENV: 'test', DATABASE_URL: 'synthetic', DEV_TOKEN_SECRET: 'synthetic-test-only-token-secret',
  HANDOFF_CODE_SECRET: 'synthetic-handoff', PAYMENT_PROVIDER: 'fake', BUILD_ID: 'payment-unit', CORS_ORIGINS: 'http://localhost:3200',
};

describe('payment recovery decision (unit)', () => {
  it('only replays within both recorded and current retention', () => {
    const a = { providerObjectId: null, dispatchedAt: original, replayWindowMs: day };
    expect(chargeRecoveryMode(a, day, new Date(+original + day - 1))).toBe('replay');
    expect(chargeRecoveryMode(a, day, new Date(+original + day))).toBe('reconcile');
    expect(chargeRecoveryMode(a, day / 2, new Date(+original + day / 2))).toBe('reconcile');
    expect(chargeRecoveryMode({ ...a, replayWindowMs: null }, day, original)).toBe('reconcile');
    expect(chargeRecoveryMode(a, NaN, original)).toBe('reconcile');
    expect(chargeRecoveryMode(a, day, new Date(+original - 1))).toBe('reconcile');
    expect(chargeRecoveryMode({ ...a, providerObjectId: 'pi_known' }, day, new Date(+original + day + 1))).toBe('retrieve');
  });

  it.each(['first create', 'replay'] as const)('interprets a verified pre-dispatch transport failure from %s', async kind => {
    const clock = { now: () => original };
    const payments = new FakePaymentProvider({ now: clock.now });
    const prior: AttemptRow = {
      id: randomUUID(), sellerOrderId: randomUUID(), attemptNo: 1, predecessorId: null,
      operationKey: 'pay:dispatch-unit:1', operationId: randomUUID(),
      provider: payments.name, account: payments.account, environment: payments.environment,
      providerObjectId: null, customerRef: 'cus_fixture', paymentMethodRef: 'pm_fake_visa', amountMinor: 2120,
      currency: 'USD', status: 'processing', failureCode: null, feeMinor: null,
      dispatchedAt: kind === 'replay' ? original : null, replayWindowMs: day,
    };
    if (kind === 'replay') {
      payments.scriptCharges('transport_error');
      await expect(payments.createCharge(chargeRequestFor(prior))).rejects.toMatchObject({ dispatch: 'not_dispatched' });
    }
    payments.scriptCharges('transport_error');
    let dispatchedAt = prior.dispatchedAt;
    const writes: { sql: string; values: unknown[] }[] = [];
    const pool = { async connect() {
      return {
        release() {},
        async query(sql: string, values: unknown[] = []) {
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [], rowCount: 0 };
          if (sql.includes('FROM payment_attempts')) return { rows: [{ ...prior, dispatchedAt }], rowCount: 1 };
          if (sql.includes('FROM seller_orders')) return { rows: [{ id: prior.sellerOrderId, marketId: SANDBOX_IDS.markets.pilot,
            customerId: P.buyer1, status: 'accepted', paymentStatus: 'processing', cancelRequestedAt: null,
            paymentOperationId: prior.operationId, totalMinor: prior.amountMinor, currency: prior.currency }], rowCount: 1 };
          if (sql.startsWith('UPDATE payment_attempts SET dispatched_at')) dispatchedAt = values[1] as Date;
          if (sql.startsWith('UPDATE ') || sql.startsWith('INSERT ')) {
            writes.push({ sql, values });
            return { rows: [], rowCount: 1 };
          }
          throw new Error('unexpected fixture query');
        },
      };
    } } as unknown as Pool;

    const result = await transmitAndApply({ pool, clock, config: unitConfig, payments }, prior);
    expect(dispatchedAt).toEqual(original);
    expect(payments.chargeCount()).toBe(0);
    if (kind === 'first create') {
      expect(result).toBe('failed');
      expect(writes).toContainEqual({ sql: expect.stringContaining("SET status = 'definite_failure'"),
        values: [prior.id, 'payment_not_dispatched', original] });
      expect(writes.some(({ sql }) => sql.startsWith('UPDATE operations'))).toBe(true);
      const queued = writes.filter(({ sql }) => sql.startsWith('INSERT INTO jobs')).map(({ values }) => values.slice(0, 4));
      expect(queued).toEqual([[
        'order.retry_expiry', `order.retry_expiry:${prior.sellerOrderId}:1`, JSON.stringify({ orderId: prior.sellerOrderId }),
        new Date(original.getTime() + PAYMENT_POLICY.retryWindowMs),
      ]]);
    } else {
      expect(result).toBe('unknown');
      expect(writes).toContainEqual({ sql: expect.stringContaining("SET status = 'unknown'"),
        values: [prior.id, 'provider_outcome_unknown', original] });
      expect(writes.some(({ sql }) => sql.startsWith('UPDATE operations'))).toBe(false);
      expect(writes.some(({ sql }) => sql.startsWith('INSERT INTO jobs'))).toBe(true);
    }
  });

  it('verifies exact raw bytes before persisting a normalized event and rejects event ID conflicts', async () => {
    let event: { type: string; objectId: string } | undefined;
    let jobs = 0;
    const id = randomUUID();
    const pool = { async connect() {
      return {
        release() {},
        async query(sql: string, values: unknown[] = []) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
          if (sql.includes('INSERT INTO provider_events')) {
            if (event) return { rows: [], rowCount: 0 };
            expect(values).toEqual(['fake', 'acct_fake_platform', 'test', 'evt_same', 'charge.updated', 'pi_fixture', expect.any(Date)]);
            event = { type: String(values[4]), objectId: String(values[5]) };
            return { rows: [{ id }], rowCount: 1 };
          }
          if (sql.includes('INSERT INTO jobs')) {
            expect(values.slice(0, 3)).toEqual(['provider_event.process', 'provider_event:' + id, JSON.stringify({ providerEventId: id })]);
            jobs++;
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('FROM provider_events')) return { rows: event ? [event] : [], rowCount: event ? 1 : 0 };
          throw new Error('unexpected fixture query');
        },
      };
    } } as unknown as Pool;
    const sb = await createSandbox({ pool, config: unitConfig });
    try {
      const { rawBody, headers } = sb.fake.signEvent('charge.updated', 'pi_fixture', 'evt_same');
      const altered = await sb.app.inject({ method: 'POST', url: '/v1/provider-events/fake', headers, payload: rawBody + ' ' });
      expect(altered.statusCode).toBe(400);
      expect(event).toBeUndefined();
      expect(await deliverEvent(sb, 'charge.updated', 'pi_fixture', 'evt_same')).toEqual({ status: 200, body: { received: true, duplicate: false } });
      expect(await deliverEvent(sb, 'charge.updated', 'pi_fixture', 'evt_same')).toEqual({ status: 200, body: { received: true, duplicate: true } });
      expect((await deliverEvent(sb, 'charge.updated', 'pi_other', 'evt_same')).status).toBe(409);
      expect(jobs).toBe(1);
    } finally {
      await sb.app.close();
    }
  });
});

describe('payment protocol with owned PostgreSQL', () => {
  let sb: Sandbox;
  let orderId: string;
  let operationId: string;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const order = async () => (await getOrderAs(sb, P.buyer1, orderId)).body;
  const txn = <T>(fn: Parameters<typeof withTx<T>>[1]) => withTx(sb.deps.pool, fn);
  const prepared = () => txn(tx => prepareAttempt(tx, { orderId, operationId, attemptNo: 1, predecessorId: null, now: sb.clock.now() }, sb.deps));
  const attempt = async () => getAttempt(sb.deps.pool, (await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', [orderId]))[0].id);
  const cancel = async () => api(sb, P.buyer1, 'POST', '/v1/orders/' + orderId + '/cancel', { expectedVersion: (await order()).version });
  const refund = (attemptId: string, amountMinor: number, remedyKey = randomUUID()) =>
    ({ remedyKey, sellerOrderId: orderId, attemptId, amountMinor, currency: 'USD', reason: 'fixture refund', now: sb.clock.now() });

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
    const checkout = await checkoutOne(sb, P.buyer1, brownies);
    expect(checkout.status).toBe(201);
    orderId = checkout.body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    const accepted = await accept(sb, P.makerA, orderId);
    expect(accepted.status).toBe(202);
    operationId = accepted.body.operationId;
  });

  afterEach(async () => { await sb?.app.close(); });

  it('posts and confirms the accepted full $21.20 order once with the original payment method', async () => {
    await drain(sb);
    expect(sb.fake.calls.createCharge).toMatchObject([{ amountMinor: 2120, currency: 'USD', paymentMethodRef: 'pm_fake_visa' }]);
    expect(await order()).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded', currency: 'USD' });
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 0, held: 0 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.makerPayable, C.makers.a, 'USD')).toBe(-1680);
    expect(await rows('SELECT amount_minor, status FROM payables')).toEqual([{ amount_minor: 1680, status: 'pending' }]);
    expect((await api(sb, P.buyer1, 'GET', '/v1/operations/' + operationId)).body.status).toBe('succeeded');
    await deliverEvent(sb, 'charge.updated', (await attempt()).providerObjectId!, 'repeat-capture');
    await drain(sb);
    expect((await rows("SELECT id FROM journals WHERE kind = 'capture'"))).toHaveLength(1);
  });

  it('persists distinct scoped charges and refunds after starting a fresh runtime payment provider', async () => {
    async function settleWith(payments: PaymentProvider, currentOrderId: string) {
      const deps = { ...sb.deps, payments };
      await drainJobs(deps, jobHandlers);
      const [capture] = await rows(`SELECT id, provider, provider_account, environment, provider_object_id, operation_key, status
        FROM payment_attempts WHERE seller_order_id = $1`, [currentOrderId]);
      expect(capture).toMatchObject({ status: 'succeeded', provider_object_id: expect.any(String) });
      const { refundId } = await txn(tx => requestRefund(tx, { ...refund(capture.id, 400), sellerOrderId: currentOrderId }));
      await drainJobs(deps, jobHandlers);
      const [settled] = await rows(`SELECT id, provider, provider_account, environment, provider_object_id, operation_key, status
        FROM refunds WHERE id = $1`, [refundId]);
      expect(settled).toMatchObject({ status: 'settled', provider_object_id: expect.any(String) });
      return { capture, settled };
    }

    const first = await settleWith(await createPaymentProvider(sb.deps.config, sb.clock), orderId);
    const checkout = await checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
    expect(checkout.status).toBe(201);
    const secondOrderId = checkout.body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, secondOrderId)).status).toBe(202);
    const second = await settleWith(await createPaymentProvider(sb.deps.config, sb.clock), secondOrderId);

    for (const kind of ['capture', 'settled'] as const) {
      expect(second[kind]).toMatchObject({ provider: first[kind].provider,
        provider_account: first[kind].provider_account, environment: first[kind].environment });
      expect(second[kind].operation_key).not.toBe(first[kind].operation_key);
      expect(second[kind].provider_object_id).not.toBe(first[kind].provider_object_id);
    }
    expect(await rows(`SELECT id, provider, provider_account, environment, provider_object_id, operation_key, status
      FROM payment_attempts WHERE id = $1`, [first.capture.id])).toEqual([first.capture]);
    expect(await rows(`SELECT id, provider, provider_account, environment, provider_object_id, operation_key, status
      FROM refunds WHERE id = $1`, [first.settled.id])).toEqual([first.settled]);
    expect(await rows("SELECT kind, count(*) AS n FROM journals WHERE kind IN ('capture', 'refund_settled') GROUP BY kind ORDER BY kind"))
      .toEqual([{ kind: 'capture', n: 2 }, { kind: 'refund_settled', n: 2 }]);
  });

  it('suppresses a queued or prepared but unsent attempt on a free cancellation', async () => {
    const a = await prepared();
    expect(a?.dispatchedAt).toBeNull();
    expect((await cancel()).body).toMatchObject({ status: 'canceled', cancellationRequested: false });
    await drain(sb);
    expect(sb.fake.chargeCount()).toBe(0);
    expect((await attempt()).status).toBe('suppressed');
    expect((await api(sb, P.buyer1, 'GET', '/v1/operations/' + operationId)).body.status).toBe('failed');
  });

  it.each(['during', 'after'] as const)('closes cancellation %s the first verified pre-dispatch failure without replaying', async when => {
    sb.fake.scriptCharges('transport_error');
    const replay = vi.spyOn(sb.fake, 'replayCreate');
    if (when === 'during') {
      const create = sb.fake.createCharge.bind(sb.fake);
      vi.spyOn(sb.fake, 'createCharge').mockImplementationOnce(async request => {
        expect((await cancel()).body).toMatchObject({ status: 'accepted', cancellationRequested: true });
        return create(request);
      });
    }
    await drain(sb);
    expect(await attempt()).toMatchObject({ status: 'definite_failure', failureCode: 'payment_not_dispatched',
      providerObjectId: null, dispatchedAt: expect.any(Date) });
    if (when === 'after') {
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 1 });
      expect((await cancel()).body).toMatchObject({ status: 'canceled' });
    }
    expect(await order()).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel' });
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ available: 1, held: 0 });
    expect((await api(sb, P.buyer1, 'GET', '/v1/operations/' + operationId)).body.status).toBe('failed');
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
    expect(sb.fake.chargeCount()).toBe(0);
    expect(replay).not.toHaveBeenCalled();
    expect(await rows('SELECT id FROM journals')).toEqual([]);
    expect(await rows('SELECT id FROM refunds')).toEqual([]);
    expect(await rows("SELECT id FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled'", [orderId])).toHaveLength(1);
  });

  it.each(['worker', 'buyer', 'race'] as const)('completes an inherited O5 cancellation before any attempt through the %s path', async (path) => {
    await sb.deps.pool.query(
      'UPDATE seller_orders SET cancel_requested_at = $2, version = version + 1 WHERE id = $1',
      [orderId, sb.clock.now()],
    );
    expect(await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', [orderId])).toEqual([]);
    const version = (await order()).version;
    const retry = () => api(sb, P.buyer1, 'POST', '/v1/orders/' + orderId + '/cancel', { expectedVersion: version });
    if (path === 'worker') await drain(sb);
    if (path === 'buyer') expect(await retry()).toMatchObject({ status: 200, body: { status: 'canceled' } });
    if (path === 'race') {
      const holder = await sb.deps.pool.connect();
      let competing: Promise<[PromiseSettledResult<Awaited<ReturnType<typeof retry>>>, PromiseSettledResult<number>]> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [orderId]);
        const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        competing = Promise.allSettled([retry(), drain(sb)]);
        await vi.waitFor(async () => {
          const [waiting] = await rows(`SELECT count(*)::int AS n, bool_or($1 = ANY(pg_blocking_pids(pid))) AS blocked
            FROM pg_stat_activity WHERE wait_event_type = 'Lock'
              AND query LIKE '%FROM seller_orders WHERE id = $1 FOR UPDATE%'`, [pid]);
          expect(waiting).toEqual({ n: 2, blocked: true });
        }, { timeout: 3500, interval: 25 });
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
      }
      expect(await competing).toMatchObject([
        { status: 'fulfilled', value: { status: 200, body: { status: 'canceled' } } }, { status: 'fulfilled' },
      ]);
    }
    expect(await retry()).toMatchObject({ status: 200, body: { status: 'canceled' } });
    await drain(sb);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ available: 1, held: 0 });
    expect(await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', [orderId])).toEqual([]);
    expect(await rows("SELECT status, result FROM operations WHERE subject_id = $1 AND kind = 'order.payment'", [orderId]))
      .toEqual([{ status: 'failed', result: { orderId, status: 'canceled' } }]);
    expect(await rows('SELECT status FROM jobs WHERE operation_key = $1', ['payment.start:' + orderId + ':1']))
      .toEqual([{ status: 'done' }]);
    expect(await rows("SELECT id FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled'", [orderId])).toHaveLength(1);
    expect(await rows("SELECT id FROM notifications WHERE event_key = $1", ['order.canceled_by_customer:' + orderId])).toHaveLength(1);
    expect(sb.fake.calls.createCharge).toEqual([]);
  });

  it('keeps an unknown attempt without a dispatch timestamp in cancellation reconciliation', async () => {
    const a = (await prepared())!;
    await sb.deps.pool.query("UPDATE payment_attempts SET status = 'unknown' WHERE id = $1", [a.id]);
    expect((await cancel()).body).toMatchObject({ status: 'accepted', cancellationRequested: true });
    await drain(sb);
    expect((await attempt()).status).toBe('unknown');
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 1 });
    expect(sb.fake.calls.createCharge).toEqual([]);
  });

  it.each([false, true])('recovers a dispatch without a second charge when the original object is known: %s', async (known) => {
    const a = (await prepared())!;
    expect(await txn(tx => claimDispatch(tx, a.id, sb.clock.now()))).toBe(true);
    const payment = await sb.fake.createCharge(chargeRequestFor(a));
    if (known) await sb.deps.pool.query('UPDATE payment_attempts SET provider_object_id = $2 WHERE id = $1', [a.id, payment.objectId]);
    const replay = vi.spyOn(sb.fake, 'replayCreate');
    const retrieve = vi.spyOn(sb.fake, 'retrievePayment');
    await drain(sb);
    expect(await order()).toMatchObject({ status: 'confirmed' });
    expect(sb.fake.chargeCount()).toBe(1);
    expect(replay).toHaveBeenCalledTimes(known ? 0 : 1);
    expect(retrieve).toHaveBeenCalledTimes(known ? 1 : 0);
  });

  it('requires the original operation key even for a known captured object, then confirms a valid retrieval once', async () => {
    const a = (await prepared())!;
    expect(await txn(tx => claimDispatch(tx, a.id, sb.clock.now()))).toBe(true);
    const captured = await sb.fake.createCharge(chargeRequestFor(a));
    await sb.deps.pool.query('UPDATE payment_attempts SET provider_object_id = $2 WHERE id = $1', [a.id, captured.objectId]);
    vi.spyOn(sb.fake, 'retrievePayment').mockResolvedValueOnce({ ...captured, operationKey: null });
    await drain(sb);
    expect(await order()).toMatchObject({ status: 'accepted', paymentStatus: 'unknown' });
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 1, onHand: 1 });
    expect(await rows('SELECT id FROM payables')).toEqual([]);
    expect(await rows('SELECT id FROM journals')).toEqual([]);
    expect(await rows('SELECT reason FROM payment_reconciliation_exceptions')).toEqual([{ reason: 'charge_key_mismatch' }]);
    expect(await rows('SELECT status FROM jobs WHERE operation_key = $1', ['payment.reconcile:' + a.id])).toEqual([{ status: 'ready' }]);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(await order()).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    expect(await rows("SELECT id FROM journals WHERE kind = 'capture'")).toHaveLength(1);
    expect(await rows('SELECT id FROM payables')).toHaveLength(1);
    expect(sb.fake.calls.createCharge).toHaveLength(1);
  });

  it('reconciles by attempt metadata at the provider retention boundary without replaying', async () => {
    const a = (await prepared())!;
    expect(await txn(tx => claimDispatch(tx, a.id, sb.clock.now()))).toBe(true);
    await sb.fake.createCharge(chargeRequestFor(a));
    sb.clock.advance(day);
    const replay = vi.spyOn(sb.fake, 'replayCreate');
    const reconcile = vi.spyOn(sb.fake, 'reconcilePayment');
    await drain(sb);
    expect(replay).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledWith({ provider: 'fake', account: sb.fake.account, environment: 'test', attemptId: a.id });
    expect(sb.fake.chargeCount()).toBe(1);
    expect(await order()).toMatchObject({ status: 'confirmed' });
  });

  it('replays the identical request when the provider captures but loses the actual worker reply', async () => {
    sb.fake.scriptCharges('lost_response');
    await drain(sb);
    const first = await attempt();
    expect(first).toMatchObject({ status: 'unknown', providerObjectId: null });
    expect(await order()).toMatchObject({ status: 'accepted', paymentStatus: 'unknown' });
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(sb.fake.chargeCount()).toBe(1);
    expect(sb.fake.calls.createCharge).toHaveLength(2);
    expect(sb.fake.calls.createCharge[1]).toEqual(sb.fake.calls.createCharge[0]);
    expect(await order()).toMatchObject({ status: 'confirmed' });
  });

  it('leaves an unknown dispatch unresolved when neither replay nor metadata can identify it', async () => {
    const a = (await prepared())!;
    expect(await txn(tx => claimDispatch(tx, a.id, sb.clock.now()))).toBe(true);
    // No provider call happened before the initiating worker stopped.
    await drain(sb);
    expect((await attempt()).status).toBe('unknown');
    sb.clock.advance(day);
    await drain(sb);
    expect((await attempt()).status).toBe('unknown');
    expect(sb.fake.calls.createCharge).toEqual([]);
  });

  it('keeps cancellation requested after an uncertain provider result and refunds one verified late capture', async () => {
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const a = await attempt();
    expect((await cancel()).body).toMatchObject({ status: 'accepted', cancellationRequested: true });
    sb.fake.scriptCancellations('uncertain');
    await drain(sb);
    expect(await order()).toMatchObject({ status: 'accepted', cancellationRequested: true });
    sb.fake.settleCharge(a.providerObjectId!, 'succeeded');
    expect((await deliverEvent(sb, 'charge.updated', a.providerObjectId!, 'late-capture')).status).toBe(200);
    expect((await deliverEvent(sb, 'charge.updated', a.providerObjectId!, 'late-capture')).body.duplicate).toBe(true);
    await drain(sb);
    expect(await order()).toMatchObject({ status: 'canceled', paymentStatus: 'succeeded',
      payment: { refunds: [expect.objectContaining({ status: 'settled', amountMinor: 2120 })] } });
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    expect(await rows("SELECT kind FROM journals WHERE kind IN ('capture', 'capture_to_return', 'refund_settled') ORDER BY kind"))
      .toEqual([{ kind: 'capture_to_return' }, { kind: 'refund_settled' }]);
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 0 });
  });

  it('allocates one 920 reservation under contention after 1200 is already owed', async () => {
    const unsent = (await prepared())!;
    await expect(txn(tx => requestRefund(tx, refund(unsent.id, 1)))).rejects.toThrow('refund_capture_mismatch');
    await drain(sb);
    const a = await attempt();
    await txn(tx => requestRefund(tx, refund(a.id, 1200)));
    const holder = await sb.deps.pool.connect();
    let pending: Promise<PromiseSettledResult<Awaited<ReturnType<typeof requestRefund>>>[]> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM payment_attempts WHERE id = $1 FOR UPDATE', [a.id]);
      const pid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending = Promise.allSettled([
        txn(tx => requestRefund(tx, refund(a.id, 920))), txn(tx => requestRefund(tx, refund(a.id, 920))),
      ]);
      await vi.waitFor(async () => {
        const [waiting] = await rows(`SELECT count(*)::int AS n, bool_or($1 = ANY(pg_blocking_pids(pid))) AS blocked
          FROM pg_stat_activity WHERE wait_event_type = 'Lock'
          AND query LIKE '%FROM payment_attempts WHERE id = $1 FOR UPDATE%'`, [pid]);
        expect(waiting).toEqual({ n: 2, blocked: true });
      }, { timeout: 3500, interval: 25 });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const competing = await pending!;
    expect(competing.map(r => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await rows('SELECT amount_minor FROM refund_reservations ORDER BY amount_minor')).toEqual([{ amount_minor: 920 }, { amount_minor: 1200 }]);
    for (const override of [{ currency: 'GBP' }, { sellerOrderId: randomUUID() }, { attemptId: randomUUID() }]) {
      await expect(txn(tx => requestRefund(tx, { ...refund(a.id, 1), ...override }))).rejects.toThrow();
    }
  });

  it('resends a verified failed refund once using its existing reservation and a fresh attempt key', async () => {
    await drain(sb);
    const a = await attempt();
    sb.fake.scriptRefunds('fail');
    const { refundId } = await txn(tx => requestRefund(tx, refund(a.id, 1200)));
    await drain(sb);
    const retries = await Promise.all([txn(tx => resendRefund(tx, { refundId, now: sb.clock.now() })),
      txn(tx => resendRefund(tx, { refundId, now: sb.clock.now() }))]);
    expect(retries[0].refundId).toBe(retries[1].refundId);
    expect(retries.map(r => r.created).sort()).toEqual([false, true]);
    await drain(sb);
    expect(await rows('SELECT amount_minor FROM refund_reservations')).toEqual([{ amount_minor: 1200 }]);
    expect((await rows('SELECT status, operation_key FROM refunds ORDER BY attempt_no')).map(r => r.status)).toEqual(['superseded','settled']);
    expect(new Set(sb.fake.calls.createRefund.map(r => r.operationKey)).size).toBe(2);
    expect(await rows("SELECT id FROM journals WHERE kind='refund_settled'")).toHaveLength(1);
    await expect(txn(tx => requestRefund(tx, refund(a.id, 921)))).rejects.toThrow();
  });

  it('keeps equal refunds apart and durably rejects a wrong charge or currency for the right refund identity', async () => {
    await drain(sb);
    const a = await attempt();
    sb.fake.scriptRefunds('pending', 'pending');
    await txn(tx => requestRefund(tx, refund(a.id, 400)));
    await txn(tx => requestRefund(tx, refund(a.id, 400)));
    await drain(sb);
    const [one, two] = await rows('SELECT id, provider_object_id FROM refunds ORDER BY id');
    const snapshot = await sb.fake.retrieveRefund(two.provider_object_id);
    await txn(tx => applyRefundSnapshot(tx, { snapshot: { ...snapshot, chargeObjectId: 'pi_wrong' }, now: sb.clock.now() }));
    await txn(tx => applyRefundSnapshot(tx, { snapshot: { ...snapshot, currency: 'GBP' }, now: sb.clock.now() }));
    expect(await rows("SELECT reason FROM payment_reconciliation_exceptions ORDER BY reason")).toEqual([{ reason: 'refund_charge_mismatch' }, { reason: 'refund_currency_mismatch' }]);
    sb.fake.settleRefund(two.provider_object_id, 'succeeded');
    await deliverEvent(sb, 'refund.updated', two.provider_object_id);
    await drain(sb);
    expect(await rows('SELECT id, status FROM refunds ORDER BY id')).toEqual([
      { id: one.id, status: 'processing' }, { id: two.id, status: 'settled' },
    ]);
  });

  it('does not acknowledge a bad signature or persist a raw event body', async () => {
    const response = await sb.app.inject({ method: 'POST', url: '/v1/provider-events/fake',
      headers: { 'content-type': 'application/json', 'x-fake-signature': '0'.repeat(64) }, payload: '{"id":"invalid"}' });
    expect(response.statusCode).toBe(400);
    expect(await rows('SELECT id FROM provider_events')).toEqual([]);
  });

  it('retries an unknown refund on the same identity after the original reply is lost', async () => {
    await drain(sb);
    const a = await attempt();
    sb.fake.scriptRefunds('lost_response');
    await txn(tx => requestRefund(tx, refund(a.id, 400)));
    await drain(sb);
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    expect(await rows('SELECT status FROM refunds')).toEqual([{ status: 'settled' }]);
    expect(sb.fake.calls.createRefund).toHaveLength(2);
    expect(sb.fake.calls.createRefund[1]).toEqual(sb.fake.calls.createRefund[0]);
  });

  it('does not apply a valid different refund returned synchronously and retries its original request', async () => {
    await drain(sb);
    const capture = await attempt();
    sb.fake.scriptRefunds('pending');
    const b = await txn(tx => requestRefund(tx, refund(capture.id, 400)));
    await drain(sb);
    const [beforeB] = await rows('SELECT status, provider_object_id, operation_key FROM refunds WHERE id = $1', [b.refundId]);
    sb.fake.settleRefund(beforeB.provider_object_id, 'succeeded');
    const wrong = await sb.fake.retrieveRefund(beforeB.provider_object_id);
    const a = await txn(tx => requestRefund(tx, refund(capture.id, 400)));
    const original = sb.fake.createRefund.bind(sb.fake);
    vi.spyOn(sb.fake, 'createRefund').mockImplementationOnce(async request => {
      await original(request);
      return wrong;
    });
    await drain(sb);
    const [pendingA] = await rows('SELECT status, provider_object_id, operation_key FROM refunds WHERE id = $1', [a.refundId]);
    expect(pendingA).toMatchObject({ status: 'processing', provider_object_id: null });
    expect(await rows('SELECT status, provider_object_id, operation_key FROM refunds WHERE id = $1', [b.refundId])).toEqual([beforeB]);
    expect(await rows('SELECT status, attempts FROM jobs WHERE operation_key = $1', [pendingA.operation_key]))
      .toEqual([{ status: 'ready', attempts: 1 }]);
    expect(await rows("SELECT id FROM journals WHERE kind = 'refund_settled'")).toEqual([]);
    expect(await rows('SELECT reason FROM payment_reconciliation_exceptions')).toEqual([{ reason: 'refund_identity_mismatch' }]);

    expect((await deliverEvent(sb, 'refund.updated', beforeB.provider_object_id)).status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT status FROM refunds WHERE id = $1', [b.refundId])).toEqual([{ status: 'settled' }]);
    sb.clock.advance(PAYMENT_POLICY.reconcileFirstDelayMs);
    await drain(sb);
    const [settledA] = await rows('SELECT status, provider_object_id, operation_key FROM refunds WHERE id = $1', [a.refundId]);
    expect(settledA).toMatchObject({ status: 'settled', operation_key: pendingA.operation_key });
    expect(settledA.provider_object_id).not.toBe(beforeB.provider_object_id);
    const sendsA = sb.fake.calls.createRefund.filter(request => request.refundAttemptId === a.refundId);
    expect(sendsA).toHaveLength(2);
    expect(sendsA[0]).toEqual(sendsA[1]);
    expect(await rows("SELECT id FROM journals WHERE kind = 'refund_settled'")).toHaveLength(2);
    expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(2);
    expect(await rows('SELECT id FROM refunds')).toHaveLength(2);
  });

  it('uses the clock after the actual stock wait and returns a capture arriving at the retry cutoff', async () => {
    const a = (await prepared())!;
    expect(await txn(tx => claimDispatch(tx, a.id, sb.clock.now()))).toBe(true);
    const payment = await sb.fake.createCharge(chargeRequestFor(a));
    const cutoff = new Date(+sb.clock.now() + 1000);
    await sb.deps.pool.query('UPDATE seller_orders SET retry_deadline_at = $2 WHERE id = $1', [orderId, cutoff]);
    const blocker = await sb.deps.pool.connect();
    let pending: Promise<string> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE', [C.listings.brownies]);
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending = txn(tx => applyChargeSnapshot(tx, sb.deps, { attemptId: a.id, snapshot: payment }));
      void pending.catch(() => undefined);
      await vi.waitFor(async () => {
        const found = await rows('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS blocked', [pid]);
        expect(found[0].blocked).toBe(true);
      }, { timeout: 3500, interval: 25 });
      sb.clock.set(cutoff.toISOString());
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    expect(await pending).toBe('refund_queued');
    await drain(sb);
    expect(await order()).toMatchObject({ status: 'canceled', payment: { refunds: [expect.objectContaining({ status: 'settled' })] } });
    expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 0 });
    expect(await rows('SELECT id FROM payables')).toEqual([]);
  });
});
