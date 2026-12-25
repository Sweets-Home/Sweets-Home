import assert from 'node:assert/strict';
import type { Page } from 'playwright';
import { CheckoutResult, createApiClient, OrderReview, ReviewReceipt } from '@sah/contracts';
import { CATALOG_IDS, SANDBOX_IDS } from '../../api/src/sandbox/seed';
import { withBrowserSandbox } from './sandbox.mts';

const { people, markets } = SANDBOX_IDS;
const makerId = CATALOG_IDS.makers.a;
const panel = (page: Page) => page.getByTestId('p05-review');
const submit = (page: Page) => panel(page).getByRole('button', { name: 'Submit review', exact: true });
const checkStatus = (page: Page) => panel(page).getByRole('button', { name: 'Check review status', exact: true });
let stage = 'isolated sandbox';

async function visibleRating(page: Page, locale: 'en' | 'ar') {
  const arabic = locale === 'ar';
  await page.locator(arabic ? 'html[lang="ar"][dir="rtl"]' : 'html[lang="en"][dir="ltr"]').waitFor();
  const view = panel(page);
  await view.getByRole('heading', { name: arabic ? 'قيّم هذا الطلب' : 'Review this order', exact: true }).waitFor();
  await view.getByRole('button', { name: arabic ? 'تعديل التقييم' : 'Edit review', exact: true }).waitFor();
  assert.equal(await view.locator('.stars [aria-hidden="true"]').textContent(), '★★★★★');
  assert.equal(await view.locator('form').count(), 0);
  assert.equal(await view.getByRole('button', {
    name: arabic ? 'التحقق من حالة التقييم' : 'Check review status', exact: true,
  }).count(), 0);
}

async function checkout(page: Page, apiUrl: string) {
  await page.getByRole('link', { name: 'Brownie tray', exact: true }).click();
  await page.getByRole('button', { name: 'Add to basket', exact: true }).click();
  await page.getByText('Added to basket', { exact: true }).waitFor();
  await page.locator('nav').getByRole('link', { name: /^Basket/ }).click();
  await page.getByRole('button', { name: 'Set up a test card', exact: true }).click();
  await page.getByRole('button', { name: 'Review', exact: true }).click();
  await page.getByRole('heading', { name: 'Review your request', exact: true }).waitFor();
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url() === apiUrl + '/v1/checkouts' && r.request().method() === 'POST'),
    page.getByRole('button', { name: 'Place request', exact: true }).click(),
  ]);
  assert.equal(response.status(), 201);
  const receipt = CheckoutResult.parse(await response.json());
  assert.equal(receipt.marketId, markets.pilot);
  assert.equal(receipt.orders.length, 1);
  assert.equal(receipt.orders[0].makerId, makerId);
  assert.equal(receipt.orders[0].totalMinor, 2120);
  await page.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
  return receipt;
}

try {
  await withBrowserSandbox(async ({ browser, apiUrl, webUrl, build }) => {
    const guest = createApiClient({ baseUrl: apiUrl, getToken: () => null });
    async function as(id: string) {
      const session = await guest.signIn(id);
      return createApiClient({ baseUrl: apiUrl, getToken: () => session.token });
    }
    const owner = await as(people.buyer1);
    const maker = await as(people.makerA);
    const operator = await as(people.founderA);
    async function signIn(page: Page, who: RegExp) {
      page.setDefaultTimeout(60_000);
      await page.goto(webUrl + '/en/sign-in', { timeout: 90_000 });
      await page.getByRole('button', { name: who }).click();
      await page.getByRole('heading', { name: 'Desserts near you', exact: true }).waitFor();
      await page.locator('details.session summary').filter({ hasText: who }).waitFor();
      await page.getByText(new RegExp(build)).waitFor();
    }

    stage = 'synthetic buyer';
    const first = await browser.newPage();
    const stale = await browser.newPage();
    assert.notEqual(first.context(), stale.context());
    try {
      await signIn(first, /Buyer One/);
      stage = 'checkout';
      const receipt = await checkout(first, apiUrl);
      const id = receipt.orders[0].sellerOrderId;
      stage = 'paid handoff';
      await operator.dev.advanceClock(300_001);
      await operator.dev.drain();
      await maker.accept(id, (await maker.order(id)).version);
      await operator.dev.drain();
      assert.equal((await maker.order(id)).status, 'confirmed');
      await owner.confirmHandoff(id);
      await maker.confirmHandoff(id);
      const order = await owner.order(id);
      assert.equal(order.status, 'completed');
      assert.equal(order.paymentStatus, 'succeeded');
      assert.equal(order.id, id);
      assert.equal(order.maker.id, makerId);
      assert.equal(order.sessionId, receipt.sessionId);

      stage = 'both clients before submission';
      const detail = '/orders/' + id;
      const endpoint = apiUrl + '/v1' + detail + '/review';
      await signIn(stale, /Buyer One/);
      const writes: string[] = [];
      for (const page of [first, stale]) {
        page.on('request', request => {
          if (request.url() === endpoint && ['POST', 'PUT'].includes(request.method())) {
            writes.push((page === first ? 'first ' : 'stale ') + request.method());
          }
        });
        await page.goto(webUrl + '/en' + detail);
        await panel(page).locator('input[name=stars][value="5"]').check();
        await submit(page).waitFor();
      }
      assert.equal((await guest.getMakerReviews(makerId)).count, 0);

      stage = 'interrupt review response';
      const commits: { status: number; body: unknown; replayed: string }[] = [];
      let routeFailed = false;
      await first.route(endpoint, async route => {
        try {
          if (route.request().method() !== 'POST') {
            await route.continue();
            return;
          }
          // Forward the real request exactly once. Only its response is lost.
          const result = await route.fetch({ maxRetries: 0, maxRedirects: 0 });
          try {
            commits.push({ status: result.status(), body: await result.json(), replayed: result.headers()['idempotent-replayed'] });
          } finally {
            await result.dispose();
          }
          await route.abort('connectionfailed');
        } catch {
          // Route failures must fail the drill without printing request details.
          routeFailed = true;
          await route.abort().catch(() => undefined);
        }
      });
      await Promise.all([
        first.waitForEvent('requestfailed', r => r.url() === endpoint && r.method() === 'POST'),
        submit(first).click(),
      ]);
      await checkStatus(first).waitFor();
      stage = 'require one committed 201';
      assert.equal(routeFailed, false);
      assert.deepEqual(commits.map(c => c.status), [201]);
      assert.equal(commits[0].replayed, 'false');
      assert.equal(await submit(first).count(), 0);
      const saved = ReviewReceipt.parse(commits[0].body);
      assert.equal(saved.version, 1);
      const canonical = await owner.getOrderReview(id);
      assert.equal(canonical.state, 'published');
      assert.equal(canonical.stars, 5);
      assert.deepEqual({ reviewId: canonical.reviewId, verified: canonical.verified, version: canonical.version }, saved);
      assert.deepEqual(writes, ['first POST']);
      const read = async (page: Page, action: () => Promise<unknown>) => {
        const [response] = await Promise.all([
          page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'GET'), action(),
        ]);
        assert.equal(response.status(), 200);
        assert.deepEqual(OrderReview.parse(await response.json()), canonical);
        assert.deepEqual(writes, ['first POST']);
      };

      stage = 'stale buyer reads before writing';
      await read(stale, () => submit(stale).click());
      await visibleRating(stale, 'en');

      stage = 'reload and check original attempt';
      await read(first, () => first.reload());
      await checkStatus(first).waitFor();
      assert.equal(await submit(first).count(), 0);
      await read(first, () => checkStatus(first).click());
      await visibleRating(first, 'en');
      await panel(first).getByText('Review saved.', { exact: true }).waitFor();

      stage = 'Arabic receipt';
      await read(stale, () => stale.goto(webUrl + '/ar' + detail));
      await visibleRating(stale, 'ar');

      stage = 'other account';
      const unrelated = await as(people.buyer2);
      await assert.rejects(unrelated.getOrderReview(id), { status: 404, code: 'review_not_found' });
      await signIn(first, /Buyer Two/);
      let privateReads = 0;
      first.on('request', r => { if (r.url() === endpoint && r.method() === 'GET') privateReads++; });
      const [denied] = await Promise.all([
        first.waitForResponse(r => r.url() === apiUrl + '/v1' + detail && r.request().method() === 'GET'),
        first.goto(webUrl + '/en' + detail),
      ]);
      assert.equal(denied.status(), 404);
      assert.equal((await denied.json()).error.code, 'order_not_found');
      assert.equal(await panel(first).count(), 0);
      assert.equal(await checkStatus(first).count(), 0);

      stage = 'one public rating';
      const { state, ...publicReceipt } = canonical;
      assert.deepEqual(await guest.getMakerReviews(makerId),
        { count: 1, starSum: 5, average: 5, reviews: [publicReceipt] });
      assert.equal(commits.length, 1);
      assert.equal(privateReads, 0);
      assert.equal(routeFailed, false);
      assert.deepEqual(writes, ['first POST']);
      stage = 'cleanup';
    } finally {
      await Promise.all([first.context().close(), stale.context().close()]);
    }
  });
  console.log('P05-20W PASS · lost 201, one POST, no duplicate write, EN/AR receipt, unrelated buyer 404, one public rating');
} catch {
  // Browser exceptions can contain request headers, pages and private receipts.
  console.error('P05-20W FAIL at ' + stage);
  process.exitCode = 1;
}
