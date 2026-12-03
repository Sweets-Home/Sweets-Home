import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  addToBasket, createApiClient, createCheckoutFlow, fixtureIntent, getOrCreateCart, replaceCartLines,
  type CheckoutRequest, type CheckoutOutcome,
} from '@sah/contracts';
import { basketContentsDigest, basketDigest } from '@sah/domain';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { useEffect } from 'react';
import { BasketProvider, useBasket } from '../src/basket';
import { createMobileCheckoutStore } from '../src/checkout-storage';
import { PILOT_MARKET_ID } from '../src/config';
import { fixtureFetch } from '../src/fixtures';
import { LocalizedText } from '../src/locale';
import { MARKET, renderWithProviders } from './helpers';

const buyer = 'sandbox-buyer';
const token = `fixture-session-${buyer}`;
const client = (fetchImpl: typeof fetch = fixtureFetch) => createApiClient({
  baseUrl: 'http://localhost:3000', getToken: () => token, fetchImpl,
});
async function draft(store = createMobileCheckoutStore('fixture'), listingIndex = 0) {
  const api = client();
  const { listings } = await api.discovery(PILOT_MARKET_ID);
  const cart = await getOrCreateCart(store, buyer, PILOT_MARKET_ID);
  const filled = await replaceCartLines(store, buyer, cart, addToBasket([], listings[listingIndex]));
  return { api, cart: filled, listing: listings[listingIndex] };
}

it('restores the same basket from native storage through a fresh store instance', async () => {
  const { cart } = await draft();
  const restarted = createMobileCheckoutStore('fixture');
  expect(await getOrCreateCart(restarted, buyer, PILOT_MARKET_ID)).toEqual(cart);
  expect(cart.lines).toHaveLength(1);
});

it('uses the native persisted store in the actual BasketProvider when no test store is injected', async () => {
  const { cart } = await draft();
  function CartIdentity() {
    const { cart: restored } = useBasket();
    return <LocalizedText>{restored?.cartId ?? 'loading cart'}</LocalizedText>;
  }
  await renderWithProviders(<BasketProvider><CartIdentity /></BasketProvider>, {
    client: client(), session: { personId: buyer, token, displayName: 'Synthetic buyer' }, market: MARKET,
  });
  expect(await screen.findByText(cart.cartId)).toBeTruthy();
});

it('restores an edited quantity and explicit repeat link through a fresh native store', async () => {
  const api = client();
  const { listings: [listing] } = await api.discovery(PILOT_MARKET_ID);
  const earlierId = '00000000-0000-8000-8000-0000000000e9';
  const seller = { makerId: listing.maker.id, lines: [{ listingId: listing.listingId, listingVersionId: listing.versionId, quantity: 2 }] };
  const earlier = fixtureIntent({
    clientIntentId: earlierId, marketId: PILOT_MARKET_ID, orders: [], rejected: [{ makerId: seller.makerId, code: 'offer_changed' }],
    basketDigest: basketDigest([seller]), basketContentsDigest: basketContentsDigest([seller]),
  });

  function EditCart() {
    const { add, cart, setQuantity, startNewRequest } = useBasket();
    return (
      <>
        {cart && <LocalizedText accessibilityRole="button" onPress={() => void add(listing)}>Add item</LocalizedText>}
        <LocalizedText accessibilityRole="button" onPress={() => void setQuantity(listing.listingId, 2)}>
          {`Quantity ${cart?.lines[0]?.quantity ?? 0}`}
        </LocalizedText>
        <LocalizedText accessibilityRole="button" onPress={() => { if (cart) void startNewRequest(earlier, cart); }}>
          {cart?.repeatOf ?? 'Send a new request'}
        </LocalizedText>
      </>
    );
  }

  const first = await renderWithProviders(<BasketProvider><EditCart /></BasketProvider>, {
    client: api, session: { personId: buyer, token, displayName: 'Synthetic buyer' }, market: MARKET,
  });
  await fireEvent.press(await screen.findByRole('button', { name: 'Add item' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Quantity 1' }));
  await screen.findByRole('button', { name: 'Quantity 2' });
  await fireEvent.press(screen.getByRole('button', { name: 'Send a new request' }));
  await screen.findByRole('button', { name: earlierId });
  await first.unmount();

  const restored = await getOrCreateCart(createMobileCheckoutStore('fixture'), buyer, PILOT_MARKET_ID);
  expect(restored).toMatchObject({
    lines: [{ listingId: listing.listingId, quantity: 2 }],
    repeatOf: earlierId,
  });
});

it('keeps recovered-receipt effects stable while native cart hydration updates the provider', async () => {
  let effects = 0;
  const receipt = fixtureIntent({ marketId: PILOT_MARKET_ID });
  function HydratedReceipt() {
    const { rememberReceipt, cart } = useBasket();
    useEffect(() => {
      effects++;
      if (effects === 1) rememberReceipt(receipt); // Guard keeps the regression test finite on the old callback.
    }, [rememberReceipt]);
    return <LocalizedText>{cart ? 'native cart hydrated' : 'hydrating'}</LocalizedText>;
  }
  await renderWithProviders(<BasketProvider><HydratedReceipt /></BasketProvider>, {
    client: client(), session: { personId: buyer, token, displayName: 'Synthetic buyer' }, market: MARKET,
  });
  await screen.findByText('native cart hydrated');
  await waitFor(() => expect(effects).toBe(1));
});

it('recovers a committed lost reply after restart using the original intent, without a second checkout POST', async () => {
  let post: { body: CheckoutRequest; key: string } | undefined;
  let checkoutPosts = 0;
  const checkoutLookups: string[] = [];
  const lostReply: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const response = await fixtureFetch(input, init);
    if (path === '/v1/checkouts' && init?.method === 'POST') {
      checkoutPosts++;
      post = { body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('idempotency-key')! };
      throw new TypeError('Synthetic lost checkout reply');
    }
    if (post && path === `/v1/checkout-intents/${post.body.clientIntentId}` && init?.method === 'GET') {
      checkoutLookups.push(path);
    }
    return response;
  };
  const firstStore = createMobileCheckoutStore('fixture');
  const { cart, listing } = await draft(firstStore);
  const firstFlow = createCheckoutFlow(client(lostReply), firstStore, buyer);
  firstFlow.setSelection(cart, 'pm_fake_visa');
  const review = await firstFlow.prepareCheckout();
  if (review.step !== 'review') throw new Error(`Expected review, received ${review.step}`);
  await expect(firstFlow.placeRequest(review)).rejects.toMatchObject({ code: 'network_error' });
  expect(checkoutPosts).toBe(1);
  expect(checkoutLookups).toEqual([]);

  // New store and controller have none of the original in-memory checkout state.
  const restarted = createMobileCheckoutStore('fixture');
  const saved = await restarted.transaction(buyer, tx => tx.getPending());
  expect(saved?.body).toEqual(post!.body);
  expect(saved?.key).toBe(post!.key);
  const restoredCart = await getOrCreateCart(restarted, buyer, PILOT_MARKET_ID);
  expect(restoredCart).toEqual(cart);
  const secondFlow = createCheckoutFlow(client(lostReply), restarted, buyer);
  secondFlow.setSelection(restoredCart); // No new card choice or consent is needed to look up the pending purchase.
  const outcome = await secondFlow.recoverCheckout() as CheckoutOutcome;
  expect(outcome.result.clientIntentId).toBe(post!.body.clientIntentId);
  expect(outcome.result.orders).toHaveLength(1);
  expect(outcome.result.paymentMethodRef).toBe('pm_fake_visa');
  expect(checkoutPosts).toBe(1);
  expect(checkoutLookups).toEqual([`/v1/checkout-intents/${post!.body.clientIntentId}`]);
  expect((await client().listing(listing.listingId)).available).toBe(listing.available - 1);
  expect(await restarted.transaction(buyer, tx => tx.getPending())).toBeNull();
  const stored = await Promise.all((await AsyncStorage.getAllKeys()).map(key => AsyncStorage.getItem(key)));
  expect(JSON.stringify(stored)).not.toContain(token);
});

it('does not send a checkout if native storage cannot commit its pending identity', async () => {
  const store = createMobileCheckoutStore('fixture');
  const { cart } = await draft(store, 1);
  let posts = 0;
  const transport: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/v1/checkouts' && init?.method === 'POST') posts++;
    return fixtureFetch(input, init);
  };
  const flow = createCheckoutFlow(client(transport), store, buyer);
  flow.setSelection(cart, 'pm_fake_visa');
  const review = await flow.prepareCheckout();
  if (review.step !== 'review') throw new Error(`Expected review, received ${review.step}`);
  jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('Synthetic device storage failure'));
  await expect(flow.placeRequest(review)).rejects.toThrow('Synthetic device storage failure');
  expect(posts).toBe(0);
  expect(await createMobileCheckoutStore('fixture').transaction(buyer, tx => tx.getPending())).toBeNull();
  expect(await getOrCreateCart(createMobileCheckoutStore('fixture'), buyer, PILOT_MARKET_ID)).toEqual(cart);
});

it('isolates fixture and real origins, buyers and markets without saving session tokens', async () => {
  const { cart } = await draft();
  const fixture = createMobileCheckoutStore('fixture');
  expect((await getOrCreateCart(fixture, 'different-buyer', PILOT_MARKET_ID)).lines).toEqual([]);
  expect((await getOrCreateCart(fixture, buyer, 'different-market')).lines).toEqual([]);
  for (const origin of ['http://127.0.0.1:3000', 'http://127.0.0.1:3001']) {
    expect((await getOrCreateCart(createMobileCheckoutStore('real', origin), buyer, PILOT_MARKET_ID)).lines).toEqual([]);
  }
  expect(await getOrCreateCart(fixture, buyer, PILOT_MARKET_ID)).toEqual(cart);
  expect(() => createMobileCheckoutStore('real', 'https://example.test')).toThrow();
});

it('refuses corrupted persisted state without replacing it with a new empty basket', async () => {
  await draft();
  const [key] = await AsyncStorage.getAllKeys();
  const corrupt = '{broken persisted checkout';
  await AsyncStorage.setItem(key, corrupt);
  const writes = jest.mocked(AsyncStorage.setItem).mock.calls.length;
  await expect(getOrCreateCart(createMobileCheckoutStore('fixture'), buyer, PILOT_MARKET_ID))
    .rejects.toMatchObject({ code: 'checkout_storage_invalid' });
  expect(jest.mocked(AsyncStorage.setItem).mock.calls).toHaveLength(writes);
  expect(await AsyncStorage.getItem(key)).toBe(corrupt);
});
