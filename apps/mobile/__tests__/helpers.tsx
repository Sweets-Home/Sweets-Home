import { createApiClient, type ApiClient, type Market } from '@sah/contracts';
import type { Locale } from '@sah/i18n';
import { render } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { ApiProvider, type Session } from '../src/api';
import { LocaleProvider } from '../src/locale';

export const MARKET: Market = {
  id: '00000000-0000-4000-8000-000000000101',
  code: 'US-MD-PILOT',
  name: 'Maryland pilot (sandbox)',
  currency: 'USD',
  currencyExponent: 2,
  timezone: 'America/New_York',
  languages: ['en', 'ar'],
  checkoutEnabled: true,
};

export const PERSONA = {
  id: 'p1',
  displayName: 'Buyer One (sandbox)',
  preferredLanguage: 'en',
} as const;

export function fakeClient(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    ...createApiClient({
      baseUrl: 'http://localhost',
      getToken: () => null,
      fetchImpl: async () => { throw new Error('Unexpected request'); },
    }),
    health: jest.fn(async () => ({ status: 'ok' as const, build: 'local', environment: 'sandbox' })),
    market: jest.fn(async () => MARKET),
    personas: jest.fn(async () => ({ personas: [PERSONA] })),
    signIn: jest.fn(async (personId: string) => ({ personId, token: 'fixture-test-token' })),
    ...overrides,
  };
}

export function renderWithProviders(ui: ReactElement, opts: {
  client: ApiClient;
  locale?: Locale;
  session?: Session | null;
  market?: Market | null;
  mode?: 'fixture' | 'real';
}) {
  return render(
    <ApiProvider client={opts.client} initialSession={opts.session} initialMarket={opts.market} mode={opts.mode}>
      <LocaleProvider initial={opts.locale}>{ui}</LocaleProvider>
    </ApiProvider>,
  );
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
