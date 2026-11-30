import { describe, expect, it } from 'vitest';
import { basketFingerprint } from '../src';

describe('basketFingerprint', () => {
  it('ignores order and changes when a quantity changes', () => {
    const a = [{ makerId: 'A', lines: [{ listingVersionId: 'v1', quantity: 1 }] }, { makerId: 'B', lines: [{ listingVersionId: 'v3', quantity: 2 }] }];
    const b = [{ makerId: 'B', lines: [{ listingVersionId: 'v3', quantity: 2 }] }, { makerId: 'A', lines: [{ listingVersionId: 'v1', quantity: 1 }] }];
    expect(basketFingerprint(a)).toBe(basketFingerprint(b));
    expect(basketFingerprint(a)).not.toBe(basketFingerprint([{ makerId: 'A', lines: [{ listingVersionId: 'v1', quantity: 2 }] }]));
  });
});
