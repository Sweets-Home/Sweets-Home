import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Browser } from 'playwright';
import { loadConfig } from '../../api/src/config';
import { withTx } from '../../api/src/db/pool';
import { migrate } from '../../api/src/db/migrate';
import { assertRunIdentity } from '../../api/src/ops/truncate';
import { buildServer } from '../../api/src/server';
import { OffsetClock, demoStart } from '../../api/src/sandbox/offset-clock';
import { seedWorld, SANDBOX_IDS } from '../../api/src/sandbox/seed';
import { enableIsolatedSubscriptions, seedSubscriptionWorld, steppedClock } from '../../api/src/sandbox/subscriptions';
import { createWorkerDeps } from '../../api/src/worker-deps';
import { createRunDatabase, dropRunDatabase, retainRunDatabase } from '../../api/test/helpers/run-db';

const webDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function maintenanceUrl() {
  const raw = process.env.DATABASE_URL_TEST_ADMIN;
  assert.ok(raw, 'Set DATABASE_URL_TEST_ADMIN to an explicit local PostgreSQL 16 maintenance connection');
  const url = new URL(raw);
  assert.ok(['postgres:', 'postgresql:'].includes(url.protocol) && ['localhost', '127.0.0.1'].includes(url.hostname)
    && url.pathname === '/postgres' && !url.search && !url.hash, 'Browser runs require an explicit local postgres maintenance connection');
  return raw;
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}

async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, 'exit');
  child.kill('SIGTERM');
  let timer: ReturnType<typeof setTimeout>;
  const grace = new Promise<void>(done => { timer = setTimeout(done, 10_000); timer.unref(); });
  try { await Promise.race([ended, grace]); }
  finally { clearTimeout(timer!); }
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await ended; }
}

interface SubscriptionRun extends Awaited<ReturnType<typeof enableIsolatedSubscriptions>> {
  now(): Date;
  /** Days of up to a week at a time, as the demo clock allows. */
  goTo(iso: string): void;
  rows(sql: string, args?: unknown[]): Promise<Record<string, unknown>[]>;
}

/** A real API and browser, with one freshly created, marker-owned database. No existing run is adopted. */
export async function withBrowserSandbox(action: (input: {
  browser: Browser; apiUrl: string; webUrl: string; build: string; subscriptions?: SubscriptionRun;
}) => Promise<void>, options: { evidenceDirectory?: string; subscriptions?: { start: string } } = {}) {
  maintenanceUrl();
  const modulePath = process.env.PLAYWRIGHT_MODULE;
  assert.ok(modulePath && isAbsolute(modulePath), 'Set PLAYWRIGHT_MODULE to the installed Playwright entry file');
  const axePath = process.env.AXE_CORE_PATH;
  assert.ok(axePath && isAbsolute(axePath), 'Set AXE_CORE_PATH to installed axe-core axe.min.js');
  const { chromium }: typeof import('playwright') = await import(pathToFileURL(modulePath).href);
  const args = JSON.parse(process.env.W6_CHROMIUM_ARGS ?? '[]');
  assert.ok(Array.isArray(args) && args.every(x => typeof x === 'string'), 'W6_CHROMIUM_ARGS must be a JSON string array');
  const build = `w6-${randomUUID()}`;
  const webUrl = `http://127.0.0.1:${await freePort()}`;
  const settings = {
    APP_ENV: 'sandbox', DATABASE_URL: maintenanceUrl(), PAYMENT_PROVIDER: 'fake',
    DEV_TOKEN_SECRET: 'w6-synthetic-session-secret-0123456789abcdef',
    HANDOFF_CODE_SECRET: 'w6-synthetic-handoff-secret-0123456789', CORS_ORIGINS: webUrl, BUILD_ID: build,
  };
  loadConfig(settings);
  const directory = resolve(options.evidenceDirectory ?? resolve('evidence/runs/w6', randomUUID()));
  await mkdir(directory, { recursive: true });
  const log = createWriteStream(resolve(directory, 'next.log'));
  const run = await createRunDatabase();
  const owner = { runId: process.env.E2E_RUN_ID, token: process.env.E2E_OWNER_TOKEN };
  if (options.subscriptions) { process.env.E2E_RUN_ID = run.runId; process.env.E2E_OWNER_TOKEN = run.ownerToken; }
  let deps: Awaited<ReturnType<typeof createWorkerDeps>> | undefined;
  let api: Awaited<ReturnType<typeof buildServer>> | undefined;
  let browser: Browser | undefined;
  let next: ChildProcess | undefined;
  try {
    const clock = options.subscriptions ? steppedClock(options.subscriptions.start) : new OffsetClock(new Date(demoStart));
    deps = await createWorkerDeps(loadConfig({ ...settings, DATABASE_URL: run.url }), clock);
    await assertRunIdentity(deps.pool, run);
    await migrate(deps.pool);
    await withTx(deps.pool, options.subscriptions ? seedSubscriptionWorld : seedWorld);
    const { pool } = deps;
    const subscriptions = options.subscriptions && { ...await enableIsolatedSubscriptions(deps),
      now: () => clock.now(),
      goTo(iso: string) {
        for (let left = Date.parse(iso) - +clock.now(); left > 0;) { const step = Math.min(left, 6 * 86400_000); clock.advance(step); left -= step; }
      },
      rows: async (sql: string, args?: unknown[]) => (await pool.query(sql, args)).rows };
    api = await buildServer(deps);
    const apiUrl = await api.listen({ host: '127.0.0.1', port: 0 });
    const childEnvironment: NodeJS.ProcessEnv = { ...process.env, NEXT_TELEMETRY_DISABLED: '1', SAH_WEB_BACKEND: 'real',
      SAH_WEB_API_URL: apiUrl, SAH_WEB_MARKET_ID: SANDBOX_IDS.markets.pilot,
      ...(subscriptions && { SAH_WEB_SUBSCRIPTIONS: 'sandbox-v1' }) };
    // Only the explicitly fake API is used; no Stripe settings are passed to Next.
    for (const key of Object.keys(childEnvironment)) if (key.startsWith('STRIPE_')) delete childEnvironment[key];
    next = spawn(process.execPath, [resolve(webDirectory, '../../node_modules/next/dist/bin/next'), 'dev', '--webpack',
      '--hostname', '127.0.0.1', '--port', new URL(webUrl).port], { cwd: webDirectory, env: childEnvironment, stdio: ['ignore', 'pipe', 'pipe'] });
    let spawnError: Error | undefined;
    next.once('error', error => { spawnError = error; });
    next.stdout?.pipe(log, { end: false }); next.stderr?.pipe(log, { end: false });
    let ready = false;
    for (let i = 0; i < 180; i++) {
      if (spawnError) throw spawnError;
      if (next.exitCode !== null || next.signalCode !== null) throw new Error('Next exited before startup; see next.log');
      try { ready = (await fetch(`${webUrl}/en/sign-in`, { signal: AbortSignal.timeout(1500) })).ok; } catch { /* Own server may still be compiling. */ }
      if (ready) break;
      await wait(500);
    }
    assert.ok(ready, 'The owned Next development server did not become ready');
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, args, headless: true });
    await action({ browser, apiUrl, webUrl, build, subscriptions });
  } finally {
    // Closing the owned clients precedes the ownership-checked drop. Never FORCE, sweep or terminate database sessions.
    const failures: unknown[] = [];
    for (const cleanup of [() => browser?.close(), () => stop(next), () => api?.close(), () => deps?.pool.end()]) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    log.end();
    for (const [key, value] of [['E2E_RUN_ID', owner.runId], ['E2E_OWNER_TOKEN', owner.token]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (process.env.KEEP_TEST_DB === '1') await retainRunDatabase(run.dbName, run);
    else await dropRunDatabase(run.dbName, run);
    if (failures.length) throw new AggregateError(failures, 'Browser run cleanup failed');
  }
}
