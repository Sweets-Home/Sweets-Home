import { describe, expect, it, vi } from 'vitest';
import { basketDigest } from '../src';

const unicodeBasket = [
  { makerId: 'مطبخ', lines: [{ listingVersionId: 'نسخة-🍩', quantity: 3 }] },
  { makerId: 'maker-a', lines: [{ listingVersionId: 'é:|/"', quantity: 5 }] },
  { makerId: 'Maker-Z', lines: [
    { listingVersionId: 'v2', quantity: 2 },
    { listingVersionId: 'v10', quantity: 1 },
  ] },
];
const unicodeDigest = '1147c832e51aad96c5018e41fb82c6ea35435f4af8c1cedf22c0e1d43901f58b';

describe('basketDigest', () => {
  it('hashes the UTF-8 JSON of tuples sorted by maker and then listing version', () => {
    expect(basketDigest(unicodeBasket)).toBe(unicodeDigest);
  });

  it('uses the same UTF-8 encoding when TextEncoder is unavailable', () => {
    vi.stubGlobal('TextEncoder', undefined);
    try {
      expect(basketDigest(unicodeBasket)).toBe(unicodeDigest);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns exactly 64 lowercase hex characters for a 200-line basket', () => {
    const lines = Array.from({ length: 200 }, (_, index) => ({
      listingVersionId: `version-${index}`,
      quantity: 1,
    }));
    const digest = basketDigest([{ makerId: 'maker', lines }]);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(basketDigest([{ makerId: 'maker', lines: lines.toReversed() }])).toBe(digest);
    expect(basketDigest([{ makerId: 'maker', lines: lines.slice(1) }])).not.toBe(digest);
  });

  it('sums duplicate lines within and across repeated maker groups without editing the input', () => {
    const split = [
      { makerId: 'B', lines: [{ listingVersionId: 'v1', quantity: 3 }] },
      { makerId: 'A', lines: [
        { listingVersionId: 'v2', quantity: 4 },
        { listingVersionId: 'v1', quantity: 1 },
        { listingVersionId: 'v1', quantity: 2 },
      ] },
      { makerId: 'A', lines: [{ listingVersionId: 'v1', quantity: 3 }] },
    ];
    const consolidated = [
      { makerId: 'A', lines: [
        { listingVersionId: 'v1', quantity: 6 },
        { listingVersionId: 'v2', quantity: 4 },
      ] },
      { makerId: 'B', lines: [{ listingVersionId: 'v1', quantity: 3 }] },
    ];
    const snapshot = structuredClone(split);

    expect(basketDigest(split)).toBe(basketDigest(consolidated));
    expect(split).toEqual(snapshot);
  });

  it('keeps changes to maker, listing version, and quantity distinct', () => {
    const digest = basketDigest([{ makerId: 'a', lines: [{ listingVersionId: 'x', quantity: 1 }] }]);
    expect(basketDigest([{ makerId: 'b', lines: [{ listingVersionId: 'x', quantity: 1 }] }])).not.toBe(digest);
    expect(basketDigest([{ makerId: 'a', lines: [{ listingVersionId: 'y', quantity: 1 }] }])).not.toBe(digest);
    expect(basketDigest([{ makerId: 'a', lines: [{ listingVersionId: 'x', quantity: 2 }] }])).not.toBe(digest);
  });

  it('keeps delimiter-bearing identifiers distinct', () => {
    const a = [{ makerId: 'a:b', lines: [{ listingVersionId: 'c|d', quantity: 1 }] }];
    const b = [{ makerId: 'a', lines: [{ listingVersionId: 'b:c|d', quantity: 1 }] }];
    expect(basketDigest(a)).not.toBe(basketDigest(b));
  });

  it('hashes an empty set of tuples as JSON', () => {
    expect(basketDigest([])).toBe('4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
    expect(basketDigest([{ makerId: 'maker', lines: [] }])).toBe(basketDigest([]));
  });

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid quantity of %s',
    (quantity) => {
      expect(() => basketDigest([{ makerId: 'maker', lines: [{ listingVersionId: 'v1', quantity }] }]))
        .toThrow(RangeError);
    },
  );

  it('permits a summed safe-integer limit and rejects overflow across groups', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const line = { listingVersionId: 'v1', quantity: max - 1 };
    const group = { makerId: 'maker', lines: [line] };
    const split = (quantity: number) => [group, { makerId: 'maker', lines: [{ ...line, quantity }] }];

    expect(basketDigest(split(1))).toBe(basketDigest([{ makerId: 'maker', lines: [{ ...line, quantity: max }] }]));
    expect(() => basketDigest(split(2))).toThrow(RangeError);
  });
});
