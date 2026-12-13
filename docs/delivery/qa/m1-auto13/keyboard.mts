import assert from 'node:assert/strict';
import { drain } from '../../../../apps/api/src/sandbox/driver';

export async function keyboard({ sb, b, m, row, web, dir }: any) {
  row.keys = [];
  async function enter(p: any, role: string, name: string | RegExp) {
    row.stage = String(name);
    const control = p.getByRole(role, { name, exact: typeof name === 'string' }).first();
    await control.waitFor({ timeout: 40000 });
    for (let i = 1; i <= 50; i++) {
      await p.keyboard.press('Tab');
      if (await control.evaluate((e: HTMLElement) => document.activeElement === e)) {
        const focus = await control.evaluate((e: HTMLElement) => {
          const s = getComputedStyle(e),
            r = e.getBoundingClientRect();
          return {
            outline: s.outline,
            shadow: s.boxShadow,
            inViewport: r.top < innerHeight && r.bottom > 0 && r.left < innerWidth && r.right > 0,
          };
        });
        row.keys.push({ name: String(name), tabs: i, ...focus });
        assert(focus.inViewport);
        assert(!focus.outline.includes('none') || focus.shadow !== 'none');
        await p.keyboard.press('Enter');
        return;
      }
    }
    throw Error('Tab cycle');
  }
  await enter(b, 'link', 'Brownie tray');
  await enter(b, 'button', 'Add to basket');
  await b.getByText('Added to basket', { exact: true }).waitFor();
  await enter(b, 'link', /^Basket/);
  await enter(b, 'button', 'Set up a test card');
  await enter(b, 'button', 'Review');
  await enter(b, 'button', 'Place request');
  await b.getByRole('heading', { name: 'Your requests', exact: true }).waitFor({ timeout: 30000 });
  const orders = (await sb.deps.pool.query('SELECT id FROM seller_orders')).rows;
  assert.equal(orders.length, 1);
  row.order = orders[0].id;
  sb.clock.advance(300000);
  await drain(sb);
  await m.goto(web + '/en/maker');
  await enter(m, 'link', /Brownie tray/);
  await enter(m, 'button', 'Accept');
  for (let i = 0; i < 100; i++) {
    if ((await sb.deps.pool.query('SELECT status FROM seller_orders')).rows[0].status === 'accepted') break;
    await b.waitForTimeout(100);
  }
  await drain(sb);
  await enter(b, 'link', new RegExp(row.order.slice(0, 8)));
  await enter(b, 'button', 'Confirm handoff');
  await b.getByText(/Waiting for the other party/).waitFor();
  await m.reload();
  await enter(m, 'button', 'Confirm handoff');
  await m.getByRole('heading', { name: 'Picked up', exact: true }).waitFor();
  await b.reload();
  await b.getByRole('heading', { name: 'Picked up', exact: true }).waitFor();
  assert.equal(sb.fake.chargeCount(), 1);
  for (const p of [b, m]) {
    const url = new URL(p.url());
    url.pathname = url.pathname.replace('/en/', '/ar/');
    await p.setViewportSize({ width: 320, height: 640 });
    await p.goto(url.href);
    await p.locator('.receipt').waitFor();
    const fit = await p.evaluate(() => ({
      dir: document.documentElement.dir,
      width: document.documentElement.scrollWidth,
      viewport: innerWidth,
    }));
    row[p === b ? 'buyer' : 'maker'] = fit;
    await p.locator('main').screenshot({ path: dir + '/keyboard-' + (p === b ? 'buyer' : 'maker') + '.png' });
    assert.equal(fit.dir, 'rtl');
    assert.equal(fit.width, fit.viewport);
  }
}
