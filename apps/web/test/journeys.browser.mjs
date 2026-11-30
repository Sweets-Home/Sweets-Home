import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const playwrightModule = process.env.PLAYWRIGHT_MODULE;
assert(playwrightModule && isAbsolute(playwrightModule), 'Set PLAYWRIGHT_MODULE to the installed Playwright entry file');
const { chromium } = await import(pathToFileURL(playwrightModule).href);
const base = process.env.W4_WEB_URL ?? 'http://127.0.0.1:3200';
assert(['127.0.0.1', 'localhost'].includes(new URL(base).hostname), 'Run this synthetic journey against a local Next development server.');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true });
const screenshotDir = process.env.W4_SCREENSHOT_DIR;
const errors = [];
const newContext = async (options) => {
  const context = await browser.newContext(options);
  // Keep Next's development handshake and errors, while ignoring hot reloads in this fixed-source run.
  const updates = new Set(['reloadPage', 'serverComponentChanges', 'staticParamsChanged', 'addedPage', 'removedPage', 'turbopack-message']);
  await context.routeWebSocket((url) => url.pathname === '/_next/hmr', (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      if (typeof message !== 'string' || !updates.has(JSON.parse(message).type)) socket.send(message);
    });
  });
  return context;
};
const openPage = async (context) => {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  return page;
};
const button = (page, name) => page.getByRole('button', { name, exact: true });
const link = (page, name) => page.getByRole('link', { name, exact: true });
const heading = (page, name) => page.getByRole('heading', { name, exact: true });
const text = (page, value) => page.getByText(value, { exact: typeof value === 'string' });
const screenshot = async (page, name) => {
  if (!screenshotDir) return;
  await mkdir(screenshotDir, { recursive: true });
  await page.screenshot({ path: join(screenshotDir, `${name}.png`), fullPage: true, animations: 'disabled' });
};
async function signIn(page, persona, destination) {
  await page.goto(`${base}/en/sign-in`);
  await page.getByRole('button', { name: persona }).click();
  await heading(page, destination).waitFor();
}
async function add(page, dessert) {
  await link(page, 'Discover').click();
  await link(page, dessert).click();
  await button(page, 'Add to basket').click();
  await text(page, 'Added to basket').waitFor();
}
async function basket(page) {
  await page.locator('nav a[href="/en/basket"]').click();
  await heading(page, 'Basket').waitFor();
}

try {
  const buyerContext = await newContext({ viewport: { width: 1200, height: 900 } });
  await buyerContext.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
  const buyer = await openPage(buyerContext);
  await signIn(buyer, /Buyer One/, 'Desserts near you');
  await screenshot(buyer, '01-discover');
  await add(buyer, 'Brownie tray');
  await add(buyer, 'Ghorayeba box');
  await basket(buyer);

  const posted = [];
  let dropReply = true;
  await buyerContext.route('**/api/sandbox/v1/checkouts', async (route) => {
    const request = route.request();
    const response = await route.fetch();
    posted.push({ body: request.postDataJSON(), key: request.headers()['idempotency-key'], status: response.status() });
    if (dropReply) {
      dropReply = false;
      await route.abort('failed');
    } else await route.fulfill({ response });
  });
  await button(buyer, 'Review').click();
  await heading(buyer, 'Review your request').waitFor();
  await buyer.getByText('Contains (declared by the maker)').first().waitFor();
  assert.equal(posted.length, 0);
  await buyer.getByLabel('Selected test card').selectOption('pm_fake_declined');
  await heading(buyer, 'Review your request').waitFor({ state: 'hidden' });
  await buyer.getByLabel('Selected test card').selectOption('pm_fake_visa');
  await button(buyer, 'Review').click();
  await heading(buyer, 'Review your request').waitFor();
  await screenshot(buyer, '02-review');
  await button(buyer, 'Place request').click();
  await text(buyer, 'Connection problem. Check your connection and try again.').waitFor();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].status, 201);
  assert.equal(posted[0].body.offers.length, 2);
  assert.ok(posted[0].key);
  await buyer.reload();
  await heading(buyer, 'Your requests').waitFor();
  await heading(buyer, 'Harbor & Hearth').waitFor();
  await heading(buyer, 'Little Date Kitchen').waitFor();
  assert.equal(await text(buyer, 'Not charged').count(), 2);
  assert.equal(posted.length, 1, 'recover the committed result by GET without another POST');
  const resultUrl = buyer.url();
  await screenshot(buyer, '03-recovered');
  await button(buyer, 'Continue browsing').click();
  await heading(buyer, 'Desserts near you').waitFor();
  await basket(buyer);
  await text(buyer, 'Your basket is empty.').waitFor();

  const makerContext = await newContext();
  const maker = await openPage(makerContext);
  await signIn(maker, /Harbor & Hearth/, 'Requests');
  await text(maker, 'There are no requests ready for you yet.').waitFor();
  await text(maker, 'Sandbox controls').click();
  await button(maker, 'Advance sandbox clock 5 minutes').click();
  await link(maker, 'Brownie tray').click();
  await heading(maker, 'New request').waitFor();
  assert.equal(await maker.getByRole('timer').getAttribute('aria-live'), 'off');
  await maker.getByTestId('countdown-absolute').waitFor();
  await button(maker, 'Accept').click();
  await heading(maker, 'Confirmed: ready for pickup').waitFor();
  await screenshot(maker, '04-maker-confirmed');
  await buyer.goto(resultUrl);
  await text(buyer, /Charged.*\$21\.20/).waitFor();
  assert.equal(await text(buyer, 'Not charged').count(), 1);
  await buyer.locator('.outcome').filter({ has: heading(buyer, 'Harbor & Hearth') }).getByRole('link').click();
  await button(buyer, 'Show pickup code').click();
  await text(buyer, '\u2068001234\u2069').waitFor();
  await button(maker, 'Enter pickup code').click();
  await maker.getByLabel('Customer code').fill('٠٠١٢٣٤');
  await button(maker, 'Complete pickup').click();
  await heading(maker, 'Picked up').waitFor();
  await link(maker, 'Earnings').click();
  await text(maker, /Pickup verified/).waitFor();
  await text(maker, /\$16\.80/).first().waitFor();
  assert.equal(posted.length, 1);

  await buyer.setViewportSize({ width: 390, height: 844 });
  await link(buyer, 'العربية').click();
  await buyer.locator('html[lang="ar"][dir="rtl"]').waitFor();
  await text(buyer, 'النص العربي مسوّدة.').waitFor();
  await heading(buyer, 'تم الاستلام').waitFor();
  assert.equal(await buyer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await screenshot(buyer, '05-arabic-order');

  await buyer.goto(`${base}/en`);
  await add(buyer, 'Brownie tray');
  await add(buyer, 'Ghorayeba box');
  await basket(buyer);
  await button(buyer, 'Review').click();
  await button(buyer, 'Send a new request').waitFor();
  assert.equal(posted.length, 1);
  await button(buyer, 'Remove Ghorayeba box').click();
  await heading(buyer, 'Review your request').waitFor({ state: 'hidden' });

  const recentPath = '**/api/sandbox/v1/checkout-intents/recent?**';
  await buyerContext.route(recentPath, (route) => route.fulfill({
    status: 503, json: { error: { code: 'internal_error' } },
  }));
  await buyer.getByLabel('Selected test card').selectOption('pm_fake_declined');
  await button(buyer, 'Review').click();
  await text(buyer, "We couldn't check for an earlier request.").waitFor();
  assert.equal(await button(buyer, 'Place request').count(), 0);
  assert.equal(posted.length, 1);
  dropReply = true;
  await button(buyer, 'Send anyway').click();
  await text(buyer, 'Connection problem. Check your connection and try again.').waitFor();
  await buyer.reload();
  await heading(buyer, 'Your requests').waitFor();
  await text(buyer, /Test card that declines/).waitFor();
  assert.equal(posted.length, 2);
  assert.equal(posted[1].body.offers.length, 1);
  assert.equal(posted[1].body.paymentMethodRef, 'pm_fake_declined');
  await button(buyer, 'Continue browsing').click();
  await heading(buyer, 'Desserts near you').waitFor();
  await basket(buyer);
  await text(buyer, 'Your basket is empty.').waitFor({ timeout: 5000 });

  await buyerContext.unroute(recentPath);
  await add(buyer, 'Brownie tray');
  await basket(buyer);
  await button(buyer, 'Review').click();
  await button(buyer, 'Send a new request').click();
  await heading(buyer, 'Your requests').waitFor();
  assert.equal(posted.length, 3);
  assert.equal(posted[2].body.repeatOf, posted[1].body.clientIntentId);
  assert.notEqual(posted[2].body.clientIntentId, posted[1].body.clientIntentId);

  const secondContext = await newContext();
  await secondContext.addInitScript(() => Object.defineProperty(navigator, 'locks', { value: undefined }));
  const firstTab = await openPage(secondContext);
  const secondTab = await openPage(secondContext);
  await signIn(firstTab, /Buyer Two/, 'Desserts near you');
  await signIn(secondTab, /Buyer Two/, 'Desserts near you');
  await basket(secondTab);
  await text(secondTab, 'Your basket is empty.').waitFor();
  await add(firstTab, 'Ghorayeba box');
  await text(secondTab, 'Ghorayeba box').waitFor();
  await basket(firstTab);
  const listingUrl = `${base}/api/sandbox/v1/listings/l2`;
  const before = (await (await secondContext.request.get(listingUrl)).json()).available;
  const posts = [];
  let releaseFirst;
  const firstCanSend = new Promise((resolve) => { releaseFirst = resolve; });
  await secondContext.route('**/api/sandbox/v1/checkouts', async (route) => {
    const request = route.request();
    const captured = { body: request.postData(), key: request.headers()['idempotency-key'] };
    posts.push(captured);
    // Keep the initial POST off the wire until the other tab's recovery GET receives 404 and replays it.
    if (posts.length === 1) await firstCanSend;
    else releaseFirst();
    const response = await route.fetch();
    captured.status = response.status();
    await route.fulfill({ response });
  });
  await Promise.all([button(firstTab, 'Review').click(), button(secondTab, 'Review').click()]);
  await Promise.all([button(firstTab, 'Place request').click(), button(secondTab, 'Place request').click()]);
  await Promise.all([heading(firstTab, 'Your requests').waitFor(), heading(secondTab, 'Your requests').waitFor()]);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts.map(({ status }) => status).sort(), [200, 201]);
  assert.equal(posts[1].key, posts[0].key);
  assert.equal(posts[1].body, posts[0].body, 'replay sends the original serialized request');
  assert.equal(JSON.parse(posts[0].body).offers.length, 1);
  assert.equal(firstTab.url(), secondTab.url());
  await firstTab.locator('nav a[href="/en/orders"]').click();
  await heading(firstTab, 'Recent checkouts').waitFor();
  assert.equal(await firstTab.locator('a[href*="checkout-result?intent="]').count(), 1);
  assert.equal(await firstTab.locator('a[href^="/en/orders/"]').count(), 1);
  const after = (await (await secondContext.request.get(listingUrl)).json()).available;
  assert.equal(after, before - 1, 'the two tabs reserve only one listing portion');
  assert.deepEqual(errors, []);
  console.log('Chromium passed: checkout and lost replies, maker charge/verified pickup/earnings, Arabic RTL, duplicate/outage/repeat, two tabs without Web Locks replay an exact body/key and create one purchase/order.');
} finally {
  await browser.close();
}
