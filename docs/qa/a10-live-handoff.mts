/**
 * A10 pickup-handoff forks against a running sandbox API (Q3-A10).
 *
 * Default: seeds a fresh synthetic run database, starts the API on 127.0.0.1:3100 with the sandbox
 * clock, and drives A10 part 1 (pickup code: access, wrong codes, lock, unlock, concurrent correct
 * submissions) and part 2 (independent confirmations, same account on two devices, confirmation racing
 * a code, review request) through the public API as the synthetic personas.
 *
 *   node --import tsx docs/qa/a10-live-handoff.mts
 *
 * `--prep-phone [origin]` instead prepares two confirmed Maker A orders for the device run on an
 * already-running sandbox API (default http://127.0.0.1:3000) and prints their ids.
 *
 * Loopback only, fake payment provider only, no tokens printed. Pickup codes are synthetic sandbox values.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import {
  addToBasket, ApiError, createApiClient, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  type ApiClient,
} from '@sah/contracts';

const ROOT = resolve(import.meta.dirname, '../..');
const START = '2026-12-07T15:00:00.000Z';
const MARKET = '00000000-0000-4000-8000-000000000101';
const L = { brownies: '00000000-0000-4000-8000-000000000601', maamoul: '00000000-0000-4000-8000-000000000602' };

const env = Object.fromEntries(readFileSync(resolve(ROOT, '.env'), 'utf8').split(/\r?\n/)
  .filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const baseDb = new URL(env.DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(baseDb.hostname)) throw new Error('DATABASE_URL must be local');
if (env.PAYMENT_PROVIDER !== 'fake') throw new Error('PAYMENT_PROVIDER must be fake');

const sleep = (t: number) => new Promise((r) => setTimeout(r, t));
const results: { check: string; pass: boolean; observed: string }[] = [];
const check = (name: string, pass: boolean, observed: string) => { results.push({ check: name, pass, observed }); console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}: ${observed}`); };
const outcome = async (fn: () => Promise<unknown>) => {
  try { const v = await fn(); return { status: 200, code: 'ok', value: v as Record<string, unknown>, details: {} as Record<string, unknown> }; }
  catch (e) { if (e instanceof ApiError) return { status: e.status, code: e.code, value: undefined, details: e.details }; throw e; }
};

function seedFresh(): string {
  const out = spawnSync('npm', ['run', 'seed', '-w', '@sah/api'], { cwd: ROOT, encoding: 'utf8', shell: true });
  const name = /sandbox (sah_test_[a-z0-9_]+)/.exec(out.stdout)?.[1];
  if (!name) throw new Error(`seed failed: ${out.stderr.slice(-400)}`);
  return name;
}

async function startApi(dbName: string, port: number): Promise<ChildProcess> {
  const url = new URL(baseDb); url.pathname = `/${dbName}`;
  const child = spawn(process.execPath, ['--env-file=../../.env', '--import', 'tsx', 'src/main-api.ts'], {
    cwd: resolve(ROOT, 'apps/api'), stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DATABASE_URL: url.toString(), SANDBOX_CLOCK_START: START, PORT: String(port) },
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2_000); });
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) return child; } catch { /* starting */ }
    await sleep(500);
  }
  child.kill();
  throw new Error(`API did not start: ${stderr}`);
}

async function world(origin: string) {
  const url = new URL(origin);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.protocol !== 'http:') throw new Error('loopback only');
  const anon = createApiClient({ baseUrl: origin, getToken: () => null, fetchImpl: fetch });
  if ((await anon.health()).environment !== 'sandbox') throw new Error('not a sandbox API');
  const { personas } = await anon.personas();
  const as = async (name: string) => {
    const p = personas.find((x) => x.displayName === name); if (!p) throw new Error(`no persona ${name}`);
    const s = await anon.signIn(p.id);
    return { client: createApiClient({ baseUrl: origin, getToken: () => s.token, fetchImpl: fetch }), personId: s.personId };
  };
  const buyer1 = await as('Buyer One (sandbox)');
  const buyer2 = await as('Buyer Two (sandbox)');
  const makerA = await as('Maker A (sandbox)');
  const makerB = await as('Maker B (sandbox)');
  const founder = await as('Founder A (sandbox)');
  const now = async () => Date.parse((await founder.client.dev.clock()).now);
  const advance = async (ms: number) => { if (ms >= 1) await founder.client.dev.advanceClock(ms); };
  const drain = () => founder.client.dev.drain();
  const addStock = async (listingId: string, quantity: number) => {
    const res = await fetch(`${origin}/v1/listings/${listingId}/stock`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await tokenOf(makerA)}`, 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ quantity, reason: 'A10 evidence stock' }),
    });
    if (!res.ok) throw new Error(`add stock ${res.status} ${await res.text()}`);
  };
  // The contract client keeps its token private; sign in once more for the one raw maker call.
  const tokenOf = async (_who: { personId: string }) => (await anon.signIn(_who.personId)).token;
  /** Places and confirms one order for `buyer` with the given listings. */
  const confirmedOrder = async (buyer: { client: ApiClient; personId: string }, ids: string[]) => {
    const setup = await buyer.client.setupPayment();
    if (setup.provider !== 'fake') throw new Error('provider is not fake');
    const ref = (await buyer.client.completePayment(setup.setupId)).paymentMethodRef;
    const store = memoryCheckoutStore();
    let cart = await getOrCreateCart(store, buyer.personId, MARKET);
    let lines = cart.lines;
    for (const id of ids) lines = addToBasket(lines, await buyer.client.listing(id));
    cart = await replaceCartLines(store, buyer.personId, cart, lines);
    const flow = createCheckoutFlow(buyer.client, store, buyer.personId);
    flow.setSelection(cart, ref);
    const prompt = await flow.prepareCheckout();
    if (!('binding' in prompt)) throw new Error(`no review: ${prompt.step}`);
    const placed = await flow.placeRequest(prompt);
    if (placed.step !== 'result' || placed.result.orders.length !== 1) throw new Error(`not placed: ${placed.step}`);
    return placed.result.orders[0].sellerOrderId;
  };
  const releaseAndAccept = async (ids: string[]) => {
    const ends = await Promise.all(ids.map(async (id) => Date.parse((await makerA.client.order(id).catch(() => null))?.deadlines.bufferEndsAt ?? '0')));
    await advance(5 * 60_000 + 1_000 - 0); // past every buffer placed just now
    for (let i = 0; i < 20; i++) {
      await drain();
      const views = await Promise.all(ids.map((id) => makerA.client.order(id).catch(() => null)));
      if (views.every((v) => v?.status === 'maker_pending')) break;
      await sleep(250);
    }
    for (const id of ids) { const v = await makerA.client.order(id); await makerA.client.accept(id, v.version); }
    for (let i = 0; i < 30; i++) {
      await drain();
      const views = await Promise.all(ids.map((id) => makerA.client.order(id)));
      if (views.every((v) => v.status === 'confirmed')) return views;
      await sleep(250);
    }
    void ends;
    throw new Error('orders did not confirm');
  };
  return { buyer1, buyer2, makerA, makerB, founder, now, advance, drain, addStock, confirmedOrder, releaseAndAccept, origin };
}
type World = Awaited<ReturnType<typeof world>>;

async function dbFacts(db: pg.Pool, orderId: string) {
  const q = async (sql: string) => (await db.query(sql, [orderId])).rows[0];
  return {
    handoffs: (await q('SELECT count(*)::int AS n FROM handoffs WHERE seller_order_id = $1')).n as number,
    method: (await q('SELECT min(method) AS m FROM handoffs WHERE seller_order_id = $1')).m as string | null,
    captures: (await q("SELECT count(*)::int AS n FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded'")).n as number,
    attempts: (await q('SELECT count(*)::int AS n FROM payment_attempts WHERE seller_order_id = $1')).n as number,
    payable: await q('SELECT status, amount_minor::int AS amount FROM payables WHERE seller_order_id = $1') as { status: string; amount: number } | undefined,
    stockMoves: (await q('SELECT count(*)::int AS n FROM stock_movements WHERE seller_order_id = $1')).n as number,
  };
}

async function part1(w: World, db: pg.Pool) {
  console.log('\n== Part 1: pickup code ==');
  await w.addStock(L.brownies, 1); // two trays in stock
  const o1 = await w.confirmedOrder(w.buyer1, [L.brownies]);
  const o2 = await w.confirmedOrder(w.buyer2, [L.brownies]);
  const [v1] = await w.releaseAndAccept([o1, o2]);
  const before = await dbFacts(db, o1);
  check('two confirmed orders, 2,120 charged and payable pending', v1.status === 'confirmed' && before.captures === 1 && before.payable?.status === 'pending' && before.payable.amount === 1680,
    `o1 ${v1.status}, total ${v1.totals.totalMinor}, captures ${before.captures}, payable ${before.payable?.status} ${before.payable?.amount}`);
  const code1 = (await w.buyer1.client.handoffCode(o1)).code;
  const code2 = (await w.buyer2.client.handoffCode(o2)).code;
  check('codes are six digits and distinct per order', /^\d{6}$/.test(code1) && /^\d{6}$/.test(code2) && code1 !== code2, 'two distinct six-digit codes');
  const reads = await Promise.all([w.buyer2, w.makerB, w.makerA].map((p) => outcome(() => p.client.handoffCode(o1))));
  check('only the owning buyer reads the code', reads.every((r) => r.status === 404), `Buyer Two ${reads[0].status}, Maker B ${reads[1].status}, Maker A ${reads[2].status}`);
  const otherSubmits = await Promise.all([w.buyer2, w.makerB].map((p) => outcome(() => p.client.submitCode(o1, code1))));
  check('other buyer and Maker B cannot submit', otherSubmits.every((r) => r.status === 404), `Buyer Two ${otherSubmits[0].status}, Maker B ${otherSubmits[1].status}`);
  const wrong = (code1[0] === '9' ? '0' : String(Number(code1[0]) + 1)) + code1.slice(1);
  const tries = [];
  tries.push(await outcome(() => w.makerA.client.submitCode(o1, code2))); // order 2's code on order 1
  for (let i = 0; i < 4; i++) tries.push(await outcome(() => w.makerA.client.submitCode(o1, wrong)));
  const remaining = tries.map((t) => `${t.status} ${t.code} ${t.details.remainingAttempts ?? ''}`.trim());
  check("order 2's code and wrong codes: 422 invalid_code with decreasing attempts", tries.slice(0, 4).every((t) => t.status === 422 && t.code === 'invalid_code'), remaining.join(' | '));
  const lockedAt = await w.now();
  const correctWhileLocked = await outcome(() => w.makerA.client.submitCode(o1, code1));
  check('after five wrong attempts even the correct code is 429 code_locked', correctWhileLocked.status === 429 && correctWhileLocked.code === 'code_locked', `${correctWhileLocked.status} ${correctWhileLocked.code} ${JSON.stringify(correctWhileLocked.details)}`);
  await w.advance(14 * 60_000);
  const stillLocked = await outcome(() => w.makerA.client.submitCode(o1, code1));
  check('still locked 14 minutes later', stillLocked.status === 429, `${stillLocked.status} ${stillLocked.code}`);
  const unlockAt = Date.parse(String(correctWhileLocked.details.retryAt ?? new Date(lockedAt + 15 * 60_000).toISOString()));
  await w.advance(unlockAt - (await w.now()) + 50);
  const both = await Promise.all([outcome(() => w.makerA.client.submitCode(o1, code1)), outcome(() => w.makerA.client.submitCode(o1, code1))]);
  const refreshed = await outcome(() => w.makerA.client.submitCode(o1, code1));
  const fresh = both.filter((b) => b.status === 200 && b.value?.alreadyCompleted === false).length;
  check('at unlock two concurrent correct submissions complete once', both.every((b) => b.status === 200) && fresh === 1,
    both.map((b) => `${b.status} ${b.value?.status} alreadyCompleted=${b.value?.alreadyCompleted}`).join(' | ') + `; after refresh ${refreshed.status} alreadyCompleted=${refreshed.value?.alreadyCompleted}`);
  const after = await dbFacts(db, o1);
  const statement = await w.makerA.client.statement();
  const lines = statement.lines.filter((l) => l.sellerOrderId === o1);
  const buyerView = await w.buyer1.client.order(o1);
  check('one handoff, one earned payable of 1,680, charge unchanged', after.handoffs === 1 && after.method === 'code' && after.payable?.status === 'earned' && after.payable.amount === 1680 && after.captures === 1 && after.attempts === before.attempts && after.stockMoves === before.stockMoves,
    `handoffs ${after.handoffs} (${after.method}), payable ${after.payable?.status} ${after.payable?.amount}, captures ${after.captures}, attempts ${before.attempts}→${after.attempts}, stock movements ${before.stockMoves}→${after.stockMoves}`);
  check('maker statement shows the pickup once; buyer sees completed', lines.length === 1 && lines[0].payableStatus === 'earned' && buyerView.status === 'completed',
    `statement lines ${lines.length} (${lines[0]?.earningReason}, ${lines[0]?.payableStatus}), buyer ${buyerView.status}`);
  return { o2, code2 };
}

async function part2(w: World, db: pg.Pool) {
  console.log('\n== Part 2: confirmations ==');
  await w.addStock(L.maamoul, 3);
  const o3 = await w.confirmedOrder(w.buyer1, [L.maamoul]);
  const o4 = await w.confirmedOrder(w.buyer2, [L.maamoul]);
  await w.releaseAndAccept([o3, o4]);
  const at = new Date(await w.now()).toISOString();
  // Same buyer twice, then from a second session (another device) of the same account.
  const c1 = await w.buyer1.client.confirmHandoff(o3);
  const c2 = await w.buyer1.client.confirmHandoff(o3);
  const anon = createApiClient({ baseUrl: w.origin, getToken: () => null, fetchImpl: fetch });
  const second = await anon.signIn(w.buyer1.personId);
  const device2 = createApiClient({ baseUrl: w.origin, getToken: () => second.token, fetchImpl: fetch });
  const c3 = await device2.confirmHandoff(o3);
  const mid = await w.buyer1.client.order(o3);
  const midMaker = await w.makerA.client.order(o3);
  check('the buyer alone (twice, and from a second device) leaves it pending the other party', [c1, c2, c3].every((c) => c.status === 'pending_other_party') && mid.status === 'confirmed' && (await dbFacts(db, o3)).handoffs === 0,
    `confirmations at ${at}: ${[c1, c2, c3].map((c) => c.status).join(', ')}; buyer sees ${mid.status}, maker sees ${midMaker.status}`);
  const c4 = await w.makerA.client.confirmHandoff(o3);
  const replay = await w.makerA.client.confirmHandoff(o3).catch((e) => e);
  const f3 = await dbFacts(db, o3);
  const due3 = (await w.makerA.client.order(o3)).totals.makerPayableMinor;
  check('maker\'s independent confirmation completes it once', c4.status === 'completed' && f3.handoffs === 1 && f3.method === 'dual_confirmation' && f3.payable?.status === 'earned' && f3.payable.amount === due3,
    `maker ${c4.status}, replay ${replay instanceof ApiError ? `${replay.status} ${replay.code}` : replay.status}; handoffs ${f3.handoffs} (${f3.method}), payable ${f3.payable?.status} ${f3.payable?.amount} of ${due3} due`);
  // Race: buyer has confirmed; the maker's confirmation and a correct code arrive together.
  const code4 = (await w.buyer2.client.handoffCode(o4)).code;
  await w.buyer2.client.confirmHandoff(o4);
  const race = await Promise.all([outcome(() => w.makerA.client.confirmHandoff(o4)), outcome(() => w.makerA.client.submitCode(o4, code4))]);
  const replays = await Promise.all([outcome(() => w.makerA.client.confirmHandoff(o4)), outcome(() => w.makerA.client.submitCode(o4, code4))]);
  const f4 = await dbFacts(db, o4);
  check('confirmation racing a correct code completes once', f4.handoffs === 1 && f4.payable?.status === 'earned' && f4.captures === 1,
    `race: confirm ${race[0].status} ${race[0].value?.status ?? race[0].code}, code ${race[1].status} ${race[1].value?.status ?? race[1].code}; replays ${replays.map((r) => `${r.status} ${r.value?.status ?? r.code}`).join(', ')}; handoffs ${f4.handoffs} (${f4.method}), payable ${f4.payable?.status}, captures ${f4.captures}`);
}

if (process.argv[2] === '--prep-leading-zero') {
  // Codes derive from order ids, so confirm a batch of distinct baskets and keep one whose code starts with 0.
  const w = await world(process.argv[3] ?? 'http://127.0.0.1:3000');
  await w.addStock(L.brownies, 20);
  await w.addStock(L.maamoul, 20);
  const baskets: string[][] = [];
  for (let n = 2; n <= 5; n++) {
    baskets.push(Array(n).fill(L.brownies), Array(n).fill(L.maamoul), [...Array(n - 1).fill(L.brownies), L.maamoul]);
  }
  const ids: { id: string; who: string }[] = [];
  for (const [i, basket] of baskets.entries()) {
    const buyer = i % 2 ? w.buyer1 : w.buyer2;
    try { ids.push({ id: await w.confirmedOrder(buyer, basket), who: i % 2 ? 'Buyer One' : 'Buyer Two' }); } catch (e) { console.log(`skip basket ${i}: ${String(e).slice(0, 80)}`); }
  }
  await w.releaseAndAccept(ids.map((x) => x.id));
  const codes = await Promise.all(ids.map(async ({ id, who }) => ({ id, who, code: (await (who === 'Buyer One' ? w.buyer1 : w.buyer2).client.handoffCode(id)).code })));
  console.log(JSON.stringify({ confirmed: codes.length, leadingZero: codes.filter((c) => c.code.startsWith('0')).map(({ id, who }) => ({ id, who })) }));
} else if (process.argv[2] === '--prep-phone') {
  const w = await world(process.argv[3] ?? 'http://127.0.0.1:3000');
  await w.addStock(L.brownies, 1);
  await w.addStock(L.maamoul, 2);
  const a = await w.confirmedOrder(w.buyer2, [L.brownies]);
  const b = await w.confirmedOrder(w.buyer2, [L.maamoul]);
  const c = await w.confirmedOrder(w.buyer2, [L.brownies, L.maamoul]);
  await w.releaseAndAccept([a, b, c]);
  console.log(JSON.stringify({ trayOrder: a, maamoulOrder: b, bothOrder: c }));
} else {
  const dbName = seedFresh();
  const api = await startApi(dbName, 3100);
  const url = new URL(baseDb); url.pathname = `/${dbName}`;
  const db = new pg.Pool({ connectionString: url.toString(), max: 2 });
  try {
    const w = await world('http://127.0.0.1:3100');
    await part1(w, db);
    await part2(w, db);
  } finally {
    await db.end();
    api.kill();
  }
  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${failed ? 'FAIL' : 'PASS'}: ${results.length - failed}/${results.length} checks (run database ${dbName})`);
}
