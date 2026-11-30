import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  root, configFile: false,
  server: { host: '127.0.0.1', port: 0 },
});
vite.middlewares.use((request, response, next) => {
  if (request.url !== '/') return next();
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>Checkout store probe</title>');
});
await vite.listen();
const origin = vite.resolvedUrls.local[0].replace(/\/$/, '');
let browser;
try {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_BIN,
    headless: true,
  });
  const context = await browser.newContext();
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  });
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  await Promise.all([first.goto(origin), second.goto(origin)]);
  await Promise.all([first, second].map((page) => page.evaluate(async () => {
    if (navigator.locks !== undefined) throw new Error('Web Locks must be disabled');
    window.contracts = await import('/src/index.ts');
    const { indexedDbCheckoutStore } = await import('/src/checkout-indexeddb.ts');
    window.checkoutStore = indexedDbCheckoutStore();
  })));
  const read = (page) => page.evaluate(() => window.contracts.getOrCreateCart(window.checkoutStore, 'buyer', 'm1'));
  const [firstCart, secondCart] = await Promise.all([read(first), read(second)]);
  assert.deepEqual(firstCart, secondCart);
  const edited = await first.evaluate(async (draft) => {
    const { replaceCartLines, fixtureOffer } = window.contracts;
    const offer = fixtureOffer();
    const line = offer.lines[0];
    return replaceCartLines(window.checkoutStore, 'buyer', draft, [{
      listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId,
      makerName: 'Maker A', title: line.title, unitPriceMinor: line.unitPriceMinor,
      currency: offer.currency, quantity: line.quantity,
    }]);
  }, firstCart);
  assert.deepEqual(await read(second), edited);
  const aborted = await first.evaluate(async (draft) => {
    try {
      await window.checkoutStore.transaction('buyer', async (tx) => {
        await tx.putCart({ ...draft, version: draft.version + 1, lines: [] });
        throw new Error('abort-probe');
      });
      return 'unexpected-commit';
    } catch (error) {
      return error.message;
    }
  }, edited);
  assert.equal(aborted, 'abort-probe');
  assert.deepEqual(await read(second), edited);

  let posted;
  const requestStarted = new Promise((resolve) => { posted = resolve; });
  let release;
  const responseReleased = new Promise((resolve) => { release = resolve; });
  const posts = [];
  await context.route('**/v1/checkouts', async (route) => {
    const body = route.request().postDataJSON();
    posts.push(body);
    posted();
    await responseReleased;
    await route.fulfill({ status: 201, json: {
      clientIntentId: body.clientIntentId, sessionId: 's1', marketId: body.marketId, createdAt: '2026-12-07T15:00:00Z',
      basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef, status: 'complete',
      orders: [{ sellerOrderId: 'o1', makerId: 'a', status: 'held', currentStatus: 'held', totalMinor: 2120, chargedMinor: 0, bufferEndsAt: '2026-12-07T15:05:00Z' }],
      rejected: [], pendingMakers: [],
    } });
  });
  const submit = (page, card) => page.evaluate(async ({ draft, card }) => {
    const c = window.contracts;
    const client = c.createApiClient({ baseUrl: location.origin, getToken: () => null });
    try {
      const result = await c.submitCheckoutOnce(client, window.checkoutStore, {
        draft, personId: 'buyer', offers: [c.fixtureOffer()], paymentMethodRef: card,
      });
      return { result, expectedId: c.purchaseIntentId('buyer', draft) };
    } catch (error) {
      return { code: error.code, details: error.details };
    }
  }, { draft: edited, card });

  const placing = submit(first, 'pm_fake_first');
  await Promise.race([
    requestStarted,
    placing.then((answer) => { throw new Error(`First tab did not send: ${JSON.stringify(answer)}`); }),
  ]);
  try {
    const conflicting = await submit(second, 'pm_fake_second');
    assert.equal(conflicting.code, 'intent_body_changed');
    assert.deepEqual(conflicting.details.differs, ['payment_method']);
  } finally {
    release();
  }
  const placed = await placing;
  assert.equal(posts.length, 1);
  assert.equal(posts[0].clientIntentId, placed.expectedId);
  assert.equal(placed.result.disposition, 'own');

  const later = await second.evaluate((draft) => window.contracts.replaceCartLines(
    window.checkoutStore, 'buyer', draft, [{ ...draft.lines[0], quantity: 2 }],
  ), edited);
  assert.equal(await first.evaluate((draft) => window.contracts.clearCartIfVersion(window.checkoutStore, 'buyer', draft), edited), false);

  await first.reload();
  await first.evaluate(async () => {
    window.contracts = await import('/src/index.ts');
    const { indexedDbCheckoutStore } = await import('/src/checkout-indexeddb.ts');
    window.checkoutStore = indexedDbCheckoutStore();
  });
  assert.deepEqual(await read(first), later);
  console.log('Chromium IndexedDB passed: two real tabs, Web Locks disabled, one cart, one checkout POST, card conflict, transaction rollback, late-clear guard and reload persistence');
} finally {
  await browser?.close();
  await vite.close();
}
