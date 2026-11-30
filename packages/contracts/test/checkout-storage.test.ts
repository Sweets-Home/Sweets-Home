import { describe, expect, it, vi } from 'vitest';
import {
  asyncStorageCheckoutStore, fixtureIntent, fixtureOffer, getOrCreateCart, memoryCheckoutStore,
  purchaseIntentId, replaceCartLines, resumePendingCheckout, startNewBasket, submitCheckoutOnce, ApiError,
  type CheckoutRequest, type CartLine,
} from '../src';

const buyer = 'buyer-1';
const market = 'm1';
const line: CartLine = {
  listingId: 'l1', versionId: 'v1', makerId: 'a', makerName: 'A',
  title: 'Brownie tray', unitPriceMinor: 2000, currency: 'USD', quantity: 1,
};

function persistence() {
  const disk = new Map<string, string>();
  return {
    disk,
    makeClient: () => ({
      getItem: async (key: string) => disk.get(key) ?? null,
      setItem: async (key: string, value: string) => { disk.set(key, value); },
    }),
  };
}

describe('transactional checkout storage', () => {
  it('serializes distinct AsyncStorage adapter instances and reopens the same buyer and market cart', async () => {
    const { makeClient } = persistence();
    const one = asyncStorageCheckoutStore(makeClient());
    const two = asyncStorageCheckoutStore(makeClient());
    const [first, second] = await Promise.all([getOrCreateCart(one, buyer, market), getOrCreateCart(two, buyer, market)]);
    expect(first).toEqual(second);
    expect(await getOrCreateCart(two, 'other-buyer', market)).not.toEqual(first);
    expect(await getOrCreateCart(two, buyer, 'other-market')).not.toEqual(first);

    const saved = await replaceCartLines(one, buyer, first, [line]);
    const reopened = asyncStorageCheckoutStore(makeClient());
    expect(await getOrCreateCart(reopened, buyer, market)).toEqual(saved);
  });

  it('rolls back a failed write and rejects corrupted state without recreating the cart', async () => {
    const { makeClient, disk } = persistence();
    const store = asyncStorageCheckoutStore(makeClient());
    const before = await getOrCreateCart(store, buyer, market);
    await expect(store.transaction(buyer, async (tx) => {
      await tx.putCart({ ...before, version: before.version + 1, lines: [line] });
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect(await getOrCreateCart(store, buyer, market)).toEqual(before);
    const [key] = disk.keys();
    disk.set(key, '{"version":1,"carts":[]}');
    await expect(getOrCreateCart(store, buyer, market)).rejects.toThrow();
    expect(disk.get(key)).toBe('{"version":1,"carts":[]}');
  });

  it('recovers the same attempt after an AsyncStorage adapter is reopened', async () => {
    const { makeClient } = persistence();
    const store = asyncStorageCheckoutStore(makeClient());
    const empty = await getOrCreateCart(store, buyer, market);
    const draft = await replaceCartLines(store, buyer, empty, [line]);
    const posts: string[] = [];
    const checkout = async (body: CheckoutRequest, options?: { idempotencyKey?: string }) => {
      posts.push(JSON.stringify({ body, key: options?.idempotencyKey }));
      if (posts.length === 1) throw new ApiError(0, 'network_error');
      return fixtureIntent({
        clientIntentId: body.clientIntentId, basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef,
      });
    };
    const intent = async () => { throw new ApiError(404, 'intent_not_found'); };
    await expect(submitCheckoutOnce({ checkout, intent }, store, {
      personId: buyer, draft, offers: [fixtureOffer()], paymentMethodRef: 'pm_fake_visa',
    }, () => 'first-key')).rejects.toMatchObject({ code: 'network_error' });

    const later = await startNewBasket(store, buyer, draft);
    expect(later.cartId).not.toBe(draft.cartId);
    const reopened = asyncStorageCheckoutStore(makeClient());
    const result = await resumePendingCheckout({ checkout, intent }, reopened, buyer);
    expect(result?.result.clientIntentId).toBe(purchaseIntentId(buyer, draft));
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(await getOrCreateCart(reopened, buyer, market)).toEqual(later);
  });

  type CorruptibleRecord = {
    pending: { body: Record<string, unknown> };
    carts: [string, unknown][];
    results: [string, unknown][];
  };

  it.each([
    ['card', (record: CorruptibleRecord) => { record.pending.body.paymentMethodRef = 123; }],
    ['offers', (record: CorruptibleRecord) => { record.pending.body.offers = []; }],
    ['unrelated intent', (record: CorruptibleRecord) => { record.pending.body.clientIntentId = '00000000-0000-8000-8000-000000000011'; }],
    ['missing cart', (record: CorruptibleRecord) => { record.carts = []; }],
    ['indexed market', (record: CorruptibleRecord) => { record.carts[0][0] = 'another-market'; }],
    ['invalid saved result', (record: CorruptibleRecord) => { record.results = [['broken', { result: {} }]]; }],
  ] as const)('fails closed on a corrupt persisted %s before any lookup or replay', async (_field, corrupt) => {
    const { makeClient, disk } = persistence();
    const store = asyncStorageCheckoutStore(makeClient());
    const empty = await getOrCreateCart(store, buyer, market);
    const draft = await replaceCartLines(store, buyer, empty, [line]);
    const checkout = async () => { throw new ApiError(0, 'network_error'); };
    const lost = { checkout, intent: checkout };
    await expect(submitCheckoutOnce(lost, store, { personId: buyer, draft, offers: [fixtureOffer()], paymentMethodRef: 'pm_fake_visa' }))
      .rejects.toMatchObject({ code: 'network_error' });
    const [[key, serialized]] = disk;
    const record = JSON.parse(serialized);
    corrupt(record);
    disk.set(key, JSON.stringify(record));
    const network = vi.fn(async () => { throw new ApiError(404, 'intent_not_found'); });
    await expect(resumePendingCheckout({ checkout: network, intent: network }, asyncStorageCheckoutStore(makeClient()), buyer))
      .rejects.toMatchObject({ code: 'checkout_storage_invalid' });
    expect(network).not.toHaveBeenCalled();
    expect(disk.get(key)).toBe(JSON.stringify(record));
  });

  it('accepts a 200-line cart and rejects oversized persisted text before decoding it', async () => {
    const { makeClient, disk } = persistence();
    const store = asyncStorageCheckoutStore(makeClient());
    const first = await getOrCreateCart(store, buyer, market);
    const lines = Array.from({ length: 200 }, (_, index) => ({
      ...line, makerId: `maker-${Math.floor(index / 20)}`, listingId: `l-${index}`, versionId: `v-${index}`,
    }));
    const cart = await replaceCartLines(store, buyer, first, lines);
    expect(await getOrCreateCart(asyncStorageCheckoutStore(makeClient()), buyer, market)).toEqual(cart);
    const [[key, text]] = disk;
    disk.set(key, text + ' '.repeat(2 * 1024 * 1024));
    await expect(getOrCreateCart(store, buyer, market)).rejects.toMatchObject({ code: 'checkout_storage_invalid' });
  });

  it('isolates in-memory fixture carts from callers mutating input and returned objects', async () => {
    const store = memoryCheckoutStore();
    const first = await getOrCreateCart(store, buyer, market);
    const mutable = { ...line };
    const edited = await replaceCartLines(store, buyer, first, [mutable]);
    edited.lines[0].quantity = 4;
    mutable.quantity = 7;
    expect((await getOrCreateCart(store, buyer, market)).lines[0].quantity).toBe(1);
  });
});
