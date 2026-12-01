import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../src/db/pool';
import { jobHandlers } from '../src/jobs/registry';
import { getAvailability } from '../src/modules/inventory/stock';
import { ACCOUNTS, accountBalance } from '../src/modules/ledger/journals';
import { claimDispatch, prepareAttempt } from '../src/modules/payments/attempts';
import { runDueJobs } from '../src/platform/jobs';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const brownies = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const cutoff = '2026-12-07T15:10:00.000Z';
const beforeCutoff = '2026-12-07T15:09:59.999Z';

beforeEach(async () => {
  ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
  await setupPayment(sb, P.buyer1);
  await setupPayment(sb, P.buyer2);
});

afterEach(async () => { await sb?.app.close(); });

async function acceptedOrder(): Promise<string> {
  const checkout = await checkoutOne(sb, P.buyer1, brownies);
  expect(checkout.status).toBe(201);
  const id = checkout.body.orders[0].sellerOrderId;
  await releaseToMaker(sb);
  expect((await accept(sb, P.makerA, id)).status).toBe(202);
  await drain(sb);
  return id;
}

const order = async (id: string) => (await getOrderAs(sb, P.buyer1, id)).body;
const retry = (id: string, body = {}, key?: string, person: string = P.buyer1) =>
  api(sb, person, 'POST', '/v1/orders/' + id + '/payment-retry', body, { idempotencyKey: key });
const action = (id: string, person: string | null = P.buyer1) => api(sb, person, 'GET', '/v1/orders/' + id + '/payment-action');
const completeAction = (id: string, person: string = P.buyer1) => api(sb, person, 'POST', '/v1/orders/' + id + '/payment-action/complete', {});
const cancel = async (id: string) =>
  api(sb, P.buyer1, 'POST', '/v1/orders/' + id + '/cancel', { expectedVersion: (await order(id)).version });
const attempt = async (id: string, n = 1) => (await sb.deps.pool.query(
  'SELECT * FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = $2', [id, n])).rows[0];
const stock = () => getAvailability(sb.deps.pool, C.listings.brownies);
const count = async (sql: string, values: unknown[]) => (await sb.deps.pool.query<{ n: number }>(sql, values)).rows[0].n;
const actionPromptCount = (id: string) => count(
  "SELECT count(*)::int AS n FROM notifications WHERE kind = 'payment.action_required' AND payload->>'orderId' = $1", [id]);
const postponeExpiry = () => sb.deps.pool.query(
  "UPDATE jobs SET due_at = '2026-12-07T16:00:00Z' WHERE kind = 'order.retry_expiry'");

async function acrossOrderCutoff<T>(id: string, start: () => Promise<T>) {
  const holder = await sb.deps.pool.connect();
  let work: Promise<T> | undefined;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [id]);
    const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    sb.clock.set(beforeCutoff);
    work = start();
    void work.catch(() => undefined);
    await vi.waitFor(async () => {
      expect(await count('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).toBeGreaterThan(0);
    }, { timeout: 3500, interval: 25 });
    sb.clock.set(cutoff);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  return await work!;
}

describe('definite failure and retry', () => {
  it('keeps stock for five minutes and confirms a linked retry with a new operation and stable key', async () => {
    sb.fake.scriptCharges('fail', 'succeed');
    const id = await acceptedOrder();
    const first = await attempt(id);
    const customer = await order(id);
    expect(customer).toMatchObject({ status: 'accepted', paymentStatus: 'definite_failure', deadlines: { retryDeadlineAt: cutoff } });
    expect(customer.nextActions).toEqual(['cancel', 'retry_payment']);
    expect(await stock()).toMatchObject({ onHand: 1, held: 1, available: 0 });
    sb.clock.advance(120_000);
    const receipt = await retry(id);
    expect(receipt).toMatchObject({ status: 202, body: { operationId: expect.any(String), order: { paymentStatus: 'processing' } } });
    await drain(sb);
    const second = await attempt(id, 2);
    expect(second).toMatchObject({
      predecessor_id: first.id, operation_id: receipt.body.operationId, operation_key: 'payment.start:' + id + ':2',
      payment_method_ref: first.payment_method_ref, amount_minor: first.amount_minor, currency: first.currency,
    });
    expect(second.operation_id).not.toBe(first.operation_id);
    expect(await order(id)).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    expect(sb.fake.calls.createCharge.map(call => call.operationKey)).toEqual([first.operation_key, second.operation_key]);
    expect(await stock()).toMatchObject({ onHand: 0, held: 0 });
  });

  it('releases stock when the window ends without a retry', async () => {
    sb.fake.scriptCharges('fail');
    const id = await acceptedOrder();
    sb.clock.set(cutoff);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired' });
    expect(await stock()).toMatchObject({ onHand: 1, held: 0, available: 1 });
    expect((await retry(id)).status).toBe(409);
  });

  it('opens the window when the first create verifies it never reached the provider', async () => {
    sb.fake.scriptCharges('transport_error', 'succeed');
    const id = await acceptedOrder();
    expect(await attempt(id)).toMatchObject({ status: 'definite_failure', failure_code: 'payment_not_dispatched', provider_object_id: null });
    expect(await order(id)).toMatchObject({ status: 'accepted', paymentStatus: 'definite_failure', deadlines: { retryDeadlineAt: cutoff } });
    expect(await stock()).toMatchObject({ held: 1 });
    expect((await retry(id)).status).toBe(202);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    expect(sb.fake.chargeCount()).toBe(1);
  });

  it('releases immediately when the only retry fails', async () => {
    sb.fake.scriptCharges('fail', 'fail');
    const id = await acceptedOrder();
    expect((await retry(id)).status).toBe(202);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_failed' });
    expect(await stock()).toMatchObject({ onHand: 1, held: 0, available: 1 });
    expect(await count('SELECT count(*)::int AS n FROM payment_attempts WHERE seller_order_id = $1', [id])).toBe(2);
  });

  it('uses now < deadline at the exact boundary', async () => {
    sb.fake.scriptCharges('fail');
    const id = await acceptedOrder();
    sb.clock.set(cutoff);
    expect(await retry(id)).toMatchObject({ status: 410, body: { error: { code: 'retry_window_expired' } } });
    sb.clock.set(beforeCutoff);
    expect((await retry(id)).status).toBe(202);
  });

  it('uses the clock after an actual order lock wait for retry eligibility', async () => {
    sb.fake.scriptCharges('fail');
    const id = await acceptedOrder();
    expect(await acrossOrderCutoff(id, () => retry(id))).toMatchObject({
      status: 410, body: { error: { code: 'retry_window_expired' } },
    });
    expect(await count("SELECT count(*)::int AS n FROM operations WHERE subject_id = $1 AND kind = 'order.payment'", [id])).toBe(1);
  });

  it('allows two simultaneous retry requests to create only one pending operation and replays the committed command', async () => {
    sb.fake.scriptCharges('fail', 'succeed');
    const id = await acceptedOrder();
    const keys = [randomUUID(), randomUUID()];
    const replies = await Promise.all(keys.map(key => retry(id, {}, key)));
    const winnerIndex = replies.findIndex(result => result.status === 202);
    expect(replies.map(r => r.status).sort()).toEqual([202, 409]);
    expect(replies[1 - winnerIndex].body.error.code).toBe('attempt_in_progress');
    await drain(sb);
    const replay = await retry(id, {}, keys[winnerIndex]);
    expect(replay).toMatchObject({ status: 202, body: replies[winnerIndex].body, headers: { 'idempotent-replayed': 'true' } });
    expect(sb.fake.calls.createCharge).toHaveLength(2);
  });

  it('accepts only the order owner and a verified method owned by that customer', async () => {
    sb.fake.scriptCharges('fail', 'succeed');
    const id = await acceptedOrder();
    expect((await retry(id, {}, undefined, P.buyer2)).status).toBe(404);
    const otherCard = 'pm_fake_other_card';
    await sb.deps.pool.query('INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2)', [P.buyer2, otherCard]);
    expect(await retry(id, { paymentMethodRef: otherCard })).toMatchObject({
      status: 422, body: { error: { code: 'payment_method_not_owned' } },
    });
    expect(await count("SELECT count(*)::int AS n FROM operations WHERE subject_id = $1 AND kind = 'order.payment'", [id])).toBe(1);
    await sb.deps.pool.query('INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2)', [P.buyer1, otherCard]);
    expect((await retry(id, { paymentMethodRef: otherCard })).status).toBe(202);
    await drain(sb);
    expect((await attempt(id, 2)).payment_method_ref).toBe(otherCard);
    expect(sb.fake.calls.createCharge[1].paymentMethodRef).toBe(otherCard);
    expect((await order(id)).status).toBe('confirmed');
  });

  it.each(['expiry first', 'start first', 'prepared dispatch waits'] as const)(
    'abandons an expired queued retry with zero provider calls: %s', async race => {
      sb.fake.scriptCharges('fail', 'succeed');
      const id = await acceptedOrder();
      const res = await retry(id);
      expect(res.status).toBe(202);
      const operationId = res.body.operationId;
      const first = await attempt(id);
      const prep = () => withTx(sb.deps.pool, tx => prepareAttempt(tx, {
        orderId: id, operationId, attemptNo: 2, predecessorId: first.id, now: sb.clock.now(),
      }, sb.deps));

      const read = vi.spyOn(sb.fake, 'retrievePayment');
      const reconcile = vi.spyOn(sb.fake, 'reconcilePayment');
      const create = vi.spyOn(sb.fake, 'createCharge');
      const run = () => runDueJobs(sb.deps, jobHandlers, { limit: 1 });
      if (race === 'expiry first') {
        sb.clock.set(cutoff);
        await runDueJobs(sb.deps, jobHandlers, { fenced: true });
      } else {
        await postponeExpiry();
        if (race === 'prepared dispatch waits') {
          const prepared = await prep();
          expect(prepared).not.toBeNull();
          const claim = () => withTx(sb.deps.pool, tx => claimDispatch(tx, prepared!.id, () => sb.clock.now()));
          expect(await acrossOrderCutoff(id, claim)).toBe(false);
        } else {
          sb.clock.set(cutoff);
          await run();
        }
      }
      await drain(sb);
      expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired' });
      expect(await api(sb, P.buyer1, 'GET', '/v1/operations/' + operationId)).toMatchObject({
        status: 200, body: { status: 'abandoned', result: { code: 'payment_retry_expired' } },
      });
      if (race === 'prepared dispatch waits') expect(await attempt(id, 2)).toMatchObject({ status: 'suppressed', dispatched_at: null });
      else expect(await attempt(id, 2)).toBeUndefined();
      expect(await stock()).toMatchObject({ onHand: 1, held: 0, available: 1 });
      expect(create).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
    },
  );

  it('reconciles a prior dispatch marker after the deadline without issuing or replaying create', async () => {
    sb.fake.scriptCharges('fail');
    const id = await acceptedOrder();
    const res = await retry(id);
    expect(res.status).toBe(202);
    const first = await attempt(id);
    await withTx(sb.deps.pool, async tx => {
      const second = await prepareAttempt(tx, { orderId: id, operationId: res.body.operationId, attemptNo: 2,
        predecessorId: first.id, now: sb.clock.now() }, sb.deps);
      expect(await claimDispatch(tx, second!.id, () => sb.clock.now())).toBe(true);
    });
    const replay = vi.spyOn(sb.fake, 'replayCreate');
    const reconcile = vi.spyOn(sb.fake, 'reconcilePayment');
    const create = vi.spyOn(sb.fake, 'createCharge');
    sb.clock.set(cutoff);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired' });
    expect(await attempt(id, 2)).toMatchObject({ status: 'unknown', provider_object_id: null });
    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ attemptId: (await attempt(id, 2)).id }));
    expect(replay).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('unknown payment and late captures', () => {
  it('keeps an unknown attempt and recovers using its original economic identity', async () => {
    sb.fake.scriptCharges('lost_response');
    const id = await acceptedOrder();
    expect((await order(id)).paymentStatus).toBe('unknown');
    expect(await retry(id)).toMatchObject({ status: 409, body: { error: { code: 'attempt_in_progress' } } });
    sb.clock.advance(30_000);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    expect(sb.fake.chargeCount()).toBe(1);
    expect(sb.fake.calls.createCharge).toEqual([sb.fake.calls.createCharge[0], sb.fake.calls.createCharge[0]]);
  });

  it('turns an in-flight cancellation into a single refund of the original charge', async () => {
    sb.fake.scriptCharges('processing');
    const id = await acceptedOrder();
    expect((await cancel(id)).body).toMatchObject({ status: 'accepted', cancellationRequested: true, nextActions: [] });
    const pi = (await attempt(id)).provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel', payment: {
      refunds: [expect.objectContaining({ amountMinor: 2120, status: 'settled', reason: 'canceled_during_payment' })],
    } });
    expect(await stock()).toMatchObject({ available: 1, held: 0 });
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it.each(['expiry wins', 'expiry delayed', 'actual order lock wait'] as const)('returns one late retry capture when %s', async race => {
    sb.fake.scriptCharges('fail', 'processing');
    const id = await acceptedOrder();
    expect((await retry(id)).status).toBe(202);
    await drain(sb);
    if (race !== 'expiry wins') await postponeExpiry();
    if (race !== 'actual order lock wait') sb.clock.set(cutoff);
    if (race === 'expiry wins') {
      await runDueJobs(sb.deps, jobHandlers, { fenced: true });
      expect(await stock()).toMatchObject({ available: 1, held: 0 });
      expect((await checkoutOne(sb, P.buyer2, brownies)).status).toBe(201);
    }
    const pi = (await attempt(id, 2)).provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    if (race === 'actual order lock wait') await acrossOrderCutoff(id, () => drain(sb));
    else await drain(sb);
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired', payment: {
      refunds: [expect.objectContaining({ amountMinor: 2120, status: 'settled', reason: 'retry_window_ended' })],
    } });
    expect(await stock()).toMatchObject({ onHand: 1, held: race === 'expiry wins' ? 1 : 0 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.refundObligation)).toBe(0);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.commissionRevenue)).toBe(0);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it('does not open another bank verification window for a retry after expiry', async () => {
    sb.fake.scriptCharges('fail', 'processing');
    const id = await acceptedOrder();
    expect((await retry(id)).status).toBe(202);
    await drain(sb);
    await postponeExpiry();
    sb.clock.set(cutoff);
    const pi = (await attempt(id, 2)).provider_object_id;
    sb.fake.requireAction(pi);
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'payment_retry_expired',
      deadlines: { retryDeadlineAt: cutoff }, nextActions: [] });
    expect(await actionPromptCount(id)).toBe(0);
    sb.fake.settleCharge(pi, 'succeeded');
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    expect((await order(id)).payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled' })]);
  });
});

describe('bank verification', () => {
  it('shows only the owner the live bank step and completes the same intent once', async () => {
    sb.fake.scriptCharges('requires_action');
    const id = await acceptedOrder();
    expect(await order(id)).toMatchObject({ status: 'accepted', paymentStatus: 'action_required', deadlines: { retryDeadlineAt: cutoff },
      nextActions: ['cancel', 'complete_payment_action'] });
    const available = await action(id);
    expect(available).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' }, body: {
      provider: 'fake', clientSecret: expect.stringContaining('_secret_sandbox'), paymentMethodRef: 'pm_fake_visa', until: cutoff,
    } });
    expect((await action(id, null)).status).toBe(401);
    expect((await action(id, P.buyer2)).status).toBe(404);
    expect((await completeAction(id, P.buyer2)).status).toBe(404);
    expect((await retry(id)).body.error.code).toBe('attempt_in_progress');
    const pi = (await attempt(id)).provider_object_id;
    sb.fake.settleCharge(pi, 'succeeded');
    expect((await completeAction(id)).status).toBe(202);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    expect(sb.fake.chargeCount()).toBe(1);
    const { rows: [{ present }] } = await sb.deps.pool.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM payment_attempts WHERE strpos(to_jsonb(payment_attempts)::text, $1) > 0
        UNION ALL SELECT 1 FROM notifications WHERE strpos(payload::text, $1) > 0
        UNION ALL SELECT 1 FROM commands WHERE strpos(response::text, $1) > 0
        UNION ALL SELECT 1 FROM jobs WHERE strpos(payload::text, $1) > 0
      ) AS present`, [available.body.clientSecret]);
    expect(present).toBe(false);
  });

  it('sets one ordinary five-minute retry window from a verified bank failure and accepts a verified replacement card', async () => {
    sb.fake.scriptCharges('requires_action', 'succeed');
    const id = await acceptedOrder();
    sb.clock.advance(120_000);
    sb.fake.settleCharge((await attempt(id)).provider_object_id, 'failed');
    expect((await completeAction(id)).status).toBe(202);
    await drain(sb);
    expect(await order(id)).toMatchObject({ deadlines: { retryDeadlineAt: '2026-12-07T15:12:00.000Z' },
      nextActions: ['cancel', 'retry_payment'] });
    await sb.deps.pool.query('INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2)', [P.buyer1, 'pm_fake_switch']);
    sb.clock.set(cutoff);
    await drain(sb);
    expect((await retry(id, { paymentMethodRef: 'pm_fake_switch' })).status).toBe(202);
    await drain(sb);
    expect((await attempt(id, 2)).payment_method_ref).toBe('pm_fake_switch');
    expect((await order(id)).status).toBe('confirmed');
  });

  it.each(['cancel first', 'action first'] as const)('cancels the original intent without a prompt after cancellation: %s', async race => {
    sb.fake.scriptCharges(race === 'action first' ? 'requires_action' : 'processing');
    const id = await acceptedOrder();
    const pi = (await attempt(id)).provider_object_id;
    const sentBeforeCancel = race === 'action first' ? 1 : 0;
    expect(await actionPromptCount(id)).toBe(sentBeforeCancel);
    expect((await cancel(id)).body).toMatchObject({ cancellationRequested: true, nextActions: [] });
    if (race === 'cancel first') {
      // Observe the action event before letting the already queued cancellation reach the provider.
      await sb.deps.pool.query('UPDATE jobs SET due_at = $2 WHERE operation_key = $1',
        ['payment.cancel:' + (await attempt(id)).id, new Date(+sb.clock.now() + 1)]);
      sb.fake.requireAction(pi);
      await deliverEvent(sb, 'charge.updated', pi);
      await drain(sb);
      expect((await attempt(id)).status).toBe('action_required');
      expect(await actionPromptCount(id)).toBe(0);
      sb.clock.advance(1);
    }
    expect((await action(id)).status).toBe(409);
    const cancellation = vi.spyOn(sb.fake, 'cancelPayment');
    await drain(sb);
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    expect(cancellation).toHaveBeenCalledWith(pi);
    expect((await sb.fake.retrievePayment(pi)).status).toBe('canceled');
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [] });
    expect(await actionPromptCount(id)).toBe(sentBeforeCancel);
    expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled'", [id])).toBe(1);
    expect(await stock()).toMatchObject({ onHand: 1, held: 0, available: 1 });
  });

  it('keeps an uncertain action cancellation pending and retries cancellation against the same intent', async () => {
    sb.fake.scriptCharges('requires_action');
    sb.fake.scriptCancellations('uncertain');
    const id = await acceptedOrder();
    const pi = (await attempt(id)).provider_object_id;
    const cancellation = vi.spyOn(sb.fake, 'cancelPayment');
    await cancel(id);
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'accepted', cancellationRequested: true, nextActions: [] });
    expect(await stock()).toMatchObject({ held: 1 });
    expect((await action(id)).status).toBe(409);
    sb.clock.set(cutoff);
    await runDueJobs(sb.deps, jobHandlers, { fenced: true });
    expect(await order(id)).toMatchObject({ status: 'accepted', cancellationRequested: true });
    await drain(sb);
    expect(await order(id)).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel' });
    expect(cancellation).toHaveBeenCalledTimes(2);
    expect(cancellation.mock.calls).toEqual([[pi], [pi]]);
    expect(await stock()).toMatchObject({ onHand: 1, held: 0, available: 1 });
  });

  it('runs already_captured through the one-refund path when a bank capture wins the cancellation call', async () => {
    sb.fake.scriptCharges('requires_action');
    const id = await acceptedOrder();
    const pi = (await attempt(id)).provider_object_id;
    const cancelPayment = sb.fake.cancelPayment.bind(sb.fake);
    const cancellation = vi.spyOn(sb.fake, 'cancelPayment').mockImplementationOnce(async objectId => {
      sb.fake.settleCharge(objectId, 'succeeded');
      return cancelPayment(objectId);
    });
    await cancel(id);
    await drain(sb);
    await deliverEvent(sb, 'charge.updated', pi);
    await drain(sb);
    expect(await cancellation.mock.results[0].value).toBe('already_captured');
    expect(await order(id)).toMatchObject({ status: 'canceled', payment: {
      refunds: [expect.objectContaining({ amountMinor: 2120, status: 'settled', reason: 'canceled_during_payment' })],
    } });
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    expect(await stock()).toMatchObject({ onHand: 1, held: 0, available: 1 });
  });

  it.each(['cancellation', 'deadline'] as const)('returns 409 with no client secret when %s wins during a slow read', async race => {
    sb.fake.scriptCharges('requires_action');
    const id = await acceptedOrder();
    const pi = (await attempt(id)).provider_object_id;
    const loaded = await sb.fake.retrievePayment(pi);
    let readStarted!: () => void;
    const started = new Promise<void>(resolve => { readStarted = resolve; });
    let releaseRead!: () => void;
    const release = new Promise<void>(resolve => { releaseRead = resolve; });
    vi.spyOn(sb.fake, 'retrievePayment').mockImplementationOnce(async () => {
      readStarted();
      await release;
      return loaded;
    });
    const reading = action(id);
    try {
      await Promise.race([started, reading.then(() => { throw new Error('bank-action route did not read the provider'); })]);
      if (race === 'cancellation') {
        // This must commit while the GET is still waiting on provider I/O.
        expect((await cancel(id)).body).toMatchObject({ cancellationRequested: true });
        await drain(sb);
        expect(await order(id)).toMatchObject({ status: 'canceled' });
      } else {
        sb.clock.set(cutoff);
      }
    } finally {
      releaseRead();
    }
    const response = await reading;
    expect(response).toMatchObject({ status: 409, body: { error: { code: 'payment_action_unavailable' } } });
    expect(JSON.stringify(response.body)).not.toContain(loaded.clientSecret);
    expect(race === 'cancellation' ? (await completeAction(id)).status : (await action(id)).status).toBe(409);
  });
});
