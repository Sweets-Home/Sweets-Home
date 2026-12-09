import { ApiError, createApiClient, type ApiClient, type Market, type Session as ContractSession } from '@sah/contracts';
import { fetch as expoFetch } from 'expo/fetch';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { API_URL, customerApiOrigin, localSandboxOrigin, PILOT_MARKET_ID, SANDBOX_POLL_MS } from './config';
import { useSandboxResource } from './hooks';

export { API_URL, PILOT_MARKET_ID } from './config';

export interface Session extends ContractSession {
  displayName: string;
  expiresAt?: string;
}

/** fixture: the in-app sandbox; real: the local sandbox API named by EXPO_PUBLIC_API_URL. */
export type ApiMode = 'fixture' | 'real';

export function defaultMode(): ApiMode {
  const configured = process.env.EXPO_PUBLIC_API_URL;
  return __DEV__ && configured && localSandboxOrigin(configured) ? 'real' : 'fixture';
}

interface ApiState {
  customerApp?: boolean;
  client: ApiClient;
  mode: ApiMode;
  session: Session | null;
  setSession: (session: Session | null) => void;
  market: Market | null;
  marketError: unknown;
  scope: symbol;
  isScopeCurrent: () => boolean;
  isAuthCurrent: () => boolean;
  paymentClient: (guard: () => void) => ApiClient;
}

const ApiContext = createContext<ApiState | null>(null);
const unavailableFetch: typeof fetch = async () => { throw new Error('sandbox_api_unavailable'); };

function defaultClient(configured: string | undefined, getToken: () => string | null, guard?: () => void, customerApp = false) {
  const origin = configured ? (customerApp ? customerApiOrigin(configured) : __DEV__ ? localSandboxOrigin(configured) : null) : null;
  const transport: typeof fetch = !__DEV__ && !customerApp ? unavailableFetch : !configured ? (customerApp ? unavailableFetch : require('./fixtures').fixtureFetch)
    : !origin ? unavailableFetch
    // The React Native global fetch can ignore the redirect policy.
    : (input, init) => expoFetch(input, { ...init, redirect: 'error' });
  return createApiClient({
    baseUrl: origin ?? API_URL,
    getToken,
    fetchImpl: (input, init) => {
      guard?.();
      return transport(input, init);
    },
  });
}

/** A sandbox session is held in memory for the current app run. */
export function ApiProvider({
  children, client: injected, initialSession = null, initialMarket = null, mode: injectedMode, customerApp = false,
}: {
  customerApp?: boolean;
  children: ReactNode;
  client?: ApiClient;
  mode?: ApiMode;
  initialSession?: Session | null;
  initialMarket?: Market | null;
}) {
  const [sessionState, updateSession] = useState({ session: initialSession });
  const { session } = sessionState;
  const token = useRef(initialSession?.token ?? null);
  const currentScope = useRef<symbol | null>(null);
  const currentAuthScope = useRef<symbol | null>(null);
  const setSession = useCallback((next: Session | null) => {
    currentScope.current = null;
    currentAuthScope.current = null;
    token.current = next?.token ?? null;
    updateSession({ session: next });
  }, []);
  const configured = process.env.EXPO_PUBLIC_API_URL;
  const client = useMemo(() => injected ?? defaultClient(configured, () => token.current, undefined, customerApp), [configured, injected, customerApp]);
  const mode = injectedMode ?? (customerApp ? 'real' : injected ? 'fixture' : defaultMode());
  const authScope = useMemo(() => Symbol('authentication scope'), [client, configured, mode, sessionState]);
  useLayoutEffect(() => { currentAuthScope.current = authScope; return () => { if (currentAuthScope.current === authScope) currentAuthScope.current = null; }; }, [authScope]);
  const isAuthCurrent = useCallback(() => currentAuthScope.current === authScope, [authScope]);
  useEffect(() => {
    if (!customerApp || !session?.expiresAt) return;
    const remaining = Date.parse(session.expiresAt) - Date.now();
    const timer = setTimeout(() => { if (token.current === session.token) setSession(null); }, Number.isFinite(remaining) ? Math.max(0, remaining) : 0);
    return () => clearTimeout(timer);
  }, [session, customerApp, setSession]);
  const loadMarket = useCallback(() => client.market(PILOT_MARKET_ID), [client]);
  const { data: market, error: marketError } = useSandboxResource(loadMarket, SANDBOX_POLL_MS, initialMarket);
  const marketId = market?.id;
  const scope = useMemo(() => Symbol('sandbox API scope'), [client, configured, mode, marketId, sessionState]);
  useLayoutEffect(() => {
    currentScope.current = scope;
    return () => { if (currentScope.current === scope) currentScope.current = null; };
  }, [scope]);
  const isScopeCurrent = useCallback(() => currentScope.current === scope, [scope]);
  const accessToken = session?.token ?? null;
  const paymentClient = useCallback((guard: () => void) => {
    const beforeSend = () => {
      if (!isScopeCurrent() || !accessToken) throw new ApiError(401, 'unauthenticated');
      guard();
    };
    // Real transport has no asynchronous preflight. Recheck at the actual fetch boundary
    // with this operation's captured credential, including after any future async caller work.
    return injected ?? defaultClient(configured, () => accessToken, beforeSend, customerApp);
  }, [accessToken, configured, injected, isScopeCurrent, customerApp]);

  return <ApiContext.Provider value={{ customerApp, client, mode, session, setSession, market, marketError, scope, isScopeCurrent, isAuthCurrent, paymentClient }}>{children}</ApiContext.Provider>;
}

export function useApi(): ApiState {
  const value = useContext(ApiContext);
  if (!value) throw new Error('useApi outside ApiProvider');
  return value;
}
