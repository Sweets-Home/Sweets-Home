import type {
  CheckoutCart, PendingCheckout, PendingCheckoutStore, StoredCheckoutResult,
} from './checkout-store';

const storageName = 'sah-checkout-v1';
const objectStoreName = 'checkout';

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export interface IndexedDbCheckoutOptions {
  databaseName?: string;
  factory?: IDBFactory;
}

export interface IndexedDbCheckoutStore extends PendingCheckoutStore {
  close(): Promise<void>;
}

/** A single read-write transaction covers the saved cart, pending attempt and result across browser tabs. */
export function indexedDbCheckoutStore(options: IndexedDbCheckoutOptions = {}): IndexedDbCheckoutStore {
  let opening: Promise<IDBDatabase> | undefined;

  function database(): Promise<IDBDatabase> {
    if (opening) return opening;
    const factory = options.factory ?? globalThis.indexedDB;
    if (!factory) throw new Error('checkout_indexeddb_unavailable');
    const request = factory.open(options.databaseName ?? storageName, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(objectStoreName); };
    const pending = requestResult(request).then((db) => {
      db.onversionchange = () => {
        db.close();
        if (opening === pending) opening = undefined;
      };
      return db;
    });
    opening = pending;
    void pending.catch(() => { if (opening === pending) opening = undefined; });
    return pending;
  }

  return {
    async transaction(personId, work) {
      const db = await database();
      const transaction = db.transaction(objectStoreName, 'readwrite');
      const store = transaction.objectStore(objectStoreName);
      const completed = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error('checkout_storage_aborted'));
      });
      // A request error can abort before the work callback finishes unwinding.
      void completed.catch(() => undefined);
      async function read<T>(key: string[]): Promise<T | null> {
        return (await requestResult(store.get(key)) as T | undefined) ?? null;
      }

      try {
        const value = await work({
          getCart: (marketId) => read<CheckoutCart>([personId, 'cart', marketId]),
          putCart: async (cart) => { await requestResult(store.put(cart, [personId, 'cart', cart.marketId])); },
          getPending: () => read<PendingCheckout>([personId, 'pending']),
          putPending: async (attempt) => {
            const key = [personId, 'pending'];
            if (attempt) await requestResult(store.put(attempt, key));
            else await requestResult(store.delete(key));
          },
          getResult: (intentId) => read<StoredCheckoutResult>([personId, 'result', intentId]),
          putResult: async (receipt) => {
            await requestResult(store.put(receipt, [personId, 'result', receipt.attempt.body.clientIntentId]));
          },
        });
        await completed;
        return value;
      } catch (error) {
        try { transaction.abort(); } catch { /* An IndexedDB request may have already aborted the transaction. */ }
        await completed.catch(() => undefined);
        throw error;
      }
    },
    async close() {
      const current = opening;
      opening = undefined;
      (await current)?.close();
    },
  };
}
