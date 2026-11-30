import { describe, expect, it, vi } from 'vitest';
import {
  ApiError, checkRecentDuplicate, clearCartIfVersion, createApiClient, getOrCreateCart, memoryCheckoutStore, mergeIntents,
  pollCheckoutReceipt, purchaseIntentId, purchaseState, randomId, replaceCartLines, resumePendingCheckout, revisionOf, startRepeatPurchase,
  submitCheckoutOnce, type ApiClient, type CheckoutCart, type CheckoutRequest, type Offer, type PendingCheckout,
} from '../src';
import { fixtureIntent, fixtureMixed, fixtureMixedPreview, fixtureOffer, fixtureProcessing } from '../src/fixtures';

const personId = 'buyer-1';
const marketId = 'm1';
const offer = () => fixtureOffer();
const cartLine = {
  listingId: 'l1', versionId: 'v1', makerId: 'a', makerName: 'Maker A', title: 'Brownie tray',
  unitPriceMinor: 2000, currency: 'USD', quantity: 1,
};
const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const v8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const storedDraft = ({ cartId, marketId, version, generation }: CheckoutCart) => ({ cartId, marketId, version, generation });
const intentNotFound = async () => { throw new ApiError(404, 'intent_not_found'); };
const answer = (body: CheckoutRequest) => fixtureIntent({
  clientIntentId: body.clientIntentId, marketId: body.marketId, basketDigest: body.basketDigest,
  paymentMethodRef: body.paymentMethodRef, revises: body.revises, lookup: `/v1/checkout-intents/${body.clientIntentId}`,
});

async function setupCart() {
  const store = memoryCheckoutStore();
  const empty = await getOrCreateCart(store, personId, marketId);
  const draft = await replaceCartLines(store, personId, empty, [cartLine]);
  const input = { personId, draft, paymentMethodRef: 'pm_fake_visa', offers: [offer()] };
  const pending = () => store.transaction(personId, (tx) => tx.getPending());
  return { store, draft, input, pending };
}

describe('cart and purchase identity', () => {
  it('claims one cart atomically for fresh views and distinguishes its buyer, market, ID, version and generation', async () => {
    const store = memoryCheckoutStore();
    const [first, second] = await Promise.all([
      getOrCreateCart(store, personId, marketId), getOrCreateCart(store, personId, marketId),
    ]);
    expect(second).toEqual(first);
    const id = purchaseIntentId(personId, first);
    expect(id).toMatch(v8);
    expect(purchaseIntentId(personId, second)).toBe(id);
    expect(new Set([
      id,
      purchaseIntentId(personId, { ...first, cartId: randomId() }),
      purchaseIntentId(personId, { ...first, marketId: 'm2' }),
      purchaseIntentId(personId, { ...first, version: first.version + 1 }),
      purchaseIntentId(personId, { ...first, generation: first.generation + 1 }),
      purchaseIntentId('buyer-2', first),
    ]).size).toBe(6);
    expect(await getOrCreateCart(store, 'buyer-2', marketId)).not.toEqual(first);
    expect(await getOrCreateCart(store, personId, 'm2')).not.toEqual(first);
  });

  it('uses secure random bytes where randomUUID is unavailable and errors without either API', () => {
    const rng = globalThis.crypto;
    try {
      vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => rng.getRandomValues(bytes) });
      expect(randomId()).toMatch(v4);
      vi.stubGlobal('crypto', undefined);
      expect(() => randomId()).toThrow('secure_random_unavailable');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('only clears an acknowledged cart version and refuses an edit from a stale screen', async () => {
    const { store, draft } = await setupCart();
    const newer = await replaceCartLines(store, personId, draft, [{ ...cartLine, quantity: 2 }]);
    expect(newer.version).toBe(draft.version + 1);
    expect(await clearCartIfVersion(store, personId, draft)).toBe(false);
    await expect(replaceCartLines(store, personId, draft, [])).rejects.toMatchObject({ code: 'cart_changed' });
    expect((await getOrCreateCart(store, personId, marketId)).lines).toEqual(newer.lines);
    expect(await clearCartIfVersion(store, personId, newer)).toBe(true);
    expect(await getOrCreateCart(store, personId, marketId)).toMatchObject({ version: newer.version + 1, lines: [] });
  });
});

describe('checkout recovery', () => {
  it('saves the original key, cart, digest and offer references before a lost response and then only looks up', async () => {
    const { store, draft, input, pending } = await setupCart();
    let committed: ReturnType<typeof answer>;
    const checkout = vi.fn(async (body: CheckoutRequest) => {
      expect(await pending()).toMatchObject({ key: 'key-1', body, draft: storedDraft(draft) });
      committed = answer(body);
      throw new ApiError(0, 'network_error');
    });
    const client = { checkout, intent: vi.fn(async () => committed) };
    await expect(submitCheckoutOnce(client, store, input, () => 'key-1')).rejects.toMatchObject({ code: 'network_error' });
    expect(await purchaseState(store, personId, draft)).toBe('pending');
    const recovered = await resumePendingCheckout(client, store, personId);
    expect(recovered).toMatchObject({ result: { clientIntentId: purchaseIntentId(personId, draft) }, draft: storedDraft(draft), disposition: 'own' });
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(checkout.mock.calls[0][0]).toMatchObject({
      basketDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      offers: [{ offerId: offer().offerId, digest: offer().digest }],
    });
    expect(checkout.mock.calls[0][0]).not.toHaveProperty('repeatOf');
    expect(await pending()).toBeNull();
    expect(await purchaseState(store, personId, draft)).toBe('sent');
  });

  it('polls an initial recovery receipt whose authoritative GET omitted the lookup, without a second POST', async () => {
    const { store, draft, input, pending } = await setupCart();
    const clientIntentId = purchaseIntentId(personId, draft);
    const lookup = `/v1/checkout-intents/${clientIntentId}`;
    let submitted: CheckoutRequest;
    let lookups = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, options) => {
      if (options?.method === 'POST') {
        submitted = JSON.parse(options.body as string);
        throw new TypeError('checkout reply lost');
      }
      const { lookup: _lookup, ...view } = answer(submitted);
      lookups++;
      const result = lookups === 1
        ? { ...view, status: 'processing', orders: [], pendingMakers: ['a'] }
        : view;
      return new Response(JSON.stringify(result), { status: 200 });
    });
    const client = createApiClient({ baseUrl: 'https://api.test', getToken: () => 'token', fetchImpl });

    await expect(submitCheckoutOnce(client, store, input, () => 'original-key')).rejects.toMatchObject({ code: 'network_error' });
    expect(await resumePendingCheckout(client, store, personId)).toMatchObject({
      disposition: 'own', result: { clientIntentId, status: 'processing' },
    });
    expect(await pending()).toBeNull();

    const cached = await submitCheckoutOnce(client, store, input);
    expect(cached).toMatchObject({ alreadySent: true, result: { status: 'processing' } });
    const terminal = await pollCheckoutReceipt(client, cached.result);
    expect(cached.result.lookup).toBe(lookup);
    expect(terminal).toMatchObject({ clientIntentId, status: 'complete', orders: [{ makerId: 'a' }] });
    expect(fetchImpl.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
      ['https://api.test/v1/checkouts', 'POST'],
      [`https://api.test${lookup}`, 'GET'],
      [`https://api.test${lookup}`, 'GET'],
    ]);
  });

  it.each(['', '/health', '//other.test/intent'])('keeps an explicit invalid recovery lookup %j for the polling guard', async (lookup) => {
    const { store, draft, input } = await setupCart();
    const checkout = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    const processing = fixtureProcessing({
      clientIntentId: purchaseIntentId(personId, draft), lookup,
      basketDigest: fixtureIntent().basketDigest, orders: [], pendingMakers: ['a'], rejected: [],
    });
    const client = { checkout, intent: vi.fn(async () => processing) };
    const fetchImpl = vi.fn<typeof fetch>();
    const getToken = vi.fn(() => 'token');
    const pollClient = createApiClient({ baseUrl: 'https://api.test', getToken, fetchImpl });

    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({ code: 'network_error' });
    const recovered = await resumePendingCheckout(client, store, personId);
    expect(recovered?.result.lookup).toBe(lookup);
    await expect(pollCheckoutReceipt(pollClient, recovered!.result)).rejects.toMatchObject({ code: 'invalid_checkout_lookup' });
    expect(getToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { paymentMethodRef: 'pm_prior_card' },
    { basketDigest: 'e'.repeat(64) },
    { paymentMethodRef: 'pm_prior_card', basketDigest: 'e'.repeat(64) },
  ])('records a conflict when lost-reply lookup finds materially different terms for the same intent (%#)', async (change) => {
    const { store, draft, input, pending } = await setupCart();
    const checkout = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    const prior = fixtureIntent({ clientIntentId: purchaseIntentId(personId, draft), ...change });
    const intent = vi.fn(async () => prior);
    const client = { checkout, intent };
    const differs = [
      ...(change.paymentMethodRef ? ['payment_method'] : []),
      ...(change.basketDigest ? ['contents'] : []),
    ];
    const conflict = {
      status: 409, code: 'intent_body_changed',
      details: { clientIntentId: prior.clientIntentId, purchase: prior, differs },
    };

    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({ code: 'network_error' });
    await expect(resumePendingCheckout(client, store, personId)).rejects.toMatchObject(conflict);
    expect(await pending()).toBeNull();
    const saved = await store.transaction(personId, (tx) => tx.getResult(prior.clientIntentId));
    expect(saved).toMatchObject({ conflict });
    expect(saved).not.toHaveProperty('result');
    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject(conflict);
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('allows the server-selected default card when the attempt did not explicitly supply one', async () => {
    const { store, draft, input } = await setupCart();
    const checkout = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    const prior = fixtureIntent({ clientIntentId: purchaseIntentId(personId, draft), paymentMethodRef: 'pm_server_default' });
    const client = { checkout, intent: vi.fn(async () => prior) };

    await expect(submitCheckoutOnce(client, store, { ...input, paymentMethodRef: undefined }))
      .rejects.toMatchObject({ code: 'network_error' });
    expect(await resumePendingCheckout(client, store, personId)).toMatchObject({ result: prior, disposition: 'own' });
  });

  it('keeps recovery pending when a lookup omits the explicitly supplied payment reference', async () => {
    const { store, draft, input, pending } = await setupCart();
    const checkout = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    const prior = fixtureIntent({ clientIntentId: purchaseIntentId(personId, draft), paymentMethodRef: undefined });
    const client = { checkout, intent: vi.fn(async () => prior) };

    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({ code: 'network_error' });
    const saved = await pending();
    await expect(resumePendingCheckout(client, store, personId)).rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
    expect(await pending()).toEqual(saved);
    expect(await purchaseState(store, personId, draft)).toBe('pending');
  });

  it('resends the same body and key only when the intent lookup authoritatively reports that it never arrived', async () => {
    const { store, input } = await setupCart();
    const checkout = vi.fn<ApiClient['checkout']>()
      .mockRejectedValueOnce(new ApiError(503, 'unavailable'))
      .mockImplementationOnce(async (body) => answer(body));
    const intent = vi.fn().mockRejectedValueOnce(new ApiError(404, 'not_found')).mockImplementationOnce(intentNotFound);
    const client = { checkout, intent };
    await expect(submitCheckoutOnce(client, store, input, () => 'key-1')).rejects.toMatchObject({ status: 503 });
    await expect(resumePendingCheckout(client, store, personId)).rejects.toMatchObject({ code: 'not_found' });
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(await resumePendingCheckout(client, store, personId)).toMatchObject({ alreadySent: true, disposition: 'own' });
    expect(checkout.mock.calls[1]).toEqual(checkout.mock.calls[0]);
  });

  it.each([401, 408, 429, 502])('keeps the pending attempt when status %i leaves the outcome unknown', async (status) => {
    const { store, input, pending } = await setupCart();
    const fail = vi.fn(async () => { throw new ApiError(status, 'retry_later'); });
    await expect(submitCheckoutOnce({ checkout: fail, intent: fail }, store, input)).rejects.toMatchObject({ status });
    const original = await pending();
    expect(original).not.toBeNull();
    await expect(resumePendingCheckout({ checkout: fail, intent: fail }, store, personId)).rejects.toMatchObject({ status });
    expect(await pending()).toEqual(original);
  });

  it('coalesces equivalent previews but identifies a different card even with a known cached result', async () => {
    const { store, input } = await setupCart();
    const checkout = vi.fn(async (body: CheckoutRequest) => answer(body));
    const client = { checkout, intent: vi.fn(intentNotFound) };
    const first = await submitCheckoutOnce(client, store, input);
    const equivalent = { ...input, offers: [fixtureOffer({ offerId: 'different-preview-id' })] };
    expect(await submitCheckoutOnce(client, store, equivalent)).toMatchObject({ result: first.result, alreadySent: true });
    await expect(submitCheckoutOnce(client, store, { ...input, paymentMethodRef: 'pm_other' })).rejects.toMatchObject({
      code: 'intent_body_changed', details: { differs: ['payment_method'], clientIntentId: first.result.clientIntentId, purchase: first.result },
    });
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('prevents a second card from using a pending cart while a second view with equivalent terms can recover it', async () => {
    const { store, input } = await setupCart();
    let release = () => {};
    let entered = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const posted = new Promise<void>((resolve) => { entered = resolve; });
    let committed: ReturnType<typeof answer>;
    const checkout = vi.fn(async (body: CheckoutRequest) => {
      committed = answer(body);
      entered();
      await held;
      return committed;
    });
    const intent = vi.fn(async () => committed);
    const client = { checkout, intent };
    const original = submitCheckoutOnce(client, store, input);
    await posted;
    try {
      await expect(submitCheckoutOnce(client, store, { ...input, paymentMethodRef: 'pm_other' })).rejects.toMatchObject({
        code: 'intent_body_changed', details: { differs: ['payment_method'] },
      });
      expect(intent).not.toHaveBeenCalled();
      const equivalent = { ...input, offers: [fixtureOffer({ offerId: 'preview-by-second-tab' })] };
      expect(await submitCheckoutOnce(client, store, equivalent)).toMatchObject({ result: committed!, alreadySent: true });
      expect(checkout).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await original;
    }
  });

  it('separates the earlier pending cart from the current edited cart', async () => {
    const { store, draft, input } = await setupCart();
    const checkout = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    const committed = fixtureIntent({ clientIntentId: purchaseIntentId(personId, draft) });
    const client = { checkout, intent: vi.fn(async () => committed) };
    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({ code: 'network_error' });
    const next = await replaceCartLines(store, personId, draft, [{ ...cartLine, quantity: 2 }]);
    expect(await submitCheckoutOnce(client, store, { ...input, draft: next })).toMatchObject({
      result: committed, draft: storedDraft(draft), resumed: true, alreadySent: false,
    });
    expect(await purchaseState(store, personId, next)).toBe('new');
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('keeps the original malformed 409 error and does not clear a newer saved attempt', async () => {
    const { store, input, draft, pending } = await setupCart();
    const error = new ApiError(409, 'checkout_rejected', { status: 'complete' });
    const checkout = vi.fn(async (body: CheckoutRequest) => {
      const newer: PendingCheckout = {
        key: 'replacement-key', startedAt: '2026-12-07T15:01:00.000Z', draft: { ...draft, version: draft.version + 1 },
        body: { ...body, clientIntentId: 'replacement' },
      };
      await store.transaction(personId, (tx) => tx.putPending(newer));
      throw error;
    });
    await expect(submitCheckoutOnce({ checkout, intent: intentNotFound }, store, input)).rejects.toBe(error);
    expect(await pending()).toMatchObject({ key: 'replacement-key' });
  });

  it('preserves all authoritative rejection details and stores the view before throwing the original error', async () => {
    const { store, input, draft, pending } = await setupCart();
    const mixed = fixtureMixed();
    const rejected = fixtureIntent({
      clientIntentId: purchaseIntentId(personId, draft), basketDigest: mixed.basketDigest, orders: [],
      rejected: [{ makerId: 'a', code: 'insufficient_stock' }, ...mixed.rejected],
    });
    const error = new ApiError(409, 'checkout_rejected', { ...rejected, code: 'checkout_rejected' });
    const checkout = vi.fn(async () => { throw error; });
    const client = { checkout, intent: intentNotFound };
    const submitted = { ...input, offers: fixtureMixedPreview().offers };
    await expect(submitCheckoutOnce(client, store, submitted)).rejects.toBe(error);
    expect(await pending()).toBeNull();
    expect((await submitCheckoutOnce(client, store, submitted)).result).toEqual(rejected);
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['purchase_in_progress', () => ({ differs: 'invalid', purchase: null })],
    ['intent_body_changed', (id: string) => ({ clientIntentId: id, differs: 'invalid' })],
    ['intent_body_changed', () => ({ clientIntentId: 'unrelated-intent', differs: ['payment_method'] })],
    ['purchase_in_progress', () => ({ purchase: fixtureIntent({ marketId: 'another-market' }), differs: ['price'] })],
    ['purchase_in_progress', () => ({ purchase: fixtureIntent({ basketDigest: 'f'.repeat(64) }), differs: ['price'] })],
  ] as const)('preserves an invalid %s response without permanently caching it (%#)', async (code, details) => {
    const { store, input, draft, pending } = await setupCart();
    const error = new ApiError(409, code, details(purchaseIntentId(personId, draft)));
    const checkout = vi.fn<ApiClient['checkout']>()
      .mockRejectedValueOnce(error)
      .mockImplementationOnce(async (body) => answer(body));
    const intent = vi.fn(intentNotFound);
    const client = { checkout, intent };

    await expect(submitCheckoutOnce(client, store, input)).rejects.toBe(error);
    expect(await pending()).toBeNull();
    expect(await purchaseState(store, personId, draft)).toBe('new');
    expect(intent).not.toHaveBeenCalled();
    expect(await submitCheckoutOnce(client, store, input)).toMatchObject({ disposition: 'own', alreadySent: false });
    expect(checkout).toHaveBeenCalledTimes(2);
  });

  it.each(['purchase_in_progress', 'intent_body_changed'])('keeps an unrelated pending attempt on a malformed %s', async (code) => {
    const { store, input, draft, pending } = await setupCart();
    const error = new ApiError(409, code, { differs: null });
    let newer: PendingCheckout | undefined;
    const checkout = vi.fn(async (body: CheckoutRequest) => {
      newer = {
        key: 'newer-key', startedAt: '2026-12-07T15:01:00.000Z',
        draft: { ...storedDraft(draft), version: draft.version + 1 },
        body: { ...body, clientIntentId: 'newer-intent' },
      };
      await store.transaction(personId, (tx) => tx.putPending(newer!));
      throw error;
    });

    await expect(submitCheckoutOnce({ checkout, intent: intentNotFound }, store, input)).rejects.toBe(error);
    expect(await pending()).toEqual(newer);
    expect(await store.transaction(personId, (tx) => tx.getResult(purchaseIntentId(personId, draft)))).toBeNull();
  });

  it('surfaces a server intent_body_changed as a conflict and attaches the authoritative view', async () => {
    const { store, input, draft, pending } = await setupCart();
    const prior = fixtureIntent({ clientIntentId: purchaseIntentId(personId, draft), paymentMethodRef: 'pm_other' });
    const checkout = vi.fn(async () => {
      throw new ApiError(409, 'intent_body_changed', { clientIntentId: prior.clientIntentId, differs: ['payment_method'] });
    });
    const intent = vi.fn(async () => prior);
    await expect(submitCheckoutOnce({ checkout, intent }, store, input)).rejects.toMatchObject({
      code: 'intent_body_changed', details: { differs: ['payment_method'], purchase: prior },
    });
    expect(intent).toHaveBeenCalledWith(prior.clientIntentId);
    expect(await pending()).toBeNull();
  });

  it('strips an unverified purchase from the first valid conflict and from its cached retry', async () => {
    const { store, input, draft } = await setupCart();
    const clientIntentId = purchaseIntentId(personId, draft);
    const details = { clientIntentId, differs: ['payment_method'], messageKey: 'errors.intent_body_changed' };
    const error = new ApiError(409, 'intent_body_changed', { ...details, purchase: fixtureIntent({ marketId: 'other' }) });
    const checkout = vi.fn(async () => { throw error; });
    const intent = vi.fn(async () => { throw new ApiError(503, 'unavailable'); });
    const client = { checkout, intent };

    for (const _attempt of [1, 2]) {
      const received = await submitCheckoutOnce(client, store, input).catch((failure: unknown) => failure);
      expect(received).toMatchObject({ status: 409, code: 'intent_body_changed', details });
      expect((received as ApiError).details).not.toHaveProperty('purchase');
    }
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(intent).toHaveBeenCalledTimes(1);
  });

  it.each([
    [201, { basketDigest: 'f'.repeat(64) }],
    [201, { paymentMethodRef: 'pm_unrelated' }],
    [409, { basketDigest: 'f'.repeat(64) }],
    [409, { paymentMethodRef: 'pm_unrelated' }],
  ] as const)('rejects a claim with different observable material on HTTP %i (%#)', async (status, patch) => {
    const { store, input, draft, pending } = await setupCart();
    const clientIntentId = fixtureIntent().clientIntentId;
    const prior = fixtureIntent({
      claimedBy: clientIntentId, ...patch,
      ...(status === 409 && { orders: [], rejected: [{ makerId: 'a', code: 'insufficient_stock' }] }),
    });
    const response = status === 409 ? { error: { code: 'checkout_rejected', ...prior } } : prior;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(response), { status }));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => null, fetchImpl });

    await expect(submitCheckoutOnce(client, store, input, () => 'held-key'))
      .rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
    expect(await pending()).toMatchObject({ key: 'held-key' });
    expect(await purchaseState(store, personId, draft)).toBe('pending');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['parent', 'maker', 'offer', 'valid'] as const)('binds a claimed revision to its parent, maker and accepted digest (%s)', async (field) => {
    const { store, input, pending } = await setupCart();
    const original = fixtureMixed();
    const revises = revisionOf(original, 'b')!;
    const replacement = original.rejected[0].offer!;
    const claimedBy = fixtureIntent().clientIntentId;
    const checkout = vi.fn(async (body: CheckoutRequest) => ({
      ...answer(body), clientIntentId: claimedBy, claimedBy, lookup: `/v1/checkout-intents/${claimedBy}`,
      orders: [{ ...fixtureIntent().orders[0], totalMinor: replacement.totalMinor, makerId: replacement.makerId }],
      revises: {
        clientIntentId: field === 'parent' ? 'another-parent' : revises.clientIntentId,
        makerId: field === 'maker' ? 'another-maker' : revises.makerId,
        offerDigest: field === 'offer' ? 'another-offer' : revises.offerDigest,
      },
    }));
    const result = submitCheckoutOnce({ checkout, intent: intentNotFound }, store, { ...input, revises, offers: [replacement] });
    if (field === 'valid') {
      await expect(result).resolves.toMatchObject({ disposition: 'claimed', result: { claimedBy, revises } });
      expect(await pending()).toBeNull();
    } else {
      await expect(result).rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
      expect(await pending()).not.toBeNull();
    }
  });

  it.each([201, 202, 409])('keeps a claimed checkout distinct from its local attempt for reply status %i', async (status) => {
    const { store, input, draft, pending } = await setupCart();
    const claimedBy = fixtureIntent().clientIntentId;
    const prior = status === 202
      ? fixtureProcessing({ claimedBy, basketDigest: fixtureIntent().basketDigest, orders: [], pendingMakers: ['a'], rejected: [] })
      : fixtureIntent({ claimedBy, ...(status === 409 && { orders: [], rejected: [{ makerId: 'a', code: 'insufficient_stock' }] }) });
    const error = new ApiError(409, 'checkout_rejected', { ...prior });
    const checkout = vi.fn(async () => { if (status === 409) throw error; return prior; });
    const client = { checkout, intent: intentNotFound };
    if (status === 409) {
      await expect(submitCheckoutOnce(client, store, input)).rejects.toBe(error);
    } else {
      expect(await submitCheckoutOnce(client, store, input)).toMatchObject({ result: prior, disposition: 'claimed', draft: storedDraft(draft) });
    }
    expect(await pending()).toBeNull();
    expect(await submitCheckoutOnce(client, store, input)).toMatchObject({ result: prior, disposition: 'claimed', alreadySent: true });
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('requires an explicit new generation to repeat a claimed purchase, and preserves a stale conflict without writes', async () => {
    const { store, input, draft, pending } = await setupCart();
    const prior = fixtureIntent();
    const error = new ApiError(409, 'purchase_in_progress', { purchase: prior, differs: ['payment_method', 'allergens'] });
    const checkout = vi.fn<(body: CheckoutRequest) => Promise<ReturnType<typeof answer>>>()
      .mockRejectedValueOnce(error)
      .mockImplementationOnce(async (body) => answer(body));
    const intent = vi.fn(intentNotFound);
    const client = { checkout, intent };
    await expect(submitCheckoutOnce(client, store, input)).rejects.toBe(error);
    expect(await pending()).toBeNull();
    expect(intent).not.toHaveBeenCalled();
    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({
      code: 'purchase_in_progress', details: { purchase: prior, differs: ['payment_method', 'allergens'] },
    });
    expect(checkout).toHaveBeenCalledTimes(1);
    const next = await startRepeatPurchase(store, personId, draft, prior.clientIntentId);
    expect(next.generation).toBe(draft.generation + 1);
    const repeated = await submitCheckoutOnce(client, store, { ...input, draft: next });
    expect(repeated.result.clientIntentId).toBe(purchaseIntentId(personId, next));
    expect(checkout.mock.calls[1][0]).toMatchObject({ repeatOf: prior.clientIntentId });
  });

  it('keeps a conflicting successor linked to the same maker revision when its digest changed', async () => {
    const { store, input } = await setupCart();
    const parent = fixtureMixed();
    const revises = revisionOf(parent, 'b')!;
    const acceptedOffer = parent.rejected[0].offer!;
    const purchase = fixtureIntent({
      clientIntentId: 'earlier-revision',
      revises: { ...revises, offerDigest: 'earlier-offer-digest' },
      basketDigest: 'f'.repeat(64),
    });
    const error = new ApiError(409, 'purchase_in_progress', { purchase, differs: ['price'] });
    const checkout = vi.fn(async () => { throw error; });
    const client = { checkout, intent: vi.fn(intentNotFound) };
    const revision = { ...input, revises, offers: [acceptedOffer] };

    await expect(submitCheckoutOnce(client, store, revision)).rejects.toBe(error);
    await expect(submitCheckoutOnce(client, store, revision)).rejects.toMatchObject({
      code: error.code, details: error.details,
    });
    expect(checkout).toHaveBeenCalledTimes(1);
  });

  it('replays the exact serialized revision body and key after a caller mutates its original data', async () => {
    const { store, input } = await setupCart();
    const original = fixtureMixed();
    const revises = revisionOf(original, 'b')!;
    const acceptedOffer = original.rejected[0].offer!;
    const expectedDigest = acceptedOffer.digest;
    const serialized: { body: string; key?: string }[] = [];
    const checkout = vi.fn<ApiClient['checkout']>(async (body, options) => {
      serialized.push({ body: JSON.stringify(body), key: options?.idempotencyKey });
      if (serialized.length === 1) throw new ApiError(0, 'network_error');
      return answer(body);
    });
    const intent = vi.fn(intentNotFound);
    const client = { checkout, intent };

    await expect(submitCheckoutOnce(client, store, { ...input, revises, offers: [acceptedOffer] }, () => 'first-key'))
      .rejects.toMatchObject({ code: 'network_error' });
    revises.offerDigest = 'mutated-revision-digest';
    revises.clientIntentId = 'mutated-parent';
    acceptedOffer.digest = 'mutated-offer-digest';
    acceptedOffer.offerId = 'mutated-offer-id';

    const recovered = await resumePendingCheckout(client, store, personId);
    expect(intent).toHaveBeenCalledWith(recovered?.result.clientIntentId);
    expect(serialized).toHaveLength(2);
    expect(serialized[1]).toEqual(serialized[0]);
    expect(serialized[1].key).toBe('first-key');
    expect(JSON.parse(serialized[1].body)).toMatchObject({
      revises: { clientIntentId: original.clientIntentId, makerId: 'b', offerDigest: expectedDigest },
      offers: [{ digest: expectedDigest }],
    });
  });

  it('sends only the reviewed maker revision and keeps revisions separate by parent, maker and term digest', async () => {
    const { store, input, draft } = await setupCart();
    const original = fixtureMixed();
    const revises = revisionOf(original, 'b')!;
    const replacement = original.rejected[0].offer!;
    const checkout = vi.fn(async (body: CheckoutRequest) => answer(body));
    const client = { checkout, intent: intentNotFound };
    const submitted = await submitCheckoutOnce(client, store, { ...input, offers: [replacement], revises });
    expect(submitted.result.clientIntentId).toBe(purchaseIntentId(personId, draft, revises));
    expect(checkout.mock.calls[0][0]).toMatchObject({
      revises: { clientIntentId: original.clientIntentId, makerId: 'b', offerDigest: replacement.digest },
      offers: [{ offerId: replacement.offerId, digest: replacement.digest }],
    });
    expect(purchaseIntentId(personId, draft, { ...revises, offerDigest: 'next-digest' })).not.toBe(submitted.result.clientIntentId);
    await expect(submitCheckoutOnce(client, store, { ...input, offers: [replacement, offer()], revises })).rejects.toMatchObject({
      code: 'invalid_checkout_revision',
    });
    expect(checkout).toHaveBeenCalledTimes(1);
  });
});

describe('recent duplicates and revisions', () => {
  it('uses the canonical 64-character digest for 200 lines and does not mistake outages for no match', async () => {
    const base = offer();
    const large: Offer = {
      ...base, lines: Array.from({ length: 200 }, (_, n) => ({ ...base.lines[0], listingVersionId: `v-${n}` })),
    };
    const earlier = fixtureIntent({ clientIntentId: 'earlier' });
    const recentIntents = vi.fn(async () => ({
      matches: [fixtureIntent({ marketId: 'm2' }), earlier], since: earlier.createdAt, serverNow: earlier.createdAt,
    }));
    const check = (offers: Offer[]) => checkRecentDuplicate({ recentIntents }, offers, 'own', marketId);
    expect(await check([large])).toEqual({ state: 'match', earlier });
    expect(recentIntents).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
    await check([{ ...large, lines: [...large.lines].reverse() }]);
    expect(recentIntents.mock.calls[1]).toEqual(recentIntents.mock.calls[0]);
    recentIntents.mockRejectedValueOnce(new ApiError(503, 'unavailable'));
    expect(await check([large])).toEqual({ state: 'unavailable' });
  });

  it('preserves a charged admitted maker and registration rejections while applying a linked maker revision', () => {
    const mixed = fixtureMixed();
    const duplicateA = { makerId: 'a', code: 'duplicate_maker', offerId: 'second-offer-a' };
    const duplicateB = { makerId: 'b', code: 'duplicate_maker', offerId: 'second-offer-b' };
    const original = fixtureIntent({
      ...mixed,
      orders: [{ ...mixed.orders[0], currentStatus: 'confirmed', chargedMinor: 2120 }],
      rejected: [duplicateA, duplicateB, ...mixed.rejected],
    });
    const revises = {
      clientIntentId: original.clientIntentId, makerId: 'b', offerDigest: mixed.rejected[0].offer!.digest,
    };
    const successor = fixtureIntent({
      clientIntentId: 'revision-b', revises,
      orders: [{ ...mixed.orders[0], makerId: 'b', sellerOrderId: 'order-b', totalMinor: 1590 }],
    });

    const merged = mergeIntents([original, successor]);
    expect(merged.orders).toEqual([...original.orders, ...successor.orders]);
    expect(merged.rejected).toEqual([duplicateA, duplicateB]);
    expect(revisionOf(original, 'b')).toEqual(revises);
  });

  it('applies only linked revisions in ancestry order, keeping unrelated and claimed purchases out', () => {
    const parent = fixtureMixed();
    const first = fixtureIntent({
      clientIntentId: 'revision-first', revises: revisionOf(parent, 'b')!, orders: [],
      rejected: [{ ...parent.rejected[0], code: 'offer_expired', offer: fixtureOffer({ ...parent.rejected[0].offer!, digest: 'new' }) }],
    });
    const second = fixtureIntent({
      clientIntentId: 'revision-second', revises: revisionOf(first, 'b')!,
      orders: [{ ...parent.orders[0], makerId: 'b', sellerOrderId: 'order-b' }],
    });
    const unrelated = fixtureIntent({ clientIntentId: 'unrelated', orders: [{ ...parent.orders[0], makerId: 'c' }] });
    const claimed = fixtureIntent({
      clientIntentId: 'claimed', claimedBy: 'claimed', revises: second.revises,
      orders: [{ ...second.orders[0], sellerOrderId: 'must-not-replace-order-b' }],
    });
    expect(mergeIntents([parent, second, unrelated, first, claimed])).toMatchObject({
      clientIntentId: parent.clientIntentId, orders: [{ makerId: 'a' }, { makerId: 'b', sellerOrderId: 'order-b' }], rejected: [],
    });
  });
});
