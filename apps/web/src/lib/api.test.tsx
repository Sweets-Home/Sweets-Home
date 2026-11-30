import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { ApiProvider, useApi } from './api';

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
