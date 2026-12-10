import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { withBrowserSandbox } from '../../../../apps/web/e2e/sandbox.mts';
const directory = fileURLToPath(new URL('./automated/keyboard/', import.meta.url));
const seen: unknown[] = [];
let passed = false;
try {
  await withBrowserSandbox(async ({ browser, webUrl, build }) => {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    await page.goto(`${webUrl}/en/sign-in`);
    await page.getByRole('button', { name: /Buyer One/ }).waitFor();
    let activated = false;
    for (let n = 0; n < 50; n++) {
      await page.keyboard.press('Tab');
      const focus = await page.evaluate(() => {
        const e = document.activeElement as HTMLElement;
        const style = getComputedStyle(e);
        const r = e.getBoundingClientRect();
        return { tag: e.tagName, text: e.tagName === 'BODY' ? '' : (e.getAttribute('aria-label') ?? e.innerText ?? '').trim(),
          visible: r.width > 0 && r.height > 0, outline: style.outlineStyle, width: parseFloat(style.outlineWidth), shadow: style.boxShadow };
      });
      seen.push({ page: 'sign-in', ...focus });
      if (focus.text.includes('Buyer One')) {
        assert.ok(focus.visible && (focus.width > 0 && focus.outline !== 'none' || focus.shadow !== 'none'), 'Persona focus indicator invisible');
        await page.keyboard.press('Enter'); activated = true; break;
      }
    }
    assert.ok(activated, 'Buyer persona unreachable with Tab');
    await page.getByRole('heading', { name: 'Desserts near you', exact: true }).waitFor();
    await page.getByText(new RegExp(build)).waitFor();
    let discover = false;
    for (let n = 0; n < 60; n++) {
      await page.keyboard.press('Tab');
      const focus = await page.evaluate(() => {
        const e = document.activeElement as HTMLElement, s = getComputedStyle(e), r = e.getBoundingClientRect();
        return { tag: e.tagName, text: e.tagName === 'BODY' ? '' : (e.getAttribute('aria-label') ?? e.innerText ?? '').trim(),
          visible: r.width > 0 && r.height > 0, outline: s.outlineStyle, width: parseFloat(s.outlineWidth), shadow: s.boxShadow };
      });
      seen.push({ page: 'home', ...focus });
      if (focus.text === 'Discover') {
        assert.ok(focus.visible && (focus.width > 0 && focus.outline !== 'none' || focus.shadow !== 'none'), 'Discover focus indicator invisible');
        await page.keyboard.press('Enter'); discover = true; break;
      }
    }
    assert.ok(discover, 'Discover navigation unreachable with Tab');
    await page.getByRole('link', { name: 'Brownie tray', exact: true }).waitFor();
    await page.screenshot({ path: new URL('./automated/keyboard/discover.png', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1') });
    passed = true;
  }, { evidenceDirectory: directory });
} finally {
  await writeFile(new URL('./automated/keyboard/results.json', import.meta.url), JSON.stringify({
    source: '19eea628ec2a384b3d2021899e956678d8db675c', passed, seen,
    scope: 'Keyboard-only persona selection and Discover navigation, with visible focus. Does not pass every action in checklist row 9.',
  }, null, 2) + '\n');
}
