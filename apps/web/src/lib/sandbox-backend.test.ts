import { describe, expect, it, vi } from 'vitest';
import { createSandboxTransport, resolveSandboxBackend, sandboxStorage } from './sandbox-backend';

const marketId = '00000000-0000-4000-8000-000000000001';
const anotherMarket = '00000000-0000-4000-8000-000000000002';
const personId = '00000000-0000-4000-8000-000000000003';
const makerId = '00000000-0000-4000-8000-000000000004';
const apiUrl = 'http://127.0.0.1:3100';
const settings = { environment: 'development', mode: 'real', apiUrl, marketId };
const ok = (environment = 'sandbox', build = 'first') => Response.json({ status: 'ok', environment, build });
const own = { id: makerId, marketId, personId, kitchenAddress: { line1: 'Private value' } };

describe('real sandbox configuration', () => {
  it('uses fixtures by default and disables every backend in a production shell', () => {
    expect(resolveSandboxBackend({ environment: 'development' })).toMatchObject({ kind: 'fixture' });
    expect(resolveSandboxBackend({ ...settings, environment: 'production' })).toMatchObject({ kind: 'disabled' });
    expect(resolveSandboxBackend({ ...settings, mode: 'typo' })).toMatchObject({ kind: 'invalid' });
    expect(resolveSandboxBackend({ ...settings, marketId: 'm1' })).toMatchObject({ kind: 'invalid' });
  });

  it.each([
    'https://example.com', 'http://127.0.0.2', 'http://0x7f000001', 'http://127.1',
    'http://127.0.0.1:3100@remote.example', 'http://user@localhost', 'http://localhost.evil',
    '//localhost:3100', '/api/sandbox', 'http://localhost:3100/other', 'http://localhost:3100?token=x',
    'http://localhost:3100/#fragment', 'http://localhost:3100\\attacker', 'http://localhost:99999',
  ])('rejects unapproved targets (%s)', (url) => {
    expect(resolveSandboxBackend({ ...settings, apiUrl: url })).toMatchObject({ kind: 'invalid' });
  });

  it('separates all persistence names by backend and market, preserving the existing fixture names', () => {
    const fixture = sandboxStorage(resolveSandboxBackend({ environment: 'development' }));
    const original = sandboxStorage(resolveSandboxBackend(settings));
    const canonical = sandboxStorage(resolveSandboxBackend({ ...settings, apiUrl: apiUrl + '/' }));
    expect(original).toEqual(canonical);
    expect(fixture).toMatchObject({ sessionKey: 'sah.sandbox.session', cartChannel: 'sah-sandbox-cart' });
    for (const other of [fixture, sandboxStorage(resolveSandboxBackend({ ...settings, marketId: anotherMarket })),
      sandboxStorage(resolveSandboxBackend({ ...settings, apiUrl: 'http://127.0.0.1:3101' }))]) {
      expect(original.sessionKey).not.toBe(other.sessionKey);
      expect(original.databaseName).not.toBe(other.databaseName);
      expect(original.cartChannel).not.toBe(other.cartChannel);
      expect(original.cardPrefix).not.toBe(other.cardPrefix);
    }
  });
});

describe('real sandbox transport', () => {
  it('waits for anonymous sandbox health, sends the bearer only to the same origin and projects owned maker data', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => ok())
      .mockImplementationOnce(async () => Response.json(own));
    const client = createSandboxTransport(resolveSandboxBackend(settings), { fetchImpl, pageOrigin: 'http://localhost:3200' })
      .client(() => 'synthetic-session');
    await expect(client.ownedMaker()).resolves.toEqual({ id: makerId, marketId, personId });
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get('authorization')]))
      .toEqual([[apiUrl + '/health', null], [apiUrl + '/v1/makers/me', 'Bearer synthetic-session']]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({ redirect: 'error', credentials: 'omit', cache: 'no-store' });
    }
  });

  it('blocks requests after an invalid health response and without a loopback page origin', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => ok('production'));
    const backend = resolveSandboxBackend(settings);
    const blocked = createSandboxTransport(backend, { fetchImpl, pageOrigin: 'https://example.com' }).client(() => 'token');
    await expect(blocked.me()).rejects.toMatchObject({ code: 'sandbox_backend_invalid' });
    expect(fetchImpl).not.toHaveBeenCalled();
    const local = createSandboxTransport(backend, { fetchImpl, pageOrigin: 'http://localhost:3200' }).client(() => 'token');
    await expect(local.me()).rejects.toMatchObject({ code: 'sandbox_health_invalid' });
    expect(fetchImpl.mock.calls.map(([input]) => input)).toEqual([apiUrl + '/health']);
  });

  it('rejects a foreign market request and a substituted market reply', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => ok()).mockResolvedValueOnce(Response.json({
      id: anotherMarket, code: 'OTHER', name: 'Other market', timezone: 'UTC',
      currency: 'USD', currencyExponent: 2, languages: ['en'], checkoutEnabled: true,
    }));
    const client = createSandboxTransport(resolveSandboxBackend(settings), { fetchImpl, pageOrigin: 'http://localhost:3200' })
      .client(() => 'token');
    await expect(client.preview({ marketId: anotherMarket, sellers: [] })).rejects.toMatchObject({ status: 404, code: 'market_not_found' });
    await expect(client.discovery(anotherMarket)).rejects.toMatchObject({ status: 404, code: 'market_not_found' });
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(client.market(marketId)).rejects.toMatchObject({ code: 'market_identity_mismatch' });
  });

  it('does not touch fixture storage or call fetch for invalid explicit opt-in', async () => {
    const backend = resolveSandboxBackend({ ...settings, apiUrl: 'https://example.com' });
    const fetchImpl = vi.fn<typeof fetch>();
    const client = createSandboxTransport(backend, { fetchImpl, pageOrigin: 'http://localhost:3200' }).client(() => 'token');
    expect(sandboxStorage(backend).sessionKey).not.toBe('sah.sandbox.session');
    await expect(client.personas()).rejects.toMatchObject({ code: 'sandbox_backend_invalid' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never uses fixture controls or a non-fake provider and returns the opaque completed method', async () => {
    let provider = 'stripe';
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (input === apiUrl + '/health') return ok('test');
      if (input === apiUrl + '/v1/payment-methods/setup') {
        return Response.json({ provider, setupId: 'setup-opaque', customerRef: 'customer', clientSecret: 'unused' });
      }
      if (input === apiUrl + '/v1/payment-methods/complete') return Response.json({ paymentMethodRef: 'opaque-from-api' });
      throw new Error('Unexpected endpoint');
    });
    const transport = createSandboxTransport(resolveSandboxBackend(settings), { fetchImpl, pageOrigin: 'http://localhost:3200' });
    const client = transport.client(() => 'token');
    await expect(transport.setupFakeCard(client)).rejects.toMatchObject({ code: 'sandbox_payment_unavailable' });
    await expect(client.dev.advanceClock(500)).rejects.toMatchObject({ code: 'sandbox_endpoint_unavailable' });
    expect(fetchImpl.mock.calls.map(([input]) => input)).toEqual([apiUrl + '/health', apiUrl + '/v1/payment-methods/setup']);
    provider = 'fake';
    await expect(transport.setupFakeCard(client)).resolves.toBe('opaque-from-api');
  });

  it('fences an in-flight reply and ignores the old session denial after an actor switch', async () => {
    let current = true;
    let begin!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    let finish!: (reply: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const denied = vi.fn();
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (input === apiUrl + '/health') return ok('test');
      begin();
      return pending;
    });
    const client = createSandboxTransport(resolveSandboxBackend(settings), { fetchImpl, pageOrigin: 'http://localhost:3200' })
      .client(() => 'old-token', { isCurrent: () => current, onDenied: denied });
    const call = client.me();
    await started;
    current = false;
    finish(Response.json({ error: { code: 'missing_grant' } }, { status: 403 }));
    await expect(call).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(denied).not.toHaveBeenCalled();
  });
  it('fences a private reply whose headers arrive before the actor changes and JSON arrives after', async () => {
    let begin!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start: (controller) => { body = controller; } });
    let current = true;
    const transport = createSandboxTransport(resolveSandboxBackend(settings), {
      pageOrigin: 'http://localhost:3200',
      fetchImpl: async (input) => {
        if (input === apiUrl + '/health') return ok();
        begin();
        return new Response(stream);
      },
    });
    const response = transport.client(() => 'old-token', { isCurrent: () => current }).ownedMaker();
    await started;
    await Promise.resolve();
    current = false;
    body.enqueue(new TextEncoder().encode(JSON.stringify(own)));
    body.close();
    await expect(response).rejects.toMatchObject({ code: 'unauthenticated' });
  });

});
