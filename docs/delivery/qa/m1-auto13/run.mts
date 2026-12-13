import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import { randomUUID } from 'node:crypto';
import { requestRefund } from '../../../../apps/api/src/modules/payments/refunds';
import {
  prepareAttempt,
  claimDispatch,
  chargeRequestFor,
} from '../../../../apps/api/src/modules/payments/attempts';
import { accountBalance, ACCOUNTS } from '../../../../apps/api/src/modules/ledger/journals';
import { loadActor } from '../../../../apps/api/src/modules/identity/actor';
import { reviseListing, publishListing } from '../../../../apps/api/src/modules/catalog/listings';
import {
  api,
  checkout,
  createSandbox,
  drain,
  setupPayment,
  accept,
  getOrderAs,
  checkoutOne,
  deliverEvent,
} from '../../../../apps/api/src/sandbox/driver';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const [label, ...cases] = process.argv.slice(2);
assert(label && cases.length && [label, ...cases].every((n) => /^[a-z0-9-]+$/.test(n)));
const dir = resolve('docs/delivery/qa/m1-auto13', label);
mkdirSync(dir);
async function port() {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const a = s.address();
  assert(a && typeof a === 'object');
  await new Promise<void>((r) => s.close(() => r()));
  return a.port;
}
const wp = await port(),
  ap = await port(),
  web = 'http://127.0.0.1:' + wp,
  base = 'http://127.0.0.1:' + ap;
process.env.CORS_ORIGINS = web;
process.env.BUILD_ID = 'auto13-' + source.slice(0, 8);
const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE!).href);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
const next = spawn(
  process.execPath,
  [
    resolve('node_modules/next/dist/bin/next'),
    'dev',
    '--webpack',
    '--hostname',
    '127.0.0.1',
    '--port',
    String(wp),
  ],
  {
    cwd: resolve('apps/web'),
    stdio: 'ignore',
    env: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: '1',
      SAH_WEB_BACKEND: 'real',
      SAH_WEB_API_URL: base,
      SAH_WEB_MARKET_ID: S.markets.pilot,
    },
  },
);
try {
  for (let i = 0; i < 60; i++) {
    if (
      await fetch(web + '/en/sign-in').then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await wait(500);
  }
  for (const mode of cases) {
    const row: any = {
      mode,
      source,
      at: new Date(),
      browser: browser.version(),
      status: 'BLOCKED',
      views: [],
      stage: 'init',
    };
    try {
      await withOwnedSandboxDatabase(async (pool, config, owner) => {
        row.db = owner.dbName;
        await withTx(pool, seedWorld);
        const sb = await createSandbox({ pool, config }),
          P = S.people;
        try {
          await sb.app.listen({ host: '127.0.0.1', port: ap });
          const sign = async (name: string) => {
            const context = await browser.newContext();
            const page = await context.newPage();
            page.setDefaultTimeout(24000);
            await page.goto(web + '/en/sign-in');
            await page.getByRole('button', { name: new RegExp(name) }).click();
            await page.waitForURL((u) => !u.pathname.includes('sign-in'));
            return page;
          };
          if (['spring', 'fall', 'december'].includes(mode)) {
            await (await import('./calendar.mts')).calendar({ sb, row });
            return;
          }
          row.stage = 'sign';
          let [b, m] = await Promise.all([sign('Buyer One'), sign('Maker A')]);
          if (mode === 'keyboard') {
            await (await import('./keyboard.mts')).keyboard({ sb, b, m, row, web, dir });
            return;
          }
          await setupPayment(sb, P.buyer1);
          if (
            ['edit', 'duplicate', 'parallel', 'admit', 'reject', 'settled', 'pending', 'repeat'].includes(mode)
          ) {
            await (await import('./basket.mts')).exercise({ row, sb, b, web, base, sign, dir });
            return;
          }
          const cash = mode.startsWith('cash') ? Number(mode.slice(4)) : 0;
          if (cash) {
            const add = await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
              quantity: 14,
              reason: 'Synthetic threshold fixture',
            });
            assert.equal(add.body.onHand, 15);
          }
          const item = {
            quantity: cash ? 15 : 1,
            makerId: C.makers.a,
            listingVersionId: C.versions.brownies,
            expectedTotalMinor: cash ? 31800 : 2120,
          };
          const lines = [
            { listingVersionId: C.versions.brownies, quantity: 1 },
            { listingVersionId: C.versions.maamoul, quantity: 1 },
          ];
          if (mode === 'example' || mode === 'reverse')
            await withTx(pool, async (tx) => {
              const actor = await loadActor(tx, P.makerA, sb.clock.now());
              for (const [i, listing] of [C.listings.brownies, C.listings.maamoul].entries()) {
                lines[i].listingVersionId = (
                  await reviseListing(tx, actor, listing, { priceMinor: [1132, 868][i] }, sb.clock.now())
                ).versionId;
                await publishListing(tx, actor, listing, sb.clock.now());
              }
            });
          const order = ['owed', 'example', 'reverse'].includes(mode)
            ? await checkout(sb, P.buyer1, {
                sellers: [{ makerId: C.makers.a, expectedTotalMinor: mode === 'owed' ? 4028 : 2120, lines }],
              })
            : await checkoutOne(sb, P.buyer1, item);
          assert.equal(order.status, 201);
          const id = (row.order = order.body.orders[0].sellerOrderId);
          const path = '/v1/orders/' + id,
            url = web + '/en/orders/' + id;
          const read = async () => (await getOrderAs(sb, P.buyer1, id)).body;
          const post = (suffix: string, payload = {}, actor = P.buyer1) =>
            api(sb, actor, 'POST', path + '/' + suffix, payload);
          const cancel = async () => post('cancel', { expectedVersion: (await read()).version });
          const attempts = async () =>
            (
              await pool.query(
                'SELECT id,attempt_no,status,provider_object_id FROM payment_attempts WHERE seller_order_id=$1 ORDER BY attempt_no',
                [id],
              )
            ).rows;
          const stock = async () =>
            (await pool.query('SELECT on_hand,held FROM stock_items WHERE listing_id=$1', [C.listings.brownies]))
              .rows[0];
          async function view(stage: string, expected: string, other?: string) {
            row.stage = stage;
            const state = await read();
            const v: any = {
              stage,
              time: sb.clock.now(),
              status: state.status,
              actions: state.nextActions,
              deadline: state.deadlines.retryDeadlineAt,
              stock: await stock(),
              attempts: await attempts(),
              refunds: state.payment?.refunds?.map((f: any) => [f.amountMinor, f.status]),
            };
            row.views.push(v);
            await Promise.all(
              (other ? [b, m] : [b]).map(async (page, i) => {
                await page.goto(url);
                const h = page.locator('main h1').first();
                await page
                  .getByRole('button', {
                    name: /Show pickup code|Confirm handoff|Cancel order|Retry payment|Accept|Enter pickup code|Confirm with bank/,
                  })
                  .first()
                  .waitFor({ timeout: 500 })
                  .catch(() => {});
                await page.waitForFunction(
                  () => !!document.querySelector('main h1') && !!document.querySelector('main h2'),
                );
                const title = await h.innerText();
                v[i ? 'maker' : 'buyer'] = title;
                const actions = await page.locator('main button').allInnerTexts();
                v[i ? 'makerButtons' : 'buyerButtons'] = actions;
                assert.equal(title, i ? other : expected);
                if (!i)
                  assert.equal(actions.includes('Retry payment'), state.nextActions.includes('retry_payment'));
              }),
            );
          }
          const cutoff = '2026-12-07T15:10:00.000Z';
          if (mode === 'window') {
            sb.clock.advance(299000);
            await drain(sb);
            row.hidden = (await getOrderAs(sb, P.makerA, id)).status;
            assert.equal(row.hidden, 404);
            await view('before', 'Request submitted');
            sb.clock.advance(1000);
          } else sb.clock.advance(300000);
          await drain(sb);
          if (mode === 'window') {
            await view('release', 'Waiting for the maker', 'New request');
            const end = Date.parse((await read()).deadlines.responseDeadlineAt);
            assert(Number.isFinite(end));
            sb.clock.set(new Date(end - 1).toISOString());
            await view('last', 'Waiting for the maker', 'New request');
            sb.clock.advance(1);
            assert.equal((await accept(sb, P.makerA, id)).status, 409);
            await drain(sb);
            await view('expired', 'No reply from the maker', 'No reply from the maker');
            assert.equal(sb.fake.chargeCount(), 0);
            return;
          }
          const script: any = {
            locklate: 'fail',
            expiry: 'fail',
            cancel: 'processing',
            late: 'fail',
            cutoff: 'fail',
            bank: 'requires_action',
            uncertain: 'requires_action',
            replace: 'requires_action',
            unknown: 'lost_response',
          };
          sb.fake.scriptCharges(
            script[mode] ?? 'succeed',
            ['late', 'locklate', 'expiry'].includes(mode) ? 'processing' : 'succeed',
          );
          row.stage = 'accept';
          const accepted = await accept(sb, P.makerA, id);
          assert.equal(accepted.status, 202);
          if (['prepared', 'sent', 'stored', 'boundary', 'recover', 'undelivered'].includes(mode)) {
            const a = await withTx(pool, (tx) =>
              prepareAttempt(
                tx,
                {
                  orderId: id,
                  operationId: accepted.body.operationId,
                  attemptNo: 1,
                  predecessorId: null,
                  now: sb.clock.now(),
                },
                sb.deps,
              ),
            );
            assert(a);
            assert.equal(a.dispatchedAt, null);
            if (mode !== 'prepared') {
              assert(await withTx(pool, (tx) => claimDispatch(tx, a.id, sb.clock.now())));
              if (mode !== 'undelivered') {
                const charge = await sb.fake.createCharge(chargeRequestFor(a));
                row.object = charge.objectId;
                if (mode === 'stored')
                  await pool.query('UPDATE payment_attempts SET provider_object_id=$2 WHERE id=$1', [
                    a.id,
                    row.object,
                  ]);
              }
            }
            if (mode !== 'recover') await cancel();
            const returning = ['sent', 'stored', 'boundary'].includes(mode);
            if (returning) await view('pending', 'Cancellation requested', 'Cancellation requested');
            if (mode === 'boundary') {
              sb.clock.advance(86400000);
              await Promise.all([b.close(), m.close()]);
              [b, m] = await Promise.all([sign('Buyer One'), sign('Maker A')]);
            }
            if (mode === 'undelivered') {
              await drain(sb);
              await view('unknown', 'Cancellation requested', 'Cancellation requested');
              assert.equal(sb.fake.chargeCount(), 0);
              assert.equal((await stock()).held, 1);
              return;
            }
            await drain(sb);
            if (returning) {
              for (let i = 0; i < 2; i++) {
                await deliverEvent(sb, 'charge.updated', row.object, 'evt_repeat_' + id);
                await drain(sb);
              }
            }
            if (mode === 'recover') await view('recovered', 'Confirmed', 'Confirmed: ready for pickup');
            else await view('canceled', 'Canceled', 'Canceled');
            row.objects = sb.fake.chargeCount();
            row.returnCalls = sb.fake.calls.createRefund.length;
            assert.equal(row.objects, mode === 'prepared' ? 0 : 1);
            assert.equal(row.returnCalls, returning ? 1 : 0);
            if (returning) assert.deepEqual(row.views.at(-1).refunds, [[2120, 'settled']]);
            return;
          }
          if (mode === 'queued') {
            assert.equal((await cancel()).status, 200);
            await drain(sb);
            await view('free', 'Canceled', 'Canceled');
            assert.equal(sb.fake.chargeCount(), 0);
            return;
          }
          await drain(sb);
          const pi = async () => (await attempts()).at(-1).provider_object_id;
          const settle = async () => {
            const ref = await pi();
            sb.fake.settleCharge(ref, 'succeeded');
            for (let i = 0; i < 2; i++) {
              await deliverEvent(sb, 'charge.updated', ref);
              await drain(sb);
            }
          };
          async function blocked(work: () => Promise<any>, count: number, move = false) {
            const lock = await pool.connect();
            let pending;
            try {
              await lock.query('BEGIN');
              await lock.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [id]);
              const pid = (await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid;
              pending = work();
              void pending.catch(() => undefined);
              for (let i = 0; i < 150; i++) {
                const peers = (
                  await pool.query(
                    "SELECT pid,pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%seller_orders%FOR UPDATE%'",
                  )
                ).rows;
                if (
                  peers.length === count &&
                  peers.every((x) =>
                    x.blockers.some((other: number) => other === pid || peers.some((y) => y.pid === other)),
                  ) &&
                  peers.some((x) => x.blockers.includes(pid))
                ) {
                  row.lock = { holder: pid, peers, at: sb.clock.now() };
                  break;
                }
                await wait(25);
              }
              assert(row.lock);
              if (move) sb.clock.set(cutoff);
            } finally {
              await lock.query('ROLLBACK');
              lock.release();
            }
            return await pending;
          }
          if (mode === 'locklate' || mode === 'expiry') {
            assert.equal((await post('payment-retry')).status, 202);
            await drain(sb);
            const ref = await pi();
            if (mode === 'locklate') {
              sb.clock.set('2026-12-07T15:09:59.999Z');
              sb.fake.settleCharge(ref, 'succeeded');
              await deliverEvent(sb, 'charge.updated', ref);
              await blocked(() => drain(sb), 1, true);
            } else {
              sb.clock.set(cutoff);
              sb.fake.requireAction(ref);
              await deliverEvent(sb, 'charge.updated', ref);
              await drain(sb);
              await view('expired', 'Canceled', 'Canceled');
              assert.deepEqual((await read()).nextActions, []);
              assert.equal(
                (
                  await pool.query(
                    "SELECT count(*)::int n FROM notifications WHERE kind='payment.action_required'",
                  )
                ).rows[0].n,
                0,
              );
              sb.fake.settleCharge(ref, 'succeeded');
            }
            await deliverEvent(sb, 'charge.updated', ref);
            await drain(sb);
            await view('returned', 'Canceled', 'Canceled');
            assert.deepEqual(row.views.at(-1).refunds, [[2120, 'settled']]);
            assert.equal(sb.fake.calls.createRefund.length, 1);
            return;
          }
          if (mode === 'cancel' || mode === 'late') {
            if (mode === 'cancel') {
              assert.equal((await cancel()).status, 200);
              await view('requested', 'Cancellation requested', 'Cancellation requested');
            } else {
              await view('failed', 'Payment failed', "The customer's payment failed");
              assert.equal((await post('payment-retry')).status, 202);
              await drain(sb);
              sb.clock.set(cutoff);
            }
            await settle();
            await view('returned', 'Canceled', 'Canceled');
            assert.deepEqual(row.views.at(-1).refunds, [[2120, 'settled']]);
            assert.equal(sb.fake.calls.createRefund.length, 1);
            assert.deepEqual(await stock(), { on_hand: 1, held: 0 });
            return;
          }
          if (mode === 'cutoff') {
            const lock = await pool.connect();
            let retry;
            try {
              await lock.query('BEGIN');
              await lock.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [id]);
              const holder = (await lock.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
              sb.clock.set('2026-12-07T15:09:59.999Z');
              retry = post('payment-retry');
              for (let i = 0; i < 100; i++) {
                const blocked = await pool.query(
                  "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%seller_orders%FOR UPDATE%'",
                  [holder],
                );
                if (blocked.rowCount) {
                  row.barrier = { holder, waiter: blocked.rows[0].pid, time: sb.clock.now() };
                  break;
                }
                await wait(25);
              }
              assert(row.barrier);
              sb.clock.set(cutoff);
            } finally {
              await lock.query('ROLLBACK');
              lock.release();
            }
            const reply = await retry;
            row.retry = reply.status;
            assert.equal(row.retry, 410);
            assert.equal(reply.body.error.code, 'retry_window_expired');
            await drain(sb);
            await view('expired', 'Canceled', 'Canceled');
            assert.equal((await attempts()).length, 1);
            return;
          }
          if (['bank', 'uncertain', 'replace'].includes(mode)) {
            await view('challenge', 'Confirm with your bank', "Waiting for the customer's bank check");
            assert.equal((await api(sb, P.buyer2, 'GET', path + '/payment-action')).status, 404);
            if (mode === 'uncertain') {
              sb.fake.scriptCancellations('uncertain');
              await cancel();
              await drain(sb);
              await view('pending', 'Cancellation requested', 'Cancellation requested');
              assert.equal((await stock()).held, 1);
              sb.clock.set(cutoff);
              await drain(sb);
              await view('released', 'Canceled', 'Canceled');
              assert.equal((await stock()).held, 0);
              return;
            }
            sb.clock.advance(120000);
            sb.fake.settleCharge(await pi(), mode === 'bank' ? 'succeeded' : 'failed');
            assert.equal((await post('payment-action/complete')).status, 202);
            await drain(sb);
            if (mode === 'replace') {
              await view('retry', 'Payment failed', "The customer's payment failed");
              assert.equal(row.views.at(-1).deadline, cutoff);
              await pool.query('INSERT INTO payment_methods (person_id,payment_method_ref) VALUES ($1,$2)', [
                P.buyer1,
                'pm_fake_switch',
              ]);
              sb.clock.set('2026-12-07T15:09:59.999Z');
              assert.equal((await post('payment-retry', { paymentMethodRef: 'pm_fake_switch' })).status, 202);
              await drain(sb);
            }
            await view('paid', 'Confirmed', 'Confirmed: ready for pickup');
            assert.equal((await attempts()).length, mode === 'bank' ? 1 : 2);
            return;
          }
          if (mode === 'unknown') {
            await view('unknown', 'Payment being verified', 'Payment being verified');
            sb.clock.advance(60000);
            await drain(sb);
            await view('resolved', 'Confirmed', 'Confirmed: ready for pickup');
            assert.equal(sb.fake.chargeCount(), 1);
            return;
          }
          if (mode === 'restore') {
            await (await import('./restore.mts')).restore({ sb, owner, row, ap, web, b, m, dir, id, item });
            return;
          }
          const staff = async () => {
            const f = await sign('Founder A');
            await f.goto(web + '/en/ops');
            return f;
          };
          const trail = async () => {
            row.stage = 'staff';
            const f = await staff();
            await f.getByLabel('Order ID', { exact: true }).fill(id);
            await f.getByRole('button', { name: 'Money trail', exact: true }).click();
            await f.getByText('Journal entries', { exact: true }).first().waitFor();
            const route = '/v1/ops/orders/' + id + '/money-trail';
            const result = await api(sb, P.founderA, 'GET', route);
            assert.equal(result.status, 200);
            row.journals = result.body.journals.map((j: any) => [j.journalId, j.kind]);
            row.denied = (await api(sb, P.buyer1, 'GET', route)).status;
            assert([403, 404].includes(row.denied));
            await f.locator('main').screenshot({ path: dir + '/' + mode + '-staff.png' });
          };
          const statement = async () => {
            await m.goto(web + '/en/maker/statement');
            await m
              .locator('a[href$="' + id + '"]')
              .first()
              .waitFor();
            row.statement = await m.locator('main strong').allInnerTexts();
            return (await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body.totals;
          };
          if (mode === 'support' || mode === 'race') {
            const resolve = () =>
              api(sb, P.support, 'POST', '/v1/ops/orders/' + id + '/handoffs/complete-review', {
                evidenceNote: 'Synthetic bilateral confirmation recorded for this test',
              });
            row.unrequested = (await resolve()).status;
            assert.equal(row.unrequested, 409);
            const requested = await post('handoffs/review-request', { reason: 'Synthetic manual review' });
            assert.equal(requested.body.status, 'review_requested');
            const f = await staff();
            const review = f.getByText(/Handoff reviews/).first();
            await review.waitFor();
            row.count = await review.locator('..').locator('dd').innerText();
            assert.equal(row.count, '1');
            await f.locator('main dl').first().waitFor();
            await f.locator('main').screenshot({ path: dir + '/' + mode + '-pending.png' });
            if (mode === 'support') {
              const r = await resolve();
              assert.equal(r.body.method, 'support_review');
            } else {
              await post('handoffs/confirm');
              const code = (await api(sb, P.buyer1, 'GET', path + '/handoff-code')).body.code;
              const results = await blocked(
                () =>
                  Promise.all([post('handoffs/code', { code }, P.makerA), post('handoffs/confirm', {}, P.makerA)]),
                2,
              );
              row.outcomes = results.map((r: any) => [r.status, r.body.method]);
              assert(results.every((r: any) => r.status === 200 && r.body.status === 'completed'));
              assert.equal((await resolve()).status, 409);
            }
            await drain(sb);
            row.handoffs = (
              await pool.query('SELECT method,completed_at FROM handoffs WHERE seller_order_id=$1', [id])
            ).rows;
            assert.equal(row.handoffs.length, 1);
            await view('complete', 'Picked up', 'Picked up');
            row.totals = await statement();
            assert.equal(row.totals.earnedMinor, 1680);
            assert.equal(sb.fake.chargeCount(), 1);
            return;
          }
          if (['owed', 'example', 'reverse'].includes(mode)) {
            row.stage = 'handoff';
            for (const actor of [P.buyer1, P.makerA]) await post('handoffs/confirm', {}, actor);
            await drain(sb);
            const lineId = (await read()).items.find((x: any) => x.title === 'Brownie tray').lineId;
            const propose = async () =>
              (
                await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits', {
                  orderId: id,
                  amountMinor: 500,
                  reason: 'Synthetic goodwill after missing tray',
                })
              ).body;
            const earlier = mode === 'reverse' ? await propose() : null;
            const miss = () => post('missing-items', { lineId }, P.makerA);
            const replies = await Promise.all([miss(), miss()]);
            row.confirmations = replies.map((r) => [r.body.refundId, r.body.alreadyConfirmed, r.body.amountMinor]);
            assert.deepEqual(replies.map((r) => r.body.alreadyConfirmed).sort(), [false, true]);
            assert.equal(replies[0].body.refundId, replies[1].body.refundId);
            const owed = mode === 'owed' ? 2120 : 1200;
            assert.equal(row.confirmations[0][2], owed);
            await drain(sb);
            const a = earlier ?? (await propose());
            row.approval = a.requestId;
            const decide = (person: string, termsHash: string, key?: string) =>
              api(
                sb,
                person,
                'POST',
                '/v1/ops/approvals/' + a.requestId + '/decisions',
                { decision: 'approve', termsHash },
                { idempotencyKey: key },
              );
            let terms = a;
            if (earlier) {
              const stale = () => decide(P.support, a.termsHash, 'm1-auto13-stale-terms');
              const first = await stale();
              assert.equal(first.status, 409);
              assert.deepEqual((await stale()).body, first.body);
              terms = first.body.error;
              row.stale = terms.code;
              assert.equal(row.stale, 'terms_changed');
            }
            row.aggregate = terms.aggregateMinor;
            assert.equal(row.aggregate, owed + 500);
            assert.equal((await decide(P.support, terms.termsHash)).body.error.code, 'no_eligible_approval_slot');
            assert.equal((await decide(P.founderB, terms.termsHash)).body.status, 'approved');
            await drain(sb);
            assert.equal(sb.fake.calls.createRefund.length, 1);
            row.credit = await accountBalance(pool, ACCOUNTS.customerCredit, P.buyer1, 'USD');
            assert.equal(row.credit, -500);
            row.expense = await accountBalance(pool, ACCOUNTS.platformRemedyExpense, undefined, 'USD');
            assert.equal(row.expense, 500);
            await view('credited', 'Picked up', 'Picked up');
            assert.deepEqual(row.views.at(-1).refunds, [[owed, 'settled']]);
            row.receipt = await b.locator('.receipt h3 + p').allInnerTexts();
            row.totals = await statement();
            if (mode === 'owed') {
              row.commission = await accountBalance(pool, ACCOUNTS.commissionRevenue, undefined, 'USD');
              row.service = await accountBalance(pool, ACCOUNTS.serviceFeeRevenue, undefined, 'USD');
              assert.equal(row.commission, -288);
              assert.equal(row.service, -108);
              assert.equal(row.totals.ledgerOwedToMakerMinor, 1512);
            }
            await trail();
            return;
          }
          if (mode === 'restricted' || mode === 'stray') {
            const ref = await pi();
            sb.fake.overrideCurrency(ref, 'GBP');
            const stray = await sb.fake.createCharge({
              operationKey: 'synthetic-stray',
              currency: 'USD',
              amountMinor: mode === 'stray' ? 700 : 500,
              customerRef: 'cus_synthetic',
              paymentMethodRef: 'pm_fake_visa',
              metadata: {},
            });
            sb.fake.setReportedAt(stray.objectId, new Date('2026-12-07T04:00:00Z'));
            const f = await staff();
            await f.locator('input[type=date]').fill('2026-12-07');
            const result = f.waitForResponse(
              (r) => r.request().method() === 'POST' && r.url().endsWith('/reconciliation/runs'),
            );
            await f.getByRole('button', { name: 'Run reconciliation', exact: true }).click();
            const report = await (await result).json();
            row.run = report.runId;
            await f.locator('.ops-run').waitFor();
            row.staff = await f.locator('.ops-run dd').allTextContents();
            row.exceptions = report.openExceptions.map((e: any) => [e.kind, e.ownerRole]);
            assert.equal(report.matched, 0);
            assert(
              report.openExceptions.some((e: any) => e.kind === 'currency_mismatch' && e.sellerOrderId === id),
            );
            assert(
              report.openExceptions.some(
                (e: any) =>
                  e.kind === 'missing_internal' &&
                  e.ownerId === P.founderA &&
                  e.ownerRole === 'FIN' &&
                  e.marketId === null,
              ),
            );
            row.supportOnly = (
              await api(sb, P.support, 'GET', '/v1/ops/reconciliation/exceptions?queue=unattributed')
            ).status;
            assert.equal(row.supportOnly, 403);
            await pool.query(
              "INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
              [P.support, S.markets.pilot, sb.clock.now()],
            );
            if (mode === 'stray') {
              const scoped = (
                await api(sb, P.support, 'POST', '/v1/ops/reconciliation/runs', {
                  marketId: S.markets.pilot,
                  localDate: '2026-12-07',
                })
              ).body;
              row.scoped = {
                imported: scoped.imported,
                matched: scoped.matched,
                exceptions: scoped.openExceptions.map((e: any) => e.kind),
              };
              assert.equal(scoped.imported, false);
              assert.equal(scoped.matched, 0);
              assert(!row.scoped.exceptions.includes('missing_internal'));
            }
            const queue = '/v1/ops/reconciliation/exceptions?queue=unattributed';
            row.access = await Promise.all(
              [P.founderA, P.founderB, P.support, P.buyer1].map(
                async (actor) => (await api(sb, actor, 'GET', queue)).status,
              ),
            );
            assert.deepEqual(row.access, [200, 403, 403, 403]);
            await view('scoped', 'Confirmed', 'Confirmed: ready for pickup');
            await trail();
            return;
          }
          if (['allocate', 'resend', 'lostrefund'].includes(mode)) {
            for (const person of [P.buyer1, P.makerA]) await post('handoffs/confirm', {}, person);
            await drain(sb);
            row.stage = 'failed allocation';
            const propose = async (amountMinor: number) =>
              (
                await api(sb, P.support, 'POST', '/v1/ops/approvals/manual-refunds', {
                  orderId: id,
                  amountMinor,
                  reason: 'Synthetic cash request',
                })
              ).body;
            const a = await propose(1200);
            assert.equal(
              (
                await api(sb, P.support, 'POST', '/v1/ops/approvals/' + a.requestId + '/decisions', {
                  decision: 'approve',
                  termsHash: a.termsHash,
                })
              ).body.status,
              'approved',
            );
            sb.fake.scriptRefunds(mode === 'lostrefund' ? 'lost_response' : 'fail');
            await drain(sb);
            const failed = (await pool.query('SELECT id,status FROM refunds')).rows[0];
            row.initial = failed;
            if (mode === 'lostrefund') {
              sb.clock.advance(60000);
              await drain(sb);
              assert.equal(sb.fake.calls.createRefund.length, 2);
              assert.deepEqual(sb.fake.calls.createRefund[0], sb.fake.calls.createRefund[1]);
              row.identical = true;
            } else {
              assert.equal(failed.status, 'failed');
              row.refused = [];
              for (const amount of [1000, 1200]) {
                const reply = await propose(amount);
                assert.equal(reply.error.code, 'exceeds_refundable');
                assert.equal(reply.error.refundableMinor, 920);
                row.refused.push([amount, reply.error.refundableMinor]);
              }
              if (mode === 'allocate') {
                const captured = (await attempts())[0].id;
                const allocate = () =>
                  withTx(pool, (tx) =>
                    requestRefund(tx, {
                      remedyKey: randomUUID(),
                      sellerOrderId: id,
                      attemptId: captured,
                      amountMinor: 920,
                      currency: 'USD',
                      reason: 'Synthetic competing allocation',
                      now: sb.clock.now(),
                    }),
                  );
                const lock = await pool.connect();
                let work;
                try {
                  await lock.query('BEGIN');
                  await lock.query('SELECT id FROM payment_attempts WHERE id=$1 FOR UPDATE', [captured]);
                  const pid = (await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid;
                  work = Promise.allSettled([allocate(), allocate()]);
                  for (let i = 0; i < 150; i++) {
                    const peers = (
                      await pool.query(
                        "SELECT pid,pg_blocking_pids(pid) blockers FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%payment_attempts%FOR UPDATE%'",
                      )
                    ).rows;
                    if (peers.length === 2 && peers.some((p) => p.blockers.includes(pid))) {
                      row.lock = { pid, peers };
                      break;
                    }
                    await wait(25);
                  }
                } finally {
                  await lock.query('ROLLBACK');
                  lock.release();
                }
                row.outcomes = (await work).map((r) => r.status).sort();
                assert(row.lock);
                assert.deepEqual(row.outcomes, ['fulfilled', 'rejected']);
                row.reserved = (
                  await pool.query('SELECT amount_minor FROM refund_reservations ORDER BY amount_minor')
                ).rows.map((r) => r.amount_minor);
                assert.deepEqual(row.reserved, [920, 1200]);
                return;
              }
              const retry = (person: string) =>
                api(
                  sb,
                  person,
                  'POST',
                  '/v1/ops/refunds/' + failed.id + '/retry',
                  { reason: 'Verified synthetic failure' },
                  { idempotencyKey: 'synthetic-resend-auto13' },
                );
              row.deniedSupport = (await retry(P.support)).status;
              assert([403, 404].includes(row.deniedSupport));
              const sent = await retry(P.founderA);
              assert.equal(sent.status, 201);
              assert.deepEqual((await retry(P.founderA)).body, sent.body);
              row.replayed = true;
              await drain(sb);
            }
            row.states = (await pool.query('SELECT status,reservation_id FROM refunds ORDER BY attempt_no')).rows;
            assert.equal(row.states.at(-1).status, 'settled');
            assert.equal(new Set(row.states.map((r: any) => r.reservation_id)).size, 1);
            await view('refunded', 'Picked up', 'Picked up');
            await trail();
            return;
          }
          if (cash || mode === 'reserve' || mode === 'lock' || mode === 'events') {
            if (mode === 'events') {
              const ref = await pi(),
                key = 'evt_repeat_' + id;
              row.responses = [];
              for (let i = 0; i < 12; i++) {
                const e = await deliverEvent(sb, 'charge.updated', ref, i < 10 ? key : undefined);
                row.responses.push(e.status);
                assert(e.status >= 200 && e.status < 300);
                await drain(sb);
              }
              assert.equal(sb.fake.chargeCount(), 1);
            }
            if (mode === 'lock') {
              row.stage = 'lock';
              const route = path + '/handoff-code';
              const proof = (await api(sb, P.buyer1, 'GET', route)).body.code;
              row.privateReads = await Promise.all(
                [P.makerA, P.buyer2, P.support].map(
                  async (person) => (await api(sb, person, 'GET', route)).status,
                ),
              );
              assert.deepEqual(row.privateReads, [404, 404, 404]);
              const send = (code: string) => post('handoffs/code', { code }, P.makerA);
              row.errors = [];
              for (let i = 0; i < 5; i++) {
                const r = await send(proof === '000000' ? '000001' : '000000');
                row.errors.push(r.body.error.code);
              }
              sb.clock.advance(899999);
              row.locked = (await send(proof)).status;
              assert.equal(row.locked, 429);
              await view('locked', 'Confirmed', 'Confirmed: ready for pickup');
              sb.clock.advance(1);
              const arabic = proof.replace(/[0-9]/g, (d: string) => String.fromCharCode(1632 + Number(d)));
              await m.getByRole('button', { name: 'Enter pickup code' }).click();
              await m.getByLabel('Customer code').fill(arabic);
              const completed = m.waitForResponse(
                (r) => r.url().endsWith('/handoffs/code') && r.request().method() === 'POST',
              );
              await m.getByRole('button', { name: 'Complete pickup' }).click();
              row.unlocked = (await completed).status();
              assert.equal(row.unlocked, 200);
            } else {
              for (const who of [P.buyer1, P.makerA]) await post('handoffs/confirm', {}, who);
            }
            await drain(sb);
            if (cash || mode === 'reserve') {
              row.stage = 'proposal';
              const amount = cash || 1200;
              const propose = (amountMinor: number) =>
                api(sb, P.support, 'POST', '/v1/ops/approvals/manual-refunds', {
                  orderId: id,
                  amountMinor,
                  reason: 'Synthetic packaging adjustment',
                });
              const a = (await propose(amount)).body;
              row.request = a.requestId;
              row.slots = a.requiredSlots;
              row.revision = a.revision;
              assert.deepEqual(
                a.requiredSlots,
                amount <= 1500
                  ? [['SUP', 'LEAD', 'OWN']]
                  : amount <= 7500
                    ? [['LEAD', 'OWN']]
                    : [amount > 25000 ? ['OWN'] : ['LEAD', 'OWN'], ['FIN']],
              );
              const decide = async (who: string) => {
                const res = await api(sb, who, 'POST', '/v1/ops/approvals/' + a.requestId + '/decisions', {
                  termsHash: a.termsHash,
                  decision: 'approve',
                });
                return [res.status, res.body.status ?? res.body.error?.code];
              };
              row.lower = await decide(amount <= 1500 ? P.buyer2 : P.support);
              assert(row.lower[0] >= 400);
              if (amount > 7500) {
                row.first = await decide(P.founderA);
                assert.equal(row.first[1], 'pending');
                row.double = await decide(P.founderA);
                assert.equal(row.double[1], 'same_person_already_approved');
                await drain(sb);
                assert.equal(sb.fake.calls.createRefund.length, 0);
                // Use an independent synthetic Finance person to fill the remaining slot.
                await pool.query(
                  "INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
                  [P.support, S.markets.pilot, sb.clock.now()],
                );
              }
              row.final = await decide(amount <= 1500 || amount > 7500 ? P.support : P.founderB);
              assert.equal(row.final[1], 'approved');
              assert.equal(sb.fake.calls.createRefund.length, 0);
              if (!cash) sb.fake.scriptRefunds('fail');
              await drain(sb);
              if (!cash) {
                const failed = (await pool.query('SELECT id,status FROM refunds')).rows[0];
                assert.equal(failed.status, 'failed');
                row.remaining = (await propose(921)).body.error.refundableMinor;
                assert.equal(row.remaining, 920);
                await view('reserved', 'Picked up', 'Picked up');
                row.resend = (
                  await api(sb, P.founderA, 'POST', '/v1/ops/refunds/' + failed.id + '/retry', {
                    reason: 'Synthetic confirmed failure',
                  })
                ).status;
                assert.equal(row.resend, 201);
                await drain(sb);
              }
              row.refunds = (
                await pool.query('SELECT reservation_id,status FROM refunds ORDER BY attempt_no')
              ).rows;
              assert.equal(new Set(row.refunds.map((r: any) => r.reservation_id)).size, 1);
              assert.equal(row.refunds.at(-1).status, 'settled');
              assert.equal(sb.fake.calls.createRefund.length, cash ? 1 : 2);
            }
            await view('earned', 'Picked up', 'Picked up');
            if (cash || mode === 'reserve') {
              const expected = cash || 1200;
              assert(row.views.at(-1).refunds.some(([amount, s]: any) => amount === expected && s === 'settled'));
              row.receipt = await b.locator('.receipt h3 + p').allInnerTexts();
              assert((await b.locator('.receipt').innerText()).includes((expected / 100).toFixed(2)));
            }
            row.totals = await statement();
            assert.equal(row.totals.earnedMinor, cash ? 25200 : 1680);
            assert.deepEqual(await stock(), { on_hand: 0, held: 0 });
            await trail();
            return;
          }
          if (['fees', 'fee75', 'import', 'cent', 'later', 'same'].includes(mode)) {
            const day = '2026-12-07';
            const ref = await pi();
            const tx = (await sb.fake.listTransactions({ from: new Date(day), to: new Date('2026-12-10') })).find(
              (t) => t.objectId === ref,
            )!;
            row.transaction = tx.transactionId;
            row.runs = [];
            const run = async (date = day) => {
              const f = await staff();
              await f.locator('input[type=date]').fill(date);
              const response = f.waitForResponse(
                (r) => r.request().method() === 'POST' && r.url().endsWith('/reconciliation/runs'),
              );
              await f.getByRole('button', { name: 'Run reconciliation', exact: true }).click();
              const result = await (await response).json();
              await f.locator('.ops-run').waitFor();
              const display = await f.locator('.ops-run dd').allTextContents();
              row.runs.push({
                date,
                display,
                matched: result.matched,
                exceptions: result.openExceptions.map((x: any) => [x.id, x.kind]),
                ledger: result.ledger,
              });
              assert.equal(display[0], result.runId);
              assert.equal(Number(display[4]), result.matched);
              assert.equal(Number(display[5]), result.openExceptions.length);
              await f.close();
              return result;
            };
            if (mode === 'cent') {
              assert.equal((await run()).matched, 1);
              const explain = (actor: string, issue: string) =>
                api(sb, actor, 'POST', '/v1/ops/reconciliation/exceptions/' + issue + '/explain', {
                  explanation: 'Reviewed one cent synthetic fee change',
                  feeCorrectionMinor: 1,
                });
              sb.fake.setFee(tx.transactionId, 92);
              const issue = (await run()).openExceptions[0];
              assert.equal(issue.ownerRole, 'FIN');
              assert.equal((await run()).openExceptions[0].id, issue.id);
              row.support = (await explain(P.support, issue.id)).status;
              assert.equal(row.support, 403);
              assert.equal((await explain(P.founderA, issue.id)).status, 200);
              assert.equal((await run()).openExceptions.length, 0);
              sb.fake.setFee(tx.transactionId, 93);
              const changed = (await run()).openExceptions[0];
              assert.notEqual(changed.id, issue.id);
              await view('paid', 'Confirmed', 'Confirmed: ready for pickup');
              await trail();
              assert.equal(row.journals.filter((j: any) => j[1] === 'reconciliation_correction').length, 1);
              return;
            }
            if (mode === 'later' || mode === 'same') {
              if (mode === 'later') sb.fake.setReportedAt(ref, new Date('2026-12-10T12:00:00Z'));
              sb.fake.setAvailableAt(
                ref,
                new Date(mode === 'later' ? '2026-12-10T12:00:00Z' : '2026-12-09T12:00:00Z'),
              );
              assert.equal((await run()).openExceptions[0].kind, 'missing_provider');
              sb.clock.set(mode === 'later' ? '2026-12-11T12:00:00Z' : '2026-12-09T12:00:00Z');
              if (mode === 'later') assert.equal((await run('2026-12-10')).matched, 1);
              const back = await run();
              assert.equal(back.matched, mode === 'later' ? 0 : 1);
              assert.equal(back.openExceptions.length, 0);
              assert.deepEqual((await run()).ledger, back.ledger);
              await trail();
              return;
            }
            if (mode === 'import') {
              sb.fake.setReportedAt(ref, new Date('2026-12-08T05:00:00Z'));
              sb.fake.setAvailableAt(ref, new Date('2026-12-09T12:00:00Z'));
              assert.equal((await run()).openExceptions[0].kind, 'missing_provider');
              sb.clock.set('2026-12-09T12:00:00Z');
              assert.equal((await run('2026-12-08')).matched, 1);
              const again = await run();
              assert.equal(again.openExceptions.length, 0);
              assert.deepEqual((await run()).ledger, again.ledger);
              await b.close();
              await m.close();
            } else {
              const v = (await getOrderAs(sb, P.makerA, id)).body.version;
              assert.equal(
                (
                  await post(
                    'maker-cancel',
                    { expectedVersion: v, reason: 'Synthetic cancellation', disposition: 'waste' },
                    P.makerA,
                  )
                ).status,
                200,
              );
              await drain(sb);
              assert.equal((await run()).matched, 2);
              row.adjustments = [];
              for (const fee of [70, mode === 'fee75' ? 75 : 91]) {
                sb.fake.setFee(tx.transactionId, fee);
                const delta = fee === 70 ? -21 : fee - 70;
                const issue = (await run()).openExceptions[0];
                const explain = () =>
                  api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/exceptions/' + issue.id + '/explain', {
                    explanation: 'Synthetic reported fee reviewed',
                    feeCorrectionMinor: delta,
                  });
                assert.equal((await explain()).status, 200);
                assert.equal((await explain()).status, 409);
                const totals = await statement();
                row.adjustments.push(totals);
                assert.equal(totals.ledgerOwedToMakerMinor, -fee);
              }
              await view('reversed', 'Canceled', 'Canceled');
            }
            await trail();
            return;
          }
          throw Error('unknown mode');
        } finally {
          await Promise.all(browser.contexts().map((c) => c.close()));
          await sb.app.close();
        }
      });
      row.status = 'PASS';
    } catch (e: any) {
      row.error = [
        e.name,
        e.code,
        e.stack
          ?.split('\n')
          .find((l: string) => l.match(/(run|basket|restore|keyboard|calendar)\.mts:/))
          ?.trim()
          .split(/(run|basket|restore|keyboard|calendar)\.mts:/)
          .pop(),
      ];
      process.exitCode = 1;
    }
    writeFileSync(dir + '/' + mode + '.json', JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });
    console.log(mode, row.status, row.stage, row.error);
  }
} finally {
  next.kill();
  await browser.close();
}
