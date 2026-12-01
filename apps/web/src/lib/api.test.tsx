import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState, type ReactNode } from 'react';
import { ApiProvider, useApi } from './api';
import { sandboxStorage, type SandboxBackend } from './sandbox-backend';

const respond = (value: unknown, status = 200) => Response.json(value, { status });
const market = (checkoutEnabled: boolean) => ({
  id: 'm1', code: 'MD-SANDBOX', name: 'Synthetic market', currency: 'USD', currencyExponent: 2,
  timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled,
});
const health = { status: 'ok', build: 'fixture', environment: 'sandbox' };
const person = (personId: string) => ({ personId, displayName: personId, preferredLanguage: 'en', grants: [] });
const session = (personId: string) => ({ personId, token: `token-${personId}` });
const endpoint = (input: string) => new URL(input, 'http://sandbox.test').pathname;
const wrapper = ({ children }: { children: ReactNode }) => <ApiProvider>{children}</ApiProvider>;

function holdResponse() {
  let reply!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => { reply = resolve; });
  return { reply, response };
}

function holdJson(value: unknown, status: number) {
  let finish!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      finish = () => {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(value)));
        controller.close();
      };
    },
  });
  return { response: new Response(stream, { status }), finish };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe('market refresh', () => {
  it('preserves a pause through a failed refresh and observes reopening without a reload', async () => {
    vi.useFakeTimers();
    let response: () => Response = () => respond(market(false));
    vi.stubGlobal('fetch', vi.fn(async (input: string) =>
      endpoint(input).endsWith('/markets/m1') ? response() : respond(health)));
    const view = renderHook(() => useApi(), { wrapper });
    await act(async () => {});
    expect(view.result.current.market?.checkoutEnabled).toBe(false);

    response = () => respond({ error: { code: 'internal_error' } }, 503);
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(view.result.current.market?.checkoutEnabled).toBe(false);

    response = () => respond(market(true));
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(view.result.current.market?.checkoutEnabled).toBe(true);
  });

  it('keeps a newer pause when an older bootstrap request resolves open', async () => {
    const bootstrap = holdResponse();
    let count = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (!endpoint(input).endsWith('/markets/m1')) return respond(health);
      return ++count === 1 ? bootstrap.response : respond(market(false));
    }));
    const view = renderHook(() => useApi(), { wrapper });
    await act(async () => {});
    expect(count).toBe(1);
    await act(async () => { await view.result.current.refreshMarket(); });
    expect(view.result.current.market?.checkoutEnabled).toBe(false);
    await act(async () => { bootstrap.reply(respond(market(true))); });
    expect(view.result.current.market?.checkoutEnabled).toBe(false);
  });
});

describe('persona restoration', () => {
  it('ends restoration when newer sign-in fails and rejects the stale saved-session reply', async () => {
    const restored = holdResponse();
    sessionStorage.setItem('sah.sandbox.session', JSON.stringify(session('buyer-one')));
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const path = endpoint(input);
      if (path.endsWith('/me')) return restored.response;
      if (path.endsWith('/dev/sessions')) return respond({ error: { code: 'unauthenticated' } }, 401);
      return respond(path.endsWith('/markets/m1') ? market(true) : health);
    }));
    const view = renderHook(() => useApi(), { wrapper });
    await act(async () => {
      await expect(view.result.current.signIn('buyer-two')).rejects.toMatchObject({ status: 401 });
    });
    expect(view.result.current.restoring).toBe(false);
    await act(async () => { restored.reply(respond(person('buyer-one'))); });
    expect(view.result.current.person).toBeNull();
    expect(view.result.current.restoring).toBe(false);
  });

  it('never persists a slow sign-in from an unmounted provider over its replacement', async () => {
    const previousSignIn = holdResponse();
    let previousMeReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const path = endpoint(input);
      if (path.endsWith('/dev/sessions')) {
        const id = JSON.parse(String(init?.body)).personId;
        return id === 'buyer-one' ? previousSignIn.response : respond(session(id));
      }
      if (path.endsWith('/me')) {
        const id = new Headers(init?.headers).get('authorization')!.replace('Bearer token-', '');
        if (id === 'buyer-one') previousMeReads++;
        return respond(person(id));
      }
      return respond(path.endsWith('/markets/m1') ? market(true) : health);
    }));
    const previous = renderHook(() => useApi(), { wrapper });
    const staleResult = previous.result.current.signIn('buyer-one').catch((error: unknown) => error);
    previous.unmount();
    const current = renderHook(() => useApi(), { wrapper });
    await act(async () => { await current.result.current.signIn('buyer-two'); });
    await act(async () => { previousSignIn.reply(respond(session('buyer-one'))); await staleResult; });
    expect(current.result.current.person?.personId).toBe('buyer-two');
    expect(JSON.parse(sessionStorage.getItem('sah.sandbox.session')!).personId).toBe('buyer-two');
    expect(previousMeReads).toBe(0);
  });
});

describe('real sandbox session binding', () => {
  const buyer = '00000000-0000-4000-8000-000000000021';
  const maker = '00000000-0000-4000-8000-000000000011';
  const other = '00000000-0000-4000-8000-000000000012';
  const makerId = '00000000-0000-4000-8000-000000000031';
  const marketA = '00000000-0000-4000-8000-000000000001';
  const marketB = '00000000-0000-4000-8000-000000000002';
  const backend = { kind: 'real', origin: 'http://127.0.0.1:3100', marketId: marketA } as const;
  const deny = (status: 401 | 403) => respond({ error: { code: status === 401 ? 'unauthenticated' : 'missing_grant' } }, status);

  function route(input: string | URL | Request, init?: RequestInit) {
    const { pathname } = new URL(String(input));
    const identity = new Headers(init?.headers).get('authorization')?.replace('Bearer token-', '');
    if (pathname === '/health') return respond(health);
    if (pathname.startsWith('/v1/markets/')) return respond({ ...market(true), id: pathname.split('/').at(-1) });
    if (pathname === '/v1/dev/sessions') return respond(session(JSON.parse(String(init?.body)).personId));
    if (pathname === '/v1/me' && identity) return respond(person(identity));
    if (pathname === '/v1/makers/me' && identity === maker) return respond({ id: makerId, marketId: marketA, personId: maker });
    if (pathname === '/v1/makers/me' && identity === other) return respond({ id: makerId, marketId: marketB, personId: other });
    if (pathname === '/v1/makers/me') return respond({ error: { code: 'maker_not_found' } }, 404);
    return deny(401);
  }

  const realWrapper = ({ children }: { children: ReactNode }) => <ApiProvider backend={backend}>{children}</ApiProvider>;

  it('binds maker navigation to real owned capability in the configured market without adding grants', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input, init) => route(input, init)));
    const view = renderHook(() => useApi(), { wrapper: realWrapper });
    await act(async () => {
      await expect(view.result.current.signIn(maker)).resolves.toEqual({ person: person(maker), maker: true });
    });
    expect(view.result.current.ownedMaker).toEqual({ id: makerId, marketId: marketA, personId: maker });
    expect(view.result.current.market?.id).toBe(marketA);
    await act(async () => {
      await expect(view.result.current.signIn(other)).resolves.toEqual({ person: person(other), maker: false });
    });
    expect(view.result.current.ownedMaker).toBeNull();
  });

  it('restores only the selected backend and market session, preserving earlier scoped sessions', async () => {
    sessionStorage.setItem('sah.sandbox.session', JSON.stringify(session('fixture-person')));
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => route(input, init));
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = ({ children }: { children: ReactNode }) => {
      const [current, switchBackend] = useState<SandboxBackend>(backend);
      changeBackend = switchBackend;
      return <ApiProvider backend={current}>{children}</ApiProvider>;
    };
    let changeBackend!: (value: SandboxBackend) => void;
    const view = renderHook(() => useApi(), { wrapper });
    await act(async () => {});
    expect(view.result.current.person).toBeNull();
    await act(async () => { await view.result.current.signIn(buyer); });
    const original = view.result.current.storage.sessionKey;
    expect(JSON.parse(sessionStorage.getItem(original)!).personId).toBe(buyer);
    await act(async () => { changeBackend({ ...backend, marketId: marketB }); });
    expect(view.result.current.person).toBeNull();
    expect(view.result.current.market?.id).toBe(marketB);
    await act(async () => { changeBackend({ ...backend, origin: 'http://127.0.0.1:3101' }); });
    expect(view.result.current.person).toBeNull();
    expect(fetchMock.mock.calls.some(([input, init]) => String(input).startsWith('http://127.0.0.1:3101')
      && new Headers(init?.headers).has('authorization'))).toBe(false);
    await act(async () => { changeBackend(backend); });
    expect(view.result.current.person?.personId).toBe(buyer);
    expect(JSON.parse(sessionStorage.getItem('sah.sandbox.session')!).personId).toBe('fixture-person');
  });

  it.each([401, 403] as const)('clears the active session on a fresh %s and rejects items from an older actor', async (status) => {
    const older = holdResponse();
    let started!: () => void;
    const start = new Promise<void>((resolve) => { started = resolve; });
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/orders') { started(); return older.response; }
      if (path === '/v1/checkout-intents') return deny(status);
      return route(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);
    const view = renderHook(() => useApi(), { wrapper: realWrapper });
    await act(async () => { await view.result.current.signIn(buyer); });
    const attempted = view.result.current.client.orders().catch((error) => error);
    await start;
    const key = view.result.current.storage.sessionKey;
    await act(async () => { await expect(view.result.current.client.intents()).rejects.toMatchObject({ status }); });
    expect(view.result.current.person).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
    await act(async () => { await view.result.current.signIn(maker); });
    await act(async () => { older.reply(deny(401)); await expect(attempted).resolves.toMatchObject({ status: 401 }); });
    expect(view.result.current.person?.personId).toBe(maker);
  });
  it.each([401, 403] as const)('retires an active session on HTTP %s headers and fences a pending success before error JSON arrives', async (status) => {
    const code = status === 401 ? 'unauthenticated' : 'missing_grant';
    const denial = holdJson({ error: { code } }, status);
    const orders = holdResponse();
    let markOrderStarted!: () => void;
    const orderStarted = new Promise<void>((resolve) => { markOrderStarted = resolve; });
    let markDenialStarted!: () => void;
    const denialStarted = new Promise<void>((resolve) => { markDenialStarted = resolve; });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/orders') { markOrderStarted(); return orders.response; }
      if (path === '/v1/checkout-intents') { markDenialStarted(); return denial.response; }
      return route(input, init);
    }));
    const view = renderHook(() => useApi(), { wrapper: realWrapper });
    await act(async () => { await view.result.current.signIn(buyer); });
    const oldClient = view.result.current.client;
    const key = view.result.current.storage.sessionKey;
    const oldOrder = oldClient.orders().catch((error: unknown) => error);
    await orderStarted;
    let denied!: Promise<unknown>;
    await act(async () => { denied = oldClient.intents().catch((error: unknown) => error); await denialStarted; });
    const personAtHeaders = view.result.current.person;
    const sessionAtHeaders = sessionStorage.getItem(key);
    let oldResult: unknown;
    await act(async () => { orders.reply(respond({ orders: [] })); oldResult = await oldOrder; });
    await act(async () => { await view.result.current.signIn(maker); });
    await act(async () => {
      denial.finish();
      await expect(denied).resolves.toMatchObject({ status, code });
    });
    expect(personAtHeaders).toBeNull();
    expect(sessionAtHeaders).toBeNull();
    expect(oldResult).toMatchObject({ status: 401, code: 'unauthenticated' });
    expect(view.result.current.person?.personId).toBe(maker);
    expect(JSON.parse(sessionStorage.getItem(key)!).personId).toBe(maker);
  });

  it('clears a denied saved session before the restoration error body arrives', async () => {
    const denial = holdJson({ error: { code: 'unauthenticated' } }, 401);
    const key = sandboxStorage(backend).sessionKey;
    sessionStorage.setItem(key, JSON.stringify(session(buyer)));
    let started!: () => void;
    const start = new Promise<void>((resolve) => { started = resolve; });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).pathname === '/v1/me') {
        started();
        return denial.response;
      }
      return route(input, init);
    }));
    const view = renderHook(() => useApi(), { wrapper: realWrapper });
    await act(async () => { await start; });
    const restoringAtHeaders = view.result.current.restoring;
    const sessionAtHeaders = sessionStorage.getItem(key);
    await act(async () => { denial.finish(); });
    expect(restoringAtHeaders).toBe(false);
    expect(sessionAtHeaders).toBeNull();
    expect(view.result.current.person).toBeNull();
  });

});
