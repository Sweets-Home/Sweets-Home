import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { accept, api, checkoutOne, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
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

  it('lists open handoff reviews to support and leads of that market, and nothing else', async () => {
    const reviews = (actor: string | null, marketId: string = M.pilot) => api(sb, actor, 'GET', `/v1/ops/handoff-reviews?marketId=${marketId}`);
    const grant = (person: string, role: string, market: string | null) => rows(
      'INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, $2, $3, $4)', [person, role, market, sb.clock.now()]);
    const waiting = await placeConfirmedOrder(sb, P.buyer1, brownies);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, waiting);
    const reason = `The code ${code} fails at 10 Test Avenue`;
    const ask = (id: string, text: string) => api(sb, P.buyer1, 'POST', `/v1/orders/${id}/handoffs/review-request`, { reason: text });
    expect((await ask(waiting, reason)).status).toBe(200);
    const requestedAt = sb.clock.now().toISOString();
    const maamoul = { ...brownies, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
    const finished = await placeConfirmedOrder(sb, P.buyer1, maamoul);
    expect((await ask(finished, 'Already solved')).status).toBe(200);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${finished}/handoffs/code`,
      { code: handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, finished) })).status).toBe(200);

    const expected = { handoffReviews: [{ sellerOrderId: waiting, requestedAt, photos: 0 }] };
    const seen = await reviews(P.support);
    expect(seen).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
    expect(seen.body).toEqual(expected);
    expect(JSON.stringify(seen.body)).not.toMatch(new RegExp(`${code}|Test Avenue`));
    // Their access to everything else is what it was.
    for (const finance of [false, true]) expect((await inbox(P.support, M.pilot, finance)).status).toBe(403);

    expect((await reviews(null)).status).toBe(401);
    expect((await reviews(P.support, M.london)).status).toBe(403);
    for (const [person, role] of [[P.makerB, 'OPS'], [P.makerB, 'FIN'], [P.buyer2, 'COMP'], [P.buyer2, 'OWN']]) await grant(person, role, role === 'OWN' ? null : M.pilot);
    for (const person of [P.buyer1, P.makerA, P.makerB, P.buyer2, P.founderA]) {
      expect((await reviews(person)).body, person).toMatchObject({ error: { code: 'missing_grant', required: ['SUP', 'LEAD'] } });
    }
    expect((await reviews(P.founderB)).body).toEqual(expected); // a lead for every market
    expect((await reviews(P.founderB, M.london)).body).toEqual({ handoffReviews: [] });
    await grant(P.buyer2, 'LEAD', M.pilot);
    expect((await reviews(P.buyer2)).body).toEqual(expected);
    expect((await inbox(P.buyer2)).status).toBe(403);
    // Operations still see the reason they saw before.
    expect((await inbox(P.founderA)).body.handoffReviews).toEqual([{ sellerOrderId: waiting, reason, requestedAt }]);
  });

  it('sends no list of handoff reviews when the role is revoked during the read', async () => {
    const holder = await sb.deps.pool.connect();
    let reading: ReturnType<typeof api>;
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE handoff_review_requests IN ACCESS EXCLUSIVE MODE');
      reading = api(sb, P.support, 'GET', `/v1/ops/handoff-reviews?marketId=${M.pilot}`);
      await vi.waitFor(async () => expect(await rows(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).toEqual([{ n: 1 }]), { timeout: 8000, interval: 20 });
      await rows(`UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'fixture' WHERE person_id = $1`, [P.support, sb.clock.now(), P.founderA]);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await reading).toMatchObject({ status: 403, body: { error: { code: 'missing_grant' } } });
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
