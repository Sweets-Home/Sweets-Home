import type { PendingCheckoutStore } from './checkout-store';
import { checkedCart, checkedPending, checkedReceipt, invalidCheckoutStorage } from './checkout-storage-validation';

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
      async function getCart(marketId: string) {
        const stored: unknown = await requestResult(store.get([personId, 'cart', marketId]));
        return stored === undefined ? null : checkedCart(marketId, stored);
      }

      try {
        const value = await work({
          getCart,
          putCart: async (cart) => { await requestResult(store.put(checkedCart(cart.marketId, cart), [personId, 'cart', cart.marketId])); },
          getPending: async () => {
            const stored: unknown = await requestResult(store.get([personId, 'pending']));
            if (stored === undefined) return null;
            const attempt = checkedPending(personId, stored);
            if (!await getCart(attempt.draft.marketId)) invalidCheckoutStorage();
            return attempt;
          },
          putPending: async (attempt) => {
            const key = [personId, 'pending'];
            if (attempt) {
              const checked = checkedPending(personId, attempt);
              if (!await getCart(checked.draft.marketId)) invalidCheckoutStorage();
              await requestResult(store.put(checked, key));
            } else await requestResult(store.delete(key));
          },
          getResult: async (intentId) => {
            const stored: unknown = await requestResult(store.get([personId, 'result', intentId]));
            return stored === undefined ? null : checkedReceipt(personId, intentId, stored);
          },
          putResult: async (receipt) => {
            const intentId = receipt.attempt.body.clientIntentId;
            await requestResult(store.put(checkedReceipt(personId, intentId, receipt), [personId, 'result', intentId]));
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
