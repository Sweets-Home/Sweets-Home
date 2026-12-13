import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import {
  api,
  createSandbox,
  drain,
  setupPayment,
  accept,
  checkoutOne,
  getOrderAs,
} from '../../../../apps/api/src/sandbox/driver';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const [label, ...cases] = process.argv.slice(2);
assert(label && cases.length && [label, ...cases].every((n) => /^[a-z0-9-]+$/.test(n)));
const dir = resolve('docs/delivery/qa/m1-cross13', label);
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
  ap = 33821,
  web = 'http://127.0.0.1:' + wp,
  base = 'http://127.0.0.1:' + ap;
process.env.CORS_ORIGINS = web;
process.env.BUILD_ID = 'native13-' + source.slice(0, 8);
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

  assert.deepEqual(cases, ['dual']);
  await withOwnedSandboxDatabase(async (pool, config, owner) => {
    await withTx(pool, seedWorld);
    const sb = await createSandbox({ pool, config }),
      P = S.people;
    const log: any = { source, db: owner.dbName, edge: browser.version(), steps: [], posts: [] };
    const b = await browser.newPage();
    b.setDefaultTimeout(25000);
    const btn = (p: any, name: string) => p.getByRole('button', { name, exact: true });
    const shot = (p: any, name: string) => p.locator('main').screenshot({ path: dir + '/' + name + '.png' });
    const add = async (p: any, name: string) => {
      await p.goto(web + '/en');
      await p.getByRole('link', { name, exact: true }).click();
      await btn(p, 'Add to basket').click();
      await p.getByText('Added to basket', { exact: true }).waitFor();
    };

    let gate = false,
      unlock = () => {},
      webSent: Promise<void> | undefined;
    try {
      const barrier = Promise.withResolvers<void>();
      unlock = barrier.resolve;
      sb.app.addHook('preHandler', async (req) => {
        if (!gate || req.method !== 'POST' || req.url !== '/v1/checkouts') return;
        const intent = (req.body as any)?.clientIntentId;
        assert.match(intent, /^[0-9a-f-]{36}$/);
        log.posts.push({ intent, at: new Date(), surface: req.headers.origin === web ? 'web' : 'other' });
        if (gate) {
          if (log.posts.length === 2) unlock();
          await Promise.race([barrier.promise, wait(90000)]);
        }
      });
      await setupPayment(sb, P.buyer1);
      sb.fake.scriptCharges('lost_response');
      const first = await checkoutOne(sb, P.buyer1, {
        makerId: C.makers.a,
        listingVersionId: C.versions.brownies,
        expectedTotalMinor: 2120,
      });
      assert.equal(first.status, 201);
      const id = (log.first = first.body.orders[0].sellerOrderId);
      sb.clock.advance(300000);
      await drain(sb);
      assert.equal((await accept(sb, P.makerA, id)).status, 202);
      await drain(sb);
      const extra = await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
        quantity: 2,
        reason: 'Isolated race',
      });
      assert.equal(extra.status, 200);
      await sb.app.listen({ host: '127.0.0.1', port: ap });
      const sign = async () => {
        await b.goto(web + '/en/sign-in');
        await b.getByRole('button', { name: /Buyer One/ }).click();
        await b.getByRole('heading', { name: 'Desserts near you' }).waitFor();
      };
      const order = async (key: string, ref: string, pattern: RegExp) => {
        await b.goto(web + '/en/orders/' + ref);
        await b.getByText(pattern).first().waitFor();
        await shot(b, key);
      };
      const query = async (sql: string) => (await pool.query(sql)).rows;
      let command = 'start';
      for (let seq = 1; ; seq++) {
        const row: any = { seq, command, at: new Date() };
        try {
          if (command === 'web') {
            await sign();
            await order('verifying', id, /Payment being verified/i);
          }
          if (command === 'recover') {
            sb.clock.advance(60000);
            await drain(sb);
            await order('confirmed', id, /Confirmed/i);
          }
          if (command === 'prepare') {
            await add(b, 'Brownie tray');
            await b.goto(web + '/en/basket');
            await b.locator('.basket-line').first().waitFor();
            await btn(b, 'Set up a test card').click();
            await btn(b, 'Review').click();
            await btn(b, 'Place request').waitFor();
            await shot(b, 'ready');
          }
          if (command === 'arm') {
            gate = true;
            webSent = btn(b, 'Place request')
              .click()
              .catch(() => {
                log.webClickFailed = true;
              });
            await wait(700);
          }
          if (command === 'finish') {
            unlock();
            await webSent;
            await wait(2400);
            await shot(b, 'race');
            gate = false;
          }
          if (command === 'accept') {
            sb.clock.advance(300000);
            await drain(sb);
            const orders = await query("SELECT id FROM seller_orders WHERE status='maker_pending'");
            assert.equal(orders.length, 1);
            row.accept = (await accept(sb, P.makerA, orders[0].id)).status;
            await drain(sb);
            await order('second', orders[0].id, /Confirmed/i);
          }
          if (command === 'maker') {
            const ref = (await query("SELECT id FROM seller_orders WHERE id<>'" + id + "'"))[0].id;
            row.maker = (await api(sb, P.makerA, 'POST', '/v1/orders/' + ref + '/handoffs/confirm', {})).status;
            await drain(sb);
            await order('pickup', ref, /Picked up|Completed/i);
          }
          if (command === 'inspect') await shot(b, 'inspect' + seq);
          if (command === 'release') {
            sb.clock.advance(300000);
            await drain(sb);
          }
          if (command === 'check') await drain(sb);
        } catch (e: any) {
          row.blocked = e.name;
          row.line = e.stack
            ?.split('\n')
            .find((s: string) => s.includes('dual.mts:'))
            ?.split('dual.mts:')
            .pop();
          await shot(b, 'blocked' + seq).catch(() => {});
        }
        row.orders = await query('SELECT id,status FROM seller_orders ORDER BY id');
        row.attempts = await query(
          'SELECT seller_order_id,id,status,amount_minor,provider_object_id FROM payment_attempts ORDER BY id',
        );
        row.stock = await query('SELECT listing_id,on_hand,held FROM stock_items ORDER BY listing_id');
        row.handoffs = await query('SELECT seller_order_id,method FROM handoffs');
        row.otherBuyer = await Promise.all(
          row.orders.map(async (o: any) => (await getOrderAs(sb, P.buyer2, o.id)).status),
        );
        row.posts = log.posts.length;
        log.steps.push(row);
        writeFileSync(dir + '/readback.json', JSON.stringify(log, null, 2) + '\n');
        console.log(seq, command, row.blocked ?? 'ready');
        const path = dir + '/step-' + seq + '.txt';
        while (!existsSync(path)) await wait(250);
        command = readFileSync(path, 'utf8').trim();
        if (command === 'stop') break;
      }
    } finally {
      unlock();
      await sb.app.close();
    }
  });
} finally {
  next.kill();
  await browser.close();
}
