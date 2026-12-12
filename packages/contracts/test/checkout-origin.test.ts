import { expect, it } from 'vitest';
import {
  createApiClient, createCheckoutFlow, fixtureIntent, fixturePreview, getOrCreateCart,
  memoryCheckoutStore, replaceCartLines, type CheckoutRequest, type CheckoutResult,
} from '../src';

it.each([201, 409, 202])('distinguishes first HTTP%s dispatch from a cached original-draft replay without another POST', async (status) => {
  const personId = `origin-buyer-${status}`;
  const preview = fixturePreview();
  const store = memoryCheckoutStore();
  const initial = await getOrCreateCart(store, personId, 'm1');
  const lines = preview.offers.flatMap((offer) => offer.lines.map((line) => ({
    listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId, makerName: 'Synthetic maker',
    title: line.title, unitPriceMinor: line.unitPriceMinor, currency: offer.currency, quantity: line.quantity,
  })));
  const cart = await replaceCartLines(store, personId, initial, lines);
  const posts: CheckoutRequest[] = [];
  let receipt: CheckoutResult | undefined;
  const client = createApiClient({ baseUrl: 'https://fixture.invalid', getToken: () => null,
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/checkout/preview') return Response.json(preview);
      if (path === '/v1/checkout-intents/recent') return Response.json({
        matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z',
      });
      if (path === '/v1/checkouts' && init?.method === 'POST') {
        const body: CheckoutRequest = JSON.parse(String(init.body)); posts.push(body);
        receipt = fixtureIntent({ clientIntentId: body.clientIntentId, basketDigest: body.basketDigest,
          paymentMethodRef: body.paymentMethodRef, marketId: body.marketId,
          ...(status === 409 && { orders: [], rejected: [{ makerId: 'a', code: 'insufficient_stock' }] }),
          ...(status === 202 && { status: 'processing', orders: [], pendingMakers: ['a'] }),
        });
        return Response.json(status === 409 ? { error: { code: 'checkout_rejected', ...receipt } } : receipt, { status });
      }
      throw new Error(`Unexpected synthetic route: ${path}`);
    } });
  const a = createCheckoutFlow(client, store, personId);
  const b = createCheckoutFlow(client, store, personId);
  for (const flow of [a, b]) flow.setSelection(cart, 'pm_fake_visa');
  const [pa, pb] = await Promise.all([a.prepareCheckout(), b.prepareCheckout()]);
  if (pa.step !== 'review' || pb.step !== 'review') throw new Error('Expected two original reviews');
  const first = await a.placeRequest(pa);
  const replay = await b.placeRequest(pb);
  expect(posts).toHaveLength(1);
  expect(first).toMatchObject({ step: 'result', disposition: 'own', alreadySent: false, result: receipt });
  expect(replay).toMatchObject({ step: 'result', disposition: 'own', alreadySent: true, result: receipt });
  expect(await getOrCreateCart(store, personId, 'm1')).toEqual(cart);
  expect(await store.transaction(personId, (tx) => tx.getPending())).toBeNull();
  expect(Object.keys(posts[0]).sort()).toEqual(['basketDigest', 'clientIntentId', 'marketId', 'offers', 'paymentMethodRef']);
});
