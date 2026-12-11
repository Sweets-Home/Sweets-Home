import { source as assessedSource } from './environment.mts';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
const evidenceDirectory = new URL('./pressure/' + new Date().toISOString().replace(/[:.]/g, '-') + '/', import.meta.url);
await mkdir(evidenceDirectory, { recursive: true });
let activeTrial = 0;
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Run from the repository root with Node 24 and the repository's tsx loader.
const require = createRequire(resolve('package.json'));
const pg = require('pg');
const source = (file) => import(pathToFileURL(resolve(file)).href);
const { basketDigest } = await source('packages/domain/src/index.ts');
const { createPool, withTx } = await source('apps/api/src/db/pool.ts');
const { migrate } = await source('apps/api/src/db/migrate.ts');
const { assertRunIdentity } = await source('apps/api/src/ops/truncate.ts');
const { adminUrl, createRunDatabase, retainRunDatabase } = await source('apps/api/test/helpers/run-db.ts');
const { FakeClock } = await source('apps/api/src/platform/clock.ts');
const { ORDER_POLICY } = await source('apps/api/src/policy.ts');
const { settleAdmissions } = await source('apps/api/src/modules/orders/checkout.ts');
const { getAvailability } = await source('apps/api/src/modules/inventory/stock.ts');
const { ACCOUNTS } = await source('apps/api/src/modules/ledger/journals.ts');
const { FakePaymentProvider } = await source('apps/api/src/modules/payments/fake-provider.ts');
const { accept, api, createSandbox, deliverEvent, drain, getOrderAs, preview, setupPayment, tokenFor } =
  await source('apps/api/src/sandbox/driver.ts');
const { CATALOG_IDS: C, SANDBOX_IDS: S, seedWorld } = await source('apps/api/src/sandbox/seed.ts');

const base = assessedSource;
const fakePath = 'apps/api/src/modules/payments/fake-provider.ts';
const fakeBlob = '45131cdffccf67fa61ca38ba22c1ead4fb39ddc2';
assert.equal(execFileSync('git', ['hash-object', fakePath], { encoding: 'utf8' }).trim(), fakeBlob);
const build = `${base}+${fakeBlob}`;
const start = '2026-12-07T20:00:00.000Z'; // America/New_York 15:00 EST
const market = S.markets.pilot;
const maker = S.people.makerA;
const item = C.listings.brownies;
const sellers = [{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] }];
const admin = new URL(adminUrl());
assert(['127.0.0.1', 'localhost', '[::1]'].includes(admin.hostname) && admin.pathname === '/postgres');
assert(!process.env.RUN_DB_PAUSE_AFTER_CREATE, 'Use the normal owned database allocator');
const privateSecret = () => randomBytes(32).toString('hex');
const stockTuple = ({ onHand, held, available }) => [onHand, held, available];
const one = async (db, sql, params = []) => {
  const { rows } = await db.query(sql, params);
  assert.equal(rows.length, 1);
  return rows[0];
};
const expectReply = ({ status, body }, expected, action) => {
  assert.equal(status, expected, `${action} HTTP status`);
  assert(body, `${action} returned a body`);
  return body;
};

async function submitAtBarrier(sb, clients, run) {
  const pool = sb.deps.pool;
  const locker = new pg.Client({ connectionString: run.url, connectionTimeoutMillis: 5000, statement_timeout: 2000 });
  const observer = new pg.Client({ connectionString: run.url, connectionTimeoutMillis: 5000, statement_timeout: 2000 });
  const barrier = Promise.withResolvers();
  const pressureObserved = Promise.withResolvers();
  const samples = [];
  let epoch, pending = 0, peak = 0, stopped = false, release, requests, sampler;
  const elapsed = () => Math.round((performance.now() - epoch) * 1000) / 1000;
  try {
    await locker.connect();
    await observer.connect();
    await locker.query("BEGIN; SET LOCAL lock_timeout = '1000ms'");
    await one(locker, 'SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE', [item]);
    const { pid } = await one(locker, 'SELECT pg_backend_pid() AS pid');
    const acquired = performance.now();
    requests = clients.map(async ({ body, token, idempotencyKey }) => {
      await barrier.promise;
      const issueMs = elapsed();
      ++pending;
      peak = Math.max(peak, pending);
      try {
        const result = await sb.app.inject({ method: 'POST', url: '/v1/checkouts', payload: body,
          headers: { authorization: `Bearer ${token}`, 'idempotency-key': idempotencyKey } });
        const receivedMs = elapsed();
        assert([201, 202, 409].includes(result.statusCode), 'expected a durable initial receipt');
        assert.equal(result.headers.location, `/v1/checkout-intents/${body.clientIntentId}`);
        assert.equal(result.headers['idempotent-replayed'], 'false');
        const json = result.json();
        const receipt = json.error ?? json;
        assert.equal(receipt.clientIntentId, body.clientIntentId);
        return { issueMs, receivedMs, http: result.statusCode, initial: receipt.status,
          initialCode: receipt.rejected?.[0]?.code ?? null };
      } finally { --pending; }
    });
    const barrierWallAt = new Date().toISOString();
    epoch = performance.now();
    const captureSample = async () => {
      const { active, stockWait, blockedByControl, onHand, held } = await one(observer, `
        SELECT count(*) FILTER (WHERE state='active')::int AS active,
          count(*) FILTER (WHERE wait_event_type='Lock' AND query LIKE 'SELECT id FROM stock_items%')::int AS "stockWait",
          count(*) FILTER (WHERE $1::int = ANY(pg_blocking_pids(pid)))::int AS "blockedByControl",
          (SELECT on_hand FROM stock_items WHERE listing_id=$2) AS "onHand",
          (SELECT held FROM stock_items WHERE listing_id=$2) AS held
        FROM pg_stat_activity WHERE datname=current_database() AND pid NOT IN (pg_backend_pid(), $1::int)`, [pid, item]);
      assert(onHand >= held && held >= 0);
      samples.push([elapsed(), pending, pool.totalCount, pool.idleCount, pool.waitingCount, active, stockWait, blockedByControl, onHand, held]);
      const activity = blockedByControl > 0 ? (await observer.query(`
        SELECT pid,state,wait_event_type,wait_event,pg_blocking_pids(pid) AS blockers,left(query,240) AS query
        FROM pg_stat_activity WHERE datname=current_database() AND pid NOT IN (pg_backend_pid(),$1::int)
          AND wait_event_type='Lock'`, [pid])).rows : [];
      await appendFile(new URL(`trial-${activeTrial}-pressure.jsonl`, evidenceDirectory), JSON.stringify({
        holderPid: pid, sample: samples.at(-1), activity }) + '\n');
      if (stockWait > 0 && blockedByControl > 0) pressureObserved.resolve();

    };
    sampler = (async () => {
      while (!stopped) { await captureSample(); await sleep(15); }
    })();
    // Catch immediately in case the independent sampler fails while HTTP promises are still outstanding.
    void sampler.catch(() => {});
    barrier.resolve();
    release = (async () => {
      // Observe a real admission waiter before starting the controlled 450ms pressure interval.
      // The legacy fixed 450ms-from-dispatch timer could finish before this boundary on Windows.
      let timer;
      try {
        await Promise.race([pressureObserved.promise, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('No controlled stock waiter observed within 8.5s')), 8500);
          timer.unref();
        })]);
      } finally { clearTimeout(timer); }
      const observedMs = elapsed();
      await sleep(450);
      await locker.query('ROLLBACK');
      return { pressureObservedMs: observedMs, releasedMs: elapsed(), durationMs: Math.round((performance.now() - acquired) * 1000) / 1000 };
    })();
    void release.catch(() => {});
    const settled = await Promise.allSettled(requests);
    const lock = await release;
    stopped = true;
    await sampler;
    const replies = settled.map((row) => { if (row.status === 'rejected') throw row.reason; return row.value; });
    const max = (column) => Math.max(...samples.map((sample) => sample[column]));
    assert.equal(peak, 100);
    assert(max(4) > 0 && max(6) > 0 && max(7) > 0, 'expected observed pool and controlled stock lock pressure');
    assert(max(2) <= pool.options.max && max(6) <= ORDER_POLICY.admissionConcurrency);
    assert(lock.durationMs < ORDER_POLICY.admitLockTimeoutMs);
    return { replies, barrierWallAt, lock, samples, peak, issueSpanMs: Math.max(...replies.map(r => r.issueMs)) - replies[0].issueMs,
      poolLimit: pool.options.max, admitLimit: ORDER_POLICY.admissionConcurrency, maxPoolWait: max(4),
      maxStockWait: max(6), maxBlockedByControl: max(7), maxAppActive: max(5), lastReplyMs: Math.max(...replies.map(r => r.receivedMs)) };
  } finally {
    stopped = true;
    await release?.catch(() => {});
    await locker.end(); // also releases the lock if setup or scheduled rollback failed
    await sampler?.catch(() => {});
    await observer.end();
    if (requests) await Promise.allSettled(requests);
  }
}

async function trial(index) {
  const run = await createRunDatabase();
  await writeFile(new URL(`trial-${index}-owner.json`, evidenceDirectory), JSON.stringify({
    source: assessedSource, trial: index, runId: run.runId, dbName: run.dbName }) + '\n', { flag: 'wx' });
  const pool = createPool(run.url);
  let sb, result;
  try {
    await assertRunIdentity(pool, run);
    const applied = await migrate(pool);
    await withTx(pool, seedWorld);
    const versions = await one(pool, `SELECT current_setting('server_version') AS postgres, postgis_lib_version() AS postgis,
      current_setting('max_connections')::int AS "maxConnections", current_setting('track_commit_timestamp') AS "trackCommit"`);
    assert.equal(versions.trackCommit, 'on');
    const baseline = stockTuple(await getAvailability(pool, item));
    assert.deepEqual(baseline, [1, 0, 1]);
    const clock = new FakeClock(start);
    const fake = new FakePaymentProvider({ uniquePaymentMethodRefs: true, now: () => clock.now() });
    sb = await createSandbox({ pool, clock, fake, config: { APP_ENV: 'test', DATABASE_URL: run.url,
      DEV_TOKEN_SECRET: privateSecret(), HANDOFF_CODE_SECRET: privateSecret(), PAYMENT_PROVIDER: 'fake',
      BUILD_ID: build, CORS_ORIGINS: 'http://localhost:3200' } });
    await sb.app.ready();
    const buyers = Array.from({ length: 100 }, (_, i) => ({ id: randomUUID(), alias: `B${String(i + 1).padStart(3, '0')}` }));
    await pool.query(`INSERT INTO persons (id,display_name,email)
      SELECT id, 'A09 buyer ' || alias, lower(alias) || '@a09.example.test' FROM unnest($1::uuid[],$2::text[]) AS f(id,alias)`,
      [buyers.map(b => b.id), buyers.map(b => b.alias)]);
    const clients = [];
    for (const buyer of buyers) {
      const paymentMethodRef = await setupPayment(sb, buyer.id);
      assert.match(paymentMethodRef, /^pm_fake_setup_[a-f0-9]{64}$/);
      const { offers, unavailable } = expectReply(await preview(sb, buyer.id, { marketId: market, sellers }), 200, 'Preview');
      assert.deepEqual(unavailable, []);
      assert.equal(offers.length, 1);
      const [offer] = offers;
      assert.equal(offer.makerId, C.makers.a);
      assert.equal(offer.totalMinor, 2120);
      assert.equal(offer.lines.length, 1);
      assert.equal(offer.lines[0].listingId, item);
      assert.equal(offer.lines[0].quantity, 1);
      clients.push({ ...buyer, token: await tokenFor(sb, buyer.id), idempotencyKey: randomUUID(),
        body: { marketId: market, clientIntentId: randomUUID(), paymentMethodRef, basketDigest: basketDigest(offers),
          offers: [{ offerId: offer.offerId, digest: offer.digest }] } });
    }
    const unique = (get) => new Set(clients.map(get)).size;
    const instruments = await one(pool, `SELECT count(*) AS "scopedMethods",
      count(DISTINCT pm.payment_method_ref) AS "rawReferences", count(DISTINCT fs.id) AS "publicSetups",
      count(DISTINCT pc.customer_ref) AS "customerReferences",
      count(DISTINCT fs.provider_setup_id) AS "setupReferences"
      FROM unnest($1::uuid[],$2::text[]) AS f(id,ref)
      JOIN payment_customers pc ON pc.person_id=f.id AND pc.provider='fake'
      JOIN payment_methods pm ON pm.person_id=f.id AND pm.payment_method_ref=f.ref
      JOIN fake_payment_setups fs ON fs.person_id=f.id`, [buyers.map(b => b.id), clients.map(c => c.body.paymentMethodRef)]);
    assert.deepEqual(instruments, { scopedMethods: 100, rawReferences: 100, publicSetups: 100, customerReferences: 100, setupReferences: 100 });
    const prepared = { buyers: unique(c => c.id), authenticatedTokens: unique(c => c.token),
      rawFakeCardLabels: unique(c => c.body.paymentMethodRef), offerIds: unique(c => c.body.offers[0].offerId),
      intents: unique(c => c.body.clientIntentId), idempotencyKeys: unique(c => c.idempotencyKey),
      termDigests: unique(c => c.body.offers[0].digest), basketDigests: unique(c => c.body.basketDigest) };
    assert.deepEqual(Object.values(prepared), [100, 100, 100, 100, 100, 100, 1, 1]);
    const before = await one(pool, `SELECT (SELECT count(*) FROM checkout_sessions) AS sessions,
      (SELECT count(*) FROM reservations) AS reservations, (SELECT count(*) FROM payment_attempts) AS attempts,
      (SELECT count(*) FROM checkout_offers) AS offers`);
    assert.deepEqual(before, { sessions: 0, reservations: 0, attempts: 0, offers: 100 });
    assert.deepEqual(stockTuple(await getAvailability(pool, item)), baseline);

    const { replies, ...pressure } = await submitAtBarrier(sb, clients, run);
    await settleAdmissions();
    sb.clock.advance(ORDER_POLICY.admitBackstopMs);
    await drain(sb, { fenced: true });
    const readReceipts = () => Promise.all(clients.map(async ({ id, body }) =>
      expectReply(await api(sb, id, 'GET', `/v1/checkout-intents/${body.clientIntentId}`), 200, 'Authenticated intent')));
    const receipts = await readReceipts();
    const winnerIndex = receipts.findIndex(r => r.orders.length === 1);
    assert(winnerIndex >= 0);
    const won = receipts[winnerIndex].orders[0];
    assert.equal(won.currentStatus, 'held');
    for (const [i, r] of receipts.entries()) {
      assert.equal(r.clientIntentId, clients[i].body.clientIntentId);
      assert(r.status === 'complete' && !r.pendingMakers.length && !r.needsAttention.length);
      assert(r.orders.every(order => order.chargedMinor === 0));
      if (i === winnerIndex) assert.equal(r.rejected.length, 0);
      else assert.deepEqual([r.orders.length, r.rejected.length, r.rejected[0]?.code], [0, 1, 'insufficient_stock']);
    }
    const order = won.sellerOrderId;
    const held = stockTuple(await getAvailability(pool, item));
    assert.deepEqual(held, [1, 1, 0]);
    const hold = await one(pool, `SELECT o.id, o.created_at AS "orderHeldAt", o.buffer_ends_at AS "bufferEndsAt",
      r.created_at AS "reservationHeldAt", r.resolved_at AS "reservationResolvedAt", r.quantity, r.status,
      pg_xact_commit_timestamp(r.xmin) AS "reservationCommitWallAt", pg_xact_commit_timestamp(o.xmin) AS "orderCommitWallAt"
      FROM seller_orders o JOIN reservations r ON r.seller_order_id=o.id WHERE o.id=$1`, [order]);
    assert(hold.reservationCommitWallAt && +hold.reservationCommitWallAt === +hold.orderCommitWallAt);
    assert.deepEqual([hold.status, hold.quantity, hold.reservationResolvedAt], ['held', 1, null]);
    assert(+hold.reservationHeldAt === +hold.orderHeldAt && +hold.orderHeldAt === Date.parse(start));
    assert.equal(+hold.bufferEndsAt - +hold.reservationHeldAt, ORDER_POLICY.bufferMs);
    assert.equal((await getOrderAs(sb, maker, order)).status, 404);

    sb.clock.set(hold.bufferEndsAt.toISOString());
    await drain(sb, { fenced: true });
    const releasedOrder = expectReply(await getOrderAs(sb, maker, order), 200, 'Maker released order');
    assert.equal(releasedOrder.status, 'maker_pending');
    const release = await one(pool, `SELECT e.occurred_at AS "releasedAt", o.response_deadline_at AS "responseDeadlineAt",
      pg_xact_commit_timestamp(o.xmin) AS "releaseCommitWallAt" FROM outbox e JOIN seller_orders o ON o.id=e.aggregate_id
      WHERE o.id=$1 AND e.event_type='order.released_to_maker'`, [order]);
    assert.equal(+release.releasedAt, +hold.bufferEndsAt);
    assert.equal(+release.responseDeadlineAt - +release.releasedAt, ORDER_POLICY.readyManualResponseMs);
    assert(release.releaseCommitWallAt > hold.orderCommitWallAt);

    sb.fake.scriptCharges('processing');
    const acceptReply = await accept(sb, maker, order);
    expectReply(acceptReply, 202, 'Maker acceptance');
    await drain(sb);
    const attempt = await one(pool, `SELECT provider_object_id AS object, status, amount_minor AS amount, provider
      FROM payment_attempts WHERE seller_order_id=$1`, [order]);
    assert(attempt.object && attempt.status === 'processing' && attempt.provider === 'fake' && attempt.amount === 2120);
    assert.deepEqual(await one(pool, `SELECT (SELECT count(*) FROM journals WHERE kind='capture') AS captures,
      (SELECT count(*) FROM payables) AS payables`), { captures: 0, payables: 0 });
    sb.fake.settleCharge(attempt.object, 'succeeded');
    const event = await deliverEvent(sb, 'charge.updated', attempt.object);
    assert.equal(event.status, 200);
    assert.equal(event.body.duplicate, false);
    await drain(sb);

    const final = stockTuple(await getAvailability(pool, item));
    assert.deepEqual(final, [0, 0, 0]);
    const confirmed = expectReply(await getOrderAs(sb, clients[winnerIndex].id, order), 200, 'Winner order');
    assert.deepEqual([confirmed.status, confirmed.paymentStatus, confirmed.totals.totalMinor], ['confirmed', 'succeeded', 2120]);
    assert.deepEqual([sb.fake.chargeCount(), sb.fake.calls.createCharge.length, sb.fake.calls.createRefund.length], [1, 1, 0]);
    const capture = await one(pool, `SELECT j.id, j.seller_order_id AS "sellerOrderId", j.currency, j.posted_at AS "postedAt",
      bool_and(j.provider_ref = $3) AS "sameVerifiedObject", sum(p.amount_minor)::bigint AS balance,
      max(p.amount_minor) FILTER (WHERE p.account=$1) AS "captureMinor",
      max(p.amount_minor) FILTER (WHERE p.account=$2) AS "payableCreditMinor",
      max(p.owner_id::text) FILTER (WHERE p.account=$2) AS "payableOwner"
      FROM journals j JOIN postings p ON p.journal_id=j.id WHERE j.kind='capture' GROUP BY j.id`,
      [ACCOUNTS.processorClearing, ACCOUNTS.makerPayable, attempt.object]);
    assert.deepEqual([capture.sellerOrderId, capture.currency, capture.sameVerifiedObject, capture.balance,
      capture.captureMinor, capture.payableCreditMinor, capture.payableOwner], [order, 'USD', true, 0, 2120, -1680, C.makers.a]);
    const payable = await one(pool, `SELECT id, seller_order_id AS "sellerOrderId", maker_id AS "makerId", status,
      currency, amount_minor AS amount, created_at AS "createdAt", earned_at AS "earnedAt", eligible_at AS "eligibleAt" FROM payables`);
    assert.deepEqual([payable.sellerOrderId, payable.makerId, payable.status, payable.currency, payable.amount,
      payable.earnedAt, payable.eligibleAt], [order, C.makers.a, 'pending', 'USD', 1680, null, null]);
    const statement = expectReply(await api(sb, maker, 'GET', '/v1/maker/statement'), 200, 'Maker statement');
    const [line] = statement.lines.filter(row => row.sellerOrderId === order);
    assert(line && line.payableMinor === 1680 && line.payableStatus === 'pending' && line.eligibleAt === null);
    assert.equal(statement.lines.length, 1);

    const stock = expectReply(await api(sb, maker, 'GET', `/v1/listings/${item}/stock`), 200, 'Maker stock audit');
    const sale = await one(pool, `SELECT seller_order_id AS "sellerOrderId", quantity, at FROM stock_movements WHERE kind='sale_commit'`);
    assert.deepEqual([sale.sellerOrderId, sale.quantity], [order, 1]);
    assert.deepEqual(stockTuple(stock), final);
    assert.deepEqual(stock.movements.map(row => [row.kind, row.quantity]), [['batch_add', 1], ['sale_commit', 1]]);
    const constraints = (await pool.query(`SELECT pg_get_constraintdef(oid) AS definition, convalidated AS validated
      FROM pg_constraint WHERE conrelid='stock_items'::regclass AND contype='c' ORDER BY conname`)).rows;
    assert.deepEqual(constraints.map(row => row.definition).sort(), [
      'CHECK ((held <= on_hand))', 'CHECK ((held >= 0))', 'CHECK ((on_hand >= 0))',
    ].sort());
    assert(constraints.every(row => row.validated));
    const integrity = await one(pool, `SELECT
      (SELECT count(*) FROM stock_items WHERE on_hand<0 OR held<0 OR held>on_hand) AS "invalidStock",
      (SELECT count(*) FROM purchase_claims) AS claims, (SELECT count(*) FROM seller_orders) AS orders,
      (SELECT count(*) FROM payment_attempts) AS attempts, (SELECT count(*) FROM journals WHERE kind='capture_to_return') AS "returnCaptures",
      (SELECT count(*) FROM reservations WHERE status='committed') AS "committedReservations"`);
    assert.deepEqual(integrity, { invalidStock: 0, claims: 100, orders: 1, attempts: 1, returnCaptures: 0, committedReservations: 1 });
    const perIntent = (await pool.query(`SELECT s.client_intent_id AS intent, s.id AS "sessionId", s.customer_id AS "buyerId",
        s.payment_method_ref AS "paymentMethodRef", pc.customer_ref AS "customerRef", fs.id AS "setupId",
        c.status AS decision, c.outcome->>'code' AS rejection,
        c.decided_at AS "decidedAt", pa.status AS "paymentStatus", COALESCE(pa.amount_minor,0) AS "attemptMinor",
        COALESCE(p.amount_minor,0) AS "payableMinor"
      FROM checkout_sessions s JOIN checkout_children c ON c.session_id=s.id
      JOIN payment_customers pc ON pc.person_id=s.customer_id JOIN fake_payment_setups fs ON fs.person_id=s.customer_id
      LEFT JOIN seller_orders o ON o.id=c.seller_order_id LEFT JOIN payment_attempts pa ON pa.seller_order_id=o.id
      LEFT JOIN payables p ON p.seller_order_id=o.id`)).rows;
    assert.equal(perIntent.length, 100);
    assert.equal(new Set(perIntent.map(row => row.sessionId)).size, 100);
    const byIntent = new Map(perIntent.map(row => [row.intent, row]));
    const finalReceipts = await readReceipts();
    const outcomes = clients.map((client, i) => {
      const receipt = finalReceipts[i];
      const intent = client.body.clientIntentId;
      assert.equal(receipt.clientIntentId, intent);
      assert.equal(receipt.status, 'complete');
      const row = byIntent.get(intent);
      assert(row?.decidedAt);
      assert.equal(row.buyerId, client.id);
      assert.equal(receipt.sessionId, row.sessionId);
      assert.equal(row.paymentMethodRef, client.body.paymentMethodRef);
      assert.equal(receipt.paymentMethodRef, row.paymentMethodRef);
      const chargedMinor = receipt.orders.reduce((sum, entry) => sum + entry.chargedMinor, 0);
      const isWinner = i === winnerIndex;
      assert.deepEqual([row.decision, row.rejection, row.paymentStatus, row.attemptMinor, chargedMinor, row.payableMinor], isWinner
        ? ['admitted', null, 'succeeded', 2120, 2120, 1680] : ['rejected', 'insufficient_stock', null, 0, 0, 0]);
      assert.deepEqual(receipt.rejected.map(r => r.code), isWinner ? [] : ['insufficient_stock']);
      assert.deepEqual(receipt.orders.map(r => [r.currentStatus, r.sellerOrderId]), isWinner ? [['confirmed', order]] : []);
      return { alias: client.alias, buyerId: row.buyerId, intent, sessionId: row.sessionId,
        setupId: row.setupId, customerRef: row.customerRef, paymentMethodRef: row.paymentMethodRef,
        offerId: client.body.offers[0].offerId, ...replies[i], decision: row.rejection ?? 'held_then_confirmed',
        decidedAt: row.decidedAt, order: receipt.orders[0]?.sellerOrderId ?? null, chargedMinor, payableMinor: row.payableMinor };
    });
    result = { trial: index, runId: run.runId, dbName: run.dbName, build, versions, migrations: applied.length,
      virtualStart: start, prepared, instruments, before, pressure, baseline, held, final, winner: clients[winnerIndex].alias,
      hold, release, acceptanceHttp: acceptReply.status, signedFakeEventHttp: event.status, capture, payable,
      statement: { sellerOrderId: line.sellerOrderId, payableMinor: line.payableMinor, payableStatus: line.payableStatus, eligibleAt: line.eligibleAt },
      moves: stock.movements, sale, constraints, integrity, outcomes };
  } finally {
    try { await sb?.app.close(); }
    finally {
      await pool.end();
      await retainRunDatabase(run.dbName, run);
      if (result) result.cleanup = { markerVerified: true, action: 'retained', runId: run.runId, dbName: run.dbName };
    }
  }
  return result;
}

const allReferences = new Set();
const allSessions = new Set();
const summaries = [];
try {
  for (let index = 1; index <= 3; index++) {
    activeTrial = index;
    const result = await trial(index);
    for (const row of result.outcomes) {
      allReferences.add(row.paymentMethodRef);
      allSessions.add(row.sessionId);
    }
    await writeFile(new URL(`trial-${index}.json`, evidenceDirectory), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    summaries.push({ trial: index, runId: result.runId, dbName: result.dbName, winner: result.winner,
      buyers: result.prepared.buyers, rawReferences: result.prepared.rawFakeCardLabels,
      held: result.held, final: result.final, maxPoolWait: result.pressure.maxPoolWait,
      maxStockWait: result.pressure.maxStockWait, maxBlockedByControl: result.pressure.maxBlockedByControl,
      lock: result.pressure.lock });
    console.log(JSON.stringify({ trial: index, status: 'PASS', dbName: result.dbName }));
  }
  assert.equal(allReferences.size, 300);
  assert.equal(allSessions.size, 300);
  await writeFile(new URL('RESULT.json', evidenceDirectory), JSON.stringify({ status: 'PASS', source: assessedSource,
    protocol: 'same strict assertions; controlled release is gated by an observed real stock waiter; raw samples retained even on failure',
    distinctReferences: allReferences.size, distinctSessions: allSessions.size, trials: summaries }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: 'PASS', distinctReferences: allReferences.size, distinctSessions: allSessions.size, evidenceDirectory: evidenceDirectory.pathname }));
} catch (error) {
  const reason = String(error?.message ?? error).replace(/(?:pk|sk)_(?:live|test)_\w+|\w+_secret_\w+|Bearer\s+\S+|postgres(?:ql)?:\/\/\S+/g, '[REDACTED]');
  await writeFile(new URL('RESULT.json', evidenceDirectory), JSON.stringify({ status: 'FAIL', source: assessedSource,
    failedTrial: activeTrial, reason, completedTrials: summaries }, null, 2) + '\n', { flag: 'wx' });
  console.error(JSON.stringify({ status: 'FAIL', failedTrial: activeTrial, reason }));
  process.exitCode = 1;
}
