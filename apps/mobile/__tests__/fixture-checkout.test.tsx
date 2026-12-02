import {
  createApiClient, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines, addToBasket, type CheckoutOutcome,
} from '@sah/contracts';
import { PILOT_MARKET_ID } from '../src/config';
import { fixtureFetch } from '../src/fixtures';

/** The in-app sandbox backend must satisfy the shared checkout controller end to end. */
it('prices, places once and answers a lookup for the same request', async () => {
  const client = createApiClient({ baseUrl: 'http://localhost:3000', getToken: () => 'fixture', fetchImpl: fixtureFetch });
  const store = memoryCheckoutStore();
  const { listings } = await client.discovery(PILOT_MARKET_ID);
  const cart = await getOrCreateCart(store, 'buyer', PILOT_MARKET_ID);
  const updated = await replaceCartLines(store, 'buyer', cart, addToBasket(addToBasket([], listings[0]), listings[1]));
  const flow = createCheckoutFlow(client, store, 'buyer');
  flow.setSelection(updated, 'pm_fake_visa');
  const prompt = await flow.prepareCheckout();
  expect(prompt.step).toBe('review');
  if (!('binding' in prompt)) throw new Error('expected a review prompt');
  expect(prompt.offers.map((offer) => offer.totalMinor)).toEqual([2120, 1590]);
  const outcome = await flow.placeRequest(prompt) as CheckoutOutcome;
  expect(outcome.step).toBe('result');
  expect(outcome.result.orders).toHaveLength(2);
  expect((await client.intent(outcome.result.clientIntentId)).orders).toHaveLength(2);
  expect((await client.listing(listings[0].listingId)).available).toBe(listings[0].available - 1);

  // The placed order can be read and cancelled for free, which returns its stock.
  const orderId = outcome.result.orders[0].sellerOrderId;
  const placed = await client.order(orderId);
  expect(placed.status).toBe('held');
  await expect(client.cancel(orderId, placed.version + 1)).rejects.toMatchObject({ code: 'stale_version' });
  const canceled = await client.cancel(orderId, placed.version);
  expect(canceled).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [] });
  expect((await client.listing(listings[0].listingId)).available).toBe(listings[0].available);
  expect((await client.orders()).orders).toHaveLength(2);
  expect((await client.intent(outcome.result.clientIntentId)).orders[0].currentStatus).toBe('canceled');
});
