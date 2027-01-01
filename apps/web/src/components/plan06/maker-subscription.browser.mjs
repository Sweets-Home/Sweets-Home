import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

// Mount just the panel on an offline blank page. No server, build output or session storage.
const playwright = process.env.PLAYWRIGHT_MODULE;
assert(playwright && isAbsolute(playwright), 'Set PLAYWRIGHT_MODULE to the installed Playwright entry file');
const library = await import(pathToFileURL(playwright).href);
const chromium = library.chromium ?? library.default.chromium;

const bundle = await build({
  bundle: true, write: false, outdir: 'in-memory', jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import './apps/web/src/app/[locale]/styles.css';
    import { createRoot } from 'react-dom/client';
    import { LocaleProvider } from './apps/web/src/lib/locale';
    import { subscriptionFixtures as f } from '@sah/contracts';
    import { MakerSubscriptionPanel } from './apps/web/src/components/plan06/MakerSubscriptionPanel';
    const { actorId, makerId, marketId } = f.owner;
    const session = () => true;
    window.fixtureApi = { mode: 'real', marketId, restoring: false, isSessionCurrent: session,
      person: { personId: actorId }, ownedMaker: { id: makerId, personId: actorId, marketId },
      market: { id: marketId, currency: 'USD', currencyExponent: 2, timezone: 'America/New_York' } };
    const { locale, sample } = window.scenario;
    const root = createRoot(document.querySelector('main'));
    root.render(<LocaleProvider locale={locale}>
      <MakerSubscriptionPanel read={{ statement: f[sample], isSessionCurrent: session }}/>
    </LocaleProvider>);
  ` },
  plugins: [{ name: 'fixture', setup(b) {
    b.onResolve({ filter: /lib\/api$/ }, () => ({ path: 'api', namespace: 'fixture' }));
    b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const useApi = () => window.fixtureApi;' }));
  } }],
});
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_BIN });
let count = 0;
try {
  const context = await browser.newContext({ offline: true });
  const requests = [];
  context.on('request', request => requests.push(request.method()));
  for (const locale of ['en', 'ar']) for (const sample of ['grace', 'website', 'earnings']) {
    const page = await context.newPage();
    page.on('pageerror', error => { throw error; });
    await page.setContent('<!doctype html><main tabindex="-1" class="wrap"></main>');
    await page.evaluate(s => { window.scenario = s; }, { locale, sample });
    await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('css')).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('js')).text });
    const controls = page.locator('summary');
    await controls.first().waitFor({ timeout: 5000 });
    assert.equal(await controls.count(), 2);
    for (const [width, zoom] of [[320, 1], [600, 2], [1200, 2], [1200, 1]]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(x => { document.documentElement.style.zoom = x; }, zoom);
      await page.locator('main').focus();
      for (let n = 0; n < 2; n++) {
        await page.keyboard.press('Tab');
        assert(await controls.nth(n).evaluate(s => s.matches(':focus-visible') &&
          getComputedStyle(s).outlineStyle !== 'none' && s.getBoundingClientRect().height >= 44));
        await page.keyboard.press('Enter');
        assert(await page.locator('details').nth(n).evaluate(d => d.open));
      }
      const metrics = await page.evaluate(() => ({
        zoom: Number(getComputedStyle(document.documentElement).zoom),
        dir: document.querySelector('main section').dir,
        width: document.documentElement.scrollWidth,
        overflow: [...document.querySelectorAll('section,article,dl,div,dd,dt,li,summary')].filter(el =>
          el.scrollWidth > el.clientWidth + 1).map(el => el.tagName),
      }));
      const label = [locale, sample, width, zoom].join(' ');
      assert.equal(metrics.dir, locale === 'ar' ? 'rtl' : 'ltr');
      assert.equal(metrics.zoom, zoom);
      assert.equal(metrics.width, width, label);
      assert.deepEqual(metrics.overflow, [], label);
      for (let n = 1; n >= 0; n--) {
        await page.keyboard.press('Space');
        assert(await page.locator('details').nth(n).evaluate(d => !d.open));
        if (n) await page.keyboard.press('Shift+Tab');
      }
      count++;
    }
    await page.close();
  }
  assert.deepEqual(requests, []);
  console.log('Chromium', browser.version(), count, 'geometry and keyboard checks passed');
} finally { await browser.close(); }
