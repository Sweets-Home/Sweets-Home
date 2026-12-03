import { describe, expect, it, vi } from 'vitest';
import {
  addToBasket, ApiError, applyCheckoutResult, createCheckoutFlow, fixtureIntent, fixtureMixed, fixtureMixedPreview, fixtureNeedsAttention,
  fixturePreview, fixturePurchaseInProgress, fixtureRecoveredOffer, getOrCreateCart, memoryCheckoutStore, presentCheckoutHistory,
  offersToCheckout, presentCheckoutResult, purchaseIntentId, replaceCartLines, submitCheckoutOnce,
  type ApiClient, type CheckoutRequest, type CheckoutResult, type Preview, type PublicListing,
} from '../src';

const buyer = 'buyer-w3';
const card = 'pm_fake_visa';
const market = 'm1';
const lines = fixtureMixedPreview().offers.flatMap((offer) => offer.lines.map((line) => ({
  listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId,
  makerName: offer.makerId, title: line.title, unitPriceMinor: line.unitPriceMinor,
  currency: offer.currency, quantity: line.quantity,
})));

const answer = (body: CheckoutRequest): CheckoutResult => fixtureIntent({
  clientIntentId: body.clientIntentId, basketDigest: body.basketDigest, marketId: body.marketId,
  paymentMethodRef: body.paymentMethodRef, revises: body.revises,
});

async function world(twoMakers = false) {
  const store = memoryCheckoutStore();
  const empty = await getOrCreateCart(store, buyer, market);
  const cart = await replaceCartLines(store, buyer, empty, twoMakers ? lines : [lines[0]]);
  const preview = vi.fn<ApiClient['preview']>(async () => twoMakers ? fixtureMixedPreview() : fixturePreview());
  const recentIntents = vi.fn<ApiClient['recentIntents']>(async () => ({ matches: [], since: '', serverNow: '' }));
  const checkout = vi.fn<ApiClient['checkout']>(async (body) => answer(body));
  const intent = vi.fn<ApiClient['intent']>(async () => { throw new ApiError(404, 'intent_not_found'); });
  const checkoutReceipt = vi.fn<ApiClient['checkoutReceipt']>(async () => { throw new ApiError(404, 'intent_not_found'); });
  const client = { preview, recentIntents, checkout, intent, checkoutReceipt };
  const flow = createCheckoutFlow(client, store, buyer);
  flow.setSelection(cart, card);
  return { cart, store, flow, client };
}

function promptOf<T extends { step: string }, Step extends T['step']>(value: T, step: Step) {
  expect(value.step).toBe(step);
  return value as Extract<T, { step: Step }>;
}

describe('checkout consent', () => {
  it('compares the saved pickup locality on the first review before requesting either maker', async () => {
    const { cart, store, flow, client } = await world(true);
    const original = fixtureMixedPreview();
    const basket = original.offers.reduce<ReturnType<typeof addToBasket>>((basket, offer) => {
      const [item] = offer.lines;
      const listing: PublicListing = {
        listingId: item.listingId, versionId: item.listingVersionId, title: item.title,
        priceMinor: item.unitPriceMinor, currency: offer.currency, description: '', portion: '', ingredients: [],
        allergensDeclared: item.allergensDeclared, crossContact: item.crossContact, storage: '',
        methods: ['pickup'], orderTypes: ['ready'], available: item.available,
        maker: { id: offer.makerId, publicName: offer.makerId, locality: offer.pickup.locality },
      };
      return addToBasket(basket, listing);
    }, []);
    const saved = await replaceCartLines(store, buyer, cart, basket);
    const [makerA, makerB] = original.offers;
    const moved = { ...makerA, digest: 'c'.repeat(64), pickup: { method: 'pickup', locality: 'Nottingham, MD' } };
    const quote = { ...original, offers: [moved, makerB] };
    client.preview.mockResolvedValue(quote);
    const cartAfterMove = await getOrCreateCart(store, buyer, market);
    flow.setSelection(cartAfterMove, card);

    expect(flow.currentPrompt()).toBeNull();
    const firstReview = promptOf(await flow.prepareCheckout(), 'review');
    const differences = [{
      makerId: 'a', wasMinor: 2120, nowMinor: 2120,
      changes: [{ kind: 'pickup', before: makerA.pickup, after: moved.pickup }],
    }];
    expect(firstReview.differences).toEqual(differences);
    expect(firstReview.offers).toEqual([moved, makerB]);
    expect(firstReview.binding).toMatchObject({ cartVersion: saved.version, paymentMethodRef: card, offerDigests: [moved.digest, makerB.digest] });
    expect(client.preview).toHaveBeenCalledExactlyOnceWith({
      marketId: market,
      sellers: original.offers.map((offer) => ({
        makerId: offer.makerId, lines: offer.lines.map(({ listingVersionId, quantity }) => ({ listingVersionId, quantity })),
      })),
    });

    const newCard = 'pm_different';
    flow.setSelection(cartAfterMove, newCard);
    expect(await flow.placeRequest(firstReview)).toEqual({ step: 'stale' });
    const fresh = promptOf(await flow.prepareCheckout(), 'review');
    expect(fresh.differences).toEqual(differences);
    expect(await getOrCreateCart(store, buyer, market)).toEqual(saved);
    expect(await store.transaction(buyer, (tx) => tx.getPending())).toBeNull();
    expect(client.checkout).not.toHaveBeenCalled();
    expect(await flow.placeRequest(fresh)).toMatchObject({ step: 'result' });
    const id = purchaseIntentId(buyer, saved);
    const wire = offersToCheckout(quote.offers, market, id, newCard);
    expect(wire.basketDigest).toBe(offersToCheckout(original.offers, market, id, newCard).basketDigest);
    expect(client.checkout.mock.calls.map(([body]) => body)).toEqual([wire]);
  });

  it('requires review even without a price difference and shows the current pickup/card before allowing the exact offers', async () => {
    const { cart, flow, client } = await world();
    const quote = fixturePreview();
    quote.offers[0].pickup.locality = 'Nottingham, MD';
    client.preview.mockResolvedValue(quote);
    const review = promptOf(await flow.prepareCheckout(), 'review');
    expect(review).toMatchObject({
      binding: { cartVersion: cart.version, paymentMethodRef: card, offerDigests: [quote.offers[0].digest] },
      offers: [{ pickup: { locality: 'Nottingham, MD' }, lines: [{ allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'] }] }],
    });
    expect(review.differences).toEqual([]);
    expect(client.checkout).not.toHaveBeenCalled();
    quote.offers[0].digest = 'later-mutation';
    expect(await flow.placeRequest(review)).toMatchObject({ step: 'result', disposition: 'own' });
    expect(client.checkout.mock.calls[0][0].offers).toEqual([{ offerId: review.offers[0].offerId, digest: review.binding.offerDigests[0] }]);
  });

  it('discards a delayed preview when the selection changes and an older request finishes after a newer one', async () => {
    const { cart, store, flow, client } = await world(true);
    let respond!: (preview: Preview) => void;
    let requesting!: () => void;
    const requestStarted = new Promise<void>((resolve) => { requesting = resolve; });
    client.preview.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; requesting(); }));
    const obsolete = flow.prepareCheckout();
    await requestStarted;
    const edited = await replaceCartLines(store, buyer, cart, [lines[0]]);
    flow.setSelection(edited, card);
    client.preview.mockResolvedValueOnce(fixturePreview());
    const review = promptOf(await flow.prepareCheckout(), 'review');
    respond(fixtureMixedPreview());
    expect(await obsolete).toEqual({ step: 'stale' });
    expect(flow.currentPrompt()).toBe(review);
    expect(review.offers.map((offer) => offer.makerId)).toEqual(['a']);
  });

  it.each(['duplicate', 'duplicate_check_unavailable'] as const)('invalidates a %s prompt after removing a maker', async (step) => {
    const { cart, store, flow, client } = await world(true);
    if (step === 'duplicate') client.recentIntents.mockResolvedValueOnce({ matches: [fixtureMixed()], since: '', serverNow: '' });
    else client.recentIntents.mockRejectedValueOnce(new ApiError(503, 'unavailable'));
    const stale = promptOf(await flow.prepareCheckout(), step);
    const edited = await replaceCartLines(store, buyer, cart, [lines[0]]);
    flow.setSelection(edited, card);
    expect(flow.currentPrompt()).toBeNull();
    expect(await flow.placeRequest(stale, step === 'duplicate' ? 'send_new_request' : 'send_anyway')).toEqual({ step: 'stale' });
    expect(client.checkout).not.toHaveBeenCalled();

    client.preview.mockResolvedValueOnce(fixturePreview());
    const fresh = promptOf(await flow.prepareCheckout(), 'review');
    expect(await flow.placeRequest(fresh)).toMatchObject({ step: 'result' });
    expect(client.preview.mock.calls[1][0].sellers.map((seller) => seller.makerId)).toEqual(['a']);
    expect(client.checkout.mock.calls[0][0].offers).toEqual(fixturePreview().offers.map(({ offerId, digest }) => ({ offerId, digest })));
  });

  it('invalidates a review when the card changes and requires fresh assent', async () => {
    const { cart, flow, client } = await world();
    const previous = promptOf(await flow.prepareCheckout(), 'review');
    flow.setSelection(cart, 'pm_different');
    expect(await flow.placeRequest(previous)).toEqual({ step: 'stale' });
    expect(client.checkout).not.toHaveBeenCalled();
    const updated = promptOf(await flow.prepareCheckout(), 'review');
    expect(updated.binding.paymentMethodRef).toBe('pm_different');
    await flow.placeRequest(updated);
    expect(client.checkout.mock.calls[0][0].paymentMethodRef).toBe('pm_different');
  });

  it('never submits during a duplicate lookup outage until the buyer chooses Send anyway', async () => {
    const { flow, client } = await world();
    client.recentIntents.mockRejectedValueOnce(new ApiError(0, 'network_error'));
    const outage = promptOf(await flow.prepareCheckout(), 'duplicate_check_unavailable');
    expect(await flow.placeRequest(outage)).toBe(outage);
    expect(client.checkout).not.toHaveBeenCalled();
    expect(await flow.placeRequest(outage, 'send_anyway')).toMatchObject({ step: 'result' });
    expect(client.checkout).toHaveBeenCalledTimes(1);
    expect(client.checkout.mock.calls[0][0]).not.toHaveProperty('repeatOf');
  });

  it('never previews or offers an outage bypass when a saved attempt needs recovery', async () => {
    const { cart, store, flow, client } = await world();
    client.checkout.mockRejectedValueOnce(new ApiError(0, 'network_error'));
    await expect(submitCheckoutOnce(client, store, { personId: buyer, draft: cart, paymentMethodRef: card, offers: fixturePreview().offers }))
      .rejects.toMatchObject({ code: 'network_error' });
    expect(await flow.prepareCheckout()).toEqual({ step: 'recover', state: 'pending' });
    expect(client.preview).not.toHaveBeenCalled();
    expect(client.recentIntents).not.toHaveBeenCalled();
  });

  it('blocks a stale selection changed by another tab even before the view learns about the edit', async () => {
    const { cart, store, flow, client } = await world();
    const review = promptOf(await flow.prepareCheckout(), 'review');
    await replaceCartLines(store, buyer, cart, [{ ...lines[0], quantity: 2 }]);
    expect(await flow.placeRequest(review)).toEqual({ step: 'stale' });
    expect(client.checkout).not.toHaveBeenCalled();
  });

  it('returns a claimed receipt as an earlier purchase and will not clear this device’s cart for it', async () => {
    const { flow, cart, client, store } = await world();
    const earlier = fixtureIntent();
    client.checkout.mockResolvedValueOnce({ ...earlier, claimedBy: earlier.clientIntentId });
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const result = promptOf(await flow.placeRequest(review), 'result');
    expect(result).toMatchObject({ disposition: 'claimed', result: { clientIntentId: earlier.clientIntentId } });
    expect(await flow.acknowledge(result)).toBe(false);
    expect(await getOrCreateCart(store, buyer, market)).toEqual(cart);
  });

  it('shows server purchase_in_progress differences and submits repeatOf only after an explicit repeat', async () => {
    const { flow, cart, client } = await world();
    const conflict = fixturePurchaseInProgress();
    client.checkout.mockRejectedValueOnce(new ApiError(409, 'purchase_in_progress', conflict));
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const blocked = promptOf(await flow.placeRequest(review), 'purchase_in_progress');
    expect(blocked).toMatchObject({ earlier: conflict.purchase, differs: conflict.differs });
    expect(await flow.placeRequest(blocked)).toBe(blocked);
    expect(client.checkout).toHaveBeenCalledTimes(1);

    expect(await flow.placeRequest(blocked, 'send_new_request')).toMatchObject({ step: 'result', disposition: 'own' });
    expect(client.checkout.mock.calls[1][0]).toMatchObject({
      repeatOf: conflict.purchase.clientIntentId,
      clientIntentId: purchaseIntentId(buyer, { ...cart, generation: cart.generation + 1 }),
    });
  });

  it('reopens a saved verified purchase conflict with a fresh prompt after remount, before any repeat write', async () => {
    const { flow, cart, store, client } = await world();
    const conflict = fixturePurchaseInProgress();
    client.checkout.mockRejectedValueOnce(new ApiError(409, 'purchase_in_progress', conflict));
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const originalPrompt = promptOf(await flow.placeRequest(review), 'purchase_in_progress');
    const reopened = createCheckoutFlow(client, store, buyer);
    reopened.setSelection(cart, card);
    expect(await reopened.placeRequest(originalPrompt, 'send_new_request')).toEqual({ step: 'stale' });
    const refreshedQuote = fixturePreview();
    refreshedQuote.offers[0].digest = 'f'.repeat(64);
    client.preview.mockResolvedValueOnce(refreshedQuote);
    const restored = promptOf(await reopened.prepareCheckout(), 'purchase_in_progress');
    expect(restored).toMatchObject({ earlier: conflict.purchase, binding: { paymentMethodRef: card, offerDigests: [refreshedQuote.offers[0].digest] } });
    expect(client.checkout).toHaveBeenCalledTimes(1);
    expect(await reopened.placeRequest(restored)).toBe(restored);
    reopened.setSelection(cart, 'pm_selected_after_reopen');
    expect(await reopened.placeRequest(restored, 'send_new_request')).toEqual({ step: 'stale' });
    expect(client.checkout).toHaveBeenCalledTimes(1);
    client.preview.mockResolvedValueOnce(refreshedQuote);
    const current = promptOf(await reopened.prepareCheckout(), 'purchase_in_progress');
    const result = await reopened.placeRequest(current, 'send_new_request');
    expect(result).toMatchObject({ step: 'result', disposition: 'own' });
    expect(client.checkout.mock.calls[1][0]).toMatchObject({
      repeatOf: conflict.purchase.clientIntentId,
      paymentMethodRef: 'pm_selected_after_reopen',
      offers: [{ digest: refreshedQuote.offers[0].digest }],
    });
  });

  it('never offers a repeat of an unbound purchase_in_progress response', async () => {
    const { flow, client } = await world();
    const conflict = fixturePurchaseInProgress();
    const error = new ApiError(409, 'purchase_in_progress', {
      ...conflict, purchase: { ...conflict.purchase, marketId: 'another-market' },
    });
    client.checkout.mockRejectedValueOnce(error);
    const review = promptOf(await flow.prepareCheckout(), 'review');
    await expect(flow.placeRequest(review)).rejects.toBe(error);
    expect(flow.currentPrompt()).toBeNull();
    expect(client.checkout).toHaveBeenCalledTimes(1);
  });

  it('binds duplicate advice to the reviewed basket digest', async () => {
    const { flow, client } = await world();
    client.recentIntents.mockResolvedValueOnce({ matches: [fixtureMixed()], since: '', serverNow: '' });
    const outage = promptOf(await flow.prepareCheckout(), 'duplicate_check_unavailable');
    expect(await flow.placeRequest(outage)).toBe(outage);
    expect(client.checkout).not.toHaveBeenCalled();
  });

  it('keeps a reviewed price and binding stable while the duplicate lookup is in flight', async () => {
    const { flow, client } = await world();
    const quote = fixturePreview();
    const initialDigest = quote.offers[0].digest;
    let startLookup!: () => void;
    let releaseLookup!: (value: Awaited<ReturnType<ApiClient['recentIntents']>>) => void;
    const checking = new Promise<void>((resolve) => { startLookup = resolve; });
    client.preview.mockResolvedValueOnce(quote);
    client.recentIntents.mockImplementationOnce(() => new Promise((resolve) => {
      releaseLookup = resolve;
      startLookup();
    }));
    const pending = flow.prepareCheckout();
    await checking;
    quote.offers[0].digest = 'changed';
    quote.offers[0].totalMinor = 999;
    releaseLookup({ matches: [], since: '', serverNow: '' });
    const review = promptOf(await pending, 'review');
    expect(review.binding.offerDigests).toEqual([initialDigest]);
    expect(review.offers[0]).toMatchObject({ digest: initialDigest, totalMinor: 2120 });
  });

  it('repeats an all-rejected claim only after Send again and fresh review', async () => {
    const { cart, store, flow, client } = await world();
    const earlier = {
      ...fixtureIntent({ clientIntentId: purchaseIntentId(buyer, cart) }), orders: [],
      rejected: [{ makerId: 'a', code: 'insufficient_stock' }],
    };
    client.checkout.mockImplementation(async (body) => {
      if (body.clientIntentId === earlier.clientIntentId || body.repeatOf !== earlier.clientIntentId) {
        throw new ApiError(409, 'checkout_rejected', body.clientIntentId === earlier.clientIntentId
          ? earlier : { ...earlier, claimedBy: earlier.clientIntentId });
      }
      return answer(body);
    });
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const rejected = promptOf(await flow.placeRequest(review), 'result');
    expect((await getOrCreateCart(store, buyer, market)).generation).toBe(cart.generation);
    // The earlier whole-basket rejection is still an active matching claim.
    client.recentIntents.mockResolvedValueOnce({ matches: [earlier], since: '', serverNow: '' });
    const again = promptOf(await flow.sendAgain(rejected), 'review');
    expect(again.binding).toMatchObject({ cartVersion: cart.version, generation: cart.generation + 1 });
    expect(client.checkout).toHaveBeenCalledTimes(1);
    expect(await flow.placeRequest(again)).toMatchObject({ step: 'result', disposition: 'own' });
    expect(client.checkout.mock.calls[1][0].repeatOf).toBe(earlier.clientIntentId);
  });

  it('shows every rejected maker, keeps the cart, and retries only the selected reviewed revision', async () => {
    const { cart, store, flow, client } = await world(true);
    const original = fixtureMixed();
    client.checkout.mockImplementationOnce(async (body) => {
      const view = { ...answer(body), orders: [], rejected: [{ makerId: 'a', code: 'insufficient_stock' }, ...original.rejected] };
      throw new ApiError(409, 'checkout_rejected', view);
    });
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const rejected = promptOf(await flow.placeRequest(review), 'result');
    expect(rejected.result.rejected).toHaveLength(2);
    expect(await flow.acknowledge(rejected)).toBe(false);
    expect(await getOrCreateCart(store, buyer, market)).toEqual(cart);

    const revision = promptOf(await flow.prepareRevision(rejected.result, 'b'), 'review');
    expect(revision.offers.map((offer) => offer.makerId)).toEqual(['b']);
    expect(revision.offers[0].lines[0].allergensDeclared).toContain('peanut');
    expect(revision.differences).toMatchObject([{ makerId: 'b', wasMinor: 1590, nowMinor: 1590, changes: [{ kind: 'allergens', added: ['peanut'] }] }]);
    await flow.placeRequest(revision);
    expect(client.checkout.mock.calls[1][0]).toMatchObject({
      offers: [{ offerId: revision.offers[0].offerId, digest: revision.offers[0].digest }],
      revises: { clientIntentId: rejected.result.clientIntentId, makerId: 'b', offerDigest: revision.offers[0].digest },
    });
  });

  it('keeps a rejected revision scoped to one maker and asks again on changed terms', async () => {
    const { flow, client } = await world(true);
    const parent = fixtureMixed();
    const original = parent.rejected[0];
    const fresh = { ...original.offer!, offerId: 'next-offer', digest: 'd'.repeat(64) };
    client.checkout.mockImplementationOnce(async (body) => {
      throw new ApiError(409, 'checkout_rejected', {
        ...answer(body), orders: [], rejected: [{ ...original, offer: fresh }],
      });
    });
    const revision = promptOf(await flow.prepareRevision(parent, 'b'), 'review');
    const rejected = promptOf(await flow.placeRequest(revision), 'result');
    expect(await flow.sendAgain(rejected)).toEqual({ step: 'stale' });
    const updated = promptOf(await flow.prepareRevision(rejected.result, 'b'), 'review');
    expect(updated.binding.offerDigests).toEqual([fresh.digest]);
    expect(updated.revises).toMatchObject({ clientIntentId: rejected.result.clientIntentId, makerId: 'b' });
    expect(client.checkout).toHaveBeenCalledTimes(1);
  });

  it('uses the original receipt’s pickup difference and card when reviewing a revision', async () => {
    const { cart, store, flow, client } = await world(true);
    const edited = await replaceCartLines(store, buyer, cart, [
      { ...lines[0], pickupLocality: 'Perry Hall, MD' }, lines[1],
    ]);
    const offer = fixturePreview().offers[0];
    offer.pickup.locality = 'Nottingham, MD';
    const changes = [{
      kind: 'pickup' as const, before: { method: 'pickup', locality: 'Essex, MD' }, after: offer.pickup,
    }];
    const parent = fixtureIntent({
      orders: [], rejected: [{ makerId: 'a', code: 'offer_changed', offer, changes }], paymentMethodRef: card,
    });

    flow.setSelection(edited, 'pm_different');
    expect(await flow.prepareRevision(parent, 'a')).toEqual({ step: 'unavailable', code: 'checkout_revision_card_changed' });
    flow.setSelection(edited, card);
    const revision = promptOf(await flow.prepareRevision(parent, 'a'), 'review');
    expect(revision.differences).toEqual([{ makerId: 'a', wasMinor: 2120, nowMinor: 2120, changes }]);
    expect(revision.offers).toEqual([offer]);
    expect(client.preview).not.toHaveBeenCalled();
    expect(client.checkout).not.toHaveBeenCalled();
    await flow.placeRequest(revision);
    expect(client.checkout.mock.calls[0][0]).toMatchObject({
      paymentMethodRef: card, offers: [{ offerId: offer.offerId, digest: offer.digest }],
      revises: { clientIntentId: parent.clientIntentId, makerId: 'a', offerDigest: offer.digest },
    });
  });

  it('recognizes and clears the current acknowledged checkout version', async () => {
    const { cart, store, flow } = await world();
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const own = promptOf(await flow.placeRequest(review), 'result');
    expect(await flow.acknowledge(own)).toBe(true);
    expect(await getOrCreateCart(store, buyer, market)).toMatchObject({
      cartId: cart.cartId, version: cart.version + 1, lines: [],
    });
  });

  it('keeps the cart when a caller mutates or copies a processing outcome', async () => {
    const { flow, cart, store, client } = await world();
    client.checkout.mockImplementationOnce(async (body) => ({ ...answer(body), status: 'processing', orders: [], pendingMakers: ['a'] }));
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const issued = promptOf(await flow.placeRequest(review), 'result');
    expect(await flow.acknowledge(issued)).toBe(false);
    const admitted = fixtureIntent().orders[0];
    Reflect.set(issued, 'disposition', 'own');
    Reflect.set(issued.result, 'status', 'complete');
    Reflect.set(issued.result.orders, '0', admitted);
    expect(await flow.acknowledge({ ...issued, result: { ...issued.result, status: 'complete', orders: [admitted] } })).toBe(false);
    expect(await flow.acknowledge(issued)).toBe(false);
    expect(await getOrCreateCart(store, buyer, market)).toEqual(cart);
  });

  it('polls an own processing receipt to completion before acknowledging the bound cart', async () => {
    const { cart, store, flow, client } = await world();
    client.checkout.mockImplementationOnce(async (body) => ({
      ...answer(body), status: 'processing', orders: [], pendingMakers: ['a'],
      lookup: `/v1/checkout-intents/${body.clientIntentId}`,
    }));
    const review = promptOf(await flow.prepareCheckout(), 'review');
    const processing = promptOf(await flow.placeRequest(review), 'result');
    expect(await flow.acknowledge(processing)).toBe(false);
    expect(await getOrCreateCart(store, buyer, market)).toEqual(cart);
    client.checkoutReceipt.mockResolvedValueOnce(answer(client.checkout.mock.calls[0][0]));
    const terminal = await flow.pollOutcome(processing);
    expect(terminal).toMatchObject({ disposition: 'own', result: { status: 'complete' } });
    expect(await flow.acknowledge(terminal)).toBe(true);
    expect((await getOrCreateCart(store, buyer, market)).lines).toEqual([]);
  });

  it('does not treat a recovered maker revision as the current basket’s own checkout', async () => {
    const { cart, store, flow, client } = await world();
    const parent = fixtureMixed();
    const replacement = parent.rejected[0].offer!;
    const revises = { clientIntentId: parent.clientIntentId, makerId: 'b', offerDigest: replacement.digest };
    client.checkout.mockRejectedValueOnce(new ApiError(0, 'network_error'));
    await expect(submitCheckoutOnce(client, store, {
      personId: buyer, draft: cart, paymentMethodRef: card, offers: [replacement], revises,
    })).rejects.toMatchObject({ code: 'network_error' });
    client.intent.mockResolvedValueOnce(answer(client.checkout.mock.calls[0][0]));
    expect(await flow.recoverCheckout()).toMatchObject({ disposition: 'earlier', result: { revises } });
  });

  it('shows an unrelated resumed outcome separately and preserves later cart edits on acknowledgment', async () => {
    const { cart, store, flow, client } = await world();
    client.checkout.mockRejectedValueOnce(new ApiError(0, 'network_error'));
    await expect(submitCheckoutOnce(client, store, { personId: buyer, draft: cart, paymentMethodRef: card, offers: fixturePreview().offers }))
      .rejects.toMatchObject({ code: 'network_error' });
    client.intent.mockResolvedValueOnce(fixtureIntent({ clientIntentId: purchaseIntentId(buyer, cart) }));
    const edited = await replaceCartLines(store, buyer, cart, [{ ...lines[0], quantity: 2 }]);
    flow.setSelection(edited, card);
    const earlier = await flow.recoverCheckout();
    expect(earlier).toMatchObject({ disposition: 'earlier', result: { clientIntentId: purchaseIntentId(buyer, cart) } });
    expect(await flow.acknowledge(earlier!)).toBe(false);
    expect(await getOrCreateCart(store, buyer, market)).toEqual(edited);
  });
});

describe('checkout history', () => {
  it('keeps actual charge and zero-charge attention per maker across history restoration', () => {
    const restored: CheckoutResult = JSON.parse(JSON.stringify(fixtureNeedsAttention()));
    const history = applyCheckoutResult({}, restored);
    expect(presentCheckoutHistory(history, restored.clientIntentId)).toEqual(presentCheckoutResult(restored));
    expect(presentCheckoutResult(restored)).toMatchObject({
      totalChargedMinor: 2120,
      makers: expect.arrayContaining([
        expect.objectContaining({ makerId: 'a', kind: 'order', status: 'confirmed', chargedMinor: 2120 }),
        expect.objectContaining({ makerId: 'b', kind: 'needs_attention', chargedMinor: 0 }),
      ]),
    });
    expect(presentCheckoutResult(fixtureRecoveredOffer()).makers).toEqual(expect.arrayContaining([
      expect.objectContaining({ makerId: 'b', kind: 'rejected', offer: expect.objectContaining({ makerId: 'b' }) }),
    ]));
  });

  it('keeps the fresh OPS recovery offer when an older needs-attention view arrives later', () => {
    const recovered = fixtureRecoveredOffer();
    const history = applyCheckoutResult({}, recovered);
    expect(applyCheckoutResult(history, fixtureNeedsAttention())).toBe(history);
    expect(presentCheckoutHistory(history, recovered.clientIntentId)?.makers).toEqual(expect.arrayContaining([
      expect.objectContaining({ makerId: 'b', kind: 'rejected', offer: expect.objectContaining({ makerId: 'b' }) }),
    ]));
  });

  it('functionally retains linked revisions arriving in reverse order and isolates unrelated receipts', () => {
    const original = fixtureMixed();
    const offer = original.rejected[0].offer!;
    const first = fixtureIntent({
      clientIntentId: 'revision-first', orders: [], rejected: original.rejected,
      revises: { clientIntentId: original.clientIntentId, makerId: 'b', offerDigest: offer.digest },
    });
    const second = fixtureIntent({
      clientIntentId: 'revision-second', orders: [{ ...original.orders[0], makerId: 'b', chargedMinor: 1590, currentStatus: 'confirmed' }],
      revises: { clientIntentId: first.clientIntentId, makerId: 'b', offerDigest: offer.digest },
    });
    const unrelated = fixtureIntent({ clientIntentId: 'unrelated', orders: [{ ...original.orders[0], makerId: 'z' }] });
    const history = [original, second, unrelated, first].reduce(applyCheckoutResult, {});
    expect(presentCheckoutHistory(history, original.clientIntentId)?.makers.map((maker) => maker.makerId)).toEqual(['a', 'b']);
    expect(presentCheckoutHistory(history, unrelated.clientIntentId)?.makers.map((maker) => maker.makerId)).toEqual(['z']);
  });
});
