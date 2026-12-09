import { ApiError, type CheckoutRequest } from './client';
import { purchaseIntentId, randomId, type PurchaseDraft } from './ids';
import type { CheckoutResult, CheckoutRevision } from './schemas';

export interface CartLine {
  listingId: string;
  versionId: string;
  makerId: string;
  makerName: string;
  title: string;
  unitPriceMinor: number;
  currency: string;
  quantity: number;
  /** Public pickup locality shown when this listing was first added. Absent on older carts. */
  pickupLocality?: string;
  fulfillment?: import('./schemas').FulfillmentInput;
}

export interface CheckoutCart extends PurchaseDraft {
  lines: readonly CartLine[];
  repeatOf?: string;
}

export interface PendingCheckout {
  key: string;
  body: CheckoutRequest;
  draft: PurchaseDraft;
  startedAt: string;
  expectedBasketContentsDigest?: string;
}

export type StoredCheckoutResult = { attempt: PendingCheckout } & (
  | { result: CheckoutResult }
  | { conflict: { status: number; code: string; details: Record<string, unknown> } }
);

export interface CheckoutStoreTransaction {
  getCart(marketId: string): Promise<CheckoutCart | null>;
  putCart(cart: CheckoutCart): Promise<void>;
  getPending(): Promise<PendingCheckout | null>;
  putPending(pending: PendingCheckout | null): Promise<void>;
  getResult(clientIntentId: string): Promise<StoredCheckoutResult | null>;
  putResult(receipt: StoredCheckoutResult): Promise<void>;
}

export interface PendingCheckoutStore {
  /**
   * Read and write one buyer's state atomically. Web uses an IndexedDB read-write transaction;
   * mobile serializes its persisted state behind one mutex. The callback performs storage I/O only.
   */
  transaction<T>(personId: string, work: (tx: CheckoutStoreTransaction) => Promise<T>): Promise<T>;
}

export interface BuyerState {
  carts: Map<string, CheckoutCart>;
  pending: PendingCheckout | null;
  results: Map<string, StoredCheckoutResult>;
}

function copy<T>(value: T): T {
  if (Array.isArray(value)) return value.map(copy) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copy(child)])) as T;
  }
  return value;
}

/** Record access for memory and AsyncStorage. Reads and writes are detached like IndexedDB. */
export function buyerStateTransaction(prior?: BuyerState) {
  const state: BuyerState = {
    carts: new Map(prior?.carts),
    pending: prior?.pending ?? null,
    results: new Map(prior?.results),
  };
  let changed = false;
  const transaction: CheckoutStoreTransaction = {
    getCart: async (id) => copy(state.carts.get(id) ?? null),
    putCart: async (cart) => { state.carts.set(cart.marketId, copy(cart)); changed = true; },
    getPending: async () => copy(state.pending),
    putPending: async (pending) => { state.pending = copy(pending); changed = true; },
    getResult: async (id) => copy(state.results.get(id) ?? null),
    putResult: async (receipt) => { state.results.set(receipt.attempt.body.clientIntentId, copy(receipt)); changed = true; },
  };
  return { state, transaction, changed: () => changed };
}

/** Transactional in-memory adapter for tests and fixtures. */
export function memoryCheckoutStore(): PendingCheckoutStore {
  const buyers = new Map<string, BuyerState>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    transaction(personId, work) {
      const run = chain.then(async () => {
        const { transaction, state } = buyerStateTransaction(buyers.get(personId));
        const result = await work(transaction);
        buyers.set(personId, state);
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}

function emptyCart(marketId: string): CheckoutCart {
  return { cartId: randomId(), marketId, version: 1, generation: 1, lines: [] };
}

export function getOrCreateCart(store: PendingCheckoutStore, personId: string, marketId: string): Promise<CheckoutCart> {
  return store.transaction(personId, async (tx) => {
    const stored = await tx.getCart(marketId);
    if (stored) return stored;
    const cart = emptyCart(marketId);
    await tx.putCart(cart);
    return cart;
  });
}

export const currentDraft = getOrCreateCart;

export function matchesDraft(cart: PurchaseDraft | null, draft: PurchaseDraft): cart is PurchaseDraft {
  return cart !== null
    && cart.cartId === draft.cartId
    && cart.marketId === draft.marketId
    && cart.version === draft.version
    && cart.generation === draft.generation;
}

export async function requireCurrentCart(tx: CheckoutStoreTransaction, draft: PurchaseDraft): Promise<CheckoutCart> {
  const cart = await tx.getCart(draft.marketId);
  if (!matchesDraft(cart, draft)) throw new ApiError(409, 'cart_changed');
  return cart;
}

function editedCart(cart: CheckoutCart, lines: readonly CartLine[]): CheckoutCart {
  const { cartId, marketId, version, generation } = cart;
  return { cartId, marketId, version: version + 1, generation, lines: lines.map((line) => ({ ...line })) };
}

export function replaceCartLines(
  store: PendingCheckoutStore, personId: string, draft: PurchaseDraft, lines: readonly CartLine[],
): Promise<CheckoutCart> {
  return store.transaction(personId, async (tx) => {
    const cart = await requireCurrentCart(tx, draft);
    const next = editedCart(cart, lines);
    await tx.putCart(next);
    return next;
  });
}

export function clearCartIfVersion(store: PendingCheckoutStore, personId: string, draft: PurchaseDraft): Promise<boolean> {
  return store.transaction(personId, async (tx) => {
    const cart = await tx.getCart(draft.marketId);
    if (!matchesDraft(cart, draft)) return false;
    await tx.putCart(editedCart(cart, []));
    return true;
  });
}

/** Call after the buyer chooses to send again. A cross-device repeat links the purchase they chose to repeat. */
export function startRepeatPurchase(
  store: PendingCheckoutStore, personId: string, draft: PurchaseDraft, repeatOf?: string,
): Promise<CheckoutCart> {
  return store.transaction(personId, async (tx) => {
    const cart = await requireCurrentCart(tx, draft);
    const next = { ...cart, generation: cart.generation + 1, repeatOf };
    await tx.putCart(next);
    return next;
  });
}

export function startNewBasket(store: PendingCheckoutStore, personId: string, draft: PurchaseDraft): Promise<CheckoutCart> {
  return store.transaction(personId, async (tx) => {
    await requireCurrentCart(tx, draft);
    const next = emptyCart(draft.marketId);
    await tx.putCart(next);
    return next;
  });
}

export function purchaseState(
  store: PendingCheckoutStore, personId: string, draft: PurchaseDraft, revises?: CheckoutRevision,
): Promise<'new' | 'pending' | 'sent'> {
  return store.transaction(personId, async (tx) => {
    if (await tx.getPending()) return 'pending';
    return await tx.getResult(purchaseIntentId(personId, draft, revises)) ? 'sent' : 'new';
  });
}
