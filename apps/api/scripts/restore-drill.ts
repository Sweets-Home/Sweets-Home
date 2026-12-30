import { execFile, fork, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { Config } from '../src/config';
import type { Pool } from '../src/db/pool';
import type { ControlTotals } from '../src/ops/control-totals';
import type { SubscriptionCounts } from '../src/ops/subscription-restore';

type DatabaseEndpoint = { host: string; port: number };
type Transport = 'fetch' | 'http' | 'https' | 'http2' | 'tcp';

/** Install in the child before the application entrypoint is loaded. Only the isolated PostgreSQL socket is allowed. */
export function installOutboundProbe(db: DatabaseEndpoint, record: (transport: Transport) => void): void {
  const block = (transport: Transport): never => {
    record(transport);
    throw new Error(`restore drill blocked outbound ${transport}`);
  };
  globalThis.fetch = async () => block('fetch');
  http.request = http.get = () => block('http');
  https.request = https.get = () => block('https');
  http2.connect = () => block('http2');

  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    // net.createConnection first normalizes its arguments to [options, callback].
    const [target, host] = Array.isArray(args[0]) ? args[0] : args;
    const options = typeof target === 'object' && target !== null
      ? target as net.TcpSocketConnectOpts & { path?: string }
      : { port: target, host };
    if ('path' in options || options.host !== db.host || Number(options.port) !== db.port) block('tcp');
    return Reflect.apply(connect, this, args);
  } as typeof connect;
  syncBuiltinESMExports();
}

type ProbeMessage = { kind: 'outbound'; transport: Transport } | { kind: 'provider' } |
  { kind: 'poll' } | { kind: 'listen'; address: string };

function localDatabase(value: string): URL {
  const url = new URL(value);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || !['localhost', '127.0.0.1'].includes(url.hostname) ||
      url.search || url.hash || !url.username || !url.password) {
    throw new Error('restore drill requires a password-authenticated local sandbox PostgreSQL URL');
  }
  url.hostname = '127.0.0.1';
  return url;
}

function installChildProbe() {
  if (process.env.RESTORE_FENCE !== '1' || !process.send) throw new Error('restore drill probe requires fenced IPC');
  const url = localDatabase(process.env.DATABASE_URL ?? '');
  const send = (message: ProbeMessage) => {
    if (process.connected) process.send?.(message);
  };
  installOutboundProbe({ host: url.hostname, port: Number(url.port || 5432) }, transport => send({ kind: 'outbound', transport }));
  subscribe('sah.restore.provider_attempt', () => send({ kind: 'provider' }));
  subscribe('sah.restore.worker_poll', () => send({ kind: 'poll' }));
  subscribe('sah.restore.http_listening', address => {
    if (typeof address === 'string') send({ kind: 'listen', address });
  });
}

const runTool = promisify(execFile);

type ClientTool = 'pg_dump' | 'pg_restore';
type ClientTools = { transport: 'host-pg16'; pg_dump: string; pg_restore: string } |
  { transport: 'existing-postgis-pg16'; container: string };

const postgisImage = 'postgis/postgis:16-3.4';
const dockerHost = ['--host=unix:///var/run/docker.sock'];
const isFullContainerId = (id: string) => /^[a-f0-9]{64}$/.test(id);
const isPg16 = (output: string) => /\(PostgreSQL\) 16(?:\.|\s|$)/.test(output);

interface PostgisContainer {
  id: string;
  image: string;
  running: boolean;
  ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
}

export function selectPostgisContainer(containers: PostgisContainer[], sourcePort: string): string {
  const candidates = containers.filter(container => isFullContainerId(container.id) && container.running === true &&
    container.image === postgisImage && container.ports?.['5432/tcp']?.some(
      ({ HostIp, HostPort }) => HostPort === sourcePort && ['127.0.0.1', '0.0.0.0'].includes(HostIp),
    ));
  if (candidates.length !== 1) throw new Error('restore drill requires one running PostGIS 16 service mapped to the source port');
  return candidates[0].id;
}

async function localPostgresClient(tool: ClientTool): Promise<string | undefined> {
  const packaged = `/usr/lib/postgresql/16/bin/${tool}`;
  const command = await access(packaged, constants.X_OK).then(() => packaged, () => tool);
  const result = await runTool(command, ['--version'], { timeout: 5_000 }).catch(() => undefined);
  if (result && isPg16(result.stdout)) return command;
}

async function dockerInfo(args: string[]): Promise<string> {
  try {
    const { stdout } = await runTool('docker', [...dockerHost, ...args], {
      env: { PATH: process.env.PATH }, timeout: 5_000,
    });
    return stdout.trim();
  } catch {
    throw new Error('restore drill could not inspect or verify the existing local PostGIS service');
  }
}

async function postgresClients(sourceUrl: URL, allowContainer: boolean): Promise<ClientTools> {
  const [dump, restore] = await Promise.all([localPostgresClient('pg_dump'), localPostgresClient('pg_restore')]);
  if (dump && restore) return { transport: 'host-pg16', pg_dump: dump, pg_restore: restore };
  if (!allowContainer) throw new Error('restore drill requires PostgreSQL 16 pg_dump and pg_restore clients');

  const running = await dockerInfo(['ps', '--filter', `ancestor=${postgisImage}`, '--no-trunc', '--format', '{{.ID}}']);
  const ids = running ? running.split('\n') : [];
  if (ids.length === 0 || !ids.every(isFullContainerId)) throw new Error('restore drill found no identifiable existing PostGIS 16 service');
  const inspectFormat = '{"id":{{json .Id}},"image":{{json .Config.Image}},"running":{{json .State.Running}},"ports":{{json .NetworkSettings.Ports}}}';
  const inspected = await dockerInfo(['inspect', '--type=container', '--format', inspectFormat, ...ids]);
  const container = selectPostgisContainer(inspected.split('\n').map(line => JSON.parse(line) as PostgisContainer), sourceUrl.port || '5432');
  const versions = await Promise.all(['pg_dump', 'pg_restore'].map(tool => dockerInfo(['exec', container, tool, '--version'])));
  if (!versions.every(isPg16)) throw new Error('restore drill service requires PostgreSQL 16 pg_dump and pg_restore clients');
  return { transport: 'existing-postgis-pg16', container };
}

async function postgresTool(clients: ClientTools, tool: ClientTool, url: URL, args: string[], archive: string) {
  const inContainer = clients.transport === 'existing-postgis-pg16';
  const pgEnv = {
    PGHOST: '127.0.0.1',
    PGPORT: inContainer ? '5432' : (url.port || '5432'),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGSSLMODE: 'disable',
    PGCONNECT_TIMEOUT: '5',
  };
  // docker exec forwards the values from its environment; command arguments contain only variable names.
  const prefix = inContainer
    ? [...dockerHost, 'exec', '-i', ...Object.keys(pgEnv).flatMap(key => ['--env', key]), clients.container, tool]
    : [];
  const dump = tool === 'pg_dump';
  const child = spawn(inContainer ? 'docker' : clients[tool], [...prefix, '--no-password', ...args], {
    env: { PATH: process.env.PATH, ...pgEnv },
    stdio: [dump ? 'ignore' : 'pipe', dump ? 'pipe' : 'ignore', 'ignore'],
    timeout: 30_000,
    killSignal: 'SIGKILL',
  });
  const exit = new Promise<boolean>(resolveExit => {
    child.once('error', () => resolveExit(false));
    child.once('close', code => resolveExit(code === 0));
  });
  const transfer = dump
    ? pipeline(child.stdout!, createWriteStream(archive, { flags: 'wx', mode: 0o600 }))
    : pipeline(createReadStream(archive), child.stdin!);
  const [exited, transferred] = await Promise.allSettled([exit, transfer]);
  if (exited.status !== 'fulfilled' || !exited.value || transferred.status !== 'fulfilled') {
    throw new Error(`${tool} failed during the ${clients.transport} archive transfer`);
  }
}

const requiredPendingKinds = ['payment.start', 'refund.send', 'provider_event.process'] as const;
const providerKinds = [...requiredPendingKinds, 'payment.reconcile'];
type PendingKind = typeof requiredPendingKinds[number];

interface WorkerEvidence {
  workerPolls: number;
  adapterAttempts: number;
  outboundAttempts: number;
  blockedTransports: Partial<Record<Transport, number>>;
}

function launch(entrypoint: 'main-api' | 'main-worker', databaseUrl: URL, config: Config) {
  const evidence: WorkerEvidence = { workerPolls: 0, adapterAttempts: 0, outboundAttempts: 0, blockedTransports: {} };
  const child = fork(fileURLToPath(new URL(`../src/${entrypoint}.ts`, import.meta.url)), [], {
    execArgv: ['--import', 'tsx', '--import', fileURLToPath(import.meta.url)],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {
      PATH: process.env.PATH,
      APP_ENV: config.APP_ENV,
      DATABASE_URL: databaseUrl.href,
      BUILD_ID: config.BUILD_ID,
      DEV_TOKEN_SECRET: randomBytes(32).toString('hex'),
      HANDOFF_CODE_SECRET: randomBytes(16).toString('hex'),
      PAYMENT_PROVIDER: 'stripe',
      RESTORE_FENCE: '1',
      RESTORE_DRILL_PROBE: '1',
      HOST: '127.0.0.1',
      PORT: '0',
    },
  });
  let stopped = false;
  const exit = new Promise<number | null>(resolveExit => {
    child.once('error', () => { stopped = true; resolveExit(null); });
    child.once('exit', code => { stopped = true; resolveExit(code); });
  });
  let address: string | undefined;
  child.on('message', (message: ProbeMessage) => {
    switch (message.kind) {
      case 'outbound':
        evidence.outboundAttempts++;
        evidence.blockedTransports[message.transport] = (evidence.blockedTransports[message.transport] ?? 0) + 1;
        break;
      case 'provider': evidence.adapterAttempts++; break;
      case 'poll': evidence.workerPolls++; break;
      case 'listen': address = message.address; break;
    }
  });
  return {
    evidence,
    isStopped: () => stopped,
    address: () => address,
    async stop() {
      const alreadyStopped = stopped;
      if (!stopped) child.kill('SIGTERM');
      const watchdog = setTimeout(() => child.kill('SIGKILL'), 5_000);
      try { return !alreadyStopped && await exit === 0; }
      finally { clearTimeout(watchdog); }
    },
  };
}

async function bootRestored(databaseUrl: URL, config: Config) {
  const api = launch('main-api', databaseUrl, config);
  const worker = launch('main-worker', databaseUrl, config);
  let health = false;
  let cleanStops: boolean[];
  try {
    const deadline = Date.now() + 15_000;
    // Wait for each process to successfully poll twice, even on an otherwise empty local queue.
    while (!api.isStopped() && !worker.isStopped() && Date.now() < deadline) {
      const address = api.address();
      if (address && api.evidence.workerPolls >= 2 && worker.evidence.workerPolls >= 2) {
        const url = new URL('/health', address);
        if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('restore drill API started outside loopback');
        const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
        const body = await response.json() as { status?: string; build?: string };
        health = response.ok && body.status === 'ok' && body.build === config.BUILD_ID;
        break;
      }
      await sleep(25);
    }
  } finally {
    cleanStops = await Promise.all([api.stop(), worker.stop()]);
  }
  return { api: { ...api.evidence, health }, worker: worker.evidence, cleanStop: cleanStops.every(Boolean) };
}

function providerJobState(db: Pool) {
  return db.query(`SELECT id, kind, status, attempts, due_at, lease_expires_at, lease_token, updated_at
    FROM jobs WHERE kind = ANY($1::text[]) ORDER BY id`, [providerKinds]).then(result => result.rows);
}

interface RestoreEvidence {
  drill: 'restore';
  build: string;
  startedAt: string;
  elapsedMs: number;
  archiveTransport: ClientTools['transport'];
  differences: string[];
  totals: ControlTotals;
  subscriptions: { counts: SubscriptionCounts; archiveMatches: boolean; afterPollsMatch?: boolean };
  pendingProviderJobs: Partial<Record<PendingKind, number>>;
  syntheticJobs: PendingKind[];
  externalJobsChanged: boolean;
  api: (WorkerEvidence & { health: boolean }) | null;
  worker: WorkerEvidence | null;
  cleanStop: boolean;
  pass: boolean;
}

export async function runRestoreDrill(config: Config): Promise<RestoreEvidence> {
  const startedAt = new Date();
  const sourceUrl = localDatabase(config.DATABASE_URL);
  if (!['sandbox', 'test'].includes(config.APP_ENV) ||
      !/^\/sah_(?:dev|ci|test_[a-f0-9]{12})$/.test(sourceUrl.pathname)) {
    throw new Error('restore drill requires a named local sandbox or owned test database');
  }
  const { createPool } = await import('../src/db/pool');
  const { controlTotals, diffTotals } = await import('../src/ops/control-totals');
  const { captureSubscriptionState } = await import('../src/ops/subscription-restore');
  const { enqueueJob } = await import('../src/platform/jobs');
  const { assertRunIdentity, ownRun, RUN_DB_PATTERN } = await import('../src/ops/truncate');
  const ownedTest = RUN_DB_PATTERN.test(sourceUrl.pathname.slice(1));
  const hostedCi = config.APP_ENV === 'test' && ownedTest && process.env.GITHUB_ACTIONS === 'true'
    && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && /^[0-9]+$/.test(process.env.GITHUB_RUN_ID ?? '');
  const allowContainer = hostedCi || process.env.RESTORE_DRILL_USE_DOCKER === '1';
  const clients = await postgresClients(sourceUrl, allowContainer);

  const name = 'sah_restore_' + randomBytes(12).toString('hex');
  const owner = 'sah-restore:' + randomBytes(16).toString('hex');
  const restoredUrl = new URL(sourceUrl);
  restoredUrl.pathname = '/' + name;
  const adminUrl = new URL(sourceUrl);
  adminUrl.pathname = '/postgres';

  const dir = await mkdtemp(join(tmpdir(), 'sah-restore-'));
  const archive = join(dir, 'sandbox.dump');
  const admin = createPool(adminUrl.href, 1);
  const source = createPool(sourceUrl.href, 1);
  const restored = createPool(restoredUrl.href, 1);
  let ownedOid: number | undefined;
  const identity = () => admin.query<{ oid: number; marker: string | null }>(`
    SELECT oid, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = $1`, [name])
    .then(result => result.rows[0]);

  try {
    const sourceSession = await source.connect();
    let totals: ControlTotals;
    let subscriptions: Awaited<ReturnType<typeof captureSubscriptionState>>;
    try {
      const { rows: [version] } = await sourceSession.query<{ server_version_num: string }>('SHOW server_version_num');
      if (!/^16[0-9]{4}$/.test(version.server_version_num)) throw new Error('restore drill requires PostgreSQL 16');
      await sourceSession.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      if (clients.transport === 'existing-postgis-pg16' && ownedTest) await assertRunIdentity(sourceSession, ownRun());
      const { rows: [people] } = await sourceSession.query<{ seeded: boolean; synthetic: boolean }>(`
        SELECT count(*) > 0 AS seeded, bool_and(email LIKE '%@example.test') AS synthetic FROM persons`);
      if (!people.seeded || !people.synthetic) throw new Error('restore drill requires the synthetic seed and synthetic persons');
      const { rows: [snapshot] } = await sourceSession.query<{ id: string }>('SELECT pg_export_snapshot() AS id');
      totals = await controlTotals(sourceSession);
      subscriptions = await captureSubscriptionState(sourceSession);
      await postgresTool(clients, 'pg_dump', sourceUrl, ['--format=custom', '--snapshot=' + snapshot.id,
        '--exclude-table=public.test_run_identity'], archive);
    } finally {
      try { await sourceSession.query('ROLLBACK'); }
      finally { sourceSession.release(); }
    }

    // A collision fails CREATE. The script never adopts, replaces or force-drops an existing database.
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0`);
    await admin.query(`COMMENT ON DATABASE "${name}" IS '${owner}'`);
    const created = await identity();
    if (created?.marker !== owner) throw new Error('restore database ownership proof failed');
    ownedOid = created.oid;
    await postgresTool(clients, 'pg_restore', restoredUrl, ['--dbname=' + name, '--no-owner', '--no-privileges', '--single-transaction',
      '--exit-on-error'], archive);

    const differences = diffTotals(totals, await controlTotals(restored));
    const archiveMatches = await subscriptions.matches(restored);
    const evidence: RestoreEvidence = { drill: 'restore', build: config.BUILD_ID, startedAt: startedAt.toISOString(),
      subscriptions: { counts: subscriptions.counts, archiveMatches },
      elapsedMs: 0, archiveTransport: clients.transport, differences, totals, pendingProviderJobs: {}, syntheticJobs: [], externalJobsChanged: false,
      api: null, worker: null, cleanStop: false, pass: false };
    if (differences.length === 0 && archiveMatches) {
      const now = new Date();
      for (const kind of requiredPendingKinds) {
        const { rows: [pending] } = await restored.query<{ n: number }>(`
          SELECT count(*) AS n FROM jobs WHERE kind = $1
            AND ((status = 'ready' AND due_at <= $2) OR (status = 'leased' AND lease_expires_at <= $2))`, [kind, now]);
        evidence.pendingProviderJobs[kind] = pending.n;
        // A seed-only sandbox still exercises all three disallowed kinds. Probe rows exist only in the copy.
        if (!pending.n) {
          await enqueueJob(restored, { kind, operationKey: `restore-probe:${name}:${kind}`, payload: {},
            dueAt: now, now });
          evidence.syntheticJobs.push(kind);
        }
      }
      const before = await providerJobState(restored);
      Object.assign(evidence, await bootRestored(restoredUrl, config));
      evidence.externalJobsChanged = !isDeepStrictEqual(before, await providerJobState(restored));
      evidence.subscriptions.afterPollsMatch = await subscriptions.matches(restored);
      evidence.pass = evidence.api?.health === true && evidence.cleanStop && !evidence.externalJobsChanged
        && evidence.subscriptions.afterPollsMatch
        && [evidence.api, evidence.worker].every(entry => entry !== null && entry.workerPolls >= 2
          && entry.outboundAttempts === 0 && entry.adapterAttempts === 0);
    }
    evidence.elapsedMs = Date.now() - startedAt.getTime();
    return evidence;
  } finally {
    try {
      await Promise.all([source.end(), restored.end()]);
      if (ownedOid !== undefined) {
        const current = await identity();
        if (current?.oid !== ownedOid || current.marker !== owner) throw new Error('restore database identity changed; cleanup refused');
        await admin.query(`DROP DATABASE "${name}"`);
      }
    } finally {
      await Promise.all([admin.end(), rm(dir, { recursive: true, force: true })]);
    }
  }
}

async function main() {
  const { loadConfig } = await import('../src/config');
  const evidence = await runRestoreDrill(loadConfig());
  const dir = fileURLToPath(new URL('../../../evidence/runs/', import.meta.url));
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${evidence.startedAt.replace(/[:.]/g, '-')}-restore-drill.json`);
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(`${evidence.pass ? 'PASS' : 'FAIL'} restore drill in ${evidence.elapsedMs} ms → ${file}`);
  process.exitCode = evidence.pass ? 0 : 1;
}

if (process.env.RESTORE_DRILL_PROBE === '1') {
  installChildProbe();
} else if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'restore drill failed');
    process.exitCode = 1;
  });
}
