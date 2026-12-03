import assert from 'node:assert/strict';
import net from 'node:net';
import { test, type TestContext } from 'node:test';
import { fixtureIntent, type Order } from '@sah/contracts';
import { runA07 } from '../../qa/a07-live-checkout.mts';
import { createLoopbackTransport } from '../../qa/loopback-http.mts';

const loopback = 'http://127.0.0.1:3000';
const buyer = 'Buyer One (sandbox)';
const founder = 'Founder A (sandbox)';
const makerA = 'Maker A (sandbox)';
const makerB = 'Maker B (sandbox)';
const seedA = '00000000-0000-4000-8000-000000000501';
const seedB = '00000000-0000-4000-8000-000000000502';
const otherMaker = '00000000-0000-4000-8000-000000000509';
const purchase = '00000000-0000-4000-8000-000000000711';
const foreignPurchase = '00000000-0000-4000-8000-000000000712';
const receiptPath = `/v1/checkout-intents/${purchase}`;
const orderPathA = '/v1/orders/receipt-order-a';
const orderPathB = '/v1/orders/receipt-order-b';
const advancePath = '/v1/dev/clock/advance';
const drainPath = '/v1/dev/jobs/drain';
const clockStart = Date.parse('2026-12-07T15:00:00Z');
const brownies = '/v1/listings/00000000-0000-4000-8000-000000000601';

function order(id: string, makerId: string, version: number, status: Order['status'], bufferMs: number): Order {
  return {
    id, sessionId: 'sandbox-session', status, paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
    maker: { id: makerId, publicName: makerId === seedA ? 'A' : 'B', locality: 'Perry Hall, MD' },
    method: 'pickup', currency: 'USD', items: [],
    totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
    deadlines: { bufferEndsAt: new Date(clockStart + bufferMs).toISOString(), responseDeadlineAt: null, retryDeadlineAt: null },
    payment: { attempts: [], refunds: [] }, pickup: null, version,
    createdAt: new Date(clockStart).toISOString(), confirmedAt: null, completedAt: null, serverNow: new Date(clockStart).toISOString(),
    nextActions: status === 'maker_pending' ? ['accept', 'decline'] : [],
  };
}

type SandboxOptions = {
  origin?: string;
  environment?: string;
  fakeClock?: boolean;
  redirectPath?: string;
  statuses?: [Order['status'], Order['status']];
  wrongOwner?: string;
  unseededReceipt?: boolean;
  wrongOrderMaker?: boolean;
};

function sandbox(t: TestContext, options: SandboxOptions = {}) {
  const origin = options.origin ?? loopback;
  const statuses = options.statuses ?? ['maker_pending', 'maker_pending'];
  const orders = [order('receipt-order-a', seedA, 17, statuses[0], 300_000), order('receipt-order-b', seedB, 29, statuses[1], 325_000)];
  const receipt = fixtureIntent({
    clientIntentId: purchase, lookup: receiptPath,
    orders: orders.map((o) => ({ sellerOrderId: o.id, makerId: options.unseededReceipt ? otherMaker : o.maker.id,
      status: o.status, currentStatus: o.status, totalMinor: o.totals.totalMinor, chargedMinor: 0, bufferEndsAt: o.deadlines.bufferEndsAt })),
  });
  let now = clockStart;
  const calls: { origin: string; method: string; path: string; actor: string | null; body: unknown; redirect?: RequestRedirect }[] = [];
  const noAccess = () => Response.json({ error: { code: 'not_found' } }, { status: 404 });

  t.mock.method(console, 'log', () => {});
  t.mock.method(globalThis, 'setTimeout', (callback: () => void) => setImmediate(callback));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname;
    const method = init?.method ?? 'GET';
    const actor = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? null;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ origin: url.origin, method, path, actor, body, redirect: init?.redirect });
    if (path === options.redirectPath) {
      if (init?.redirect === 'error') throw new TypeError('redirect blocked by fetch');
      return Response.redirect('http://offhost.invalid:3000/');
    }
    if (path === '/v1/dev/personas') return Response.json({ personas: [buyer, founder, makerA, makerB].map((name) => ({ id: name, displayName: name, preferredLanguage: 'en' })) });
    if (path === '/health') return Response.json({ status: 'ok', build: 'test', environment: options.environment ?? 'sandbox' });
    if (path === '/v1/dev/sessions') return Response.json({ personId: body.personId, token: body.personId });
    if (path === '/v1/makers/me') return Response.json({
      id: options.wrongOwner === actor ? otherMaker : actor === makerA ? seedA : seedB,
      personId: '00000000-0000-4000-8000-000000000800', marketId: '00000000-0000-4000-8000-000000000900',
    });
    if (path === '/v1/dev/clock') {
      assert.equal(actor, founder);
      return options.fakeClock === false ? noAccess() : Response.json({ now: new Date(now).toISOString() });
    }
    if (path === advancePath) {
      assert.equal(actor, founder);
      now += body.ms;
      return Response.json({ now: new Date(now).toISOString() });
    }
    if (path === drainPath) {
      assert.equal(actor, founder);
      for (const o of orders) {
        if (o.status === 'held' && now > Date.parse(o.deadlines.bufferEndsAt)) {
          o.status = 'maker_pending';
          o.nextActions = ['accept', 'decline'];
        }
        if (o.status === 'accepted') o.status = 'confirmed';
      }
      return Response.json({ processed: 0 });
    }
    if (path === '/v1/checkout-intents') return Response.json({ intents: [], nextCursor: null, serverNow: new Date(now).toISOString() });
    if (path === receiptPath && actor === buyer) return Response.json(receipt);
    if (path === `/v1/checkout-intents/${foreignPurchase}` && actor === buyer) return noAccess();
    if (path === brownies && method === 'PUT') return Response.json({});
    if (path === `${brownies}/publish` && method === 'POST') return Response.json({ versionId: 'test-version' });

    const o = orders.find((target) => path === `/v1/orders/${target.id}` || path.startsWith(`/v1/orders/${target.id}/`));
    if (!o) throw new Error(`unexpected mock request ${method} ${path}`);
    const maker = o.maker.id === seedA ? makerA : makerB;
    if (method === 'GET') {
      if (actor === buyer) return Response.json(o);
      assert.equal(actor, maker);
      if (o.status === 'held') return noAccess();
      return Response.json(options.wrongOrderMaker ? { ...o, maker: { ...o.maker, id: otherMaker } } : o);
    }
    assert.equal(actor, maker);
    assert.equal(o.status, 'maker_pending');
    assert.equal(body.expectedVersion, o.version);
    const decision = maker === makerA ? 'accept' : 'decline';
    assert.equal(path, `/v1/orders/${o.id}/${decision}`);
    o.status = decision === 'accept' ? 'accepted' : 'declined';
    return Response.json(decision === 'accept' ? { operationId: 'test-operation', operationUrl: '/test-operation', order: o } : o);
  };

  return {
    calls,
    businessWrites: () => calls.filter((call) => call.method !== 'GET' && call.path !== '/v1/dev/sessions'),
    async run(args: string[]) {
      try {
        await runA07(args, { fetch });
      } finally {
        for (const call of calls) {
          assert.equal(call.origin, origin);
          assert.equal(call.redirect, 'error', `${call.method} ${call.path}`);
        }
      }
    },
  };
}

test('only exact raw loopback origins with an explicit port may reach the transport', async (t) => {
  const run = sandbox(t);
  for (const bad of [
    'http://127.1:3000', 'http://127.0.0.1:3000/x/..', 'http://127.0.0.1:3000/.', 'http://127.0.0.1:3000/',
    'http://127.0.0.1:3000?', 'http://127.0.0.1:3000#', 'http://@127.0.0.1:3000',
    ' http://127.0.0.1:3000', 'http://127.0.0.1:3000\n', 'http://localhost:65536', 'http://localhost:0',
    'http://localhost', 'http://offhost.invalid:3000', 'https://127.0.0.1:3000',
  ]) {
    await assert.rejects(run.run(['show', '--origin', bad]), /bare http loopback/, JSON.stringify(bad));
    assert.equal(run.calls.length, 0);
  }
  await assert.rejects(run.run(['show', '--origin']), /bare http loopback/);
  assert.equal(run.calls.length, 0);
  await run.run(['show', '--origin', loopback]);
  assert.ok(run.calls.some((call) => call.path === '/v1/checkout-intents'));
});

test('localhost with an explicit port is accepted', async (t) => {
  const origin = 'http://localhost:4321';
  const run = sandbox(t, { origin });
  await run.run(['show', '--origin', origin]);
  assert.ok(run.calls.some((call) => call.path === '/v1/checkout-intents'));
});

test('the shared transport refuses off-origin requests before forwarding credentials', async (t) => {
  const transport = createLoopbackTransport(loopback);
  t.after(() => transport.close());
  const destination = 'http://192.0.2.8:3000/v1/dev/sessions';
  const options = { method: 'POST', headers: { authorization: 'Bearer synthetic-test' } };
  // The actual adapter must reject locally, even if a future failure would
  // otherwise attempt the recorder's synthetic off-origin address.
  const connect = t.mock.method(net.Socket.prototype, 'connect', () => {
    throw new Error('unexpected socket attempt');
  });
  await assert.rejects(transport.fetch(destination, options), /refusing a request to http:\/\/192\.0\.2\.8:3000/);
  await assert.rejects(transport.fetch(new Request(destination, options)), /not a Request/);
  assert.equal(connect.mock.callCount(), 0);
});

test('a live-mode health response stops before developer sign-in or commands', async (t) => {
  const run = sandbox(t, { environment: 'production' });
  await assert.rejects(run.run(['price', '2200']), /not a sandbox API/);
  assert.deepEqual(run.calls.map((call) => call.path), ['/v1/dev/personas', '/health']);
});

for (const args of [['stock'], ['price', '2200'], ['peanut', 'on'], ['town', 'Nottingham'], ['clock', '1'], ['decide', purchase], ['show']]) {
  test(`${args[0]} stops before acting when the fake-provider clock is unavailable`, async (t) => {
    const run = sandbox(t, { fakeClock: false });
    await assert.rejects(run.run(args), { name: 'ApiError', status: 404 });
    assert.deepEqual(run.calls.map((call) => call.path), ['/v1/dev/personas', '/health', '/v1/dev/sessions', '/v1/dev/clock']);
    assert.deepEqual(run.businessWrites(), []);
  });
}

test('contract requests refuse a redirect before sending sandbox credentials', async (t) => {
  const run = sandbox(t, { redirectPath: '/v1/dev/personas' });
  await assert.rejects(run.run(['show']), /network_error/);
  assert.deepEqual(run.calls.map((call) => call.path), ['/v1/dev/personas']);
});

test('a raw maker update refuses a redirect before publishing', async (t) => {
  const run = sandbox(t, { redirectPath: brownies });
  await assert.rejects(run.run(['price', '2200']), /redirect blocked by fetch/);
  assert.deepEqual(run.businessWrites().map((call) => call.path), [brownies]);
});

test('a purchase outside Buyer One’s receipts never reaches any orders or jobs', async (t) => {
  const run = sandbox(t);
  await assert.rejects(run.run(['decide', foreignPurchase]), /no such Buyer One purchase/);
  assert.deepEqual(run.calls.filter((call) => call.path.startsWith('/v1/checkout-intents')).map((call) => call.path), [`/v1/checkout-intents/${foreignPurchase}`]);
  assert.ok(run.calls.every((call) => !call.path.startsWith('/v1/orders/')));
  assert.deepEqual(run.businessWrites(), []);
});

test('a receipt outside the two seeded makers is refused before order reads and jobs', async (t) => {
  const run = sandbox(t, { unseededReceipt: true });
  await assert.rejects(run.run(['decide', purchase]), /orders outside the two seeded makers/);
  assert.ok(run.calls.every((call) => !call.path.startsWith('/v1/orders/')));
  assert.deepEqual(run.businessWrites(), []);
});

for (const wrongOwner of [makerA, makerB]) {
  test(`decide requires the seeded maker identity for ${wrongOwner}`, async (t) => {
    const run = sandbox(t, { wrongOwner });
    await assert.rejects(run.run(['decide', purchase]), /persona does not own the seeded Maker/);
    assert.deepEqual(run.businessWrites(), []);
  });
}

test('decide refuses a maker view with the wrong maker ID', async (t) => {
  const run = sandbox(t, { wrongOrderMaker: true });
  await assert.rejects(run.run(['decide', purchase]), /is not visible to its maker/);
  assert.ok(run.businessWrites().every((call) => call.path === drainPath));
});

for (const statuses of [['held', 'held'], ['maker_pending', 'maker_pending'], ['confirmed', 'maker_pending']] as NonNullable<SandboxOptions['statuses']>[]) {
  test(`decide scopes decisions to the named receipt when targets are ${statuses.join(' and ')}`, async (t) => {
    const run = sandbox(t, { statuses });
    await run.run(['decide', purchase]);
    assert.deepEqual(run.calls.filter((call) => call.path.startsWith('/v1/checkout-intents')).map((call) => call.path), [receiptPath]);
    assert.deepEqual(new Set(run.calls.filter((call) => call.path.startsWith('/v1/orders/') && call.method === 'GET').map((call) => call.path)), new Set([orderPathA, orderPathB]));
    const decisions = run.businessWrites().filter((call) => call.path.startsWith('/v1/orders/'));
    assert.deepEqual(decisions.map(({ path, actor, body }) => ({ path, actor, body })), [
      ...(statuses[0] === 'confirmed' ? [] : [{ path: `${orderPathA}/accept`, actor: makerA, body: { expectedVersion: 17 } }]),
      { path: `${orderPathB}/decline`, actor: makerB, body: { expectedVersion: 29, reason: 'A07 device run: out of ingredients' } },
    ]);
    assert.deepEqual(run.businessWrites().filter((call) => call.path === advancePath).map((call) => call.body), statuses[0] === 'held' ? [{ ms: 326_000 }] : []);
    assert.ok(run.businessWrites().some((call) => call.path === drainPath));
  });
}

test('decide on an entirely terminal receipt reads the orders without advancing the sandbox clock or draining jobs', async (t) => {
  const run = sandbox(t, { statuses: ['confirmed', 'declined'] });
  await run.run(['decide', purchase]);
  assert.deepEqual(run.businessWrites().map((call) => call.path), []);
  assert.equal(run.calls.filter((call) => call.path === '/v1/dev/clock').length, 1, 'the fake-provider probe still runs');
  assert.ok(run.calls.some((call) => call.path === orderPathA && call.actor === buyer));
  assert.ok(run.calls.some((call) => call.path === orderPathB && call.actor === buyer));
});

test('an already accepted order can still settle without another maker decision', async (t) => {
  const run = sandbox(t, { statuses: ['accepted', 'declined'] });
  await run.run(['decide', purchase]);
  const writes = run.businessWrites();
  assert.ok(writes.length > 0);
  assert.ok(writes.every((call) => call.path === drainPath));
});
