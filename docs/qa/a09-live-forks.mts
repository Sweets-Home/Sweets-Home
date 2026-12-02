/**
 * A09 part-3 timing forks against a running sandbox API (Q3-A09).
 *
 * Each fork seeds its own fresh synthetic run database and starts the API on a loopback port with the
 * sandbox clock and the embedded job worker (the API only exposes clock controls with that worker on).
 * A fork "pauses" the response-expiry handler by holding a row lock on that job (the worker claims jobs
 * with SKIP LOCKED) and "blocks" release by holding the seller order row, as the owned-PostgreSQL tests
 * do. The sandbox clock keeps running in real time, so targets are hit within a few milliseconds; the
 * exact-millisecond variants are covered by those tests.
 *
 * Run from the repository root with the local PostgreSQL 16 sandbox and a fake-provider .env:
 *   node --import tsx docs/qa/a09-live-forks.mts
 * It refuses non-loopback URLs, prints no tokens, and uses only the fake payment provider.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import {
  addToBasket, ApiError, createApiClient, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  type ApiClient, type Order,
} from '@sah/contracts';

const ROOT = resolve(import.meta.dirname, '../..');
const PORT = 3100;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const START = '2026-12-07T15:00:00.000Z';
const MARKET = '00000000-0000-4000-8000-000000000101';
const LISTINGS = { brownies: '00000000-0000-4000-8000-000000000601', ghorayeba: '00000000-0000-4000-8000-000000000603' };

const env = Object.fromEntries(readFileSync(resolve(ROOT, '.env'), 'utf8').split(/\r?\n/)
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const baseDb = new URL(env.DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(baseDb.hostname)) throw new Error('DATABASE_URL must be local');
if (env.PAYMENT_PROVIDER !== 'fake') throw new Error('PAYMENT_PROVIDER must be fake');

const ms = (iso: string) => Date.parse(iso);
const iso = (t: number) => new Date(t).toISOString();
const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
const log = (fork: string, line: string) => console.log(`[${fork}] ${line}`);
const results: Record<string, { pass: boolean; facts: Record<string, unknown> }> = {};

function seedFresh(): string {
  const out = spawnSync('npm', ['run', 'seed', '-w', '@sah/api'], { cwd: ROOT, encoding: 'utf8', shell: true });
  const name = /sandbox (sah_test_[a-z0-9_]+)/.exec(out.stdout)?.[1];
  if (!name) throw new Error(`seed failed: ${out.stderr.slice(-400)}`);
  return name;
}

async function startApi(dbName: string): Promise<ChildProcess> {
  const url = new URL(baseDb); url.pathname = `/${dbName}`;
  const child = spawn(process.execPath, ['--env-file=../../.env', '--import', 'tsx', 'src/main-api.ts'], {
    cwd: resolve(ROOT, 'apps/api'), stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DATABASE_URL: url.toString(), SANDBOX_CLOCK_START: START, PORT: String(PORT) },
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2_000); });
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    try { if ((await fetch(`${ORIGIN}/health`)).ok) return child; } catch { /* starting */ }
    await sleep(500);
  }
  child.kill();
  throw new Error(`API did not start: ${stderr}`);
}

async function world(dbName: string) {
  const anon = createApiClient({ baseUrl: ORIGIN, getToken: () => null, fetchImpl: fetch });
  const { personas } = await anon.personas();
  const as = async (name: string) => {
    const p = personas.find((x) => x.displayName === name); if (!p) throw new Error(`no persona ${name}`);
    const s = await anon.signIn(p.id);
    return { client: createApiClient({ baseUrl: ORIGIN, getToken: () => s.token, fetchImpl: fetch }), personId: s.personId };
  };
  const buyer = await as('Buyer One (sandbox)');
  const makerA = await as('Maker A (sandbox)');
  const founder = await as('Founder A (sandbox)');
  const url = new URL(baseDb); url.pathname = `/${dbName}`;
  const db = new pg.Pool({ connectionString: url.toString(), max: 4 });
  const now = async () => ms((await founder.client.dev.clock()).now);
  /** Moves the sandbox clock so it reads `target + offset` (offset may be negative). Returns the reading after the move. */
  const moveTo = async (target: number, offset = 0) => {
    const delta = target + offset - (await now());
    if (delta >= 1) await founder.client.dev.advanceClock(delta);
    return now();
  };
  const drain = () => founder.client.dev.drain();
  const card = async () => {
    const setup = await buyer.client.setupPayment();
    if (setup.provider !== 'fake') throw new Error('provider is not fake');
    return (await buyer.client.completePayment(setup.setupId)).paymentMethodRef;
  };
  /** Reviews and places one buyer request; returns the placement promise and the seller order ids once known. */
  const place = async (ids: string[]) => {
    const ref = await card();
    const store = memoryCheckoutStore();
    let cart = await getOrCreateCart(store, buyer.personId, MARKET);
    let lines = cart.lines;
    for (const id of ids) lines = addToBasket(lines, await buyer.client.listing(id));
    cart = await replaceCartLines(store, buyer.personId, cart, lines);
    const flow = createCheckoutFlow(buyer.client, store, buyer.personId);
    flow.setSelection(cart, ref);
    const prompt = await flow.prepareCheckout();
    if (!('binding' in prompt)) throw new Error(`no review: ${prompt.step}`);
    return flow.placeRequest(prompt).then((outcome) => {
      if (outcome.step !== 'result') throw new Error(`not placed: ${outcome.step}`);
      return outcome.result;
    });
  };
  const count = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].n as number;
  const stock = async (listing: string) => (await db.query(
    'SELECT on_hand::int AS "onHand", held::int AS held, (on_hand - held)::int AS available FROM stock_items WHERE listing_id = $1', [listing])).rows[0];
  const attempts = (orderId: string) => count('SELECT count(*)::int AS n FROM payment_attempts WHERE seller_order_id = $1', [orderId]);
  const released = () => count("SELECT count(*)::int AS n FROM notifications WHERE recipient_id = $1 AND kind = 'order.request_released'", [makerA.personId]);
  const makerView = async (id: string) => {
    try { return await makerA.client.order(id); } catch (e) { if (e instanceof ApiError && e.status === 404) return 404; throw e; }
  };
  const inQueue = async (id: string) => (await makerA.client.makerQueue()).orders.some((o) => o.id === id);
  return { buyer, makerA, founder, db, now, moveTo, drain, place, stock, attempts, released, makerView, inQueue, count };
}
type World = Awaited<ReturnType<typeof world>>;

/** Places one Brownie tray, shows it is hidden 1 ms-ish before the five-minute mark, then releases it. */
async function placeAndRelease(w: World, fork: string, releaseOffsetMs = 20) {
  const placed = await w.place([LISTINGS.brownies]);
  const id = placed.orders[0].sellerOrderId;
  const held = await w.buyer.client.order(id);
  const bufferEnd = ms(held.deadlines.bufferEndsAt);
  log(fork, `placed ${held.status}, buffer ends ${held.deadlines.bufferEndsAt}`);
  const before = await w.moveTo(bufferEnd, -150);
  const hidden = { clock: iso(before), makerDetail: await w.makerView(id), inQueue: await w.inQueue(id), buyer: (await w.buyer.client.order(id)).nextActions };
  log(fork, `just before release at ${hidden.clock}: maker detail ${hidden.makerDetail === 404 ? 404 : 'VISIBLE'}, in queue ${hidden.inQueue}, buyer actions ${hidden.buyer.join('/')}`);
  await w.moveTo(bufferEnd, releaseOffsetMs);
  return { id, bufferEnd, hidden };
}

async function releaseNow(w: World) {
  const at = await w.now();
  const processed = (await w.drain()).processed;
  return { at, processed };
}

const forks: Record<string, (w: World) => Promise<boolean>> = {
  async accept_last_moment(w) {
    const F = 'accept-last-moment';
    const { id, hidden } = await placeAndRelease(w, F);
    const rel = await releaseNow(w);
    const pending = await w.makerA.client.order(id);
    const deadline = ms(pending.deadlines.responseDeadlineAt!);
    log(F, `released (drain ${rel.processed}) at ~${iso(rel.at)}: ${pending.status}, deadline ${iso(deadline)}, maker notifications ${await w.released()}`);
    const before = await w.moveTo(deadline, -120);
    const accepted = await w.makerA.client.accept(id, pending.version);
    const after = await w.now();
    log(F, `accept sent between ${iso(before)} and ${iso(after)} (deadline ${iso(deadline)}): ok`);
    await w.moveTo(deadline, 5_000);
    const processed = (await w.drain()).processed;
    const final = await w.buyer.client.order(id);
    const att = await w.attempts(id);
    log(F, `after deadline + 5 s and drain (${processed}): ${final.status}/${final.paymentStatus}, cancelReason ${final.cancelReason}, attempts ${att}`);
    results[F] = { pass: hidden.makerDetail === 404 && !hidden.inQueue && pending.status === 'maker_pending'
      && deadline - rel.at >= 30 * 60_000 - 2_000 && deadline - rel.at <= 30 * 60_000 + 2_000
      && after < deadline && final.status !== 'expired' && final.cancelReason === null,
    facts: { hidden, releasedAt: iso(rel.at), deadline: iso(deadline), acceptWindow: [iso(before), iso(after)], acceptedVersion: accepted.order.version, final: { status: final.status, paymentStatus: final.paymentStatus, attempts: att } } };
    return results[F].pass;
  },

  async closed_at_deadline_then_expiry(w) {
    const F = 'closed-at-deadline';
    const { id } = await placeAndRelease(w, F);
    await releaseNow(w);
    const pending = await w.makerA.client.order(id);
    const deadline = ms(pending.deadlines.responseDeadlineAt!);
    const pause = await w.db.connect();
    await pause.query('BEGIN');
    const paused = (await pause.query("SELECT id FROM jobs WHERE kind = 'order.response_expiry' AND payload->>'orderId' = $1 FOR UPDATE", [id])).rowCount;
    let at = 0; let stillPending: Order; const tries: Record<string, string> = {};
    try {
    at = await w.moveTo(deadline, 10);
    const view = await w.makerA.client.order(id);
    for (const verb of ['accept', 'decline'] as const) {
      try {
        if (verb === 'accept') await w.makerA.client.accept(id, view.version); else await w.makerA.client.decline(id, view.version, 'too late');
        tries[verb] = 'ACCEPTED';
      } catch (e) { tries[verb] = e instanceof ApiError ? `${e.status} ${e.code}` : String(e); }
    }
    stillPending = await w.makerA.client.order(id);
    } finally { await pause.query('ROLLBACK'); pause.release(); }
    log(F, `at ${iso(at)} (deadline ${iso(deadline)}), expiry job paused (${paused} row locked): status ${stillPending.status}, actions [${stillPending.nextActions.join(',')}], accept ${tries.accept}, decline ${tries.decline}`);
    let processed = 0; let final = await w.buyer.client.order(id);
    for (let i = 0; i < 20 && final.status !== 'expired'; i++) { processed += (await w.drain()).processed; await sleep(250); final = await w.buyer.client.order(id); }
    const s = await w.stock(LISTINGS.brownies);
    const att = await w.attempts(id);
    log(F, `expiry resumed (drained ${processed} job here): ${final.status}, ${final.cancelReason}; stock ${s.onHand}/${s.held}/${s.available}; attempts ${att}`);
    results[F] = { pass: paused === 1 && at >= deadline && tries.accept === '409 response_window_closed' && tries.decline === '409 response_window_closed'
      && stillPending.status === 'maker_pending' && stillPending.nextActions.length === 0
      && final.status === 'expired' && final.cancelReason === 'maker_response_expired'
      && s.onHand === 1 && s.held === 0 && s.available === 1 && att === 0,
    facts: { deadline: iso(deadline), tried: iso(at), tries, final: { status: final.status, cancelReason: final.cancelReason }, stock: s, attempts: att } };
    return results[F].pass;
  },

  async release_blocked_until_1506(w) {
    const F = 'release-blocked';
    const placed = await w.place([LISTINGS.brownies]);
    const id = placed.orders[0].sellerOrderId;
    const bufferEnd = ms((await w.buyer.client.order(id)).deadlines.bufferEndsAt);
    const hold = await w.db.connect();
    await hold.query('BEGIN');
    const pid = (await hold.query('SELECT pg_backend_pid() AS pid FROM seller_orders WHERE id = $1 FOR UPDATE', [id])).rows[0].pid as number;
    let at = 0; let waiting = false; let stillHidden: Order | 404 = 404;
    try {
      await w.moveTo(bufferEnd, 20);
      for (let i = 0; i < 250 && !waiting; i++) {
        waiting = (await w.count("SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%seller_orders%'", [pid])) > 0;
        if (!waiting) await sleep(20);
      }
      at = await w.moveTo(bufferEnd, 60_000);
      stillHidden = await w.makerView(id);
    } finally { await hold.query('ROLLBACK'); hold.release(); }
    const rel = { at, processed: 0 };
    let pendingView = await w.makerView(id);
    for (let i = 0; i < 20 && (pendingView === 404 || pendingView.status !== 'maker_pending'); i++) { rel.processed += (await w.drain()).processed; await sleep(250); pendingView = await w.makerView(id); }
    const pending = await w.makerA.client.order(id);
    const deadline = ms(pending.deadlines.responseDeadlineAt!);
    const notes = await w.released();
    log(F, `worker release waited on the order lock: ${waiting}; buffer ended ${iso(bufferEnd)}; release held until ${iso(at)} (maker detail ${stillHidden === 404 ? 404 : 'VISIBLE'}); drained (${rel.processed}) at ~${iso(rel.at)}: ${pending.status}, deadline ${iso(deadline)} (${((deadline - bufferEnd) / 60_000).toFixed(3)} min after buffer end), maker notifications ${notes}`);
    results[F] = { pass: waiting && stillHidden === 404 && pending.status === 'maker_pending'
      && Math.abs(deadline - (rel.at + 30 * 60_000)) <= 2_000 && deadline - bufferEnd >= 31 * 60_000 && notes === 1,
    facts: { bufferEnd: iso(bufferEnd), heldUntil: iso(at), releasedAt: iso(rel.at), deadline: iso(deadline), makerNotifications: notes } };
    return results[F].pass;
  },

  async cancel_races_release(w) {
    const F = 'cancel-races-release';
    const placed = await w.place([LISTINGS.brownies]);
    const id = placed.orders[0].sellerOrderId;
    const held = await w.buyer.client.order(id);
    const at = await w.moveTo(ms(held.deadlines.bufferEndsAt), 5);
    const [cancel, drain] = await Promise.allSettled([w.buyer.client.cancel(id, held.version), w.drain()]);
    const first = cancel.status === 'fulfilled' ? `canceled ${cancel.value.status}` : `refused ${cancel.reason instanceof ApiError ? `${cancel.reason.status} ${cancel.reason.code}` : String(cancel.reason)}`;
    let order = await w.buyer.client.order(id);
    let path = 'cancel won the lock';
    if (order.status !== 'canceled') { path = `release won (${order.status}); buyer canceled again`; order = await w.buyer.client.cancel(id, order.version); }
    await w.drain();
    const final = await w.buyer.client.order(id);
    const s = await w.stock(LISTINGS.brownies);
    const att = await w.attempts(id);
    const makerSaw = await w.released();
    log(F, `cancel and release raced at ${iso(at)}: cancel ${first}, drain ${drain.status}; ${path}; final ${final.status} (${final.cancelReason}); stock ${s.onHand}/${s.held}/${s.available}; attempts ${att}; maker release notifications ${makerSaw}`);
    results[F] = { pass: final.status === 'canceled' && s.available === 1 && s.held === 0 && att === 0
      && (path === 'cancel won the lock' ? makerSaw === 0 : makerSaw === 1),
    facts: { racedAt: iso(at), cancel: first, path, final: { status: final.status, cancelReason: final.cancelReason }, stock: s, attempts: att, makerReleaseNotifications: makerSaw } };
    return results[F].pass;
  },

  async multi_maker_lock_timing(w) {
    const F = 'multi-maker-lock';
    const blocker = await w.db.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE', [LISTINGS.ghorayeba]);
    const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    let placing: Promise<unknown> | undefined;
    let waited = false; let aCommitted = false; let moved = 0;
    try {
      placing = w.place([LISTINGS.brownies, LISTINGS.ghorayeba]);
      placing.catch(() => undefined);
      for (let i = 0; i < 300 && !(waited && aCommitted); i++) {
        waited ||= (await w.count('SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])) > 0;
        aCommitted ||= (await w.count("SELECT count(*)::int AS n FROM seller_orders so JOIN makers m ON m.id = so.maker_id JOIN persons p ON p.id = m.person_id WHERE p.id = $1", [w.makerA.personId])) > 0;
        if (!(waited && aCommitted)) await sleep(20);
      }
      if (waited && aCommitted) { const t0 = await w.now(); moved = (await w.moveTo(t0, 40_000)) - t0; }
    } finally {
      await blocker.query('ROLLBACK'); blocker.release();
    }
    await placing;
    for (let i = 0; i < 20 && (await w.count('SELECT count(*)::int AS n FROM seller_orders')) < 2; i++) { await w.drain(); await sleep(250); }
    const rows = (await w.db.query('SELECT p.display_name AS maker, so.buffer_ends_at AS "end" FROM seller_orders so JOIN makers m ON m.id = so.maker_id JOIN persons p ON p.id = m.person_id ORDER BY so.buffer_ends_at')).rows as { maker: string; end: Date }[];
    const gap = rows.length === 2 ? rows[1].end.getTime() - rows[0].end.getTime() : NaN;
    log(F, `B's stock lock waited: ${waited}; A committed first: ${aCommitted}; clock moved ${moved} ms during the wait; buffer ends ${rows.map((r) => `${r.maker} ${r.end.toISOString()}`).join(', ')}; gap ${gap} ms`);
    results[F] = { pass: waited && aCommitted && rows.length === 2 && gap >= 40_000 && gap <= 41_000,
      facts: { waited, aCommittedFirst: aCommitted, clockMovedMs: moved, bufferEnds: rows.map((r) => [r.maker, r.end.toISOString()]), gapMs: gap } };
    return results[F].pass;
  },
};

const only = process.argv.slice(2);
for (const [name, run] of Object.entries(forks)) {
  if (only.length && !only.includes(name)) continue;
  const dbName = seedFresh();
  const api = await startApi(dbName);
  let w: World | undefined;
  try {
    w = await world(dbName);
    const ok = await run(w);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (run database ${dbName})`);
  } catch (e) {
    console.log(`ERROR ${name}: ${e instanceof Error ? e.message : String(e)}`);
    results[name] = { pass: false, facts: { error: String(e) } };
  } finally {
    await w?.db.end();
    api.kill();
    await sleep(1_000);
  }
}
console.log(JSON.stringify(results, null, 2));
