import assert from 'node:assert/strict'; export async function checkHeader(page, locale, width, zoom) {
  assert.equal(await page.evaluate(()=>outerWidth),1200);
  const label = locale + ' ' + width + 'px ' + zoom + '%';
  const metrics = await page.evaluate(level => {
    if(getComputedStyle(document.documentElement).zoom!=='1')throw Error('CSS zoom changed')
    const root = document.documentElement;
    const header = document.querySelector('.site-header');
    const controls = [...header.querySelectorAll('.brand,.tabs a,.language,.session summary')];
    const rects = controls.map(control => control.getBoundingClientRect());
    const overlaps = rects.some((r, i) => rects.slice(i + 1).some(s =>
      r.left < s.right && s.left < r.right && r.top < s.bottom && s.top < r.bottom));
    const bounded = rects.every(r => r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth);
    const fits = [...header.querySelectorAll('.header-inner,.tabs,.header-actions')].every(box =>
      box.scrollWidth <= box.clientWidth);
    return { width: root.scrollWidth, dir: root.dir, zoom: window.devicePixelRatio,
      overlaps, bounded, fits, tabs: header.querySelectorAll('.tabs a').length };
  }, zoom);
  console.log(label, 'document', metrics.width);
  assert.equal(metrics.dir, locale === 'ar' ? 'rtl' : 'ltr');
  assert.equal(metrics.zoom, zoom / 100, 'Chromium must apply browser page zoom');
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
