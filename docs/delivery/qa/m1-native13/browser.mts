import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import { api, createSandbox, drain, setupPayment, accept } from '../../../../apps/api/src/sandbox/driver';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const [label, ...cases] = process.argv.slice(2);
assert(label && cases.length && [label, ...cases].every((n) => /^[a-z0-9-]+$/.test(n)));
const dir = resolve('docs/delivery/qa/m1-native13', label);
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
process.env.BUILD_ID = 'n13-' + source.slice(0, 8);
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

          assert(['edit', 'parallel'].includes(mode));
          const extra = await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
            quantity: 1,
            reason: 'Isolated two-tray QA',
          });
          assert.equal(extra.body.onHand, 2);
          await setupPayment(sb, P.buyer1);
          const pages = [];
          const btn = (p: any, name: string) => p.getByRole('button', { name, exact: true });
          const shot = (p: any, name: string) =>
            p.locator('main').screenshot({ path: dir + '/' + mode + '-' + name + '.png' });
          const add = async (p: any, name: string) => {
            await p.goto(web + '/en');
            await p.getByRole('link', { name, exact: true }).click();
            await btn(p, 'Add to basket').click();
            await p.getByText('Added to basket', { exact: true }).waitFor();
          };
          const quantities = async (p: any) =>
            p
              .locator('.basket-line')
              .evaluateAll((ls: any[]) =>
                ls.map((l) => [l.querySelector('strong').textContent, l.querySelector('bdi').textContent]),
              );
          const state = async () => ({
            orders: (await pool.query('SELECT id,status FROM seller_orders ORDER BY id')).rows,
            stock: (await pool.query('SELECT listing_id,on_hand,held FROM stock_items ORDER BY listing_id')).rows,
            charges: sb.fake.chargeCount(),
          });
          const posts: any[] = (row.posts = []);
          try {
            row.stage = 'authenticate both';
            const shared = await browser.newContext();
            for (let i = 0; i < 2; i++) {
              const ctx = i && mode === 'parallel' ? await browser.newContext() : shared;
              const p = await ctx.newPage();
              pages.push(p);
              p.setDefaultTimeout(45000);
              await p.goto(web + '/en/sign-in');
              await p.getByRole('button', { name: /Buyer One/ }).click();
              await p.getByRole('heading', { name: 'Desserts near you' }).waitFor();
              p.on('request', (r: any) => {
                if (r.url() === base + '/v1/checkouts' && r.method() === 'POST') {
                  const { clientIntentId, repeatOf } = r.postDataJSON();
                  posts.push({ page: i, clientIntentId, repeatOf });
                }
              });
            }
            const [b, q] = pages;
            const basket = async (p: any) => {
              await p.goto(web + '/en/basket');
              await p.locator('.basket-line').first().waitFor();
            };
            const review = async (p: any) => {
              await add(p, 'Brownie tray');
              await basket(p);
              await btn(p, 'Set up a test card').click();
              await btn(p, 'Review').click();
              await btn(p, 'Place request').waitFor();
            };
            const result = (p: any) => p.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
            row.stage = 'prepare';
            if (mode === 'edit') {
              await review(b);
              await basket(q);
              row.initial = await quantities(q);
              assert.deepEqual(row.initial, [['Brownie tray', '1']]);
              const hold = Promise.withResolvers<void>(),
                arrived = Promise.withResolvers<void>();
              await b.route('**/v1/checkouts', async (r: any) => {
                if (r.request().method() !== 'POST') return r.continue();
                const response = await r.fetch();
                row.http = response.status();
                arrived.resolve();
                await hold.promise;
                await r.fulfill({ response });
              });
              try {
                row.stage = 'barrier';
                await btn(b, 'Place request').click();
                await Promise.race([
                  arrived.promise,
                  wait(20000).then(() => {
                    throw Error('timeout');
                  }),
                ]);
                assert.equal(row.http, 201);
                row.held = await state();
                assert.equal(row.held.orders.length, 1);
                row.stage = 'change';
                await add(q, 'Ghorayeba box');
                await basket(q);
                await btn(q, 'Remove Ghorayeba box').waitFor();
                row.during = await quantities(q);
                await shot(q, 'during');
              } finally {
                hold.resolve();
              }
              row.stage = 'ack';
              await result(b);
              await shot(b, 'original');
              await btn(b, 'Continue browsing').click();
              await b.waitForURL((u: any) => u.pathname === '/en');
              await basket(q);
              row.after = await quantities(q);
              await shot(q, 'after');
              assert.deepEqual(row.after, row.during);
              assert(row.after.some((x: any) => x[0] === 'Ghorayeba box'));
              assert.equal(posts.length, 1);
              assert.deepEqual(await state(), row.held);
            } else {
              await Promise.all(pages.map(review));
              const barrier = Promise.withResolvers<void>();
              let count = 0;
              for (const p of pages)
                await p.route('**/v1/checkouts', async (r: any) => {
                  if (r.request().method() !== 'POST' || count === 2) return r.continue();
                  if (++count === 2) barrier.resolve();
                  await Promise.race([barrier.promise, wait(7000)]);
                  if (count < 2) return r.abort();
                  await r.continue();
                });
              row.stage = 'race';
              await Promise.all(pages.map((p) => btn(p, 'Place request').click()));
              await Promise.all(pages.map(result));
              assert.equal(new Set(posts.map((x) => x.clientIntentId)).size, 2);
              row.claimed = await state();
              assert.equal(row.claimed.orders.length, 1);
              const loser = (await b.getByText(/already sent from your other device/).count()) ? b : q;
              row.loser = pages.indexOf(loser);
              await loser.getByText(/already sent from your other device/).waitFor();
              await shot(loser, 'claimed');
              await btn(loser, 'Continue browsing').click();
              await loser.waitForURL((u: any) => u.pathname === '/en');
              row.stage = 'preserved basket';
              await loser
                .locator('nav')
                .getByRole('link', { name: /^Basket/ })
                .click();
              await btn(loser, 'Remove Brownie tray').waitFor();
              row.saved = await quantities(loser);
              assert.deepEqual(row.saved, [['Brownie tray', '1']]);
              await shot(loser, 'preserved');
              row.stage = 'fresh draft in same session';
              await btn(loser, 'Remove Brownie tray').click();
              await btn(loser, 'Remove Brownie tray').waitFor({ state: 'hidden' });
              await add(loser, 'Brownie tray');
              await basket(loser);
              row.fresh = await quantities(loser);
              assert.deepEqual(row.fresh, row.saved);
              await btn(loser, 'Set up a test card').click();
              await btn(loser, 'Review').click();
              await btn(loser, 'Send a new request').waitFor();
              await shot(loser, 'repeat');
              assert.equal(posts.length, 2);
              await btn(loser, 'Send a new request').click();
              await result(loser);
              assert.equal(posts.length, 3);
              assert.equal(posts[2].page, row.loser);
              assert.equal(posts[2].repeatOf, posts.find((x) => x.page !== row.loser).clientIntentId);
              row.repeat = await state();
              assert.equal(row.repeat.orders.length, 2);
              sb.clock.advance(300000);
              await drain(sb);
              for (const o of row.repeat.orders) assert.equal((await accept(sb, P.makerA, o.id)).status, 202);
              await drain(sb);
              row.final = await state();
              assert.equal(row.final.charges, 2);
              assert.equal(row.final.stock[0].held + row.final.stock[0].on_hand, 0);
            }
          } catch (e) {
            for (const [i, p] of pages.entries()) await shot(p, 'stop' + i).catch(() => {});
            throw e;
          }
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
          .find((s: string) => s.includes('browser.mts:'))
          ?.split('browser.mts:')
          .pop(),
      ];
      process.exitCode = 1;
    }
    console.log(mode, row.stage, row.status, row.error);
    writeFileSync(dir + '/' + mode + '.json', JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });
  }
} finally {
  next.kill();
  await browser.close();
}
