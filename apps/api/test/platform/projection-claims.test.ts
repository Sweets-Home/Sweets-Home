import { beforeEach, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { FakeClock } from '../../src/platform/clock';
import type { Deps } from '../../src/platform/deps';
import { claimJobs, drainJobs, enqueueJob, runDueJobs, type JobHandler } from '../../src/platform/jobs';
import { resetDb, testPool } from '../helpers/db';

const projections = ['tier.qualify', 'tier.close', 'trust.refresh', 'trust.sweep'];
const local = 'order.release_buffer';
const external = 'payment.reconcile';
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

const handle: JobHandler = async (job, _deps, lease) => {
  await lease.assertLease();
  handled.push(job.kind);
};
const handlers: Record<string, JobHandler> = Object.fromEntries(
  [...projections, local, external].map(kind => [kind, handle]));

async function queue(...kinds: string[]) {
  for (const kind of kinds) {
    const now = clock.now();
    await enqueueJob(deps.pool, { kind, operationKey: 'claim:' + kind, payload: {}, dueAt: now, now });
    clock.advance(1);
  }
}

async function rows(kinds = projections) {
  return (await deps.pool.query('SELECT * FROM jobs WHERE kind=ANY($1) ORDER BY due_at', [kinds])).rows;
}

it.each(['stripe config', 'outside sandbox', 'restore', 'fenced adapter', 'lookalike', 'missing adapter', 'missing handlers'])(
  'holds ready projections before LIMIT and during drains for %s', async mode => {
    const config: Config = { ...deps.config };
    const worker = { ...deps, config };
    if (mode === 'stripe config') config.PAYMENT_PROVIDER = 'stripe';
    if (mode === 'outside sandbox') config.APP_ENV = 'other' as Config['APP_ENV'];
    if (mode === 'restore') config.RESTORE_FENCE = '1';
    if (mode === 'fenced adapter') worker.payments = new FencedPaymentProvider();
    if (mode === 'lookalike') worker.payments = { name: 'fake', environment: 'test' };
    if (mode === 'missing adapter') worker.payments = undefined;
    const registry = mode === 'missing handlers' ? { [local]: handle } : handlers;
    await queue(...projections, local);
    const before = await rows();
    expect(before).toHaveLength(4);
    expect(await runDueJobs(worker, registry, { limit: 1 })).toBe(1);
    expect(handled).toEqual([local]);
    expect(await drainJobs(worker, registry)).toBe(0);
    expect(await rows()).toEqual(before);
    expect(await drainJobs(deps, handlers)).toBe(4);
    expect(handled).toEqual([local, ...projections]);
    for (const job of await rows()) expect(job).toMatchObject({ status: 'done', attempts: 1 });
  });

it('only admits registered kinds and keeps the provider-only driver fence separate', async () => {
  deps.config.APP_ENV = 'sandbox';
  await queue(external, ...projections, local);
  const held = [external, 'tier.qualify', 'tier.close', 'trust.sweep'];
  const before = await rows(held);
  expect(await drainJobs(deps, { 'trust.refresh': handle, [local]: handle }, { fenced: true })).toBe(2);
  expect(handled).toEqual(['trust.refresh', local]);
  expect(await rows(held)).toEqual(before);
});

it('only lets a compatible worker reclaim expired leases, preserving the old tokens and attempts until then', async () => {
  await queue(...projections);
  const old = await claimJobs(deps.pool, { now: clock.now(), leaseMs: 1, includeKinds: projections });
  expect(old).toHaveLength(4);
  clock.advance(2);
  const expired = await rows();
  for (const [index, job] of expired.entries()) {
    expect(job).toMatchObject({ status: 'leased', attempts: 1, lease_token: old[index].leaseToken });
  }
  expect(await runDueJobs({ ...deps, payments: new FencedPaymentProvider() }, handlers)).toBe(0);
  expect(await drainJobs(deps, {})).toBe(0);
  expect(await rows()).toEqual(expired);
  expect(await runDueJobs(deps, handlers)).toBe(4);
  expect(handled).toEqual(projections);
  for (const job of await rows()) expect(job).toMatchObject({ status: 'done', attempts: 2, lease_token: null });
});
