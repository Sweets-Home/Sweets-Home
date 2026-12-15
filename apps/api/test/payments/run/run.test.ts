import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { recordPayoutDestination } from '../../../src/modules/ledger/execution/bridge';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal } from '../../../src/modules/ledger/payouts';
import { FencedPaymentProvider } from '../../../src/ops/fenced-provider';
import * as audit from '../../../src/platform/audit';
import { api, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from '../partial-refunds/fixture';

const { people: P, markets: M } = S;
const url = '/v1/ops/payout-runs';
const scope = { makerId: C.makers.a, marketId: M.pilot, currency: 'USD' };
const runDate = '2026-12-16';
const cutoffAt = '2026-12-16T05:00:00.000Z';
const runAt = '2026-12-16T14:00:00.000Z';
const schedule = { action: 'schedule', makerId: scope.makerId, runDate };
const start = { ...schedule, action: 'start' };

describe('explicit Finance sandbox payout runs', () => {
  let sb: Sandbox;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const post = (body: object, key: string = randomUUID(), person: string | null = P.founderA) =>
    api(sb, person, 'POST', url, body, { idempotencyKey: key });
  const jobs = () => rows("SELECT operation_key, payload, status FROM jobs WHERE kind='payout.send'");
  const destination = () => withTx(sb.deps.pool, tx => recordPayoutDestination(tx, scope, {
    provider: 'fake', environment: 'test', account: sb.fake.account, destination: 'synthetic_destination',
    reference: randomUUID(), observedAt: sb.clock.now(), verified: true,
  }));
  const grant = (market: string) => rows("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES($1,'FIN',$2,$3)",
    [P.buyer2, market, sb.clock.now()]);
  const revoke = () => rows(`UPDATE role_grants SET revoked_at=$2,revoked_by=$3,revoke_reason='Rotation'
    WHERE person_id=$1 AND role='FIN' AND revoked_at IS NULL RETURNING id`, [P.buyer2, sb.clock.now(), P.founderB]);

  beforeEach(async () => {
    ({ sb } = await freshWorld());
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  async function eligible(verified = true) {
    const sale = await prepare(sb, [{ unitPriceMinor: 4000, quantity: 1 }]);
    await sale.complete();
    const [payable] = await rows('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1', [sale.orderId]);
    await withTx(sb.deps.pool, async tx => {
      await recordPayoutCycle(tx, scope, { version: 'v1', plan: 'basic', cadence: 'fortnightly',
        effectiveAt: new Date('2026-12-01T05:00Z'), anchor: runDate, cutoffDaysBefore: 0,
        cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 });
      await recordPayoutSignal(tx, scope, { kind: 'available', reference: randomUUID(),
        observedAt: new Date('2026-12-14T15:00Z'), payableId: payable.id, amountMinor: payable.amount_minor });
    });
    if (verified) await destination();
    sb.clock.set(cutoffAt);
  }

  async function unpaid() {
    expect(await rows('SELECT 1 FROM payout_execution_events')).toEqual([]);
    expect(await rows('SELECT 1 FROM payout_settlements')).toEqual([]);
    expect(await rows("SELECT 1 FROM journals WHERE kind='payout_paid'")).toEqual([]);
    expect(await rows('SELECT status FROM payables')).toEqual([{ status: 'earned' }]);
  }

  it('seals the preview once, waits for an explicit due start and replays a lost receipt across keys', async () => {
    await eligible();
    const preview = await withTx(sb.deps.pool, tx => inspectPayout(tx, scope, runDate, () => sb.clock.now(), sb.fake.account));
    expect(preview.availableMinor).toBe(4160);
    const scheduled = await Promise.all([post(schedule), post(schedule)]);
    expect(scheduled.map(r => r.status)).toEqual([200, 200]);
    const sealed = scheduled[0].body;
    expect(scheduled[1].body).toEqual(sealed);
    expect(sealed).toEqual({ ...scope, runDate, cutoffAt, runAt, scheduledAt: cutoffAt, state: 'scheduled',
      batchId: expect.any(String), netMinor: preview.availableMinor });
    expect(await rows('SELECT id FROM payout_batches')).toEqual([{ id: sealed.batchId }]);
    expect(await jobs()).toEqual([]);
    sb.clock.set(runAt);
    sb.clock.advance(-1);
    expect(await post(start)).toMatchObject({ status: 409, body: { error: { code: 'payout_not_due' } } });
    sb.clock.advance(60_001);
    expect(await jobs()).toEqual([]);
    const key = randomUUID();
    expect((await post(start, key)).status).toBe(202); // caller loses the response body
    const [command] = await rows('SELECT attempt_id, person_id, replaces FROM payout_execution_commands');
    expect(command).toEqual({ attempt_id: sealed.batchId, person_id: P.founderA, replaces: null });
    sb.clock.advance(300_000);
    const [again, otherKey] = await Promise.all([post(start, key), post(start)]);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.headers['cache-control']).toBe('no-store');
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ ...sealed, state: 'queued', attemptId: command.attempt_id, queuedAt: '2026-12-16T14:01:00.000Z' });
    expect(otherKey.body).toEqual(again.body);
    expect((await post(schedule, key)).body.error.code).toBe('idempotency_key_reused');
    expect(await jobs()).toEqual([{ operation_key: 'payout.send:' + command.attempt_id,
      payload: { attemptId: command.attempt_id }, status: 'ready' }]);
    expect(await rows('SELECT amount_minor FROM payout_executions')).toEqual([{ amount_minor: preview.availableMinor }]);
    expect(await rows("SELECT action FROM audit_events WHERE subject_type='payout_batch' ORDER BY at"))
      .toEqual([{ action: 'payout.scheduled' }, { action: 'payout.queued' }]);
    await unpaid();
  });

  it('converges concurrent starts and duplicate HTTP keys on one exact initial attempt', async () => {
    await eligible();
    sb.clock.set(runAt);
    const key = randomUUID();
    const results = await Promise.all([post(start, key), post(start, key), post(start), post(start)]);
    expect(results.map(r => r.status)).toEqual([202, 202, 202, 202]);
    for (const result of results) expect(result.body).toEqual(results[0].body);
    expect(await rows('SELECT 1 FROM payout_batches')).toHaveLength(1);
    expect(await rows('SELECT 1 FROM payout_execution_commands')).toHaveLength(1);
    expect(await jobs()).toHaveLength(1);
    await unpaid();
  });

  it('recovers a committed schedule after queue refusal without binding the same key to a second run', async () => {
    await eligible(false);
    sb.clock.set(runAt);
    const key = randomUUID();
    expect((await post(start, key)).status).toBe(409);
    const [batch] = await rows('SELECT id FROM payout_batches');
    expect(batch).toBeDefined();
    expect(await jobs()).toEqual([]);
    expect(await rows('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    sb.clock.advance(60_000);
    await destination();
    expect((await post({ ...start, runDate: '2026-12-30' }, key)).body.error.code).toBe('idempotency_key_reused');
    const result = await post(start, key);
    expect(result).toMatchObject({ status: 202, body: { state: 'queued', batchId: batch.id, netMinor: 4160 } });
    expect(await jobs()).toHaveLength(1);
    expect(await rows('SELECT 1 FROM payout_batches')).toHaveLength(1);
    await unpaid();
  });

  it('recovers the original queued command if the receipt transaction fails after enqueue', async () => {
    await eligible();
    sb.clock.set(runAt);
    const key = randomUUID();
    vi.spyOn(audit, 'recordAudit').mockRejectedValueOnce(Object.assign(new Error('Synthetic receipt failure'), { code: '40001' }));
    expect((await post(start, key)).status).toBe(503);
    const [command] = await rows('SELECT attempt_id FROM payout_execution_commands');
    const originalJobs = await jobs();
    expect(originalJobs).toHaveLength(1);
    expect(await rows("SELECT 1 FROM audit_events WHERE action='payout.queued'")).toEqual([]);
    sb.clock.advance(600_000);
    const restored = await post(start, key);
    expect(restored).toMatchObject({ status: 202, body: { state: 'queued', queuedAt: runAt, attemptId: command.attempt_id } });
    expect(await jobs()).toEqual(originalJobs);
    expect(await rows("SELECT 1 FROM audit_events WHERE action='payout.queued'")).toHaveLength(1);
    await unpaid();
  });

  it('recovers a sealed schedule after a lost receipt without silently starting it', async () => {
    await eligible();
    const key = randomUUID();
    vi.spyOn(audit, 'recordAudit').mockRejectedValueOnce(Object.assign(new Error('Synthetic receipt failure'), { code: '40001' }));
    expect((await post(schedule, key)).status).toBe(503);
    const [batch] = await rows('SELECT id FROM payout_batches');
    sb.clock.set(runAt);
    sb.clock.advance(60_000);
    expect(await post(schedule, key)).toMatchObject({ status: 200, body: {
      batchId: batch.id, state: 'scheduled', scheduledAt: cutoffAt, netMinor: 4160,
    } });
    expect(await rows('SELECT 1 FROM payout_batches')).toHaveLength(1);
    expect(await jobs()).toEqual([]);
    await unpaid();
  });

  it('rejects premature starts before sealing, off-cycle dates and a missed scheduling window', async () => {
    await eligible();
    sb.clock.advance(-1);
    expect((await post(schedule)).status).toBe(409);
    sb.clock.advance(1);
    expect((await post(start)).body.error.code).toBe('payout_not_due');
    expect((await post({ ...schedule, runDate: '2026-12-17' })).status).toBe(409);
    sb.clock.set(runAt);
    sb.clock.advance(1);
    expect((await post(start)).status).toBe(409);
    expect(await rows('SELECT 1 FROM payout_batches')).toEqual([]);
    expect(await jobs()).toEqual([]);
  });

  it('does not queue a held batch and cannot use a new key to release an independent hold', async () => {
    await eligible();
    const signal = (reference: string) => withTx(sb.deps.pool, tx => recordPayoutSignal(tx, scope, {
      reference, observedAt: sb.clock.now(), kind: 'hold', payableId: null, reason: 'Synthetic review',
    }));
    await signal('before');
    expect((await post(schedule)).status).toBe(409);
    expect(await rows('SELECT 1 FROM payout_batches')).toEqual([]);
    await withTx(sb.deps.pool, tx => recordPayoutSignal(tx, scope, { reference: 'released', observedAt: sb.clock.now(),
      kind: 'release', holdRef: 'before', reason: 'Review complete' }));
    expect((await post(schedule)).status).toBe(200);
    await signal('after');
    sb.clock.set(runAt);
    expect((await post(start)).status).toBe(409);
    expect((await post(start)).status).toBe(409);
    expect(await jobs()).toEqual([]);
    await unpaid();
  });

  it('derives market authority, rejects overrides, and protects the stored receipt after revocation', async () => {
    await eligible();
    expect((await post(schedule, randomUUID(), null)).status).toBe(401);
    expect((await post(schedule, randomUUID(), P.founderB)).status).toBe(404);
    await grant(M.london);
    expect((await post(schedule, randomUUID(), P.buyer2)).status).toBe(404);
    for (const extra of [{ marketId: M.pilot }, { currency: 'USD' }, { netMinor: 1 }, { offset: {} }, { replaces: null },
      { attemptId: randomUUID() }, { report: 'paid' }, { actorId: P.founderA }, { grantId: randomUUID() },
      { expiresAt: null }, { destination: 'other' }, { runDate: '2026-02-30' }]) {
      expect((await post({ ...start, ...extra })).status).toBe(422);
    }
    expect((await post(schedule, 'short')).status).toBe(422);
    expect(await rows('SELECT 1 FROM payout_batches')).toEqual([]);
    await grant(M.pilot);
    sb.clock.set(runAt);
    const key = randomUUID();
    expect((await post(start, key, P.buyer2)).status).toBe(202);
    expect(await rows('SELECT person_id FROM payout_execution_commands')).toEqual([{ person_id: P.buyer2 }]);
    expect((await post(start, key, P.founderA)).status).toBe(409);
    await revoke();
    expect((await post(start, key, P.buyer2)).status).toBe(404);
    await grant(M.pilot);
    expect((await post(start, key, P.buyer2)).status).toBe(404);
    expect(await jobs()).toHaveLength(1);
  });

  it.each(['revocation', 'rotation'])('does not schedule after Finance grant %s during a payout scope wait', async change => {
    await eligible();
    await grant(M.pilot);
    let request: ReturnType<typeof post> | undefined;
    try {
      await withTx(sb.deps.pool, async tx => {
        const { rows: [{ pid }] } = await tx.query(
          "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended('payout:' || $1::uuid::text, 0))", [scope.makerId]);
        request = post(schedule, randomUUID(), P.buyer2);
        await vi.waitFor(async () => {
          expect(await rows("SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%payout:%'", [pid]))
            .toHaveLength(1);
        }, { timeout: 5000 });
        expect(await revoke()).toHaveLength(1);
        if (change === 'rotation') await grant(M.pilot);
      });
    } finally { await request; }
    expect(await rows('SELECT 1 FROM payout_batches')).toEqual([]);
    expect(await jobs()).toEqual([]);
    expect((await request!).status).toBe(404);
  });

  it.each(['revoked', 'expired', 'extended'])('blocks grant rotation while queue waits when the original grant is %s', async change => {
    await eligible();
    expect((await post(schedule)).status).toBe(200);
    sb.clock.set(runAt);
    const [grantRow] = await rows(`INSERT INTO role_grants(person_id,role,market_id,granted_at,expires_at)
      VALUES($1,'FIN',$2,$3,$4) RETURNING id`, [P.buyer2, M.pilot, sb.clock.now(), new Date(+sb.clock.now() + 1000)]);
    let request: ReturnType<typeof post> | undefined;
    try {
      await withTx(sb.deps.pool, async tx => {
        const { rows: [{ pid }] } = await tx.query(
          'SELECT pg_backend_pid() AS pid FROM seller_orders WHERE maker_id=$1 FOR UPDATE', [scope.makerId]);
        request = post(start, randomUUID(), P.buyer2);
        await vi.waitFor(async () => {
          expect(await rows(`SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))
            AND query LIKE '%FROM seller_orders WHERE id=ANY%FOR UPDATE%'`, [pid])).toHaveLength(1);
        }, { timeout: 5000 });
        if (change === 'extended') {
          await rows('UPDATE role_grants SET expires_at=NULL WHERE id=$1', [grantRow.id]);
          sb.clock.advance(1000);
        } else {
          if (change === 'revoked') expect(await revoke()).toEqual([{ id: grantRow.id }]);
          else sb.clock.advance(1000);
          await grant(M.pilot);
        }
      });
    } finally { await request; }
    expect(await jobs()).toEqual([]);
    expect(await rows('SELECT grant_id FROM payout_execution_commands')).toEqual([]);
    expect((await request!).status).toBe(404);
    await unpaid();
  });

  it('refuses fenced and Stripe configurations and a fenced adapter before scheduling', async () => {
    sb.deps.config.RESTORE_FENCE = '1';
    expect((await post(schedule)).status).toBe(503);
    sb.deps.config.RESTORE_FENCE = '0';
    sb.deps.config.PAYMENT_PROVIDER = 'stripe';
    expect((await post(schedule)).status).toBe(503);
    sb.deps.config.PAYMENT_PROVIDER = 'fake';
    sb.deps.payments = new FencedPaymentProvider();
    expect((await post(schedule)).status).toBe(503);
    expect(await rows('SELECT 1 FROM payout_batches')).toEqual([]);
    expect(await jobs()).toEqual([]);
  });
});
