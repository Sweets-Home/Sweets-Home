import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { assertCaseRefundDispatch } from '../../../src/modules/operations/cases/execution';
import { resendRefund } from '../../../src/modules/payments/refunds';
import { api, deliverEvent, drain, type Sandbox } from '../../../src/sandbox/driver';
import { SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from '../partial-refunds/fixture';

const { people: P } = SANDBOX_IDS;
const reason = 'Synthetic packing review';
const lines = [{ unitPriceMinor: 1000, quantity: 1 }, { unitPriceMinor: 3000, quantity: 1 }];

describe('registered case refund worker and Finance retry', () => {
  let sb: Sandbox;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const bind = () => Object.assign(sb.deps, { caseRefundGuard: assertCaseRefundDispatch });
  const unbind = () => Reflect.deleteProperty(sb.deps, 'caseRefundGuard');
  const retry = (id: string, key: string = randomUUID(), actor: string = P.founderA) =>
    api(sb, actor, 'POST', `/v1/ops/refunds/${id}/retry`, { reason }, { idempotencyKey: key });
  const revoke = (person: string, role: string) => rows(
    "UPDATE role_grants SET revoked_at=$3,revoked_by=$4,revoke_reason='Rotation' WHERE person_id=$1 AND role=$2 RETURNING id",
    [person, role, sb.clock.now(), P.founderB]);

  beforeEach(async () => {
    ({ sb } = await freshWorld());
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  async function execute() {
    // Only the sandbox dependency is bound. The worker and provider run unmodified.
    bind();
    const { orderId, lineId, complete } = await prepare(sb, lines);
    await complete();
    const opened = await api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cases`, {
      issue: 'missing_item', lineIds: [lineId], statement: 'One package was missing',
    });
    expect(opened.status).toBe(201);
    const act = (who: string, expectedVersion: number, body: object) =>
      api(sb, who, 'POST', `/v1/cases/${opened.body.caseId}/actions`, { expectedVersion, ...body });
    expect((await act(P.support, 1, {
      type: 'decide', outcome: 'maker_debit', amountMinor: 1060, reason, corroboration: { kind: 'record', reference: 'packing' },
    })).status).toBe(200);
    expect((await act(P.makerA, 2, { type: 'accept' })).status).toBe(200);
    expect((await act(P.founderA, 3, { type: 'execute', reason })).body.status).toBe('verifying');
    const [{ id }] = await rows('SELECT id FROM refunds');
    const appeal = () => act(P.buyer1, 4, { type: 'appeal', reason });
    const uphold = () => act(P.founderB, 5, { type: 'review', outcome: 'uphold', reason });
    const reviewFailure = async () => {
      expect((await act(P.support, 4, { type: 'reopen', reason })).body.status).toBe('under_review');
      expect((await uphold()).body.status).toBe('verifying');
    };
    return { id, orderId, lineId, appeal, uphold, reviewFailure };
  }

  async function failSend() {
    const sale = await execute();
    sb.fake.scriptRefunds('fail');
    await drain(sb);
    expect(await rows('SELECT status FROM refunds')).toEqual([{ status: 'failed' }]);
    return sale;
  }

  async function expectSettledOnce() {
    expect(await rows('SELECT amount_minor, settled_at IS NOT NULL AS settled FROM refund_reservations'))
      .toEqual([{ amount_minor: 1060, settled: true }]);
    expect(await rows("SELECT id FROM journals WHERE kind='refund_settled'")).toHaveLength(1);
    expect(await rows("SELECT id FROM refunds WHERE status='settled'")).toHaveLength(1);
  }

  it('fails closed without the real guard and rechecks the same operation after staff requeue', async () => {
    await execute();
    unbind();
    const [job] = await rows("UPDATE jobs SET max_attempts=1 WHERE kind='refund.send' RETURNING id,operation_key");
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    const requeue = async () => {
      expect((await api(sb, P.founderA, 'POST', `/v1/ops/jobs/${job.id}/requeue`, { reason })).status).toBe(200);
      await drain(sb);
    };
    Object.assign(sb.deps, { caseRefundGuard: async () => undefined });
    await requeue();
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    bind();
    await requeue();
    expect(sb.fake.calls.createRefund.map(r => r.operationKey)).toEqual([job.operation_key]);
    await expectSettledOnce();
  });

  it('honors an appeal committed during preflight, then sends an independently confirmed missing line once', async () => {
    const { appeal, orderId, lineId } = await execute();
    const lookup = sb.fake.retrievePayment.bind(sb.fake);
    let status: string | undefined;
    vi.spyOn(sb.fake, 'retrievePayment').mockImplementationOnce(async id => {
      const charge = await lookup(id);
      status = (await appeal()).body.status;
      return charge;
    });
    await drain(sb);
    expect(status).toBe('under_review');
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId })).status).toBe(200);
    sb.clock.advance(600_000);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    await expectSettledOnce();
  });

  async function waitForBlock(pid: number, query: string) {
    await vi.waitFor(async () => {
      expect(await rows(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
        AND $1 = ANY(pg_blocking_pids(pid)) AND query LIKE $2`, [pid, query])).toHaveLength(1);
    }, { timeout: 5000, interval: 25 });
  }

  async function expireAfterSecond(person: string, role: string) {
    const end = new Date(+sb.clock.now() + 1000);
    expect(await rows(`UPDATE role_grants SET expires_at=$3 WHERE person_id=$1 AND role=$2
      AND revoked_at IS NULL RETURNING id`, [person, role, end])).toHaveLength(1);
    return end.toISOString();
  }

  async function duringOrderWait<T>(orderId: string, run: () => Promise<T>, whenBlocked: () => Promise<void>) {
    let pending: Promise<T> | undefined;
    try {
      await withTx(sb.deps.pool, async tx => {
        const { rows: [{ pid }] } = await tx.query('SELECT pg_backend_pid() AS pid FROM seller_orders WHERE id=$1 FOR UPDATE', [orderId]);
        pending = run();
        await waitForBlock(pid, '%AS "sessionId"%');
        expect((await tx.query('SELECT id FROM payment_attempts WHERE seller_order_id=$1 FOR UPDATE NOWAIT', [orderId])).rowCount).toBe(1);
        await whenBlocked();
      });
    } finally {
      await pending;
    }
    return pending!;
  }

  it('checks the order inside the lease before capture and honors a signer revocation during that wait', async () => {
    const { orderId } = await execute();
    await duringOrderWait(orderId, () => drain(sb), async () => {
      expect(await rows("SELECT id FROM jobs WHERE kind='refund.send' FOR UPDATE SKIP LOCKED")).toHaveLength(0);
      expect(sb.fake.calls.createRefund).toHaveLength(0);
      expect(await revoke(P.support, 'SUP')).toHaveLength(1);
    });
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    expect(await rows("SELECT last_error FROM jobs WHERE kind='refund.send'")).toEqual([{ last_error: 'case_authority_changed' }]);
  });

  it('blocks dispatch when the signer expires during the final refund lock wait', async () => {
    const { id } = await execute();
    const end = await expireAfterSecond(P.support, 'SUP');
    const lookup = sb.fake.retrievePayment.bind(sb.fake);
    let pending: Promise<number> | undefined;
    try {
      await withTx(sb.deps.pool, async tx => {
        const { rows: [{ pid }] } = await tx.query('SELECT pg_backend_pid() AS pid');
        vi.spyOn(sb.fake, 'retrievePayment').mockImplementationOnce(async payment => {
          const snapshot = await lookup(payment);
          await tx.query('SELECT id FROM refunds WHERE id=$1 FOR UPDATE', [id]);
          return snapshot;
        });
        pending = drain(sb);
        await waitForBlock(pid, '%FOR UPDATE OF r, rr%');
        expect(sb.fake.calls.createRefund).toHaveLength(0);
        sb.clock.set(end);
      });
    } finally {
      await pending;
    }
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    expect(await rows("SELECT id FROM journals WHERE kind='refund_settled'")).toHaveLength(0);
    expect(await rows("SELECT last_error FROM jobs WHERE kind='refund.send'")).toEqual([{ last_error: 'case_authority_changed' }]);
  });

  it('blocks an ambiguous replay under appeal and resumes with the exact original key after review', async () => {
    const { appeal, uphold } = await execute();
    sb.fake.scriptRefunds('lost_response');
    await drain(sb);
    const [first] = sb.fake.calls.createRefund;
    expect(first).toBeDefined();
    expect((await appeal()).body.status).toBe('under_review');
    sb.clock.advance(600_000);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toEqual([first]);
    expect((await uphold()).body.status).toBe('verifying');
    sb.clock.advance(600_000);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toEqual([first, first]);
    await expectSettledOnce();
  });

  it.each(['known object', 'inbox'] as const)('settles a sent refund by %s while appealed and unbound', async source => {
    const { appeal } = await execute();
    sb.fake.scriptRefunds(source === 'inbox' ? 'lost_response' : 'pending');
    await drain(sb);
    expect((await appeal()).body.status).toBe('under_review');
    unbind();
    if (source === 'inbox') {
      const transactions = await sb.fake.listTransactions({ from: new Date(0), to: new Date(+sb.clock.now() + 1) });
      const refund = transactions.find(t => t.kind === 'refund')!;
      await deliverEvent(sb, 'refund.updated', refund.objectId);
    } else {
      const [{ provider_object_id: id }] = await rows('SELECT provider_object_id FROM refunds');
      sb.fake.settleRefund(id, 'succeeded');
      sb.clock.advance(600_000);
    }
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    await expectSettledOnce();
  });

  it('recognizes a verified settlement committed during ambiguous replay preflight', async () => {
    await execute();
    sb.fake.scriptRefunds('lost_response');
    await drain(sb);
    sb.clock.advance(600_000);
    const transactions = await sb.fake.listTransactions({ from: new Date(0), to: sb.clock.now() });
    const refund = transactions.find(t => t.kind === 'refund')!;
    const lookup = sb.fake.retrievePayment.bind(sb.fake);
    vi.spyOn(sb.fake, 'retrievePayment').mockImplementationOnce(async id => {
      const charge = await lookup(id);
      await deliverEvent(sb, 'refund.updated', refund.objectId);
      await drain(sb);
      return charge;
    });
    await drain(sb);
    expect(await rows("SELECT outcome FROM provider_events WHERE type='refund.updated'")).toEqual([{ outcome: 'settled' }]);
    sb.clock.advance(600_000);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    await expectSettledOnce();
  });

  it('does not let the legacy resend helper or unreviewed Finance case retry replace a failed attempt', async () => {
    const { id } = await failSend();
    await expect(withTx(sb.deps.pool, tx => resendRefund(tx, { refundId: id, now: sb.clock.now() })))
      .rejects.toThrow('case_execution_blocked');
    expect(await retry(id)).toMatchObject({ status: 409, body: { error: { code: 'case_failure_review_required' } } });
    expect(await rows('SELECT status FROM refunds')).toEqual([{ status: 'failed' }]);
    expect(await rows("SELECT id FROM audit_events WHERE action='refund.retried'")).toHaveLength(0);
  });

  it('requires the actual binding, original executor and fresh review, with one successor and authorized receipt replay', async () => {
    const { id, reviewFailure } = await failSend();
    await reviewFailure();
    const key = randomUUID();
    unbind();
    expect(await retry(id, key)).toMatchObject({ status: 503, body: { error: { code: 'case_execution_unavailable' } } });
    bind();
    const fence = sb.deps.config.RESTORE_FENCE;
    sb.deps.config.RESTORE_FENCE = '1';
    expect(await retry(id, key)).toMatchObject({ status: 503, body: { error: { code: 'case_execution_unavailable' } } });
    sb.deps.config.RESTORE_FENCE = fence;
    await rows("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES($1,'FIN',NULL,$2)", [P.buyer2, sb.clock.now()]);
    expect(await retry(id, key, P.buyer2)).toMatchObject({ status: 409, body: { error: { code: 'case_execution_blocked' } } });
    const attempts = await Promise.all([retry(id, key), retry(id, key)]);
    expect(attempts.map(r => r.status)).toEqual([201, 201]);
    expect(attempts[0].body).toEqual(attempts[1].body);
    expect(attempts.map(r => r.headers['idempotent-replayed']).sort()).toEqual(['false', 'true']);
    expect(await rows("SELECT id FROM audit_events WHERE action='refund.retried'")).toHaveLength(1);
    expect(await rows('SELECT id FROM refunds WHERE retry_of=$1', [id])).toEqual([{ id: attempts[0].body.refundId }]);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(2);
    await expectSettledOnce();
    expect(await revoke(P.founderA, 'FIN')).toHaveLength(1);
    expect((await retry(id, key)).status).toBe(403);
  });

  it('denies a retry when its reviewer is revoked during the order wait without consuming the failure', async () => {
    const { id, orderId, reviewFailure } = await failSend();
    await reviewFailure();
    const response = await duringOrderWait(orderId, () => retry(id), async () => {
      expect(await revoke(P.founderB, 'OWN')).toHaveLength(1);
    });
    expect(response).toMatchObject({ status: 409, body: { error: { code: 'case_authority_changed' } } });
    expect(await rows('SELECT status FROM refunds')).toEqual([{ status: 'failed' }]);
  });

  it('rolls back the retry when the reviewer expires during the command receipt wait', async () => {
    const { id, reviewFailure } = await failSend();
    await reviewFailure();
    const end = await expireAfterSecond(P.founderB, 'OWN');
    const key = randomUUID();
    let pending: ReturnType<typeof retry> | undefined;
    try {
      await withTx(sb.deps.pool, async tx => {
        await tx.query('LOCK TABLE commands IN SHARE MODE');
        const { rows: [{ pid }] } = await tx.query('SELECT pg_backend_pid() AS pid');
        pending = retry(id, key);
        await waitForBlock(pid, '%INSERT INTO commands%');
        sb.clock.set(end);
      });
    } finally {
      await pending;
    }
    expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'case_authority_changed' } } });
    expect(await rows('SELECT id, status FROM refunds')).toEqual([{ id, status: 'failed' }]);
    expect(await rows("SELECT id FROM jobs WHERE kind='refund.send'")).toHaveLength(1);
    expect(await rows("SELECT id FROM audit_events WHERE action='refund.retried'")).toHaveLength(0);
    expect(await rows('SELECT 1 FROM commands WHERE idempotency_key=$1', [key])).toHaveLength(0);
  });

  it('allows ordinary refunds and Finance retry without case execution enabled', async () => {
    const { orderId, lineId, complete } = await prepare(sb, lines);
    await complete();
    sb.fake.scriptRefunds('fail');
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId })).status).toBe(200);
    await drain(sb);
    const [{ id }] = await rows("SELECT id FROM refunds WHERE status='failed'");
    expect((await retry(id)).status).toBe(201);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(2);
    await expectSettledOnce();
  });
});
