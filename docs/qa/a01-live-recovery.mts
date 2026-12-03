/**
 * A01 recovery and race forks with the shared checkout client and a fresh synthetic sandbox.
 *
 * From the repository root with the local sandbox configuration:
 * node --env-file-if-exists=.env --import tsx docs/qa/a01-live-recovery.mts
 *
 * The seed, API and SQL all use one explicit PostgreSQL endpoint with no ambient PG defaults.
 * Before every boot, the child proves the current database and the seed's ownership marker.
 * The API binds only to 127.0.0.1:3100, and the parent verifies the listener, build and fake clock.
 * Only the isolated PostgreSQL endpoint is allowed out of the child. The seeded run is retained.
 */
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tracingChannel } from 'node:diagnostics_channel';
import type { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import {
  addToBasket, ApiError, createApiClient, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  startRepeatPurchase, type CheckoutOutcome, type CheckoutStep, type Offer, type PendingCheckoutStore,
} from '@sah/contracts';
import { basketDigest } from '@sah/domain';
import type { Queryable } from '../../apps/api/src/db/pool';
import { assertRunIdentity, RUN_DB_PATTERN, type RunOwner } from '../../apps/api/src/ops/truncate';
import { CATALOG_IDS, SANDBOX_IDS, seedWorld } from '../../apps/api/src/sandbox/seed';
import type { RunDatabase } from '../../apps/api/test/helpers/run-db';
import { createLoopbackTransport } from './loopback-http.mts';

const ROOT = resolve(import.meta.dirname, '../..');
const HOST = '127.0.0.1';
const PORT = 3100;
const ORIGIN = `http://${HOST}:${PORT}`;
const START = '2026-12-07T15:00:00.000Z';
const MARKET = SANDBOX_IDS.markets.pilot;
const LISTINGS = CATALOG_IDS.listings;
export const MAKERS = CATALOG_IDS.makers;

export const A01_CHECKS = {
  lostReply: 'reply lost: the phone sees no result yet',
  lostRegistration: 'reply lost: the server registered it once',
  crossDeviceLookup: 'another device finds it in history and by ID before any resend',
  lostRecovery: 'the phone recovers the same purchase without another POST',
  buyerIsolation: 'another buyer cannot read it',
  unauthorized: 'the injected 401 leaves nothing registered and lookup returns 404',
  reauthenticatedResend: 'a new session resends the original request in exactly one wire POST',
  changedBody: 'same ID with different contents is refused with no write',
  deviceRace: 'one device wins and the other is answered with the winning intent',
  explicitRepeat: 'an explicit new request makes one more purchase linked to the winner',
  sharedTabs: 'two tabs sharing storage produce one checkout and one order',
  busyInline: 'the busy maker gets a processing response within the inline budget',
  busyLookup: 'another device sees Maker A admitted and Maker B pending',
  busyRestart: 'after restart the backstop admits Maker B exactly once',
} as const;
type Check = keyof typeof A01_CHECKS;

export function summarizeChecks(results: ReadonlyMap<string, boolean>) {
  const names = Object.keys(A01_CHECKS);
  const missing = names.filter(name => !results.has(name));
  const passed = names.filter(name => results.get(name) === true).length;
  return { passed, total: names.length, exitCode: passed === names.length ? 0 : 1, missing };
}

function localDatabase(value: string | undefined): URL {
  const invalid = () => new Error('A01 requires an explicit local PostgreSQL host, port, user and password without URL options');
  let url: URL;
  let credentials: string[];
  try {
    url = new URL(value ?? '');
    credentials = [decodeURIComponent(url.username), decodeURIComponent(url.password)];
  } catch { throw invalid(); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || ![HOST, 'localhost'].includes(url.hostname)
    || Number(url.port) < 1 || url.href.includes('?') || url.href.includes('#')
    || credentials.some(value => !value || /[\u0000-\u001f\u007f]/.test(value))) {
    throw invalid();
  }
  url.hostname = HOST;
  return url;
}

function stripPostgresDefaults(env: NodeJS.ProcessEnv) {
  if (env.NODE_PG_FORCE_NATIVE) throw new Error('A01 requires the JavaScript PostgreSQL driver');
  // pg reads these when creating a connection, including PGOPTIONS and PGSSLMODE.
  for (const key of Object.keys(env)) {
    if (key.startsWith('PG')) delete env[key];
  }
}

export function prepareAdminConnection(value: string | undefined, env: NodeJS.ProcessEnv): string {
  const admin = localDatabase(value);
  if (admin.pathname !== '/postgres' || env.RUN_DB_PAUSE_AFTER_CREATE) {
    throw new Error('A01 requires the explicit local /postgres seed configuration with no database pause hook');
  }
  stripPostgresDefaults(env);
  return admin.href;
}

function assertOwnedRun(run: RunOwner, dbName: string) {
  if (!RUN_DB_PATTERN.test(dbName) || dbName !== `sah_test_${run.runId}` || !run.ownerToken) {
    throw new Error('A01 seed-owned database identity is invalid');
  }
}

export function runConnection(admin: string | undefined, run: RunDatabase): string {
  const expected = localDatabase(admin);
  if (expected.pathname !== '/postgres') throw new Error('A01 requires a local /postgres admin URL');
  assertOwnedRun(run, run.dbName);
  expected.pathname = `/${run.dbName}`;
  if (run.url !== expected.href) throw new Error('A01 seed-owned database differs from the explicit admin connection');
  return run.url;
}

async function preflightLoopbackPort() {
  const server = createServer();
  await new Promise<void>((ready, reject) => {
    server.once('error', () => reject(new Error('A01 loopback port 3100 is occupied or unavailable')));
    server.listen({ host: HOST, port: PORT, exclusive: true }, () => {
      server.close(error => error ? reject(new Error('A01 could not release its port preflight')) : ready());
    });
  });
}

type ApiChild = Pick<EventEmitter, 'on' | 'off'> & {
  connected: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: (signal?: NodeJS.Signals) => boolean;
};
type ApiRuntime = {
  preflight: () => Promise<void>;
  spawn: (env: NodeJS.ProcessEnv) => ApiChild;
  fetch?: typeof fetch; // Explicit fake transport for isolated driver tests.
  startupTimeoutMs: number;
};

const liveRuntime: ApiRuntime = {
  preflight: preflightLoopbackPort,
  spawn: env => fork(fileURLToPath(import.meta.url), ['--api-child'], {
    cwd: ROOT, env, execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  }),
  startupTimeoutMs: 60_000,
};

function alive(child: ApiChild) {
  return child.connected && child.exitCode === null && child.signalCode === null;
}

function waitForListener(child: ApiChild, build: string, database: string, timeout: number) {
  return new Promise<void>((ready, reject) => {
    const clean = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onExit);
      child.off('disconnect', onExit);
    };
    const onExit = () => {
      clean();
      reject(new Error('A01 API child stopped before proving its listener'));
    };
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object' || !('kind' in message) || message.kind !== 'listen') return;
      clean();
      if (!alive(child) || !('address' in message) || message.address !== HOST || !('port' in message) || message.port !== PORT
        || !('build' in message) || message.build !== build) {
        reject(new Error('A01 API child listener identity did not match'));
      } else if (!('database' in message) || message.database !== database) {
        reject(new Error('A01 API child seed database identity did not match'));
      } else {
        ready();
      }
    };
    const timer = setTimeout(() => {
      clean();
      reject(new Error('A01 timed out waiting for the API child listener'));
    }, timeout);
    child.on('message', onMessage);
    child.on('exit', onExit);
    child.on('error', onExit);
    child.on('disconnect', onExit);
    if (!alive(child)) onExit();
  });
}

async function stopChild(child: ApiChild) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((stopped, reject) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 8_000);
    const timeout = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error('A01 API child exit was not observed'));
    }, 10_000);
    const onExit = () => {
      clearTimeout(force);
      clearTimeout(timeout);
      child.off('exit', onExit);
      stopped();
    };
    child.on('exit', onExit);
    child.kill();
  });
}

function inputUrl(input: Parameters<typeof fetch>[0]) {
  return new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
}

export function createOwnedApi(run: RunDatabase, runtime = liveRuntime) {
  const database = localDatabase(run.url);
  assertOwnedRun(run, run.dbName);
  if (database.pathname !== `/${run.dbName}`) throw new Error('A01 requires the seed-owned run database');
  const devTokenSecret = randomUUID();
  const handoffSecret = randomUUID();
  let child: ApiChild | undefined;
  let transport: ReturnType<typeof createLoopbackTransport> | undefined;
  let ready = false;
  let blocked = false;
  let childFailed = false;

  const safeFetch: typeof fetch = (input, init) => {
    const url = inputUrl(input);
    if (url.origin !== ORIGIN || url.username || url.password) throw new Error('A01 refused a request outside its loopback origin');
    const send = runtime.fetch ?? transport?.fetch;
    if (!send) throw new Error('A01 has no active loopback HTTP transport');
    return send(input, { ...init, redirect: init?.redirect ?? 'error' });
  };
  const assertChild = (expected: ApiChild | undefined) => {
    if (!expected || child !== expected || !alive(expected) || blocked || childFailed) {
      throw new Error('A01 lost the owned API child or its transport fence');
    }
  };
  const ownedFetch: typeof fetch = async (input, init) => {
    if (!ready) throw new Error('A01 has no ready owned API');
    const current = child;
    assertChild(current);
    try {
      return await safeFetch(input, init);
    } finally {
      assertChild(current);
    }
  };
  const closeTransport = () => {
    ready = false;
    transport?.close();
    transport = undefined;
  };
  async function stop() {
    closeTransport();
    if (!child) return;
    await stopChild(child);
    child = undefined;
    if (blocked) throw new Error('A01 API child attempted a network operation outside its database');
  }

  return {
    fetch: ownedFetch,
    stop,
    async start<T>(clockStart: string, probe: () => Promise<T>): Promise<T> {
      if (child) throw new Error('A01 API child must be stopped before restarting');
      await runtime.preflight();
      const build = `a01-${randomUUID()}`;
      blocked = false;
      childFailed = false;
      const launched = runtime.spawn({
        // Do not inherit a host, provider, loader, proxy, worker fence or other ambient configuration.
        APP_ENV: 'sandbox',
        PAYMENT_PROVIDER: 'fake',
        RUN_WORKER_IN_PROCESS: 'true',
        DATABASE_URL: database.href,
        A01_RUN_ID: run.runId,
        A01_RUN_OWNER_TOKEN: run.ownerToken,
        BUILD_ID: build,
        HOST,
        PORT: String(PORT),
        SANDBOX_CLOCK_START: clockStart,
        DEV_TOKEN_SECRET: devTokenSecret,
        HANDOFF_CODE_SECRET: handoffSecret,
      });
      child = launched;
      launched.on('message', (message: unknown) => {
        if (child === launched && message && typeof message === 'object' && 'kind' in message && message.kind === 'outbound') {
          blocked = true;
          closeTransport();
        }
      });
      const onChildLost = () => {
        if (child !== launched) return;
        childFailed = true;
        closeTransport();
      };
      launched.on('error', onChildLost);
      launched.on('disconnect', onChildLost);
      launched.on('exit', onChildLost);
      try {
        if (!runtime.fetch) transport = createLoopbackTransport(ORIGIN);
        await waitForListener(launched, build, run.dbName, runtime.startupTimeoutMs);
        assertChild(launched);
        const response = await safeFetch(`${ORIGIN}/health`, { signal: AbortSignal.timeout(5_000) });
        assertChild(launched);
        const health = await response.json();
        assertChild(launched);
        if (!response.ok || health?.status !== 'ok' || health.environment !== 'sandbox' || health.build !== build) {
          throw new Error('A01 API health identity did not match the owned sandbox child');
        }
        ready = true;
        const proof = await probe();
        assertChild(launched);
        return proof;
      } catch (error) {
        await stop();
        throw error;
      }
    },
  };
}

async function runApiChild() {
  const env = process.env;
  if (!process.send || !process.connected || env.APP_ENV !== 'sandbox' || env.PAYMENT_PROVIDER !== 'fake' || env.RESTORE_FENCE
    || env.WORKER_FENCED || env.STRIPE_SECRET_KEY || env.STRIPE_WEBHOOK_SECRET || env.HOST !== HOST
    || env.PORT !== String(PORT) || !/^a01-[0-9a-f-]{36}$/.test(env.BUILD_ID ?? '')
    || env.RUN_WORKER_IN_PROCESS !== 'true') {
    throw new Error('A01 child requires its isolated fake sandbox configuration');
  }
  const db = localDatabase(env.DATABASE_URL);
  const database = db.pathname.slice(1);
  const owner = { runId: env.A01_RUN_ID ?? '', ownerToken: env.A01_RUN_OWNER_TOKEN ?? '' };
  assertOwnedRun(owner, database);
  stripPostgresDefaults(env);
  env.DATABASE_URL = db.href;
  watchApiParent();
  const { installOutboundProbe } = await import('../../apps/api/scripts/restore-drill');
  installOutboundProbe({ host: db.hostname, port: Number(db.port) }, () => {
    if (process.connected) process.send?.({ kind: 'outbound' });
  });

  // The normal API entrypoint will construct its pool from this same pinned URL.
  const identity = new pg.Client({ connectionString: db.href, connectionTimeoutMillis: 5_000, query_timeout: 5_000 });
  await startVerifiedApi(identity, owner, async () => {
    // L5's application-level listen channel is restore-only. Node's net channel also works in fake mode.
    const unobserve = observeApiListener(env.BUILD_ID!, database, message => {
      if (process.connected) process.send?.(message);
    });
    try { await import('../../apps/api/src/main-api'); }
    finally { unobserve(); }
  });
}

export async function startVerifiedApi(
  database: Queryable & { connect: () => Promise<unknown>; end: () => Promise<void> },
  owner: RunOwner,
  start: () => Promise<void>,
) {
  try {
    await database.connect();
    await assertRunIdentity(database, owner);
  } finally {
    await database.end();
  }
  await start();
}

export function watchApiParent() {
  process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));
  // Keep the crash signal handler without keeping the child alive after the API shuts down.
  process.channel?.unref();
}

export function observeApiListener(
  build: string, database: string,
  send: (message: { kind: 'listen'; address: string; port: number; build: string; database: string }) => void,
) {
  const listening = tracingChannel('net.server.listen').asyncEnd;
  const ready = (event: unknown) => {
    const address = (event as { server: Server }).server.address();
    if (address && typeof address !== 'string' && address.address === HOST && address.port === PORT) {
      send({ kind: 'listen', address: address.address, port: address.port, build, database });
    }
  };
  listening.subscribe(ready);
  return () => listening.unsubscribe(ready);
}

type Buyer = { personId: string; token: string };
type Fault = 'drop_reply' | 'unauthorized_before';
type CheckoutPost = {
  body: { clientIntentId: string; offers: unknown[]; repeatOf?: string };
  key: string | null;
  authorization: string | null;
  forwarded: boolean;
  responseStatus?: number;
};

export function createCheckoutTransport(safeFetch: typeof fetch, buyer: Buyer, fault?: Fault) {
  let current = buyer;
  let armed = fault;
  const attempts: CheckoutPost[] = [];
  const checkoutFetch: typeof fetch = async (input, init) => {
    if (inputUrl(input).pathname !== '/v1/checkouts' || init?.method !== 'POST') return safeFetch(input, init);
    const headers = new Headers(init.headers);
    const post: CheckoutPost = {
      body: JSON.parse(String(init.body)),
      key: headers.get('idempotency-key'),
      authorization: headers.get('authorization'),
      forwarded: false,
    };
    attempts.push(post);
    const inject = armed;
    armed = undefined;
    if (inject === 'unauthorized_before') {
      post.responseStatus = 401;
      return Response.json({ error: { code: 'unauthorized', messageKey: 'errors.unauthorized' } }, { status: 401 });
    }
    post.forwarded = true;
    const response = await safeFetch(input, init);
    post.responseStatus = response.status;
    if (inject === 'drop_reply') throw new TypeError('network connection lost (reply dropped)');
    return response;
  };
  return {
    attempts,
    fetch: checkoutFetch,
    getToken: () => current.token,
    reauthenticate(next: Buyer) {
      if (next.personId !== current.personId || !next.token || next.token === current.token) {
        throw new Error('A01 401 recovery requires a fresh session for the same buyer');
      }
      current = next;
    },
  };
}

type CheckoutTransport = ReturnType<typeof createCheckoutTransport>;

function injected401(attempts: readonly CheckoutPost[], error: unknown) {
  return error instanceof ApiError && error.status === 401 && error.code === 'unauthorized'
    && attempts.length === 1 && !attempts[0].forwarded && attempts[0].responseStatus === 401;
}

export async function resumeAfter401<T>(
  transport: CheckoutTransport, error: unknown, signIn: () => Promise<Buyer>, recover: () => Promise<T>,
) {
  if (!injected401(transport.attempts, error)) throw new Error('A01 recovery requires the injected 401 before a wire POST');
  transport.reauthenticate(await signIn());
  return recover();
}

export function isReauthenticatedResend(attempts: readonly CheckoutPost[]) {
  if (attempts.length !== 2) return false;
  const [original, retry] = attempts;
  return !original.forwarded && original.responseStatus === 401 && retry.forwarded && retry.responseStatus !== undefined
    && retry.responseStatus >= 200 && retry.responseStatus < 300
    && !!original.key && original.key === retry.key && isDeepStrictEqual(original.body, retry.body)
    && !!original.authorization && !!retry.authorization && original.authorization !== retry.authorization;
}

type MakerReceipt = {
  status: string;
  orders: readonly { makerId: string | null }[];
  pendingMakers: readonly (string | null)[];
  rejected: readonly unknown[];
};

const bothMakers = [MAKERS.a, MAKERS.b];
function hasExactMakers(actual: readonly (string | null)[], expected: readonly string[]) {
  return isDeepStrictEqual([...actual].sort(), [...expected].sort());
}

export function busyReceiptMatches(receipt: MakerReceipt, phase: 'registration' | 'processing' | 'complete') {
  const orders = receipt.orders.map(order => order.makerId);
  if (receipt.rejected.length) return false;
  switch (phase) {
    case 'registration': // The bounded POST can return the durable registration receipt.
      return receipt.status === 'processing' && orders.length === 0 && hasExactMakers(receipt.pendingMakers, bothMakers);
    case 'processing':
      return receipt.status === 'processing' && hasExactMakers(orders, [MAKERS.a])
        && hasExactMakers(receipt.pendingMakers, [MAKERS.b]);
    case 'complete':
      return receipt.status === 'complete' && hasExactMakers(orders, bothMakers) && receipt.pendingMakers.length === 0;
  }
}

async function device(safeFetch: typeof fetch, buyer: Buyer, store: PendingCheckoutStore, fault?: Fault) {
  const transport = createCheckoutTransport(safeFetch, buyer, fault);
  const client = createApiClient({ baseUrl: ORIGIN, getToken: transport.getToken, fetchImpl: transport.fetch });
  const setup = await client.setupPayment();
  if (setup.provider !== 'fake') throw new Error('A01 requires the fake payment provider');
  const ref = (await client.completePayment(setup.setupId)).paymentMethodRef;
  const flow = createCheckoutFlow(client, store, buyer.personId);
  const select = async (ids: readonly string[]) => {
    let cart = await getOrCreateCart(store, buyer.personId, MARKET);
    let lines = cart.lines;
    for (const id of ids) lines = addToBasket(lines, await client.listing(id));
    cart = await replaceCartLines(store, buyer.personId, cart, lines);
    flow.setSelection(cart, ref);
  };
  return { client, flow, select, store, ref, transport, attempts: transport.attempts };
}

const isOutcome = (x: CheckoutStep | CheckoutOutcome | null): x is CheckoutOutcome => x?.step === 'result';
type Device = Awaited<ReturnType<typeof device>>;
async function reviewAndPlace(d: Device) {
  const prompt = await d.flow.prepareCheckout();
  if (!('binding' in prompt)) throw new Error(`A01 expected review, got ${prompt.step}`);
  try { return { prompt, placed: await d.flow.placeRequest(prompt), error: null }; }
  catch (error) { return { prompt, placed: null, error }; }
}

function originalPost(device: Device) {
  const post = device.attempts[0];
  if (!post?.body.clientIntentId) throw new Error('A01 expected a recorded checkout POST');
  return post;
}

type Purchase = { sessionId: string; status: string; repeatOf: string | null; makerIds: string[] };
type Admission = { makerId: string; status: string; orderId: string | null };
type Receipt = Awaited<ReturnType<ReturnType<typeof createApiClient>['intent']>>;

export function busyCompletionMatches(
  final: Pick<Receipt, 'status' | 'orders' | 'pendingMakers' | 'rejected' | 'clientIntentId' | 'sessionId'>,
  prior: Pick<Receipt, 'clientIntentId' | 'sessionId'>,
  purchases: Purchase[],
  admissions: Admission[],
) {
  return final.clientIntentId === prior.clientIntentId && final.sessionId === prior.sessionId
    && busyReceiptMatches(final, 'complete') && onePurchase(purchases, bothMakers) && purchases[0].sessionId === prior.sessionId
    && hasExactMakers(admissions.map(child => child.makerId), bothMakers)
    && admissions.every(child => child.status === 'admitted'
      && final.orders.some(order => order.makerId === child.makerId && order.sellerOrderId === child.orderId));
}

function onePurchase(rows: Purchase[], makers: string[], status = 'complete') {
  return rows.length === 1 && rows[0].status === status && hasExactMakers(rows[0].makerIds, makers);
}

export async function scenarios(
  db: pg.Pool,
  api: ReturnType<typeof createOwnedApi>,
  check: (name: Check, pass: boolean, observed: string) => void,
) {
  const safeFetch = api.fetch;
  const anon = createApiClient({ baseUrl: ORIGIN, getToken: () => null, fetchImpl: safeFetch });
  async function session(name: string) {
    const { personas } = await anon.personas();
    const persona = personas.find(p => p.displayName === name);
    if (!persona) throw new Error(`A01 could not resolve synthetic persona ${name}`);
    const signed = await anon.signIn(persona.id);
    if (signed.personId !== persona.id) throw new Error('A01 sandbox session person did not match');
    return { ...signed, client: createApiClient({ baseUrl: ORIGIN, getToken: () => signed.token, fetchImpl: safeFetch }) };
  }
  function startAt(clockStart: string) {
    return api.start(clockStart, async () => {
      const founder = await session('Founder A (sandbox)');
      const { now } = await founder.client.dev.clock();
      const offset = Date.parse(now) - Date.parse(clockStart);
      if (founder.personId !== SANDBOX_IDS.people.founderA || !Number.isFinite(offset) || offset < 0 || offset > 65_000) {
        throw new Error('A01 fake sandbox clock did not match the owned API boot');
      }
      return founder;
    });
  }
  async function stock(who: Buyer, listingId: string, quantity: number) {
    const response = await safeFetch(`${ORIGIN}/v1/listings/${listingId}/stock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${who.token}`, 'idempotency-key': randomUUID() },
      body: JSON.stringify({ quantity, reason: 'A01 run' }),
    });
    if (!response.ok) throw new Error(`A01 stock adjustment failed with HTTP ${response.status}`);
  }
  async function purchases(intent: string, buyer: Buyer) {
    return (await db.query<Purchase>(`
      SELECT cs.id AS "sessionId", cs.status, prior.client_intent_id AS "repeatOf",
        COALESCE(array_agg(so.maker_id) FILTER (WHERE so.id IS NOT NULL), '{}') AS "makerIds"
      FROM checkout_sessions cs
      LEFT JOIN checkout_sessions prior ON prior.id = cs.repeat_of_session_id
      LEFT JOIN seller_orders so ON so.session_id = cs.id
      WHERE cs.client_intent_id = $1 AND cs.customer_id = $2 AND cs.market_id = $3
      GROUP BY cs.id, prior.id
    `, [intent, buyer.personId, MARKET])).rows;
  }
  async function buyerPurchaseCount(buyer: Buyer) {
    const { rows } = await db.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM checkout_sessions WHERE customer_id = $1 AND market_id = $2
    `, [buyer.personId, MARKET]);
    return rows[0].n;
  }
  const lookupStatus = (request: Promise<unknown>) => request.then(() => 200, error => error instanceof ApiError ? error.status : 0);

  const founder = await startAt(START);
  const makerA = await session('Maker A (sandbox)');
  const makerB = await session('Maker B (sandbox)');
  await stock(makerA, LISTINGS.brownies, 5);
  await stock(makerB, LISTINGS.ghorayeba, 5);
  const buyer1 = await session('Buyer One (sandbox)');
  const buyer2 = await session('Buyer Two (sandbox)');

  {
    const phone = await device(safeFetch, buyer1, memoryCheckoutStore(), 'drop_reply');
    await phone.select([LISTINGS.brownies]);
    const placed = await reviewAndPlace(phone);
    const post = originalPost(phone);
    const id = post.body.clientIntentId;
    const afterLoss = await purchases(id, buyer1);
    const web = await session('Buyer One (sandbox)');
    const { intents } = await web.client.intents();
    const detail = await web.client.intent(id);
    const recovered = await phone.flow.recoverCheckout();
    const after = await purchases(id, buyer1);
    check('lostReply', placed.error instanceof ApiError && placed.error.code === 'network_error'
      && post.forwarded && post.responseStatus === 201, `wire HTTP ${post.responseStatus}, phone ${placed.error instanceof ApiError ? placed.error.code : 'no error'}`);
    check('lostRegistration', onePurchase(afterLoss, [MAKERS.a]), `matching checkouts ${afterLoss.length}`);
    check('crossDeviceLookup', intents.some(intent => intent.clientIntentId === id && intent.sessionId === detail.sessionId)
      && detail.clientIntentId === id && detail.sessionId === afterLoss[0]?.sessionId && detail.status === 'complete'
      && hasExactMakers(detail.orders.map(order => order.makerId), [MAKERS.a]), `detail ${detail.status}, orders ${detail.orders.length}`);
    check('lostRecovery', recovered?.result.clientIntentId === id && recovered.result.sessionId === detail.sessionId
      && recovered.alreadySent && phone.attempts.length === 1 && isDeepStrictEqual(after, afterLoss),
      `checkout POST attempts ${phone.attempts.length}, matching checkouts ${after.length}`);
    const other = await lookupStatus(buyer2.client.intent(id));
    check('buyerIsolation', other === 404, `Buyer Two lookup HTTP ${other}`);
  }

  {
    const phone = await device(safeFetch, buyer1, memoryCheckoutStore(), 'unauthorized_before');
    await phone.select([LISTINGS.ghorayeba]);
    const placed = await reviewAndPlace(phone);
    const id = originalPost(phone).body.clientIntentId;
    const lookup = await lookupStatus(buyer1.client.intent(id));
    const before = await purchases(id, buyer1);
    const faultObserved = injected401(phone.attempts, placed.error);
    check('unauthorized', faultObserved && before.length === 0 && lookup === 404,
      `injected 401 observed ${faultObserved}, lookup HTTP ${lookup}, matching checkouts ${before.length}`);
    // Sandbox JWTs use whole-second timestamps. Move the fake clock before signing in again.
    const recovered = await resumeAfter401(phone.transport, placed.error, async () => {
      await founder.client.dev.advanceClock(2_000);
      return session('Buyer One (sandbox)');
    }, () => phone.flow.recoverCheckout());
    const after = await purchases(id, buyer1);
    check('reauthenticatedResend', isReauthenticatedResend(phone.attempts) && recovered?.result.clientIntentId === id
      && recovered.result.sessionId === after[0]?.sessionId && onePurchase(after, [MAKERS.b]),
      `checkout POST attempts ${phone.attempts.length}, wire POSTs ${phone.attempts.filter(post => post.forwarded).length}, matching checkouts ${after.length}`);
  }

  {
    const phone = await device(safeFetch, buyer2, memoryCheckoutStore());
    await phone.select([LISTINGS.brownies, LISTINGS.ghorayeba]);
    const placed = await reviewAndPlace(phone);
    const { body } = originalPost(phone);
    const firstOffer = placed.prompt.offers.slice(0, 1) as Offer[];
    const changed = { ...body, offers: body.offers.slice(0, 1), basketDigest: basketDigest(firstOffer) };
    const response = await safeFetch(`${ORIGIN}/v1/checkouts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer2.token}`, 'idempotency-key': randomUUID() },
      body: JSON.stringify(changed),
    });
    const error = (await response.json()).error;
    const rows = await purchases(body.clientIntentId, buyer2);
    check('changedBody', isOutcome(placed.placed) && response.status === 409 && error?.code === 'intent_body_changed'
      && error.differs?.includes('contents') && onePurchase(rows, bothMakers)
      && rows[0].sessionId === placed.placed.result.sessionId,
      `changed checkout HTTP ${response.status}, matching checkouts ${rows.length}`);
  }

  {
    await founder.client.dev.advanceClock(31 * 60_000);
    const phone = await device(safeFetch, buyer1, memoryCheckoutStore());
    const web = await device(safeFetch, buyer1, memoryCheckoutStore());
    await phone.select([LISTINGS.brownies, LISTINGS.ghorayeba]);
    await web.select([LISTINGS.ghorayeba, LISTINGS.brownies]);
    const [p1, p2] = await Promise.all([phone.flow.prepareCheckout(), web.flow.prepareCheckout()]);
    if (!('binding' in p1) || !('binding' in p2)) throw new Error('A01 expected two independently prepared checkouts');
    const before = await buyerPurchaseCount(buyer1);
    const [phoneResult, webResult] = await Promise.all([phone.flow.placeRequest(p1), web.flow.placeRequest(p2)]);
    const entries = [{ device: phone, result: phoneResult }, { device: web, result: webResult }];
    const winner = entries.find(entry => isOutcome(entry.result) && entry.result.disposition === 'own');
    const loser = entries.find(entry => isOutcome(entry.result) && entry.result.disposition === 'claimed');
    const ids = entries.map(entry => originalPost(entry.device).body.clientIntentId);
    const after = await buyerPurchaseCount(buyer1);
    let racePassed = false;
    if (winner && loser && isOutcome(winner.result) && isOutcome(loser.result)) {
      const winId = originalPost(winner.device).body.clientIntentId;
      const loseId = originalPost(loser.device).body.clientIntentId;
      const won = await purchases(winId, buyer1);
      const lost = await purchases(loseId, buyer1);
      racePassed = winId !== loseId && after - before === 1 && onePurchase(won, bothMakers) && lost.length === 0
        && winner.result.result.clientIntentId === winId && winner.result.result.sessionId === won[0].sessionId
        && loser.result.result.clientIntentId === winId && loser.result.result.sessionId === won[0].sessionId
        && loser.result.result.claimedBy === winId
        && entries.every(entry => entry.device.attempts.length === 1 && entry.device.attempts[0].forwarded);
    }
    check('deviceRace', racePassed, `distinct posted IDs ${new Set(ids).size}, new checkouts ${after - before}, claimed outcome ${!!loser}`);
    if (!racePassed || !winner || !loser || !isOutcome(winner.result)) {
      check('explicitRepeat', false, 'no verified winner and claimed device to repeat from');
    } else {
      const winId = winner.result.result.clientIntentId;
      const d = loser.device;
      const cart = await getOrCreateCart(d.store, buyer1.personId, MARKET);
      d.flow.setSelection(await startRepeatPurchase(d.store, buyer1.personId, cart, winId), d.ref);
      const prompt = await d.flow.prepareCheckout();
      const attemptCount = d.attempts.length;
      const repeated = 'binding' in prompt
        ? await d.flow.placeRequest(prompt, prompt.step === 'review' ? 'place_request' : 'send_new_request')
        : prompt;
      const post = d.attempts[attemptCount];
      const id = post?.body.clientIntentId;
      const rows = id ? await purchases(id, buyer1) : [];
      const newPurchases = (await buyerPurchaseCount(buyer1)) - after;
      check('explicitRepeat', !!id && isOutcome(repeated) && repeated.disposition === 'own' && repeated.result.clientIntentId === id
        && post.forwarded && d.attempts.length === attemptCount + 1 && !ids.includes(id)
        && post.body.repeatOf === winId && newPurchases === 1 && onePurchase(rows, bothMakers)
        && rows[0].repeatOf === winId && rows[0].sessionId === repeated.result.sessionId,
        `new checkouts ${newPurchases}, linked to the winner ${rows[0]?.repeatOf === winId}`);
    }
  }

  {
    await founder.client.dev.advanceClock(31 * 60_000);
    const shared = memoryCheckoutStore();
    const tab1 = await device(safeFetch, buyer2, shared);
    const tab2 = await device(safeFetch, buyer2, shared);
    await tab1.select([LISTINGS.brownies]);
    tab2.flow.setSelection(await getOrCreateCart(shared, buyer2.personId, MARKET), tab1.ref);
    const [p1, p2] = await Promise.all([tab1.flow.prepareCheckout(), tab2.flow.prepareCheckout()]);
    if (!('binding' in p1) || !('binding' in p2)) throw new Error('A01 expected two tabs ready for review');
    const before = await buyerPurchaseCount(buyer2);
    const results = await Promise.all([tab1.flow.placeRequest(p1), tab2.flow.placeRequest(p2)]);
    const posts = [...tab1.attempts, ...tab2.attempts];
    const id = posts[0]?.body.clientIntentId;
    const rows = id ? await purchases(id, buyer2) : [];
    const detail = id ? await tab2.client.intent(id) : null;
    const newPurchases = (await buyerPurchaseCount(buyer2)) - before;
    check('sharedTabs', tab1.attempts.length <= 1 && tab2.attempts.length <= 1
      && posts.length > 0 && posts.every(post => post.forwarded && post.body.clientIntentId === id && post.key === posts[0].key)
      && newPurchases === 1 && onePurchase(rows, [MAKERS.a]) && detail?.sessionId === rows[0].sessionId
      && results.some(isOutcome) && results.every(outcome => isOutcome(outcome)
        ? outcome.result.clientIntentId === id && outcome.result.sessionId === detail?.sessionId
        : outcome.step === 'stale'),
      `new checkouts ${newPurchases}, checkout POST attempts ${posts.length}, distinct posted IDs ${new Set(posts.map(post => post.body.clientIntentId)).size}`);
  }

  {
    await founder.client.dev.advanceClock(31 * 60_000);
    await stock(makerA, LISTINGS.brownies, 3);
    await stock(makerB, LISTINGS.ghorayeba, 3);
    const blocker = await db.connect();
    let released = false;
    async function release() {
      if (released) return;
      released = true;
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
    }
    try {
      await blocker.query('BEGIN');
      const locked = await blocker.query('SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE', [LISTINGS.ghorayeba]);
      if (locked.rowCount !== 1) throw new Error('A01 expected to lock exactly one Maker B stock row');
      const phone = await device(safeFetch, buyer1, memoryCheckoutStore());
      await phone.select([LISTINGS.brownies, LISTINGS.brownies, LISTINGS.ghorayeba]);
      const prompt = await phone.flow.prepareCheckout();
      if (!('binding' in prompt)) throw new Error('A01 expected a prepared busy-maker checkout');
      const start = performance.now();
      const placed = await phone.flow.placeRequest(prompt);
      const elapsed = Math.round(performance.now() - start);
      const post = originalPost(phone);
      const id = post.body.clientIntentId;
      const first = isOutcome(placed) ? placed.result : null;
      check('busyInline', !!first && first.clientIntentId === id && first.lookup === `/v1/checkout-intents/${id}`
        && phone.attempts.length === 1 && post.forwarded && post.responseStatus === 202 && elapsed <= 2_500
        && busyReceiptMatches(first, 'registration'), `HTTP ${post.responseStatus}, status ${first?.status}, ${elapsed} ms`);
      const other = await session('Buyer One (sandbox)');
      let seen = await other.client.intent(id);
      for (let probe = 0; probe < 20 && busyReceiptMatches(seen, 'registration'); probe++) {
        await delay(100);
        seen = await other.client.intent(id);
      }
      const before = await purchases(id, buyer1);
      check('busyLookup', !!first && seen.clientIntentId === id && seen.sessionId === first.sessionId
        && busyReceiptMatches(seen, 'processing') && onePurchase(before, [MAKERS.a], 'processing')
        && before[0].sessionId === seen.sessionId, `status ${seen.status}, pending ${seen.pendingMakers.join(', ')}`);

      const clockAtStop = (await founder.client.dev.clock()).now;
      await api.stop();
      const founder2 = await startAt(new Date(clockAtStop).toISOString());
      await release();
      let after = await other.client.intent(id);
      for (let i = 0; i < 40 && after.status === 'processing'; i++) {
        if (i > 0) await founder2.client.dev.advanceClock(15_000);
        await founder2.client.dev.drain();
        await delay(250);
        after = await other.client.intent(id);
      }
      const rows = await purchases(id, buyer1);
      const children = (await db.query<Admission>(`
        SELECT maker_id AS "makerId", status, seller_order_id AS "orderId" FROM checkout_children WHERE session_id = $1
      `, [seen.sessionId])).rows;
      check('busyRestart', seen.clientIntentId === id && busyCompletionMatches(after, seen, rows, children) && phone.attempts.length === 1,
        `status ${after.status}, orders ${after.orders.length}, admission rows ${children.length}, matching checkouts ${rows.length}`);
    } finally {
      await release();
    }
  }
}

async function main() {
  const configuredAdmin = process.env.DATABASE_URL_TEST_ADMIN;
  const admin = prepareAdminConnection(configuredAdmin, process.env);
  await preflightLoopbackPort();
  const { withOwnedSandboxDatabase } = await import('../../apps/api/src/sandbox/seed-cli');
  const { withTx } = await import('../../apps/api/src/db/pool');
  // The existing seed lifecycle reads the explicit admin URL from the environment.
  // Pin its localhost alias to the same numeric loopback used by the child transport fence.
  process.env.DATABASE_URL_TEST_ADMIN = admin;
  const { value: run } = await withOwnedSandboxDatabase(async (seedPool, _config, run) => {
    await withTx(seedPool, seedWorld);
    return run;
  }, true).finally(() => {
    if (configuredAdmin === undefined) delete process.env.DATABASE_URL_TEST_ADMIN;
    else process.env.DATABASE_URL_TEST_ADMIN = configuredAdmin;
  });
  const url = runConnection(admin, run);
  const db = new pg.Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 5_000 });
  const api = createOwnedApi(run);
  const results = new Map<Check, boolean>();
  try {
    await assertRunIdentity(db, run);
    await scenarios(db, api, (name, pass, observed) => {
      if (results.has(name)) throw new Error(`A01 repeated check ${name}`);
      results.set(name, pass);
      console.log(`${pass ? 'ok  ' : 'FAIL'} ${A01_CHECKS[name]}: ${observed}`);
    });
  } finally {
    try { await api.stop(); } finally { await db.end(); }
    const summary = summarizeChecks(results);
    for (const name of summary.missing) console.log(`FAIL missing check: ${A01_CHECKS[name as Check]}`);
    console.log(`${summary.exitCode ? 'FAIL' : 'PASS'}: ${summary.passed}/${summary.total} checks (run database ${run.dbName})`);
    process.exitCode = summary.exitCode;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const childMode = process.argv[2] === '--api-child';
  await (childMode ? runApiChild() : main()).catch(() => {
    // Startup and scenario exceptions can contain connection and authentication material.
    if (!childMode) console.error('A01 failed before completing the verified sandbox checks; see the named check output.');
    process.exitCode = 1;
  });
}
