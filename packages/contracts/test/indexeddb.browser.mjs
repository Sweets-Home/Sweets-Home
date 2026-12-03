import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const root = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  root, configFile: false,
  optimizeDeps: { force: true },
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
    const { addToBasket, replaceCartLines, fixtureOffer } = window.contracts;
    const offer = fixtureOffer();
    const line = offer.lines[0];
    const basket = addToBasket(draft.lines, {
      listingId: line.listingId, versionId: line.listingVersionId, title: line.title, priceMinor: line.unitPriceMinor,
      currency: offer.currency, description: '', portion: '', ingredients: [], allergensDeclared: line.allergensDeclared,
      crossContact: line.crossContact, storage: '', methods: ['pickup'], orderTypes: ['ready'], available: line.available,
      maker: { id: offer.makerId, publicName: 'Maker A', locality: offer.pickup.locality },
    }, line.quantity);
    return replaceCartLines(window.checkoutStore, 'buyer', draft, basket);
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
  assert.equal(later.lines[0].pickupLocality, 'Perry Hall, MD');
  const pickupReviews = await Promise.all([first, second].map((page) => page.evaluate(async () => {
    if (navigator.locks !== undefined) throw new Error('Web Locks must be disabled after reload');
    const c = window.contracts;
    const buyer = 'buyer';
    const store = window.checkoutStore;
    const cart = await c.getOrCreateCart(store, buyer, 'm1');
    const [line] = c.fixtureOffer().lines;
    const offer = c.fixtureOffer({
      pickup: { method: 'pickup', locality: 'Nottingham, MD' },
      lines: [{ ...line, quantity: 2, netMinor: 4000, serviceFeeMinor: 240 }],
      netProductMinor: 4000, serviceFeeMinor: 240, totalMinor: 4240,
    });
    const quote = c.fixturePreview({ offers: [offer], totals: [{ currency: 'USD', totalMinor: 4240 }] });
    const unexpected = () => { throw new Error('Review must not send a checkout or look up an attempt'); };
    const flow = c.createCheckoutFlow({
      preview: async () => quote,
      recentIntents: async () => ({ matches: [], since: '', serverNow: '' }),
      checkout: unexpected, intent: unexpected, checkoutReceipt: unexpected,
    }, store, buyer);
    flow.setSelection(cart, 'pm_fake_first');
    const review = await flow.prepareCheckout();
    const pending = await store.transaction(buyer, (tx) => tx.getPending());
    return { cart, review, pending };
  })));
  assert.deepEqual(pickupReviews[0], pickupReviews[1]);
  assert.deepEqual(pickupReviews[0].cart, later);
  assert.equal(pickupReviews[0].pending, null);
  assert.deepEqual(pickupReviews[0].review.differences, [{
    makerId: 'a', wasMinor: 4240, nowMinor: 4240,
    changes: [{
      kind: 'pickup',
      before: { method: 'pickup', locality: 'Perry Hall, MD' },
      after: { method: 'pickup', locality: 'Nottingham, MD' },
    }],
  }]);
  const badPickupWrite = await second.evaluate(async (cart) => {
    try {
      await window.contracts.replaceCartLines(window.checkoutStore, 'buyer', cart, [
        { ...cart.lines[0], pickupLocality: undefined },
      ]);
      return 'unexpected-write';
    } catch (error) {
      return error.code;
    }
  }, later);
  assert.equal(badPickupWrite, 'checkout_storage_invalid');
  assert.deepEqual(await read(first), later);
  const corruption = await first.evaluate(async (draft) => {
    const c = window.contracts;
    const opening = indexedDB.open('sah-checkout-v1', 1);
    const db = await new Promise((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    let fetches = 0;
    let tokenReads = 0;
    const client = c.createApiClient({
      baseUrl: location.origin,
      getToken: () => { tokenReads++; return 'synthetic-token'; },
      fetchImpl: async (_url, init) => {
        fetches++;
        return init?.method === 'GET'
          ? Response.json({ error: { code: 'intent_not_found' } }, { status: 404 })
          : Response.json({ error: { code: 'idempotency_key_required' } }, { status: 422 });
      },
    });
    const valid = {
      key: 'prior-key', startedAt: '2026-12-07T15:00:00Z',
      draft: { cartId: draft.cartId, marketId: draft.marketId, version: draft.version, generation: draft.generation },
      body: c.offersToCheckout([c.fixtureOffer()], draft.marketId, c.purchaseIntentId('buyer', draft), 'pm_fake_first'),
    };
    const circular = { ...valid };
    circular.invalidCycle = circular;
    const corruptions = [
      { ...valid, body: { ...valid.body, paymentMethodRef: 42, offers: [] } },
      circular,
      { ...valid, body: { ...valid.body, offers: Array(11) } },
      { ...valid, expectedBasketContentsDigest: undefined },
      { ...valid, expectedBasketContentsDigest: 'invalid' },
      ...['x', 'x'.repeat(201), 'valid-size,comma', 'padded-key\t'].map((key) => ({ ...valid, key })),
    ];
    const codes = [];
    const preserved = [];
    for (const value of corruptions) {
      const tx = db.transaction('checkout', 'readwrite');
      tx.objectStore('checkout').put(value, ['buyer', 'pending']);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      try {
        await c.resumePendingCheckout(client, window.checkoutStore, 'buyer');
        codes.push('unexpected-success');
      } catch (error) {
        codes.push(error.code);
      }
      const read = db.transaction('checkout').objectStore('checkout').get(['buyer', 'pending']);
      const saved = await new Promise((resolve, reject) => {
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      preserved.push(saved?.key === value.key);
    }
    db.close();
    return { codes, fetches, tokenReads, preserved };
  }, later);
  assert.deepEqual(corruption, {
    codes: Array(9).fill('checkout_storage_invalid'), fetches: 0, tokenReads: 0, preserved: Array(9).fill(true),
  });

  const { preview, conflict } = await first.evaluate(() => window.contracts.fixtureCrossVersionPurchaseConflict());
  await context.unroute('**/v1/checkouts');
  await context.route('**/v1/checkout/preview', (route) => route.fulfill({ json: preview }));
  await context.route('**/v1/checkout-intents/recent?*', (route) => route.fulfill({ json: { matches: [], since: '', serverNow: '' } }));
  const crossVersionPosts = [];
  await context.route('**/v1/checkouts', async (route) => {
    crossVersionPosts.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { error: { code: 'purchase_in_progress', ...conflict } } });
  });
  const submitConflict = await first.evaluate(async () => {
    const c = window.contracts;
    const buyer = 'cross-version-buyer';
    const firstOffer = c.fixtureOffer();
    const [line] = firstOffer.lines;
    const emptyCart = await c.getOrCreateCart(window.checkoutStore, buyer, 'm1');
    const cart = await c.replaceCartLines(window.checkoutStore, buyer, emptyCart, [{
      listingId: line.listingId, makerId: firstOffer.makerId, versionId: line.listingVersionId,
      makerName: 'Maker A', title: line.title, unitPriceMinor: line.unitPriceMinor, currency: firstOffer.currency, quantity: line.quantity,
    }]);
    const client = c.createApiClient({ baseUrl: location.origin, getToken: () => null });
    const flow = c.createCheckoutFlow(client, window.checkoutStore, buyer);
    flow.setSelection(cart, 'pm_fake_visa');
    const blocked = await flow.placeRequest(await flow.prepareCheckout());
    const saved = await window.checkoutStore.transaction(buyer, (tx) => tx.getResult(c.purchaseIntentId(buyer, cart)));
    return { blocked, saved, cart };
  });
  assert.equal(submitConflict.blocked.step, 'purchase_in_progress');
  assert.equal(submitConflict.saved.attempt.expectedBasketContentsDigest, conflict.purchase.basketContentsDigest);
  assert.notEqual(crossVersionPosts[0].basketDigest, conflict.purchase.basketDigest);
  assert.equal(Object.hasOwn(crossVersionPosts[0], 'expectedBasketContentsDigest'), false);
  assert.equal(Object.hasOwn(crossVersionPosts[0], 'basketContentsDigest'), false);

  await second.reload();
  const afterReload = await second.evaluate(async () => {
    if (navigator.locks !== undefined) throw new Error('Web Locks must be disabled after reload');
    const c = await import('/src/index.ts');
    const { indexedDbCheckoutStore } = await import('/src/checkout-indexeddb.ts');
    const buyer = 'cross-version-buyer';
    const store = indexedDbCheckoutStore();
    const cart = await c.getOrCreateCart(store, buyer, 'm1');
    const client = c.createApiClient({ baseUrl: location.origin, getToken: () => null });
    const flow = c.createCheckoutFlow(client, store, buyer);
    flow.setSelection(cart, 'pm_fake_visa');
    const blocked = await flow.prepareCheckout();
    const unchanged = await flow.placeRequest(blocked);
    await store.close();
    return { blocked, unchanged, cart };
  });
  assert.deepEqual(afterReload.cart, submitConflict.cart);
  assert.deepEqual(afterReload.blocked, submitConflict.blocked);
  assert.deepEqual(afterReload.unchanged, submitConflict.blocked);
  assert.equal(crossVersionPosts.length, 1);
  console.log('Chromium IndexedDB passed: two real tabs, Web Locks disabled, one cart, one checkout POST, card conflict, transaction rollback, late-clear guard, pickup comparison after reload, malformed pickup write guard, corrupt-replay guard and cross-version conflict restoration without a second POST');
} finally {
  await browser?.close();
  await vite.close();
}
