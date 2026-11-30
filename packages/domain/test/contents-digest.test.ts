import { describe, expect, it, vi } from 'vitest';
import { basketContentsDigest, basketDigest, basketFingerprint } from '../src';

const unicodeBasket = [
  { makerId: 'مطبخ', lines: [{ listingId: 'طبق-🍩', quantity: 3 }] },
  { makerId: 'maker-a', lines: [{ listingId: 'é:|/%"', quantity: 5 }] },
  { makerId: 'Maker-Z', lines: [
    { listingId: 'sku2', quantity: 2 },
    { listingId: 'sku10', quantity: 1 },
  ] },
];
const unicodeDigest = 'ad2ff028389e8677a441c8f6467093d70cfc5f155ff9f8cc2ef79f5393f6a868';

describe('basketContentsDigest', () => {
  it('sorts by maker and listing and combines split quantities across seller groups', () => {
    const split = [
      { makerId: 'B', lines: [{ listingId: 'x', quantity: 3 }] },
      { makerId: 'A', lines: [
        { listingId: 'y', quantity: 4 },
        { listingId: 'x', quantity: 1 },
        { listingId: 'x', quantity: 2 },
      ] },
      { makerId: 'A', lines: [{ listingId: 'x', quantity: 3 }] },
    ] as const;
    const consolidated = [
      { makerId: 'A', lines: [{ listingId: 'x', quantity: 6 }, { listingId: 'y', quantity: 4 }] },
      { makerId: 'B', lines: [{ listingId: 'x', quantity: 3 }] },
    ];
    const original = structuredClone(split);

    expect(basketContentsDigest(split)).toBe(basketContentsDigest(consolidated));
    expect(split).toEqual(original);
  });

  it('preserves logical contents when a listing is republished with different terms', () => {
    const original = {
      makerId: 'maker',
      lines: [{ listingId: 'tray', listingVersionId: 'tray-v1', quantity: 2, priceMinor: 900, allergens: [] }],
    };
    const republished = {
      makerId: 'maker',
      lines: [{ listingId: 'tray', listingVersionId: 'tray-v2', quantity: 2, priceMinor: 1200, allergens: ['milk'] }],
    };

    expect(basketContentsDigest([original])).toBe(basketContentsDigest([republished]));
    expect(basketDigest([original])).not.toBe(basketDigest([republished]));
    expect(basketFingerprint([original])).not.toBe(basketFingerprint([republished]));
  });

  it.each([
    ['maker', 'B', 'x', 1],
    ['listing', 'A', 'y', 1],
    ['quantity', 'A', 'x', 2],
  ] as const)('distinguishes a change in %s', (_, makerId, listingId, quantity) => {
    const original = [{ makerId: 'A', lines: [{ listingId: 'x', quantity: 1 }] }];
    const changed = [{ makerId, lines: [{ listingId, quantity }] }];

    expect(basketContentsDigest(original)).not.toBe(basketContentsDigest(changed));
  });

  it('treats delimiter-bearing IDs as exact, separate strings', () => {
    const first = { makerId: 'a:b', lines: [{ listingId: 'c|d', quantity: 1 }] };
    const second = { makerId: 'a', lines: [{ listingId: 'b:c|d', quantity: 1 }] };
    const merged = { makerId: 'a:b', lines: [{ listingId: 'c|d', quantity: 2 }] };

    expect(basketContentsDigest([first])).not.toBe(basketContentsDigest([second]));
    expect(basketContentsDigest([first, second])).not.toBe(basketContentsDigest([merged]));
  });

  it('matches a fixed 64-lowercase-hex SHA-256 vector for sorted UTF-8 tuples', () => {
    const digest = basketContentsDigest(unicodeBasket);

    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(unicodeDigest);
  });

  it('matches the same UTF-8 vector without TextEncoder', () => {
    vi.stubGlobal('TextEncoder', undefined);
    try {
      expect(basketContentsDigest(unicodeBasket)).toBe(unicodeDigest);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hashes the empty tuple array consistently for empty baskets and empty seller groups', () => {
    const empty = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';

    expect(basketContentsDigest([])).toBe(empty);
    expect(basketContentsDigest([{ makerId: 'maker', lines: [] }])).toBe(empty);
  });

  it.each(['', 42, null, undefined])('rejects a malformed maker ID of %s even with an empty seller group', (id) => {
    const makerId = id as unknown as string;
    const digest = () => basketContentsDigest([{ makerId, lines: [] }]);

    expect(digest).toThrow(RangeError);
    expect(digest).toThrow('makerId must be nonempty');
  });

  it.each(['', 42, null, undefined])('rejects a malformed listing ID of %s', (id) => {
    const listingId = id as unknown as string;
    const digest = () => basketContentsDigest([{ makerId: 'maker', lines: [{ listingId, quantity: 1 }] }]);

    expect(digest).toThrow(RangeError);
    expect(digest).toThrow('listingId must be nonempty');
  });

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '2'])('rejects an invalid quantity of %s', (value) => {
    const quantity = value as unknown as number;

    expect(() => basketContentsDigest([{ makerId: 'maker', lines: [{ listingId: 'tray', quantity }] }]))
      .toThrow(RangeError);
  });

  it('permits the safe-integer limit per product and rejects aggregate overflow across seller groups', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const seller = (makerId: string, quantity: number) => ({ makerId, lines: [{ listingId: 'tray', quantity }] });

    expect(basketContentsDigest([seller('A', max - 1), seller('A', 1)]))
      .toBe(basketContentsDigest([seller('A', max)]));
    expect(() => basketContentsDigest([seller('A', max), seller('B', 1)])).not.toThrow();
    expect(() => basketContentsDigest([seller('A', max - 1), seller('A', 2)])).toThrow(RangeError);
  });
});
