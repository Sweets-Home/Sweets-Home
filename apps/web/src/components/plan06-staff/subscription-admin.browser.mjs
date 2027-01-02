// Run directly with Node and an already installed PLAYWRIGHT_MODULE.
// Render the fixture component in memory, without starting an app or server.
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT_MODULE).href);
const { outputFiles } = await build({
  stdin: {
    loader: 'tsx', resolveDir: fileURLToPath(new URL('.', import.meta.url)),
    contents: `
      import { createRoot } from 'react-dom/client';
      import { flushSync } from 'react-dom';
      import { subscriptionFixtures as f } from '@sah/contracts';
      import { LocaleProvider } from '../../lib/locale';
      import '../../app/[locale]/styles.css';
      import { SubscriptionAdmin, captureSubscriptionRead } from './subscription-admin';
      const root = createRoot(document.querySelector('main'));
      window.openFixture = (locale, role) => {
        const payload = role === 'FIN' ? f.finance : f.support;
        const { makerId, marketId, actorId, currency } = payload.owner;
        const session = {
          mode: 'fixture', client: {}, marketId, restoring: false, isSessionCurrent: () => true,
          market: { id: marketId, currency, currencyExponent: 2, timezone: 'America/New_York' },
          person: { personId: actorId, grants: [{ role, marketId, expiresAt: null }] },
        };
        const selection = role === 'FIN' ? { role, makerId, invoiceId: payload.invoiceId } : { role, makerId };
        const read = captureSubscriptionRead(session, selection, payload);
        const paint = () => flushSync(() => root.render(<LocaleProvider locale={locale}>
          <SubscriptionAdmin session={session} selection={selection} read={read} />
        </LocaleProvider>));
        paint();
        window.signOut = () => { session.person = null; paint(); };
      };
    `,
  },
  write: false, bundle: true, jsx: 'automatic', outdir: 'memory', define: { 'process.env.NODE_ENV': '"production"' },
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_BIN });
try {
  for (const locale of ['en', 'ar']) {
    const page = await browser.newPage({ offline: true, viewport: { width: 320, height: 720 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', req => errors.push(req.resourceType()));
    await page.setContent('<!doctype html><main class="wrap"></main>');
    await page.addStyleTag({ content: outputFiles.find(f => f.path.endsWith('.css')).text });
    await page.addScriptTag({ content: outputFiles.find(f => f.path.endsWith('.js')).text });
    await page.evaluate(lang => window.openFixture(lang, 'FIN'), locale);
    const fits = async () => assert(await page.evaluate(() =>
      document.documentElement.scrollWidth <= innerWidth &&
      [...document.querySelectorAll('section, article, dd, summary')].every(el => el.scrollWidth <= el.clientWidth + 1)));
    assert.equal(await page.locator('main > div').getAttribute('dir'), locale === 'ar' ? 'rtl' : 'ltr');
    assert(await page.evaluate(lang => [19.99, 9, 0.61, 0].every(n => document.body.innerText.includes(
      new Intl.NumberFormat(lang, { style: 'currency', currency: 'USD' }).format(n))), locale));
    await fits();
    const disclosures = page.locator('summary');
    assert.equal(await disclosures.count(), 3);
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Tab');
      assert(await disclosures.nth(i).evaluate(el => el === document.activeElement && el.matches(':focus-visible')));
      await page.keyboard.press(i === 1 ? 'Space' : 'Enter');
      assert(await disclosures.nth(i).evaluate(el => el.parentElement.open));
      await fits();
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await fits();
    await page.evaluate(() => window.signOut());
    assert.equal(await page.locator('time, bdi, summary').count(), 0);
    await page.setViewportSize({ width: 320, height: 720 });
    await page.evaluate(lang => window.openFixture(lang, 'SUP'), locale);
    assert.equal(await page.locator('li time').count(), 1);
    assert.doesNotMatch(await page.locator('main').innerHTML(), /00000000-|USD|\$|<details|<dl/);
    await fits();
    assert.deepEqual(errors, []);
    console.log(locale, 'passed amounts, direction, keyboard, 320/1280px, logout and Support in Chromium', browser.version());
    await page.close();
  }
} finally {
  await browser.close();
}
