import {
  addToBasket, applyCheckoutResult, basketToPreview, createCheckoutFlow, getOrCreateCart, removeFromBasket, replaceCartLines, startRepeatPurchase, ApiError,
  type BasketLine, type CheckoutCart, type CheckoutFlow, type CheckoutHistory, type CheckoutOutcome, type CheckoutResult,
  type PendingCheckoutStore, type PublicListing, type FulfillmentInput,
} from '@sah/contracts';
import { basketContentsDigest, basketDigest } from '@sah/domain';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { API_URL, PILOT_MARKET_ID, useApi } from './api';
import { createMobileCheckoutStore, mobileCheckoutNamespace } from './checkout-storage';

/** Same ceiling as the shared basket helpers. */
const MAX_QUANTITY = 20;

type Outcomes = Readonly<Partial<Record<string, CheckoutOutcome>>>;

interface BasketValue {
  personId: string | null;
  marketId: string;
  scopeVersion: number;
  store: PendingCheckoutStore;
  cart: CheckoutCart | null;
  error: unknown;
  /** One checkout controller per buyer; it owns review, placement, recovery and polling (A01, A07). */
  flow: CheckoutFlow | null;
  history: CheckoutHistory;
  outcomes: Outcomes;
  add: (listing: PublicListing) => Promise<void>;
  remove: (listingId: string) => Promise<void>;
  /** Sets one line to 1–20 units. */
  setFulfillment: (makerId: string, fulfillment: FulfillmentInput) => Promise<void>;
  setQuantity: (listingId: string, quantity: number) => Promise<void>;
  /** The buyer explicitly asks for a new purchase of the same basket, linked to an earlier one (R4-A6 repeatOf). */
  startNewRequest: (receipt: CheckoutResult, expected: CheckoutCart, isViewCurrent?: () => boolean) => Promise<void>;
  refresh: () => Promise<void>;
  remember: (outcome: CheckoutOutcome) => void;
  rememberReceipt: (receipt: CheckoutResult) => void;
}

const BasketContext = createContext<BasketValue | null>(null);
const emptyHistory: CheckoutHistory = {};
const emptyOutcomes: Outcomes = {};

export function canRepeatReceipt(cart: CheckoutCart | null, receipt: CheckoutResult) {
  if (!cart?.lines.length || cart.marketId !== receipt.marketId || cart.repeatOf === receipt.clientIntentId
    || receipt.status !== 'complete' || !receipt.rejected.length || receipt.orders.length
    || receipt.pendingMakers.length || receipt.needsAttention?.length || receipt.revises || receipt.revisedBy?.length) return false;
  if (receipt.basketContentsDigest !== undefined) {
    return receipt.basketContentsDigest === basketContentsDigest(cart.lines.map((line) => ({ makerId: line.makerId, lines: [line] })));
  }
  return receipt.basketDigest === basketDigest(basketToPreview(cart.lines, cart.marketId).sellers);
}

/** One cart per backend, signed-in buyer and market, held in the shared transactional checkout store. */
export function BasketProvider({ children, store: injected }: { children: ReactNode; store?: PendingCheckoutStore }) {
  const { client, session, market, mode, customerApp, scope: apiScope, paymentClient } = useApi();
  const apiUrl = process.env.EXPO_PUBLIC_API_URL ?? API_URL;
  const namespace = mobileCheckoutNamespace(mode, apiUrl, customerApp);
  const store = useMemo(() => injected ?? createMobileCheckoutStore(mode, apiUrl, customerApp), [injected, mode, apiUrl, customerApp]);
  const personId = session?.personId ?? null;
  const marketId = market?.id ?? PILOT_MARKET_ID;
  const scope = useMemo(() => ({ namespace, session, marketId, apiScope, client, store }), [namespace, session, marketId, apiScope, client, store]);
  const scopeRef = useRef<typeof scope | null>(null);
  useLayoutEffect(() => {
    scopeRef.current = scope;
    return () => { scopeRef.current = null; };
  }, [scope]);
  const [renderScope, setRenderScope] = useState({ scope, version: 0 });
  const scopeVersion = renderScope.version + Number(renderScope.scope !== scope);
  if (renderScope.scope !== scope) setRenderScope({ scope, version: scopeVersion });
  const [state, setState] = useState<{ scope: typeof scope; cart: CheckoutCart | null; error: unknown } | null>(null);
  const [checkout, setCheckout] = useState<{ scope: typeof scope; history: CheckoutHistory; outcomes: Outcomes } | null>(null);
  // Edits are serialized so two quick taps build on each other instead of racing on one cart version.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const flow = useMemo(() => scope.session && createCheckoutFlow(paymentClient(() => {}), scope.store, scope.session.personId), [scope, paymentClient]);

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

  const startNewRequest = useCallback(async (receipt: CheckoutResult, expected: CheckoutCart, isViewCurrent: () => boolean = () => true) => {
    if (!personId) throw new ApiError(401, 'unauthenticated');
    const isCurrent = () => scopeRef.current === scope && isViewCurrent();
    const requireCurrent = () => { if (!isCurrent()) throw new ApiError(409, 'cart_changed'); };
    requireCurrent();
    if (expected.marketId !== marketId || !canRepeatReceipt(expected, receipt)) throw new ApiError(409, 'cart_changed');

    // Keep the pending check and the shared draft/version check in the same buyer transaction as the write.
    const repeatStore: PendingCheckoutStore = {
      transaction: (buyerId, write) => store.transaction(buyerId, async (tx) => {
        requireCurrent();
        if (await tx.getPending()) throw new ApiError(409, 'purchase_in_progress');
        requireCurrent();
        const updated = await write({
          ...tx,
          async getCart(id) {
            const current = await tx.getCart(id);
            if (!canRepeatReceipt(current, receipt)) throw new ApiError(409, 'cart_changed');
            return current;
          },
          async putCart(cart) {
            requireCurrent();
            await tx.putCart(cart);
          },
        });
        requireCurrent();
        return updated;
      }),
    };
    try {
      const next = await startRepeatPurchase(repeatStore, personId, expected, receipt.clientIntentId);
      if (scopeRef.current === scope) setState({ scope, cart: next, error: null });
    } catch (error) {
      if (isCurrent() && error instanceof ApiError && error.code === 'cart_changed') await refresh();
      throw error;
    }
  }, [store, personId, marketId, scope, refresh]);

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
    marketId,
    scopeVersion,
    store,
    cart: state?.scope === scope ? state.cart : null,
    error: state?.scope === scope ? state.error : null,
    flow,
    history: checkout?.scope === scope ? checkout.history : emptyHistory,
    outcomes: checkout?.scope === scope ? checkout.outcomes : emptyOutcomes,
    add: (listing) => edit((lines) => addToBasket(lines, listing)),
    remove: (listingId) => edit((lines) => removeFromBasket(lines, listingId)),
    setQuantity: (listingId, quantity) => edit((lines) => lines.map((line) => (line.listingId === listingId
      ? { ...line, quantity: Math.max(1, Math.min(MAX_QUANTITY, Math.round(quantity))) } : line))),
    setFulfillment: (makerId, fulfillment) => edit((lines) => lines.map((line) => line.makerId === makerId ? { ...line, fulfillment } : line)),
    startNewRequest,
    refresh,
    remember,
    rememberReceipt,
  }), [personId, marketId, scopeVersion, store, state, scope, flow, checkout, edit, refresh, remember, rememberReceipt, startNewRequest]);

  return <BasketContext.Provider value={value}>{children}</BasketContext.Provider>;
}

export function useBasket(): BasketValue {
  const value = useContext(BasketContext);
  if (!value) throw new Error('useBasket outside BasketProvider');
  return value;
}
