import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { basketDigest } from '@sah/domain';
import { api, checkout, drain, accept } from '../../../../apps/api/src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
const P = S.people;
export async function exercise({ row, sb, b, web, base, sign, dir }: any) {
  const pool = sb.deps.pool,
    mode = row.mode;
  const both = [
    {
      makerId: C.makers.a,
      expectedTotalMinor: 2120,
      lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }],
    },
    {
      makerId: C.makers.b,
      expectedTotalMinor: 1590,
      lines: [{ listingVersionId: C.versions.ghorayeba, quantity: 1 }],
    },
  ];
  const submit = (sellers = both) => checkout(sb, P.buyer1, { sellers, clientIntentId: randomUUID() });
  const snapshot = async () => ({
    orders: (await pool.query('SELECT id,maker_id,status FROM seller_orders ORDER BY maker_id')).rows,
    stock: (await pool.query('SELECT on_hand,held FROM stock_items ORDER BY listing_id')).rows,
    charges: sb.fake.chargeCount(),
  });
  const button = (p: any, name: string) => p.getByRole('button', { name, exact: true });
  const capture = async (p: any, label: string) => {
    await p.locator('main').screenshot({ path: dir + '/' + mode + '-' + label + '.png' });
  };
  const add = async (p: any, name: string) => {
    await p.goto(web + '/en');
    await p.getByRole('link', { name, exact: true }).click();
    await button(p, 'Add to basket').click({ timeout: 45000 });
    await p.getByText('Added to basket', { exact: true }).waitFor();
  };
  const review = async (p: any) => {
    await p
      .locator('nav')
      .getByRole('link', { name: /^Basket/ })
      .click();
    await button(p, 'Set up a test card').click();
    await button(p, 'Review').click();
  };
  const posts: string[] = (row.posts = []);
  function track(p: any) {
    p.on('request', (r: any) => {
      if (r.method() === 'POST' && r.url() === base + '/v1/checkouts') posts.push(r.postDataJSON().clientIntentId);
    });
  }
  track(b);
  const extra = await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
    quantity: 1,
    reason: 'Synthetic second tray',
  });
  assert.equal(extra.body.onHand, 2);
  if (['settled', 'pending', 'repeat'].includes(mode)) {
    const a = await submit([both[0]]);
    assert.equal(a.status, 201);
    row.intent = a.body.clientIntentId;
    if (mode === 'repeat') {
      await add(b, 'Brownie tray');
      await review(b);
      await button(b, 'Send a new request').waitFor();
      const sent = b.waitForRequest((r: any) => r.method() === 'POST' && r.url() === base + '/v1/checkouts');
      await button(b, 'Send a new request').click();
      row.repeatOf = (await sent).postDataJSON().repeatOf;
      assert.equal(row.repeatOf, row.intent);
      await b.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
      row.held = await snapshot();
      assert.equal(row.held.orders.length, 2);
      sb.clock.advance(300000);
      await drain(sb);
      for (const order of row.held.orders) assert.equal((await accept(sb, P.makerA, order.id)).status, 202);
      await drain(sb);
      row.end = await snapshot();
      assert.equal(row.end.charges, 2);
      assert.deepEqual(row.end.stock[0], { on_hand: 0, held: 0 });
      return;
    }
    sb.clock.advance(300000);
    await drain(sb);
    if (mode === 'settled') {
      assert.equal((await accept(sb, P.makerA, a.body.orders[0].sellerOrderId)).status, 202);
      await drain(sb);
    }
    sb.clock.advance(1499999);
    row.before = (await submit([both[0]])).body.claimedBy;
    assert.equal(row.before, row.intent);
    sb.clock.advance(mode === 'settled' ? 1 : 1001);
    const after = await submit([both[0]]);
    row.after = after.body.claimedBy ?? after.body.clientIntentId;
    if (mode === 'settled') {
      assert.notEqual(row.after, row.intent);
      assert.equal(after.status, 201);
    } else assert.equal(row.after, row.intent);
    row.end = await snapshot();
    assert.equal(row.end.orders.length, mode === 'pending' ? 1 : 2);
    return;
  }
  if (['edit', 'duplicate', 'parallel'].includes(mode)) {
    row.stage = 'cart';
    await add(b, 'Brownie tray');
    if (mode === 'duplicate') {
      await add(b, 'Ghorayeba box');
      assert.equal((await submit()).status, 201);
      await review(b);
      await button(b, 'Send a new request').waitFor();
      await capture(b, 'warning');
      await button(b, 'Remove Brownie tray').click();
      await button(b, 'Send a new request').waitFor({ state: 'hidden' });
      assert.equal(posts.length, 0);
      await button(b, 'Review').click();
      await button(b, 'Place request').click();
      await b.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
      row.end = await snapshot();
      assert.equal(posts.length, 1);
      assert.equal(row.end.orders.length, 3);
      assert.equal(row.end.stock[0].held, 1);
      assert.equal(row.end.stock[2].held, 2);
      return;
    }
    if (mode === 'edit') {
      await review(b);
      const q = await b.context().newPage();
      q.setDefaultTimeout(24000);
      await q.goto(web + '/en/sign-in');
      await q.getByRole('button', { name: /Buyer One/ }).click();
      await q.waitForURL((u: any) => u.pathname === '/en');
      const arrived = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      await b.route('**/v1/checkouts', async (r: any) => {
        if (r.request().method() !== 'POST') return r.continue();
        const response = await r.fetch();
        row.response = response.status();
        arrived.resolve();
        await release.promise;
        await r.fulfill({ response });
      });
      row.stage = 'withhold';
      await button(b, 'Place request').click();
      try {
        await Promise.race([
          arrived.promise,
          wait(15000).then(() => {
            throw Error('no reply');
          }),
        ]);
        assert.equal(row.response, 201);
        row.stage = 'edit';
        await add(q, 'Ghorayeba box');
      } finally {
        release.resolve();
      }
      row.stage = 'ack';
      await b.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
      await q.goto(web + '/en/basket');
      await button(q, 'Remove Ghorayeba box').waitFor();
      await capture(q, 'survivor');
      row.end = await snapshot();
      assert.equal(posts.length, 1);
      assert.equal(row.end.orders.length, 1);
      assert.equal(row.end.stock[2].held, 0);
      return;
    }
    const q = await sign('Buyer One');
    track(q);
    await add(q, 'Brownie tray');
    const pages = [b, q];
    await Promise.all(pages.map(review));
    await Promise.all(pages.map((p) => button(p, 'Place request').waitFor()));
    row.stage = 'race';
    const barrier = Promise.withResolvers<void>();
    let n = 0;
    for (const p of pages)
      await p.route('**/v1/checkouts', async (r: any) => {
        if (r.request().method() !== 'POST') return r.continue();
        if (n === 2) {
          row.repeatOf = r.request().postDataJSON().repeatOf;
          return r.continue();
        }
        if (++n === 2) barrier.resolve();
        await Promise.race([barrier.promise, wait(5000)]);
        if (n !== 2) return r.abort();
        await r.continue();
      });
    await Promise.all(pages.map((p) => button(p, 'Place request').click()));
    await Promise.all(pages.map((p) => p.getByRole('heading', { name: 'Your requests', exact: true }).waitFor()));
    row.claimed = await snapshot();
    assert.equal(new Set(posts).size, 2);
    assert.equal(row.claimed.orders.length, 1);
    const loser = (await b.getByText(/already sent from your other device/).count()) ? b : q;
    await loser.getByText(/already sent from your other device/).waitFor();
    await capture(loser, 'claim');
    row.stage = 'repeat';
    await button(loser, 'Continue browsing').click();
    await loser.waitForURL((u: any) => u.pathname === '/en');
    await add(loser, 'Brownie tray');
    await review(loser);
    await button(loser, 'Send a new request').click();
    await loser.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
    assert(posts.slice(0, 2).includes(row.repeatOf));
    assert.equal(new Set(posts).size, 3);
    const held = await snapshot();
    assert.equal(held.orders.length, 2);
    sb.clock.advance(300000);
    await drain(sb);
    for (const o of held.orders) assert.equal((await accept(sb, P.makerA, o.id)).status, 202);
    await drain(sb);
    row.end = await snapshot();
    assert.equal(row.end.charges, 2);
    assert.deepEqual(row.end.stock[0], { on_hand: 0, held: 0 });
    return;
  }
  assert(['admit', 'reject'].includes(mode));
  const lock = await pool.connect();
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM stock_items WHERE listing_id=$1 FOR UPDATE', [C.listings.ghorayeba]);
    const holder = (await lock.query('SELECT pg_backend_pid() pid')).rows[0].pid;
    row.stage = 'blocked';
    const start = Date.now();
    const request = submit();
    for (let i = 0; i < 100; i++) {
      const peers = await pool.query(
        "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%stock_items%'",
        [holder],
      );
      if (peers.rowCount) {
        row.lock = { holder, waiter: peers.rows[0].pid };
        break;
      }
      await wait(50);
    }
    const response = await request;
    row.elapsed = Date.now() - start;
    assert(row.lock);
    assert.equal(response.status, 202);
    const intent = (row.intent = response.body.clientIntentId);
    const path = '/v1/checkout-intents/' + intent;
    assert.equal((await api(sb, P.buyer2, 'GET', path)).status, 404);
    const receipt = web + '/en/checkout-result?intent=' + intent;
    await b.goto(receipt);
    await b
      .getByText(/Still being placed|checking your request/)
      .first()
      .waitFor();
    await capture(b, 'processing');
    row.stage = 'release';
    sb.clock.advance(300000);
    await drain(sb);
    const a = (await snapshot()).orders[0];
    assert.equal((await accept(sb, P.makerA, a.id)).status, 202);
    await drain(sb);
    row.charged = await snapshot();
    assert.equal(row.charged.charges, 1);
    sb.clock.advance(1500000);
    await drain(sb);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  row.stage = 'attention';
  const path = '/v1/checkout-intents/' + row.intent;
  const history = async () => (await api(sb, P.buyer1, 'GET', path)).body;
  const initial = await history();
  assert.equal(initial.status, 'needs_attention');
  assert.equal(initial.orders[0].chargedMinor, 2120);
  await b.reload();
  await b
    .getByText(/our team is checking/i)
    .first()
    .waitFor();
  await capture(b, 'attention');
  const f = await sign('Founder B');
  await f.goto(web + '/en/ops');
  await button(f, 'Admit now').waitFor();
  await capture(f, 'ops');
  row.stage = 'resolve';
  if (mode === 'reject')
    await f
      .locator('form')
      .filter({ has: button(f, 'Reject with reason') })
      .locator('input,textarea')
      .first()
      .fill('Synthetic capacity limit');
  await button(f, mode === 'admit' ? 'Admit now' : 'Reject with reason').click();
  for (let i = 0; i < 100 && (await history()).status === 'needs_attention'; i++) await wait(100);
  const parent = await history();
  assert.equal(parent.rejected.length, 1);
  assert.equal(parent.rejected[0].makerId, C.makers.b);
  row.rejection = parent.rejected[0].code;
  row.resolved = await snapshot();
  assert.deepEqual(row.resolved, row.charged);
  await b.reload();
  await b.getByRole('heading', { name: 'Your requests', exact: true }).waitFor();
  if (mode === 'reject') {
    const rejected = b.locator('article').filter({ hasText: /Our team could not place/ });
    await rejected.waitFor();
    assert((await rejected.innerText()).includes('Maker B'));
    assert.equal(await b.getByText(/Synthetic capacity limit/).count(), 0);
    row.internalReasonCount = (
      await pool.query('SELECT count(*)::int n FROM audit_events WHERE reason=$1', ['Synthetic capacity limit'])
    ).rows[0].n;
    assert.equal(row.internalReasonCount, 1);
    await capture(b, 'reason');
    return;
  }
  await button(b, 'Review updated offer').waitFor();
  await capture(b, 'revised');
  row.stage = 'consent';
  const offer = parent.rejected[0].offer;
  const revision = () =>
    api(sb, P.buyer1, 'POST', '/v1/checkouts', {
      marketId: S.markets.pilot,
      clientIntentId: randomUUID(),
      paymentMethodRef: parent.paymentMethodRef,
      basketDigest: basketDigest([offer]),
      offers: [{ offerId: offer.offerId, digest: offer.digest }],
      revises: { clientIntentId: row.intent, makerId: C.makers.b, offerDigest: offer.digest },
    });
  const results = await Promise.all([revision(), revision()]);
  row.successors = results.map((r) => r.body.sessionId ?? r.body.error?.existing?.sessionId);
  assert(row.successors[0]);
  assert.equal(row.successors[0], row.successors[1]);
  row.link = (await history()).revisedBy;
  assert.equal(row.link.length, 1);
  sb.clock.advance(300000);
  await drain(sb);
  const o = (await snapshot()).orders.find((x: any) => x.maker_id === C.makers.b);
  assert.equal((await accept(sb, P.makerB, o.id)).status, 202);
  await drain(sb);
  row.end = await snapshot();
  assert.equal(row.end.orders.length, 2);
  assert.equal(row.end.charges, 2);
}
