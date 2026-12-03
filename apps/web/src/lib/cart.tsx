'use client';

import {
  ApiError, applyCheckoutResult, basketToPreview, createCheckoutFlow, getOrCreateCart, replaceCartLines, startRepeatPurchase, type BasketLine,
  type ApiClient, type CheckoutCart, type CheckoutFlow, type CheckoutHistory, type CheckoutOutcome, type CheckoutResult,
  type PendingCheckoutStore,
} from '@sah/contracts';
import { indexedDbCheckoutStore } from '@sah/contracts/indexeddb';
import { basketContentsDigest, basketDigest } from '@sah/domain';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useApi } from './api';
import { fixtureBackend, sandboxStorage } from './sandbox-backend';
import { sandboxMarketId } from './sandbox-config';

type CartIdentity = { client: ApiClient; personId: string | null; marketId: string };
type Scope = { identity: CartIdentity; cart: CheckoutCart | null; error: unknown };
type CheckoutState = { identity: CartIdentity; outcomes: Readonly<Partial<Record<string, CheckoutOutcome>>>; history: CheckoutHistory };
type CartValue = {
  cart: CheckoutCart | null; error: unknown; flow: CheckoutFlow | null; outcomes: CheckoutState['outcomes']; history: CheckoutHistory;
  scopeVersion: number;
  refresh: (notify?: boolean) => Promise<void>;
  edit: (edit: (lines: readonly BasketLine[]) => BasketLine[]) => Promise<void>;
  startNewRequest: (receipt: CheckoutResult) => Promise<void>;
  remember: (outcome: CheckoutOutcome, from?: CheckoutHistory) => void;
  rememberReceipt: (receipt: CheckoutResult, from?: CheckoutHistory) => void;
  leaveCheckoutResult: (outcome: CheckoutOutcome) => void;
  hasLeftCheckoutResult: (outcome: CheckoutOutcome) => boolean;
};
const emptyHistory: CheckoutHistory = {};
const emptyOutcomes: CheckoutState['outcomes'] = {};

function recoveryKey({ result, draft }: CheckoutOutcome) {
  return JSON.stringify([result.clientIntentId, draft.marketId, draft.cartId, draft.version, draft.generation]);
}

export function canRepeatReceipt(cart: CheckoutCart | null, receipt: CheckoutResult) {
  if (!cart?.lines.length || cart.marketId !== receipt.marketId || cart.repeatOf === receipt.clientIntentId
    || receipt.status !== 'complete' || !receipt.rejected.length || receipt.orders.length
    || receipt.pendingMakers.length || receipt.needsAttention?.length || receipt.revises || receipt.revisedBy?.length) return false;
  if (receipt.basketContentsDigest !== undefined) {
    return receipt.basketContentsDigest === basketContentsDigest(cart.lines.map((line) => ({ makerId: line.makerId, lines: [line] })));
  }
  return receipt.basketDigest === basketDigest(basketToPreview(cart.lines, cart.marketId).sellers);
}

function announceCartUpdate(channelName: string, personId: string, marketId: string) {
  if (typeof BroadcastChannel !== 'function') return;
  const channel = new BroadcastChannel(channelName);
  channel.postMessage({ personId, marketId });
  channel.close();
}
const Context = createContext<CartValue | null>(null);

export function BasketProvider({ children }: { children: ReactNode }) {
  const { person, client, market, mode, ownedMaker, marketId: configuredMarket, storage } = useApi();
  const { databaseName, cartChannel } = storage ?? sandboxStorage(fixtureBackend);
  const store = useMemo(() => indexedDbCheckoutStore({ databaseName }), [databaseName]);
  const marketId = configuredMarket ?? market?.id ?? sandboxMarketId;
  const buyer = mode === 'real' ? !!person && !ownedMaker && market?.id === marketId
    : person?.grants.some(({ role }) => role === 'customer');
  const personId = buyer && person ? person.personId : null;
  const backendScope = storage?.scope;
  const identity = useMemo(() => ({ personId, marketId, client, store, mode, backendScope }),
    [personId, marketId, client, store, mode, backendScope]);
  const scopeRef = useRef<CartIdentity | null>(identity);
  scopeRef.current = identity;
  useLayoutEffect(() => {
    scopeRef.current = identity;
    return () => { if (scopeRef.current === identity) scopeRef.current = null; };
  }, [identity]);
  const [renderScope, setRenderScope] = useState({ identity, version: 0 });
  const scopeVersion = renderScope.version + Number(renderScope.identity !== identity);
  if (renderScope.identity !== identity) setRenderScope({ identity, version: scopeVersion });
  const [scope, setScope] = useState<Scope | null>(null);
  const [checkout, setCheckout] = useState<CheckoutState | null>(null);
  const active = scope?.identity === identity ? scope.cart : null;
  const flow = useMemo(() => identity.personId ? createCheckoutFlow(identity.client, identity.store, identity.personId) : null, [identity]);
  // The layout survives route changes. This preference belongs to the current buyer view.
  const leftResults = useMemo(() => new Set<string>(), [identity]);

  function canLeaveCheckoutResult(outcome: CheckoutOutcome) {
    return personId && scopeRef.current === identity && outcome.result.marketId === marketId
      && outcome.draft.marketId === marketId && outcome.result.status !== 'processing';
  }

  function leaveCheckoutResult(outcome: CheckoutOutcome) {
    if (canLeaveCheckoutResult(outcome)) leftResults.add(recoveryKey(outcome));
  }

  function hasLeftCheckoutResult(outcome: CheckoutOutcome) {
    return Boolean(canLeaveCheckoutResult(outcome) && leftResults.has(recoveryKey(outcome)));
  }

  const refresh = useCallback(async (notify = false) => {
    if (!personId) return;
    try {
      const cart = await getOrCreateCart(store, personId, marketId);
      if (scopeRef.current === identity) {
        setScope((current) => current?.identity === identity && current.cart?.cartId === cart.cartId
          && (current.cart.version > cart.version || current.cart.generation > cart.generation) ? current : { identity, cart, error: null });
        if (notify) announceCartUpdate(cartChannel, personId, marketId);
      }
    } catch (error) {
      if (scopeRef.current === identity) setScope({ identity, cart: null, error });
    }
  }, [personId, marketId, store, identity, cartChannel]);

  useEffect(() => {
    void refresh();
    if (!personId) return;
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(cartChannel) : null;
    function onFocus() { void refresh(); }
    if (channel) channel.onmessage = (event) => {
      if (event.data?.personId === personId && event.data?.marketId === marketId) onFocus();
    };
    window.addEventListener('focus', onFocus);
    return () => { window.removeEventListener('focus', onFocus); channel?.close(); };
  }, [personId, marketId, refresh, cartChannel]);

  async function edit(change: (lines: readonly BasketLine[]) => BasketLine[]) {
    if (!personId || !active || scopeRef.current !== identity) throw new ApiError(409, 'cart_changed');
    try {
      const updated = await replaceCartLines(store, personId, active, change(active.lines));
      if (scopeRef.current === identity) setScope({ identity, cart: updated, error: null });
      announceCartUpdate(cartChannel, personId, marketId);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'cart_changed') await refresh();
      throw error;
    }
  }

  async function startNewRequest(receipt: CheckoutResult) {
    if (!personId || !active || scopeRef.current !== identity || !canRepeatReceipt(active, receipt)) {
      throw new ApiError(409, 'cart_changed');
    }
    // Check pending consent inside the transaction that verifies and advances the cart.
    const repeatStore: PendingCheckoutStore = {
      transaction: (buyerId, write) => store.transaction(buyerId, async (tx) => {
        if (await tx.getPending()) throw new ApiError(409, 'purchase_in_progress');
        if (scopeRef.current !== identity) throw new ApiError(409, 'cart_changed');
        return write(tx);
      }),
    };
    const updated = await startRepeatPurchase(repeatStore, personId, active, receipt.clientIntentId);
    if (scopeRef.current === identity) {
      setScope((current) => current?.identity === identity && current.cart?.cartId === updated.cartId
        && (current.cart.version > updated.version || current.cart.generation > updated.generation)
        ? current : { identity, cart: updated, error: null });
      announceCartUpdate(cartChannel, personId, marketId);
    }
  }

  const recordResult = useCallback((receipt: CheckoutResult, outcome?: CheckoutOutcome, from?: CheckoutHistory) => {
    if (!personId || scopeRef.current !== identity || marketId !== receipt.marketId) return;
    setCheckout((current) => {
      const scoped = current?.identity === identity ? current : null;
      const history = scoped?.history ?? emptyHistory;
      const id = receipt.clientIntentId;
      // Recheck against committed state, including a newer result queued in the same render.
      if (from && from[id] !== history[id]) return current;
      const outcomes = scoped?.outcomes ?? emptyOutcomes;
      const updated = applyCheckoutResult(history, receipt);
      if (scoped && updated === history && !outcome) return current;
      return { identity, history: updated, outcomes: outcome ? { ...outcomes, [id]: outcome } : outcomes };
    });
  }, [identity, marketId, personId]);

  const rememberReceipt = useCallback((receipt: CheckoutResult, from?: CheckoutHistory) => {
    recordResult(receipt, undefined, from);
  }, [recordResult]);

  const remember = useCallback((outcome: CheckoutOutcome, from?: CheckoutHistory) => {
    recordResult(outcome.result, outcome, from);
  }, [recordResult]);

  return <Context.Provider value={{
    cart: active, error: scope?.identity === identity ? scope.error : null, flow,
    scopeVersion,
    outcomes: checkout?.identity === identity ? checkout.outcomes : emptyOutcomes,
    history: checkout?.identity === identity ? checkout.history : emptyHistory,
    edit, refresh, startNewRequest, remember, rememberReceipt, leaveCheckoutResult, hasLeftCheckoutResult,
  }}>{children}</Context.Provider>;
}

export function useBasket() {
  const value = useContext(Context);
  if (!value) throw new Error('BasketProvider is required');
  return value;
}
