import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { SANDBOX_IDS as S } from './src/sandbox/seed';
import { api, type Sandbox } from './src/sandbox/driver';

export async function freePort() {
  const srv = createServer();
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  const address = srv.address();
  assert(address && typeof address === 'object');
  await new Promise<void>(r => srv.close(() => r()));
  return address.port;
}

export async function exercise(sb: Sandbox, orderId: string, folder: string) {
  const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE!).href);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
  const web = sb.deps.config.CORS_ORIGINS;
  const base = await sb.app.listen({ host: '127.0.0.1', port: 0 });
  const next = spawn(process.execPath, [resolve('../../node_modules/next/dist/bin/next'), 'dev', '--webpack',
    '--hostname', '127.0.0.1', '--port', new URL(web).port], {
    cwd: resolve('../web'), stdio: 'ignore', windowsHide: true,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', SAH_WEB_BACKEND: 'real',
      SAH_WEB_API_URL: base, SAH_WEB_MARKET_ID: S.markets.pilot },
  });
  const checks: string[] = [];
  try {
    for (let i = 0; i < 90; i++) {
      if (await fetch(web + '/en/sign-in').then(r => r.ok, () => false)) break;
      assert(next.exitCode === null && i < 89, 'Staged Next server unavailable');
      await wait(500);
    }
    async function login(name: RegExp, width: number) {
      const page = await browser.newPage({ viewport: { width, height: 920 } });
      page.setDefaultTimeout(30000);
      await page.route('**/*', (route: any) => {
        const origin = new URL(route.request().url()).origin;
        return origin === web || origin === base ? route.continue() : route.abort();
      });
      await page.goto(web + '/en/sign-in');
      await page.getByRole('button', { name }).click();
      await page.waitForURL((url: URL) => !url.pathname.includes('/sign-in'));
      return page;
    }
    const button = (p: any, name: string | RegExp) => p.getByRole('button', { name, exact: typeof name === 'string' });
    const orderPath = '/orders/' + orderId;
    const buyer = await login(/Buyer One/, 390);
    await buyer.goto(web + '/en' + orderPath);
    await button(buyer, 'Get order help').click();
    await button(buyer, 'Report a problem').click();
    await buyer.locator('input[name=lines]').first().check();
    const message = 'Packaging contained one fewer portion';
    await buyer.locator('[name=statement]').fill(message);
    const post = buyer.waitForResponse((r: any) => r.url().endsWith(orderPath + '/cases') && r.request().method() === 'POST');
    await button(buyer, 'Submit report').click();
    const opened = await post;
    assert.equal(opened.status(), 201);
    const { caseId } = await opened.json();
    assert(caseId);
    checks.push('buyer created one report');
    const maker = await login(/Maker A/, 1200);
    await maker.goto(web + '/en' + orderPath);
    await button(maker, 'Get order help').click();
    await maker.locator('button.resolution-line').filter({ hasText: 'Missing item' }).click();
    await maker.locator('.resolution-history summary').click();
    assert.equal(await maker.getByText(message).count(), 0);
    const detail = await api(sb, S.people.makerA, 'GET', '/v1/cases/' + caseId);
    assert.equal(detail.status, 200);
    assert(!JSON.stringify(detail.body).includes(message));
    checks.push('maker received a scoped projection');
    for (const locale of ['en','ar']) {
      await buyer.goto(web + '/' + locale + orderPath);
      const toggle = button(buyer, locale === 'en' ? 'Get order help' : /مساعدة/);
      await toggle.click();
      const item = button(buyer, locale === 'en' ? /Missing item/ : /منتج مفقود/).first();
      await item.waitFor();
      await item.click();
      await buyer.locator('.resolution-history summary').click();
      await buyer.getByText(message, { exact: false }).first().waitFor();
      const layout = await buyer.evaluate(() => ({
        dir: document.documentElement.dir, overflow: document.documentElement.scrollWidth - innerWidth,
      }));
      assert.equal(layout.dir, locale === 'ar' ? 'rtl' : 'ltr');
      assert(layout.overflow <= 1, 'Horizontal overflow ' + locale);
      const panel = buyer.locator('section.resolution');
      await panel.screenshot({ path: join(folder, locale + '-case.png') });
      checks.push(locale + ' buyer detail at 390px');
    }
    const cases = await api(sb, S.people.buyer1, 'GET', '/v1' + orderPath + '/cases');
    assert.equal(cases.body.cases.length, 1);
    return { browser: browser.version(), caseId, checks };
  } finally {
    await browser.close();
    if (next.exitCode === null) next.kill();
  }
}
