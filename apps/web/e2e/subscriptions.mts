import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import { withBrowserSandbox } from './sandbox.mts';

/** P06-19B · the isolated plan flow through the real API, screens, worker and in-app notices. Fake payments only. */
const makerAId = '00000000-0000-4000-8000-000000000501';
const start = '2027-01-05T15:00:00.000Z';
const due = '2027-02-05T16:00:00.000Z';
const evidenceDirectory = resolve(process.env.W6_EVIDENCE_DIR ?? 'evidence/runs/p06-19b', randomUUID());
await mkdir(evidenceDirectory, { recursive: true });
const results: { name: string; passed: boolean; detail?: unknown }[] = [];
let succeeded = false;
let overallError: string | undefined;

try { await withBrowserSandbox(async ({ browser, webUrl, build, subscriptions: world }) => {
  assert.ok(world);
  const contexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
  const errors: string[] = [];
  const count = async (sql: string) => (await world.rows(sql)).length;
  const income = () => count("SELECT FROM journals WHERE kind='subscription_collection'");

  /** The browser clock starts with the server's and keeps running beside it. A later month needs a new sign-in. */
  async function pageAs(persona: RegExp, path: string, locale = 'en', viewport = { width: 1200, height: 900 }) {
    const context = await browser.newContext({ viewport });
    contexts.push(context);
    await context.clock.install({ time: world!.now() });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${webUrl}/en/sign-in`, { timeout: 90_000 });
    await page.getByRole('button', { name: persona }).click();
    await page.getByRole('heading', { name: /Desserts near you|Requests|Operations/, exact: true }).waitFor();
    await page.getByText(new RegExp(build)).waitFor();
    await page.goto(`${webUrl}/${locale}/${path}`, { timeout: 90_000 });
    return page;
  }
  const press = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' }).click();
  async function accessible(page: Page, name: string) {
    await page.addScriptTag({ content: await readFile(process.env.AXE_CORE_PATH!, 'utf8') });
    const scan = await page.evaluate(async () => (globalThis as any).axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } }));
    await page.screenshot({ path: resolve(evidenceDirectory, `${name}.png`), fullPage: true });
    const serious = scan.violations.filter((v: any) => ['serious', 'critical'].includes(v.impact));
    assert.deepEqual(serious.map((v: any) => ({ id: v.id, nodes: v.nodes.map((n: any) => n.target) })), []);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${name} overflows`);
  }
  async function staff(page: Page, task: string, audience?: string) {
    await page.getByRole('combobox', { name: 'Task' }).selectOption({ label: task });
    if (audience) await page.getByRole('combobox', { name: 'Applies to' }).selectOption(audience);
    else await page.getByLabel('Maker ID', { exact: true }).fill(makerAId);
    await press(page, 'Open');
  }
  async function change(page: Page, name: string) {
    await press(page, name);
    await page.getByRole('region', { name: 'Review this change' }).getByRole('checkbox').check();
    await press(page, 'Confirm change');
    await page.getByRole('region', { name: 'Change receipt' }).waitFor();
  }
  async function run(name: string, test: () => Promise<unknown>) {
    try {
      const detail = await test();
      assert.deepEqual(errors, [], 'page errors');
      results.push({ name, passed: true, detail }); console.log(`PASS ${name}`);
    } catch (error) {
      results.push({ name, passed: false, detail: error instanceof Error ? error.message : String(error) });
      for (const [i, context] of contexts.entries()) for (const [j, page] of context.pages().entries()) {
        await page.screenshot({ path: resolve(evidenceDirectory, `failure-${results.length}-${i}-${j}.png`), fullPage: true }).catch(() => {});
      }
      throw error;
    } finally { await Promise.allSettled(contexts.splice(0).map(context => context.close())); }
  }

  await run('an Admin drafts an offer and only a different Owner can publish it', async () => {
    const author = await pageAs(/Founder A/, 'ops');
    await staff(author, 'Draft offers (Admin)', 'market');
    await press(author, 'New offer');
    for (const [label, value] of [['Offer opens', '2027-01-01T00:00'], ['Offer closes', '2027-01-31T00:00'],
      ['Makers qualify from', '2027-01-01T00:00'], ['Makers qualify until', '2027-01-31T00:00']]) await author.getByLabel(label, { exact: true }).fill(value);
    await author.getByRole('form', { name: 'Offer draft' }).getByRole('textbox').last().fill('Synthetic launch offer');
    await press(author, 'Preview impact');
    await press(author, 'Save draft');
    await author.getByText('Draft saved. A different Owner must approve it.').waitFor();
    await author.getByRole('combobox', { name: 'Task' }).selectOption({ label: 'Decide offers (Owner)' });
    await press(author, 'Open');
    await author.getByText('You wrote this version. A different Owner must decide.').waitFor();
    assert.equal(await author.getByRole('button', { name: /^Review (approval|publication)/ }).count(), 0);

    const approver = await pageAs(/Founder B/, 'ops');
    await staff(approver, 'Decide offers (Owner)', 'market');
    for (const step of ['approve', 'publish']) {
      const before = await count('SELECT FROM audit_events');
      await approver.getByRole('button', { name: step === 'approve' ? /approval/i : /publi/i }).first().click();
      const review = approver.getByRole('region', { name: step === 'approve' ? /approval/i : /publi/i }).last();
      await review.getByRole('textbox').fill('Checked prices and dates');
      await review.locator('button[type=submit]').click();
      for (let i = 0; i < 100 && await count('SELECT FROM audit_events') === before; i++) await new Promise(done => setTimeout(done, 100));
      await approver.getByRole('region', { name: 'Subscription offers' }).getByRole('status').first().waitFor();
    }
    await accessible(approver, 'owner-offers');
    assert.equal(await count('SELECT FROM subscription_publications'), 1);
  });

  await run('a maker joins once, sees the benefit when it is recorded, and chooses how to renew', async () => {
    const maker = await pageAs(/^Maker A /, 'maker');
    await press(maker, 'See plan options');
    const offer = maker.getByRole('region', { name: 'Plan offer' });
    await offer.getByText('$19.99').first().waitFor();
    await offer.getByText('Your month starts when you pay', { exact: false }).waitFor();
    await accessible(maker, 'maker-offer');
    await offer.getByRole('checkbox').check();
    await press(maker, 'Accept and continue to payment');
    await maker.getByText('Payment confirmed. Premium is active.').waitFor();
    assert.deepEqual([await income(), await count('SELECT FROM subscription_attempts')], [1, 1]);
    const [started] = await world.rows(`SELECT i.starts_at > shown.at AS later, r.decided_at >= i.starts_at AS confirmed FROM subscription_invoices i
      JOIN subscription_results r ON r.invoice_id=i.id JOIN audit_events q ON q.action='subscription_quote.restarted'
      JOIN audit_events shown ON shown.subject_id=q.subject_id AND shown.action='subscription_quote.issued'`);
    assert.deepEqual(started, { later: true, confirmed: true });
    await world.work();
    await change(maker, 'Pay monthly on the website');
    await accessible(maker, 'maker-premium');
    const notices = await world.rows("SELECT kind,channel,delivered_at FROM notifications WHERE kind LIKE 'subscription.%'");
    assert.deepEqual(notices.map(n => n.kind).sort(), ['subscription.activation', 'subscription.next_amount', 'subscription.payment']);
    return { notices: notices.length };
  });

  await run('the next month is asked for, paid once on the website, and then stopped, in Arabic on a phone', async () => {
    world.goTo(due);
    await world.work();
    const maker = await pageAs(/^Maker A /, 'maker', 'ar', { width: 390, height: 844 });
    await maker.locator('html[lang="ar"][dir="rtl"]').waitFor();
    await press(maker, 'دفع هذه الفاتورة عبر الموقع');
    await maker.getByRole('region', { name: 'مراجعة هذا التغيير' }).getByRole('checkbox').check();
    await press(maker, 'تأكيد التغيير');
    await maker.getByRole('region', { name: 'إيصال التغيير' }).waitFor();
    assert.equal(await income(), 1);
    await press(maker, 'مراجعة الدفع عبر الموقع');
    await accessible(maker, 'maker-pay-ar');
    await maker.getByRole('button', { name: /^دفع / }).last().click();
    for (let i = 0; i < 100 && await income() < 2; i++) await new Promise(done => setTimeout(done, 100));
    await maker.getByRole('button', { name: 'إيقاف التجديد', exact: true }).waitFor();
    assert.equal(await income(), 2);
    await press(maker, 'إيقاف التجديد');
    await maker.getByRole('region', { name: 'مراجعة هذا التغيير' }).getByRole('checkbox').check();
    await press(maker, 'تأكيد التغيير');
    await maker.getByRole('region', { name: 'إيصال التغيير' }).waitFor();
    await accessible(maker, 'maker-stopped-ar');
    assert.equal(await count("SELECT FROM subscription_attempts WHERE route='website'"), 2);
  });

  await run('Finance sees no exception, Support sees dates only, and another maker sees neither', async () => {
    const finance = await pageAs(/Founder A/, 'ops');
    await staff(finance, 'Payment exceptions (Finance)');
    await finance.getByText(/No .*exceptions/i).first().waitFor();
    await accessible(finance, 'finance');
    const support = await pageAs(/Support Agent/, 'ops');
    await staff(support, 'Plan history (Support)');
    await support.getByText('Paid', { exact: true }).first().waitFor();
    assert.doesNotMatch(await support.locator('body').innerText(), /\$19\.99/);
    await accessible(support, 'support');
    const other = await pageAs(/^Maker B /, 'maker');
    await other.getByRole('button', { name: 'See plan options', exact: true }).waitFor();
    assert.doesNotMatch(await other.locator('body').innerText(), /\$19\.99/);
  });

  await run('turning the service off stops screens and jobs without touching the record', async () => {
    const before = await world.rows('SELECT id FROM subscription_consents ORDER BY id');
    world.disable();
    try {
      await assert.rejects(world.work(), /fenced/);
      const maker = await pageAs(/^Maker A /, 'maker');
      await maker.getByText('Plans are turned off in this environment.').waitFor();
      assert.equal(await maker.getByRole('button', { name: 'See plan options' }).count(), 0);
      await accessible(maker, 'maker-off');
    } finally { world.enable(); }
    assert.deepEqual(await world.rows('SELECT id FROM subscription_consents ORDER BY id'), before);
    const back = await pageAs(/^Maker A /, 'maker');
    await back.getByText('Plans are turned off in this environment.').waitFor({ state: 'detached' });
    assert.deepEqual(await world.rows("SELECT DISTINCT channel FROM notifications WHERE kind LIKE 'subscription.%'"), [{ channel: 'in_app' }]);
  });
}, { evidenceDirectory, subscriptions: { start } });
  succeeded = true;
} catch (error) {
  overallError = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  await writeFile(resolve(evidenceDirectory, 'results.json'), JSON.stringify({
    status: succeeded ? 'passed' : 'failed', error: overallError, recordedAt: new Date().toISOString(),
    sourceRevision: process.env.W6_SOURCE_REVISION ?? 'local-unpublished', backend: 'real local PostgreSQL 16 sandbox; fake provider; running clock',
    acceptance: 'A01–A12 remain pending independent integrated QA', results,
  }, null, 2) + '\n');
  console.log(`P06-19B report: ${resolve(evidenceDirectory, 'results.json')}`);
}
