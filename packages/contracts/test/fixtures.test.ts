import { describe, expect, it } from 'vitest';
import {
  CheckoutResult, IntentList, Offer, Preview, PurchaseInProgress, fixtureIntent, fixtureIntentList, fixtureMixed, fixtureMixedPreview,
  fixtureNeedsAttention, fixtureOffer, fixturePreview, fixtureProcessing, fixturePurchaseInProgress, fixtureRecoveredOffer,
} from '../src';

function assertOfferAmounts(offer: Offer) {
  expect(offer.lines.reduce((sum, line) => sum + line.netMinor, 0)).toBe(offer.netProductMinor);
  expect(offer.lines.reduce((sum, line) => sum + line.serviceFeeMinor, 0)).toBe(offer.serviceFeeMinor);
  expect(offer.netProductMinor + offer.serviceFeeMinor + offer.deliveryMinor + offer.taxMinor).toBe(offer.totalMinor);
  for (const line of offer.lines) expect(line.unitPriceMinor * line.quantity).toBe(line.netMinor);
}

describe('published v0 fixtures', () => {
  it('parses each fixture without losing the wire fields', () => {
    expect(Offer.parse(fixtureOffer())).toEqual(fixtureOffer());
    expect(Preview.parse(fixturePreview())).toEqual(fixturePreview());
    expect(Preview.parse(fixtureMixedPreview())).toEqual(fixtureMixedPreview());
    for (const fixture of [fixtureIntent, fixtureProcessing, fixtureMixed, fixtureNeedsAttention, fixtureRecoveredOffer]) {
      expect(CheckoutResult.parse(fixture())).toEqual(fixture());
    }
    expect(IntentList.parse(fixtureIntentList())).toEqual(fixtureIntentList());
    expect(PurchaseInProgress.parse(fixturePurchaseInProgress())).toEqual(fixturePurchaseInProgress());
  });

  it('shows the affected maker, actual changed item and allergens, and reconciles preview and offer amounts', () => {
    const preview = fixtureMixedPreview();
    const mixed = fixtureMixed();
    const rejection = mixed.rejected[0];
    const replacement = rejection.offer!;
    const original = preview.offers.find((offer) => offer.makerId === rejection.makerId)!;
    expect(replacement.makerId).toBe(rejection.makerId);
    expect(mixed.orders.map((order) => order.makerId)).not.toContain(rejection.makerId);
    expect(replacement.digest).not.toBe(original.digest);
    expect(replacement.offerId).not.toBe(original.offerId);
    expect(replacement.changes).toEqual(rejection.changes);
    expect(rejection.previousTotalMinor).toBe(original.totalMinor);
    expect(replacement.totalMinor).toBe(original.totalMinor);
    for (const change of rejection.changes!) {
      expect(change.kind).toBe('allergens');
      if (change.kind !== 'allergens') throw new Error('expected the allergen fixture');
      const before = original.lines.find((line) => line.listingId === change.listingId)!;
      const after = replacement.lines.find((line) => line.listingId === change.listingId)!;
      expect(before.title).toBe(change.title);
      expect(after.title).toBe(change.title);
      expect(after.listingVersionId).not.toBe(before.listingVersionId);
      expect(after.allergensDeclared.filter((value) => !before.allergensDeclared.includes(value))).toEqual(change.added);
      expect(before.allergensDeclared.filter((value) => !after.allergensDeclared.includes(value))).toEqual(change.removed);
      expect(after.crossContact.filter((value) => !before.crossContact.includes(value))).toEqual(change.crossContactAdded);
      expect(before.crossContact.filter((value) => !after.crossContact.includes(value))).toEqual(change.crossContactRemoved);
    }
    for (const offer of [fixtureOffer(), ...preview.offers, replacement]) assertOfferAmounts(offer);
    for (const total of preview.totals) {
      expect(preview.offers.filter((offer) => offer.currency === total.currency)
        .reduce((sum, offer) => sum + offer.totalMinor, 0)).toBe(total.totalMinor);
    }
  });

  it.each([undefined, [], [{ makerId: '', status: 'needs_attention', chargedMinor: 0 }]])(
    'rejects a terminal recovery receipt without an identified affected maker (%#)',
    (needsAttention) => {
      expect(CheckoutResult.safeParse({ ...fixtureNeedsAttention(), needsAttention }).success).toBe(false);
    },
  );

  it('rejects a terminal recovery receipt when another maker is still pending', () => {
    const view = { ...fixtureNeedsAttention(), pendingMakers: ['c'] };
    expect(CheckoutResult.safeParse(view).success).toBe(false);
  });

  it('keeps the registration rejection through attention and expired-offer recovery of the same intent', () => {
    const processing = fixtureProcessing();
    const attention = fixtureNeedsAttention();
    const recovered = fixtureRecoveredOffer();
    const knownRejection = { makerId: null, code: 'unknown_offer' };

    expect(processing.rejected).toContainEqual(knownRejection);
    for (const later of [attention, recovered]) {
      expect(later.clientIntentId).toBe(processing.clientIntentId);
      expect(later.basketDigest).toBe(processing.basketDigest);
      expect(later.rejected).toContainEqual(knownRejection);
    }
    expect(recovered.orders).toEqual(attention.orders);
    expect(recovered.rejected).toContainEqual(expect.objectContaining({
      makerId: 'b', code: 'offer_expired', offer: expect.objectContaining({ makerId: 'b' }),
    }));
  });

  it('preserves each maker outcome and charge when restored from intent history', () => {
    const attention = fixtureNeedsAttention();
    const parsed = IntentList.parse(fixtureIntentList([attention])).intents[0];
    expect(parsed).toMatchObject({
      status: 'needs_attention',
      pendingMakers: [],
      orders: [{ makerId: 'a', currentStatus: 'confirmed', chargedMinor: 2120 }],
      needsAttention: [{ makerId: 'b', status: 'needs_attention', chargedMinor: 0 }],
    });
    const processing = fixtureProcessing();
    expect(processing).toMatchObject({
      status: 'processing', pendingMakers: ['b'],
      orders: [{ makerId: 'a', currentStatus: 'held', chargedMinor: 0 }],
    });
    expect(fixtureRecoveredOffer()).toMatchObject({
      orders: parsed.orders,
      needsAttention: [],
      rejected: [
        { makerId: null, code: 'unknown_offer' },
        { makerId: 'b', code: 'offer_expired', offer: { makerId: 'b' } },
      ],
    });
  });
});
