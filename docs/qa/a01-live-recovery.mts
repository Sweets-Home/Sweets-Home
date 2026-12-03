/**
 * A01 recovery and race forks against a running sandbox API (Q3-A01).
 *
 * Seeds a fresh synthetic run database, starts the API on http://127.0.0.1:3100 with the sandbox clock, and
 * drives the shared client checkout code (`@sah/contracts`, the same code the mobile and web apps use):
 *   1. reply lost after the server registered the purchase, then lookup from another device and recovery;
 *   2. 401 before the server registered it, then lookup (nothing yet) and a resend under the same ID;
 *   3. another buyer cannot read the purchase;
 *   4. the same purchase ID with a different body is refused;
 *   5. two devices with independent IDs and storage send the same basket at once: one purchase, the other claimed,
 *      then an explicit "Send a new request" makes exactly one more;
 *   6. two tabs sharing storage send at once: one purchase;
 *   7. a busy maker: with Maker B's stock row locked, the request answers within the inline budget with A admitted
 *      and B pending; another device sees it processing; the API is stopped while B waits and restarted (sandbox
 *      clock carried over), the lock is released, and the backstop admits B exactly once.
 *
 *   node --import tsx docs/qa/a01-live-recovery.mts
 *
 * Safety: only http://127.0.0.1:3100 with no path, redirects refused on every request, the API must report a
 * sandbox and answer the fake-provider dev clock (Founder A) before anything is written. Synthetic personas and the
 * fake payment provider only; tokens are never printed.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import {
  addToBasket, ApiError, createApiClient, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  startRepeatPurchase, type CheckoutOutcome, type CheckoutStep, type Offer, type PendingCheckoutStore,
} from '@sah/contracts';
import { basketDigest } from '@sah/domain';

const ROOT = resolve(import.meta.dirname, '../..');
const ORIGIN = 'http://127.0.0.1:3100';
const START = '2026-12-07T15:00:00.000Z';
const MARKET = '00000000-0000-4000-8000-000000000101';
const L = { brownies: '00000000-0000-4000-8000-000000000601', ghorayeba: '00000000-0000-4000-8000-000000000603' };

const env = Object.fromEntries(readFileSync(resolve(ROOT, '.env'), 'utf8').split(/\r?\n/)
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const baseDb = new URL(env.DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(baseDb.hostname)) throw new Error('DATABASE_URL must be local');
if (env.PAYMENT_PROVIDER !== 'fake') throw new Error('PAYMENT_PROVIDER must be fake');
{ const u = new URL(ORIGIN); if (u.origin !== ORIGIN || u.protocol !== 'http:' || u.hostname !== '127.0.0.1') throw new Error('loopback origin only'); }

const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
const results: { check: string; pass: boolean; observed: string }[] = [];
const check = (name: string, pass: boolean, observed: string) => { results.push({ check: name, pass, observed }); console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}: ${observed}`); };

/** fetch that never follows a redirect and only talks to ORIGIN. */
const safeFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin !== ORIGIN) throw new Error(`refusing non-loopback request to ${url.origin}`);
  return fetch(input, { ...init, redirect: 'error' });
};

function seedFresh(): string {
  const out = spawnSync('npm', ['run', 'seed', '-w', '@sah/api'], { cwd: ROOT, encoding: 'utf8', shell: true });
  const name = /sandbox (sah_test_[a-z0-9_]+)/.exec(out.stdout)?.[1];
  if (!name) throw new Error(`seed failed: ${out.stderr.slice(-400)}`);
  return name;
}

async function startApi(dbName: string, clockStart = START): Promise<ChildProcess> {
  const url = new URL(baseDb); url.pathname = `/${dbName}`;
  const child = spawn(process.execPath, ['--env-file=../../.env', '--import', 'tsx', 'src/main-api.ts'], {
    cwd: resolve(ROOT, 'apps/api'), stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DATABASE_URL: url.toString(), SANDBOX_CLOCK_START: clockStart, PORT: '3100' },
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2_000); });
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    try { if ((await safeFetch(`${ORIGIN}/health`)).ok) return child; } catch { /* starting */ }
    await sleep(500);
  }
  child.kill();
  throw new Error(`API did not start: ${stderr}`);
}

const anon = createApiClient({ baseUrl: ORIGIN, getToken: () => null, fetchImpl: safeFetch });
async function session(name: string) {
  const { personas } = await anon.personas();
  const p = personas.find((x) => x.displayName === name); if (!p) throw new Error(`no persona ${name}`);
  const s = await anon.signIn(p.id);
  return { token: s.token, personId: s.personId, client: createApiClient({ baseUrl: ORIGIN, getToken: () => s.token, fetchImpl: safeFetch }) };
}

/** Confirms this is the fake-provider sandbox before any write: health says sandbox and Founder A can read the dev clock. */
async function sandboxProbe() {
  if ((await anon.health()).environment !== 'sandbox') throw new Error('not a sandbox API');
  const founder = await session('Founder A (sandbox)');
  await founder.client.dev.clock();
  return founder;
}

/** A buyer "device": its own client (with an optional fault on POST /v1/checkouts), storage and flow. */
async function device(buyer: { personId: string; token: string }, store: PendingCheckoutStore, fault?: 'drop_reply' | 'unauthorized_before') {
  let armed = fault;
  const seen: { clientIntentId?: string; body?: Record<string, unknown> } = {};
  const faultyFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === '/v1/checkouts' && init?.method === 'POST') {
      seen.body = JSON.parse(String(init.body)); seen.clientIntentId = seen.body?.clientIntentId as string;
      if (armed === 'unauthorized_before') { armed = undefined; return new Response(JSON.stringify({ error: { code: 'unauthorized', messageKey: 'errors.unauthorized' } }), { status: 401, headers: { 'content-type': 'application/json' } }); }
      if (armed === 'drop_reply') { armed = undefined; await safeFetch(input, init); throw new TypeError('network connection lost (reply dropped)'); }
    }
    return safeFetch(input, init);
  };
  const client = createApiClient({ baseUrl: ORIGIN, getToken: () => buyer.token, fetchImpl: faultyFetch });
  const setup = await client.setupPayment();
  if (setup.provider !== 'fake') throw new Error('provider is not fake');
  const ref = (await client.completePayment(setup.setupId)).paymentMethodRef;
  const flow = createCheckoutFlow(client, store, buyer.personId);
  const select = async (ids: string[]) => {
    let cart = await getOrCreateCart(store, buyer.personId, MARKET);
    let lines = cart.lines;
    for (const id of ids) lines = addToBasket(lines, await client.listing(id));
    cart = await replaceCartLines(store, buyer.personId, cart, lines);
    flow.setSelection(cart, ref);
  };
  return { client, flow, select, seen, store, ref };
}

const isOutcome = (x: CheckoutStep | CheckoutOutcome): x is CheckoutOutcome => x.step === 'result';
async function reviewAndPlace(d: Awaited<ReturnType<typeof device>>) {
  const prompt = await d.flow.prepareCheckout();
  if (!('binding' in prompt)) return { prompt, placed: null as CheckoutStep | CheckoutOutcome | null, error: null as unknown };
  try { return { prompt, placed: await d.flow.placeRequest(prompt), error: null }; }
  catch (error) { return { prompt, placed: null, error }; }
}

async function main() {
  const dbName = seedFresh();
  let api = await startApi(dbName);
  const url = new URL(baseDb); url.pathname = `/${dbName}`;
  const db = new pg.Pool({ connectionString: url.toString(), max: 3 });
  const count = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0].n as number;
  const sessionsFor = (intent: string) => count('SELECT count(*)::int AS n FROM checkout_sessions WHERE client_intent_id = $1', [intent]);
  const ordersFor = (intent: string) => count('SELECT count(*)::int AS n FROM seller_orders so JOIN checkout_sessions cs ON cs.id = so.session_id WHERE cs.client_intent_id = $1', [intent]);
  try {
    const founder = await sandboxProbe();
    const makerA = await session('Maker A (sandbox)');
    const makerB = await session('Maker B (sandbox)');
    for (const [who, id] of [[makerA, L.brownies], [makerB, L.ghorayeba]] as const) {
      await safeFetch(`${ORIGIN}/v1/listings/${id}/stock`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${who.token}`, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ quantity: 5, reason: 'A01 run' }) });
    }
    const buyer1 = await session('Buyer One (sandbox)');
    const buyer2 = await session('Buyer Two (sandbox)');

    console.log('\n== 1. Reply lost after registration ==');
    {
      const phone = await device(buyer1, memoryCheckoutStore(), 'drop_reply');
      await phone.select([L.brownies]);
      const r = await reviewAndPlace(phone);
      const id = phone.seen.clientIntentId!;
      const afterLoss = { sessions: await sessionsFor(id), orders: await ordersFor(id) };
      // Another device of the same buyer, with empty storage, signed in separately.
      const web = await session('Buyer One (sandbox)');
      const list = await web.client.intents();
      const listed = list.intents.find((x) => x.clientIntentId === id);
      const detail = await web.client.intent(id);
      const recovered = await phone.flow.recoverCheckout();
      const after = { sessions: await sessionsFor(id), orders: await ordersFor(id) };
      check('reply lost: the phone sees no result yet', !r.placed || !isOutcome(r.placed), `placeRequest → ${r.error ? (r.error instanceof Error ? r.error.message : String(r.error)) : r.placed?.step}`);
      check('reply lost: the server registered it once', afterLoss.sessions === 1 && afterLoss.orders === 1, `sessions ${afterLoss.sessions}, orders ${afterLoss.orders}`);
      check('another device finds it in history and by ID before any resend', !!listed && detail.clientIntentId === id && detail.orders.length === 1, `history ${listed ? listed.status : 'missing'}, detail ${detail.status} with ${detail.orders.length} order(s)`);
      check('the phone recovers the same purchase without a second one', !!recovered && recovered.result.clientIntentId === id && after.sessions === 1 && after.orders === 1,
        `recovered ${recovered ? `${recovered.result.clientIntentId === id ? 'same ID' : 'DIFFERENT ID'}, alreadySent ${recovered.alreadySent}` : 'nothing'}; sessions ${after.sessions}, orders ${after.orders}`);
      const other = await buyer2.client.intent(id).then(() => 200, (e) => (e instanceof ApiError ? e.status : 0));
      check('another buyer cannot read it', other === 404, `Buyer Two → ${other}`);
    }

    console.log('\n== 2. 401 before registration ==');
    {
      const phone = await device(buyer1, memoryCheckoutStore(), 'unauthorized_before');
      await phone.select([L.ghorayeba]);
      const r = await reviewAndPlace(phone);
      const id = phone.seen.clientIntentId!;
      const lookup = await buyer1.client.intent(id).then(() => 200, (e) => (e instanceof ApiError ? e.status : 0));
      const before = await sessionsFor(id);
      const recovered = await phone.flow.recoverCheckout();
      const after = { sessions: await sessionsFor(id), orders: await ordersFor(id) };
      check('401 before commit: nothing registered and lookup finds nothing', before === 0 && lookup === 404, `placeRequest → ${r.error instanceof ApiError ? `${r.error.status} ${r.error.code}` : r.placed?.step}; lookup ${lookup}; sessions ${before}`);
      check('after signing in again the same ID is sent once', !!recovered && recovered.result.clientIntentId === id && after.sessions === 1 && after.orders === 1,
        `recovered ${recovered ? (recovered.result.clientIntentId === id ? 'same ID' : 'DIFFERENT ID') : 'nothing'}; sessions ${after.sessions}, orders ${after.orders}`);
    }

    console.log('\n== 3. Same ID, different body ==');
    {
      const phone = await device(buyer2, memoryCheckoutStore());
      await phone.select([L.brownies, L.ghorayeba]);
      const r = await reviewAndPlace(phone);
      const body = phone.seen.body!;
      // Same purchase ID, only the first maker's offer, with that smaller basket's own correct digest.
      const firstOffer = ('binding' in r.prompt ? r.prompt.offers : []).slice(0, 1) as Offer[];
      const changed = { ...body, offers: (body.offers as unknown[]).slice(0, 1), basketDigest: basketDigest(firstOffer) };
      const res = await safeFetch(`${ORIGIN}/v1/checkouts`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${buyer2.token}`, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify(changed) });
      const err = (await res.json()).error ?? {};
      const id = body.clientIntentId as string;
      check('same ID with different contents is refused with no write', res.status === 409 && err.code === 'intent_body_changed' && (await sessionsFor(id)) === 1 && (await ordersFor(id)) === 2,
        `first ${r.placed && isOutcome(r.placed) ? `${r.placed.result.orders.length} orders` : 'no result'}; changed body → ${res.status} ${err.code} differs ${JSON.stringify(err.differs)}`);
    }

    console.log('\n== 4. Two devices, independent IDs, same basket at once ==');
    {
      await founder.client.dev.advanceClock(31 * 60_000); // past earlier claims of these buyers
      const phone = await device(buyer1, memoryCheckoutStore());
      const web = await device(buyer1, memoryCheckoutStore());
      await phone.select([L.brownies, L.ghorayeba]);
      await web.select([L.ghorayeba, L.brownies]); // lines reversed
      const [p1, p2] = await Promise.all([phone.flow.prepareCheckout(), web.flow.prepareCheckout()]);
      if (!('binding' in p1) || !('binding' in p2)) throw new Error(`no review: ${p1.step}/${p2.step}`);
      const [a, b] = await Promise.all([phone.flow.placeRequest(p1), web.flow.placeRequest(p2)]);
      const ids = [phone.seen.clientIntentId!, web.seen.clientIntentId!];
      const sessions = (await sessionsFor(ids[0])) + (await sessionsFor(ids[1]));
      const orders = (await ordersFor(ids[0])) + (await ordersFor(ids[1]));
      const dispositions = [a, b].map((x) => (isOutcome(x) ? `${x.disposition}${x.result.claimedBy ? ' (claimedBy)' : ''}` : x.step));
      check('one purchase wins; the other is answered with it', ids[0] !== ids[1] && orders === 2 && dispositions.filter((d) => d.startsWith('claimed')).length === 1,
        `IDs distinct ${ids[0] !== ids[1]}; sessions ${sessions}, orders ${orders}; outcomes ${dispositions.join(' / ')}`);
      const loser = [a, b].find((x) => isOutcome(x) && x.disposition === 'claimed') as CheckoutOutcome | undefined;
      const loserDevice = loser === a ? phone : web;
      if (loser) {
        // What the app's "Send a new request" does (M2-FIX): link the saved basket to the earlier purchase, then review again.
        const cart = await getOrCreateCart(loserDevice.store, buyer1.personId, MARKET);
        const next = await startRepeatPurchase(loserDevice.store, buyer1.personId, cart, loser.result.clientIntentId);
        loserDevice.flow.setSelection(next, loserDevice.ref);
        const prompt = await loserDevice.flow.prepareCheckout();
        const before = await count('SELECT count(*)::int AS n FROM seller_orders');
        const repeat = 'binding' in prompt ? await loserDevice.flow.placeRequest(prompt, prompt.step === 'review' ? 'place_request' : 'send_new_request') : prompt;
        const afterOrders = await count('SELECT count(*)::int AS n FROM seller_orders');
        const repeatOf = (await db.query('SELECT count(*)::int AS n FROM checkout_sessions WHERE repeat_of_session_id IS NOT NULL')).rows[0].n;
        check('an explicit "Send a new request" makes exactly one more purchase, linked with repeatOf', isOutcome(repeat) && afterOrders - before === 2 && repeatOf === 1,
          `prompt ${prompt.step}; result ${isOutcome(repeat) ? repeat.disposition : repeat.step}; new orders ${afterOrders - before}; repeatOf links ${repeatOf}`);
      }
    }

    console.log('\n== 5. Two tabs sharing storage, same basket at once ==');
    {
      await founder.client.dev.advanceClock(31 * 60_000);
      const shared = memoryCheckoutStore();
      const tab1 = await device(buyer2, shared);
      const tab2 = await device(buyer2, shared);
      await tab1.select([L.brownies]);
      tab2.flow.setSelection(await getOrCreateCart(shared, buyer2.personId, MARKET), (await tab2.client.completePayment((await tab2.client.setupPayment()).setupId)).paymentMethodRef);
      const [p1, p2] = await Promise.all([tab1.flow.prepareCheckout(), tab2.flow.prepareCheckout()]);
      const before = await count('SELECT count(*)::int AS n FROM seller_orders');
      const settled = await Promise.allSettled([
        'binding' in p1 ? tab1.flow.placeRequest(p1) : Promise.resolve(p1),
        'binding' in p2 ? tab2.flow.placeRequest(p2) : Promise.resolve(p2),
      ]);
      const after = await count('SELECT count(*)::int AS n FROM seller_orders');
      const ids = new Set([tab1.seen.clientIntentId, tab2.seen.clientIntentId].filter(Boolean));
      check('two tabs sharing storage make one purchase', after - before === 1 && ids.size === 1,
        `new orders ${after - before}; purchase IDs sent ${ids.size}; outcomes ${settled.map((s) => (s.status === 'fulfilled' ? (isOutcome(s.value) ? s.value.disposition : s.value.step) : (s.reason instanceof Error ? s.reason.message : String(s.reason)))).join(' / ')}`);
    }

    console.log('\n== 6. Busy maker, API stopped and restarted while it waits ==');
    {
      await founder.client.dev.advanceClock(31 * 60_000);
      const topUp = await safeFetch(`${ORIGIN}/v1/listings/${L.ghorayeba}/stock`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${makerB.token}`, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ quantity: 3, reason: 'A01 busy-maker case' }) });
      console.log(`Ghorayeba stock top-up ${topUp.status}; available ${(await makerB.client.listing(L.ghorayeba)).available}`);
      const topUpA = await safeFetch(`${ORIGIN}/v1/listings/${L.brownies}/stock`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${makerA.token}`, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ quantity: 3, reason: 'A01 busy-maker case' }) });
      console.log(`Brownie stock top-up ${topUpA.status}; available ${(await makerA.client.listing(L.brownies)).available}`);
      const blocker = await db.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE', [L.ghorayeba]);
      let released = false;
      const release = async () => { if (!released) { released = true; await blocker.query('ROLLBACK').catch(() => undefined); blocker.release(); } };
      try {
        const phone = await device(buyer1, memoryCheckoutStore());
        await phone.select([L.brownies, L.brownies, L.ghorayeba]); // two trays + one box: not an earlier basket
        const prompt = await phone.flow.prepareCheckout();
        if (!('binding' in prompt)) throw new Error(`no review: ${prompt.step}`);
        const t0 = Date.now();
        const placed = await phone.flow.placeRequest(prompt);
        const elapsed = Date.now() - t0;
        const id = phone.seen.clientIntentId!;
        const first = isOutcome(placed) ? placed.result : null;
        check('a busy maker gets a processing answer within the inline budget',
          !!first && elapsed <= 2_500 && first.status === 'processing' && first.pendingMakers.length >= 1,
          `answered in ${elapsed} ms: status ${first?.status}, orders ${first?.orders.length}, pending makers ${first?.pendingMakers.length}`);
        const other = await session('Buyer One (sandbox)');
        const seen = await other.client.intent(id);
        check('another device sees it processing with the pending maker', seen.status === 'processing' && seen.pendingMakers.length === 1, `status ${seen.status}, pending ${seen.pendingMakers.length}`);
        const clockAtStop = (await founder.client.dev.clock()).now;
        api.kill();
        for (let i = 0; i < 40 && api.exitCode === null && api.signalCode === null; i++) await sleep(250);
        const down = await safeFetch(`${ORIGIN}/health`).then(() => 'up', () => 'down');
        api = await startApi(dbName, new Date(Date.parse(clockAtStop)).toISOString());
        await release();
        const founder2 = await session('Founder A (sandbox)');
        let after = await other.client.intent(id);
        for (let i = 0; i < 40 && after.pendingMakers.length; i++) {
          if (i > 0) await founder2.client.dev.advanceClock(15_000); // small steps past the 30 s backoff, well inside the 15 min offer
          await founder2.client.dev.drain();
          await sleep(250);
          after = await other.client.intent(id);
        }
        const orders = await ordersFor(id);
        const perMaker = (await db.query('SELECT so.maker_id, count(*)::int AS n FROM seller_orders so JOIN checkout_sessions cs ON cs.id = so.session_id WHERE cs.client_intent_id = $1 GROUP BY so.maker_id', [id])).rows;
        check('after the API restart and the lock release, the backstop admits the waiting maker exactly once',
          down === 'down' && after.pendingMakers.length === 0 && orders === 2 && perMaker.every((r) => r.n === 1) && (await sessionsFor(id)) === 1,
          `API was ${down} after stop; final status ${after.status}, pending ${after.pendingMakers.length}, orders ${orders} (${perMaker.map((r) => r.n).join('+')}), rejected ${JSON.stringify(after.rejected.map((r) => [r.makerId === '00000000-0000-4000-8000-000000000501' ? 'A' : 'B', r.code]))}, sessions ${await sessionsFor(id)}`);
      } finally { await release(); }
    }
  } finally {
    await db.end();
    api.kill();
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${failed ? 'FAIL' : 'PASS'}: ${results.length - failed}/${results.length} checks (run database ${dbName})`);
}

await main();
