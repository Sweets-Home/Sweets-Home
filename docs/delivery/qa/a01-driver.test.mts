import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { tracingChannel } from 'node:diagnostics_channel';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { ApiError } from '@sah/contracts';
import type { QueryResult, QueryResultRow } from 'pg';

const envReads: string[] = [];
const readFileSync = fs.readFileSync;
fs.readFileSync = ((path: fs.PathOrFileDescriptor, options?: Parameters<typeof readFileSync>[1]) => {
  if (typeof path === 'string' && /(^|[\\/])\.env(?:\.|$)/.test(path)) {
    envReads.push(path);
    throw new Error('A01 import tried to read an environment file');
  }
  return Reflect.apply(readFileSync, fs, [path, options]);
}) as typeof fs.readFileSync;
syncBuiltinESMExports();
const driver = import('../../qa/a01-live-recovery.mts').finally(() => {
  fs.readFileSync = readFileSync;
  syncBuiltinESMExports();
});

const admin = 'postgres://synthetic:fixture-password@127.0.0.1:5433/postgres';
const dbName = 'sah_test_0123456789ab';
const run = {
  runId: '0123456789ab',
  ownerToken: 'fixture-only',
  dbName,
  url: admin.replace('/postgres', '/' + dbName),
};
const startTime = '2026-12-07T15:00:00.000Z';

class FakeChild extends EventEmitter {
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals = 'SIGTERM') {
    this.signalCode = signal;
    this.connected = false;
    this.emit('exit', null, signal);
    return true;
  }
}

async function fakeRuntime(options: {
  preflightError?: boolean;
  omitListener?: boolean;
  healthBuild?: string;
  exitDuringHealth?: boolean;
  changeClockProof?: boolean;
  listenerDb?: string | null;
} = {}) {
  const { createOwnedApi } = await driver;
  const events: string[] = [];
  const launches: NodeJS.ProcessEnv[] = [];
  let apiChild: FakeChild;
  let probes = 0;
  const api = createOwnedApi(run, {
    preflight: async () => {
      events.push('preflight');
      if (options.preflightError) throw new Error('A01 port occupied');
    },
    spawn: env => {
      events.push('spawn');
      launches.push(env);
      apiChild = new FakeChild();
      if (!options.omitListener) {
        queueMicrotask(() => {
          events.push('listen');
          apiChild.emit('message', {
            kind: 'listen', address: '127.0.0.1', port: 3100, build: env.BUILD_ID,
            database: options.listenerDb === undefined ? dbName : options.listenerDb,
          });
        });
      }
      return apiChild;
    },
    fetch: async (input, init) => {
      events.push(new URL(String(input)).pathname);
      assert.equal(init?.redirect, 'error');
      if (options.exitDuringHealth) apiChild.kill();
      return Response.json({ status: 'ok', environment: 'sandbox', build: options.healthBuild ?? launches.at(-1)?.BUILD_ID });
    },
    startupTimeoutMs: 20,
  });
  const probe = async () => {
    probes += 1;
    events.push('clock');
    if (probes > 1 && options.changeClockProof) throw new Error('fake clock missing');
    return probes;
  };
  return { api, probe, events, launches };
}

test('an awaited reply from a stopped child cannot become usable after another boot', async () => {
  const { createOwnedApi } = await driver;
  let build: string | undefined;
  let deliver!: (response: Response) => void;
  const oldReply = new Promise<Response>(resolve => { deliver = resolve; });
  const api = createOwnedApi(run, {
    preflight: async () => {},
    spawn(env) {
      build = env.BUILD_ID;
      const child = new FakeChild();
      queueMicrotask(() => child.emit('message', {
        kind: 'listen', address: '127.0.0.1', port: 3100, build, database: dbName,
      }));
      return child;
    },
    fetch: async (input) => String(input).endsWith('/health')
      ? Response.json({ status: 'ok', environment: 'sandbox', build })
      : oldReply,
    startupTimeoutMs: 100,
  });

  try {
    await api.start(startTime, async () => {});
    const pending = assert.rejects(api.fetch('http://127.0.0.1:3100/old'), /lost the owned API child/);
    await api.stop();
    await api.start(startTime, async () => {});
    deliver(Response.json({ old: true }));
    await pending;
  } finally {
    await api.stop();
  }
});

test('importing the helper does not read configuration or start its CLI', async () => {
  await driver;
  assert.deepEqual(envReads, []);
});

test('occupied port stops startup before spawning or reading an existing health response', async () => {
  const { api, probe, events } = await fakeRuntime({ preflightError: true });
  await assert.rejects(api.start(startTime, probe), /port occupied/);
  assert.deepEqual(events, ['preflight']);
});

test('startup requires the child listener, an exact sandbox build, and child liveness', async () => {
  const pending = await fakeRuntime({ omitListener: true });
  await assert.rejects(pending.api.start(startTime, pending.probe), /child listener/);
  assert.deepEqual(pending.events, ['preflight', 'spawn']);

  const other = await fakeRuntime({ healthBuild: 'unrelated-fake-sandbox' });
  await assert.rejects(other.api.start(startTime, other.probe), /health identity/);
  assert.deepEqual(other.events, ['preflight', 'spawn', 'listen', '/health']);

  const exited = await fakeRuntime({ exitDuringHealth: true });
  await assert.rejects(exited.api.start(startTime, exited.probe), /child/);
  assert.deepEqual(exited.events, ['preflight', 'spawn', 'listen', '/health']);
});

function effectivePgConnection(url: string, env: NodeJS.ProcessEnv, prepareAdmin = false) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import pg from 'pg';
    let url = process.argv[1];
    if (process.argv[2] === 'prepare-admin') {
      const { prepareAdminConnection } = await import('./docs/qa/a01-live-recovery.mts');
      url = prepareAdminConnection(url, process.env);
    }
    const { host, port, user, password, database, options, ssl } = new pg.Client({
      connectionString: url,
    }).connectionParameters;
    console.log(JSON.stringify({ host, port, user, password, database, options, ssl }));
  `, url, prepareAdmin ? 'prepare-admin' : 'as-is'], { env, encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('reject a missing port that real pg resolves to different parent and child databases', async () => {
  const { runConnection } = await driver;
  const incompleteAdmin = admin.replace(':5433/', '/');
  const incompleteRun = run.url.replace(':5433/', '/');
  assert.equal(effectivePgConnection(incompleteRun, { PGPORT: '5433' }).port, 5433);
  assert.equal(effectivePgConnection(incompleteRun, {}).port, 5432);
  assert.throws(() => runConnection(incompleteAdmin, { ...run, url: incompleteRun }), /explicit local PostgreSQL/);
});

test('reject missing credentials even when real pg would supply ambient credentials', async () => {
  const { runConnection } = await driver;
  const incompleteAdmin = 'postgres://127.0.0.1:5433/postgres';
  const incompleteRun = incompleteAdmin.replace('/postgres', '/' + dbName);
  const ambient = effectivePgConnection(incompleteRun, { PGUSER: 'ambient-role', PGPASSWORD: 'ambient-password' });
  assert.equal(ambient.user, 'ambient-role');
  assert.equal(ambient.password, 'ambient-password');
  assert.throws(() => runConnection(incompleteAdmin, { ...run, url: incompleteRun }), /explicit local PostgreSQL/);
  const noPassword = admin.replace(':fixture-password', '');
  assert.throws(() => runConnection(noPassword, { ...run, url: noPassword.replace('/postgres', '/' + dbName) }), /explicit local PostgreSQL/);
});

test('reject URL options that override real pg connection fields and unsupported URL shapes', async () => {
  const { runConnection } = await driver;
  const options = '?host=example.invalid&port=5434&user=other';
  const resolved = effectivePgConnection(run.url + options, {});
  assert.equal(new URL(run.url + options).hostname, '127.0.0.1');
  assert.deepEqual([resolved.host, resolved.port, resolved.user], ['example.invalid', 5434, 'other']);
  for (const invalid of [admin + options, admin + '?', admin + '#', admin.replace('postgres:', 'socket:'),
    admin.replace('127.0.0.1', 'example.invalid'), admin.replace(':5433/', ':0/'), admin.replace('synthetic:', '%00:')]) {
    assert.throws(() => runConnection(invalid, { ...run, url: invalid.replace('/postgres', '/' + dbName) }), /explicit local PostgreSQL/);
  }
});

test('explicit admin and run settings resolve identically in real pg after removing parent defaults', async () => {
  const ambient = {
    PGHOST: 'example.invalid', PGPORT: '5434', PGUSER: 'ambient-role', PGPASSWORD: 'ambient-password',
    PGDATABASE: 'alternate', PGOPTIONS: '-c search_path=alternate', PGSSLMODE: 'require',
  };
  const unpinned = effectivePgConnection(admin, ambient);
  assert.equal(unpinned.options, ambient.PGOPTIONS);
  assert.equal(unpinned.ssl, true);
  const seed = effectivePgConnection(admin.replace('127.0.0.1', 'localhost'), ambient, true);
  const child = effectivePgConnection(run.url, {});
  assert.deepEqual(seed, { ...child, database: 'postgres' });
  assert.deepEqual(child, {
    host: '127.0.0.1', port: 5433, user: 'synthetic', password: 'fixture-password', database: dbName, ssl: false,
  });
});

test('a matching child listener and health build cannot substitute for its seed database proof', async () => {
  for (const listenerDb of [null, 'sah_test_0123456789ac']) {
    const { api, probe, events } = await fakeRuntime({ listenerDb });
    try {
      await assert.rejects(api.start(startTime, probe), /seed database identity/);
      assert.deepEqual(events, ['preflight', 'spawn', 'listen']);
    } finally { await api.stop(); }
  }
});

test('the child verifies the current database and the unique seed marker before entering API startup', async () => {
  const { startVerifiedApi } = await driver;
  const markers = [{ runId: run.runId, ownerToken: run.ownerToken }];
  async function verify(name: string, rows: unknown[], unreadable = false) {
    const events: string[] = [];
    const database = {
      async connect() { events.push('connect'); },
      async query<R extends QueryResultRow>(sql: string): Promise<QueryResult<R>> {
        let result: unknown[];
        if (sql === 'SELECT current_database() AS db') {
          events.push('database');
          result = [{ db: name }];
        } else {
          assert.match(sql, /FROM public\.test_run_identity$/);
          events.push('marker');
          if (unreadable) throw new Error('missing marker table');
          result = rows;
        }
        return { command: 'SELECT', rowCount: result.length, oid: 0, fields: [], rows: result as R[] };
      },
      async end() { events.push('end'); },
    };
    const startup = startVerifiedApi(database, run, async () => { events.push('start'); });
    return { events, startup };
  }

  const owned = await verify(dbName, markers);
  await owned.startup;
  assert.deepEqual(owned.events, ['connect', 'database', 'marker', 'end', 'start']);
  for (const [name, rows, unreadable] of [
    ['sah_test_0123456789ac', markers, false],
    [dbName, [], false],
    [dbName, [...markers, ...markers], false],
    [dbName, [{ runId: '0123456789ac', ownerToken: run.ownerToken }], false],
    [dbName, [{ runId: run.runId, ownerToken: 'different-owner' }], false],
    [dbName, markers, true],
  ] as const) {
    const other = await verify(name, [...rows], unreadable);
    await assert.rejects(other.startup, /not this test run's database/);
    assert.deepEqual(other.events, name === dbName
      ? ['connect', 'database', 'marker', 'end'] : ['connect', 'database', 'end']);
  }
});

async function disposeIpcChild(signal: 'SIGTERM' | 'disconnect') {
  const worker = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { watchApiParent } from './docs/qa/a01-live-recovery.mts';
    watchApiParent();
    const resource = setInterval(() => {}, 10);
    process.once('SIGTERM', () => {
      clearInterval(resource);
      console.log('resources closed');
    });
    process.send('ready');
  `], { env: {}, stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
  const exit = once(worker, 'exit');
  let output = '';
  worker.stdout!.setEncoding('utf8').on('data', data => { output += data; });
  try {
    const [ready] = await once(worker, 'message', { signal: AbortSignal.timeout(5_000) });
    assert.equal(ready, 'ready');
    const deadline = AbortSignal.timeout(2_000);
    const closed = once(worker.stdout!, 'data', { signal: deadline });
    if (signal === 'disconnect') worker.disconnect();
    else assert.equal(worker.kill(signal), true);
    await closed;
    const eventualExit = await Promise.race([
      exit,
      once(deadline, 'abort').then(() => assert.fail('IPC kept the child alive after its resources closed')),
    ]);
    assert.deepEqual(eventualExit, [0, null]);
    assert.equal(output.trim(), 'resources closed');
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
    await exit;
  }
}

test('SIGTERM lets an IPC child exit promptly once its resources close', async () => {
  await disposeIpcChild('SIGTERM');
});

test('parent IPC disconnect still triggers graceful child shutdown', async () => {
  await disposeIpcChild('disconnect');
});

test('use only the seed connection, pin child configuration and require a new fake-clock proof after restart', async () => {
  const { runConnection } = await driver;
  assert.equal(runConnection(admin, run), run.url);
  assert.throws(() => runConnection(admin, { ...run, url: run.url.replace(':5433/', ':5432/') }), /seed-owned/);
  assert.throws(() => runConnection(admin, { ...run, url: run.url + '?host=nonlocal' }), /seed-owned/);
  assert.throws(() => runConnection(admin.replace('127.0.0.1', 'outside.example'), run), /local/);

  const { api, probe, launches, events } = await fakeRuntime({ changeClockProof: true });
  const originalEnv = { HOST: process.env.HOST, PAYMENT_PROVIDER: process.env.PAYMENT_PROVIDER, RESTORE_FENCE: process.env.RESTORE_FENCE };
  Object.assign(process.env, { HOST: '0.0.0.0', PAYMENT_PROVIDER: 'stripe', RESTORE_FENCE: '1' });
  try {
    assert.equal(await api.start(startTime, probe), 1);
    await api.stop();
    await assert.rejects(api.start('2026-12-07T15:01:00.000Z', probe), /fake clock missing/);
    assert.deepEqual(events, ['preflight', 'spawn', 'listen', '/health', 'clock', 'preflight', 'spawn', 'listen', '/health', 'clock']);
    assert.equal(launches.length, 2);
    const [first, second] = launches;
    assert.equal(first.DATABASE_URL, run.url);
    assert.equal(first.A01_RUN_ID, run.runId);
    assert.equal(first.A01_RUN_OWNER_TOKEN, run.ownerToken);
    assert.equal(first.HOST, '127.0.0.1');
    assert.equal(first.PAYMENT_PROVIDER, 'fake');
    assert.equal(first.APP_ENV, 'sandbox');
    assert.equal(first.RUN_WORKER_IN_PROCESS, 'true');
    assert.equal(first.RESTORE_FENCE, undefined);
    assert.equal(first.STRIPE_SECRET_KEY, undefined);
    assert.notEqual(first.BUILD_ID, second.BUILD_ID);
    assert.equal(first.DEV_TOKEN_SECRET, second.DEV_TOKEN_SECRET);
    assert.equal(second.DATABASE_URL, first.DATABASE_URL);
    assert.equal(second.SANDBOX_CLOCK_START, '2026-12-07T15:01:00.000Z');
    await assert.rejects(api.fetch('http://127.0.0.1:3100/health'), /owned API/);
  } finally {
    await api.stop();
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('injected 401 requires a fresh same-buyer credential and one wire POST with the originally recorded intent', async () => {
  const { createCheckoutTransport, resumeAfter401, isReauthenticatedResend } = await driver;
  const bearer = { token: 'fixture-first', personId: 'same-buyer' };
  const intent = { clientIntentId: 'original-intent', offers: [{ offerId: 'original-offer' }] };
  const posted: string[] = [];
  const checkout = createCheckoutTransport(async (_url, init) => {
    posted.push(new Headers(init?.headers).get('authorization') ?? '');
    return Response.json({ complete: true });
  }, bearer, 'unauthorized_before');
  function place(body = intent) {
    return checkout.fetch('http://127.0.0.1:3100/v1/checkouts', {
      method: 'POST',
      headers: { authorization: `Bearer ${checkout.getToken()}`, 'idempotency-key': 'original-key' },
      body: JSON.stringify(body),
    });
  }

  assert.equal((await place()).status, 401);
  assert.deepEqual(posted, []);
  await assert.rejects(resumeAfter401(checkout, new ApiError(500, 'broken'), async () => bearer, place), /injected 401/);
  await assert.rejects(resumeAfter401(checkout, new ApiError(401, 'unauthorized'), async () => bearer, place), /fresh session/);
  await assert.rejects(resumeAfter401(checkout, new ApiError(401, 'unauthorized'), async () => ({ ...bearer, personId: 'different-buyer', token: 'different' }), place), /fresh session/);
  await resumeAfter401(checkout, new ApiError(401, 'unauthorized'), async () => ({ ...bearer, token: 'fixture-new' }), place);
  assert.deepEqual(posted, ['Bearer fixture-new']);
  assert.equal(isReauthenticatedResend(checkout.attempts), true);
  const [initial, retry] = checkout.attempts;
  assert.equal(isReauthenticatedResend([initial, { ...retry, body: { ...intent, clientIntentId: 'new-intent' } }]), false);
  assert.equal(isReauthenticatedResend([initial, { ...retry, key: 'new-key' }]), false);
  await place();
  assert.equal(isReauthenticatedResend(checkout.attempts), false);
});

test('missing and failed mandatory checks each produce a nonzero exit status', async () => {
  const { A01_CHECKS, summarizeChecks } = await driver;
  const passed = new Map(Object.keys(A01_CHECKS).map(name => [name, true]));
  assert.equal(passed.size, 14);
  assert.deepEqual(summarizeChecks(passed), { passed: 14, total: 14, exitCode: 0, missing: [] });
  passed.delete('explicitRepeat');
  assert.deepEqual(summarizeChecks(passed), { passed: 13, total: 14, exitCode: 1, missing: ['explicitRepeat'] });
  passed.set('explicitRepeat', false);
  assert.deepEqual(summarizeChecks(passed), { passed: 13, total: 14, exitCode: 1, missing: [] });
});

test('the busy-maker proof requires the exact admitted and pending makers and a complete unrejected result', async () => {
  const { busyReceiptMatches, MAKERS } = await driver;
  const first = { status: 'processing', orders: [{ makerId: MAKERS.a }], pendingMakers: [MAKERS.b], rejected: [] };
  assert.equal(busyReceiptMatches(first, 'processing'), true);
  assert.equal(busyReceiptMatches({ ...first, orders: [{ makerId: MAKERS.b }], pendingMakers: [MAKERS.a] }, 'processing'), false);
  const settled = { status: 'complete', orders: [{ makerId: MAKERS.a }, { makerId: MAKERS.b }], pendingMakers: [], rejected: [] };
  assert.equal(busyReceiptMatches(settled, 'complete'), true);
  assert.equal(busyReceiptMatches({ ...settled, orders: [{ makerId: MAKERS.a }, { makerId: MAKERS.a }] }, 'complete'), false);
  assert.equal(busyReceiptMatches({ ...settled, status: 'needs_attention' }, 'complete'), false);
  assert.equal(busyReceiptMatches({ ...settled, rejected: [{ makerId: MAKERS.b }] }, 'complete'), false);
});

test('the child listener reports only its expected loopback socket', async () => {
  const { observeApiListener } = await driver;
  const messages: unknown[] = [];
  const unobserve = observeApiListener('child-build', dbName, message => messages.push(message));
  const net = tracingChannel('net.server.listen');
  const publish = (address: string, port: number) => net.asyncEnd.publish({ server: { address: () => ({ address, port }) } });
  try {
    publish('0.0.0.0', 3100);
    publish('127.0.0.1', 3200);
    publish('127.0.0.1', 3100);
  } finally {
    unobserve();
  }
  publish('127.0.0.1', 3100);
  assert.deepEqual(messages, [{ kind: 'listen', address: '127.0.0.1', port: 3100, build: 'child-build', database: dbName }]);
});

test('the busy restart fails for wrong session, altered order linkage or duplicated SQL admission', async () => {
  const { busyCompletionMatches, busyReceiptMatches, MAKERS } = await driver;
  const initial = { status: 'processing', orders: [], pendingMakers: [MAKERS.a, MAKERS.b], rejected: [] };
  assert.equal(busyReceiptMatches(initial, 'registration'), true);
  assert.equal(busyReceiptMatches({ ...initial, pendingMakers: [MAKERS.b, MAKERS.b] }, 'registration'), false);
  assert.equal(busyReceiptMatches(initial, 'processing'), false);

  const prior = { clientIntentId: 'original-intent', sessionId: 'original-session' };
  const orders = [MAKERS.a, MAKERS.b].map((makerId, i) => ({
    makerId,
    sellerOrderId: `order-${i}`,
    status: 'held' as const,
    currentStatus: 'held' as const,
    totalMinor: 1880,
    chargedMinor: 0,
    bufferEndsAt: startTime,
  }));
  const result = { ...prior, status: 'complete' as const, orders, pendingMakers: [], rejected: [] };
  const purchase = { sessionId: prior.sessionId, status: 'complete', repeatOf: null, makerIds: [MAKERS.a, MAKERS.b] };
  const admitted = orders.map(order => ({ makerId: order.makerId, orderId: order.sellerOrderId, status: 'admitted' }));
  assert.equal(busyCompletionMatches(result, prior, [purchase], admitted), true);
  assert.equal(busyCompletionMatches({ ...result, sessionId: 'different-session' }, prior, [purchase], admitted), false);
  assert.equal(busyCompletionMatches(result, prior, [purchase, purchase], admitted), false);
  assert.equal(busyCompletionMatches(result, prior, [purchase], [...admitted, admitted[1]]), false);
  assert.equal(busyCompletionMatches(result, prior, [purchase], [admitted[0], { ...admitted[1], orderId: admitted[0].orderId }]), false);
});
