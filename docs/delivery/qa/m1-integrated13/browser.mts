import { loadActor } from '../../../../apps/api/src/modules/identity/actor';
import { reviseListing, publishListing } from '../../../../apps/api/src/modules/catalog/listings';
import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import { api, createSandbox, setupPayment } from '../../../../apps/api/src/sandbox/driver';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const [label, ...cases] = process.argv.slice(2);
assert(label && cases.length && [label, ...cases].every((n) => /^[a-z0-9-]+$/.test(n)));
const dir = resolve('docs/delivery/qa/m1-integrated13', label);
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

          assert(
            ['town', 'cross', 'before', 'after', 'tabs', 'nolocks', 'same', 'guest', 'peanut', 'price'].includes(
              mode,
            ),
          );
          const extra = await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
            quantity: 1,
            reason: 'Isolated two-tray QA',
          });
          assert.equal(extra.body.onHand, 2);
          await setupPayment(sb, P.buyer1);
          const pages: any[] = [];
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
            if (mode === 'nolocks' || mode === 'same')
              await shared.addInitScript(() =>
                Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }),
              );
            for (let i = 0; i < 2; i++) {
              const ctx = shared;
              const p = await ctx.newPage();
              pages.push(p);
              p.setDefaultTimeout(18000);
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

            const move = async () =>
              assert.equal(
                (await api(sb, P.makerA, 'PUT', '/v1/makers/me', { locality: 'Nottingham, MD' })).status,
                200,
              );
            const actions = async (p: any) => p.locator('main button,main a').allTextContents();
            if (mode === 'guest') {
              const guest = await browser.newPage();
              await guest.goto(web + '/en');
              await guest.getByRole('link', { name: 'Brownie tray', exact: true }).click();
              await guest.getByRole('heading', { name: 'Brownie tray' }).waitFor();
              const body = await guest.locator('main').innerText();
              row.publicOnly = body.includes('Perry Hall') && !/Synthetic Way|PRIVATE-PICKUP/i.test(body);
              assert(row.publicOnly);
              await shot(guest, 'listing');
              await guest.close();
            } else if (mode === 'town') {
              await add(b, 'Brownie tray');
              await basket(b);
              await btn(b, 'Set up a test card').click();
              await move();
              await btn(b, 'Review').click();
              await btn(b, 'Place request').waitFor();
              const content = await b.locator('main').innerText();
              row.newTown = content.includes('Nottingham');
              row.price = content.includes('21.20');
              await shot(b, 'first');
              assert(row.newTown && row.price);
              assert.equal(posts.length, 0);
            } else if (['cross', 'peanut', 'price'].includes(mode)) {
              await review(b);
              await withTx(pool, async (tx) => {
                const now = sb.clock.now(),
                  actor = await loadActor(tx, P.makerA, now);
                await reviseListing(
                  tx,
                  actor,
                  C.listings.brownies,
                  mode === 'price'
                    ? { priceMinor: 2200 }
                    : mode === 'peanut'
                      ? { allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'] }
                      : { crossContact: ['sesame', 'hazelnut'] },
                  now,
                );
                await publishListing(tx, actor, C.listings.brownies, now);
              });
              await btn(b, 'Place request').click();
              await btn(b, 'Review updated offer').waitFor();
              row.actions = await actions(b);
              row.stale = await state();
              await shot(b, 'stale');
              assert.equal(row.stale.orders.length, 0);
              await btn(b, 'Review updated offer').click();
              await btn(b, 'Place request').waitFor();
              await shot(b, 'revised');
              const reviewText = await b.locator('main').innerText();
              assert(reviewText.includes(mode === 'peanut' ? 'peanut' : mode === 'price' ? '23.32' : 'hazelnut'));
              assert.equal((await state()).orders.length, 0);
              await btn(b, 'Place request').click();
              await wait(2500);
              assert.equal((await state()).orders.length, 1);
              await shot(b, 'sent');
            } else if (mode === 'tabs' || mode === 'nolocks' || mode === 'same') {
              row.locks = await b.evaluate(() => !!navigator.locks);
              assert.equal(row.locks, mode === 'tabs');
              await Promise.all([
                add(b, 'Brownie tray'),
                add(q, mode === 'same' ? 'Brownie tray' : 'Ghorayeba box'),
              ]);
              await Promise.all(pages.map(basket));
              await wait(800);
              row.lines = await Promise.all(pages.map(quantities));
              await shot(b, 'cart');
              for (const a of row.lines)
                assert.deepEqual(
                  a.sort(),
                  mode === 'same'
                    ? [['Brownie tray', '2']]
                    : [
                        ['Brownie tray', '1'],
                        ['Ghorayeba box', '1'],
                      ],
                );

              await Promise.all(pages.map((p) => btn(p, 'Set up a test card').click()));
              await Promise.all(pages.map((p) => btn(p, 'Review').click()));
              await Promise.all(pages.map((p) => btn(p, 'Place request').waitFor()));
              row.stage = 'submit';
              await Promise.all(pages.map((p) => btn(p, 'Place request').click()));
              await wait(4000);
              row.clientActions = await Promise.all(pages.map(actions));
              await shot(q, 'second');
              await b.reload();
              await wait(2000);
              await shot(b, 'reopened');
              const final = await state();
              row.claims = final;
              assert.equal(final.orders.length, mode === 'same' ? 1 : 2);
              assert.equal(new Set(posts.map((x) => x.clientIntentId)).size, 1);
              assert.deepEqual(
                final.stock.map((x: any) => x.held),
                mode === 'same' ? [2, 0, 0] : [1, 0, 1],
              );
            } else {
              sb.clock.advance(8 * 3600000 - 3000);
              await review(b);
              let first = true;
              row.responses = [];
              await b.route('**/v1/checkouts', async (r: any) => {
                if (!first || r.request().method() !== 'POST') return r.continue();
                first = false;
                if (mode === 'before') sb.clock.advance(4000);
                const response = await r.fetch();
                row.responses.push(response.status());
                if (mode === 'after') {
                  sb.clock.advance(4000);
                  return r.abort();
                }
                await r.fulfill({ response });
              });
              await btn(b, 'Place request').click();
              await wait(2100);
              row.first = await state();
              row.actions = await actions(b);
              await shot(b, 'first');
              assert.equal(row.responses[0], mode === 'before' ? 401 : 201);
              assert.equal(row.first.orders.length, mode === 'before' ? 0 : 1);
              const intent = posts[0].clientIntentId;
              const lookup = async (who: string) =>
                (await api(sb, who, 'GET', '/v1/checkout-intents/' + intent)).status;
              row.detail = await lookup(P.buyer1);
              row.other = await lookup(P.buyer2);
              assert.equal(row.other, 404);
              assert.equal(row.detail, mode === 'before' ? 404 : 200);
              row.stage = 'return';
              await b.goto(web + '/en/sign-in');
              await b.getByRole('button', { name: /Buyer One/ }).click();
              await b.getByRole('heading', { name: 'Desserts near you' }).waitFor();
              await b.goto(web + '/en/basket');
              await wait(1500);
              row.returned = await actions(b);
              await shot(b, 'returned');
              if (await btn(b, 'Recover earlier request').isVisible())
                await btn(b, 'Recover earlier request').click();
              await wait(1200);
              row.recovered = await actions(b);
              if (mode === 'before') {
                if (await btn(b, 'Review').isVisible()) await btn(b, 'Review').click();
                if (await btn(b, 'Place request').isVisible()) await btn(b, 'Place request').click();
              }
              await wait(1300);
              row.last = await actions(b);
              await shot(b, 'last');
              assert.equal(new Set(posts.map((x) => x.clientIntentId)).size, 1);
              assert.equal((await state()).orders.length, 1);
              assert.equal(await lookup(P.buyer1), 200);
            }
            row.final = await state();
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
