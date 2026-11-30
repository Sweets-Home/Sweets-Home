import { expect, it, vi } from 'vitest';
import { purchaseIntentId } from '../src/ids';

it('derives the same ID on a native runtime without a TextEncoder global', () => {
  const draft = { cartId: 'local-cart', marketId: 'سوق', version: 1, generation: 1 };
  const expected = purchaseIntentId('مشتري', draft);
  try {
    vi.stubGlobal('TextEncoder', undefined);
    expect(purchaseIntentId('مشتري', draft)).toBe(expected);
  } finally {
    vi.unstubAllGlobals();
  }
});
