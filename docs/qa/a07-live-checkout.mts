/**
 * A07 device-run helper (Q3-A07, guarded in Q3-A07B): makes the maker-side changes and decisions for checklist
 * rows 5, 18, 21 and 26 on an already-running local sandbox API while a tester drives the buyer screens.
 *
 *   node --import tsx docs/qa/a07-live-checkout.mts <command> [args] [--origin http://127.0.0.1:3000]
 *
 * Commands:
 *   stock                   make sure Brownie tray (Maker A) and Ghorayeba box (Maker B) each have 2 available
 *   price <minor>           Maker A republishes Brownie tray at this price (2000 is the seeded price)
 *   peanut on|off           Maker A republishes Brownie tray with or without peanut in its declared allergens
 *   town <locality>         Maker A moves pickup to this locality ("Perry Hall, MD" is the seeded one)
 *   decide <clientIntentId> for exactly that Buyer One purchase: release it after the buffer, then Maker A accepts
 *                           and Maker B declines their own orders from its receipt
 *   clock <minutes>         advance the sandbox clock (to get past a 30-minute purchase claim between rows)
 *   show                    Buyer One's newest purchases with each order's status, charge and payment attempts
 *
 * Safety:
 *   - the origin must be exactly http://127.0.0.1:<port> or http://localhost:<port>, without a trailing slash;
 *   - localhost connects to IPv4 127.0.0.1 without DNS. An IPv6-only listener is unsupported;
 *   - the private HTTP transport refuses redirects and any other origin;
 *   - before every command, the API must report a sandbox and Founder A must read the fake-provider dev clock;
 *   - `decide` acts only on the named purchase's own seller orders, only for the two seeded makers, and only after
 *     checking each maker owns that order and it is waiting for them;
 *   - when all receipt orders are terminal, `decide` reports their statuses without running decisions or jobs;
 *   - advancing the clock for a held order and draining jobs for active orders affect the whole sandbox.
 * Synthetic personas and the fake payment provider only; tokens are never printed.
 */
import { pathToFileURL } from 'node:url';
import { ApiError, createApiClient, type Order } from '@sah/contracts';
import { createLoopbackTransport } from './loopback-http.mts';

const L = { brownies: '00000000-0000-4000-8000-000000000601', ghorayeba: '00000000-0000-4000-8000-000000000603' };
const MAKERS = { a: '00000000-0000-4000-8000-000000000501', b: '00000000-0000-4000-8000-000000000502' };

const sleep = (t: number) => new Promise((r) => setTimeout(r, t));

export async function runA07(args: readonly string[], testOnly?: { fetch: typeof fetch }) {
  const argv = [...args];
  const originAt = argv.indexOf('--origin');
  const originArg = originAt >= 0 ? argv.splice(originAt, 2)[1] : 'http://127.0.0.1:3000';
  const [command, arg] = argv;
  const transport = createLoopbackTransport(originArg);
  // The CLI always uses the private transport. Command tests can supply a
  // fixture explicitly without modifying global fetch or the environment.
  const safeFetch: typeof fetch = testOnly
    ? async (input, init) => {
      const response = await testOnly.fetch(input, { ...init, redirect: 'error' });
      if (response.status >= 300 && response.status < 400) throw new Error('loopback HTTP redirect refused');
      return response;
    }
    : transport.fetch;
  try {
    await runCommand(command, arg, transport.origin, safeFetch);
  } finally {
    transport.close();
  }
}

async function runCommand(command: string | undefined, arg: string | undefined, origin: string, safeFetch: typeof fetch) {
  const anon = createApiClient({ baseUrl: origin, getToken: () => null, fetchImpl: safeFetch });
  const { personas } = await anon.personas();
  async function as(name: string) {
    const p = personas.find((x) => x.displayName === name); if (!p) throw new Error(`no persona ${name}`);
    const s = await anon.signIn(p.id);
    const raw = async (method: string, path: string, body?: unknown) => {
      const res = await safeFetch(`${origin}${path}`, {
        method, headers: { 'content-type': 'application/json', authorization: `Bearer ${s.token}`, 'idempotency-key': crypto.randomUUID() },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${path} ${res.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    };
    return { client: createApiClient({ baseUrl: origin, getToken: () => s.token, fetchImpl: safeFetch }), personId: s.personId, raw };
  }

  /** The fake-provider sandbox probe, run before every command. */
  async function sandboxProbe() {
    if ((await anon.health()).environment !== 'sandbox') throw new Error('not a sandbox API');
    const founder = await as('Founder A (sandbox)');
    await founder.client.dev.clock(); // only served by the fake-provider sandbox with an advanceable clock
    return founder;
  }

  const founder = await sandboxProbe();
  const makerA = await as('Maker A (sandbox)');
  if ((await makerA.client.ownedMaker()).id !== MAKERS.a) throw new Error('Maker A persona does not own the seeded Maker A');
  const republish = async (body: Record<string, unknown>) => {
    await makerA.raw('PUT', `/v1/listings/${L.brownies}`, body);
    const published = await makerA.raw('POST', `/v1/listings/${L.brownies}/publish`, {});
    console.log(`Brownie tray republished ${JSON.stringify(body)} → version ${published?.versionId ?? '?'}`);
  };
  const describe = (o: Order) => `${o.id.slice(0, 8)} ${o.maker.publicName} ${o.items.map((i) => `${i.quantity}× ${i.title}`).join(', ')} total ${o.totals.totalMinor} → ${o.status}/${o.paymentStatus}, attempts ${o.payment.attempts.length} ${o.payment.attempts.map((a) => `${a.status}:${a.amountMinor}`).join(' ')}`;

  if (command === 'stock') {
    const makerB = await as('Maker B (sandbox)');
    if ((await makerB.client.ownedMaker()).id !== MAKERS.b) throw new Error('Maker B persona does not own the seeded Maker B');
    for (const [who, id] of [[makerA, L.brownies], [makerB, L.ghorayeba]] as const) {
      const listing = await who.client.listing(id);
      if (listing.available < 2) await who.raw('POST', `/v1/listings/${id}/stock`, { quantity: 2 - listing.available, reason: 'A07 device run' });
      const now = await who.client.listing(id);
      console.log(`${now.title}: ${now.available} available, ${now.priceMinor} minor`);
    }
  } else if (command === 'price') {
    const minor = Number(arg);
    if (!Number.isInteger(minor) || minor <= 0) throw new Error('price needs a positive whole number of minor units');
    await republish({ priceMinor: minor });
  } else if (command === 'peanut') {
    if (arg !== 'on' && arg !== 'off') throw new Error('peanut needs on or off');
    const current = await makerA.client.listing(L.brownies);
    const base = current.allergensDeclared.filter((a) => a !== 'peanut');
    await republish({ allergensDeclared: arg === 'on' ? [...base, 'peanut'] : base });
  } else if (command === 'town') {
    if (!arg) throw new Error('town needs a locality');
    await makerA.raw('PUT', '/v1/makers/me', { locality: arg });
    console.log(`Maker A pickup locality → ${arg}`);
  } else if (command === 'clock') {
    const minutes = Number(arg);
    if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('clock needs a positive number of minutes');
    console.log(`clock → ${(await founder.client.dev.advanceClock(Math.round(minutes * 60_000))).now}`);
  } else if (command === 'decide') {
    if (!arg || !/^[0-9a-f-]{36}$/i.test(arg)) throw new Error('decide needs the purchase clientIntentId');
    const buyer = await as('Buyer One (sandbox)');
    const makerB = await as('Maker B (sandbox)');
    if ((await makerB.client.ownedMaker()).id !== MAKERS.b) throw new Error('Maker B persona does not own the seeded Maker B');
    const receipt = await buyer.client.intent(arg).catch((e) => { throw e instanceof ApiError && e.status === 404 ? new Error('no such Buyer One purchase') : e; });
    if (receipt.status !== 'complete') throw new Error(`purchase is ${receipt.status}, not complete`);
    const targets = receipt.orders.map((o) => ({ id: o.sellerOrderId, makerId: o.makerId }));
    if (!targets.length || targets.some((t) => t.makerId !== MAKERS.a && t.makerId !== MAKERS.b)) throw new Error('purchase has orders outside the two seeded makers');
    // Use only this receipt's held orders to set the target time. The sandbox clock is global.
    const views = await Promise.all(targets.map((t) => buyer.client.order(t.id)));
    const held = views.filter((v) => v.status === 'held');
    if (held.length) {
      const latestEnd = Math.max(...held.map((o) => Date.parse(o.deadlines.bufferEndsAt)));
      const now = Date.parse((await founder.client.dev.clock()).now);
      if (latestEnd + 1_000 > now) await founder.client.dev.advanceClock(latestEnd + 1_000 - now);
    }
    const undecided = targets.filter((_, i) => views[i].status === 'held' || views[i].status === 'maker_pending');
    for (const t of undecided) {
      const maker = t.makerId === MAKERS.a ? makerA : makerB;
      let view: Order | null = null;
      for (let i = 0; i < 20; i++) {
        await founder.client.dev.drain();
        view = await maker.client.order(t.id).catch(() => null); // 404 until released to this maker
        if (view && view.status !== 'held') break;
        await sleep(250);
      }
      if (!view || view.maker.id !== t.makerId) throw new Error(`order ${t.id.slice(0, 8)} is not visible to its maker`);
      if (view.status !== 'maker_pending' || !view.nextActions.includes(t.makerId === MAKERS.a ? 'accept' : 'decline')) {
        console.log(`${view.maker.publicName}: left as ${view.status}`);
        continue;
      }
      if (t.makerId === MAKERS.a) await maker.client.accept(t.id, view.version);
      else await maker.client.decline(t.id, view.version, 'A07 device run: out of ingredients');
      console.log(`${view.maker.publicName}: ${t.makerId === MAKERS.a ? 'accepted' : 'declined'}`);
    }
    // Drain global jobs only for a receipt with active maker work or an acceptance still settling.
    if (undecided.length || views.some((view) => view.status === 'accepted')) {
      for (let i = 0; i < 20; i++) { await founder.client.dev.drain(); await sleep(250); }
      for (const t of targets) console.log(describe(await buyer.client.order(t.id)));
    } else {
      for (const view of views) console.log(describe(view));
    }
  } else if (command === 'show') {
    const buyer = await as('Buyer One (sandbox)');
    const { intents } = await buyer.client.intents();
    for (const intent of intents.slice(0, 4)) {
      console.log(`purchase ${intent.clientIntentId} (${intent.status})`);
      for (const o of intent.orders) console.log(`  ${describe(await buyer.client.order(o.sellerOrderId))}`);
    }
  } else {
    throw new Error('usage: stock | price <minor> | peanut on|off | town <locality> | decide <clientIntentId> | clock <minutes> | show  [--origin http://127.0.0.1:3000]');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await runA07(process.argv.slice(2));
}
