import {
  addToBasket, applyCheckoutResult, createCheckoutFlow, getOrCreateCart, removeFromBasket, replaceCartLines, ApiError,
  type BasketLine, type CheckoutCart, type CheckoutFlow, type CheckoutHistory, type CheckoutOutcome, type CheckoutResult,
  type PendingCheckoutStore, type PublicListing,
} from '@sah/contracts';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { API_URL, PILOT_MARKET_ID, useApi } from './api';
import { createMobileCheckoutStore, mobileCheckoutNamespace } from './checkout-storage';

type Outcomes = Readonly<Partial<Record<string, CheckoutOutcome>>>;

interface BasketValue {
  personId: string | null;
  store: PendingCheckoutStore;
  cart: CheckoutCart | null;
  error: unknown;
  /** One checkout controller per buyer; it owns review, placement, recovery and polling (A01, A07). */
  flow: CheckoutFlow | null;
  history: CheckoutHistory;
  outcomes: Outcomes;
  add: (listing: PublicListing) => Promise<void>;
  remove: (listingId: string) => Promise<void>;
  refresh: () => Promise<void>;
  remember: (outcome: CheckoutOutcome) => void;
  rememberReceipt: (receipt: CheckoutResult) => void;
}

const BasketContext = createContext<BasketValue | null>(null);
const emptyHistory: CheckoutHistory = {};
const emptyOutcomes: Outcomes = {};

/** One cart per signed-in buyer and market, held in the shared transactional checkout store. */
export function BasketProvider({ children, store: injected }: { children: ReactNode; store?: PendingCheckoutStore }) {
  const { client, session, market, mode } = useApi();
  const apiUrl = process.env.EXPO_PUBLIC_API_URL ?? API_URL;
  const namespace = mobileCheckoutNamespace(mode, apiUrl);
  const store = useMemo(() => injected ?? createMobileCheckoutStore(mode, apiUrl), [injected, mode, apiUrl]);
  const personId = session?.personId ?? null;
  const marketId = market?.id ?? PILOT_MARKET_ID;
  const scope = `${namespace}|${personId}|${marketId}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [state, setState] = useState<{ scope: string; cart: CheckoutCart | null; error: unknown } | null>(null);
  const [checkout, setCheckout] = useState<{ scope: string; history: CheckoutHistory; outcomes: Outcomes } | null>(null);
  // Edits are serialized so two quick taps build on each other instead of racing on one cart version.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const flow = useMemo(() => (personId ? createCheckoutFlow(client, store, personId) : null), [client, store, personId]);

  const refresh = useCallback(async () => {
    if (!personId) return;
    try {
      const cart = await getOrCreateCart(store, personId, marketId);
      if (scopeRef.current === scope) setState({ scope, cart, error: null });
    } catch (error) {
      if (scopeRef.current === scope) setState({ scope, cart: null, error });
    }
  }, [store, personId, marketId, scope]);

  useEffect(() => { void refresh(); }, [refresh]);

  const edit = useCallback((change: (lines: readonly BasketLine[]) => BasketLine[]) => {
    const run = queue.current.catch(() => undefined).then(async () => {
      if (!personId) throw new ApiError(401, 'unauthenticated');
      const cart = await getOrCreateCart(store, personId, marketId);
      const updated = await replaceCartLines(store, personId, cart, change(cart.lines));
      if (scopeRef.current === scope) setState({ scope, cart: updated, error: null });
    });
    queue.current = run;
    return run;
  }, [store, personId, marketId, scope]);

  const record = useCallback((receipt: CheckoutResult, outcome?: CheckoutOutcome) => {
    if (!personId || scopeRef.current !== scope || receipt.marketId !== marketId) return;
    // Functional updates, so independent receipts (for example revisions) never replace each other.
    setCheckout((current) => {
      const scoped = current?.scope === scope ? current : null;
      const history = applyCheckoutResult(scoped?.history ?? emptyHistory, receipt);
      const outcomes = outcome ? { ...(scoped?.outcomes ?? emptyOutcomes), [receipt.clientIntentId]: outcome } : scoped?.outcomes ?? emptyOutcomes;
      return { scope, history, outcomes };
    });
  }, [personId, scope, marketId]);

  // Stable identities, so screens can depend on them without re-running effects on every receipt.
  const remember = useCallback((outcome: CheckoutOutcome) => record(outcome.result, outcome), [record]);
  const rememberReceipt = useCallback((receipt: CheckoutResult) => record(receipt), [record]);

  const value = useMemo<BasketValue>(() => ({
    personId,
    store,
    cart: state?.scope === scope ? state.cart : null,
    error: state?.scope === scope ? state.error : null,
    flow,
    history: checkout?.scope === scope ? checkout.history : emptyHistory,
    outcomes: checkout?.scope === scope ? checkout.outcomes : emptyOutcomes,
    add: (listing) => edit((lines) => addToBasket(lines, listing)),
    remove: (listingId) => edit((lines) => removeFromBasket(lines, listingId)),
    refresh,
    remember,
    rememberReceipt,
  }), [personId, store, state, scope, flow, checkout, edit, refresh, remember, rememberReceipt]);

  return <BasketContext.Provider value={value}>{children}</BasketContext.Provider>;
}

export function useBasket(): BasketValue {
  const value = useContext(BasketContext);
  if (!value) throw new Error('useBasket outside BasketProvider');
  return value;
}
