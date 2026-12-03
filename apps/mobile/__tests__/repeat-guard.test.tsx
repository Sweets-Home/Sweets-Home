import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  ApiError, fixtureIntent, fixturePreview, getOrCreateCart, replaceCartLines, submitCheckoutOnce,
  type ApiClient, type BasketLine, type CheckoutRequest, type CheckoutResult, type Market, type PendingCheckoutStore,
} from '@sah/contracts';
import { basketContentsDigest, basketDigest } from '@sah/domain';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { ApiProvider, useApi, type ApiMode } from '../src/api';
import { BasketProvider, useBasket } from '../src/basket';
import { createMobileCheckoutStore } from '../src/checkout-storage';
import { LocaleProvider, LocalizedText } from '../src/locale';
import { BasketScreen } from '../src/screens/BasketScreen';
import { CheckoutResult as CheckoutResultScreen } from '../src/screens/CheckoutResult';
import { deferred, fakeClient, MARKET } from './helpers';

const router = jest.requireMock('expo-router').__router;
const buyer = { personId: 'qa-buyer', token: 'synthetic', displayName: 'QA buyer' };
const otherBuyer = { personId: 'qa-other-buyer', token: 'synthetic-other', displayName: 'Other buyer' };
const earlierId = '00000000-0000-8000-8000-0000000000ea';
const preview = fixturePreview();
const lines: BasketLine[] = preview.offers.flatMap((offer) => offer.lines.map((line) => ({
  listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId, makerName: 'Fixture maker',
  title: line.title, unitPriceMinor: line.unitPriceMinor, currency: offer.currency, quantity: line.quantity,
})));
const canonical = fixtureIntent({
  clientIntentId: earlierId, claimedBy: earlierId, marketId: MARKET.id, basketDigest: basketDigest(preview.offers),
  basketContentsDigest: basketContentsDigest(preview.offers), orders: [],
  rejected: [{ makerId: preview.offers[0].makerId, code: 'offer_changed' }],
});
const action = { name: 'Send a new request' };
const claimedMessage = 'This request was already sent from your other device.';
const otherMarket = { ...MARKET, id: '00000000-0000-4000-8000-000000000102' };
const originalApiUrl = process.env.EXPO_PUBLIC_API_URL;

function Controls() {
  const { session, setSession } = useApi();
  const { cart } = useBasket();
  return <>
    <LocalizedText>{cart ? `Cart ready for ${session?.personId}` : 'Cart loading'}</LocalizedText>
    <LocalizedText accessibilityRole="button" onPress={() => setSession(otherBuyer)}>Switch buyer</LocalizedText>
  </>;
}

async function setup(receipt: CheckoutResult = canonical, initialLines = lines) {
  const nativeStore = createMobileCheckoutStore('fixture');
  let afterNextCartRead: (() => Promise<void>) | undefined;
  const wrappedStore: PendingCheckoutStore = {
    async transaction(personId, fn) {
      const callback = afterNextCartRead;
      afterNextCartRead = undefined;
      if (!callback) return nativeStore.transaction(personId, fn);
      return nativeStore.transaction(personId, (tx) => fn({
        ...tx,
        async getCart(marketId) {
          const cart = await tx.getCart(marketId);
          await callback();
          return cart;
        },
      }));
    },
  };
  const initial = await getOrCreateCart(nativeStore, buyer.personId, MARKET.id);
  const cart = await replaceCartLines(nativeStore, buyer.personId, initial, initialLines);
  const initialOther = await getOrCreateCart(nativeStore, otherBuyer.personId, MARKET.id);
  const other = await replaceCartLines(nativeStore, otherBuyer.personId, initialOther, lines);
  let return503 = false;
  const checkout = jest.fn(async (body: CheckoutRequest) => {
    if (return503) throw new ApiError(503, 'temporarily_unavailable');
    return fixtureIntent({ clientIntentId: body.clientIntentId, marketId: body.marketId,
      basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef });
  });
  const client = fakeClient({
    checkout,
    preview: jest.fn(async () => ({ ...preview, marketId: MARKET.id })),
    recentIntents: jest.fn(async () => ({ matches: [], since: canonical.createdAt, serverNow: canonical.createdAt })),
    intent: jest.fn(async (id) => {
      if (id === earlierId) return receipt;
      throw new ApiError(404, 'intent_not_found');
    }),
  });
  const tree = ({ basket = false, visible = true, selectedClient = client, market = MARKET,
    mode = 'fixture', store = wrappedStore, intent = earlierId }: {
    basket?: boolean; visible?: boolean; selectedClient?: ApiClient; market?: Market;
    mode?: ApiMode; store?: PendingCheckoutStore; intent?: string;
  } = {}) => <ApiProvider client={selectedClient} initialSession={buyer} initialMarket={market} mode={mode}>
    <LocaleProvider initial="en"><BasketProvider store={store}><Controls />
      {visible && (basket ? <BasketScreen /> : <CheckoutResultScreen intent={intent} />)}
    </BasketProvider></LocaleProvider>
  </ApiProvider>;
  const view = await render(tree());
  await screen.findByText('Cart ready for ' + buyer.personId);
  if (receipt.marketId === MARKET.id && receipt.clientIntentId === earlierId) {
    await screen.findByRole('button', { name: 'Done' });
  } else {
    await screen.findByTestId('error-banner');
  }
  return {
    view, tree, nativeStore, cart, other,
    checkout, client,
    waitAfterNextCartRead: (callback: () => Promise<void>) => { afterNextCartRead = callback; },
    leavePending: async () => {
      return503 = true;
      await expect(submitCheckoutOnce(client, nativeStore, {
        personId: buyer.personId, draft: cart, paymentMethodRef: 'pm_fake_visa', offers: preview.offers,
      }, () => 'qa-native-pending-key')).rejects.toMatchObject({ status: 503 });
      return503 = false;
      return nativeStore.transaction(buyer.personId, tx => tx.getPending());
    },
    saved: (personId = buyer.personId, marketId = MARKET.id) => getOrCreateCart(nativeStore, personId, marketId),
  };
}

beforeEach(() => { jest.clearAllMocks(); });
afterEach(() => {
  if (originalApiUrl === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = originalApiUrl;
});

it('does not advance, navigate or replay a checkout when an earlier result is opened with durable pending consent', async () => {
  const view = await setup();
  const pending = await view.leavePending();
  expect(pending?.key).toBe('qa-native-pending-key');
  expect(view.checkout).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', action));
  const generation = (await view.saved()).generation;
  const routes = router.replace.mock.calls.map(([url]: [string]) => url);
  if (routes.includes('/basket')) {
    await view.view.rerender(view.tree({ basket: true }));
    await waitFor(() => expect(view.checkout).toHaveBeenCalledTimes(2));
  }
  expect({
    generation, routes, checkoutCalls: view.checkout.mock.calls.length,
    pending: await view.nativeStore.transaction(buyer.personId, tx => tx.getPending()),
  }).toEqual({ generation: view.cart.generation, routes: [], checkoutCalls: 1, pending });
});

it('does not bind the old receipt to a cart edited in persistent storage after the receipt was displayed', async () => {
  const view = await setup();
  const edited = await replaceCartLines(view.nativeStore, buyer.personId, view.cart, lines.map(line => ({ ...line, quantity: line.quantity + 1 })));
  await fireEvent.press(screen.getByRole('button', action));
  const saved = await view.saved();
  expect({ version: saved.version, generation: saved.generation, repeatOf: saved.repeatOf, routes: router.replace.mock.calls })
    .toEqual({ version: edited.version, generation: edited.generation, repeatOf: undefined, routes: [] });
});

const ineligibleReceipts: [string, CheckoutResult][] = [
  ['foreign market', { ...canonical, marketId: otherMarket.id }],
  ['wrong intent', { ...canonical, clientIntentId: fixtureIntent().clientIntentId }],
  ['different basket', { ...canonical, basketContentsDigest: basketContentsDigest(preview.offers.map(offer => ({
    ...offer, lines: offer.lines.map(line => ({ ...line, quantity: line.quantity + 1 })),
  }))) }],
  ['legacy receipt for another listing version', { ...canonical, basketContentsDigest: undefined, basketDigest: basketDigest([{ makerId: 'a', lines: [{ listingVersionId: 'prior-v1', quantity: 1 }] }]) }],
  ['charged order', { ...canonical, orders: [{ ...fixtureIntent().orders[0], chargedMinor: 2120 }] }],
  ['processing receipt', { ...canonical, status: 'processing', pendingMakers: ['a'] }],
  ['pending maker', { ...canonical, pendingMakers: ['a'] }],
  ['receipt requiring attention', { ...canonical, status: 'needs_attention', needsAttention: [{ makerId: 'a', status: 'needs_attention', chargedMinor: 0 }] }],
  ['revision', { ...canonical, revises: { clientIntentId: fixtureIntent().clientIntentId, makerId: 'a', offerDigest: preview.offers[0].digest } }],
  ['root receipt with a revision', { ...canonical, revisedBy: [{ clientIntentId: fixtureIntent().clientIntentId, makerId: 'a', offerDigest: preview.offers[0].digest }] }],
];
it.each(ineligibleReceipts)('does not offer a repeat for a %s', async (_scope, receipt) => {
  const view = await setup(receipt);
  const button = screen.queryByRole('button', action);
  if (button) await fireEvent.press(button);
  const saved = await view.saved();
  expect({ offered: Boolean(button), generation: saved.generation, repeatOf: saved.repeatOf, routes: router.replace.mock.calls })
    .toEqual({ offered: false, generation: view.cart.generation, repeatOf: undefined, routes: [] });
});

it('does not offer a repeat for an empty cart', async () => {
  const view = await setup(canonical, []);
  expect(screen.queryByRole('button', action)).toBeNull();
  expect(await view.saved()).toEqual(view.cart);
  expect(view.checkout).not.toHaveBeenCalled();
});

it('pending consent that locks the store first is preserved, even when repeat is pressed before it commits', async () => {
  const view = await setup();
  const held = deferred<void>();
  const entered = deferred<void>();
  const setItem = jest.mocked(AsyncStorage.setItem);
  const save = setItem.getMockImplementation()!;
  setItem.mockImplementationOnce(async (key, value) => {
    entered.resolve();
    await held.promise;
    return save(key, value);
  });

  const consent = view.leavePending();
  await entered.promise;
  await fireEvent.press(screen.getByRole('button', action));
  await act(async () => { held.resolve(); await consent; });
  const pending = await consent;
  expect(pending?.key).toBe('qa-native-pending-key');
  expect(pending?.body).toEqual(view.checkout.mock.calls[0][0]);
  expect(await screen.findByTestId('error-banner')).toBeTruthy();
  expect(await view.saved()).toEqual(view.cart);
  expect(router.replace).not.toHaveBeenCalled();
  expect(view.checkout).toHaveBeenCalledTimes(1);
});

it('repeat that locks the store first makes concurrent consent for the old cart stale', async () => {
  const view = await setup();
  const held = deferred<void>();
  const entered = deferred<void>();
  view.waitAfterNextCartRead(() => { entered.resolve(); return held.promise; });
  const repeat = screen.getByRole('button', action);
  await fireEvent.press(repeat);
  await entered.promise;
  await fireEvent.press(repeat);
  const stale = expect(submitCheckoutOnce(view.client, view.nativeStore, {
    personId: buyer.personId, draft: view.cart, paymentMethodRef: 'pm_fake_visa', offers: preview.offers,
  })).rejects.toMatchObject({ code: 'cart_changed' });

  await act(async () => { held.resolve(); await stale; });
  await waitFor(() => expect(router.replace).toHaveBeenCalledTimes(1));
  expect(await view.saved()).toEqual({ ...view.cart, generation: view.cart.generation + 1, repeatOf: earlierId });
  expect(await view.nativeStore.transaction(buyer.personId, tx => tx.getPending())).toBeNull();
  expect(view.checkout).not.toHaveBeenCalled();
});

it.each(['read', 'write'])('a failed durable %s leaves the cart untouched and prevents repeat navigation', async (operation) => {
  const view = await setup();
  const failure = new Error('Synthetic storage failure');
  if (operation === 'read') jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(failure);
  else jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(failure);
  await fireEvent.press(screen.getByRole('button', action));
  await screen.findByTestId('error-banner');
  expect(await view.saved()).toEqual(view.cart);
  expect(router.replace).not.toHaveBeenCalled();
  expect(view.checkout).not.toHaveBeenCalled();
});

it.each([
  ['canonical contents', { ...canonical, basketDigest: basketDigest([{ makerId: 'a', lines: [{ listingVersionId: 'prior-v1', quantity: 1 }] }]) }],
  ['legacy exact version', { ...canonical, basketContentsDigest: undefined, claimedBy: undefined }],
] as const)('valid %s repeats only after a fresh review and placement following reload', async (_binding, receipt) => {
  const view = await setup(receipt);
  await fireEvent.press(screen.getByRole('button', action));
  expect(await view.saved()).toMatchObject({
    cartId: view.cart.cartId, generation: view.cart.generation + 1, repeatOf: earlierId, lines,
  });
  expect(router.replace).toHaveBeenCalledWith('/basket');
  expect(view.checkout).not.toHaveBeenCalled();
  await view.view.unmount();
  await render(view.tree({ basket: true, store: createMobileCheckoutStore('fixture') }));
  expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  await fireEvent.press(await screen.findByRole('radio', { name: 'Test card that succeeds' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Review request' }));
  expect(view.checkout).not.toHaveBeenCalled();
  await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
  await waitFor(() => expect(view.checkout).toHaveBeenCalledTimes(1));
  const [body] = view.checkout.mock.calls[0];
  expect(body).toMatchObject({ marketId: MARKET.id, repeatOf: earlierId, paymentMethodRef: 'pm_fake_visa' });
  expect(body.clientIntentId).not.toBe(earlierId);
});

it('keeps Send again for a tracked own rejection and uses the original controller for fresh review', async () => {
  const view = await setup();
  view.checkout.mockImplementationOnce(async (body) => fixtureIntent({
    clientIntentId: body.clientIntentId, marketId: body.marketId, basketDigest: body.basketDigest,
    paymentMethodRef: body.paymentMethodRef, orders: [], rejected: canonical.rejected,
  }));
  await view.view.rerender(view.tree({ basket: true }));
  await fireEvent.press(await screen.findByRole('radio', { name: 'Test card that succeeds' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Review request' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
  await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
  const [original] = view.checkout.mock.calls[0];

  await view.view.rerender(view.tree({ intent: original.clientIntentId }));
  expect(screen.queryByRole('button', action)).toBeNull();
  await fireEvent.press(await screen.findByRole('button', { name: 'Send again' }));
  expect(await screen.findByRole('button', { name: 'Place request' })).toBeTruthy();
  expect(await view.saved()).toEqual({ ...view.cart, generation: view.cart.generation + 1, repeatOf: original.clientIntentId });
  expect(view.checkout).toHaveBeenCalledTimes(1);
});

it.each(['buyer', 'client', 'market', 'backend', 'intent', 'unmount'] as const)('does not mutate or navigate when %s changes after the transaction reads the cart', async (change) => {
  const view = await setup();
  if (change === 'backend') {
    process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000';
    await view.view.rerender(view.tree({ mode: 'real' }));
    await screen.findByRole('button', action);
  }
  const held = deferred<void>();
  const started = deferred<void>();
  view.waitAfterNextCartRead(() => { started.resolve(); return held.promise; });
  await fireEvent.press(screen.getByRole('button', action));
  await started.promise;
  if (change === 'buyer') {
    await fireEvent.press(screen.getByRole('button', { name: 'Switch buyer' }));
    await screen.findByText('Cart ready for ' + otherBuyer.personId);
  } else {
    if (change === 'backend') process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3001';
    const next = {
      client: { selectedClient: fakeClient({ intent: jest.fn(async () => { throw new ApiError(404, 'intent_not_found'); }) }) },
      market: { market: otherMarket },
      backend: { mode: 'real' as const },
      intent: { intent: fixtureIntent().clientIntentId },
      unmount: { visible: false },
    }[change];
    await view.view.rerender(view.tree(next));
  }
  await act(async () => { held.resolve(); });
  expect(await view.saved()).toEqual(view.cart);
  expect(await view.saved(otherBuyer.personId)).toEqual(view.other);
  expect(router.replace).not.toHaveBeenCalled();
  expect(view.checkout).not.toHaveBeenCalled();
});

it('a write already sent to native storage cannot navigate a different buyer when it completes', async () => {
  const view = await setup();
  const held = deferred<void>();
  const entered = deferred<void>();
  const setItem = jest.mocked(AsyncStorage.setItem);
  const save = setItem.getMockImplementation()!;
  setItem.mockImplementationOnce(async (key, value) => {
    entered.resolve();
    await held.promise;
    return save(key, value);
  });
  await fireEvent.press(screen.getByRole('button', action));
  await entered.promise;
  await fireEvent.press(screen.getByRole('button', { name: 'Switch buyer' }));
  await screen.findByText('Cart ready for ' + otherBuyer.personId);
  await act(async () => { held.resolve(); });
  expect(await view.saved()).toEqual({ ...view.cart, generation: view.cart.generation + 1, repeatOf: earlierId });
  expect(await view.saved(otherBuyer.personId)).toEqual(view.other);
  expect(router.replace).not.toHaveBeenCalled();
  expect(view.checkout).not.toHaveBeenCalled();
});

it.each(['visible receipt', 'held receipt response'])('does not show the prior buyer’s %s when the current buyer is denied', async (scenario) => {
  process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000';
  const nativeStore = createMobileCheckoutStore('real', process.env.EXPO_PUBLIC_API_URL);
  const initial = await getOrCreateCart(nativeStore, buyer.personId, MARKET.id);
  await replaceCartLines(nativeStore, buyer.personId, initial, lines);
  const held = deferred<void>();
  const served: string[] = [];
  const transport = jest.mocked(expoFetch);
  transport.mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const authorization = new Headers(init?.headers).get('authorization');
    if (path !== `/v1/checkout-intents/${earlierId}`) throw new Error(`Unexpected request: ${path}`);
    served.push(authorization ?? 'anonymous');
    const allowed = authorization === `Bearer ${buyer.token}`;
    if (allowed && scenario === 'held receipt response') await held.promise;
    const response = Response.json(allowed ? canonical : { error: { code: 'intent_not_found' } }, { status: allowed ? 200 : 404 });
    return response as Awaited<ReturnType<typeof expoFetch>>;
  });

  await render(<ApiProvider initialSession={buyer} initialMarket={MARKET}>
    <LocaleProvider initial="en"><BasketProvider><Controls /><CheckoutResultScreen intent={earlierId} /></BasketProvider></LocaleProvider>
  </ApiProvider>);
  await waitFor(() => expect(served).toEqual([`Bearer ${buyer.token}`]));
  if (scenario === 'visible receipt') {
    await screen.findByText(claimedMessage);
    await screen.findByRole('button', action);
  }
  await fireEvent.press(screen.getByRole('button', { name: 'Switch buyer' }));
  await screen.findByTestId('error-banner');
  await act(async () => { held.resolve(); });
  expect(served).toEqual([`Bearer ${buyer.token}`, `Bearer ${otherBuyer.token}`]);
  expect(screen.queryByText(claimedMessage)).toBeNull();
  expect(screen.queryByRole('button', action)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  expect(router.replace).not.toHaveBeenCalled();
});
