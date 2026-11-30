'use client';

import { ApiError, Session, createApiClient, type ApiClient, type Health, type Market, type Me } from '@sah/contracts';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRead } from './read';
import { sandboxMarketId } from './sandbox-config';

const sessionKey = 'sah.sandbox.session';
type Account = { session: Session; person: Me };
type ApiValue = {
  client: ApiClient; person: Me | null; market: Market | null; build: Health | null;
  restoring: boolean; signIn: (id: string) => Promise<Me>; signOut: () => void; refreshMarket: () => Promise<void>;
};
const Context = createContext<ApiValue | null>(null);
const clientFor = (token: () => string | null) => createApiClient({ baseUrl: '/api/sandbox', getToken: token });

const loadHealth = () => clientFor(() => null).health();

async function loadMarket() {
  const market = await clientFor(() => null).market(sandboxMarketId);
  if (market.id !== sandboxMarketId) throw new ApiError(0, 'market_identity_mismatch');
  return market;
}

function readSession(): Session | null {
  try {
    const value = Session.safeParse(JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null'));
    return value.success ? value.data : null;
  } catch { return null; }
}

function persist(value: Session | null) {
  try {
    if (value) sessionStorage.setItem(sessionKey, JSON.stringify(value));
    else sessionStorage.removeItem(sessionKey);
  } catch { /* An active sandbox session remains usable without sessionStorage. */ }
}

export function ApiProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(null);
  const { value: market, reload: reloadMarket } = useRead(loadMarket);
  const { value: build } = useRead(loadHealth);
  const [restoring, setRestoring] = useState(true);
  const requestVersion = useRef(0);
  const mounted = useRef(false);
  const isCurrent = useCallback((version: number) => mounted.current && version === requestVersion.current, []);
  const token = account?.session.token ?? null;
  const client = useMemo(() => clientFor(() => token), [token]);
  const refreshMarket = useCallback(() => reloadMarket(), [reloadMarket]);

  useEffect(() => {
    const revisit = () => { void reloadMarket({ background: true }); };
    const onVisible = () => { if (document.visibilityState === 'visible') revisit(); };
    const timer = window.setInterval(onVisible, 15_000);
    window.addEventListener('focus', revisit);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', revisit);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reloadMarket]);

  useEffect(() => {
    mounted.current = true;
    const version = ++requestVersion.current;
    const saved = readSession();
    if (!saved) setRestoring(false);
    else {
      void clientFor(() => saved.token).me().then((person) => {
        if (!isCurrent(version)) return;
        if (person.personId === saved.personId) setAccount({ session: saved, person });
        else persist(null);
      }, () => {
        if (isCurrent(version)) persist(null);
      }).finally(() => {
        if (isCurrent(version)) setRestoring(false);
      });
    }
    return () => { mounted.current = false; requestVersion.current++; };
  }, [isCurrent]);

  async function signIn(id: string) {
    if (!mounted.current) throw new ApiError(401, 'unauthenticated');
    const version = ++requestVersion.current;
    try {
      const session = await clientFor(() => null).signIn(id);
      if (!isCurrent(version) || session.personId !== id) throw new ApiError(401, 'unauthenticated');
      const person = await clientFor(() => session.token).me();
      if (!isCurrent(version) || person.personId !== id) throw new ApiError(401, 'unauthenticated');
      persist(session);
      setAccount({ session, person });
      return person;
    } finally {
      if (isCurrent(version)) setRestoring(false);
    }
  }

  function signOut() {
    if (!mounted.current) return;
    requestVersion.current++;
    persist(null);
    setAccount(null);
    setRestoring(false);
  }

  return <Context.Provider value={{ client, person: account?.person ?? null, market, build, restoring, signIn, signOut, refreshMarket }}>
    {children}
  </Context.Provider>;
}

export function useApi() {
  const value = useContext(Context);
  if (!value) throw new Error('ApiProvider is required');
  return value;
}
