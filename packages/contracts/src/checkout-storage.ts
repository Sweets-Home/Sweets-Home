import {
  buyerStateTransaction, type BuyerState, type CheckoutCart, type PendingCheckout,
  type PendingCheckoutStore, type StoredCheckoutResult,
} from './checkout-store';

const storageName = 'sah-checkout-v1';

export interface AsyncCheckoutStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

type StoredBuyerState = {
  version: 1;
  carts: [string, CheckoutCart][];
  pending: PendingCheckout | null;
  results: [string, StoredCheckoutResult][];
};

const buyerLocks = new Map<string, Promise<unknown>>();

function readBuyerState(text: string | null): BuyerState | undefined {
  if (text === null) return undefined;
  const stored: StoredBuyerState = JSON.parse(text);
  if (stored?.version !== 1 || !Array.isArray(stored.carts) || !Array.isArray(stored.results)
    || !Object.hasOwn(stored, 'pending')) {
    throw new Error('checkout_storage_invalid');
  }
  return { carts: new Map(stored.carts), pending: stored.pending, results: new Map(stored.results) };
}

/** Implements one committed record per buyer under a process-wide mutex shared by adapter instances. */
export function asyncStorageCheckoutStore(storage: AsyncCheckoutStorage, namespace = storageName): PendingCheckoutStore {
  return {
    transaction(personId, work) {
      const key = `${namespace}:buyer:${encodeURIComponent(personId)}`;
      const previous = buyerLocks.get(key) ?? Promise.resolve();
      const operation = previous.then(async () => {
        const stored = readBuyerState(await storage.getItem(key));
        const { transaction, state, changed } = buyerStateTransaction(stored);
        const value = await work(transaction);
        if (changed()) {
          const record: StoredBuyerState = {
            version: 1, carts: [...state.carts], pending: state.pending, results: [...state.results],
          };
          await storage.setItem(key, JSON.stringify(record));
        }
        return value;
      });
      const completed = operation.catch(() => undefined);
      buyerLocks.set(key, completed);
      void completed.then(() => {
        if (buyerLocks.get(key) === completed) buyerLocks.delete(key);
      });
      return operation;
    },
  };
}
