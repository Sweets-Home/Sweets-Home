/** Exact Plan02 stale-tab fork: B keeps its original reviewed draft while only A submits. */
import { source } from '../../milestone-1-completion-2026-12-10/qa/environment.mts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApiClient } from '../../../../../packages/contracts/src/client';
import { assertRunIdentity } from '../../../../../apps/api/src/ops/truncate';
import { withTx } from '../../../../../apps/api/src/db/pool';
import { withBrowserSandbox } from '../../milestone-1-completion-2026-12-10/qa/browser-sandbox.mts';
const attempt = new Date().toISOString().replace(/[:.]/g, '-');
const directory = fileURLToPath(new URL(`./browser-stale-original/${attempt}/`, import.meta.url));
await mkdir(directory, { recursive: true });
const reports: Record<string, unknown>[] = [];
for (const locks of [true, false]) {
  const name = locks ? 'chromium-with-locks' : 'firefox-without-locks';
  const dir = `${directory}/${name}`; await mkdir(dir);
  const report: Record<string, unknown> = { source, name, status: 'BLOCKED', stage: 'startup',
    surface: `Windows ${locks ? 'Chromium' : 'Firefox'} browser, not native Android`,
    purpose: 'B resumes the same original reviewed draft after only A completes; no cart rebuild, no new preview, no extra checkout POST' };
  process.env.W6_CHROMIUM_ARGS = JSON.stringify(['--no-proxy-server']);
  try {
    await withBrowserSandbox(async ({ browser, webUrl, apiUrl, build, pool, owner }) => {
      Object.assign(report, { browserVersion: browser.version(), build, dbName: owner.dbName, runId: owner.runId });
      await assertRunIdentity(pool, owner);
      const guest = createApiClient({ baseUrl: apiUrl, getToken: () => null });
      const catalog = await guest.discovery('00000000-0000-4000-8000-000000000101');
      const listing = catalog.listings.find(x => x.title === 'Brownie tray')!; assert.ok(listing);
      await withTx(pool, async tx => {
        const current = (await tx.query('SELECT id,on_hand,held FROM stock_items WHERE listing_id=$1 FOR UPDATE', [listing.listingId])).rows;
        assert.equal(current.length, 1); assert.equal(current[0].on_hand, 1); assert.equal(current[0].held, 0);
        await tx.query('UPDATE stock_items SET on_hand=2 WHERE id=$1', [current[0].id]);
        await tx.query("INSERT INTO stock_movements(stock_item_id,kind,quantity,reason,at) VALUES($1,'correction_add',1,'isolated original-stale-draft exact-two fixture',now())", [current[0].id]);
      });
      const stock = async () => (await pool.query('SELECT on_hand,held,on_hand-held AS available FROM stock_items WHERE listing_id=$1', [listing.listingId])).rows[0];
      const context = await browser.newContext();
      const [a,b] = await Promise.all([context.newPage(),context.newPage()]);
      const previews: any[] = []; const posts: { intentId: string; cardDigest: string }[] = [];
      context.on('response', async response => {
        if (response.url() === `${apiUrl}/v1/checkout/preview` && response.ok()) previews.push(await response.json());
      });
      context.on('request', request => {
        if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/v1/checkouts') return;
        const body = request.postDataJSON(); posts.push({ intentId: body.clientIntentId,
          cardDigest: createHash('sha256').update(String(body.paymentMethodRef)).digest('hex') });
      });
      try {
        report.stage = 'two-original-reviews';
        await Promise.all([a,b].map(async page => {
          await page.goto(`${webUrl}/en/sign-in`);
          await page.getByRole('button', { name: /Buyer One/ }).click();
          await page.getByRole('heading', { name: 'Desserts near you', exact: true }).waitFor();
          await page.getByText(new RegExp(build)).waitFor();
        }));
        const features = await b.evaluate(() => ({ secureContext: isSecureContext, webLocks: typeof navigator.locks !== 'undefined' }));
        assert.equal(features.webLocks, locks); assert.equal(features.secureContext, true); report.observedFeatures = features;
        await a.getByRole('link', { name: 'Brownie tray', exact: true }).click();
        await a.getByRole('button', { name: 'Add to basket', exact: true }).click();
        await a.getByText('Added to basket', { exact: true }).waitFor();
        await b.reload();
        for (const page of [a,b]) {
          await page.locator('nav').getByRole('link', { name: /^Basket/ }).click();
          await page.getByRole('button', { name: 'Set up a test card', exact: true }).click();
          await page.getByRole('button', { name: 'Review', exact: true }).click();
          await page.getByRole('heading', { name: 'Review your request', exact: true }).waitFor();
          await page.getByRole('button', { name: 'Place request', exact: true }).waitFor();
        }
        assert.equal(previews.length, 2);
        assert.deepEqual(previews[0].offers.map((x:any) => x.digest), previews[1].offers.map((x:any) => x.digest));
        assert.notDeepEqual(previews[0].offers.map((x:any) => x.offerId), previews[1].offers.map((x:any) => x.offerId));
        assert.deepEqual(await stock(), { on_hand: 2, held: 0, available: 2 });
        assert.equal(posts.length, 0);
        await b.screenshot({ path: `${dir}/b-original-review.png` });
        report.originalPreviews = previews.map(x => x.offers.map((offer:any) => ({ offerId: offer.offerId, digest: offer.digest })));
        report.stage = 'a-completes-b-still-original';
        await a.getByRole('button', { name: 'Place request', exact: true }).click();
        await a.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
        const login = await guest.signIn('00000000-0000-4000-8000-000000000021');
        const buyer = createApiClient({ baseUrl: apiUrl, getToken: () => login.token });
        const history = await buyer.intents(); assert.equal(history.intents.length, 1);
        const receipt = await buyer.intent(history.intents[0].clientIntentId); assert.equal(receipt.orders.length, 1);
        assert.equal(posts.length, 1); const beforeB = posts.length;
        await b.getByRole('heading', { name: 'Review your request', exact: true }).waitFor();
        const originalButton = b.getByRole('button', { name: 'Place request', exact: true });
        await originalButton.waitFor(); assert.equal(previews.length, 2);
        await b.screenshot({ path: `${dir}/b-original-after-a-completed.png` });
        report.beforeLateB = { originalIntent: receipt.clientIntentId, originalOrder: receipt.orders[0].sellerOrderId,
          checkoutPosts: beforeB, previewCount: previews.length, stock: await stock() };
        report.stage = 'b-resumes-original-without-post';
        await originalButton.click();
        await b.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
        const notice = b.getByText('We finished your earlier request first. Your basket is still here.', { exact: true });
        assert.equal(new URL(b.url()).searchParams.get('intent'), receipt.clientIntentId);
        assert.equal(posts.length, beforeB, 'Late B must not issue another checkout POST');
        assert.equal(previews.length, 2, 'Late B must use its original reviewed draft, never a fresh preview');
        assert.equal((await buyer.intents()).intents.length, 1);
        const order = await buyer.order(receipt.orders[0].sellerOrderId);
        assert.equal(order.status, 'held'); assert.equal(order.payment.attempts.length, 0);
        assert.deepEqual(await stock(), { on_hand: 2, held: 1, available: 1 });
        await b.screenshot({ path: `${dir}/b-earlier-result-no-post.png` });
        Object.assign(report, { lateDraftNoAdditionalPost: 'PASS', afterLateB: { clientIntentId: receipt.clientIntentId,
          orderId: order.id, checkoutPosts: posts.length, additionalCheckoutPosts: posts.length-beforeB, previewCount: previews.length,
          visibleNotices: await b.locator('[role="status"],[role="alert"]').allTextContents(), stock: await stock(), paymentAttempts: 0 }, checkoutPosts: posts });
        report.stage = 'explicit-earlier-request-notice';
        await notice.waitFor();
        Object.assign(report, { status: 'PASS', stage: 'complete', earlierRequestNotice: 'PASS' });
      } catch (error) {
        await b.screenshot({ path: `${dir}/failure-b.png` }).catch(() => {}); throw error;
      } finally { report.checkoutPosts = posts; report.previewCount = previews.length; await context.close(); }
    }, { evidenceDirectory: dir, engine: locks ? 'chromium' : 'firefox' });
  } catch (error) {
    report.status = 'FAIL'; report.error = String(error instanceof Error ? error.message : 'unknown')
      .replace(/(?:pk|sk)_(?:test|live)_\w+|\w+_secret_\w+|Bearer\s+\S+|postgres(?:ql)?:\/\/\S+/g, '[REDACTED]').slice(0,1500);
    process.exitCode = 1;
  } finally { reports.push(report); await writeFile(`${directory}/results.json`, JSON.stringify(reports,null,2)+'\n'); }
  console.log(JSON.stringify({ name, status: report.status, stage: report.stage, error: report.error }));
}
