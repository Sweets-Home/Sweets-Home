import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tx } from '../src/db/pool';
import { codesMatch, handoffCodeFor, submissionFingerprint } from '../src/modules/handoff/code';
import { authorizeHandoff } from '../src/modules/handoff/handoff';
import { digest } from '../src/platform/idempotency';
import { api, checkoutOne, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import type { AppDeps } from '../src/worker-deps';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;
const C = CATALOG_IDS;
const brownies = {
  makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
};

describe('pickup code primitives', () => {
  const secret = 'synthetic-unit-test-only';
  const orderA = '00000000-0000-4000-8000-000000000003';
  const orderB = '00000000-0000-4000-8000-000000000002';

  it('derives reproducible order-specific codes and preserves leading zeros', () => {
    expect(handoffCodeFor(secret, orderA)).toBe('006544');
    expect(handoffCodeFor(secret, orderB)).toBe('112639');
    expect(handoffCodeFor('different-synthetic-secret', orderA)).not.toBe('006544');
  });

  it('checks codes safely for unequal byte lengths, whitespace and Unicode', () => {
    expect(codesMatch('006544', ' 006544 ')).toBe(true);
    for (const wrong of ['6544', '006545', '0065440', '٠٠٦٥٤٤', 'é0654']) {
      expect(codesMatch('006544', wrong)).toBe(false);
    }
  });

  it('binds a submission fingerprint to the order, proof and secret', () => {
    const fingerprint = submissionFingerprint(secret, orderA, '006544');
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(submissionFingerprint(secret, orderA, '006544')).toBe(fingerprint);
    expect(submissionFingerprint(secret, orderB, '006544')).not.toBe(fingerprint);
    expect(submissionFingerprint(secret, orderA, '006545')).not.toBe(fingerprint);
    expect(submissionFingerprint('different-synthetic-secret', orderA, '006544')).not.toBe(fingerprint);
  });

  it('denies code authorization when the confirmed customer is the assigned maker person', async () => {
    const now = new Date('2026-12-07T15:00:00.000Z');
    const tx = { query: vi.fn()
      .mockResolvedValueOnce({ rowCount: 1, rows: [{
        id: orderA, customerId: P.makerA, makerId: C.makers.a, marketId: M.pilot,
        status: 'confirmed', paymentStatus: 'succeeded', cancelRequestedAt: null, responseDeadlineAt: now,
      }] })
      .mockResolvedValueOnce({ rows: [{ personId: P.makerA, id: C.makers.a, marketId: M.pilot }] }),
    } as unknown as Tx;
    const deps = { clock: { now: () => now } } as AppDeps;
    await expect(authorizeHandoff(tx, deps, P.makerA, orderA, 'maker'))
      .rejects.toMatchObject({ code: 'handoff_requires_distinct_parties', httpStatus: 403 });
  });
});

describe('pickup handoff with PostgreSQL', () => {
  let sb: Sandbox | undefined;
  const world = () => sb!;
  const confirmed = () => placeConfirmedOrder(world(), P.buyer1, brownies);
  const code = (id: string) => handoffCodeFor(world().deps.config.HANDOFF_CODE_SECRET, id);
  const wrongCode = (id: string) => code(id) === '000000' ? '000001' : '000000';
  const getCode = (id: string, as: string | null = P.buyer1) => api(world(), as, 'GET', `/v1/orders/${id}/handoff-code`);
  const submit = (id: string, value: string, as: string | null = P.makerA, idempotencyKey?: string) =>
    api(world(), as, 'POST', `/v1/orders/${id}/handoffs/code`, { code: value }, { idempotencyKey });
  const confirm = (id: string, as: string, idempotencyKey?: string) =>
    api(world(), as, 'POST', `/v1/orders/${id}/handoffs/confirm`, {}, { idempotencyKey });
  const requestReview = (id: string, as: string = P.buyer1, reason = 'Maker phone unavailable at pickup') =>
    api(world(), as, 'POST', `/v1/orders/${id}/handoffs/review-request`, { reason });
  const evidenceNote = 'Both parties confirmed by phone at 15:20';
  const review = (id: string, as: string, idempotencyKey?: string, note = evidenceNote) =>
    api(world(), as, 'POST', `/v1/ops/orders/${id}/handoffs/complete-review`, { evidenceNote: note }, { idempotencyKey });
  const rows = async (sql: string, values: unknown[] = []) => (await world().deps.pool.query(sql, values)).rows;

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(world(), P.buyer1);
  });

  afterEach(async () => {
    await sb?.app.close();
    sb = undefined;
  });

  async function waitForBlocked(pid: number, sqlFragment: string, count = 1) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [activity] = await rows(`SELECT COUNT(*)::int AS waiting, bool_or($1 = ANY(pg_blocking_pids(pid))) AS blocked
        FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $2`,
      [pid, `%${sqlFragment}%`]);
      if (activity.blocked && activity.waiting >= count) return;
      await delay(10);
    }
    throw new Error(`Expected ${count} handoff transaction(s) blocked at ${sqlFragment}`);
  }

  async function behindOrderLock<T>(id: string, run: () => Promise<T>, waiting: () => void = () => {}, count = 1) {
    const holder = await world().deps.pool.connect();
    let pending: Promise<T> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [id]);
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      pending = run();
      await waitForBlocked(pid, 'seller_orders%FOR UPDATE', count);
      waiting();
      await holder.query('COMMIT');
      return await pending;
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await pending?.catch(() => undefined);
    }
  }

  async function expectCompletion(id: string, method: string, actorId: string, at = world().clock.now()) {
    expect(await rows('SELECT status, completed_at, terminal_at FROM seller_orders WHERE id = $1', [id]))
      .toEqual([{ status: 'completed', completed_at: at, terminal_at: at }]);
    expect(await rows('SELECT method, actor_id, completed_at FROM handoffs WHERE seller_order_id = $1', [id]))
      .toEqual([{ method, actor_id: actorId, completed_at: at }]);
    expect(await rows('SELECT status, amount_minor, earned_at, eligible_at FROM payables WHERE seller_order_id = $1', [id]))
      .toEqual([{ status: 'earned', amount_minor: 1680, earned_at: at, eligible_at: new Date(at.getTime() + 48 * 3_600_000) }]);
    expect(await rows(`SELECT actor_id, after FROM audit_events WHERE subject_id = $1 AND action = 'handoff.completed'`, [id]))
      .toEqual([{ actor_id: actorId, after: { method } }]);
    expect(await rows(`SELECT payload FROM outbox WHERE aggregate_id = $1 AND event_type = 'order.completed'`, [id]))
      .toEqual([{ payload: { method } }]);
    expect(await rows(`SELECT recipient_id, payload FROM notifications WHERE event_key = $1 ORDER BY recipient_id`, [`order.completed:${id}`]))
      .toEqual([P.makerA, P.buyer1].map((recipient_id) => ({ recipient_id, payload: { orderId: id } })));
  }

  it('confines reading and submitting the code to the correct person and confirmed state', async () => {
    const id = await confirmed();
    const proof = code(id);
    expect(await getCode(id)).toMatchObject({ status: 200, body: { code: proof }, headers: { 'cache-control': 'no-store' } });
    expect((await getCode(id, null)).status).toBe(401);
    expect((await submit(id, proof, null)).status).toBe(401);
    for (const other of [P.makerA, P.makerB, P.buyer2, P.support]) expect((await getCode(id, other)).status).toBe(404);
    for (const other of [P.buyer1, P.buyer2, P.makerB, P.support]) expect((await submit(id, proof, other)).status).toBe(404);
    expect(await rows('SELECT * FROM handoff_code_attempts WHERE seller_order_id = $1', [id])).toEqual([]);

    const second = await checkoutOne(world(), P.buyer1, {
      makerId: C.makers.a, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908,
    });
    const heldId = second.body.orders[0].sellerOrderId;
    expect(await getCode(heldId)).toMatchObject({ status: 409, body: { error: { code: 'code_not_available', status: 'held' } } });
    expect((await submit(heldId, code(heldId))).status).toBe(404);
    await releaseToMaker(world());
    expect(await submit(heldId, code(heldId)))
      .toMatchObject({ status: 409, body: { error: { code: 'handoff_not_available', status: 'maker_pending' } } });
  });

  it('commits wrong attempts, replays one submission once and stores only a keyed fingerprint', async () => {
    const id = await confirmed();
    const other = await placeConfirmedOrder(world(), P.buyer1, {
      makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908,
    });
    // A six-digit space permits collisions. Keep the integration assertion deterministic if the two random order IDs collide.
    const wrong = code(other) === code(id) ? wrongCode(id) : code(other);
    const key = 'wrong-code-once';
    const rejection = await submit(id, wrong, P.makerA, key);
    expect(rejection).toMatchObject({ status: 422, body: { error: { code: 'invalid_code', remainingAttempts: 4 } } });
    expect(await submit(id, wrong, P.makerA, key))
      .toMatchObject({ status: 422, body: rejection.body, headers: { 'idempotent-replayed': 'true' } });
    expect(await submit(id, code(id), P.makerA, key)).toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });
    expect(await rows('SELECT failed_attempts, locked_until FROM handoff_code_attempts WHERE seller_order_id = $1', [id]))
      .toEqual([{ failed_attempts: 1, locked_until: null }]);
    const codeProof = submissionFingerprint(world().deps.config.HANDOFF_CODE_SECRET, id, wrong);
    expect(await rows(`SELECT body_digest, response FROM commands WHERE actor_id = $1 AND verb = 'handoff.code' AND idempotency_key = $2`, [P.makerA, key]))
      .toEqual([{ body_digest: digest({ orderId: id, body: codeProof }), response: rejection.body }]);
    expect(await rows(`SELECT COUNT(*)::int AS count FROM audit_events WHERE subject_id = $1 AND action = 'handoff.code_rejected'`, [id]))
      .toEqual([{ count: 1 }]);
    expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', [other])).toEqual([{ status: 'pending' }]);
  });

  it('starts the 15-minute lock after the fifth wrong attempt acquires the order and unlocks at the boundary', async () => {
    const id = await confirmed();
    for (const remainingAttempts of [4, 3, 2, 1]) {
      expect(await submit(id, wrongCode(id))).toMatchObject({ status: 422, body: { error: { remainingAttempts } } });
    }
    const fifth = await behindOrderLock(id, () => submit(id, wrongCode(id)), () => world().clock.advance(60_000));
    const retryAt = new Date(world().clock.now().getTime() + 15 * 60_000);
    expect(fifth).toMatchObject({ status: 422, body: { error: { remainingAttempts: 0 } } });
    expect(await rows('SELECT failed_attempts, locked_until FROM handoff_code_attempts WHERE seller_order_id = $1', [id]))
      .toEqual([{ failed_attempts: 5, locked_until: retryAt }]);
    world().clock.advance(15 * 60_000 - 1);
    expect(await submit(id, code(id)))
      .toMatchObject({ status: 429, body: { error: { code: 'code_locked', retryAt: retryAt.toISOString() } } });
    world().clock.advance(1);
    expect(await submit(id, wrongCode(id))).toMatchObject({ status: 422, body: { error: { remainingAttempts: 4 } } });
    expect(await submit(id, code(id))).toMatchObject({ status: 200, body: { status: 'completed', method: 'code', alreadyCompleted: false } });
    await expectCompletion(id, 'code', P.makerA);
  });

  it('serializes two correct submissions, preserves the original receipt and leaves charge, ledger and stock intact', async () => {
    const id = await confirmed();
    const initial = await getOrderAs(world(), P.buyer1, id);
    const paymentAndStock = () => Promise.all([
      rows('SELECT * FROM payment_attempts WHERE seller_order_id = $1', [id]),
      rows('SELECT * FROM stock_movements WHERE seller_order_id = $1', [id]),
      rows('SELECT * FROM journals WHERE seller_order_id = $1', [id]),
    ]);
    const before = await paymentAndStock();
    const keys = ['correct-code-first', 'correct-code-second'];
    const results = await behindOrderLock(id, () => Promise.all(keys.map((key) => submit(id, code(id), P.makerA, key))), undefined, 2);
    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(results.map((result) => result.body.alreadyCompleted).sort()).toEqual([false, true]);
    const winner = results.findIndex((result) => !result.body.alreadyCompleted);
    expect(await submit(id, code(id), P.makerA, keys[winner]))
      .toMatchObject({ status: 200, body: results[winner].body, headers: { 'idempotent-replayed': 'true' } });
    expect(await getCode(id)).toMatchObject({ status: 409, body: { error: { code: 'code_not_available', status: 'completed' } } });
    expect(await getOrderAs(world(), P.buyer1, id)).toMatchObject({ body: { status: 'completed', version: initial.body.version + 1 } });
    expect(await paymentAndStock()).toEqual(before);
    await expectCompletion(id, 'code', P.makerA);
  });

  it('records independent parties once and completes only after both confirm', async () => {
    const id = await confirmed();
    expect((await confirm(id, P.makerB)).status).toBe(404);
    const customerKey = 'customer-confirmation';
    const pending = { status: 'pending_other_party', confirmedBy: ['customer'] };
    expect((await confirm(id, P.buyer1, customerKey)).body).toEqual(pending);
    expect((await confirm(id, P.buyer1)).body).toEqual(pending);
    expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', [id])).toEqual([{ status: 'pending' }]);
    const completed = { status: 'completed', confirmedBy: ['customer', 'maker'] };
    expect((await confirm(id, P.makerA)).body).toEqual(completed);
    expect((await confirm(id, P.buyer1)).body).toEqual(completed);
    expect(await confirm(id, P.buyer1, customerKey))
      .toMatchObject({ body: pending, headers: { 'idempotent-replayed': 'true' } });
    expect(await rows('SELECT actor_id FROM handoff_confirmations WHERE seller_order_id = $1 ORDER BY party', [id]))
      .toEqual([{ actor_id: P.buyer1 }, { actor_id: P.makerA }]);
    await expectCompletion(id, 'dual_confirmation', P.makerA);
  });

  it('records only one confirmation when the same person is the buyer and maker', async () => {
    await setupPayment(world(), P.makerA);
    const id = await placeConfirmedOrder(world(), P.makerA, brownies);
    const pending = { status: 'pending_other_party', confirmedBy: ['customer'] };
    expect((await confirm(id, P.makerA)).body).toEqual(pending);
    expect((await confirm(id, P.makerA)).body).toEqual(pending);
    expect(await rows('SELECT actor_id, party FROM handoff_confirmations WHERE seller_order_id = $1', [id]))
      .toEqual([{ actor_id: P.makerA, party: 'customer' }]);
    expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', [id])).toEqual([{ status: 'pending' }]);
  });

  it('denies same-person code reads, submissions and replays while retaining independent Support review', async () => {
    await setupPayment(world(), P.makerA);
    const id = await placeConfirmedOrder(world(), P.makerA, brownies);
    const invalidCode = '99999';
    const replayKey = 'same-person-stored-rejection';
    const fingerprint = submissionFingerprint(world().deps.config.HANDOFF_CODE_SECRET, id, invalidCode);
    // Seed a harmless prior response so replay authorization can be tested without executing a proof submission.
    await rows(`INSERT INTO commands (actor_id, verb, idempotency_key, body_digest, status_code, response, created_at)
      VALUES ($1, 'handoff.code', $2, $3, 422, $4, $5)`, [P.makerA, replayKey, digest({ orderId: id, body: fingerprint }),
      JSON.stringify({ error: { code: 'invalid_code', messageKey: 'errors.invalid_code', remainingAttempts: 4 } }), world().clock.now()]);

    const effects = () => Promise.all([
      rows('SELECT status, version, completed_at, terminal_at FROM seller_orders WHERE id = $1', [id]),
      rows('SELECT * FROM payables WHERE seller_order_id = $1', [id]),
      rows('SELECT * FROM handoff_code_attempts WHERE seller_order_id = $1', [id]),
      rows('SELECT * FROM handoff_confirmations WHERE seller_order_id = $1 ORDER BY party', [id]),
      rows('SELECT * FROM handoff_review_requests WHERE seller_order_id = $1', [id]),
      rows('SELECT * FROM handoffs WHERE seller_order_id = $1', [id]),
      rows('SELECT * FROM audit_events WHERE subject_id = $1 ORDER BY id', [id]),
      rows('SELECT * FROM outbox WHERE aggregate_id = $1 ORDER BY id', [id]),
      rows('SELECT * FROM notifications WHERE event_key = $1 ORDER BY recipient_id', [`order.completed:${id}`]),
      rows(`SELECT * FROM commands WHERE actor_id = $1 AND verb = 'handoff.code' ORDER BY idempotency_key`, [P.makerA]),
    ]);
    const before = await effects();
    expect(before[0]).toMatchObject([{ status: 'confirmed', completed_at: null, terminal_at: null }]);
    expect(before[1]).toMatchObject([{ status: 'pending', earned_at: null, eligible_at: null }]);
    const denied = { status: 403, body: { error: { code: 'handoff_requires_distinct_parties' } } };
    expect(await getCode(id, P.makerA)).toMatchObject(denied);
    expect(await submit(id, invalidCode, P.makerA)).toMatchObject(denied);
    expect(await submit(id, invalidCode, P.makerA, replayKey)).toMatchObject(denied);
    expect(await effects()).toEqual(before);

    const note = 'Support reviewed independent pickup evidence';
    expect(await requestReview(id, P.makerA)).toMatchObject({ body: { status: 'review_requested' } });
    expect(await review(id, P.support, undefined, note)).toMatchObject({ status: 200, body: { method: 'support_review' } });
    expect(await rows('SELECT method, actor_id, evidence_note FROM handoffs WHERE seller_order_id = $1', [id]))
      .toEqual([{ method: 'support_review', actor_id: P.support, evidence_note: note }]);
    const afterReview = await effects();
    expect(afterReview[1]).toMatchObject([{ status: 'earned' }]);
    expect(await submit(id, invalidCode, P.makerA, replayKey)).toMatchObject(denied);
    expect(await effects()).toEqual(afterReview);
  });

  it('serializes a code and the final confirmation with a review pending', async () => {
    const id = await confirmed();
    await requestReview(id);
    await confirm(id, P.buyer1);
    const [codeResult, confirmation] = await behindOrderLock(id,
      () => Promise.all([submit(id, code(id)), confirm(id, P.makerA)]), undefined, 2);
    expect(codeResult).toMatchObject({ status: 200, body: { status: 'completed' } });
    expect(confirmation).toMatchObject({ status: 200, body: { status: 'completed' } });
    const method = codeResult.body.alreadyCompleted ? 'dual_confirmation' : 'code';
    expect(codeResult.body.method).toBe(method);
    const now = world().clock.now();
    await expectCompletion(id, method, P.makerA, now);
    expect(await rows('SELECT resolved_at, resolved_by FROM handoff_review_requests WHERE seller_order_id = $1', [id]))
      .toEqual([{ resolved_at: now, resolved_by: P.makerA }]);
    expect(await review(id, P.support)).toMatchObject({ status: 409, body: { error: { code: 'no_open_review_request' } } });
  });

  it('requires a genuine request and reason, current market authority, an independent reviewer and retained evidence', async () => {
    const id = await confirmed();
    expect(await review(id, P.support)).toMatchObject({ status: 409, body: { error: { code: 'no_open_review_request' } } });
    expect((await requestReview(id, P.buyer2)).status).toBe(404);
    expect((await requestReview(id, P.buyer1, '   ')).status).toBe(422);
    expect((await requestReview(id, P.buyer1, '💡x')).status).toBe(422);
    expect((await requestReview(id)).body).toEqual({ status: 'review_requested' });
    expect((await requestReview(id, P.makerA, 'A second report')).body).toEqual({ status: 'review_requested' });
    expect((await review(id, P.support, undefined, '   ')).status).toBe(422);
    expect((await review(id, P.support, undefined, '\u0000')).status).toBe(422);
    await rows(`INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES
      ($1, 'OPS', $3, $4), ($2, 'OPS', $5, $4)`, [P.makerA, P.makerB, M.pilot, world().clock.now(), M.london]);
    expect(await review(id, P.makerA)).toMatchObject({ status: 403, body: { error: { code: 'reviewer_is_party' } } });
    expect(await review(id, P.makerB)).toMatchObject({ status: 403, body: { error: { code: 'missing_grant' } } });
    expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', [id])).toEqual([{ status: 'pending' }]);

    const key = 'support-complete-review';
    const done = { status: 'completed', method: 'support_review' };
    expect(await review(id, P.support, key)).toMatchObject({ status: 200, body: done });
    expect(await review(id, P.support, key)).toMatchObject({ body: done, headers: { 'idempotent-replayed': 'true' } });
    expect(await review(id, P.founderA, undefined, 'A second note')).toMatchObject({ status: 200, body: done });
    expect(await rows('SELECT requested_by, reason, resolved_by FROM handoff_review_requests WHERE seller_order_id = $1', [id]))
      .toEqual([{ requested_by: P.buyer1, reason: 'Maker phone unavailable at pickup', resolved_by: P.support }]);
    expect(await rows('SELECT evidence_note FROM handoffs WHERE seller_order_id = $1', [id])).toEqual([{ evidence_note: evidenceNote }]);
    expect(await rows(`SELECT reason FROM audit_events WHERE subject_id = $1 AND action = 'handoff.review_requested'`, [id]))
      .toEqual([{ reason: 'Maker phone unavailable at pickup' }]);
    await expectCompletion(id, 'support_review', P.support);
  });

  it('records one reviewed completion under concurrent existing SUP and LEAD authority', async () => {
    const id = await confirmed();
    await requestReview(id);
    await rows(`UPDATE role_grants SET market_id = $2 WHERE person_id = $1 AND role = 'OPS'`, [P.founderB, M.london]);
    const reviewers = [P.support, P.founderB];
    const notes = [evidenceNote, 'Both parties confirmed through support chat'];
    const results = await behindOrderLock(id,
      () => Promise.all(reviewers.map((person, index) => review(id, person, undefined, notes[index]))), undefined, 2);
    for (const result of results) expect(result).toMatchObject({ status: 200, body: { method: 'support_review' } });
    const [winner] = await rows('SELECT actor_id, evidence_note FROM handoffs WHERE seller_order_id = $1', [id]);
    expect(reviewers).toContain(winner.actor_id);
    expect(winner.evidence_note).toBe(notes[reviewers.indexOf(winner.actor_id)]);
    await expectCompletion(id, 'support_review', winner.actor_id);
  });

  it('checks grant expiry after waiting for the order, then allows an existing eligible OPS reviewer', async () => {
    const id = await confirmed();
    await requestReview(id);
    await rows(`UPDATE role_grants SET expires_at = $2 WHERE person_id = $1 AND role = 'SUP'`,
      [P.support, new Date(world().clock.now().getTime() + 1_000)]);
    const expired = await behindOrderLock(id, () => review(id, P.support), () => world().clock.advance(1_000));
    expect(expired).toMatchObject({ status: 403, body: { error: { code: 'missing_grant' } } });
    expect(await rows('SELECT * FROM handoffs WHERE seller_order_id = $1', [id])).toEqual([]);
    expect(await review(id, P.founderA)).toMatchObject({ status: 200, body: { method: 'support_review' } });
    await expectCompletion(id, 'support_review', P.founderA);
  });

  it('rechecks current reviewer grant after an advisory replay wait', async () => {
    const id = await confirmed();
    await requestReview(id);
    const key = 'review-revoked-while-waiting';
    expect((await review(id, P.support, key)).status).toBe(200);
    const holder = await world().deps.pool.connect();
    let replay: ReturnType<typeof review> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${P.support}:handoff.complete_review:${key}`]);
      await holder.query(`UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'Synthetic revoked grant'
        WHERE person_id = $1 AND role = 'SUP'`, [P.support, world().clock.now(), P.founderA]);
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      replay = review(id, P.support, key);
      await waitForBlocked(pid, 'pg_advisory_xact_lock');
      await holder.query('COMMIT');
      expect(await replay).toMatchObject({ status: 403, body: { error: { code: 'missing_grant' } } });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await replay?.catch(() => undefined);
    }
    await expectCompletion(id, 'support_review', P.support);
  });

  it('validates current status after waiting even on a same-key replay', async () => {
    const id = await confirmed();
    const key = 'wrong-before-cancellation';
    expect((await submit(id, wrongCode(id), P.makerA, key)).status).toBe(422);
    const holder = await world().deps.pool.connect();
    let replay: ReturnType<typeof submit> | undefined;
    try {
      await holder.query('BEGIN');
      // Model the order row committed by the separate cancellation owner.
      await holder.query(`UPDATE seller_orders SET status = 'canceled', terminal_at = $2 WHERE id = $1`, [id, world().clock.now()]);
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      replay = submit(id, wrongCode(id), P.makerA, key);
      await waitForBlocked(pid, 'seller_orders%FOR UPDATE');
      await holder.query('COMMIT');
      expect(await replay).toMatchObject({ status: 409, body: { error: { code: 'handoff_not_available', status: 'canceled' } } });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await replay?.catch(() => undefined);
    }
    expect(await rows('SELECT failed_attempts FROM handoff_code_attempts WHERE seller_order_id = $1', [id])).toEqual([{ failed_attempts: 1 }]);
    expect(await rows('SELECT * FROM handoffs WHERE seller_order_id = $1', [id])).toEqual([]);
  });

  it('rolls completion back atomically if the previously recorded payable cannot be earned', async () => {
    const id = await confirmed();
    await rows(`UPDATE payables SET status = 'reversed', reversed_at = $2 WHERE seller_order_id = $1`, [id, world().clock.now()]);
    expect(await submit(id, code(id))).toMatchObject({ status: 409, body: { error: { code: 'handoff_payable_not_pending' } } });
    expect((await getOrderAs(world(), P.buyer1, id)).body.status).toBe('confirmed');
    expect(await rows('SELECT * FROM handoffs WHERE seller_order_id = $1', [id])).toEqual([]);
    expect(await rows(`SELECT * FROM audit_events WHERE subject_id = $1 AND action = 'handoff.completed'`, [id])).toEqual([]);
    expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', [id])).toEqual([{ status: 'reversed' }]);
  });
});
