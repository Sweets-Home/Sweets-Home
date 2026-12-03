import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  createApiClient, fixtureIntent, fixturePreview, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  type CheckoutRequest, type PendingCheckoutStore,
} from '@sah/contracts';
import { beforeEach, expect, it, vi } from 'vitest';
import { BasketProvider } from '../lib/cart';
import { LocaleProvider } from '../lib/locale';
import { BasketPage } from './purchase';

const mocks = vi.hoisted(() => ({
  api: {}, store: null as PendingCheckoutStore | null, push: vi.fn(), refresh: vi.fn(),
}));
vi.mock('../lib/api', () => ({ useApi: () => mocks.api }));
vi.mock('@sah/contracts/indexeddb', () => ({ indexedDbCheckoutStore: () => mocks.store }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock('../lib/cart', async (load) => {
  const cart = await load<typeof import('../lib/cart')>();
  return { ...cart, useBasket: () => ({ ...cart.useBasket(), refresh: mocks.refresh }) };
});

beforeEach(() => { mocks.push.mockReset(); mocks.refresh.mockReset(); });

const market = { id: 'm1', checkoutEnabled: true, currency: 'USD', currencyExponent: 2 };
const preview = fixturePreview();
const buyer = { personId: 'placement-buyer', grants: [{ role: 'customer' }] };
const lines = preview.offers.flatMap((offer) => offer.lines.map((line) => ({
  listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId, makerName: 'Fixture maker',
  title: line.title, unitPriceMinor: line.unitPriceMinor, currency: offer.currency, quantity: line.quantity,
})));

function defer<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { promise, release };
}

async function startPlacing() {
  const store = memoryCheckoutStore();
  mocks.store = store;
  const initial = await getOrCreateCart(store, buyer.personId, market.id);
  await replaceCartLines(store, buyer.personId, initial, lines);
  const posted = defer<CheckoutRequest>();
  const reply = defer<Response>();
  const post = vi.fn((body: CheckoutRequest) => { posted.release(body); return reply.promise; });
  const client = createApiClient({
    baseUrl: 'https://fixture.invalid', getToken: () => 'synthetic',
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === '/v1/checkout/preview') return Response.json(preview);
      if (path === '/v1/checkout-intents/recent') {
        return Response.json({ matches: [], since: fixtureIntent().createdAt, serverNow: fixtureIntent().createdAt });
      }
      if (path === '/v1/checkouts' && init?.method === 'POST') return post(JSON.parse(String(init.body)));
      throw new Error('Unexpected path ' + path);
    },
  });
  Object.assign(mocks.api, { person: buyer, restoring: false, market, marketId: market.id, mode: 'fixture',
    storage: undefined, client });
  const tree = () => <LocaleProvider locale="en"><BasketProvider><BasketPage /></BasketProvider></LocaleProvider>;
  const page = render(tree());
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Place request' }));
  const body = await posted.promise;
  expect(post).toHaveBeenCalledTimes(1);
  expect(await store.transaction(buyer.personId, (tx) => tx.getPending())).toMatchObject({ body });
  expect(mocks.push).not.toHaveBeenCalled();
  const response = fixtureIntent({ clientIntentId: body.clientIntentId, marketId: body.marketId,
    basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef });
  return { store, reply, response, client, page, tree };
}

it('navigates as soon as the checkout result is durable, while the follow-up basket refresh is still pending', async () => {
  const cleanup = defer<void>();
  mocks.refresh.mockReturnValue(cleanup.promise);
  const { store, reply, response } = await startPlacing();
  await act(async () => { reply.release(Response.json(response, { status: 201 })); });
  const saved = await store.transaction(buyer.personId, (tx) => tx.getResult(response.clientIntentId));
  expect(saved).toMatchObject({ result: { clientIntentId: response.clientIntentId, orders: response.orders } });
  expect(await store.transaction(buyer.personId, (tx) => tx.getPending())).toBeNull();
  expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/en/checkout-result?intent=' + response.clientIntentId);
  expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(true);
  await act(async () => { cleanup.release(); });
  expect(mocks.push).toHaveBeenCalledTimes(1);
});

it('keeps an ambiguous placement recoverable and does not navigate or refresh without a received result', async () => {
  const { store, reply, response } = await startPlacing();
  await act(async () => { reply.release(Response.json({ error: { code: 'temporarily_unavailable' } }, { status: 503 })); });
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(await store.transaction(buyer.personId, (tx) => tx.getPending())).toMatchObject({
    body: { clientIntentId: response.clientIntentId },
  });
  expect(mocks.push).not.toHaveBeenCalled();
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it.each(['person', 'client', 'market', 'backend'] as const)('ignores a durable reply belonging to the previous %s', async (change) => {
  mocks.refresh.mockResolvedValue(undefined);
  const { reply, response, client, page, tree } = await startPlacing();
  if (change === 'person') Object.assign(mocks.api, { person: { ...buyer, personId: 'other-buyer' } });
  if (change === 'client') Object.assign(mocks.api, { client: { ...client } });
  if (change === 'market') Object.assign(mocks.api, { market: { ...market, id: 'm2' }, marketId: 'm2' });
  if (change === 'backend') Object.assign(mocks.api, { storage: { scope: 'new-fixture-backend', cartChannel: 'test-other-channel' } });
  page.rerender(tree());
  await act(async () => { reply.release(Response.json(response, { status: 201 })); });
  expect(mocks.push).not.toHaveBeenCalled();
  expect(mocks.refresh).not.toHaveBeenCalled();
});
