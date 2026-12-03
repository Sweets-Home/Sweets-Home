import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../src/db/pool';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { loadActor } from '../src/modules/identity/actor';
import { getAvailability } from '../src/modules/inventory/stock';
import { admitChild } from '../src/modules/orders/checkout';
import type { PreviewInput } from '../src/modules/orders/offers';
import { registerCheckout, type RegisteredCheckout } from '../src/modules/orders/registration';
import { ORDER_POLICY } from '../src/policy';
import { accept, api, checkoutOne, drain, placeConfirmedOrder, preview, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS as C, PRIVATE_PICKUP_MARKER, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

describe('operations staff views and dead jobs', () => {
  let sb: Sandbox;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const inbox = (actor: string, marketId: string = M.pilot, finance = false) =>
    api(sb, actor, 'GET', `/v1/ops/payment-review?marketId=${marketId}${finance ? '&view=finance' : ''}`);
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
  });
  afterEach(async () => { await sb?.app.close(); });

  const trayA = { makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] };
  const boxB = { makerId: C.makers.b, lines: [{ listingVersionId: C.versions.ghorayeba, quantity: 1 }] };
  const detail = (personId: string, intentId: string) => api(sb, personId, 'GET', `/v1/checkout-intents/${intentId}`);
  const history = (personId: string) => api(sb, personId, 'GET', '/v1/checkout-intents');
  const rejectChild = (personId: string, childId: string, body: unknown, idempotencyKey: string) =>
    api(sb, personId, 'POST', `/v1/ops/payment-review/checkout-children/${childId}/reject`, body, { idempotencyKey });

  async function registerForOpsReview(sellers: PreviewInput['sellers']) {
    const quote = await preview(sb, P.buyer1, { sellers });
    expect(quote.status).toBe(200);
    const offers = quote.body.offers as (PreviewInput['sellers'][number] & { offerId: string; digest: string })[];
    const now = sb.clock.now();
    const registered = await withTx(sb.deps.pool, async (tx) =>
      registerCheckout({ tx, actor: await loadActor(tx, P.buyer1, now), deps: sb.deps, now }, {
        marketId: M.pilot, clientIntentId: randomUUID(), basketDigest: basketDigest(offers),
        offers: offers.map(({ offerId, digest }) => ({ offerId, digest })),
      }));
    expect(registered.statusCode).toBe(202);
    return (registered.body as RegisteredCheckout).receipt;
  }

  async function openOpsAttention(sessionId: string) {
    sb.clock.advance(ORDER_POLICY.admitGiveUpMs);
    await drain(sb);
    const children = await rows(
      'SELECT id, status FROM checkout_children WHERE session_id = $1 AND maker_id = $2', [sessionId, C.makers.b],
    );
    expect(children).toEqual([{ id: expect.any(String), status: 'needs_attention' }]);
    return children[0].id as string;
  }

  async function expectInvalidCustomerReason(customerReason: unknown) {
    const { sessionId } = await registerForOpsReview([boxB]);
    const childB = await openOpsAttention(sessionId);
    const snapshot = () => Promise.all([
      'checkout_sessions', 'checkout_children', 'checkout_offers', 'purchase_claim_heads', 'purchase_claims',
      'commands', 'operations', 'audit_events', 'jobs', 'outbox',
      'seller_orders', 'stock_items', 'stock_movements', 'reservations',
      'payment_attempts', 'refunds', 'refund_reservations', 'journals', 'postings', 'payables',
    ].map((table) => rows(`SELECT to_jsonb(t) FROM ${table} t ORDER BY 1`)));
    const before = await snapshot();
    const connect = vi.spyOn(sb.deps.pool, 'connect');
    try {
      const response = await rejectChild(P.founderB, childB, {
        marketId: M.pilot, reason: 'Synthetic internal staffing note', customerReason,
      }, 'ops-invalid-customer-reason');
      expect.soft(response).toMatchObject({ status: 422, body: { error: {
        code: 'invalid_request', issues: [expect.objectContaining({ path: 'customerReason' })],
      } } });
      expect.soft(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
    expect(await snapshot()).toEqual(before);
    expect(sb.fake.chargeCount()).toBe(0);
  }

  it.each([
    ['high', '\uD800'],
    ['low', '\uDC00'],
  ])('rejects a lone %s surrogate before opening the OPS transaction', async (_kind, surrogate) => {
    await expectInvalidCustomerReason(`We could not confirm ${surrogate} availability.`);
  });

  const emoji = '🍪';
  const atAsciiLimit = `${'a'.repeat(499)}!`;

  it.each([
    ['501 ASCII units', 'a'.repeat(501)],
    ['251 paired emoji (502 units)', emoji.repeat(251)],
    ['250 paired emoji plus ASCII (501 units)', emoji.repeat(250) + 'a'],
    ['500 paired emoji (1,000 units)', emoji.repeat(500)],
    ['an isolated high surrogate', '\uD800'],
    ['an isolated low surrogate', '\uDC00'],
    ['reversed surrogate halves', '\uDC00\uD800'],
    ['an interior NUL', 'before\0after'],
    ['an empty string', ''],
    ['Unicode whitespace only', ' \t\r\n\u00A0\uFEFF'],
    ['null', null],
    ['a number', 42],
    ['an object', { message: 'Synthetic note' }],
  ])('rejects a customer reason with %s before any checkout effect', async (_case, customerReason) => {
    await expectInvalidCustomerReason(customerReason);
  });

  it.each([
    { label: '500 ASCII units', provided: atAsciiLimit, stored: atAsciiLimit },
    { label: '250 paired emoji', provided: emoji.repeat(250), stored: emoji.repeat(250) },
    { label: '249 paired emoji plus two ASCII units', provided: emoji.repeat(249) + 'a!', stored: emoji.repeat(249) + 'a!' },
    { label: 'whitespace-padded 500 units with a final sentinel', provided: `\u00A0\t${atAsciiLimit}\r\n\uFEFF`, stored: atAsciiLimit },
  ])('round-trips a customer reason with $label through JSONB and both owner views', async ({ provided, stored }) => {
    expect(stored).toHaveLength(500);
    const { clientIntentId, sessionId } = await registerForOpsReview([boxB]);
    const childB = await openOpsAttention(sessionId);
    const payload = { marketId: M.pilot, reason: 'Synthetic internal staffing note', customerReason: provided };
    const key = 'ops-boundary-customer-reason';
    const decision = { childId: childB, status: 'rejected' };
    expect(await rejectChild(P.founderB, childB, payload, key))
      .toMatchObject({ status: 200, body: decision, headers: { 'idempotent-replayed': 'false' } });
    expect(await rejectChild(P.founderB, childB, { ...payload, customerReason: stored }, key))
      .toMatchObject({ status: 200, body: decision, headers: { 'idempotent-replayed': 'true' } });

    const outcome = { code: 'ops_rejected', customerReason: stored };
    expect(await rows('SELECT outcome FROM checkout_children WHERE id = $1', [childB])).toEqual([{ outcome }]);
    const owner = await detail(P.buyer1, clientIntentId);
    expect(owner.status).toBe(200);
    expect(owner.body.rejected).toEqual([{ makerId: C.makers.b, ...outcome }]);
    expect(await history(P.buyer1)).toMatchObject({ status: 200, body: { intents: [owner.body] } });
  });

  it('projects only the explicit customer rejection reason for the owner and the affected maker', async () => {
    const { clientIntentId, sessionId } = await registerForOpsReview([trayA, boxB]);
    const [childA] = await rows('SELECT id FROM checkout_children WHERE session_id = $1 AND maker_id = $2', [sessionId, C.makers.a]);
    await withTx(sb.deps.pool, (tx) => admitChild(tx, sb.deps, childA.id));
    const childB = await openOpsAttention(sessionId);
    const [orderA] = await rows('SELECT id FROM seller_orders WHERE session_id = $1', [sessionId]);
    expect((await accept(sb, P.makerA, orderA.id)).status).toBe(202);
    await drain(sb);
    const before = await detail(P.buyer1, clientIntentId);
    expect(before).toMatchObject({ status: 200, body: {
      orders: [expect.objectContaining({ makerId: C.makers.a, sellerOrderId: orderA.id, currentStatus: 'confirmed', chargedMinor: 2120 })],
      needsAttention: [{ makerId: C.makers.b, status: 'needs_attention', chargedMinor: 0 }],
      rejected: [],
    } });
    const stockBefore = await getAvailability(sb.deps.pool, C.listings.ghorayeba);
    const key = 'ops-customer-reason';
    const reason = 'Synthetic internal staffing note';
    const customerReason = 'تعذّر تأكيد توافر طلبك 🍪\r\nجرّب غدًا\rشكرًا\nإلى اللقاء';
    const payload = { marketId: M.pilot, reason, customerReason: `  ${customerReason}  ` };
    for (const invalid of ['', '   ', 'a\0b', 'a'.repeat(501), null]) {
      expect((await rejectChild(P.founderB, childB, { ...payload, customerReason: invalid }, key)).status).toBe(422);
    }
    expect((await rejectChild(P.support, childB, payload, key)).status).toBe(403);
    expect((await rejectChild(P.founderB, childB, { ...payload, marketId: M.london }, key)).status).toBe(403);
    const decision = { childId: childB, status: 'rejected' };
    const accepted = await rejectChild(P.founderB, childB, payload, key);
    expect(accepted).toMatchObject({ status: 200, body: decision, headers: { 'idempotent-replayed': 'false' } });
    expect(accepted.body).toEqual(decision);
    expect(await rejectChild(P.founderB, childB, payload, key))
      .toMatchObject({ status: 200, body: decision, headers: { 'idempotent-replayed': 'true' } });
    expect(await rejectChild(P.founderB, childB, { ...payload, customerReason: 'Changed explanation' }, key))
      .toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });
    expect(await rejectChild(P.founderB, childB, { marketId: M.pilot, reason }, key))
      .toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });

    const sealed = { code: 'ops_rejected', customerReason };
    const owner = await detail(P.buyer1, clientIntentId);
    expect(owner).toMatchObject({ status: 200, body: { status: 'complete', needsAttention: [] } });
    expect(owner.body.rejected).toEqual([{ makerId: C.makers.b, ...sealed }]);
    expect(owner.body.orders).toEqual(before.body.orders);
    const listed = await history(P.buyer1);
    expect(listed.status).toBe(200);
    expect(listed.body.intents).toEqual([owner.body]);
    expect(JSON.stringify(owner.body)).not.toContain(reason);
    expect(await detail(P.buyer2, clientIntentId)).toMatchObject({ status: 404, body: { error: { code: 'intent_not_found' } } });
    expect(await history(P.buyer2)).toMatchObject({ status: 200, body: { intents: [] } });
    expect(await rows('SELECT outcome, seller_order_id FROM checkout_children WHERE id = $1', [childB]))
      .toEqual([{ outcome: sealed, seller_order_id: null }]);
    expect(await rows("SELECT actor_id, reason, after FROM audit_events WHERE action = 'checkout.ops_reject' AND subject_id = $1", [childB]))
      .toEqual([{ actor_id: P.founderB, reason, after: { status: 'rejected' } }]);
    expect(await getAvailability(sb.deps.pool, C.listings.ghorayeba)).toEqual(stockBefore);
    expect(await rows('SELECT seller_order_id, amount_minor, status FROM payables'))
      .toEqual([{ seller_order_id: orderA.id, amount_minor: 1680, status: 'pending' }]);
    expect(sb.fake.chargeCount()).toBe(1);

    const blocker = await sb.deps.pool.connect();
    let waitingReplay: ReturnType<typeof rejectChild> | undefined;
    try {
      await blocker.query('BEGIN');
      const [{ pid }] = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows;
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${P.founderB}:checkout.ops_reject:${key}`]);
      waitingReplay = rejectChild(P.founderB, childB, payload, key);
      await vi.waitFor(async () => {
        const [activity] = await rows(`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE query ILIKE '%pg_advisory_xact_lock%' AND $1 = ANY(pg_blocking_pids(pid))) AS waiting`, [pid]);
        expect(activity.waiting).toBe(true);
      }, { timeout: 5000, interval: 20 });
      await rows(`UPDATE role_grants SET revoked_at = $3, revoked_by = $2, revoke_reason = 'Synthetic revocation'
        WHERE person_id = $1 AND role = 'OPS' AND market_id = $4`, [P.founderB, P.founderA, sb.clock.now(), M.pilot]);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
      await Promise.allSettled([waitingReplay]);
    }
    expect((await waitingReplay)?.status).toBe(403);
    expect((await rejectChild(P.founderB, childB, payload, 'ops-customer-reason-new')).status).toBe(403);
    expect((await detail(P.buyer1, clientIntentId)).body).toEqual(owner.body);
  });

  it('keeps a rejection from a legacy audit-only body generic and replays it exactly', async () => {
    const { clientIntentId, sessionId } = await registerForOpsReview([boxB]);
    const childB = await openOpsAttention(sessionId);
    const key = 'ops-legacy-reason';
    const payload = { marketId: M.pilot, reason: 'Legacy synthetic internal reason' };
    expect(await rejectChild(P.founderB, childB, payload, key))
      .toMatchObject({ status: 200, body: { childId: childB, status: 'rejected' }, headers: { 'idempotent-replayed': 'false' } });
    expect(await rejectChild(P.founderB, childB, payload, key)).toMatchObject({ status: 200, headers: { 'idempotent-replayed': 'true' } });
    expect(await rejectChild(P.founderB, childB, { ...payload, customerReason: 'Added late' }, key))
      .toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });
    const owner = await detail(P.buyer1, clientIntentId);
    expect(owner.status).toBe(200);
    expect(owner.body.rejected).toEqual([{ makerId: C.makers.b, code: 'ops_rejected' }]);
    expect((await history(P.buyer1)).body.intents).toEqual([owner.body]);
    expect(await rows("SELECT reason FROM audit_events WHERE action = 'checkout.ops_reject' AND subject_id = $1", [childB]))
      .toEqual([{ reason: payload.reason }]);
  });

  it('shows the scoped order timeline and keeps pickup details private', async () => {
    const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code })).status).toBe(200);
    expect((await api(sb, P.buyer2, 'GET', `/v1/ops/orders/${id}/timeline`)).status).toBe(403);
    const response = await api(sb, P.support, 'GET', `/v1/ops/orders/${id}/timeline`);
    expect(response.status).toBe(200);
    expect(response.body.entries.map((entry: { type: string }) => entry.type)).toEqual(expect.arrayContaining([
      'order.submitted', 'order.accepted', 'order.confirmed', 'handoff.completed', 'capture',
    ]));
    expect(JSON.stringify(response.body)).not.toContain(PRIVATE_PICKUP_MARKER);
  });

  it('composes checkout, handoff, approval and restricted reconciliation sections on the same route', async () => {
    const helpOrder = await placeConfirmedOrder(sb, P.buyer1, brownies);
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${helpOrder}/handoffs/review-request`,
      { reason: 'Unable to read the pickup code' })).status).toBe(200);
    const completed = await placeConfirmedOrder(sb, P.buyer1, { ...brownies, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, completed);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${completed}/handoffs/code`, { code })).status).toBe(200);
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: completed, amountMinor: 500, reason: 'Synthetic customer care' });
    expect(proposal.status).toBe(201);
    const stray = await sb.fake.createCharge({ operationKey: 'f7-inbox-test-stray', amountMinor: 100,
      currency: 'USD', customerRef: 'cus_fixture', paymentMethodRef: 'pm_fake_visa', metadata: {} });
    expect((await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs',
      { marketId: M.pilot, localDate: '2026-12-07' })).status).toBe(200);
    expect((await inbox(P.support)).status).toBe(403);
    await rows("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'OPS', $2, $3)", [P.support, M.pilot, sb.clock.now()]);
    for (const actor of [P.support, P.founderA]) {
      const response = await inbox(actor);
      expect(response).toMatchObject({ status: 200, body: {
        checkoutAttention: [],
        handoffReviews: [expect.objectContaining({ sellerOrderId: helpOrder })],
        pendingApprovals: [expect.objectContaining({ id: proposal.body.requestId, orderId: completed })],
        reconciliationExceptions: actor === P.founderA
          ? [expect.objectContaining({ kind: 'missing_internal', providerObjectId: stray.objectId, marketId: null })] : [],
      } });
    }
  });

  it('keeps the default inbox OPS-only and treats conflicting job identity as platform-only', async () => {
    expect((await inbox(P.founderB, M.london)).status).toBe(403);
    expect(await inbox(P.founderB, M.london, true)).toMatchObject({ status: 200, body: { checkoutAttention: [] } });
    const first = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId as string;
    const second = (await checkoutOne(sb, P.buyer1, { ...brownies, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 }))
      .body.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, first)).status).toBe(202);
    expect((await accept(sb, P.makerA, second)).status).toBe(202);
    await rows('UPDATE seller_orders SET market_id = $2 WHERE id = $1', [second, M.london]);
    const [conflict] = await rows(`UPDATE jobs b SET payload = a.payload, status = 'dead' FROM jobs a
      WHERE a.operation_key = $1 AND b.operation_key = $2 RETURNING b.id, b.operation_key`,
    [`payment.start:${first}:1`, `payment.start:${second}:1`]);
    await rows("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'OPS', $2, $3)", [P.support, M.pilot, sb.clock.now()]);
    const scoped = await inbox(P.support);
    expect(scoped).toMatchObject({ status: 200, body: { deadJobs: [] } });
    expect(JSON.stringify(scoped.body)).not.toContain(second);
    expect((await inbox(P.founderB, M.pilot, true)).body.deadJobs)
      .toEqual([expect.objectContaining({ id: conflict.id, operationKey: conflict.operation_key, marketId: null })]);
  });

  it('scopes dead provider jobs and requeues the same operation with one audited reason', async () => {
    const checkout = await checkoutOne(sb, P.buyer1, brownies);
    const orderId = checkout.body.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    sb.fake.scriptCharges('lost_response');
    await drain(sb);
    sb.clock.advance(10 * 60_000);
    const [job] = await rows("UPDATE jobs SET status = 'dead', last_error = 'synthetic unresolved charge' WHERE kind = 'payment.reconcile' RETURNING id, operation_key");
    await rows(`INSERT INTO jobs (kind, operation_key, payload, status, due_at, created_at, updated_at)
      VALUES ('refund.send', 'unlinked-test', '{"refundId":"invalid"}', 'dead', $1, $1, $1)`, [sb.clock.now()]);
    await rows("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'OPS', $2, $3), ($4, 'OPS', $5, $3)",
      [P.support, M.pilot, sb.clock.now(), P.buyer2, M.london]);
    expect((await inbox(P.support)).body.deadJobs).toEqual([expect.objectContaining({ id: job.id })]);
    expect((await inbox(P.buyer2, M.london)).body).toMatchObject({ deadJobs: [], unresolvedPayments: [], checkoutAttention: [] });
    const finance = await inbox(P.founderA);
    expect(finance.body.unresolvedPayments).toEqual([expect.objectContaining({ sellerOrderId: orderId })]);
    expect(finance.body.deadJobs).toHaveLength(2);
    const requeue = (actor: string) => api(sb, actor, 'POST', `/v1/ops/jobs/${job.id}/requeue`,
      { reason: 'Provider recovered' }, { idempotencyKey: 'requeue-test-key' });
    expect((await requeue(P.support)).status).toBe(403);
    expect((await requeue(P.founderA)).body.status).toBe('ready');
    expect((await requeue(P.founderA)).headers['idempotent-replayed']).toBe('true');
    expect(await rows('SELECT operation_key, attempts FROM jobs WHERE id = $1', [job.id])).toEqual([{ operation_key: job.operation_key, attempts: 0 }]);
    expect(await rows("SELECT reason FROM audit_events WHERE action = 'job.requeued' AND subject_id = $1", [job.id]))
      .toEqual([{ reason: 'Provider recovered' }]);
    await drain(sb);
    expect((await inbox(P.founderA)).body.unresolvedPayments).toEqual([]);
    expect(sb.fake.calls.createCharge).toHaveLength(2);
    const [original, replay] = sb.fake.calls.createCharge;
    expect(replay).toEqual(original);
    expect(sb.fake.chargeCount()).toBe(1);
    const attempts = await rows(`SELECT status, operation_key, provider_object_id FROM payment_attempts WHERE seller_order_id = $1`, [orderId]);
    expect(attempts).toEqual([{ status: 'succeeded', operation_key: original.operationKey, provider_object_id: expect.any(String) }]);
    const movements = await sb.fake.listTransactions({
      from: new Date('2026-12-07T00:00:00Z'), to: new Date('2026-12-08T00:00:00Z'),
    });
    expect(movements).toEqual([expect.objectContaining({ kind: 'charge', objectId: attempts[0].provider_object_id, amountMinor: 2120 })]);
    expect(await rows("SELECT provider_ref FROM journals WHERE seller_order_id = $1 AND kind = 'capture'", [orderId]))
      .toEqual([{ provider_ref: attempts[0].provider_object_id }]);
    expect(await rows('SELECT status, operation_key FROM jobs WHERE id = $1', [job.id]))
      .toEqual([{ status: 'done', operation_key: job.operation_key }]);
  });
});
