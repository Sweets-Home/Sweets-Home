'use client';

import { ApiError, Session, createApiClient, type ApiClient, type Health, type Market, type Me } from '@sah/contracts';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { sandboxMarketId } from './sandbox-config';

const sessionKey = 'sah.sandbox.session';
type Account = { session: Session; person: Me };
type ApiValue = {
  client: ApiClient; person: Me | null; market: Market | null; build: Health | null;
  restoring: boolean; signIn: (id: string) => Promise<Me>; signOut: () => void; refreshMarket: () => Promise<void>;
};
const Context = createContext<ApiValue | null>(null);
const clientFor = (token: () => string | null) => createApiClient({ baseUrl: '/api/sandbox', getToken: token });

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
  const [market, setMarket] = useState<Market | null>(null);
  const [build, setBuild] = useState<Health | null>(null);
  const [restoring, setRestoring] = useState(true);
  const requestVersion = useRef(0);
  const token = account?.session.token ?? null;
  const client = useMemo(() => clientFor(() => token), [token]);
  const refreshMarket = useCallback(async () => { setMarket(await client.market(sandboxMarketId)); }, [client]);

  useEffect(() => {
    let active = true;
    const version = ++requestVersion.current;
    const saved = readSession();
    if (!saved) setRestoring(false);
    else {
      void clientFor(() => saved.token).me().then((person) => {
        if (!active || version !== requestVersion.current) return;
        if (person.personId === saved.personId) setAccount({ session: saved, person });
        else persist(null);
      }, () => {
        if (active && version === requestVersion.current) persist(null);
      }).finally(() => {
        if (active && version === requestVersion.current) setRestoring(false);
      });
    }
    const probe = clientFor(() => null);
    void probe.market(sandboxMarketId).then((data) => { if (active) setMarket(data); }, () => {});
    void probe.health().then((data) => { if (active) setBuild(data); }, () => {});
    return () => { active = false; };
  }, []);

  async function signIn(id: string) {
    const version = ++requestVersion.current;
    const session = await clientFor(() => null).signIn(id);
    const person = await clientFor(() => session.token).me();
    if (version !== requestVersion.current || session.personId !== id || person.personId !== id) throw new ApiError(401, 'unauthenticated');
    persist(session);
    setAccount({ session, person });
    setRestoring(false);
    return person;
  }

  function signOut() {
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
