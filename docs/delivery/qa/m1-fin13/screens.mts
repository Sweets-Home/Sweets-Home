import { existsSync } from 'node:fs';
import { placeConfirmedOrder } from '../../../../apps/api/src/sandbox/driver';
import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import { randomUUID } from 'node:crypto';
import { api, createSandbox, drain, setupPayment } from '../../../../apps/api/src/sandbox/driver';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const [label, ...cases] = process.argv.slice(2);
assert(label && cases.length && [label, ...cases].every((n) => /^[a-z0-9-]+$/.test(n)));
const dir = resolve('docs/delivery/qa/m1-fin13', label);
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
          const staff = async () => {
            const f = await sign('Founder A');
            await f.goto(web + '/en/ops');
            return f;
          };

          if (['spring', 'fall', 'december'].includes(mode)) {
            await (await import('../m1-auto13/calendar.mts')).calendar({ sb, row });
            for (const expected of [row.runs[1], row.runs[3]]) {
              const date = expected.date;
              row.stage = 'web ' + date;
              const f = await staff();
              await f.locator('input[type=date]').fill(date);
              const response = f.waitForResponse(
                (r) => r.request().method() === 'POST' && r.url().endsWith('/reconciliation/runs'),
              );
              await f.getByRole('button', { name: 'Run reconciliation', exact: true }).click();
              const result = await (await response).json();
              await f.locator('.ops-run').waitFor();
              const display = await f.locator('.ops-run dd').allTextContents();

              row.views.push(display);
              assert.equal(display[0], result.runId);
              assert.equal(display[1], date);
              assert.equal(display[2], 'America/New_York');
              assert(display[3].includes(expected.rangeFrom) && display[3].includes(expected.rangeTo));
              assert.equal(Number(display[4]), expected.matched);
              assert.equal(Number(display[5]), 0);
              assert.equal(result.importedNew, 0);
              assert.deepEqual(result.ledger, expected.ledger);
              await f.locator('.ops-run').screenshot({ path: dir + '/' + mode + date + '.png' });
            }
            return;
          }
          assert.equal(mode, 'refund');
          row.events = [];
          const people: any = { sup: P.support, platform: P.founderA };
          const big = false;
          const sql = async (q: string, args: any[] = []) => (await pool.query(q, args)).rows;
          await setupPayment(sb, P.buyer1);
          const id = (row.order = await placeConfirmedOrder(sb, P.buyer1, {
            makerId: C.makers.a,
            makerPersonId: P.makerA,
            listingVersionId: C.versions.brownies,
            quantity: big ? 15 : 1,
            expectedTotalMinor: big ? 31800 : 2120,
          }));
          const call = async (who: string, tag: string, url: string, body?: any, key?: string) => {
            const r = await api(sb, people[who], body ? 'POST' : 'GET', url, body, { idempotencyKey: key });
            const v = r.body.error ?? r.body;
            row.events.push({
              who,
              tag,
              http: r.status,
              code: v.code,
              state: v.status,
              aggregate: v.aggregateMinor,
              slots: v.requiredSlots,
              revision: v.revision,
              remaining: v.refundableMinor,
              request: v.requestId,
              replayed: r.headers['idempotent-replayed'],
              imported: v.imported,
              matched: v.matched,
              run: v.runId,
            });
            return r;
          };
          const propose = (n: number, kind = 'manual-refunds') =>
            call('sup', 'propose-' + n, '/v1/ops/approvals/' + kind, {
              orderId: id,
              amountMinor: n,
              reason: 'Synthetic adjustment',
            });
          const decide = (who: string, a: any, key?: string) =>
            call(
              who,
              'decision',
              '/v1/ops/approvals/' + a.requestId + '/decisions',
              { termsHash: a.termsHash, decision: 'approve' },
              key,
            );
          const count = () => sb.fake.calls.createRefund.length;
          const state = async () => {
            await drain(sb);
            await drain(sb);
            return count();
          };
          const pi = (await sql('SELECT provider_object_id AS ref FROM payment_attempts'))[0].ref;
          row.payment = pi;
          row.stage = 'exercise';

          for (const person of [P.buyer1, P.makerA])
            assert.equal(
              (await api(sb, person, 'POST', '/v1/orders/' + id + '/handoffs/confirm', {})).status,
              200,
            );
          const b = await sign('Buyer One');
          const check = async (stage: string) => {
            row.stage = stage;
            await b.goto(web + '/en/orders/' + id);
            await b.locator('.receipt').waitFor();
            const receipt = await b.locator('.receipt').innerText();
            const refunds = await sql(
              'SELECT id,status,reservation_id,provider_object_id FROM refunds ORDER BY attempt_no',
            );
            const ledger = await sql(
              'SELECT j.id,j.kind,sum(p.amount_minor) balance FROM journals j JOIN postings p ON p.journal_id=j.id GROUP BY j.id ORDER BY j.id',
            );
            row.views.push({
              stage,
              refunds,
              ledger,
              labels: receipt.split('\n').filter((x) => /refund|12\.00|21\.20/i.test(x) && !/[0-9]{4}/.test(x)),
            });
            assert(ledger.every((j) => Number(j.balance) === 0));
            assert.equal(refunds.length, stage === 'failed' ? 1 : 2);
            await b.locator('.receipt').screenshot({ path: dir + '/' + stage + '.png' });
            if (process.env.QA_PHONE === '1') {
              console.log(stage, id);
              while (!existsSync(dir + '/' + stage + '.go')) await wait(400);
            }
          };
          const a = (await propose(1200)).body;
          assert.equal((await decide('sup', a)).body.status, 'approved');
          sb.fake.scriptRefunds('fail');
          assert.equal(await state(), 1);

          await check('failed');
          const failed = (await sql("SELECT id FROM refunds WHERE status='failed'"))[0].id;
          const retry = (who: string, k: string) =>
            call(
              who,
              'retry',
              '/v1/ops/refunds/' + failed + '/retry',
              { reason: 'Synthetic verified failure' },
              k,
            );
          const key = randomUUID();
          const r = await retry('platform', key);
          assert.equal(r.status, 201);
          assert.equal(await state(), 2);
          await check('settled');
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

          await trail();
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
          .find((l: string) => l.match(/(screens|run|basket|restore|keyboard|calendar)\.mts:/))
          ?.trim()
          .split(/(screens|run|basket|restore|keyboard|calendar)\.mts:/)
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
