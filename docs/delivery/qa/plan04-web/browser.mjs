// Start an isolated Next development server. All API requests are intercepted with synthetic fixtures.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { fixtureCase, fixtureGovernance, fixtureIntent, fixtureMissingItem } from '../../../../packages/contracts/src/index.ts';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const c = fixtureCase();
const g = fixtureGovernance();
const { orderId, lineIds, caseId } = c.summary;
const marketId = c.marketId;
const synthetic = 'http://127.0.0.1:39395';
Object.assign(process.env, { NODE_ENV: 'development', NEXT_TELEMETRY_DISABLED: '1',
  SAH_WEB_BACKEND: 'real', SAH_WEB_API_URL: synthetic, SAH_WEB_MARKET_ID: marketId });
const { default: next } = await import('next');
const app = next({ dev: true, webpack: true, dir: resolve('apps/web'), hostname: '127.0.0.1' });
const sessionId = 'synthetic-checkout';
const order = {
  id: orderId, sessionId, status: 'completed', paymentStatus: 'succeeded', cancellationRequested: false, cancelReason: null,
  maker: { id: g.proposal.makerId, publicName: 'Cedar Bakery', locality: 'Nottingham' },
  method: 'pickup', currency: 'USD', items: [{ lineId: lineIds[0], listingId: 'synthetic', listingVersionId: 'synthetic-v1',
    title: 'Brownie tray', quantity: 4, unitPriceMinor: 1000, netMinor: 4000, ingredients: [], allergensDeclared: ['wheat'], crossContact: [] }],
  totals: { netProductMinor: 4000, deliveryMinor: 0, serviceFeeMinor: 240, taxMinor: 240, totalMinor: 4480 },
  deadlines: { bufferEndsAt: c.summary.handoffAt, responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'synthetic', amountMinor: 4480 }], refunds: [] },
  pickup: null, version: 7, createdAt: c.summary.handoffAt, confirmedAt: c.summary.handoffAt, completedAt: c.summary.handoffAt,
  nextActions: [], serverNow: c.summary.openedAt,
};
const paymentReview = { unresolvedPayments: [], refundsNeedingAttention: [], deadJobs: [], handoffReviews: [],
  pendingApprovals: [], reconciliationExceptions: [], checkoutAttention: [] };
const errors = [];
const shots = fileURLToPath(new URL('.', import.meta.url));
let server, browser;
try {
  await app.prepare();
  server = createServer(app.getRequestHandler());
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const web = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_BIN });
  async function screen(role, locale, path, width) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(20000);
    page.on('pageerror', e => errors.push(e.message));
    const personId = role === 'staff' ? '00000000-0000-4000-8000-000000000002'
      : role === 'maker' ? g.review.subjectPersonId : c.views.staff.events[0].actorId;
    const routes = {
      '/health': { status: 'ok', environment: 'test', build: 'synthetic' },
      ['/v1/markets/' + marketId]: { id: marketId, code: 'MD', name: 'Maryland', currency: 'USD', currencyExponent: 2,
        timezone: 'America/New_York', languages: ['en','ar'], checkoutEnabled: true },
      '/v1/me': { personId, displayName: 'Demo', preferredLanguage: locale,
        grants: role === 'staff' ? [{ role: 'OWN', marketId: null, expiresAt: null }] : [] },
      '/v1/checkout-intents': { intents: [fixtureIntent({ sessionId, marketId, orders: [{
        ...fixtureIntent().orders[0], sellerOrderId: orderId, makerId: order.maker.id,
        currentStatus: 'completed', totalMinor: 4480, chargedMinor: 4480,
      }] })], nextCursor: null, serverNow: order.serverNow },
      '/v1/maker/orders': { orders: [order] },
      ['/v1/orders/' + orderId]: order,
      ['/v1/orders/' + orderId + '/cases']: { cases: [c.summary] },
      ['/v1/orders/' + orderId + '/missing-items']: fixtureMissingItem().receipt,
      ['/v1/cases/' + caseId]: c.views[role],
      '/v1/ops/payment-review': paymentReview,
      '/v1/ops/cases': { cases: [c.summary] },
      ['/v1/ops/governance/' + g.review.requestId]: g.review,
      ['/v1/makers/me/suspensions/' + g.review.requestId]: g.notice,
    };
    await page.addInitScript(({ key, personId }) => {
      sessionStorage.setItem(key, JSON.stringify({ personId, token: 'synthetic-browser' }));
    }, { key: 'sah.sandbox.real:' + encodeURIComponent(synthetic) + ':' + marketId + ':session', personId });
    await page.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin === web) return route.continue();
      if (url.origin !== synthetic) return route.abort();
      const headers = { 'access-control-allow-origin': web, 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      if (url.pathname === '/v1/makers/me') {
        return role === 'maker' ? route.fulfill({ headers, json: { id: order.maker.id, marketId, personId } })
          : route.fulfill({ status: 404, headers, json: { error: { code: 'maker_not_found' } } });
      }
      const json = routes[url.pathname];
      if (!json) errors.push(url.pathname);
      return route.fulfill({ status: json ? 200 : 404, headers, json: json ?? {} });
    });
    await page.goto(web + '/' + locale + path, { timeout: 90000 });
    return page;
  }
  async function capture(page, panel, file) {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, file + ' horizontal overflow');
    await panel.screenshot({ path: join(shots, file + '.jpg'), quality: 85, animations: 'disabled' });
    console.log('PASS', file);
    await page.close();
  }
  const button = (page, name) => page.getByRole('button', { name });
  const path = '/orders/' + orderId;
  const buyer = await screen('customer', 'en', path, 1152);
  await button(buyer, 'Get order help').click();
  await button(buyer, 'Report a problem').click();
  await buyer.getByRole('combobox', { name: 'Issue', exact: true }).selectOption('safety');
  await buyer.getByLabel(/Brownie tray/).check();
  await buyer.getByLabel('Your statement').fill('Please check the allergen declaration for this tray.');
  await capture(buyer, buyer.locator('.resolution'), 'buyer-en');

  const maker = await screen('maker', 'ar', path, 390);
  await button(maker, 'مساعدة في الطلب').click();
  await button(maker, 'الإبلاغ عن منتجات مفقودة').click();
  await maker.getByLabel(/أؤكد المنتجات/).check();
  await button(maker, 'طلب الاسترداد').click();
  await maker.getByText(/تم تسجيل الاسترداد/).waitFor();
  await capture(maker, maker.locator('.resolution'), 'refund-ar');

  const notice = await screen('maker', 'ar', '/maker', 390);
  await button(notice, 'مراجعة إشعار الإيقاف').click();
  await notice.getByLabel('معرّف الطلب').fill(g.notice.requestId);
  await button(notice, 'عرض الإشعار').click();
  await button(notice, 'تقديم اعتراض').waitFor();
  await capture(notice, notice.locator('.resolution'), 'appeal-ar');

  const staff = await screen('staff', 'en', '/ops', 1240);
  await button(staff, 'View queue').click();
  await button(staff, /Missing item/).click();
  await staff.getByText('Awaiting maker').waitFor();
  await button(staff, 'Review request').click();
  await staff.getByLabel('Request ID', { exact: true }).fill(g.review.requestId);
  await button(staff, 'Load request').click();
  await staff.getByText(g.review.termsHash).waitFor();
  await staff.setViewportSize({ width: 320, height: 900 });
  const founderPanel = staff.getByRole('region', { name: 'Founder decisions' });
  assert.equal(await founderPanel.evaluate(el => el.scrollWidth <= el.clientWidth), true, '320px founder review overflow');
  await staff.setViewportSize({ width: 1240, height: 900 });
  await capture(staff, staff.getByRole('region', { name: 'Founder decisions' }), 'founder-en');
  assert.deepEqual(errors, []);
} catch (problem) {
  console.error(problem);
  process.exitCode = 1;
} finally {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
  await app.close();
}
// Next development watchers can keep the test process alive after the HTTP server has closed.
process.exit(process.exitCode ?? 0);
