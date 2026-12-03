import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  addToBasket, ApiError, createApiClient, Discovery, fixtureIntent, fixtureMixedPreview, getOrCreateCart, memoryCheckoutStore, replaceCartLines, revisionOf,
  submitCheckoutOnce, type CheckoutRequest, type CheckoutResult, type PendingCheckoutStore,
} from '@sah/contracts';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { BasketProvider } from '../lib/cart';
import { LocaleProvider } from '../lib/locale';
import { createSandboxHandler } from '../lib/sandbox';
import { BasketPage, CheckoutResultPage } from './purchase';

const mocks = vi.hoisted(() => ({
  api: {}, store: null as PendingCheckoutStore | null, push: vi.fn<(path: string) => void>(),
}));
vi.mock('../lib/api', () => ({ useApi: () => mocks.api }));
vi.mock('@sah/contracts/indexeddb', () => ({ indexedDbCheckoutStore: () => mocks.store }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));

const buyer = { personId: 'recovery-buyer', grants: [{ role: 'customer' }] };
const market = { id: 'm1', checkoutEnabled: true, currency: 'USD', currencyExponent: 2 };
const cardKey = `sah.sandbox.card:${buyer.personId}`;
const originalCard = 'pm_fake_visa';
const preview = fixtureMixedPreview();
const lines = preview.offers.flatMap((offer) => offer.lines.map((line) => ({
  listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId, makerName: offer.makerId,
  title: line.title, unitPriceMinor: line.unitPriceMinor, currency: offer.currency, quantity: line.quantity,
})));
const basketRoute = '/en/basket';
const resultRoute = (id: string) => `/en/checkout-result?intent=${encodeURIComponent(id)}`;
const review = { name: 'Review' };
const recover = { name: 'Recover earlier request' };

afterEach(() => { mocks.push.mockReset(); sessionStorage.removeItem(cardKey); });

it('shows the old and new public pickup locality beside the server-priced review before Place request', async () => {
  const store = memoryCheckoutStore();
  mocks.store = store;
  const sandbox = createSandboxHandler();
  const discovered = await sandbox(new Request('https://fixture.invalid/v1/discovery'));
  const { listings } = Discovery.parse(await discovered.json());
  const initial = await getOrCreateCart(store, buyer.personId, market.id);
  await replaceCartLines(store, buyer.personId, initial, listings.reduce<ReturnType<typeof addToBasket>>(
    (basket, listing) => addToBasket(basket, listing), [],
  ));
  const quote = fixtureMixedPreview();
  const [makerA] = quote.offers;
  makerA.pickup.locality = 'Nottingham, MD';
  makerA.serviceFeeMinor = makerA.lines[0].serviceFeeMinor = 140;
  makerA.totalMinor = 2140;
  quote.totals[0].totalMinor = 3730;
  const checkout = vi.fn();
  const client = createApiClient({
    baseUrl: 'https://fixture.invalid', getToken: () => 'synthetic',
    fetchImpl: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v1/checkout/preview') return Response.json(quote);
      if (pathname === '/v1/checkout-intents/recent') {
        return Response.json({ matches: [], since: fixtureIntent().createdAt, serverNow: fixtureIntent().createdAt });
      }
      if (pathname === '/v1/checkouts' && init?.method === 'POST') checkout();
      throw new Error('Unexpected path ' + pathname);
    },
  });
  Object.assign(mocks.api, { person: buyer, restoring: false, market, marketId: market.id, mode: 'fixture', client });
  render(<LocaleProvider locale="en"><BasketProvider><BasketPage /></BasketProvider></LocaleProvider>);

  const button = await screen.findByRole('button', review);
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  fireEvent.click(button);
  const terms = within(await screen.findByRole('region', { name: 'Review your request' }));
  const comparison = terms.getByText('Pickup moved from Perry Hall, MD to Nottingham, MD.');
  expect(comparison.parentElement?.textContent).toContain('Review what changed for Harbor & Hearth before you accept:');
  expect(comparison.parentElement?.textContent).not.toContain('Little Date Kitchen');
  expect(terms.getByText(/Kingsville, MD/)).toBeTruthy();
  expect(terms.getAllByText(/\$21\.40/)).toHaveLength(2);
  expect(terms.getByText(/\$15\.90/)).toBeTruthy();
  expect(terms.getByRole('button', { name: 'Place request' })).toBeTruthy();
  expect(checkout).not.toHaveBeenCalled();
  expect(await store.transaction(buyer.personId, (tx) => tx.getPending())).toBeNull();
});

async function openJourney(kind: 'own' | 'earlier') {
  const store = memoryCheckoutStore();
  mocks.store = store;
  const initial = await getOrCreateCart(store, buyer.personId, market.id);
  const original = await replaceCartLines(store, buyer.personId, initial, lines);
  let receipt: CheckoutResult | undefined;
  let ambiguousIntent: string | undefined;
  const lookups = vi.fn();
  const rejected = (body: CheckoutRequest) => fixtureIntent({
    clientIntentId: body.clientIntentId, basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef,
    orders: [], rejected: preview.offers.map((offer) => ({ makerId: offer.makerId, code: 'offer_changed', offer })),
  });
  if (kind === 'earlier') {
    // Reopen the same durable basket after the selected card changed. The stored result belongs to the earlier card.
    await expect(submitCheckoutOnce({
      checkout: async (body) => {
        receipt = rejected(body);
        throw new ApiError(409, 'checkout_rejected', receipt);
      },
      intent: async () => { throw new Error('Unexpected seeding lookup'); },
    }, store, { personId: buyer.personId, draft: original, paymentMethodRef: originalCard, offers: preview.offers }))
      .rejects.toMatchObject({ code: 'checkout_rejected' });
    sessionStorage.setItem(cardKey, 'pm_fake_declined');
  }
  const previewCalls = vi.fn();
  const posts = vi.fn((body: CheckoutRequest) => {
    if (!receipt) {
      receipt = rejected(body);
      return Response.json({ error: { code: 'checkout_rejected', ...receipt } }, { status: 409 });
    }
    return Response.json(fixtureIntent({
      clientIntentId: body.clientIntentId, basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef,
    }), { status: 201 });
  });
  const client = createApiClient({
    baseUrl: 'https://fixture.invalid', getToken: () => 'synthetic',
    fetchImpl: async (input, init) => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === '/v1/checkout/preview') {
        previewCalls();
        const request = JSON.parse(String(init?.body));
        return Response.json({ ...preview, offers: preview.offers.filter((offer) =>
          request.sellers.some((seller: { makerId: string }) => seller.makerId === offer.makerId)) });
      }
      if (pathname === '/v1/checkout-intents/recent') {
        const matches = receipt && receipt.basketDigest === searchParams.get('digest') ? [receipt] : [];
        return Response.json({ matches, since: fixtureIntent().createdAt, serverNow: fixtureIntent().createdAt });
      }
      if (pathname === '/v1/checkouts' && init?.method === 'POST') return posts(JSON.parse(String(init.body)));
      if (pathname.startsWith('/v1/checkout-intents/')) {
        const id = pathname.slice('/v1/checkout-intents/'.length);
        lookups(id);
        if (ambiguousIntent && id === ambiguousIntent) {
          return Response.json({ error: { code: 'temporarily_unavailable' } }, { status: 503 });
        }
        if (id === receipt?.clientIntentId) return Response.json(receipt);
      }
      throw new Error('Unexpected path ' + pathname);
    },
  });
  Object.assign(mocks.api, { person: buyer, restoring: false, market, marketId: market.id, mode: 'fixture', client });

  function Routes() {
    const [path, setPath] = useState(basketRoute);
    mocks.push.mockImplementation(setPath);
    if (path === basketRoute) return <BasketPage />;
    const intent = new URL(path, 'https://fixture.invalid').searchParams.get('intent');
    if (intent) return <CheckoutResultPage intent={intent} />;
    return <button onClick={() => setPath(basketRoute)}>Open basket</button>;
  }

  render(<LocaleProvider locale="en"><BasketProvider><Routes /></BasketProvider></LocaleProvider>);
  if (kind === 'own') {
    const reviewButton = await screen.findByRole('button', review);
    await waitFor(() => expect((reviewButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(reviewButton);
    fireEvent.click(await screen.findByRole('button', { name: 'Place request' }));
  }
  await screen.findByRole('button', { name: 'Continue browsing' });
  const savedReceipt = receipt;
  if (!savedReceipt) throw new Error('Expected a durable fixture receipt');
  const pending = () => store.transaction(buyer.personId, (tx) => tx.getPending());
  return {
    original, receipt: savedReceipt, posts, previewCalls, lookups, pending,
    cart: () => getOrCreateCart(store, buyer.personId, market.id),
    saved: (id: string) => store.transaction(buyer.personId, (tx) => tx.getResult(id)),
    async leaveAmbiguousAttempt() {
      const offer = preview.offers[1];
      const revises = revisionOf(savedReceipt, offer.makerId);
      if (!revises) throw new Error('Expected a revisable maker offer');
      await expect(submitCheckoutOnce({
        checkout: async (body) => {
          ambiguousIntent = body.clientIntentId;
          throw new ApiError(503, 'temporarily_unavailable');
        },
        intent: async () => { throw new Error('Unexpected seeding lookup'); },
      }, store, { personId: buyer.personId, draft: original, paymentMethodRef: originalCard, offers: [offer], revises }))
        .rejects.toMatchObject({ status: 503 });
      const attempt = await pending();
      if (!attempt) throw new Error('Expected an ambiguous revision attempt');
      return attempt;
    },
  };
}

async function leaveAndOpenBasket(whileBrowsing?: () => Promise<void>) {
  fireEvent.click(screen.getByRole('button', { name: 'Continue browsing' }));
  const open = await screen.findByRole('button', { name: 'Open basket' });
  await whileBrowsing?.();
  mocks.push.mockClear();
  await act(async () => { fireEvent.click(open); });
  expect(mocks.push).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: 'Basket' })).toBeTruthy();
}

it('opens the basket after leaving its all-rejected result without advancing the request', async () => {
  const setup = await openJourney('own');
  expect(screen.getAllByText('Not submitted')).toHaveLength(2);
  expect(setup.posts).toHaveBeenCalledTimes(1);
  await leaveAndOpenBasket();

  expect(await setup.cart()).toEqual(setup.original);
  expect(await setup.pending()).toBeNull();
  expect(await setup.saved(setup.receipt.clientIntentId)).toMatchObject({ result: setup.receipt });
  expect(setup.posts).toHaveBeenCalledTimes(1);
  expect(setup.previewCalls).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', review));
  await waitFor(() => expect((screen.getByRole('button', recover) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  expect(setup.previewCalls).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', recover));
  fireEvent.click(await screen.findByRole('button', { name: 'Send again' }));
  const place = await screen.findByRole('button', { name: 'Place request' });
  expect(mocks.push).toHaveBeenCalledExactlyOnceWith(resultRoute(setup.receipt.clientIntentId));
  expect(setup.posts).toHaveBeenCalledTimes(1);
  expect(setup.previewCalls).toHaveBeenCalledTimes(2);
  expect(await setup.cart()).toEqual({
    ...setup.original, generation: setup.original.generation + 1, repeatOf: setup.receipt.clientIntentId,
  });
  fireEvent.click(place);
  await waitFor(() => expect(setup.posts).toHaveBeenCalledTimes(2));
  expect(setup.posts.mock.calls[1][0]).toMatchObject({
    repeatOf: setup.receipt.clientIntentId, paymentMethodRef: originalCard,
  });
  expect(setup.posts.mock.calls[1][0].clientIntentId).not.toBe(setup.receipt.clientIntentId);
});

it('opens an editable basket after leaving an earlier-card result without reusing its consent', async () => {
  const setup = await openJourney('earlier');
  expect(screen.getByText('We finished your earlier request first. Your basket is still here.')).toBeTruthy();
  await leaveAndOpenBasket();

  expect(await setup.cart()).toEqual(setup.original);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Remove ${lines[0].title}` })); });
  await waitFor(async () => expect((await setup.cart()).lines).toEqual(lines.slice(1)));
  await waitFor(() => expect((screen.getByRole('button', review) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('button', recover)).toBeNull();
  fireEvent.click(screen.getByRole('button', review));
  expect(await screen.findByRole('button', { name: 'Place request' })).toBeTruthy();
  expect(await setup.saved(setup.receipt.clientIntentId)).toMatchObject({ result: setup.receipt });
  expect(await setup.pending()).toBeNull();
  expect(setup.posts).not.toHaveBeenCalled();
});

it('recovers a newer ambiguous attempt before letting the buyer review the basket', async () => {
  const setup = await openJourney('earlier');
  await leaveAndOpenBasket(async () => { await setup.leaveAmbiguousAttempt(); });

  const pending = await setup.pending();
  expect(pending?.body.clientIntentId).toBeTruthy();
  expect(pending?.body.clientIntentId).not.toBe(setup.receipt.clientIntentId);
  expect(setup.lookups).toHaveBeenLastCalledWith(pending?.body.clientIntentId);
  expect(screen.getByRole('alert')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', review)); });
  expect(screen.getByRole('button', recover)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  expect(await setup.pending()).toEqual(pending);
  expect(setup.previewCalls).not.toHaveBeenCalled();
  expect(setup.posts).not.toHaveBeenCalled();
});
