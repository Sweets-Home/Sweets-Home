import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { expect, it, vi } from 'vitest';
import { caseRefundDeployment, loadConfig } from '../../../src/config';
import { jobHandlers } from '../../../src/jobs/registry';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { assertCaseRefundDispatch, caseExecutionEnabled } from '../../../src/modules/operations/cases/execution';
import { FakePaymentProvider } from '../../../src/modules/payments/fake-provider';
import { claimJobs, drainJobs, enqueueJob, runDueJobs } from '../../../src/platform/jobs';
import { accept, api, getOrderAs, tokenFor, type Sandbox } from '../../../src/sandbox/driver';
import { SANDBOX_IDS } from '../../../src/sandbox/seed';
import { buildServer } from '../../../src/server';
import { createWorkerDeps } from '../../../src/worker-deps';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from '../../payments/partial-refunds/fixture';

const { people: P } = SANDBOX_IDS;
const lines = [{ unitPriceMinor: 1000, quantity: 1 }, { unitPriceMinor: 3000, quantity: 1 }];
const reason = 'Synthetic packing review';
const env = () => ({
  APP_ENV: 'test', PAYMENT_PROVIDER: 'fake', SANDBOX_CASE_REFUNDS: 'guard-v1',
  DATABASE_URL: process.env.DATABASE_URL_TEST!, DEV_TOKEN_SECRET: process.env.DEV_TOKEN_SECRET!,
  HANDOFF_CODE_SECRET: process.env.HANDOFF_CODE_SECRET!,
});

it.each([
  'postgres://127.0.0.1:1', 'postgres://localhost/', 'postgres://localhost/   ',
  'postgresql://[::1]:1/%20%09', 'postgres://localhost/%C2%A0',
])('requires an explicit database for guarded refunds at %s', async DATABASE_URL => {
  const guarded = loadConfig(env());
  expect(() => loadConfig({ ...env(), DATABASE_URL })).toThrow('Guarded case refunds');
  await expect(createWorkerDeps({ ...guarded, DATABASE_URL })).rejects.toThrow('Guarded case refunds');
  for (const mode of [{ SANDBOX_CASE_REFUNDS: undefined }, { SANDBOX_CASE_REFUNDS: 'off' },
    { RESTORE_FENCE: '1' }, { WORKER_FENCED: 'true' }]) {
    expect(caseRefundDeployment(loadConfig({ ...env(), DATABASE_URL, ...mode }))).toBe(false);
  }
});

it('allows explicitly named local databases without requiring a prefix', () => {
  for (const DATABASE_URL of ['postgres://localhost/a', 'postgresql://[::1]:1/QA%20run-7']) {
    expect(caseRefundDeployment(loadConfig({ ...env(), DATABASE_URL }))).toBe(true);
  }
});

it('requires an explicit local fake deployment version and keeps both restore fences closed', async () => {
  for (const APP_ENV of ['sandbox', 'test']) {
    const deps = await createWorkerDeps(loadConfig({ ...env(), APP_ENV }));
    try {
      expect(deps).toHaveProperty('caseRefundGuard', assertCaseRefundDispatch);
      expect(caseExecutionEnabled(deps)).toBe(true);
    } finally { await deps.pool.end(); }
  }
  for (const extra of [{ SANDBOX_CASE_REFUNDS: undefined }, { SANDBOX_CASE_REFUNDS: 'off' },
    { RESTORE_FENCE: '1' }, { WORKER_FENCED: 'true', PAYMENT_PROVIDER: 'stripe' }]) {
    const deps = await createWorkerDeps(loadConfig({ ...env(), ...extra }));
    try { expect(caseExecutionEnabled(deps)).toBe(false); } finally { await deps.pool.end(); }
  }
  for (const extra of [{ SANDBOX_CASE_REFUNDS: 'true' }, { SANDBOX_CASE_REFUNDS: 'guard-v0' },
    { APP_ENV: 'production' }, { PAYMENT_PROVIDER: 'stripe' }, { DATABASE_URL: 'postgres://remote.invalid/world' },
    { DATABASE_URL: 'postgres://127.0.0.1/world?host=remote.invalid' }, { HOST: '0.0.0.0' }]) {
    expect(() => loadConfig({ ...env(), ...extra })).toThrow();
  }
});

async function approve(sb: Sandbox, orderId: string, lineId: string) {
  const opened = await api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cases`, {
    issue: 'missing_item', lineIds: [lineId], statement: 'One package was missing',
  });
  expect(opened.status).toBe(201);
  const path = `/v1/cases/${opened.body.caseId}/actions`;
  expect((await api(sb, P.support, 'POST', path, { expectedVersion: 1, type: 'decide',
    outcome: 'maker_debit', amountMinor: 1060, reason, corroboration: { kind: 'record', reference: 'packing' },
  })).status).toBe(200);
  expect((await api(sb, P.makerA, 'POST', path, { expectedVersion: 2, type: 'accept' })).status).toBe(200);
  return { path, body: { expectedVersion: 3, type: 'execute', reason } };
}

it('protects ready and expired leases before LIMIT and checks the original signer at dispatch', async () => {
  const { sb } = await freshWorld();
  const deps = await createWorkerDeps(loadConfig(env()), sb.clock);
  const off = await createWorkerDeps(loadConfig({ ...env(), SANDBOX_CASE_REFUNDS: 'off' }), sb.clock);
  const app = await buildServer(deps);
  try {
    if (!(deps.payments instanceof FakePaymentProvider)) throw new Error('expected fake payments');
    const bound = { ...sb, app, deps, fake: deps.payments };
    const { orderId, lineId, complete } = await prepare(bound, lines);
    await complete();
    const { path, body } = await approve(bound, orderId, lineId);
    expect((await api(sb, P.founderA, 'POST', path, body)).status).toBe(503);
    expect((await api(bound, P.founderA, 'POST', path, body)).body.status).toBe('verifying');
    const job = async () => (await deps.pool.query("SELECT * FROM jobs WHERE kind='refund.send'")).rows[0];
    const ready = await job();
    expect(ready).toMatchObject({ status: 'ready', attempts: 0 });
    expect(await claimJobs(deps.pool, { now: sb.clock.now(), includeKinds: ['refund.send'] })).toEqual([]);
    sb.clock.advance(1);
    const now = sb.clock.now();
    await enqueueJob(deps.pool, { kind: 'local.probe', operationKey: randomUUID(), now, dueAt: now, payload: {} });
    const local = vi.fn(async () => {});
    expect(await runDueJobs(off, { ...jobHandlers, 'local.probe': local }, { limit: 1 })).toBe(1);
    expect(local).toHaveBeenCalledOnce();
    expect(await job()).toEqual(ready);
    await deps.pool.query(`UPDATE jobs SET status='leased', attempts=1, lease_token=gen_random_uuid(),
      lease_expires_at=$1 WHERE id=$2`, [now, ready.id]);
    const expired = await job();
    const legacy = { config: deps.config, payments: deps.payments, pool: deps.pool, clock: deps.clock };
    for (const worker of [off, legacy, { ...deps, caseRefundGuard: undefined },
      { ...deps, caseRefundGuard: async () => {} },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const } }]) {
      expect(await runDueJobs(worker, jobHandlers)).toBe(0);
      expect(await drainJobs(worker, jobHandlers)).toBe(0);
      expect(await job()).toEqual(expired);
    }
    await deps.pool.query("UPDATE role_grants SET expires_at=$1 WHERE role='SUP' AND person_id=$2", [now, P.support]);
    expect(await runDueJobs(deps, jobHandlers)).toBe(1);
    expect(await job()).toMatchObject({ attempts: 2, last_error: 'case_authority_changed' });
    expect(bound.fake.calls.createRefund).toHaveLength(0);
    expect((await deps.pool.query("SELECT id FROM journals WHERE kind='refund_settled'")).rowCount).toBe(0);
  } finally {
    await Promise.all([app.close(), sb.app.close(), deps.pool.end(), off.pool.end()]);
  }
});

it('keeps ordinary maker-confirmed refunds available on a default worker', async () => {
  const { sb } = await freshWorld();
  const deps = await createWorkerDeps(loadConfig({ ...env(), SANDBOX_CASE_REFUNDS: undefined }), sb.clock);
  const app = await buildServer(deps);
  try {
    if (!(deps.payments instanceof FakePaymentProvider)) throw new Error('expected fake payments');
    const ordinary = { ...sb, deps, app, fake: deps.payments };
    const { orderId, lineId, complete } = await prepare(ordinary, lines);
    await complete();
    expect((await api(ordinary, P.makerA, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId })).status).toBe(200);
    expect(await runDueJobs(deps, jobHandlers)).toBe(1);
    expect(ordinary.fake.calls.createRefund).toHaveLength(1);
    expect((await deps.pool.query('SELECT status FROM refunds')).rows).toEqual([{ status: 'settled' }]);
  } finally {
    await Promise.all([app.close(), sb.app.close(), deps.pool.end()]);
  }
});

async function loopbackPort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  await new Promise<void>(resolve => socket.close(() => resolve()));
  if (!address || typeof address === 'string') throw new Error('missing loopback port');
  return address.port;
}

// Each fake provider keeps its charges in process. One worker must receive
// the sale and its refund. The API process also runs its embedded worker.
it.each(['main-api', 'main-worker'])('settles exactly once through the registered %s process', async entry => {
  const { sb } = await freshWorld();
  sb.clock.set(new Date().toISOString());
  const deps = await createWorkerDeps(loadConfig(env()), sb.clock);
  const app = await buildServer(deps);
  const port = await loopbackPort();
  const origin = 'http://127.0.0.1:' + port;
  const build = randomUUID();
  const child = fork(new URL(`../../../src/${entry}.ts`, import.meta.url), [], {
    execArgv: ['--import', 'tsx'], env: { ...env(), PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOST: '127.0.0.1', PORT: String(port), BUILD_ID: build, RUN_WORKER_IN_PROCESS: 'true' },
  });
  try {
    const { orderId, lineId } = await prepare(sb, lines);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await vi.waitFor(async () => {
      expect(child.exitCode).toBeNull();
      expect((await getOrderAs(sb, P.makerA, orderId)).body.status).toBe('confirmed');
    }, { timeout: 12000, interval: 100 });
    sb.clock.set(new Date().toISOString());
    const { version } = (await getOrderAs(sb, P.makerA, orderId)).body;
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: version })).status).toBe(200);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code })).status).toBe(200);
    const { path, body } = await approve(sb, orderId, lineId);
    if (entry === 'main-api') {
      expect(await (await fetch(origin + '/health')).json()).toMatchObject({ build });
      const response = await fetch(origin + path, { method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'idempotency-key': randomUUID(),
          authorization: 'Bearer ' + await tokenFor(sb, P.founderA) } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: 'verifying' });
    } else {
      expect((await api({ ...sb, deps, app }, P.founderA, 'POST', path, body)).body.status).toBe('verifying');
    }
    await vi.waitFor(async () => {
      expect((await deps.pool.query("SELECT status, attempts FROM jobs WHERE kind='refund.send'")).rows)
        .toEqual([{ status: 'done', attempts: 1 }]);
    }, { timeout: 5000, interval: 100 });
    expect((await deps.pool.query("SELECT id FROM journals WHERE kind='refund_settled'")).rowCount).toBe(1);
    expect((await deps.pool.query('SELECT amount_minor FROM refund_reservations WHERE settled_at IS NOT NULL')).rows)
      .toEqual([{ amount_minor: 1060 }]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'exit');
      child.kill('SIGTERM');
      await stopped;
    }
    await Promise.all([app.close(), sb.app.close(), deps.pool.end()]);
  }
});
