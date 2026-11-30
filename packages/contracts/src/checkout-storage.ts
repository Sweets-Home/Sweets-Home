import { buyerStateTransaction, type PendingCheckoutStore } from './checkout-store';
import { readBuyerState, writeBuyerState } from './checkout-storage-validation';

const storageName = 'sah-checkout-v1';

export interface AsyncCheckoutStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const buyerLocks = new Map<string, Promise<unknown>>();

/** Implements one committed record per buyer under a process-wide mutex shared by adapter instances. */
export function asyncStorageCheckoutStore(storage: AsyncCheckoutStorage, namespace = storageName): PendingCheckoutStore {
  return {
    transaction(personId, work) {
      const key = `${namespace}:buyer:${encodeURIComponent(personId)}`;
      const previous = buyerLocks.get(key) ?? Promise.resolve();
      const operation = previous.then(async () => {
        const stored = readBuyerState(personId, await storage.getItem(key));
        const { transaction, state, changed } = buyerStateTransaction(stored);
        const value = await work(transaction);
        if (changed()) await storage.setItem(key, writeBuyerState(personId, state));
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
