import {
  addToBasket, getOrCreateCart, memoryCheckoutStore, removeFromBasket, replaceCartLines, ApiError,
  type BasketLine, type CheckoutCart, type PendingCheckoutStore, type PublicListing,
} from '@sah/contracts';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PILOT_MARKET_ID, useApi } from './api';

/**
 * Until the AsyncStorage dependency is integrated (see the M2 handoff), the basket lives for the app run.
 * One store per app run, so the basket survives navigation between screens.
 */
const appRunStore = memoryCheckoutStore();

interface BasketValue {
  personId: string | null;
  store: PendingCheckoutStore;
  cart: CheckoutCart | null;
  error: unknown;
  add: (listing: PublicListing) => Promise<void>;
  remove: (listingId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

const BasketContext = createContext<BasketValue | null>(null);

/** One cart per signed-in buyer and market, held in the shared transactional checkout store. */
export function BasketProvider({ children, store: injected }: { children: ReactNode; store?: PendingCheckoutStore }) {
  const { session, market } = useApi();
  const store = injected ?? appRunStore;
  const personId = session?.personId ?? null;
  const marketId = market?.id ?? PILOT_MARKET_ID;
  const scope = `${personId}|${marketId}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [state, setState] = useState<{ scope: string; cart: CheckoutCart | null; error: unknown } | null>(null);
  // Edits are serialized so two quick taps build on each other instead of racing on one cart version.
  const queue = useRef<Promise<unknown>>(Promise.resolve());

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

  const value = useMemo<BasketValue>(() => ({
    personId,
    store,
    cart: state?.scope === scope ? state.cart : null,
    error: state?.scope === scope ? state.error : null,
    add: (listing) => edit((lines) => addToBasket(lines, listing)),
    remove: (listingId) => edit((lines) => removeFromBasket(lines, listingId)),
    refresh,
  }), [personId, store, state, scope, edit, refresh]);

  return <BasketContext.Provider value={value}>{children}</BasketContext.Provider>;
}

export function useBasket(): BasketValue {
  const value = useContext(BasketContext);
  if (!value) throw new Error('useBasket outside BasketProvider');
  return value;
}
