import { ApiError, createApiClient, type ApiClient, type Health, type PaymentSetup } from '@sah/contracts';
import { z } from 'zod';
import { sandboxMarketId } from './sandbox-config';
import { recoveryStore } from './subscription-commands';

export type SandboxBackend =
  | { kind: 'fixture' }
  | { kind: 'real'; origin: string; marketId: string }
  | { kind: 'invalid' | 'disabled' };

export const fixtureBackend: SandboxBackend = { kind: 'fixture' };

const loopback = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/i;
const uuid = z.uuid();

function loopbackOrigin(value?: string): string | null {
  if (!value || !loopback.test(value)) return null;
  try { return new URL(value).origin; } catch { return null; }
}

export function resolveSandboxBackend({ environment, mode, apiUrl, marketId }: {
  environment?: string; mode?: string; apiUrl?: string; marketId?: string;
}): SandboxBackend {
  if (environment !== 'development') return { kind: 'disabled' };
  if (mode === undefined || mode === 'fixture') return fixtureBackend;
  const origin = loopbackOrigin(apiUrl);
  if (mode !== 'real' || !origin || !uuid.safeParse(marketId).success) return { kind: 'invalid' };
  return { kind: 'real', origin, marketId: marketId!.toLowerCase() };
}

export function sandboxStorage(backend: SandboxBackend) {
  if (backend.kind === 'fixture') return {
    scope: 'fixture', databaseName: undefined, cartChannel: 'sah-sandbox-cart',
    sessionKey: 'sah.sandbox.session', cardPrefix: 'sah.sandbox.card:',
  };
  const scope = backend.kind === 'real'
    ? `sah.sandbox.real:${encodeURIComponent(backend.origin)}:${backend.marketId}` : `sah.sandbox.${backend.kind}`;
  return {
    scope, databaseName: `${scope}:checkout`, cartChannel: `${scope}:cart`,
    sessionKey: `${scope}:session`, cardPrefix: `${scope}:card:`,
  };
}

type TransportOptions = { fetchImpl?: typeof fetch; pageOrigin?: string };
type RequestScope = { isCurrent?: () => boolean; onDenied?: () => void; beforeDispatch?: () => void };
const allowedDevEndpoints = new Set(['/v1/dev/personas', '/v1/dev/sessions']);

export function createSandboxTransport(backend: SandboxBackend, { fetchImpl, pageOrigin }: TransportOptions = {}) {
  const doFetch = fetchImpl ?? fetch;
  const real = backend.kind === 'real' ? backend : null;
  const marketId = real?.marketId ?? (backend.kind === 'fixture' ? sandboxMarketId : '');
  const baseUrl = real?.origin ?? '/api/sandbox';
  let healthInFlight: Promise<Health> | null = null;
  // One store for every client here, so signing in again keeps an unconfirmed subscription command blocked.
  const subscriptionRecovery = recoveryStore(sandboxStorage(backend).scope);

  const browser = globalThis as typeof globalThis & { location?: { origin: string } };
  const trustedOrigin = () => loopbackOrigin(pageOrigin ?? browser.location?.origin);
  const localFetch: typeof fetch = (url, init) => doFetch(url, {
    ...init, redirect: 'error', credentials: 'omit', mode: 'cors', cache: 'no-store', referrerPolicy: 'no-referrer',
  });

  function verifyHealth() {
    if (!healthInFlight) {
      const guest = createApiClient({ baseUrl, getToken: () => null, fetchImpl: localFetch });
      healthInFlight = guest.health().then((health) => {
        if (health.environment !== 'sandbox' && health.environment !== 'test') {
          throw new ApiError(0, 'sandbox_health_invalid');
        }
        return health;
      }).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === 'network_error') throw error;
        throw new ApiError(0, 'sandbox_health_invalid');
      }).finally(() => { healthInFlight = null; });
    }
    return healthInFlight;
  }

  function client(getToken: () => string | null, { isCurrent = () => true, onDenied, beforeDispatch }: RequestScope = {}): ApiClient {
    if (backend.kind === 'fixture') return createApiClient({ baseUrl, getToken, fetchImpl: doFetch, subscriptionRecovery });
    const assertCurrent = () => {
      if (!isCurrent()) throw new ApiError(401, 'unauthenticated');
    };
    const retiresSession = (status: number, authenticated: boolean) =>
      Boolean(onDenied && authenticated && (status === 401 || status === 403));
    const api = createApiClient({
      baseUrl, getToken, subscriptionRecovery,
      checkResponse: ({ status, authenticated }) => {
        // A denial already retired this session at headers. Preserve its typed error when the body arrives.
        if (!retiresSession(status, authenticated)) assertCurrent();
      },
      fetchImpl: async (input, init) => {
        if (!real || !trustedOrigin() || loopbackOrigin(real.origin) !== real.origin) {
          throw new ApiError(0, 'sandbox_backend_invalid');
        }
        assertCurrent();
        beforeDispatch?.();
        const target = new URL(String(input));
        if (target.origin !== real.origin || !target.pathname.startsWith('/v1/')
          || (target.pathname.startsWith('/v1/dev/') && !allowedDevEndpoints.has(target.pathname))) {
          throw new ApiError(0, 'sandbox_endpoint_unavailable');
        }
        try { await verifyHealth(); }
        catch (error) {
          assertCurrent();
          if (error instanceof ApiError && error.code === 'sandbox_health_invalid') onDenied?.();
          throw error;
        }
        assertCurrent();
        // Form scope governs dispatch. The session guard still handles responses to requests already sent.
        beforeDispatch?.();
        return localFetch(target.href, init).then((response) => {
          assertCurrent();
          if (retiresSession(response.status, new Headers(init?.headers).has('authorization'))) onDenied?.();
          return response;
        }, (error: unknown) => {
          assertCurrent();
          throw error;
        });
      },
    });
    return {
      ...api,
      health: async () => {
        if (!real || !trustedOrigin() || loopbackOrigin(real.origin) !== real.origin) {
          throw new ApiError(0, 'sandbox_backend_invalid');
        }
        assertCurrent();
        const health = await verifyHealth();
        assertCurrent();
        return health;
      },
      market: async (id) => {
        if (id !== marketId) throw new ApiError(404, 'market_not_found');
        const value = await api.market(id);
        if (value.id !== marketId) throw new ApiError(0, 'market_identity_mismatch');
        return value;
      },
      discovery: async (id, query) => {
        if (id !== marketId) throw new ApiError(404, 'market_not_found');
        const result = await api.discovery(id, query);
        if (result.market.id !== marketId) throw new ApiError(0, 'market_identity_mismatch');
        return result;
      },
      preview: async (body) => {
        if (body.marketId !== marketId) throw new ApiError(404, 'market_not_found');
        return api.preview(body);
      },
      checkout: async (body, options) => {
        if (body.marketId !== marketId) throw new ApiError(404, 'market_not_found');
        return api.checkout(body, options);
      },
      listing: async (id) => {
        const listing = await api.listing(id);
        if (listing.listingId !== id) throw new ApiError(0, 'listing_not_found');
        // The public detail response has no market ID. Reuse market-scoped discovery for membership.
        const catalog = await api.discovery(marketId, listing.title);
        if (catalog.market.id !== marketId) throw new ApiError(0, 'market_identity_mismatch');
        const scoped = catalog.listings.find((entry) => entry.listingId === id);
        if (!scoped) throw new ApiError(404, 'listing_not_found');
        return scoped;
      },
    };
  }

  async function setupFakeCard(api: ApiClient, existingSetup?: PaymentSetup) {
    if (!real) throw new ApiError(0, 'sandbox_payment_unavailable');
    const setup = existingSetup ?? await api.setupPayment();
    if (setup.provider !== 'fake') throw new ApiError(0, 'sandbox_payment_unavailable');
    const { paymentMethodRef } = await api.completePayment(setup.setupId);
    if (!paymentMethodRef.trim()) throw new ApiError(0, 'sandbox_payment_unavailable');
    return paymentMethodRef;
  }

  return { client, marketId, setupFakeCard };
}
