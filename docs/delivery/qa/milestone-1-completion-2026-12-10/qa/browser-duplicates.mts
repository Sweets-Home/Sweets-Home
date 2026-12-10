import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApiClient } from '../../../../../packages/contracts/src/client';
import { assertRunIdentity } from '../../../../../apps/api/src/ops/truncate';
import { withTx } from '../../../../../apps/api/src/db/pool';
import { withBrowserSandbox } from './browser-sandbox.mts';

const attempt = new Date().toISOString().replace(/[:.]/g, '-');
const directory = fileURLToPath(new URL(`./browser-duplicates/${attempt}/`, import.meta.url));
await mkdir(directory, { recursive: true });
const reports: Record<string, unknown>[] = [];
const safeError = (error: unknown) => String(error instanceof Error ? error.message : 'unknown')
  .replace(/(?:pk|sk)_(?:test|live)_\w+|\w+_secret_\w+|Bearer\s+\S+|postgres(?:ql)?:\/\/\S+/g, '[REDACTED]').slice(0, 1200);

for (const locks of [true, false]) {
  const name = locks ? 'chromium-with-locks' : 'firefox-without-locks';
  const dir = fileURLToPath(new URL(`./browser-duplicates/${attempt}/${name}/`, import.meta.url));
  await mkdir(dir, { recursive: true });
  const report: Record<string, unknown> = { source, surface: `Windows ${locks ? 'Chromium' : 'Firefox'} browser, not native Android`, name, status: 'BLOCKED',
    requestedLocks: locks, stage: 'startup', mechanism: locks ? 'secure loopback' : 'real Firefox preference dom.weblocks.enabled=false, fresh isolated profile, secure loopback; no injected API override' };
  process.env.W6_CHROMIUM_ARGS = JSON.stringify(['--no-proxy-server']);
  try {
    await withBrowserSandbox(async ({ browser, webUrl, apiUrl, build, pool, owner }) => {
      Object.assign(report, { build, browserVersion: browser.version(), webUrl, apiUrl, dbName: owner.dbName, runId: owner.runId });
      await assertRunIdentity(pool, owner);
      const publicApi = createApiClient({ baseUrl: apiUrl, getToken: () => null });
      const catalog = await publicApi.discovery('00000000-0000-4000-8000-000000000101');
      const brownies = catalog.listings.filter(listing => listing.title === 'Brownie tray');
      assert.equal(brownies.length, 1);
      const brownieId = brownies[0].listingId;
      await withTx(pool, async tx => {
        const before = await tx.query('SELECT id,on_hand,held FROM stock_items WHERE listing_id=$1 FOR UPDATE', [brownieId]);
        assert.equal(before.rowCount, 1); assert.equal(before.rows[0].on_hand, 1); assert.equal(before.rows[0].held, 0);
        await tx.query('UPDATE stock_items SET on_hand=2 WHERE id=$1', [before.rows[0].id]);
        await tx.query("INSERT INTO stock_movements(stock_item_id,kind,quantity,reason,at) VALUES($1,'correction_add',1,'isolated exact-two-unit QA fixture',now())", [before.rows[0].id]);
      });
      const stock = async () => (await pool.query('SELECT on_hand,held,on_hand-held AS available FROM stock_items WHERE listing_id=$1', [brownieId])).rows[0];
      const context = await browser.newContext();
      const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
      const previews: Array<{ offers: Array<{ offerId: string; digest: string }> }> = [];
      const posts: Array<{ intentId: string; cardDigest: string }> = [];
      context.on('response', async response => {
        if (response.url() === `${apiUrl}/v1/checkout/preview` && response.ok()) previews.push(await response.json());
      });
      context.on('request', request => {
        if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/v1/checkouts') return;
        const body = request.postDataJSON();
        posts.push({ intentId: body.clientIntentId, cardDigest: createHash('sha256').update(String(body.paymentMethodRef)).digest('hex') });
      });
      try {
        report.stage = 'feature-and-basket';
        await Promise.all([first, second].map(async page => {
          await page.goto(`${webUrl}/en/sign-in`);
          await page.getByRole('button', { name: /Buyer One/ }).click();
          await page.getByRole('heading', { name: 'Desserts near you', exact: true }).waitFor();
          await page.getByText(new RegExp(build)).waitFor();
        }));
        const features = await first.evaluate(() => ({ secureContext: isSecureContext, webLocks: typeof navigator.locks !== 'undefined' }));
        report.observedFeatures = features;
        assert.equal(features.webLocks, locks, 'Actual app origin must have the requested Web Locks availability');
        await first.getByRole('link', { name: 'Brownie tray', exact: true }).click();
        await first.getByRole('button', { name: 'Add to basket', exact: true }).click();
        await first.getByText('Added to basket', { exact: true }).waitFor();
        await second.reload();
        for (const page of [first, second]) {
          await page.locator('nav').getByRole('link', { name: /^Basket/ }).click();
          await page.getByRole('button', { name: 'Set up a test card', exact: true }).click();
          await page.getByRole('button', { name: 'Review', exact: true }).click();
          await page.getByRole('heading', { name: 'Review your request', exact: true }).waitFor();
        }
        assert.equal(previews.length, 2);
        assert.deepEqual(previews[0].offers.map(x => x.digest), previews[1].offers.map(x => x.digest));
        assert.notDeepEqual(previews[0].offers.map(x => x.offerId), previews[1].offers.map(x => x.offerId));
        assert.deepEqual(await stock(), { on_hand: 2, held: 0, available: 2 });
        report.beforeSubmit = { stock: await stock(), previews: previews.map(x => x.offers) };
        report.stage = 'simultaneous-submit';
        const clicks: number[] = [];
        // Hold outbound checkout transport until both real UI handlers have been invoked.
        // Otherwise a fast successful first tab can navigate the second tab before its automation click.
        let releasePosts!: () => void;
        const postsAllowed = new Promise<void>(done => { releasePosts = done; });
        await context.route('**/v1/checkouts', async route => { await postsAllowed; await route.continue(); });
        try {
          const buttons = await Promise.all([first, second].map(page => page.getByRole('button', { name: 'Place request', exact: true }).elementHandle()));
          assert.ok(buttons.every(Boolean), 'Both independently reviewed tabs must offer Place request before the race');
          await Promise.all(buttons.map(async button => {
            clicks.push(performance.now());
            await button!.evaluate((element: HTMLButtonElement) => {
              if (element.disabled) throw new Error('Reviewed Place request unexpectedly disabled');
              element.click();
            });
          }));
          report.realUiPlaceInvocations = clicks.length;
        } finally { releasePosts(); }
        await Promise.all([first, second].map(page => page.getByRole('heading', { name: 'Your requests', exact: true }).waitFor()));
        const guest = createApiClient({ baseUrl: apiUrl, getToken: () => null });
        const session = await guest.signIn('00000000-0000-4000-8000-000000000021');
        const buyer = createApiClient({ baseUrl: apiUrl, getToken: () => session.token });
        let history = await buyer.intents();
        assert.equal(history.intents.length, 1);
        const receipt = await buyer.intent(history.intents[0].clientIntentId);
        assert.equal(receipt.orders.length, 1);
        const order = await buyer.order(receipt.orders[0].sellerOrderId);
        assert.equal(order.status, 'held'); assert.equal(order.payment.attempts.length, 0);
        assert.deepEqual(await stock(), { on_hand: 2, held: 1, available: 1 });
        assert.equal(new Set(posts.map(x => x.cardDigest)).size, 1, 'Both tabs must use the same saved synthetic card');
        Object.assign(report, { simultaneous: 'PASS', originalIntent: receipt.clientIntentId, originalOrder: order.id,
          clickInvocationSpreadMs: Math.max(...clicks) - Math.min(...clicks), afterRace: { stock: await stock(), attempts: 0 },
          checkoutPosts: posts });
        await first.screenshot({ path: `${dir}/race-tab-a.png` });
        await second.screenshot({ path: `${dir}/race-tab-b.png` });
        report.stage = 'stale-tab-and-explicit-repeat';
        // Finish acknowledges the recovered result. Re-add the identical basket through the UI;
        // navigating straight back correctly recovers that receipt rather than offering a new review.
        await second.getByRole('button', { name: 'Continue browsing', exact: true }).click();
        await second.getByRole('link', { name: 'Brownie tray', exact: true }).click();
        await second.getByRole('button', { name: 'Add to basket', exact: true }).click();
        await second.getByText('Added to basket', { exact: true }).waitFor();
        await second.locator('nav').getByRole('link', { name: /^Basket/ }).click();
        await second.getByRole('button', { name: 'Review', exact: true }).click();
        await second.getByText(/^You already sent this request at/).waitFor();
        assert.equal((await buyer.intents()).intents.length, 1);
        await second.screenshot({ path: `${dir}/stale-tab-warning.png` });
        await second.getByRole('button', { name: 'Send a new request', exact: true }).click();
        await second.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
        history = await buyer.intents(); assert.equal(history.intents.length, 2);
        const successor = history.intents.find(x => x.clientIntentId !== receipt.clientIntentId)!;
        const secondReceipt = await buyer.intent(successor.clientIntentId); assert.equal(secondReceipt.orders.length, 1);
        const secondOrder = await buyer.order(secondReceipt.orders[0].sellerOrderId);
        assert.equal(secondOrder.status, 'held'); assert.equal(secondOrder.payment.attempts.length, 0);
        const lineage = await pool.query('SELECT p.client_intent_id AS repeat_of FROM checkout_sessions s JOIN checkout_sessions p ON p.id=s.repeat_of_session_id WHERE s.client_intent_id=$1', [successor.clientIntentId]);
        assert.equal(lineage.rowCount, 1); assert.equal(lineage.rows[0].repeat_of, receipt.clientIntentId);
        assert.deepEqual(await stock(), { on_hand: 2, held: 2, available: 0 });
        Object.assign(report, { status: 'PASS', staleTab: 'PASS', explicitRepeat: 'PASS', successorIntent: successor.clientIntentId,
          successorOrder: secondOrder.id, repeatOf: lineage.rows[0].repeat_of, finalStock: await stock(), stage: 'complete' });
        await second.screenshot({ path: `${dir}/explicit-repeat.png` });
      } catch (error) {
        await first.screenshot({ path: `${dir}/failure.png` }).catch(() => {});
        await second.screenshot({ path: `${dir}/failure-tab-b.png` }).catch(() => {});
        report.failureUi = await Promise.all([first, second].map(page => page.evaluate(() => ({
          path: location.pathname, headings: Array.from(document.querySelectorAll('h1,h2')).map(x => x.textContent),
          buttons: Array.from(document.querySelectorAll('button')).map(x => ({ text: x.textContent, disabled: x.disabled })),
          notices: Array.from(document.querySelectorAll('[role="alert"],[role="status"]')).map(x => x.textContent),
        })).catch(() => ({ unavailable: true }))));
        throw error;
      } finally { await context.close(); }
    }, { evidenceDirectory: dir, engine: locks ? 'chromium' : 'firefox' });
  } catch (error) { report.status = 'FAIL'; report.error = safeError(error); process.exitCode = 1; }
  finally { reports.push(report); await writeFile(`${directory}/results.json`, JSON.stringify(reports, null, 2) + '\n'); }
  console.log(JSON.stringify({ name, status: report.status, simultaneous: report.simultaneous, stage: report.stage, error: report.error }));
}
