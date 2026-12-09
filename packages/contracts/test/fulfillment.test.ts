import { describe, expect, it } from 'vitest';
import { addToBasket, asyncStorageCheckoutStore, basketToPreview, createApiClient, getOrCreateCart, replaceCartLines, type PublicListing } from '../src';

const choice = { method: 'delivery' as const, address: { line1: '1 Synthetic Street', city: 'Nottingham', region: 'MD', postalCode: '21236' } };
const listing = (id: string): PublicListing => ({ listingId: id, versionId: id + '-v1', title: id, description: '', priceMinor: 2000, currency: 'USD', portion: '', ingredients: [], allergensDeclared: [], crossContact: [], storage: '', methods: ['pickup'], orderTypes: ['ready'], available: 2, maker: { id: 'maker', publicName: 'Test Maker', locality: 'Nottingham' } });

describe('fulfillment choice and customer contract', () => {
  it('preserves the maker choice when another item is added and rejects inconsistent maker choices', () => {
    const lines = addToBasket([{ ...addToBasket([], listing('first'))[0], fulfillment: choice }], listing('second'));
    expect(lines[1].fulfillment).toEqual(choice);
    expect(basketToPreview(lines, 'market').sellers[0].fulfillment).toEqual(choice);
    expect(() => basketToPreview([lines[0], { ...lines[1], fulfillment: { method: 'pickup' } }], 'market')).toThrow('fulfillment_selection_inconsistent');
  });

  it('round-trips delivery choices through durable checkout storage and increments the reviewed version on edits', async () => {
    const values = new Map<string, string>();
    const storage = { getItem: async (key: string) => values.get(key) ?? null, setItem: async (key: string, value: string) => { values.set(key, value); } };
    const store = asyncStorageCheckoutStore(storage, 'customer-fulfillment-test');
    const first = await getOrCreateCart(store, 'buyer', 'market');
    const saved = await replaceCartLines(store, 'buyer', first, [{ ...addToBasket([], listing('first'))[0], fulfillment: choice }]);
    const reopened = await getOrCreateCart(asyncStorageCheckoutStore(storage, 'customer-fulfillment-test'), 'buyer', 'market');
    expect(reopened.lines[0].fulfillment).toEqual(choice);
    const changed = await replaceCartLines(store, 'buyer', saved, [{ ...saved.lines[0], fulfillment: { method: 'pickup' } }]);
    expect(changed.version).toBe(saved.version + 1);
    expect(JSON.stringify([...values.values()])).not.toContain('password');
  });

  it('uses dedicated account endpoints and never substitutes persona sign-in', async () => {
    const requests: string[] = [];
    const client = createApiClient({ baseUrl: 'http://localhost', getToken: () => null, fetchImpl: async (url) => {
      requests.push(String(url)); return new Response(JSON.stringify({ personId: 'customer', displayName: 'Synthetic', token: 'sah_session_synthetic', expiresAt: '2026-12-10T00:00:00Z' }), { status: 200 });
    } });
    await client.accountLogin({ email: 'synthetic@example.test', password: 'Synthetic-password-123' });
    await client.accountSignup({ email: 'synthetic@example.test', password: 'Synthetic-password-123', displayName: 'Synthetic' });
    expect(requests).toEqual(['http://localhost/v1/auth/login', 'http://localhost/v1/auth/signup']);
  });
});
