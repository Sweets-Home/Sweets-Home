/**
 * A07 device-run helper (Q3-A07): makes the maker-side changes and decisions for checklist rows 5, 18, 21 and 26
 * on an already-running local sandbox API while a tester drives the buyer screens on a phone.
 *
 *   node --import tsx docs/qa/a07-live-checkout.mts <command> [origin]
 *
 * Commands (origin defaults to http://127.0.0.1:3000):
 *   stock              make sure Brownie tray (Maker A) and Ghorayeba box (Maker B) each have 2 available
 *   price <minor>      Maker A republishes Brownie tray at this price (2000 is the seeded price)
 *   peanut on|off      Maker A republishes Brownie tray with or without peanut in its declared allergens
 *   town <locality>    Maker A moves pickup to this locality ("Perry Hall, MD" is the seeded one)
 *   decide             after the five-minute buffer: Maker A accepts and Maker B declines Buyer One's newest orders
 *   clock <minutes>    advance the sandbox clock (to get past a 30-minute purchase claim between rows)
 *   show               Buyer One's newest orders with status, charge and payment attempts
 *
 * Loopback only, fake payment provider only, synthetic personas only; no tokens are printed.
 */
import { createApiClient, type ApiClient } from '@sah/contracts';

const L = { brownies: '00000000-0000-4000-8000-000000000601', ghorayeba: '00000000-0000-4000-8000-000000000603' };
const [command, arg, originArg] = process.argv.slice(2);
const origin = (command === 'price' || command === 'peanut' || command === 'town' || command === 'clock' ? originArg : arg) ?? 'http://127.0.0.1:3000';
const url = new URL(origin);
if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.protocol !== 'http:') throw new Error('loopback only');

const anon = createApiClient({ baseUrl: origin, getToken: () => null, fetchImpl: fetch });
if ((await anon.health()).environment !== 'sandbox') throw new Error('not a sandbox API');
const { personas } = await anon.personas();
async function as(name: string) {
  const p = personas.find((x) => x.displayName === name); if (!p) throw new Error(`no persona ${name}`);
  const s = await anon.signIn(p.id);
  const raw = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${origin}${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, 'idempotency-key': crypto.randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  return { client: createApiClient({ baseUrl: origin, getToken: () => s.token, fetchImpl: fetch }), personId: s.personId, raw };
}
const sleep = (t: number) => new Promise((r) => setTimeout(r, t));

const makerA = await as('Maker A (sandbox)');
const republish = async (body: Record<string, unknown>) => {
  await makerA.raw('PUT', `/v1/listings/${L.brownies}`, body);
  const published = await makerA.raw('POST', `/v1/listings/${L.brownies}/publish`, {});
  console.log(`Brownie tray republished ${JSON.stringify(body)} → version ${published?.versionId ?? '?'}`);
};

if (command === 'stock') {
  const makerB = await as('Maker B (sandbox)');
  for (const [who, id] of [[makerA, L.brownies], [makerB, L.ghorayeba]] as const) {
    const listing = await who.client.listing(id);
    if (listing.available < 2) await who.raw('POST', `/v1/listings/${id}/stock`, { quantity: 2 - listing.available, reason: 'A07 device run' });
    console.log(`${listing.title}: ${(await who.client.listing(id)).available} available, ${(await who.client.listing(id)).priceMinor} minor`);
  }
} else if (command === 'price') {
  await republish({ priceMinor: Number(arg) });
} else if (command === 'peanut') {
  const current = await makerA.client.listing(L.brownies);
  const base = current.allergensDeclared.filter((a) => a !== 'peanut');
  await republish({ allergensDeclared: arg === 'on' ? [...base, 'peanut'] : base });
} else if (command === 'town') {
  await makerA.raw('PUT', '/v1/makers/me', { locality: arg });
  console.log(`Maker A pickup locality → ${arg}`);
} else if (command === 'clock' || command === 'decide' || command === 'show') {
  const founder = await as('Founder A (sandbox)');
  const buyer = await as('Buyer One (sandbox)');
  if (command === 'clock') {
    console.log(`clock → ${(await founder.client.dev.advanceClock(Number(arg) * 60_000)).now}`);
  } else {
    const recent = async () => {
      const ids = (await buyer.client.orders()).orders.slice(0, 6).map((o) => o.id);
      return Promise.all(ids.map((id) => buyer.client.order(id)));
    };
    if (command === 'decide') {
      const makerB = await as('Maker B (sandbox)');
      const held = (await recent()).filter((o) => o.status === 'held');
      if (!held.length) throw new Error('no held orders for Buyer One');
      const latestEnd = Math.max(...held.map((o) => Date.parse(o.deadlines.bufferEndsAt)));
      const now = Date.parse((await founder.client.dev.clock()).now);
      if (latestEnd + 1_000 > now) await founder.client.dev.advanceClock(latestEnd + 1_000 - now);
      for (let i = 0; i < 20; i++) { await founder.client.dev.drain(); await sleep(250); }
      for (const o of held) {
        const maker = o.maker.publicName.startsWith('Maker A') ? makerA : makerB;
        const view = await maker.client.order(o.id);
        if (view.status !== 'maker_pending') { console.log(`${o.maker.publicName}: ${view.status}`); continue; }
        if (maker === makerA) await maker.client.accept(o.id, view.version);
        else await maker.client.decline(o.id, view.version, 'A07 device run: out of ingredients');
        console.log(`${o.maker.publicName}: ${maker === makerA ? 'accepted' : 'declined'}`);
      }
      for (let i = 0; i < 20; i++) { await founder.client.dev.drain(); await sleep(250); }
    }
    for (const o of await recent()) {
      console.log(`${o.id.slice(0, 8)} ${o.maker.publicName} ${o.items.map((i) => `${i.quantity}× ${i.title}`).join(', ')} total ${o.totals.totalMinor} → ${o.status}/${o.paymentStatus}, attempts ${o.payment.attempts.length} ${o.payment.attempts.map((a) => `${a.status}:${a.amountMinor}`).join(' ')}`);
    }
  }
} else {
  throw new Error('usage: stock | price <minor> | peanut on|off | town <locality> | decide | clock <minutes> | show');
}
