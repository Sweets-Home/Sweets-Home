import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ApiError, createApiClient, fixtureIntent, fixturePreview, getOrCreateCart, memoryCheckoutStore, replaceCartLines, submitCheckoutOnce,
  type BasketLine, type CheckoutRequest, type CheckoutResult, type CheckoutStoreTransaction, type PendingCheckout, type PendingCheckoutStore,
} from '@sah/contracts';
import { basketContentsDigest } from '@sah/domain';
import { beforeEach, expect, it, vi } from 'vitest';
import { BasketProvider } from '../lib/cart';
import { LocaleProvider } from '../lib/locale';
import { BasketPage, CheckoutResultPage } from './purchase';

const mocks = vi.hoisted(() => ({ api: {}, store: null as PendingCheckoutStore | null, push: vi.fn() }));
vi.mock('../lib/api', () => ({ useApi: () => mocks.api }));
vi.mock('@sah/contracts/indexeddb', () => ({ indexedDbCheckoutStore: () => mocks.store }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }));

beforeEach(() => { mocks.push.mockReset(); });

const market = { id: 'm1', checkoutEnabled: true, currency: 'USD', currencyExponent: 2 };
const preview = fixturePreview();
const buyer = { personId: 'repeat-buyer', grants: [{ role: 'customer' }] };
const lines: BasketLine[] = preview.offers.flatMap((offer) => offer.lines.map((line) => ({
  listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId, makerName: 'Fixture maker',
  title: line.title, unitPriceMinor: line.unitPriceMinor, currency: offer.currency, quantity: line.quantity,
})));
const canonical = fixtureIntent({
  orders: [], rejected: [{ makerId: preview.offers[0].makerId, code: 'offer_changed' }],
  basketContentsDigest: basketContentsDigest(preview.offers),
});
const newRequest = { name: 'Send a new request' };

async function openReceipt(receipt: CheckoutResult = canonical, cartLines = lines, child?: CheckoutResult) {
  const underlying = memoryCheckoutStore();
  let afterTransaction: (() => Promise<void>) | undefined;
  let beforeTransaction: (() => Promise<void>) | undefined;
  const store: PendingCheckoutStore = {
    async transaction<T>(personId: string, run: (tx: CheckoutStoreTransaction) => Promise<T>) {
      const before = beforeTransaction;
      beforeTransaction = undefined;
      if (before) await before();
      const after = afterTransaction;
      afterTransaction = undefined;
      const value = await underlying.transaction(personId, run);
      if (after) await after();
      return value;
    },
  };
  mocks.store = store;
  const initial = await getOrCreateCart(store, buyer.personId, market.id);
  const original = await replaceCartLines(store, buyer.personId, initial, cartLines);
  const posts: CheckoutRequest[] = [];
  const previewCalls = vi.fn();
  const client = createApiClient({
    baseUrl: 'https://fixture.invalid', getToken: () => 'synthetic',
    fetchImpl: async (request, init) => {
      const path = new URL(String(request)).pathname;
      if (path === '/v1/checkout/preview') { previewCalls(); return Response.json(preview); }
      if (path === '/v1/checkout-intents/recent') {
        return Response.json({ matches: [receipt], since: receipt.createdAt, serverNow: receipt.createdAt });
      }
      if (path === '/v1/checkouts' && init?.method === 'POST') {
        const body: CheckoutRequest = JSON.parse(String(init.body));
        posts.push(body);
        return Response.json(fixtureIntent({
          clientIntentId: body.clientIntentId, basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef,
        }), { status: 201 });
      }
      if (path === '/v1/checkout-intents/' + receipt.clientIntentId) return Response.json(receipt);
      if (child && path === '/v1/checkout-intents/' + child.clientIntentId) return Response.json(child);
      if (path.startsWith('/v1/checkout-intents/')) {
        return Response.json({ error: { code: 'intent_not_found' } }, { status: 404 });
      }
      throw new Error('Unexpected route ' + path);
    },
  });
  Object.assign(mocks.api, { person: buyer, restoring: false, client, market, mode: 'fixture', marketId: market.id });
  const tree = (basket = false) => <LocaleProvider locale="en"><BasketProvider>
    {basket ? <BasketPage /> : <CheckoutResultPage intent={receipt.clientIntentId} />}
  </BasketProvider></LocaleProvider>;
  const page = render(tree());
  await screen.findByRole('button', { name: 'Continue browsing' });
  const pending = () => underlying.transaction(buyer.personId, (tx) => tx.getPending());
  return {
    client, original, page, tree, posts, previewCalls,
    pending,
    saved: () => getOrCreateCart(underlying, buyer.personId, market.id),
    async leavePendingFromOtherTab() {
      const checkout = vi.fn(async () => { throw new ApiError(503, 'temporarily_unavailable'); });
      try {
        await submitCheckoutOnce({ checkout, intent: client.intent }, underlying, {
          personId: buyer.personId, draft: original, paymentMethodRef: 'pm_fake_visa', offers: preview.offers,
        }, () => 'second-tab-key');
      } catch (error) {
        if (error instanceof ApiError && error.code === 'cart_changed') {
          // The earlier repeat can win the transaction, invalidating the competing tab's draft.
          expect(checkout).not.toHaveBeenCalled();
          return null;
        }
        expect(error).toMatchObject({ status: 503, code: 'temporarily_unavailable' });
        expect(checkout).toHaveBeenCalledExactlyOnceWith(expect.any(Object), { idempotencyKey: 'second-tab-key' });
        const attempt = await pending();
        expect(attempt).toMatchObject({ key: 'second-tab-key', draft: {
          cartId: original.cartId, generation: original.generation, version: original.version,
        } });
        return attempt;
      }
      throw new Error('Expected the second tab to leave a pending attempt or encounter a stale draft');
    },
    afterNextTransaction: (task: () => Promise<void>) => { afterTransaction = task; },
    beforeNextTransaction: (task: () => Promise<void>) => { beforeTransaction = task; },
    editStoredCart: (next: BasketLine[]) => replaceCartLines(underlying, buyer.personId, original, next),
  };
}

it.each(['claimed', 'legacy'] as const)('starts one durable repeat from a %s receipt, then requires fresh review and explicit placement', async (kind) => {
  const result = kind === 'claimed' ? { ...canonical, claimedBy: canonical.clientIntentId }
    : { ...canonical, basketContentsDigest: undefined };
  const setup = await openReceipt(result);
  const start = await screen.findByRole('button', newRequest);
  act(() => { fireEvent.click(start); fireEvent.click(start); });
  await act(async () => {});
  expect(mocks.push).toHaveBeenCalledExactlyOnceWith('/en/basket');
  expect(await setup.saved()).toMatchObject({
    cartId: setup.original.cartId, version: setup.original.version, generation: setup.original.generation + 1,
    repeatOf: canonical.clientIntentId, lines,
  });
  expect(setup.posts).toEqual([]);
  expect(setup.previewCalls).not.toHaveBeenCalled();

  setup.page.rerender(setup.tree(true));
  const review = await screen.findByRole('button', { name: 'Review' });
  await waitFor(() => expect((review as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  fireEvent.click(review);
  const place = await screen.findByRole('button', { name: 'Place request' });
  expect(setup.posts).toEqual([]);
  fireEvent.click(place);
  await act(async () => {});
  expect(setup.posts).toHaveLength(1);
  expect(setup.posts[0]).toMatchObject({ repeatOf: canonical.clientIntentId, marketId: market.id, paymentMethodRef: 'pm_fake_visa' });
  expect(setup.posts[0].clientIntentId).not.toBe(canonical.clientIntentId);
});

const revision = { clientIntentId: 'later-revision', makerId: preview.offers[0].makerId, offerDigest: preview.offers[0].digest };
it.each<[string, CheckoutResult, BasketLine[]?]>([
  ['placed', fixtureIntent({ rejected: canonical.rejected })],
  ['processing', { ...canonical, status: 'processing' }],
  ['pending maker', { ...canonical, pendingMakers: [preview.offers[0].makerId] }],
  ['checkout attention', { ...canonical, status: 'needs_attention',
    needsAttention: [{ makerId: preview.offers[0].makerId, status: 'needs_attention', chargedMinor: 0 }] }],
  ['revision', { ...canonical, revises: revision }],
  ['a different market', { ...canonical, marketId: 'm2' }],
  ['a different basket', canonical, lines.map((line) => ({ ...line, quantity: line.quantity + 1 }))],
  ['a legacy basket with different listing versions', { ...canonical, basketContentsDigest: undefined },
    lines.map((line) => ({ ...line, versionId: 'different-version' }))],
  ['an empty basket', canonical, []],
])('withholds the new-request action for %s', async (_label, receipt, cartLines) => {
  if (receipt.marketId !== market.id) {
    const store = memoryCheckoutStore();
    mocks.store = store;
    Object.assign(mocks.api, { person: buyer, restoring: false, market, mode: 'fixture', marketId: market.id,
      client: { intent: async () => receipt } });
    render(<LocaleProvider locale="en"><BasketProvider><CheckoutResultPage intent={receipt.clientIntentId} /></BasketProvider></LocaleProvider>);
    await screen.findByRole('alert');
  } else await openReceipt(receipt, cartLines);
  expect(screen.queryByRole('button', newRequest)).toBeNull();
  expect(mocks.push).not.toHaveBeenCalled();
});

it('withholds the action when the base rejection already has a linked revision', async () => {
  const child = fixtureIntent({ clientIntentId: revision.clientIntentId,
    revises: { ...revision, clientIntentId: canonical.clientIntentId } });
  await openReceipt({ ...canonical, revisedBy: [revision] }, lines, child);
  expect(screen.queryByRole('button', newRequest)).toBeNull();
});

it('matches canonical basket contents across listing versions', async () => {
  await openReceipt(canonical, lines.map((line) => ({ ...line, versionId: 'different-version' })));
  expect(screen.getByRole('button', newRequest)).toBeTruthy();
});

it('rejects a stale stored cart and leaves the buyer on the receipt', async () => {
  const setup = await openReceipt();
  const updated = await setup.editStoredCart(lines.map((line) => ({ ...line, quantity: line.quantity + 1 })));
  fireEvent.click(screen.getByRole('button', newRequest));
  await screen.findByRole('alert');
  expect(mocks.push).not.toHaveBeenCalled();
  expect(setup.posts).toEqual([]);
  expect(await setup.saved()).toEqual(updated);
});

it('keeps the receipt usable after storage fails without advancing a generation or posting', async () => {
  const setup = await openReceipt();
  setup.beforeNextTransaction(async () => { throw new Error('storage unavailable'); });
  fireEvent.click(screen.getByRole('button', newRequest));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', newRequest)).toBeTruthy();
  expect(mocks.push).not.toHaveBeenCalled();
  expect(await setup.saved()).toEqual(setup.original);
  expect(setup.posts).toEqual([]);
});

it.each(['person', 'client', 'market', 'backend'] as const)('ignores late repeat preparation after the %s changes', async (change) => {
  const setup = await openReceipt();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  setup.beforeNextTransaction(() => held);
  fireEvent.click(screen.getByRole('button', newRequest));
  if (change === 'person') Object.assign(mocks.api, { person: { ...buyer, personId: 'other-buyer' } });
  if (change === 'client') Object.assign(mocks.api, { client: { ...setup.client } });
  if (change === 'market') Object.assign(mocks.api, { market: { ...market, id: 'm2' }, marketId: 'm2' });
  if (change === 'backend') Object.assign(mocks.api, { storage: { scope: 'new-fixture-backend', cartChannel: 'test-other-channel' } });
  setup.page.rerender(setup.tree());
  await act(async () => { release(); });
  expect(mocks.push).not.toHaveBeenCalled();
  expect(setup.posts).toEqual([]);
});

it('serializes a rejected-receipt repeat against another tab committing pending consent', async () => {
  const interleaved = await openReceipt();
  let concurrentAttempt: PendingCheckout | null = null;
  interleaved.afterNextTransaction(async () => {
    concurrentAttempt = await interleaved.leavePendingFromOtherTab();
  });
  fireEvent.click(screen.getByRole('button', newRequest));
  await act(async () => {});
  const cart = await interleaved.saved();
  const routes = mocks.push.mock.calls.map(([url]) => url);
  if (routes.includes('/en/basket')) {
    interleaved.page.rerender(interleaved.tree(true));
    await act(async () => {});
  }
  expect({
    generation: cart.generation, repeatOf: cart.repeatOf, routes,
    pending: await interleaved.pending(), browserPosts: interleaved.posts,
  }).toEqual(concurrentAttempt ? {
    generation: interleaved.original.generation, repeatOf: undefined, routes: [], pending: concurrentAttempt, browserPosts: [],
  } : {
    generation: interleaved.original.generation + 1, repeatOf: canonical.clientIntentId, routes: ['/en/basket'],
    pending: null, browserPosts: [],
  });
  interleaved.page.unmount();
  mocks.push.mockClear();

  const pendingFirst = await openReceipt();
  let originalAttempt: PendingCheckout | null = null;
  pendingFirst.beforeNextTransaction(async () => {
    originalAttempt = await pendingFirst.leavePendingFromOtherTab();
  });
  fireEvent.click(screen.getByRole('button', newRequest));
  expect((await screen.findByRole('alert')).textContent).toContain('An earlier request for this basket is still on record.');
  expect(originalAttempt).not.toBeNull();
  expect(await pendingFirst.saved()).toEqual(pendingFirst.original);
  expect(await pendingFirst.pending()).toEqual(originalAttempt);
  expect(mocks.push).not.toHaveBeenCalled();
  expect(pendingFirst.posts).toEqual([]);
});
