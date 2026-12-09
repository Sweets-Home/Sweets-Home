'use client';

import { ApiError, Session, type ApiClient, type Health, type Market, type Me, type OwnedMaker, type PaymentSetup } from '@sah/contracts';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRead } from './read';
import { createSandboxTransport, fixtureBackend, sandboxStorage, type SandboxBackend } from './sandbox-backend';

type Account = { session: Session; person: Me; ownedMaker: OwnedMaker | null };
type SignInResult = { person: Me; maker: boolean };
type PaymentClient = Pick<ApiClient, 'setupPayment' | 'completePayment' | 'paymentAction' | 'completePaymentAction'> & {
  setupFakeCard: (setup: PaymentSetup) => Promise<string>;
};
type ApiValue = {
  client: ApiClient; person: Me | null; market: Market | null; build: Health | null;
  discoverPublic: ApiClient['discovery'];
  backendError: unknown; mode: SandboxBackend['kind']; marketId: string; ownedMaker: OwnedMaker | null;
  storage: ReturnType<typeof sandboxStorage>;
  restoring: boolean; signIn: (id: string) => Promise<SignInResult>; signOut: () => void; refreshMarket: () => Promise<void>;
  isSessionCurrent: () => boolean;
  createPaymentClient: (beforeDispatch: () => void) => PaymentClient;
};
const Context = createContext<ApiValue | null>(null);

function readSession(key: string): Session | null {
  try {
    const value = Session.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null'));
    return value.success ? value.data : null;
  } catch { return null; }
}

function persist(key: string, value: Session | null) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch { /* An active sandbox session remains usable without sessionStorage. */ }
}

export function ApiProvider({ children, backend = fixtureBackend }: { children: ReactNode; backend?: SandboxBackend }) {
  const storage = sandboxStorage(backend);
  return <ScopedApiProvider key={`${backend.kind}:${storage.scope}`} backend={backend} initialStorage={storage}>
    {children}
  </ScopedApiProvider>;
}

function ScopedApiProvider({ children, backend, initialStorage }: {
  children: ReactNode; backend: SandboxBackend; initialStorage: ApiValue['storage'];
}) {
  const [storage] = useState(initialStorage);
  const [transport] = useState(() => createSandboxTransport(backend));
  const { marketId } = transport;
  const mode = backend.kind;
  const [account, setAccount] = useState<Account | null>(null);
  const active = useRef<Account | null>(null);
  const [restoring, setRestoring] = useState(true);
  const requestVersion = useRef(0);
  const mounted = useRef(false);
  const isCurrent = useCallback((version: number) => mounted.current && version === requestVersion.current, []);
  const guest = useMemo(() => transport.client(() => null), [transport]);
  const loadMarket = useCallback(async () => {
    const market = await guest.market(marketId);
    if (market.id !== marketId) throw new ApiError(0, 'market_identity_mismatch');
    return market;
  }, [guest, marketId]);
  const { value: market, error: marketError, reload: reloadMarket } = useRead(loadMarket);
  const { value: build, error: healthError } = useRead(guest.health);
  const refreshMarket = useCallback(() => reloadMarket(), [reloadMarket]);

  const updateAccount = useCallback((next: Account | null) => {
    active.current = next;
    persist(storage.sessionKey, next?.session ?? null);
    setAccount(next);
  }, [storage.sessionKey]);

  const signOut = useCallback(() => {
    if (!mounted.current) return;
    requestVersion.current++;
    updateAccount(null);
    setRestoring(false);
  }, [updateAccount]);

  const isSessionCurrent = useCallback(
    () => mounted.current && account !== null && active.current === account, [account],
  );
  const client = useMemo(() => account ? transport.client(() => account.session.token, {
    isCurrent: isSessionCurrent,
    onDenied: signOut,
  }) : guest, [account, guest, isSessionCurrent, signOut, transport]);

  const bindSession = useCallback(async (session: Session, version: number): Promise<Account> => {
    const current = () => isCurrent(version);
    const candidate = transport.client(() => session.token, { isCurrent: current, onDenied: signOut });
    const person = await candidate.me();
    if (!current() || person.personId !== session.personId) throw new ApiError(401, 'unauthenticated');
    let ownedMaker: OwnedMaker | null = null;
    if (mode === 'real') {
      try {
        const owner = await candidate.ownedMaker();
        if (owner.personId !== person.personId) throw new ApiError(401, 'unauthenticated');
        if (owner.marketId === marketId) ownedMaker = owner;
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404 && error.code === 'maker_not_found')) throw error;
      }
    }
    if (!current()) throw new ApiError(401, 'unauthenticated');
    return { session, person, ownedMaker };
  }, [isCurrent, marketId, mode, signOut, transport]);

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
    const saved = mode === 'fixture' || mode === 'real' ? readSession(storage.sessionKey) : null;
    if (!saved) setRestoring(false);
    else {
      void bindSession(saved, version).then((next) => {
        if (isCurrent(version)) updateAccount(next);
      }, () => {
        if (isCurrent(version)) updateAccount(null);
      }).finally(() => {
        if (isCurrent(version)) setRestoring(false);
      });
    }
    return () => { mounted.current = false; requestVersion.current++; };
  }, [bindSession, isCurrent, mode, storage.sessionKey, updateAccount]);

  async function signIn(id: string): Promise<SignInResult> {
    if (!mounted.current) throw new ApiError(401, 'unauthenticated');
    const version = ++requestVersion.current;
    if (mode === 'real') {
      updateAccount(null);
      setRestoring(true);
    }
    try {
      const session = await transport.client(() => null, { isCurrent: () => isCurrent(version) }).signIn(id);
      if (!isCurrent(version) || session.personId !== id) throw new ApiError(401, 'unauthenticated');
      const next = await bindSession(session, version);
      if (!isCurrent(version)) throw new ApiError(401, 'unauthenticated');
      updateAccount(next);
      const maker = mode === 'real' ? next.ownedMaker !== null : next.person.grants.some(({ role }) => role === 'maker');
      return { person: next.person, maker };
    } finally {
      if (isCurrent(version)) setRestoring(false);
    }
  }

  function createPaymentClient(beforeDispatch: () => void): PaymentClient {
    if (!account || mode !== 'real') throw new ApiError(401, 'unauthenticated');
    const scoped = transport.client(() => account.session.token, { isCurrent: isSessionCurrent, onDenied: signOut, beforeDispatch });
    return {
      setupPayment: scoped.setupPayment, completePayment: scoped.completePayment,
      paymentAction: scoped.paymentAction, completePaymentAction: scoped.completePaymentAction,
      setupFakeCard: (setup) => transport.setupFakeCard(scoped, setup),
    };
  }
  return <Context.Provider value={{
    client, discoverPublic: guest.discovery, person: account?.person ?? null, ownedMaker: account?.ownedMaker ?? null, market, build,
    backendError: mode === 'fixture' ? null : healthError ?? (market ? null : marketError),
    mode, marketId, storage, restoring, signIn, signOut, refreshMarket, isSessionCurrent, createPaymentClient,
  }}>{children}</Context.Provider>;
}

export function useApi() {
  const value = useContext(Context);
  if (!value) throw new Error('ApiProvider is required');
  return value;
}
