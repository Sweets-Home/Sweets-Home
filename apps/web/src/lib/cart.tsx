'use client';

import {
  ApiError, applyCheckoutResult, createCheckoutFlow, getOrCreateCart, replaceCartLines, type BasketLine,
  type ApiClient, type CheckoutCart, type CheckoutFlow, type CheckoutHistory, type CheckoutOutcome, type CheckoutResult,
} from '@sah/contracts';
import { indexedDbCheckoutStore } from '@sah/contracts/indexeddb';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useApi } from './api';
import { sandboxMarketId } from './sandbox-config';

const store = indexedDbCheckoutStore();
type Scope = { personId: string; cart: CheckoutCart | null; error: unknown };
type CheckoutState = { client: ApiClient; outcomes: Readonly<Partial<Record<string, CheckoutOutcome>>>; history: CheckoutHistory };
type CartValue = {
  cart: CheckoutCart | null; error: unknown; flow: CheckoutFlow | null; outcomes: CheckoutState['outcomes']; history: CheckoutHistory;
  refresh: (notify?: boolean) => Promise<void>;
  edit: (edit: (lines: readonly BasketLine[]) => BasketLine[]) => Promise<void>;
  remember: (outcome: CheckoutOutcome, from?: CheckoutHistory) => void;
  rememberReceipt: (receipt: CheckoutResult, from?: CheckoutHistory) => void;
};
const emptyHistory: CheckoutHistory = {};
const emptyOutcomes: CheckoutState['outcomes'] = {};

function announceCartUpdate(personId: string, marketId: string) {
  if (typeof BroadcastChannel !== 'function') return;
  const channel = new BroadcastChannel('sah-sandbox-cart');
  channel.postMessage({ personId, marketId });
  channel.close();
}
const Context = createContext<CartValue | null>(null);

export function BasketProvider({ children }: { children: ReactNode }) {
  const { person, client, market } = useApi();
  const personId = person?.grants.some(({ role }) => role === 'customer') ? person.personId : null;
  const marketId = market?.id ?? sandboxMarketId;
  const scopeRef = useRef({ personId, marketId, client });
  scopeRef.current = { personId, marketId, client };
  const [scope, setScope] = useState<Scope | null>(null);
  const [checkout, setCheckout] = useState<CheckoutState | null>(null);
  const active = scope?.personId === personId && scope.cart?.marketId === marketId ? scope.cart : null;
  const flow = useMemo(() => personId ? createCheckoutFlow(client, store, personId) : null, [client, personId]);

  const refresh = useCallback(async (notify = false) => {
    if (!personId) return;
    try {
      const cart = await getOrCreateCart(store, personId, marketId);
      if (scopeRef.current.personId === personId && scopeRef.current.marketId === marketId) {
        setScope((current) => current?.personId === personId && current.cart?.cartId === cart.cartId
          && (current.cart.version > cart.version || current.cart.generation > cart.generation) ? current : { personId, cart, error: null });
        if (notify) announceCartUpdate(personId, marketId);
      }
    } catch (error) {
      if (scopeRef.current.personId === personId && scopeRef.current.marketId === marketId) setScope({ personId, cart: null, error });
    }
  }, [personId, marketId]);

  useEffect(() => {
    void refresh();
    if (!personId) return;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('sah-sandbox-cart') : null;
    function onFocus() { void refresh(); }
    if (channel) channel.onmessage = (event) => {
      if (event.data?.personId === personId && event.data?.marketId === marketId) onFocus();
    };
    window.addEventListener('focus', onFocus);
    return () => { window.removeEventListener('focus', onFocus); channel?.close(); };
  }, [personId, marketId, refresh]);

  async function edit(change: (lines: readonly BasketLine[]) => BasketLine[]) {
    if (!personId || !active) throw new ApiError(409, 'cart_changed');
    try {
      const updated = await replaceCartLines(store, personId, active, change(active.lines));
      if (scopeRef.current.personId === personId && scopeRef.current.marketId === marketId) setScope({ personId, cart: updated, error: null });
      announceCartUpdate(personId, marketId);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'cart_changed') await refresh();
      throw error;
    }
  }

  const recordResult = useCallback((receipt: CheckoutResult, outcome?: CheckoutOutcome, from?: CheckoutHistory) => {
    if (!personId || scopeRef.current.client !== client || scopeRef.current.marketId !== receipt.marketId) return;
    setCheckout((current) => {
      const scoped = current?.client === client ? current : null;
      const history = scoped?.history ?? emptyHistory;
      const id = receipt.clientIntentId;
      // Recheck against committed state, including a newer result queued in the same render.
      if (from && from[id] !== history[id]) return current;
      const outcomes = scoped?.outcomes ?? emptyOutcomes;
      const updated = applyCheckoutResult(history, receipt);
      if (scoped && updated === history && !outcome) return current;
      return { client, history: updated, outcomes: outcome ? { ...outcomes, [id]: outcome } : outcomes };
    });
  }, [client, personId]);

  const rememberReceipt = useCallback((receipt: CheckoutResult, from?: CheckoutHistory) => {
    recordResult(receipt, undefined, from);
  }, [recordResult]);

  const remember = useCallback((outcome: CheckoutOutcome, from?: CheckoutHistory) => {
    recordResult(outcome.result, outcome, from);
  }, [recordResult]);

  return <Context.Provider value={{
    cart: active, error: scope?.personId === personId ? scope.error : null, flow,
    outcomes: checkout?.client === client ? checkout.outcomes : emptyOutcomes,
    history: checkout?.client === client ? checkout.history : emptyHistory,
    edit, refresh, remember, rememberReceipt,
  }}>{children}</Context.Provider>;
}

export function useBasket() {
  const value = useContext(Context);
  if (!value) throw new Error('BasketProvider is required');
  return value;
}
