import { describe, expect, it } from 'vitest';
import { basketContentsDigest, basketDigest } from '../src';

// P03-03: a dated order binds its variant, disclosure, slot and quote versions. A ready order's digest must not move.
const ready = [{ makerId: 'maker-a', lines: [{ listingVersionId: 'v1', quantity: 2 }] }];
const dated = (over: Record<string, unknown> = {}, line: Record<string, unknown> = {}) => [{
  makerId: 'maker-a', kind: 'preorder' as const, slotId: 'slot-1', slotTerms: 'terms-a',
  lines: [{ listingVersionId: 'v1', quantity: 2, optionKey: 'cake', disclosureVersion: 1, ...line }], ...over,
}];

describe('basketDigest with dated terms', () => {
  it('keeps the legacy bytes for a ready basket, with or without the new fields spelled out', () => {
    const legacy = basketDigest(ready);
    expect(basketDigest([{ makerId: 'maker-a', kind: 'ready', lines: [{ listingVersionId: 'v1', quantity: 2, optionKey: null, disclosureVersion: undefined }] }])).toBe(legacy);
    expect(basketDigest([{ makerId: 'maker-a', slotId: null, slotTerms: null, quoteVersionId: null, lines: [{ listingVersionId: 'v1', quantity: 2 }] }])).toBe(legacy);
  });

  it('changes when the variant, its disclosure version, the slot, its terms or a quote version changes', () => {
    const base = basketDigest(dated());
    expect(base).not.toBe(basketDigest(ready));
    expect(basketDigest(dated())).toBe(base);
    expect(basketDigest(dated({}, { optionKey: 'mini' }))).not.toBe(base);
    expect(basketDigest(dated({}, { disclosureVersion: 2 }))).not.toBe(base);
    expect(basketDigest(dated({ slotId: 'slot-2' }))).not.toBe(base);
    expect(basketDigest(dated({ slotTerms: 'terms-b' }))).not.toBe(base);
    expect(basketDigest(dated({ quoteVersionId: 'q1' }))).not.toBe(base);
    expect(basketDigest(dated({ kind: 'custom' }))).not.toBe(base);
  });

  it('does not depend on seller or line order, and keeps two variants of one version apart', () => {
    const two = [{ makerId: 'm', kind: 'preorder' as const, slotId: 's', slotTerms: 't', lines: [
      { listingVersionId: 'v', quantity: 1, optionKey: 'a', disclosureVersion: 1 },
      { listingVersionId: 'v', quantity: 1, optionKey: 'b', disclosureVersion: 1 },
    ] }];
    const reversed = [{ ...two[0], lines: [...two[0].lines].reverse() }];
    expect(basketDigest(reversed)).toBe(basketDigest(two));
    const merged = [{ ...two[0], lines: [{ listingVersionId: 'v', quantity: 2, optionKey: 'a', disclosureVersion: 1 }] }];
    expect(basketDigest(merged)).not.toBe(basketDigest(two));
  });

  it('rejects empty identities and a non-positive disclosure version', () => {
    expect(() => basketDigest(dated({ slotId: '' }))).toThrow(RangeError);
    expect(() => basketDigest(dated({}, { optionKey: '' }))).toThrow(RangeError);
    expect(() => basketDigest(dated({}, { disclosureVersion: 0 }))).toThrow(RangeError);
  });
});

describe('basketContentsDigest with dated terms', () => {
  const contents = (over: Record<string, unknown> = {}, line: Record<string, unknown> = {}) => [{
    makerId: 'maker-a', kind: 'preorder' as const, slotId: 'slot-1', lines: [{ listingId: 'l1', quantity: 1, optionKey: 'cake', ...line }], ...over,
  }];
  it('keeps the legacy bytes for ready contents', () => {
    const legacy = basketContentsDigest([{ makerId: 'maker-a', lines: [{ listingId: 'l1', quantity: 1 }] }]);
    expect(basketContentsDigest([{ makerId: 'maker-a', kind: 'ready', slotId: null, lines: [{ listingId: 'l1', quantity: 1, optionKey: null }] }])).toBe(legacy);
  });
  it('treats another slot or variant as another purchase, but not another version of the same listing', () => {
    const base = basketContentsDigest(contents());
    expect(basketContentsDigest(contents({ slotId: 'slot-2' }))).not.toBe(base);
    expect(basketContentsDigest(contents({}, { optionKey: 'mini' }))).not.toBe(base);
    expect(basketContentsDigest(contents({}, { listingVersionId: 'newer', disclosureVersion: 9 }))).toBe(base);
  });
});
