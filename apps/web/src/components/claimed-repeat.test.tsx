import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  createApiClient, fixtureIntent, fixturePreview, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  type BasketLine, type CheckoutRequest, type CheckoutResult, type CheckoutStoreTransaction, type PendingCheckoutStore,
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
  let beforeTransaction: (() => Promise<void>) | undefined;
  const store: PendingCheckoutStore = {
    async transaction<T>(personId: string, run: (tx: CheckoutStoreTransaction) => Promise<T>) {
      const before = beforeTransaction;
      beforeTransaction = undefined;
      if (before) await before();
      return underlying.transaction(personId, run);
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
      throw new Error('Unexpected route ' + path);
    },
  });
  Object.assign(mocks.api, { person: buyer, restoring: false, client, market, mode: 'fixture', marketId: market.id });
  const tree = (basket = false) => <LocaleProvider locale="en"><BasketProvider>
    {basket ? <BasketPage /> : <CheckoutResultPage intent={receipt.clientIntentId} />}
  </BasketProvider></LocaleProvider>;
  const page = render(tree());
  await screen.findByRole('button', { name: 'Continue browsing' });
  return {
    client, original, page, tree, posts, previewCalls,
    saved: () => getOrCreateCart(underlying, buyer.personId, market.id),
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
