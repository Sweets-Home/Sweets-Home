import { basketContentsDigest, basketDigest } from '@sah/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  asyncStorageCheckoutStore, createApiClient, createCheckoutFlow, fixtureCrossVersionPurchaseConflict, fixtureIntent,
  fixtureOffer, getOrCreateCart, purchaseIntentId, replaceCartLines, resumePendingCheckout, submitCheckoutOnce,
} from '../src';

const buyer = 'buyer-current';
const market = 'm1';
const card = 'pm_fake_visa';
const previous = fixtureOffer();
const { preview, conflict: crossVersion } = fixtureCrossVersionPurchaseConflict();
const { purchase: earlier } = crossVersion;
const [changed] = preview.offers;

async function world() {
  const disk = new Map<string, string>();
  const open = (namespace = 'claim-probe') => asyncStorageCheckoutStore({
    getItem: async (key) => disk.get(key) ?? null,
    setItem: async (key, value) => { disk.set(key, value); },
  }, namespace);
  const store = open();
  const raw = diskFor(disk, 'claim-probe:buyer:buyer-current');
  const empty = await getOrCreateCart(store, buyer, market);
  const line = previous.lines[0];
  const cart = await replaceCartLines(store, buyer, empty, [{
    listingId: line.listingId, versionId: line.listingVersionId, makerId: previous.makerId, makerName: 'Maker A',
    title: line.title, unitPriceMinor: line.unitPriceMinor, currency: previous.currency, quantity: line.quantity,
  }]);
  const conflict = (purchase: unknown = earlier, differs: string[] = ['allergens']) =>
    Response.json({ error: { code: 'purchase_in_progress', purchase, differs } }, { status: 409 });
  const post = vi.fn(async (_body: Record<string, unknown>) => conflict());
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/v1/checkout/preview') return Response.json(preview);
    if (path === '/v1/checkout-intents/recent') return Response.json({ matches: [], since: '', serverNow: '' });
    if (path === '/v1/checkouts' && init?.method === 'POST') return post(JSON.parse(String(init.body)));
    return Response.json({ error: { code: 'intent_not_found' } }, { status: 404 });
  });
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => 'synthetic-buyer', fetchImpl: fetch });
  const mount = (currentStore = open(), draft = cart, payment = card) => {
    const flow = createCheckoutFlow(client, currentStore, buyer);
    flow.setSelection(draft, payment);
    return flow;
  };
  const input = { personId: buyer, draft: cart, paymentMethodRef: card, offers: [changed] };
  return { cart, client, conflict, fetch, input, mount, open, post, raw, store, disk };
}

function diskFor(disk: Map<string, string>, key: string) {
  return {
    read: () => JSON.parse(disk.get(key)!),
    write: (value: unknown) => disk.set(key, JSON.stringify(value)),
  };
}

function prompt<Step extends 'review' | 'purchase_in_progress', Result extends { step: string }>(value: Result, step: Step) {
  expect(value.step).toBe(step);
  return value as Extract<Result, { step: Step }>;
}

describe('cross-version purchase claim receipts', () => {
  it('checks actual reviewed offers, keeps the POST unchanged, and restores a fresh prompt after reload', async () => {
    const { cart, mount, open, post, raw } = await world();
    expect(earlier.basketDigest).not.toBe(basketDigest([changed]));
    const flow = mount();
    const review = prompt(await flow.prepareCheckout(), 'review');
    const blocked = prompt(await flow.placeRequest(review), 'purchase_in_progress');
    expect(blocked).toMatchObject({ earlier, differs: ['allergens'] });
    const request = {
      marketId: market, clientIntentId: purchaseIntentId(buyer, cart), paymentMethodRef: card,
      basketDigest: basketDigest([changed]), offers: [{ offerId: changed.offerId, digest: changed.digest }],
    };
    expect(post.mock.calls).toEqual([[request]]);
    expect(raw.read().results[0][1]).toMatchObject({
      attempt: { body: request, expectedBasketContentsDigest: earlier.basketContentsDigest },
      conflict: { status: 409, code: 'purchase_in_progress', details: { purchase: earlier } },
    });
    expect(raw.read().pending).toBeNull();
    expect(await getOrCreateCart(open(), buyer, market)).toEqual(cart);

    const reloaded = mount(open());
    expect(await reloaded.placeRequest(blocked, 'send_new_request')).toEqual({ step: 'stale' });
    const recovered = prompt(await reloaded.prepareCheckout(), 'purchase_in_progress');
    expect(await reloaded.placeRequest(recovered)).toBe(recovered);
    expect(post).toHaveBeenCalledTimes(1);
    post.mockImplementationOnce(async (body) => Response.json(fixtureIntent({
      clientIntentId: String(body.clientIntentId), basketDigest: request.basketDigest, paymentMethodRef: card,
    }), { status: 201 }));
    expect(await reloaded.placeRequest(recovered, 'send_new_request')).toMatchObject({ step: 'result', disposition: 'own' });
    expect(post.mock.calls[1][0]).toEqual({
      ...request, repeatOf: earlier.clientIntentId,
      clientIntentId: purchaseIntentId(buyer, { ...cart, generation: cart.generation + 1 }),
    });
  });

  it('requires fresh consent after the cart changes on another tab while the conflict is shown', async () => {
    const { cart, store, mount, post } = await world();
    const flow = mount();
    const blocked = prompt(await flow.placeRequest(prompt(await flow.prepareCheckout(), 'review')), 'purchase_in_progress');
    await replaceCartLines(store, buyer, cart, [{ ...cart.lines[0], quantity: 2 }]);
    expect(await flow.placeRequest(blocked, 'send_new_request')).toEqual({ step: 'stale' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('does not present a conflict that names this attempt as the earlier purchase', async () => {
    const { mount, post, conflict, raw } = await world();
    post.mockImplementationOnce(async (body) => conflict({ ...earlier, clientIntentId: String(body.clientIntentId) }));
    const flow = mount();
    await expect(flow.placeRequest(prompt(await flow.prepareCheckout(), 'review'))).rejects.toMatchObject({ code: 'purchase_in_progress' });
    expect(raw.read().results).toEqual([]);
  });

  it.each([
    ['another market', { marketId: 'other-market' }, ['allergens']],
    ['an empty canonical intent', { clientIntentId: '' }, ['allergens']],
    ['a claim alias', { claimedBy: earlier.clientIntentId }, ['allergens']],
    ['a foreign lookup', { lookup: 'https://example.test/another-purchase' }, ['allergens']],
    ['a revision as the canonical purchase', { revises: { clientIntentId: earlier.clientIntentId, makerId: previous.makerId, offerDigest: previous.digest } }, ['allergens']],
    ['different listing', { basketContentsDigest: basketContentsDigest([{ ...previous, lines: [{ ...previous.lines[0], listingId: 'l2' }] }]) }, ['allergens']],
    ['different maker', { basketContentsDigest: basketContentsDigest([{ ...previous, makerId: 'b' }]) }, ['allergens']],
    ['different quantity', { basketContentsDigest: basketContentsDigest([{ ...previous, lines: [{ ...previous.lines[0], quantity: 2 }] }]) }, ['allergens']],
    ['missing canonical metadata', { basketContentsDigest: undefined }, ['allergens']],
    ['invalid canonical metadata', { basketContentsDigest: 'A'.repeat(64) }, ['allergens']],
    ['card-only conflict', {}, ['payment_method']],
    ['different contents even with a terms difference', {}, ['contents', 'terms']],
  ] as const)('rejects %s without persisting or presenting the cross-version conflict', async (_reason, override, differs) => {
    const { mount, post, conflict, raw } = await world();
    post.mockResolvedValueOnce(conflict({ ...earlier, ...override }, [...differs]));
    const flow = mount();
    await expect(flow.placeRequest(prompt(await flow.prepareCheckout(), 'review'))).rejects.toMatchObject({ code: 'purchase_in_progress' });
    expect(flow.currentPrompt()).toBeNull();
    expect(raw.read().results).toEqual([]);
    expect(raw.read().pending).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it.each(['legacy exact', 'legacy cross-version', 'tampered expected', 'tampered canonical', 'malformed expected', 'transplanted buyer'] as const)(
    'restores only a valid conflict from persisted state (%s)', async (mode) => {
      const { cart, mount, post, conflict, raw, disk, open, fetch } = await world();
      if (mode === 'legacy exact') post.mockResolvedValueOnce(conflict({ ...earlier, basketDigest: basketDigest([changed]) }));
      const flow = mount();
      prompt(await flow.placeRequest(prompt(await flow.prepareCheckout(), 'review')), 'purchase_in_progress');
      const value = raw.read();
      const saved = value.results[0][1];
      if (mode.startsWith('legacy')) delete saved.attempt.expectedBasketContentsDigest;
      if (mode === 'legacy exact') delete saved.conflict.details.purchase.basketContentsDigest;
      if (mode === 'tampered expected') saved.attempt.expectedBasketContentsDigest = 'f'.repeat(64);
      if (mode === 'tampered canonical') saved.conflict.details.purchase.basketContentsDigest = 'f'.repeat(64);
      if (mode === 'malformed expected') saved.attempt.expectedBasketContentsDigest = null;
      raw.write(value);
      if (mode === 'transplanted buyer') {
        disk.set('claim-probe:buyer:foreign-buyer', JSON.stringify(value));
        await expect(getOrCreateCart(open(), 'foreign-buyer', market)).rejects.toMatchObject({ code: 'checkout_storage_invalid' });
        expect(await getOrCreateCart(open('unrelated'), buyer, market)).not.toEqual(cart);
        return;
      }
      if (mode === 'legacy exact') {
        expect(await mount().prepareCheckout()).toMatchObject({ step: 'purchase_in_progress' });
      } else {
        fetch.mockClear();
        await expect(mount().prepareCheckout()).rejects.toMatchObject({ code: 'checkout_storage_invalid' });
        expect(fetch).not.toHaveBeenCalled();
      }
      expect(post).toHaveBeenCalledTimes(1);
    },
  );

  it('does not use coherently changed cached digests to present a foreign basket after fresh review', async () => {
    const { mount, post, raw } = await world();
    const flow = mount();
    prompt(await flow.placeRequest(prompt(await flow.prepareCheckout(), 'review')), 'purchase_in_progress');
    const value = raw.read();
    const saved = value.results[0][1];
    const foreign = basketContentsDigest([{ ...previous, lines: [{ ...previous.lines[0], quantity: 2 }] }]);
    saved.attempt.expectedBasketContentsDigest = foreign;
    saved.conflict.details.purchase.basketContentsDigest = foreign;
    raw.write(value);
    expect(await mount().prepareCheckout()).toEqual({ step: 'recover', state: 'sent' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('snapshots the expected contents at the same time as the reviewed version digest and offer references', async () => {
    const { client, input, store, raw } = await world();
    const mutable = fixtureOffer({ ...changed, lines: [{ ...changed.lines[0] }] });
    let release!: () => void;
    let started!: () => void;
    const gotLock = new Promise<void>((resolve) => { started = resolve; });
    const locked = store.transaction(buyer, () => new Promise<void>((resolve) => { release = resolve; started(); }));
    await gotLock;
    const placing = submitCheckoutOnce(client, store, { ...input, offers: [mutable] });
    mutable.lines[0].listingId = 'different-listing';
    mutable.lines[0].listingVersionId = 'different-version';
    mutable.digest = 'f'.repeat(64);
    release();
    await locked;
    await expect(placing).rejects.toMatchObject({ code: 'purchase_in_progress' });
    expect(raw.read().results[0]?.[1]).toMatchObject({
      attempt: {
        expectedBasketContentsDigest: earlier.basketContentsDigest,
        body: { basketDigest: basketDigest([changed]), offers: [{ offerId: changed.offerId, digest: changed.digest }] },
      },
    });
  });

  it('never treats a cross-version or wrong-card claimed success as equivalent', async () => {
    const { client, input, store, post, raw } = await world();
    const claimed = { ...earlier, claimedBy: earlier.clientIntentId };
    post.mockResolvedValueOnce(Response.json(claimed, { status: 201 }));
    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
    expect(raw.read().results).toEqual([]);
    post.mockResolvedValueOnce(Response.json({
      ...claimed, basketDigest: basketDigest([changed]), paymentMethodRef: 'pm_other_card',
    }, { status: 201 }));
    await expect(resumePendingCheckout(client, store, buyer)).rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
    expect(raw.read().results).toEqual([]);
    expect(raw.read().pending).not.toBeNull();
  });

  it('preserves the revision successor check even when logical contents match', async () => {
    const { client, input, store, post, conflict, raw } = await world();
    const revises = { clientIntentId: earlier.clientIntentId, makerId: changed.makerId, offerDigest: changed.digest };
    post.mockResolvedValueOnce(conflict());
    await expect(submitCheckoutOnce(client, store, { ...input, revises })).rejects.toMatchObject({ code: 'purchase_in_progress' });
    expect(raw.read().results).toEqual([]);
    const successor = { ...earlier, clientIntentId: 'another-successor', revises: { ...revises, offerDigest: previous.digest } };
    post.mockResolvedValueOnce(conflict(successor));
    await expect(submitCheckoutOnce(client, store, { ...input, revises })).rejects.toMatchObject({ code: 'purchase_in_progress' });
    expect(raw.read().results[0][1]).toMatchObject({ conflict: { details: { purchase: successor } } });
  });

  it('keeps an unbound conflict error when an old pending request has no expected metadata to restore', async () => {
    const { client, input, store, post, raw, open } = await world();
    post.mockRejectedValueOnce(new Error('lost connection'));
    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({ code: 'network_error' });
    const legacy = raw.read();
    delete legacy.pending.expectedBasketContentsDigest;
    raw.write(legacy);
    await expect(resumePendingCheckout(client, open(), buyer)).rejects.toMatchObject({ code: 'purchase_in_progress' });
    expect(raw.read().results).toEqual([]);
    expect(raw.read().pending).toBeNull();
    expect(post.mock.calls[0]).toEqual(post.mock.calls[1]);
  });
});
