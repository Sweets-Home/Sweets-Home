import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { createApiClient, type Order } from '@sah/contracts';
import { withBrowserSandbox } from './sandbox.mts';

const P = {
  buyer1: '00000000-0000-4000-8000-000000000021', buyer2: '00000000-0000-4000-8000-000000000022',
  makerA: '00000000-0000-4000-8000-000000000011', makerB: '00000000-0000-4000-8000-000000000012',
  founder: '00000000-0000-4000-8000-000000000001',
};
const makerAId = '00000000-0000-4000-8000-000000000501';
const makerBId = '00000000-0000-4000-8000-000000000502';
const evidenceDirectory = resolve(process.env.W6_EVIDENCE_DIR ?? 'evidence/runs/w6', randomUUID());
await mkdir(evidenceDirectory, { recursive: true });
const results: { name: string; passed: boolean; detail?: unknown }[] = [];
let succeeded = false;
let overallError: string | undefined;

try { await withBrowserSandbox(async ({ browser, apiUrl, webUrl, build }) => {
  async function as(personId: string) {
    const guest = createApiClient({ baseUrl: apiUrl, getToken: () => null });
    const session = await guest.signIn(personId);
    return createApiClient({ baseUrl: apiUrl, getToken: () => session.token });
  }
  const operator = await as(P.founder);
  const buyer1 = await as(P.buyer1), buyer2 = await as(P.buyer2);
  const makerA = await as(P.makerA), makerB = await as(P.makerB);
  const contexts = [];
  async function pageAs(persona: RegExp) {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 } });
    contexts.push(context);
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(`${webUrl}/en/sign-in`, { timeout: 90_000 });
    await page.getByRole('button', { name: persona }).click();
    await page.getByRole('heading', { name: /Desserts near you|Requests|Operations/, exact: true }).waitFor();
    await page.getByText(new RegExp(build)).waitFor();
    return page;
  }
  async function place(page: Page, titles: string[]) {
    for (const title of titles) {
      await page.locator('nav').getByRole('link', { name: 'Discover', exact: true }).click();
      await page.getByRole('link', { name: title, exact: true }).click();
      await page.getByRole('button', { name: 'Add to basket', exact: true }).click();
      await page.getByText('Added to basket', { exact: true }).waitFor();
    }
    await page.locator('nav').getByRole('link', { name: /^Basket/ }).click();
    await page.getByRole('button', { name: 'Set up a test card', exact: true }).click();
    await page.getByRole('button', { name: 'Review', exact: true }).click();
    await page.getByRole('heading', { name: 'Review your request', exact: true }).waitFor();
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === `${apiUrl}/v1/checkouts` && r.request().method() === 'POST'),
      page.getByRole('button', { name: 'Place request', exact: true }).click(),
    ]);
    assert.ok([200, 201, 202].includes(response.status()), `checkout returned ${response.status()}`);
    const receipt = await response.json();
    await page.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
    return receipt;
  }
  async function advance() { await operator.dev.advanceClock(300_001); await operator.dev.drain(); }
  async function untilOrder(id: string, client: typeof buyer1, done: (order: Order) => boolean) {
    for (let i = 0; i < 100; i++) {
      await operator.dev.drain();
      const order = await client.order(id);
      if (done(order)) return order;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error(`Order ${id} did not reach the expected server state`);
  }
  async function accept(id: string, maker: typeof makerA) {
    await maker.accept(id, (await maker.order(id)).version);
    await untilOrder(id, maker, order => order.status === 'confirmed');
  }
  async function accessible(page: Page) {
    const source = process.env.AXE_CORE_PATH;
    assert.ok(source && resolve(source) === source, 'Set AXE_CORE_PATH to the installed axe-core axe.min.js');
    await page.addScriptTag({ content: await readFile(source, 'utf8') });
    const scan = await page.evaluate(async () => (globalThis as any).axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] },
    }));
    const serious = scan.violations.filter((v: any) => ['serious', 'critical'].includes(v.impact));
    assert.deepEqual(serious.map((v: any) => ({ id: v.id, nodes: v.nodes.map((n: any) => n.target) })), []);
  }
  async function run(name: string, test: () => Promise<unknown>) {
    try { const detail = await test(); results.push({ name, passed: true, detail }); console.log(`PASS ${name}`); }
    catch (error) {
      results.push({ name, passed: false, detail: error instanceof Error ? error.message : String(error) });
      for (const [i, context] of contexts.entries()) for (const [j, page] of context.pages().entries()) {
        await page.screenshot({ path: resolve(evidenceDirectory, `failure-${results.length}-${i}-${j}.png`), fullPage: true }).catch(() => {});
      }
      throw error;
    } finally {
      const closed = await Promise.allSettled(contexts.splice(0).map(context => context.close()));
      // A failed test keeps its original error; successful tests must also close all contexts successfully.
      if (results.at(-1)?.passed) for (const result of closed) if (result.status === 'rejected') throw result.reason;
    }
  }

  await run('same server order in EN/AR, pickup and earnings, no serious accessibility violations', async () => {
    const buyer = await pageAs(/Buyer One/);
    const receipt = await place(buyer, ['Brownie tray']);
    const id = receipt.orders[0].sellerOrderId;
    await buyer.goto(`${webUrl}/en/orders/${id}`);
    await buyer.getByRole('heading', { name: 'Request submitted', exact: true }).waitFor();
    assert.equal(await buyer.getByRole('timer').getAttribute('aria-live'), 'off');
    await buyer.getByTestId('countdown-absolute').waitFor();
    assert.equal((await buyer1.order(id)).status, 'held');
    await accessible(buyer);
    await advance();
    const maker = await pageAs(/^Maker A /);
    await maker.getByRole('link', { name: 'Brownie tray', exact: true }).click();
    await maker.getByRole('button', { name: 'Accept', exact: true }).click();
    await untilOrder(id, makerA, order => order.status === 'confirmed');
    await maker.getByRole('heading', { name: 'Confirmed: ready for pickup', exact: true }).waitFor();
    await buyer.reload();
    await buyer.getByRole('heading', { name: 'Confirmed', exact: true }).waitFor();
    await buyer.getByRole('button', { name: 'Show pickup code', exact: true }).click();
    const code = (await buyer.locator('.handoff strong').innerText()).replace(/\D/g, '');
    assert.match(code, /^\d{6}$/);
    await buyer.getByRole('link', { name: 'العربية', exact: true }).click();
    await buyer.locator('html[lang="ar"][dir="rtl"]').waitFor();
    await buyer.getByRole('heading', { name: 'تم التأكيد', exact: true }).waitFor();
    await buyer.getByRole('button', { name: 'إظهار رمز الاستلام', exact: true }).click();
    assert.equal((await buyer.locator('.handoff strong').innerText()).replace(/\D/g, ''), code);
    await buyer.setViewportSize({ width: 390, height: 844 });
    assert.equal(await buyer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await accessible(buyer);
    await buyer.screenshot({ path: resolve(evidenceDirectory, 'arabic-order.png'), fullPage: true });
    await maker.getByRole('button', { name: 'Enter pickup code', exact: true }).click();
    await maker.getByLabel('Customer code', { exact: true }).fill(code);
    await maker.getByRole('button', { name: 'Complete pickup', exact: true }).click();
    await maker.getByRole('heading', { name: 'Picked up', exact: true }).waitFor();
    const statement = await makerA.statement();
    const line = statement.lines.find(l => l.sellerOrderId === id);
    assert.equal(line?.earningReason, 'verified_handoff');
    assert.equal(line?.payableMinor, 1680);
    await maker.locator('nav').getByRole('link', { name: 'Earnings', exact: true }).click();
    await maker.getByText(/Pickup verified/).waitFor();
    await maker.getByText(/\$16\.80/).first().waitFor();
    const order = await buyer1.order(id);
    assert.equal(order.status, 'completed');
    assert.equal(order.payment.attempts.filter(a => a.status === 'succeeded').length, 1);
    const capturedMinor = order.payment.attempts.filter(a => a.status === 'succeeded').reduce((sum, attempt) => sum + attempt.amountMinor, 0);
    assert.equal(capturedMinor, 2120);
    return { orderId: id, capturedMinor, payableMinor: line.payableMinor };
  });

  await run('two-maker UI checkout charges only the accepting maker', async () => {
    const buyer = await pageAs(/Buyer Two/);
    const receipt = await place(buyer, ['Date maamoul box', 'Ghorayeba box']);
    assert.equal(receipt.orders.length, 2);
    const a = receipt.orders.find(o => o.makerId === makerAId).sellerOrderId;
    const b = receipt.orders.find(o => o.makerId === makerBId).sellerOrderId;
    await advance(); await accept(a, makerA);
    await makerB.decline(b, (await makerB.order(b)).version, 'Synthetic unavailable item');
    await operator.dev.drain();
    await buyer.reload();
    await buyer.getByText(/Total captured before refunds:.*\$19\.08/).waitFor();
    await buyer.locator('.outcome').filter({ has: buyer.getByRole('heading', { name: 'Maker A Sweets (sandbox)', exact: true }) })
      .getByText(/Charged.*\$19\.08/).waitFor();
    await buyer.locator('.outcome').filter({ has: buyer.getByRole('heading', { name: 'Maker B Bakery (sandbox)', exact: true }) })
      .getByText('Not charged', { exact: true }).waitFor();
    const accepted = await buyer2.order(a), declined = await buyer2.order(b);
    assert.equal(accepted.status, 'confirmed'); assert.equal(declined.status, 'declined');
    const capturedMinor = accepted.payment.attempts.filter(p => p.status === 'succeeded').reduce((n,p) => n+p.amountMinor,0);
    assert.equal(capturedMinor, 1908);
    assert.equal(declined.payment.attempts.length, 0);
    await buyer.screenshot({ path: resolve(evidenceDirectory, 'two-maker-outcome.png'), fullPage: true });
    return { acceptedOrder: a, declinedOrder: b, capturedMinor };
  });

  await run('maker cancels from the real UI and settles exactly one full refund', async () => {
    const buyer = await pageAs(/Buyer One/);
    const receipt = await place(buyer, ['Ghorayeba box']);
    const id = receipt.orders[0].sellerOrderId;
    await advance(); await accept(id, makerB);
    const maker = await pageAs(/^Maker B /);
    await maker.locator(`a[href="/en/orders/${id}"]`).click();
    await maker.getByRole('button', { name: 'Cancel this order', exact: true }).click();
    await maker.getByLabel('Reason', { exact: true }).fill('Synthetic damaged package');
    await maker.getByRole('radio', { name: 'Put the item back in stock', exact: true }).check();
    await maker.getByRole('button', { name: 'Cancel and start the customer refund', exact: true }).click();
    const order = await untilOrder(id, buyer1, order => order.status === 'canceled'
      && order.payment.refunds.length === 1 && order.payment.refunds[0].status === 'settled');
    assert.equal(order.status, 'canceled'); assert.equal(order.cancelReason, 'maker_canceled');
    assert.equal(order.payment.refunds.length, 1);
    assert.equal(order.payment.refunds[0].status, 'settled'); assert.equal(order.payment.refunds[0].amountMinor, 1590);
    await assert.rejects(makerB.makerCancel(id, order.version, 'Repeated synthetic cancellation', 'return_to_stock'), { code: 'maker_cancel_not_available' });
    await operator.dev.drain();
    assert.equal((await buyer1.order(id)).payment.refunds.length, 1);
    await maker.reload();
    await maker.getByRole('heading', { name: 'Canceled', exact: true }).waitFor();
    assert.equal(await maker.getByRole('button', { name: 'Cancel this order', exact: true }).count(), 0);
    await buyer.goto(`${webUrl}/en/orders/${id}`);
    await buyer.getByText('The payment was refunded in full.', { exact: true }).waitFor();
    await buyer.getByText(/Refunded.*\$15\.90/).first().waitFor();
    await accessible(buyer);
    await buyer.screenshot({ path: resolve(evidenceDirectory, 'maker-refund.png'), fullPage: true });
    return { orderId: id, refunds: order.payment.refunds.length, settledRefundMinor: order.payment.refunds[0].amountMinor };
  });
}, { evidenceDirectory });
  succeeded = true;
} catch (error) {
  overallError = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  await writeFile(resolve(evidenceDirectory, 'results.json'), JSON.stringify({
    status: succeeded ? 'passed' : 'failed', error: overallError,
    cleanup: succeeded ? process.env.KEEP_TEST_DB === '1' ? 'owned database retained' : 'owned database dropped' : 'not certified; see error',
    recordedAt: new Date().toISOString(), sourceRevision: process.env.W6_SOURCE_REVISION ?? 'local-unpublished',
    backend: 'real local PostgreSQL 16 sandbox; fake provider', acceptance: 'A01–A12 remain pending independent integrated QA', results,
  }, null, 2) + '\n');
  console.log(`W6 report: ${resolve(evidenceDirectory, 'results.json')}`);
}
