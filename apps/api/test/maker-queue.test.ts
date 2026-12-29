import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../src/db/pool';
import { jobHandlers } from '../src/jobs/registry';
import { getAvailability } from '../src/modules/inventory/stock';
import { orderRoutes } from '../src/modules/orders/routes';
import { applyChargeSnapshot } from '../src/modules/payments/attempts';
import { claimJobs, runDueJobs } from '../src/platform/jobs';
import { accept, api, checkout, checkoutOne, deliverEvent, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import type { AppDeps } from '../src/worker-deps';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const START = '2026-12-07T15:00:00.000Z';
const RELEASE = '2026-12-07T15:05:00.000Z';
const DEADLINE = '2026-12-07T15:35:00.000Z';
const BROWNIES = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const EXPIRY = 'order.response_expiry';

describe('maker queue wiring (database-free)', () => {
  it('registers the maker routes on the existing order module', async () => {
    const app = Fastify();
    try {
      await orderRoutes(app, {} as AppDeps);
      const routes = [
        { method: 'GET', url: '/v1/maker/orders' },
        { method: 'POST', url: '/v1/orders/:orderId/accept' },
        { method: 'POST', url: '/v1/orders/:orderId/decline' },
        { method: 'GET', url: '/v1/operations/:operationId' },
      ] as const;
      expect(routes.map((route) => app.hasRoute(route))).toEqual([true, true, true, true]);
    } finally {
      await app.close();
    }
  });

  it('registers the local expiry handler', () => {
    expect(jobHandlers[EXPIRY]).toBeTypeOf('function');
  });
});

describe('maker queue with owned PostgreSQL', () => {
  let sb: Sandbox;
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: START }));
    await setupPayment(sb, P.buyer1);
  });
  afterEach(async () => {
    await sb?.app.close();
  });

  const queue = (personId: string = P.makerA) => api(sb, personId, 'GET', '/v1/maker/orders');
  const replyTo = (verb: 'accept' | 'decline', orderId: string, personId: string = P.makerA, expectedVersion = 2, idempotencyKey?: string) =>
    api(sb, personId, 'POST', `/v1/orders/${orderId}/${verb}`, {
      expectedVersion, ...(verb === 'decline' ? { reason: 'Oven unavailable' } : {}),
    }, { idempotencyKey });
  const cancel = (orderId: string, expectedVersion: number) =>
    api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion });
  const localJobs = () => drain(sb, { fenced: true });
  const count = async (sql: string, ...params: unknown[]) =>
    (await sb.deps.pool.query<{ n: number }>(sql, params)).rows[0].n;
  const buyerAlerts = async (orderId: string) =>
    (await sb.deps.pool.query<{ kind: string }>(
      "SELECT kind FROM notifications WHERE recipient_id = $1 AND payload->>'orderId' = $2 AND kind <> 'order.submitted' ORDER BY kind",
      [P.buyer1, orderId],
    )).rows.map(({ kind }) => kind);

  async function placeBrownies(): Promise<string> {
    const response = await checkoutOne(sb, P.buyer1, BROWNIES);
    expect(response.status).toBe(201);
    return response.body.orders[0].sellerOrderId;
  }

  async function pendingBrownies(): Promise<string> {
    const orderId = await placeBrownies();
    await releaseToMaker(sb);
    return orderId;
  }

  /** A synthetic maker with no agreement/listing rows can model an ownership or market change. */
  async function reassignToTestMaker(orderId: string, { invoiced = false } = {}): Promise<string> {
    const { rows: [maker] } = await sb.deps.pool.query<{ id: string }>(
      `INSERT INTO makers (person_id, market_id, public_name, locality, status, created_at)
       VALUES ($1, $2, 'Synthetic maker', 'Synthetic locality', 'active', $3) RETURNING id`,
      [P.support, SANDBOX_IDS.markets.pilot, sb.clock.now()],
    );
    await withTx(sb.deps.pool, async (tx) => {
      // A cancellation writes the first invoice, which names the maker, so the database refuses this forged change. No route makes one.
      if (invoiced) await tx.query("SET LOCAL session_replication_role = 'replica'");
      await tx.query('UPDATE seller_orders SET maker_id = $2 WHERE id = $1', [orderId, maker.id]);
    });
    return maker.id;
  }

  /** Holds the row until the test observes a real waiting backend. */
  async function holdOrder(orderId: string) {
    const tx = await sb.deps.pool.connect();
    let released = false;
    try {
      await tx.query('BEGIN');
      const { rows } = await tx.query<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid FROM seller_orders WHERE id = $1 FOR UPDATE', [orderId],
      );
      return {
        pid: rows[0].pid,
        async release() {
          if (released) return;
          released = true;
          try { await tx.query('ROLLBACK'); } finally { tx.release(); }
        },
      };
    } catch (error) {
      try { await tx.query('ROLLBACK'); } finally { tx.release(); }
      throw error;
    }
  }

  async function untilOrderWaits(holder: { pid: number }, numberWaiting = 1) {
    await vi.waitFor(async () => {
      const { rows } = await sb.deps.pool.query<{ direct: boolean; waiting: number }>(
        `SELECT coalesce(bool_or($1 = ANY(pg_blocking_pids(pid))), false) AS direct, count(*)::int AS waiting
         FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%seller_orders%FOR UPDATE%'`,
        [holder.pid],
      );
      expect(rows[0].direct).toBe(true);
      expect(rows[0].waiting).toBeGreaterThanOrEqual(numberWaiting);
    }, { timeout: 5000, interval: 20 });
  }

  async function outcome(orderId: string) {
    const hold = await getAvailability(sb.deps.pool, C.listings.brownies);
    const current = await getOrderAs(sb, P.buyer1, orderId);
    const operations = await count("SELECT count(*) AS n FROM operations WHERE kind = 'order.payment' AND subject_id = $1", orderId);
    const jobs = await count("SELECT count(*) AS n FROM jobs WHERE kind = 'payment.start' AND payload->>'orderId' = $1", orderId);
    const attempts = await count('SELECT count(*) AS n FROM payment_attempts WHERE seller_order_id = $1', orderId);
    return { hold, current: current.body, operations, jobs, attempts };
  }

  it('shows the order and payable only to its maker after the five-minute release', async () => {
    const id = await placeBrownies();
    sb.clock.set('2026-12-07T15:04:59.999Z');
    await localJobs();
    expect(await queue()).toMatchObject({ status: 200, body: { orders: [] } });
    expect((await getOrderAs(sb, P.makerA, id)).status).toBe(404);
    expect((await replyTo('accept', id, P.makerA, 1)).status).toBe(404);
    expect((await replyTo('decline', id, P.makerA, 1)).status).toBe(404);
    expect(await count("SELECT count(*) AS n FROM jobs WHERE kind = $1", EXPIRY)).toBe(0);
    sb.clock.set(RELEASE);
    await localJobs();
    expect((await queue()).body.orders).toEqual([expect.objectContaining({
      id, status: 'maker_pending', nextActions: ['accept', 'decline'],
      totals: expect.objectContaining({ makerPayableMinor: 1680 }),
      deadlines: expect.objectContaining({ responseDeadlineAt: DEADLINE }),
    })]);
    expect((await queue(P.makerB)).body.orders).toEqual([]);
    expect((await queue(P.buyer1)).status).toBe(404);
    expect((await api(sb, null, 'GET', '/v1/maker/orders')).status).toBe(401);
  });

  it('never reveals a cancellation during the buffer, even after the release worker runs', async () => {
    const id = await placeBrownies();
    sb.clock.set('2026-12-07T15:04:59.999Z');
    expect((await cancel(id, 1)).status).toBe(200);
    sb.clock.set(RELEASE);
    await localJobs();
    expect((await queue()).body.orders).toEqual([]);
    expect((await getOrderAs(sb, P.makerA, id)).status).toBe(404);
    expect((await replyTo('accept', id)).status).toBe(404);
    expect((await replyTo('decline', id)).status).toBe(404);
    expect(await count("SELECT count(*) AS n FROM notifications WHERE recipient_id = $1 AND payload->>'orderId' = $2", P.makerA, id)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM jobs WHERE kind = $1", EXPIRY)).toBe(0);
    expect(await outcome(id)).toMatchObject({ hold: { available: 1, held: 0 }, operations: 0, jobs: 0, attempts: 0 });
  });

  it('stages one full-payment operation and admits replay only for the current maker', async () => {
    const id = await pendingBrownies();
    const key = 'maker-accept-same-command';
    expect((await replyTo('accept', id, P.makerB)).status).toBe(404);
    expect((await replyTo('accept', id, P.buyer1)).status).toBe(404);
    expect(await replyTo('accept', id, P.makerA, 1)).toMatchObject({ status: 409, body: { error: { code: 'stale_version', version: 2 } } });
    const first = await replyTo('accept', id, P.makerA, 2, key);
    expect(first).toMatchObject({
      status: 202, body: { order: { status: 'accepted', paymentStatus: 'processing', version: 3, totals: { totalMinor: 2120 } } },
    });
    const { operationId, operationUrl } = first.body;
    expect(operationUrl).toBe(`/v1/operations/${operationId}`);
    const replay = await replyTo('accept', id, P.makerA, 2, key);
    expect(replay).toMatchObject({ status: 202, body: first.body, headers: { 'idempotent-replayed': 'true' } });
    expect((await replyTo('accept', id)).status).toBe(409);
    expect(await replyTo('accept', id, P.makerA, 3)).toMatchObject({ status: 409, body: { error: { code: 'not_pending' } } });
    const jobs = await sb.deps.pool.query(
      'SELECT kind, status, payload FROM jobs WHERE operation_key = $1', [`payment.start:${id}:1`],
    );
    expect(jobs.rows).toEqual([{
      kind: 'payment.start', status: 'ready', payload: { orderId: id, attemptNo: 1, operationId, predecessorId: null },
    }]);
    for (const participant of [P.buyer1, P.makerA]) {
      expect(await api(sb, participant, 'GET', operationUrl)).toMatchObject({
        status: 200, body: { id: operationId, kind: 'order.payment', status: 'pending', result: null, updatedAt: RELEASE },
      });
    }
    for (const outsider of [P.buyer2, P.makerB]) expect((await api(sb, outsider, 'GET', operationUrl)).status).toBe(404);
    expect(await outcome(id)).toMatchObject({ hold: { available: 0, held: 1 }, operations: 1, jobs: 1, attempts: 0 });
    expect(await buyerAlerts(id)).toEqual(['order.accepted']);
    expect(await count("SELECT count(*) AS n FROM outbox WHERE aggregate_id = $1 AND event_type = 'order.accepted'", id)).toBe(1);
    expect(await count("SELECT count(*) AS n FROM audit_events WHERE subject_id = $1 AND action = 'order.accepted'", id)).toBe(1);
    expect(sb.fake.calls.createCharge).toEqual([]);

    await sb.deps.pool.query('UPDATE seller_orders SET maker_id = $2 WHERE id = $1', [id, C.makers.b]);
    expect((await replyTo('accept', id, P.makerA, 2, key)).status).toBe(404);
    expect((await api(sb, P.makerA, 'GET', operationUrl)).status).toBe(404);
    expect((await api(sb, P.buyer1, 'GET', operationUrl)).status).toBe(200);
  });

  it('replays the saved acceptance envelope without adding later payment events', async () => {
    const id = await pendingBrownies();
    const key = 'original-acceptance';
    const first = await replyTo('accept', id, P.makerA, 2, key);
    expect(first.body.order.payment).toEqual({ attempts: [], refunds: [] });
    await drain(sb);
    expect((await getOrderAs(sb, P.buyer1, id)).body.payment.attempts).toHaveLength(1);
    const replay = await replyTo('accept', id, P.makerA, 2, key);
    expect(replay.body).toEqual(first.body);
    expect(replay).toMatchObject({ status: 202, headers: { 'idempotent-replayed': 'true', 'cache-control': 'no-store' } });
  });

  it.each(['before', 'after'])('protects a legacy maker receipt when a late capture arrives %s cancellation', async timing => {
    const id = await pendingBrownies();
    sb.fake.scriptCharges('processing', 'succeed');
    expect((await replyTo('accept', id)).status).toBe(202);
    await drain(sb);

    // The first attempt reports failure, then succeeds late after a retry funded the order.
    const { rows: [attempt] } = await sb.deps.pool.query(
      'SELECT id, provider_object_id FROM payment_attempts WHERE seller_order_id = $1', [id]);
    const initial = await sb.fake.retrieveCharge(attempt.provider_object_id);
    await withTx(sb.deps.pool, tx => applyChargeSnapshot(tx, sb.deps, {
      attemptId: attempt.id, snapshot: { ...initial, status: 'failed', failureCode: 'card_declined' },
    }));
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/payment-retry`, {})).status).toBe(202);
    await drain(sb);
    const lateCapture = async () => {
      sb.fake.settleCharge(initial.objectId, 'succeeded');
      await deliverEvent(sb, 'charge.updated', initial.objectId);
      await drain(sb);
    };
    if (timing === 'before') await lateCapture();

    const { version } = (await getOrderAs(sb, P.makerA, id)).body;
    const request = (idempotencyKey: string, expectedVersion = version) =>
      api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`,
        { expectedVersion, reason: 'Oven unavailable', disposition: 'waste' }, { idempotencyKey });
    const first = await request('original-cancellation');
    expect(first.status).toBe(200);

    // Seed a separate historical command with the old card-only amounts and split refund fields.
    const { payment } = (await getOrderAs(sb, P.buyer1, id)).body;
    const legacy = { ...first.body, payment: {
      attempts: payment.attempts.map((row: object) => ({ ...row, amountMinor: 1620 })),
      refunds: payment.refunds.map((row: { reason: string }) => row.reason === 'maker_canceled'
        ? { ...row, cardMinor: 1620, creditMinor: 500 } : row),
    } };
    const key = 'historical-cancellation';
    await sb.deps.pool.query(
      `INSERT INTO commands (actor_id, verb, idempotency_key, body_digest, status_code, response, created_at)
       SELECT actor_id, verb, $2, body_digest, status_code, $3, created_at FROM commands
       WHERE actor_id = $1 AND verb = 'order.maker_cancel' AND idempotency_key = 'original-cancellation'`,
      [P.makerA, key, legacy]);
    sb.clock.advance(1_000);
    if (timing === 'after') await lateCapture();
    await drain(sb);
    const current = (await getOrderAs(sb, P.buyer1, id)).body;
    expect(current.payment.refunds).toHaveLength(2);
    expect(current.payment.refunds.every((row: { status: string }) => row.status === 'settled')).toBe(true);

    const replay = await request(key);
    expect(replay).toMatchObject({ status: 200, headers: { 'idempotent-replayed': 'true', 'cache-control': 'no-store' } });
    const funded = { attemptNo: 2, status: 'succeeded', failureCode: null, providerRef: null, amountMinor: 2120 };
    const failed = { ...funded, attemptNo: 1, status: 'definite_failure', failureCode: 'card_declined' };
    expect(replay.body).toEqual({ ...first.body, payment: {
      attempts: timing === 'before' ? [funded] : [failed, funded],
      refunds: [{ amountMinor: 2120, reason: 'maker_canceled', status: 'due', settledAt: null }],
    } });
    expect((await request(key, version + 1)).body.error.code).toBe('idempotency_key_reused');
    expect((await sb.deps.pool.query('SELECT response FROM commands WHERE actor_id = $1 AND idempotency_key = $2',
      [P.makerA, key])).rows[0].response).toEqual(legacy);
    expect(sb.fake.calls.createRefund).toHaveLength(2);
    await reassignToTestMaker(id, { invoiced: true });
    expect((await request(key)).status).toBe(404);
  });

  it('accepts at the last open millisecond and ignores subsequent response expiry', async () => {
    const id = await pendingBrownies();
    sb.clock.set('2026-12-07T15:34:59.999Z');
    expect((await accept(sb, P.makerA, id)).status).toBe(202);
    sb.clock.set(DEADLINE);
    await localJobs();
    expect(await outcome(id)).toMatchObject({
      current: { status: 'accepted', version: 3 }, hold: { available: 0, held: 1 }, operations: 1, jobs: 1, attempts: 0,
    });
    expect(await buyerAlerts(id)).toEqual(['order.accepted']);
  });

  it('closes both actions at equality before the expiry job has run', async () => {
    const id = await pendingBrownies();
    sb.clock.set(DEADLINE);
    expect((await queue()).body.orders[0]).toMatchObject({ id, status: 'maker_pending', nextActions: [] });
    expect((await getOrderAs(sb, P.makerA, id)).body.nextActions).toEqual([]);
    for (const verb of ['accept', 'decline'] as const) {
      expect(await replyTo(verb, id)).toMatchObject({ status: 409, body: { error: { code: 'response_window_closed' } } });
    }
    await localJobs();
    expect(await outcome(id)).toMatchObject({
      current: { status: 'expired', cancelReason: 'maker_response_expired' },
      hold: { available: 1, held: 0 }, operations: 0, jobs: 0, attempts: 0,
    });
    expect(await buyerAlerts(id)).toEqual(['order.expired']);
  });

  it('declines once, releases stock and ignores the later expiry with no charge', async () => {
    const id = await pendingBrownies();
    expect((await replyTo('decline', id, P.makerB)).status).toBe(404);
    const key = 'maker-decline-same-command';
    const first = await replyTo('decline', id, P.makerA, 2, key);
    expect(first).toMatchObject({ status: 200, body: { status: 'declined', cancelReason: 'Oven unavailable', version: 3 } });
    expect(await replyTo('decline', id, P.makerA, 2, key)).toMatchObject({
      status: 200, body: first.body, headers: { 'idempotent-replayed': 'true' },
    });
    expect((await replyTo('decline', id)).status).toBe(409);
    sb.clock.set(DEADLINE);
    await localJobs();
    expect(await outcome(id)).toMatchObject({
      current: { status: 'declined', version: 3 }, hold: { available: 1, held: 0 }, operations: 0, jobs: 0, attempts: 0,
    });
    expect(await buyerAlerts(id)).toEqual(['order.declined']);
  });

  it('keeps different maker outcomes separate in the same checkout', async () => {
    const res = await checkout(sb, P.buyer1, { sellers: [
      { makerId: C.makers.a, expectedTotalMinor: 1908, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] },
      { makerId: C.makers.b, expectedTotalMinor: 1590, lines: [{ listingVersionId: C.versions.ghorayeba, quantity: 1 }] },
    ] });
    expect(res.status).toBe(201);
    const orderFor = (makerId: string) => res.body.orders.find((order: { makerId: string }) => order.makerId === makerId).sellerOrderId;
    const a = orderFor(C.makers.a);
    const b = orderFor(C.makers.b);
    sb.clock.set(RELEASE);
    await localJobs();
    expect((await replyTo('accept', a)).status).toBe(202);
    expect((await replyTo('decline', b, P.makerB)).status).toBe(200);
    expect((await getOrderAs(sb, P.buyer1, a)).body).toMatchObject({ status: 'accepted', totals: { totalMinor: 1908 } });
    expect((await getOrderAs(sb, P.buyer1, b)).body.status).toBe('declined');
    expect(await getAvailability(sb.deps.pool, C.listings.maamoul)).toMatchObject({ available: 4, held: 1 });
    expect(await getAvailability(sb.deps.pool, C.listings.ghorayeba)).toMatchObject({ available: 3, held: 0 });
    expect(await count("SELECT count(*) AS n FROM jobs WHERE kind = 'payment.start'")).toBe(1);
  });

  it('arms expiry from delayed actual release and enqueues only one expiry and maker alert on replay', async () => {
    const id = await placeBrownies();
    const holder = await holdOrder(id);
    sb.clock.set(RELEASE);
    const draining = localJobs();
    try {
      await untilOrderWaits(holder);
      sb.clock.set('2026-12-07T15:06:00.000Z');
    } finally {
      await holder.release();
      await draining;
    }
    await sb.deps.pool.query("UPDATE jobs SET status = 'ready' WHERE operation_key = $1", [`order.release_buffer:${id}`]);
    await localJobs();
    expect((await getOrderAs(sb, P.makerA, id)).body.deadlines.responseDeadlineAt).toBe('2026-12-07T15:36:00.000Z');
    const expiry = await sb.deps.pool.query('SELECT due_at, created_at, payload FROM jobs WHERE kind = $1', [EXPIRY]);
    expect(expiry.rows).toEqual([{
      created_at: new Date('2026-12-07T15:06:00.000Z'), due_at: new Date('2026-12-07T15:36:00.000Z'), payload: { orderId: id },
    }]);
    expect(await count("SELECT count(*) AS n FROM notifications WHERE recipient_id = $1 AND kind = 'order.request_released'", P.makerA)).toBe(1);
  });

  it.each(['accept', 'decline'] as const)('decides %s using the post-wait clock', async (verb) => {
    const id = await pendingBrownies();
    const holder = await holdOrder(id);
    sb.clock.set('2026-12-07T15:34:59.999Z');
    const replying = replyTo(verb, id);
    try {
      await untilOrderWaits(holder);
      sb.clock.set(DEADLINE);
    } finally {
      await holder.release();
      await expect(replying).resolves.toMatchObject({ status: 409, body: { error: { code: 'response_window_closed' } } });
    }
    expect(await outcome(id)).toMatchObject({
      current: { status: 'maker_pending', version: 2 }, hold: { held: 1 }, operations: 0, jobs: 0, attempts: 0,
    });
  });

  it.each(['accept', 'decline'] as const)('rechecks current ownership after %s waits on the order', async (verb) => {
    const id = await pendingBrownies();
    const makerId = await reassignToTestMaker(id);
    const holder = await holdOrder(id);
    const replying = replyTo(verb, id, P.support);
    try {
      await untilOrderWaits(holder);
      await sb.deps.pool.query('UPDATE makers SET person_id = $2 WHERE id = $1', [makerId, P.buyer2]);
    } finally {
      await holder.release();
      await expect(replying).resolves.toMatchObject({ status: 404 });
    }
    expect((await queue(P.buyer2)).body.orders[0]).toMatchObject({ id, status: 'maker_pending' });
    expect(await outcome(id)).toMatchObject({ current: { version: 2 }, operations: 0, jobs: 0, attempts: 0 });
  });

  it('rechecks market scope after waiting and keeps the order out of a different market queue', async () => {
    const id = await pendingBrownies();
    const makerId = await reassignToTestMaker(id);
    const holder = await holdOrder(id);
    const replying = replyTo('accept', id, P.support);
    try {
      await untilOrderWaits(holder);
      await sb.deps.pool.query('UPDATE makers SET market_id = $2 WHERE id = $1', [makerId, SANDBOX_IDS.markets.london]);
    } finally {
      await holder.release();
      await expect(replying).resolves.toMatchObject({ status: 404 });
    }
    expect((await queue(P.support)).body.orders).toEqual([]);
    expect((await getOrderAs(sb, P.support, id)).status).toBe(404);
    expect((await replyTo('decline', id, P.support)).status).toBe(404);
    expect(await outcome(id)).toMatchObject({ current: { version: 2 }, hold: { held: 1 }, operations: 0, jobs: 0, attempts: 0 });
  });

  it.each(['accept', 'decline'] as const)('allows %s on an admitted order after the market pauses during the wait', async (verb) => {
    const id = await pendingBrownies();
    const holder = await holdOrder(id);
    const replying = replyTo(verb, id);
    try {
      await untilOrderWaits(holder);
      expect(await api(sb, P.founderA, 'POST', `/v1/ops/markets/${SANDBOX_IDS.markets.pilot}/pause`, { reason: 'Synthetic pause' }))
        .toMatchObject({ status: 200, body: { checkoutEnabled: false, state: 'paused' } });
    } finally {
      await holder.release();
      await expect(replying).resolves.toMatchObject({ status: verb === 'accept' ? 202 : 200 });
    }
  });

  it.each(['accept', 'decline', 'cancel'] as const)('serializes accept against concurrent %s', async (competitor) => {
    const id = await pendingBrownies();
    const holder = await holdOrder(id);
    const replies = [replyTo('accept', id), competitor === 'cancel' ? cancel(id, 2) : replyTo(competitor, id)];
    try {
      await untilOrderWaits(holder, 2);
    } finally {
      await holder.release();
      await Promise.all(replies);
    }
    const responses = await Promise.all(replies);
    expect(responses.filter(({ status }) => status === 409)).toHaveLength(1);
    const expected = responses[0].status === 202 || competitor === 'accept'
      ? { status: 'accepted', held: 1, starts: 1 }
      : { status: competitor === 'cancel' ? 'canceled' : 'declined', held: 0, starts: 0 };
    expect(await outcome(id)).toMatchObject({
      current: { status: expected.status, version: 3 }, hold: { held: expected.held, available: 1 - expected.held },
      operations: expected.starts, jobs: expected.starts, attempts: 0,
    });
    if (expected.status === 'accepted') {
      const operationId = responses.find(({ status }) => status === 202)!.body.operationId;
      expect(await cancel(id, 3)).toMatchObject({ status: 200, body: {
        status: 'canceled', cancellationRequested: false, cancelReason: 'customer_free_cancel',
      } });
      await drain(sb);
      expect(await outcome(id)).toMatchObject({
        current: { status: 'canceled' }, hold: { held: 0, available: 1 }, operations: 1, jobs: 1, attempts: 0,
      });
      expect(await api(sb, P.buyer1, 'GET', '/v1/operations/' + operationId)).toMatchObject({
        status: 200, body: { status: 'failed', result: { orderId: id, status: 'canceled' } },
      });
      expect(sb.fake.calls.createCharge).toEqual([]);
    }
  });

  it('reads the expiry clock after waiting and releases once despite replay', async () => {
    const id = await pendingBrownies();
    sb.clock.set('2026-12-07T15:34:59.999Z');
    await sb.deps.pool.query('UPDATE jobs SET due_at = $2 WHERE operation_key = $1', [`${EXPIRY}:${id}`, sb.clock.now()]);
    const holder = await holdOrder(id);
    const draining = localJobs();
    try {
      await untilOrderWaits(holder);
      sb.clock.set(DEADLINE);
    } finally {
      await holder.release();
      await draining;
    }
    const expired = {
      current: { status: 'expired', version: 3 }, hold: { available: 1, held: 0 }, operations: 0, jobs: 0, attempts: 0,
    };
    expect(await outcome(id)).toMatchObject(expired);
    await sb.deps.pool.query("UPDATE jobs SET status = 'ready' WHERE operation_key = $1", [`${EXPIRY}:${id}`]);
    await localJobs();
    expect(await outcome(id)).toMatchObject(expired);
    expect(await buyerAlerts(id)).toEqual(['order.expired']);
    const resolved = await sb.deps.pool.query("SELECT resolved_at, release_reason FROM reservations WHERE seller_order_id = $1", [id]);
    expect(resolved.rows).toEqual([{ resolved_at: new Date(DEADLINE), release_reason: 'maker_response_expired' }]);
  });

  it('retries an early expiry at the actual deadline without changing the order or stock', async () => {
    const id = await pendingBrownies();
    sb.clock.set('2026-12-07T15:34:59.999Z');
    await sb.deps.pool.query('UPDATE jobs SET due_at = $2 WHERE operation_key = $1', [`${EXPIRY}:${id}`, sb.clock.now()]);
    await localJobs();
    const job = await sb.deps.pool.query('SELECT status, due_at, attempts FROM jobs WHERE operation_key = $1', [`${EXPIRY}:${id}`]);
    expect(job.rows).toEqual([{ status: 'ready', due_at: new Date(DEADLINE), attempts: 1 }]);
    expect(await outcome(id)).toMatchObject({ current: { version: 2 }, hold: { held: 1 }, jobs: 0, attempts: 0 });
    sb.clock.set(DEADLINE);
    await localJobs();
    expect(await outcome(id)).toMatchObject({ current: { status: 'expired', version: 3 }, hold: { held: 0 }, jobs: 0, attempts: 0 });
  });

  it.each(['accept', 'decline', 'cancel'] as const)('serializes a due expiry against %s waiting across the cutoff', async (verb) => {
    const id = await pendingBrownies();
    const holder = await holdOrder(id);
    sb.clock.set('2026-12-07T15:34:59.999Z');
    const replying = verb === 'cancel' ? cancel(id, 2) : replyTo(verb, id);
    let draining: Promise<number> | undefined;
    try {
      await untilOrderWaits(holder);
      sb.clock.set(DEADLINE);
      draining = localJobs();
      await untilOrderWaits(holder, 2);
    } finally {
      await holder.release();
      await Promise.all([replying, draining]);
    }
    const response = await replying;
    const canceled = verb === 'cancel' && response.status === 200;
    expect(response.status).toBe(canceled ? 200 : 409);
    expect(await outcome(id)).toMatchObject({
      current: { status: canceled ? 'canceled' : 'expired', version: 3 }, hold: { available: 1, held: 0 },
      operations: 0, jobs: 0, attempts: 0,
    });
    expect(await buyerAlerts(id)).toEqual(canceled ? [] : ['order.expired']);
  });

  it('makes no expiry writes after another PostgreSQL claim replaces the lease', async () => {
    const id = await pendingBrownies();
    sb.clock.set(DEADLINE);
    const replacement = vi.fn();
    await runDueJobs(sb.deps, { ...jobHandlers, [EXPIRY]: async (job, deps, lease) => {
      sb.clock.advance(60_000);
      const [next] = await claimJobs(deps.pool, { now: sb.clock.now() });
      replacement(next);
      await jobHandlers[EXPIRY](job, deps, lease);
    } }, { fenced: true });
    expect(replacement).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationKey: `${EXPIRY}:${id}`, attempts: 2 }));
    expect(await outcome(id)).toMatchObject({ current: { status: 'maker_pending', version: 2 }, hold: { held: 1 }, jobs: 0 });
    expect(await buyerAlerts(id)).toEqual([]);
    sb.clock.advance(60_000);
    await localJobs();
    expect(await outcome(id)).toMatchObject({ current: { status: 'expired', version: 3 }, hold: { held: 0, available: 1 }, jobs: 0 });
  });
});
