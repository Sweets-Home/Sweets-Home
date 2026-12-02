import { createApiClient, type ApiClient, type Market, type Session as ContractSession } from '@sah/contracts';
import { fetch as expoFetch } from 'expo/fetch';
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { API_URL, localSandboxOrigin, PILOT_MARKET_ID, SANDBOX_POLL_MS } from './config';
import { fixtureFetch } from './fixtures';
import { useSandboxResource } from './hooks';

export { API_URL, PILOT_MARKET_ID } from './config';

export interface Session extends ContractSession {
  displayName: string;
}

/** fixture: the in-app sandbox; real: the local sandbox API named by EXPO_PUBLIC_API_URL. */
export type ApiMode = 'fixture' | 'real';

export function defaultMode(): ApiMode {
  const configured = process.env.EXPO_PUBLIC_API_URL;
  return __DEV__ && configured && localSandboxOrigin(configured) ? 'real' : 'fixture';
}

interface ApiState {
  client: ApiClient;
  mode: ApiMode;
  session: Session | null;
  setSession: (session: Session | null) => void;
  market: Market | null;
  marketError: unknown;
}

const ApiContext = createContext<ApiState | null>(null);
const unavailableFetch: typeof fetch = async () => { throw new Error('sandbox_api_unavailable'); };

function defaultClient(getToken: () => string | null) {
  if (!__DEV__) return createApiClient({ baseUrl: API_URL, getToken, fetchImpl: unavailableFetch });

  const configured = process.env.EXPO_PUBLIC_API_URL;
  if (!configured) return createApiClient({ baseUrl: API_URL, getToken, fetchImpl: fixtureFetch });

  const origin = localSandboxOrigin(configured);
  if (!origin) return createApiClient({ baseUrl: API_URL, getToken, fetchImpl: unavailableFetch });
  return createApiClient({
    baseUrl: origin,
    getToken,
    // The React Native global fetch can ignore the redirect policy.
    fetchImpl: (input, init) => expoFetch(input, { ...init, redirect: 'error' }),
  });
}

/** A sandbox session is held in memory for the current app run. */
export function ApiProvider({
  children, client: injected, initialSession = null, initialMarket = null, mode: injectedMode,
}: {
  children: ReactNode;
  client?: ApiClient;
  mode?: ApiMode;
  initialSession?: Session | null;
  initialMarket?: Market | null;
}) {
  const [session, updateSession] = useState<Session | null>(initialSession);
  const token = useRef(initialSession?.token ?? null);
  const setSession = useCallback((next: Session | null) => {
    token.current = next?.token ?? null;
    updateSession(next);
  }, []);
  const client = useMemo(() => injected ?? defaultClient(() => token.current), [injected]);
  const mode = injectedMode ?? (injected ? 'fixture' : defaultMode());
  const loadMarket = useCallback(() => client.market(PILOT_MARKET_ID), [client]);
  const { data: market, error: marketError } = useSandboxResource(loadMarket, SANDBOX_POLL_MS, initialMarket);

  return <ApiContext.Provider value={{ client, mode, session, setSession, market, marketError }}>{children}</ApiContext.Provider>;
}

export function useApi(): ApiState {
  const value = useContext(ApiContext);
  if (!value) throw new Error('useApi outside ApiProvider');
  return value;
}
