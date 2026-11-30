import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixtureIntent, fixtureIntentList, fixtureNeedsAttention, fixtureRecoveredOffer } from '@sah/contracts';

const playwrightModule = process.env.PLAYWRIGHT_MODULE;
assert(playwrightModule && isAbsolute(playwrightModule), 'Set PLAYWRIGHT_MODULE to the installed Playwright entry file');
const { chromium } = await import(pathToFileURL(playwrightModule).href);
const base = process.env.W8_WEB_URL ?? 'http://127.0.0.1:3200';
assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), 'Use a local synthetic fixture server');

const charge = (receipt) => ({
  ...receipt,
  orders: receipt.orders.map((order) => ({ ...order, chargedMinor: 1975 })),
});
const attention = charge(fixtureNeedsAttention());
const recovered = charge(fixtureRecoveredOffer());
const parentId = attention.clientIntentId;
const childId = '00000000-0000-4000-8000-000000000101';
const marketId = attention.marketId;
const replacement = recovered.rejected.find((entry) => entry.code === 'offer_expired').offer;
const finance = {
  unresolvedPayments: [], refundsNeedingAttention: [], deadJobs: [], handoffReviews: [], pendingApprovals: [], reconciliationExceptions: [],
};
let resolved = false;
const actions = [];
const buyerWrites = [];
const response = (route, json, status = 200) => route.fulfill({ status, json, headers: { 'cache-control': 'no-store' } });

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_BIN, headless: true, args: ['--disable-dev-shm-usage'],
});
try {
  const staffContext = await browser.newContext();
  await staffContext.route((url) => url.pathname === '/api/sandbox/v1/ops/payment-review', (route) => response(route, {
    ...finance,
    checkoutAttention: resolved ? [] : [{
      childId, clientIntentId: parentId, makerId: replacement.makerId, marketId,
      since: '2026-12-07T15:30:00.000Z', status: 'needs_attention', chargedMinor: 0,
    }],
  }));
  await staffContext.route(`**/api/sandbox/v1/ops/payment-review/checkout-children/${childId}/admit`, (route) => {
    const request = route.request();
    actions.push({ key: request.headers()['idempotency-key'], body: request.postDataJSON() });
    if (actions.length === 1) return response(route, { error: { code: 'request_timeout' } }, 408);
    if (actions.length === 2) return response(route, { error: { code: 'checkout_attention_busy' } }, 503);
    assert.equal(actions.length, 3);
    resolved = true;
    return response(route, { childId, status: 'rejected' });
  });
  const staff = await staffContext.newPage();
  await staff.goto(`${base}/en/sign-in`);
  await staff.getByRole('button', { name: 'Pilot Operations' }).click();
  const queue = staff.getByRole('region', { name: 'Checkout requests needing attention' });
  await queue.getByText('Little Date Kitchen').waitFor();
  await queue.getByText('Not charged').waitFor();

  const buyerContext = await browser.newContext();
  await buyerContext.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined });
    sessionStorage.setItem('sah.sandbox.card:buyer-one', 'pm_fake_declined');
  });
  await buyerContext.route((url) => url.pathname === '/api/sandbox/v1/checkout-intents', (route) =>
    response(route, fixtureIntentList([resolved ? recovered : attention])));
  await buyerContext.route(`**/api/sandbox/v1/checkout-intents/${parentId}`, (route) => response(route, resolved ? recovered : attention));
  await buyerContext.route((url) => url.pathname === '/api/sandbox/v1/orders', (route) => response(route, { orders: [] }));
  await buyerContext.route('**/api/sandbox/v1/checkouts', (route) => {
    const body = route.request().postDataJSON();
    buyerWrites.push(body);
    return response(route, fixtureIntent({
      clientIntentId: body.clientIntentId, marketId, basketDigest: body.basketDigest, revises: body.revises,
      paymentMethodRef: body.paymentMethodRef,
      orders: [{ ...attention.orders[0], sellerOrderId: 'revision-order', makerId: replacement.makerId,
        currentStatus: 'held', chargedMinor: 0, totalMinor: replacement.totalMinor }],
    }), 201);
  });
  const buyer = await buyerContext.newPage();
  await buyer.goto(`${base}/en/sign-in`);
  await buyer.getByRole('button', { name: 'Buyer One' }).click();
  await buyer.getByRole('heading', { name: 'Desserts near you' }).waitFor();
  await buyer.goto(`${base}/en/orders`);
  await buyer.getByRole('heading', { name: 'Harbor & Hearth' }).waitFor();
  await buyer.getByText(/Charged .*\$19\.75/).waitFor();
  await buyer.getByText('Our team is checking this maker’s request.').waitFor();

  await queue.getByRole('button', { name: 'Admit now' }).click();
  await queue.getByRole('button', { name: 'Try again' }).waitFor();
  assert.equal(await queue.getByRole('button', { name: 'Reject with reason' }).count(), 0);
  await queue.getByRole('button', { name: 'Try again' }).click();
  await queue.getByRole('alert').getByText('Checkout recovery is busy. Try the same action again.').waitFor();
  await queue.getByRole('button', { name: 'Try again' }).click();
  await queue.getByText('Checkout request rejected.').waitFor();
  await queue.getByText('No checkout requests need attention.').waitFor();
  assert.deepEqual(actions[0].body, { marketId });
  assert.match(actions[0].key, /^[0-9a-f-]{36}$/);
  assert.deepEqual(actions[1], actions[0]);
  assert.deepEqual(actions[2], actions[0]);

  await buyer.reload();
  await buyer.getByText(/Charged .*\$19\.75/).waitFor();
  await buyer.locator(`a[href="/en/checkout-result?intent=${parentId}"]`).click();
  await buyer.getByRole('button', { name: 'Review updated offer' }).click();
  const terms = buyer.getByRole('region', { name: 'Review your request' });
  await terms.getByText(/Test Visa .*4242/).waitFor();
  await terms.getByText(/peanut/i).first().waitFor();
  assert.equal(buyerWrites.length, 0);
  const placed = buyer.waitForResponse((reply) => new URL(reply.url()).pathname === '/api/sandbox/v1/checkouts' && reply.status() === 201);
  await terms.getByRole('button', { name: 'Place request' }).click();
  await placed;
  await terms.waitFor({ state: 'hidden' });
  assert.equal(buyerWrites.length, 1);
  assert.deepEqual(buyerWrites[0].offers, [{ offerId: replacement.offerId, digest: replacement.digest }]);
  assert.deepEqual(buyerWrites[0].revises, { clientIntentId: parentId, makerId: replacement.makerId, offerDigest: replacement.digest });
  assert.equal(buyerWrites[0].paymentMethodRef, recovered.paymentMethodRef);
  assert.equal(Object.hasOwn(buyerWrites[0], 'repeatOf'), false);
  console.log('Chromium passed checkout attention: identical retries after timeout and busy responses, mixed maker charges after reload, and one original-card revision after explicit review.');
} finally {
  await browser.close();
}
