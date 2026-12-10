import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createApiClient } from '../../../../packages/contracts/src/client';
import { withBrowserSandbox } from '../../../../apps/web/e2e/sandbox.mts';
const source = '19eea628ec2a384b3d2021899e956678d8db675c';
const reports: unknown[] = [];
for (const locks of [true, false]) {
  process.env.W6_CHROMIUM_ARGS = JSON.stringify(locks ? [] : ['--disable-blink-features=WebLocks']);
  const dir = fileURLToPath(new URL(`./automated/tabs-${locks ? 'locks' : 'no-locks'}/`, import.meta.url));
  const report: Record<string, unknown> = { source, requestedWebLocks: locks, passed: false };
  try {
    await withBrowserSandbox(async ({ browser, webUrl, apiUrl, build }) => {
      const context = await browser.newContext();
      const pages = await Promise.all([context.newPage(), context.newPage()]);
      const previews: Array<{ offers: Array<{ offerId: string; digest: string }> }> = [];
      context.on('response', async response => {
        if (response.url() === `${apiUrl}/v1/checkout/preview` && response.ok()) previews.push(await response.json());
      });
      await Promise.all(pages.map(async page => {
        await page.goto(`${webUrl}/en/sign-in`);
        await page.getByRole('button', { name: /Buyer One/ }).click();
        await page.getByRole('heading', { name: 'Desserts near you', exact: true }).waitFor();
        await page.getByText(new RegExp(build)).waitFor();
      }));
      // Web Locks is a secure-context API; about:blank before navigation is not
      // the loopback application environment under test.
      report.observedWebLocks = await pages[0].evaluate(() => typeof navigator.locks !== 'undefined');
      assert.equal(report.observedWebLocks, locks, 'Browser feature flag must genuinely remove Web Locks');
      for (const title of ['Date maamoul box', 'Ghorayeba box']) {
        await pages[0].locator('nav').getByRole('link', { name: 'Discover', exact: true }).click();
        await pages[0].getByRole('link', { name: title, exact: true }).click();
        await pages[0].getByRole('button', { name: 'Add to basket', exact: true }).click();
        await pages[0].getByText('Added to basket', { exact: true }).waitFor();
      }
      await pages[1].reload();
      for (const page of pages) {
        await page.locator('nav').getByRole('link', { name: /^Basket/ }).click();
        await page.getByRole('button', { name: 'Set up a test card', exact: true }).click();
        await page.getByRole('button', { name: 'Review', exact: true }).click();
        await page.getByRole('heading', { name: 'Review your request', exact: true }).waitFor();
      }
      assert.equal(previews.length, 2);
      assert.deepEqual(previews[0].offers.map(x=>x.digest), previews[1].offers.map(x=>x.digest));
      assert.notDeepEqual(previews[0].offers.map(x=>x.offerId), previews[1].offers.map(x=>x.offerId));
      const clicks: number[] = [];
      await Promise.all(pages.map(async page => { clicks.push(performance.now()); await page.getByRole('button', { name: 'Place request', exact: true }).click(); }));
      await Promise.all(pages.map(page => page.getByRole('heading', { name: 'Your requests', exact: true }).waitFor()));
      const guest = createApiClient({ baseUrl: apiUrl, getToken: ()=>null });
      const session = await guest.signIn('00000000-0000-4000-8000-000000000021');
      const buyer = createApiClient({ baseUrl: apiUrl, getToken: ()=>session.token });
      const history = await buyer.intents();
      assert.equal(history.intents.length, 1);
      const receipt = await buyer.intent(history.intents[0].clientIntentId);
      assert.equal(receipt.orders.length, 2);
      const orders = await Promise.all(receipt.orders.map(x=>buyer.order(x.sellerOrderId)));
      assert.ok(orders.every(x=>x.status==='held' && x.payment.attempts.length===0));
      report.passed = true;
      report.build = build;
      report.clickInvocationSpreadMs = Math.max(...clicks)-Math.min(...clicks);
      report.intent = receipt.clientIntentId;
      report.previews = previews.map(x=>x.offers.map(y=>({ offerId:y.offerId, digest:y.digest })));
      report.orders = orders.map(x=>({ id:x.id, makerId:x.maker.id, status:x.status, attempts:x.payment.attempts.length }));
      report.scope = 'Two pages opened before initialization in a fresh browser context; identical reviewed two-maker basket; separate previews; concurrent click invocations; one checkout and two held seller orders. Seed stock A5/B3, rather than exact two-unit fork. Not a phone/web simultaneous race.';
      for (let i=0;i<pages.length;i++) await pages[i].screenshot({ path: fileURLToPath(new URL(`./automated/tabs-${locks ? 'locks' : 'no-locks'}/tab-${i}.png`, import.meta.url)) });
      await context.close();
    }, { evidenceDirectory: dir });
  } catch (error) { report.error = error instanceof Error ? error.message : 'unknown'; throw error; }
  finally { reports.push(report); await writeFile(fileURLToPath(new URL('./automated/tabs-results.json', import.meta.url)), JSON.stringify(reports,null,2)+'\n'); }
}
