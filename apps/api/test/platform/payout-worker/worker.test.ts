import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { jobHandlers } from '../../../src/jobs/registry';
import { FakePayoutProvider } from '../../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../../src/modules/ledger/execution/bridge';
import { recordPayoutCycle, recordPayoutSignal } from '../../../src/modules/ledger/payouts';
import { FakePaymentProvider } from '../../../src/modules/payments/fake-provider';
import { FencedPaymentProvider } from '../../../src/ops/fenced-provider';
import { enqueueJob, runDueJobs } from '../../../src/platform/jobs';
import type { Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { createWorkerDeps, runJobWorker, type AppDeps } from '../../../src/worker-deps';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from '../../payments/partial-refunds/fixture';

const scope = { makerId: CATALOG_IDS.makers.a, marketId: SANDBOX_IDS.markets.pilot, currency: 'USD' };
const fin = SANDBOX_IDS.people.founderA;
const runDate = '2026-12-16';
const key = (id: string) => 'payout.send:' + id;

describe('registered sandbox payout worker', () => {
  let sb: Sandbox;
  let worker: AppDeps;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const jobs = () => rows("SELECT status, attempts, last_error FROM jobs WHERE kind='payout.send'");
  const events = () => rows("SELECT attempt_id, event->>'kind' AS kind FROM payout_execution_events ORDER BY ordinal");
  const tick = (deps = worker) => runDueJobs(deps, jobHandlers);

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    worker = await createWorkerDeps({ ...sb.deps.config }, sb.clock);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await worker.pool.end();
    await sb.app.close();
  });

  async function queue() {
    const sale = await prepare(sb, [{ unitPriceMinor: 4000, quantity: 1 }]);
    await sale.complete();
    const [payable] = await rows('SELECT id, amount_minor FROM payables WHERE seller_order_id=$1', [sale.orderId]);
    await withTx(sb.deps.pool, async tx => {
      await recordPayoutDestination(tx, scope, { provider: 'fake', environment: 'test', account: sb.fake.account,
        destination: 'fake_a', reference: randomUUID(), observedAt: sb.clock.now(), verified: true });
      await recordPayoutCycle(tx, scope, { version: 'v1', plan: 'basic', cadence: 'fortnightly',
        effectiveAt: new Date('2026-12-01T05:00Z'), anchor: runDate, cutoffDaysBefore: 0,
        cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 });
      await recordPayoutSignal(tx, scope, { kind: 'available', reference: randomUUID(),
        observedAt: new Date('2026-12-14T15:00Z'), payableId: payable.id, amountMinor: payable.amount_minor });
    });
    const scheduler = sandboxBatchPayouts(sb.deps, new FakePayoutProvider(sb.fake.account));
    sb.clock.set('2026-12-16T06:00Z');
    const batch = await scheduler.schedule(fin, scope, runDate);
    expect(batch?.netMinor).toBe(4160);
    sb.clock.set('2026-12-16T14:00Z');
    await tick();
    expect(await jobs()).toEqual([]);
    expect(await events()).toEqual([]);
    const command = { allocationId: batch!.batchId, attemptId: randomUUID(), replaces: null };
    expect(await scheduler.queue(fin, command)).toBe(key(command.attemptId));
    return command.attemptId;
  }

  async function expectUnpaid() {
    expect(await rows('SELECT 1 FROM payout_settlements')).toEqual([]);
    expect(await rows("SELECT 1 FROM journals WHERE kind='payout_paid'")).toEqual([]);
    expect(await rows('SELECT status FROM payables')).toEqual([{ status: 'earned' }]);
  }

  it('dispatches one authorized command through the worker loop and only looks up on the next poll', async () => {
    const id = await queue();
    const send = vi.spyOn(FakePayoutProvider.prototype, 'dispatch');
    const controller = new AbortController();
    const running = runJobWorker(worker, controller.signal);
    try {
      await vi.waitFor(async () => {
        expect(await jobs()).toEqual([{ status: 'ready', attempts: 1, last_error: 'Payout awaiting confirmation' }]);
      }, { timeout: 5000 });
    } finally {
      controller.abort();
      await running;
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ account: worker.payments.account, provider: 'fake', environment: 'test',
      operationKey: key(id), amountMinor: 4160, attemptId: id, destination: 'fake_a' });
    sb.clock.advance(30_000);
    await tick();
    expect(await jobs()).toEqual([{ status: 'ready', attempts: 2, last_error: 'Payout awaiting confirmation' }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await events()).toEqual([{ attempt_id: id, kind: 'sent' }]);
    await expectUnpaid();
  });

  it('keeps a lost reply lookup-only across process restart and isolates runtimes on the same account', async () => {
    const id = await queue();
    const original = FakePayoutProvider.prototype.dispatch;
    const send = vi.spyOn(FakePayoutProvider.prototype, 'dispatch').mockImplementationOnce(
      function (this: FakePayoutProvider, ...args) {
        this.loseNextResponse = true;
        return original.apply(this, args);
      });
    await tick();
    expect(await jobs()).toEqual([{ status: 'ready', attempts: 1, last_error: 'Fake payout response lost' }]);
    sb.clock.advance(300_000);
    const child = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./restart.ts', import.meta.url)),
      sb.clock.now().toISOString()], {
      encoding: 'utf8', timeout: 15_000, env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
        DATABASE_URL_TEST: process.env.DATABASE_URL_TEST, TEST_RUN_ID: process.env.TEST_RUN_ID,
        TEST_OWNER_TOKEN: process.env.TEST_OWNER_TOKEN,
      },
    });
    expect(child.status, child.error?.message ?? child.stderr).toBe(0);
    expect(await jobs()).toEqual([{ status: 'ready', attempts: 2, last_error: 'Payout requires reconciliation' }]);
    sb.clock.advance(300_000);
    const second = await createWorkerDeps({ ...worker.config }, sb.clock);
    try { await tick(second); } finally { await second.pool.end(); }
    expect(await jobs()).toEqual([{ status: 'ready', attempts: 3, last_error: 'Payout requires reconciliation' }]);
    sb.clock.advance(300_000);
    await tick();
    expect(await jobs()).toEqual([{ status: 'ready', attempts: 4, last_error: 'Payout awaiting confirmation' }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await events()).toEqual([{ attempt_id: id, kind: 'sent' }]);
    await expectUnpaid();
  });

  it('does not mark a send on an expired lease and permits the next owner to dispatch once', async () => {
    const id = await queue();
    const original = FakePayoutProvider.prototype.dispatch;
    vi.spyOn(FakePayoutProvider.prototype, 'dispatch').mockImplementationOnce(
      function (this: FakePayoutProvider, ...args) {
        sb.clock.advance(60_000);
        return original.apply(this, args);
      });
    await tick();
    expect(await jobs()).toEqual([{ status: 'leased', attempts: 1, last_error: null }]);
    expect(await events()).toEqual([]);
    await tick();
    expect(await jobs()).toEqual([{ status: 'ready', attempts: 2, last_error: 'Payout awaiting confirmation' }]);
    expect(await events()).toEqual([{ attempt_id: id, kind: 'sent' }]);
    await expectUnpaid();
  });

  it('leaves fenced claims untouched and refuses Stripe, a fenced adapter and a mismatched account', async () => {
    await queue();
    const send = vi.spyOn(FakePayoutProvider.prototype, 'dispatch');
    const restored = await createWorkerDeps({ ...worker.config, RESTORE_FENCE: '1' }, sb.clock);
    try {
      expect(restored.payments).toBeInstanceOf(FencedPaymentProvider);
      await tick(restored);
      await runDueJobs(worker, jobHandlers, { fenced: true });
      expect(await jobs()).toEqual([{ status: 'ready', attempts: 0, last_error: null }]);
      // Check the handler's own defense even if a stale or incompatible
      // worker has already claimed a job before the queue filter changes.
      const [job] = await rows(`SELECT id, kind, operation_key AS "operationKey", payload, attempts,
        max_attempts AS "maxAttempts", due_at AS "dueAt" FROM jobs WHERE kind='payout.send'`);
      const unexpected = async () => { throw new Error('accessed the lease before the provider check'); };
      const lease = { assertLease: unexpected, withLease: unexpected };
      for (const deps of [restored, { ...worker, config: { ...worker.config, PAYMENT_PROVIDER: 'stripe' as const } },
        { ...worker, payments: restored.payments }]) {
        await expect(jobHandlers['payout.send'](job, deps, lease)).rejects.toThrow('Payout execution fenced');
      }
      await tick({ ...worker, payments: new FakePaymentProvider({ account: 'fake_other' }) });
      expect(await jobs()).toEqual([{ status: 'ready', attempts: 1, last_error: 'Payout execution fenced' }]);
    } finally {
      await restored.pool.end();
    }
    expect(send).not.toHaveBeenCalled();
    expect(await events()).toEqual([]);
    await expectUnpaid();
  });

  it('cannot turn a bare queue row into a payout command', async () => {
    const attemptId = randomUUID();
    const now = sb.clock.now();
    await enqueueJob(sb.deps.pool, { operationKey: key(attemptId), kind: 'payout.send', payload: { attemptId }, now, dueAt: now });
    await tick();
    expect(await jobs()).toEqual([{ status: 'ready', attempts: 1, last_error: 'Missing payout command' }]);
    expect(await rows('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    expect(await events()).toEqual([]);
  });
});
