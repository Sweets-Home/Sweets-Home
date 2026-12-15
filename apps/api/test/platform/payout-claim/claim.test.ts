import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../../src/config';
import { FakePaymentProvider } from '../../../src/modules/payments/fake-provider';
import { FakeClock } from '../../../src/platform/clock';
import type { Deps } from '../../../src/platform/deps';
import { claimJobs, drainJobs, enqueueJob, runDueJobs, type JobHandler } from '../../../src/platform/jobs';
import { resetDb, testPool } from '../../helpers/db';

const payout = 'payout.send';
const local = 'order.release_buffer';
const remote = 'payment.reconcile';
const deadline = 'case.deadline';
let deps: Deps;
let clock: FakeClock;
let handled: string[];

beforeEach(async () => {
  const pool = await testPool();
  await resetDb(pool);
  clock = new FakeClock();
  deps = { pool, clock, config: loadConfig(), payments: new FakePaymentProvider() };
  handled = [];
});

// No provider calls. A claimed row goes through the kernel's normal lease and completion paths.
const handle: JobHandler = async (job, _deps, lease) => {
  await lease.assertLease();
  handled.push(job.kind);
};
const handlers = { [payout]: handle, [local]: handle, [remote]: handle, [deadline]: handle };

async function queue(...kinds: string[]) {
  for (const kind of kinds) {
    const now = clock.now();
    const attemptId = randomUUID();
    await enqueueJob(deps.pool, { kind, operationKey: kind + ':' + attemptId,
      payload: kind === payout ? { attemptId } : {}, now, dueAt: now });
    clock.advance(1);
  }
}

async function read(kind: string) {
  const { rows } = await deps.pool.query('SELECT * FROM jobs WHERE kind=$1', [kind]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

it.each(['test', 'sandbox'] as const)('allows a fake %s worker to handle a payout once', async environment => {
  deps.config.APP_ENV = environment;
  await queue(payout);
  expect(await drainJobs(deps, handlers)).toBe(1);
  expect(handled).toEqual([payout]);
  expect(await read(payout)).toMatchObject({ status: 'done', attempts: 1, lease_token: null });
});

it.each(['stripe', 'outside-sandbox'])('leaves ready and expired payouts untouched for %s workers', async mode => {
  // Exercise an invalid runtime environment without starting a provider or changing the process environment.
  const config = { ...deps.config, ...(mode === 'stripe'
    ? { PAYMENT_PROVIDER: 'stripe' } : { APP_ENV: 'outside-sandbox' }) } as Config;
  const worker = { ...deps, config };
  await queue(payout, remote, local);
  const ready = await read(payout);
  expect(ready).toMatchObject({ status: 'ready', attempts: 0, lease_token: null });
  // The oldest job must be excluded before LIMIT so it cannot starve unrelated work.
  expect(await runDueJobs(worker, handlers, { limit: 1 })).toBe(1);
  expect(handled).toEqual([remote]);
  expect(await drainJobs(worker, handlers)).toBe(1);
  expect(handled).toEqual([remote, local]);
  expect(await read(payout)).toEqual(ready);
  expect(await read(remote)).toMatchObject({ status: 'done', attempts: 1 });
  expect(await read(local)).toMatchObject({ status: 'done', attempts: 1 });

  // A previous eligible owner expired. Only another eligible worker may take over its lease.
  const [old] = await claimJobs(deps.pool, { now: clock.now(), leaseMs: 1 });
  clock.advance(2);
  const expired = await read(payout);
  expect(expired).toMatchObject({ status: 'leased', attempts: 1, lease_token: old.leaseToken });
  expect(await runDueJobs(worker, handlers)).toBe(0);
  expect(await read(payout)).toEqual(expired);
  expect(await runDueJobs(deps, handlers)).toBe(1);
  expect(handled).toEqual([remote, local, payout]);
  expect(await read(payout)).toMatchObject({ status: 'done', attempts: 2, lease_token: null });
});

it.each(['restore', 'provider'])('preserves the %s fence and its existing local job policy', async mode => {
  if (mode === 'restore') deps.config.RESTORE_FENCE = '1';
  await queue(payout, remote, deadline, local);
  const before = [await read(payout), await read(remote)];
  const expected = mode === 'restore' ? [local] : [deadline, local];
  expect(await drainJobs(deps, handlers, { fenced: mode === 'provider' })).toBe(expected.length);
  expect(handled).toEqual(expected);
  expect([await read(payout), await read(remote)]).toEqual(before);
  expect(await read(local)).toMatchObject({ status: 'done', attempts: 1 });
});
