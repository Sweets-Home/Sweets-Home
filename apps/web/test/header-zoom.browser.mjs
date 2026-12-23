import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

function local(value) {
  const url = new URL(value);
  assert(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && url.href === url.origin + '/', 'Use a loopback origin with no path or credentials');
  return url.origin;
}

const web = local(process.env.P05_WEB_URL ?? 'http://localhost:3200');
assert(process.env.P05_API_URL, 'Set P05_API_URL to the isolated sandbox API origin');
const api = local(process.env.P05_API_URL);
const stylesheet = process.argv.includes('--checkout-css')
  ? await readFile(new URL('../src/app/[locale]/styles.css', import.meta.url), 'utf8') : null;
const playwright = process.env.PLAYWRIGHT_MODULE;
assert(playwright && isAbsolute(playwright), 'Set PLAYWRIGHT_MODULE to the installed Playwright entry file');
const library = await import(pathToFileURL(playwright).href);
const chromium = library.chromium ?? library.default.chromium;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN, headless: true,
  args: ['--host-resolver-rules=MAP localhost 127.0.0.1'] });

async function signIn(context, locale) {
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const allowed = [web, api].includes(url.origin) && ['GET', 'HEAD', 'OPTIONS'].includes(request.method());
    const sessionRequest = request.method() === 'POST' && url.origin === api && url.pathname === '/v1/dev/sessions';
    return allowed || sessionRequest ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  await page.goto(web + '/' + locale + '/sign-in', { timeout: 95000 });
  const [session] = await Promise.all([
    page.waitForResponse(r => r.url() === api + '/v1/dev/sessions' && r.request().method() === 'POST'),
    page.getByRole('button', { name: /Founder A/ }).click(),
  ]);
  assert(session.ok(), 'The synthetic operator session must come from the isolated API');
  await page.getByTestId('p05-policy').waitFor();
  await page.locator('.session summary').waitFor();
  // Optional pre-staging check. Replace only the browser's copy of the layout
  // sheet so deleted declarations cannot survive beneath a second stylesheet.
  if (stylesheet) await page.evaluate(css => {
    const layout = [...document.styleSheets].filter(sheet => [...sheet.cssRules].some(r => r.selectorText === '.header-inner'));
    if (layout.length !== 1) throw new Error('Expected one layout stylesheet');
    const style = document.createElement('style');
    style.textContent = css;
    layout[0].ownerNode.replaceWith(style);
  }, stylesheet);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function checkHeader(page, locale, width, zoom) {
  await page.setViewportSize({ width, height: 900 });
  const label = locale + ' ' + width + 'px ' + zoom + '%';
  const metrics = await page.evaluate(level => {
    document.documentElement.style.zoom = level + '%';
    const root = document.documentElement;
    const header = document.querySelector('.site-header');
    const controls = [...header.querySelectorAll('.brand,.tabs a,.language,.session summary')];
    const rects = controls.map(control => control.getBoundingClientRect());
    const overlaps = rects.some((r, i) => rects.slice(i + 1).some(s =>
      r.left < s.right && s.left < r.right && r.top < s.bottom && s.top < r.bottom));
    const bounded = rects.every(r => r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth);
    const fits = [...header.querySelectorAll('.header-inner,.tabs,.header-actions')].every(box =>
      box.scrollWidth <= box.clientWidth);
    return { width: root.scrollWidth, dir: root.dir, zoom: Number(getComputedStyle(root).zoom),
      overlaps, bounded, fits, tabs: header.querySelectorAll('.tabs a').length };
  }, zoom);
  console.log(label, 'document', metrics.width);
  assert.equal(metrics.dir, locale === 'ar' ? 'rtl' : 'ltr');
  assert.equal(metrics.zoom, zoom / 100, 'Chromium must apply root CSS zoom');
  assert.equal(metrics.width, width, label + ' document overflows');
  assert(metrics.bounded && !metrics.overlaps, label + ' controls overlap or exceed the viewport');
  assert(metrics.fits, label + ' header requires horizontal scrolling');
  assert.equal(metrics.tabs, 4, 'Expected all four operator tabs');

  // Start before the header, then use only the keyboard. Do not let a
  // locator click or scroll make an unreachable control appear usable.
  await page.locator('.skip').focus();
  async function tabTo(control) {
    await page.keyboard.press('Tab');
    const visible = await control.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const style = getComputedStyle(el);
      return el.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0
        && rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight && el.contains(hit);
    });
    assert(visible, label + ' expected visible keyboard focus on ' + control);
  }
  await tabTo(page.locator('.brand'));
  for (const tab of await page.locator('.tabs a').all()) await tabTo(tab);
  await tabTo(page.locator('.language'));
  await tabTo(page.locator('.session summary'));
  await page.keyboard.press('Enter');
  assert(await page.locator('.session-menu').isVisible(), label + ' account menu did not open');
  await tabTo(page.locator('.session-menu a'));
  await tabTo(page.locator('.session-menu button'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, label + ' account menu overflows');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  assert(await page.locator('.session-menu').isHidden(), label + ' account menu did not close');
}

const failures = [];
try {
  for (const locale of ['en', 'ar']) {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, serviceWorkers: 'block' });
    try {
      const page = await signIn(context, locale);
      for (const [width, zoom] of [[1200, 200], [1200, 100], [600, 100], [390, 100], [600, 200]]) {
        try {
          await checkHeader(page, locale, width, zoom);
        } catch (error) {
          failures.push(error.message);
          await page.locator('.session').evaluate(el => { el.open = false; });
        }
      }
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
assert.deepEqual(failures, []);
console.log('Header geometry and keyboard checks passed in both directions.');
