import { describe, expect, it, vi } from 'vitest';
import {
  asyncStorageCheckoutStore, createApiClient, createCheckoutFlow, fixtureIntent, fixtureOffer, fixturePreview, getOrCreateCart, memoryCheckoutStore,
  offersToCheckout, purchaseIntentId, replaceCartLines, resumePendingCheckout, startNewBasket, submitCheckoutOnce, ApiError,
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
  it('persists the pickup locality in the existing AsyncStorage record and uses it after reload', async () => {
    const { disk, makeClient } = persistence();
    const store = asyncStorageCheckoutStore(makeClient());
    const empty = await getOrCreateCart(store, buyer, market);
    const saved = await replaceCartLines(store, buyer, empty, [{ ...line, pickupLocality: 'Perry Hall, MD' }]);
    const [[, text]] = disk;
    expect(JSON.parse(text)).toMatchObject({ version: 1, carts: [[market, saved]] });

    const reopened = asyncStorageCheckoutStore(makeClient());
    expect(await getOrCreateCart(reopened, buyer, market)).toEqual(saved);
    const quote = fixturePreview();
    quote.offers[0].pickup.locality = 'Nottingham, MD';
    const checkout = vi.fn();
    const flow = createCheckoutFlow({
      preview: async () => quote,
      recentIntents: async () => ({ matches: [], since: '', serverNow: '' }),
      checkout, intent: checkout, checkoutReceipt: checkout,
    }, reopened, buyer);
    flow.setSelection(saved, 'pm_fake_visa');
    expect(await flow.prepareCheckout()).toMatchObject({
      step: 'review', differences: [{ makerId: 'a', changes: [{
        kind: 'pickup', before: { locality: 'Perry Hall, MD' }, after: { locality: 'Nottingham, MD' },
      }] }],
    });
    expect(checkout).not.toHaveBeenCalled();
  });

  it.each([null, false, '', ' \n ', { locality: 'Perry Hall, MD' }])(
    'fails closed and preserves the record on malformed stored pickup locality %j',
    async (pickupLocality) => {
      const { disk, makeClient } = persistence();
      const storage = makeClient();
      const store = asyncStorageCheckoutStore(storage);
      const empty = await getOrCreateCart(store, buyer, market);
      const legacy = await replaceCartLines(store, buyer, empty, [line]);
      const [[key, serialized]] = disk;
      const stored = JSON.parse(serialized);
      stored.carts[0][1].lines[0].pickupLocality = pickupLocality;
      const invalid = JSON.stringify(stored);
      disk.set(key, invalid);
      const network = vi.fn();
      const flow = createCheckoutFlow({
        preview: network, recentIntents: network, checkout: network, intent: network, checkoutReceipt: network,
      }, store, buyer);
      flow.setSelection(legacy, 'pm_fake_visa');
      await expect(flow.prepareCheckout()).rejects.toMatchObject({ code: 'checkout_storage_invalid' });
      expect(network).not.toHaveBeenCalled();
      expect(disk.get(key)).toBe(invalid);
    },
  );

  it('rejects a new cart write with an explicitly undefined pickup locality', async () => {
    const { makeClient } = persistence();
    const store = asyncStorageCheckoutStore(makeClient());
    const cart = await getOrCreateCart(store, buyer, market);
    await expect(replaceCartLines(store, buyer, cart, [{ ...line, pickupLocality: undefined }]))
      .rejects.toMatchObject({ code: 'checkout_storage_invalid' });
    expect(await getOrCreateCart(store, buyer, market)).toEqual(cart);
  });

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

  it.each([
    ['below the length minimum', 'x'],
    ['above the length maximum', 'x'.repeat(201)],
    ['a comma', 'valid-size,comma'],
    ['leading space', ' padded-key'],
    ['trailing tab', 'padded-key\t'],
    ['trailing newline', 'otherwise-valid\n'],
    ['an embedded line break', 'prior\nkey'],
    ['a null byte', 'prior\u0000key'],
    ['a DEL character', 'prior\u007fkey'],
    ['a non-byte character', 'prior\u0100key'],
  ])('preserves a saved key with %s without token reads, fetches or writes', async (_kind, invalidKey) => {
    const { makeClient, disk } = persistence();
    const storage = makeClient();
    const write = vi.spyOn(storage, 'setItem');
    const store = asyncStorageCheckoutStore(storage);
    const empty = await getOrCreateCart(store, buyer, market);
    const draft = await replaceCartLines(store, buyer, empty, [line]);
    const body = offersToCheckout([fixtureOffer()], market, purchaseIntentId(buyer, draft), 'pm_fake_visa');
    const attempt = { key: 'valid-key', startedAt: new Date().toISOString(), draft: {
      cartId: draft.cartId, marketId: draft.marketId, version: draft.version, generation: draft.generation,
    }, body };
    await store.transaction(buyer, (tx) => tx.putPending(attempt));
    const [[storageKey, original]] = disk;
    const stored = JSON.parse(original);
    stored.pending.key = invalidKey;
    const corrupted = JSON.stringify(stored);
    disk.set(storageKey, corrupted);
    write.mockClear();

    const getToken = vi.fn(() => 'synthetic-token');
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => init?.method === 'GET'
      ? Response.json({ error: { code: 'intent_not_found' } }, { status: 404 })
      : Response.json({ error: { code: 'idempotency_key_required' } }, { status: 422 }));
    const client = createApiClient({ baseUrl: 'https://api.test', getToken, fetchImpl });
    const failure: unknown = await resumePendingCheckout(client, store, buyer).catch((error: unknown) => error);
    expect({
      code: failure instanceof ApiError ? failure.code : undefined,
      methods: fetchImpl.mock.calls.map(([, init]) => init?.method),
      tokenReads: getToken.mock.calls.length,
      writes: write.mock.calls.length,
      recordPreserved: disk.get(storageKey) === corrupted,
    }).toEqual({
      code: 'checkout_storage_invalid', methods: [], tokenReads: 0, writes: 0, recordPreserved: true,
    });
  });

  it.each([
    ['eight characters on the same draft', 'Ab c_!?9', false],
    ['two hundred characters on an older draft', 'Z'.repeat(200), true],
    ['an interior tab', 'Ab\tc_!?9', false],
  ] as const)('replays the exact original key and body for %s', async (_variant, key, moveCart) => {
    const { makeClient } = persistence();
    const store = asyncStorageCheckoutStore(makeClient());
    const empty = await getOrCreateCart(store, buyer, market);
    const draft = await replaceCartLines(store, buyer, empty, [line]);
    const posts: { key: string | null; body: BodyInit | null | undefined }[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method === 'GET') return Response.json({ error: { code: 'intent_not_found' } }, { status: 404 });
      posts.push({ key: new Headers(init?.headers).get('idempotency-key'), body: init?.body });
      if (posts.length === 1) throw new TypeError('lost reply');
      const sent = JSON.parse(init?.body as string) as CheckoutRequest;
      return Response.json(fixtureIntent({
        clientIntentId: sent.clientIntentId, basketDigest: sent.basketDigest, paymentMethodRef: sent.paymentMethodRef,
      }));
    });
    const client = createApiClient({ baseUrl: 'https://api.test', getToken: () => null, fetchImpl });
    await expect(submitCheckoutOnce(client, store, {
      personId: buyer, draft, offers: [fixtureOffer()], paymentMethodRef: 'pm_fake_visa',
    }, () => key)).rejects.toMatchObject({ code: 'network_error' });
    const current = moveCart ? await startNewBasket(store, buyer, draft) : draft;
    const resumed = await resumePendingCheckout(client, asyncStorageCheckoutStore(makeClient()), buyer);
    expect(resumed?.result.clientIntentId).toBe(purchaseIntentId(buyer, draft));
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(posts[0].key).toBe(key);
    expect(await getOrCreateCart(store, buyer, market)).toEqual(current);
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
