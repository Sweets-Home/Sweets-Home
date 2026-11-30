import { describe, expect, it } from 'vitest';
import { addToBasket, basketToPreview, describeChanges, groupByMaker, offersToCheckout, priceDifferences, removeFromBasket, type PublicListing } from '../src';

const listing = (id: string, makerId: string, price: number): PublicListing => ({
  listingId: id, versionId: `${id}-v1`, title: id, description: '', priceMinor: price, currency: 'USD', portion: '', ingredients: [], allergensDeclared: [], crossContact: [],
  storage: '', methods: ['pickup'], orderTypes: ['ready'], available: 5, maker: { id: makerId, publicName: `Maker ${makerId}`, locality: '' },
});

describe('basket', () => {
  it('groups lines by maker into separate seller orders with their own totals', () => {
    let b = addToBasket([], listing('brownies', 'A', 2000));
    b = addToBasket(b, listing('ghorayeba', 'B', 1500));
    b = addToBasket(b, listing('brownies', 'A', 2000));
    expect(groupByMaker(b).map((g) => [g.makerId, g.totalMinor])).toEqual([['A', 4240], ['B', 1590]]);
    expect(basketToPreview(b, 'm1')).toEqual({ marketId: 'm1', sellers: [
      { makerId: 'A', lines: [{ listingVersionId: 'brownies-v1', quantity: 2 }] },
      { makerId: 'B', lines: [{ listingVersionId: 'ghorayeba-v1', quantity: 1 }] },
    ] });
    expect(groupByMaker(removeFromBasket(b, 'ghorayeba')).map((g) => g.makerId)).toEqual(['A']);
  });

  it('flags a maker whose server price differs, and builds the accepted offers into one intent', () => {
    const groups = groupByMaker(addToBasket(addToBasket([], listing('brownies', 'A', 2000)), listing('ghorayeba', 'B', 1500)));
    expect(priceDifferences(groups, [{ makerId: 'A', totalMinor: 2332 }, { makerId: 'B', totalMinor: 1590 }])).toEqual([{ makerId: 'A', wasMinor: 2120, nowMinor: 2332, changes: [] }]);
    const peanut = { kind: 'allergens' as const, listingId: 'brownies', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };
    expect(priceDifferences(groups, [{ makerId: 'A', totalMinor: 2120, changes: [peanut] }])).toEqual([{ makerId: 'A', wasMinor: 2120, nowMinor: 2120, changes: [peanut] }]);
    expect(offersToCheckout([{ makerId: 'A', lines: [{ listingVersionId: 'brownies-v1', quantity: 1 }], offerId: 'o1', digest: 'd1' }], 'm1', 'intent-1', 'pm_fake_visa'))
      .toEqual({ marketId: 'm1', clientIntentId: 'intent-1', paymentMethodRef: 'pm_fake_visa', basketDigest: expect.stringMatching(/^[a-f0-9]{64}$/), offers: [{ offerId: 'o1', digest: 'd1' }] });
  });

  it('clamps listing quantities, rejects invalid increments and refreshes listing metadata on a new version', () => {
    const first = listing('brownies', 'A', 2000);
    expect(addToBasket([], first, 100)[0].quantity).toBe(20);
    for (const invalid of [0, -1, NaN, 1.5]) expect(() => addToBasket([], first, invalid)).toThrow(RangeError);
    expect(addToBasket(addToBasket([], first), { ...first, versionId: 'new', priceMinor: 2500, title: 'New tray' })[0])
      .toMatchObject({ listingId: 'brownies', versionId: 'new', unitPriceMinor: 2500, title: 'New tray', quantity: 2 });
  });

  it('says each change with its values (R2)', () => {
    const t = (key: string, v: Record<string, string | number> = {}) => `${key} ${Object.entries(v).map(([k, x]) => `${k}=${x}`).join(' ')}`.trim();
    const money = (m: number) => `$${(m / 100).toFixed(2)}`;
    expect(describeChanges(t, [
      { kind: 'allergens', listingId: 'l1', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] },
      { kind: 'price', listingId: 'l1', title: 'Brownie tray', beforeMinor: 2000, afterMinor: 2200 },
      { kind: 'pickup', before: { method: 'pickup', locality: 'Perry Hall, MD' }, after: { method: 'pickup', locality: 'Nottingham, MD' } },
    ], money)).toEqual([
      'change.allergens_added item=Brownie tray list=peanut',
      'change.price_line item=Brownie tray was=$20.00 now=$22.00',
      'change.pickup_place was=Perry Hall, MD now=Nottingham, MD',
    ]);
  });
});
