import { fixtureIntent, fixtureProcessing, type CheckoutResult, type Order } from '@sah/contracts';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiProvider, useApi } from '../lib/api';
import { BasketProvider } from '../lib/cart';
import { LocaleProvider } from '../lib/locale';
import type { SandboxBackend } from '../lib/sandbox-backend';
import { CheckoutResultPage, MyOrdersPage } from './purchase';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));

const marketA = '00000000-0000-4000-8000-000000000101';
const marketB = '00000000-0000-4000-8000-000000000102';
const buyer = '00000000-0000-4000-8000-000000000021';
const otherBuyer = '00000000-0000-4000-8000-000000000022';
const admittedMaker = '00000000-0000-4000-8000-000000000501';
const pendingMaker = '00000000-0000-4000-8000-000000000502';
const unlistedMaker = '00000000-0000-4000-8000-000000000503';
const backend = { kind: 'real', origin: 'http://127.0.0.1:3100', marketId: marketA } as const;
const receipt = fixtureProcessing({ marketId: marketA, orders: [], rejected: [], pendingMakers: [pendingMaker] });
const admittedOrder = { ...fixtureIntent().orders[0], sellerOrderId: 'maker-a-order', makerId: admittedMaker };
const processing = { ...receipt, orders: [admittedOrder] };
const complete: CheckoutResult = { ...processing, status: 'complete', pendingMakers: [], orders: [admittedOrder, {
  ...admittedOrder, sellerOrderId: 'maker-b-order', makerId: pendingMaker, totalMinor: 1590,
}] };
const detailPath = '/v1/checkout-intents/' + receipt.clientIntentId;
const pages = ['history', 'detail'] as const;
type Page = (typeof pages)[number];

function market(id: string) {
  return { id, code: 'LOCAL', name: 'Test market', currency: 'USD', currencyExponent: 2,
    timezone: 'UTC', languages: ['en', 'ar'], checkoutEnabled: true };
}

function catalog(marketId: string, publicName?: string, otherMakers: [id: string, name: string][] = []) {
  const names: [string, string][] = publicName === undefined ? otherMakers : [[pendingMaker, publicName], ...otherMakers];
  const listings = names.map(([id, name]) => ({
    listingId: `listing-${id}`, versionId: `version-${id}`, title: 'Ghorayeba box',
    description: 'Synthetic listing', priceMinor: 1500, currency: 'USD', portion: '1 box',
    ingredients: [], allergensDeclared: [], crossContact: [], storage: 'Cool',
    methods: ['pickup'], orderTypes: ['ready'], available: 1,
    maker: { id, publicName: name, locality: 'Test town' },
  }));
  return Response.json({ market: market(marketId), listings });
}

const denial = (status: number, code: string) => Response.json({ error: { code } }, { status });

type TransportOptions = {
  discover?: (marketId: string) => Response | Promise<Response>;
  receiptMarket?: () => string;
  readReceipt?: () => CheckoutResult;
  orders?: Order[];
  privateStatus?: 401 | 403 | 404;
};

let transport: ReturnType<typeof mockTransport> | undefined;

function mockTransport({ discover = (id) => catalog(id, 'Maker B Bakery'), receiptMarket = () => marketA,
  readReceipt = () => receipt, orders = [], privateStatus }: TransportOptions = {}) {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const { pathname, searchParams } = new URL(String(input));
    const personId = new Headers(init?.headers).get('authorization')?.replace('Bearer test-', '');
    if (pathname === '/health') return Response.json({ status: 'ok', environment: 'test', build: 'test' });
    if (pathname.startsWith('/v1/markets/')) return Response.json(market(pathname.split('/').at(-1)!));
    if (pathname === '/v1/dev/sessions') {
      const { personId: selected } = JSON.parse(String(init?.body));
      return Response.json({ personId: selected, token: 'test-' + selected });
    }
    if (pathname === '/v1/me' && personId) {
      return Response.json({ personId, displayName: personId, preferredLanguage: 'en', grants: [] });
    }
    if (pathname === '/v1/makers/me') return denial(404, 'maker_not_found');
    if (pathname === '/v1/discovery') return discover(searchParams.get('marketId')!);
    if (!personId) return denial(401, 'unauthenticated');
    if (pathname === '/v1/orders') return Response.json({ orders });
    if (pathname === '/v1/checkout-intents' || pathname === detailPath) {
      if (privateStatus) {
        const codes = { 401: 'unauthenticated', 403: 'missing_grant', 404: 'intent_not_found' };
        return denial(privateStatus, codes[privateStatus]);
      }
      const result = { ...readReceipt(), marketId: receiptMarket() };
      return Response.json(pathname === detailPath ? result
        : { intents: [result], nextCursor: null, serverNow: result.createdAt });
    }
    throw new Error('Unexpected test request ' + pathname);
  });
  vi.stubGlobal('fetch', fetchMock);
  transport = fetchMock;
  return fetchMock;
}

function renderReceipt(page: Page, locale: 'en' | 'ar' = 'en') {
  let api!: ReturnType<typeof useApi>;
  function View() {
    api = useApi();
    return page === 'history' ? <MyOrdersPage /> : <CheckoutResultPage intent={receipt.clientIntentId} />;
  }
  const view = (selected: SandboxBackend) => <ApiProvider backend={selected}><LocaleProvider locale={locale}>
    <BasketProvider><View /></BasketProvider>
  </LocaleProvider></ApiProvider>;
  const mounted = render(view(backend));
  return {
    get api() { return api; },
    async signIn(personId = buyer) { await act(async () => { await api.signIn(personId); }); },
    switchBackend(selected: SandboxBackend) { mounted.rerender(view(selected)); },
  };
}

function holdCatalog() {
  let reply!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => { reply = resolve; });
  return { response, reply };
}

function discoveryCalls(fetchMock: ReturnType<typeof mockTransport>) {
  return fetchMock.mock.calls.filter(([input]) => new URL(String(input)).pathname === '/v1/discovery');
}

function pendingRow(locale: 'en' | 'ar' = 'en') {
  return within(screen.getByText(locale === 'ar' ? 'قيد التسجيل' : 'Still being placed').closest('article')!);
}

afterEach(() => {
  const writes = transport?.mock.calls.filter(([, init]) => init?.method === 'POST')
    .map(([input]) => new URL(String(input)).pathname) ?? [];
  transport = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  expect(writes.every((path) => path === '/v1/dev/sessions')).toBe(true);
});

it.each(pages)('shows friendly names when a completed real-mode receipt first opens in %s', async (page) => {
  const order: Order = {
    id: admittedOrder.sellerOrderId, sessionId: complete.sessionId,
    maker: { id: admittedMaker, publicName: 'Maker A from the order', locality: 'Test town' },
    status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
    method: 'pickup', currency: 'USD', items: [],
    totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
    deadlines: { bufferEndsAt: admittedOrder.bufferEndsAt, responseDeadlineAt: null, retryDeadlineAt: null },
    payment: { attempts: [], refunds: [] }, pickup: null, version: 1,
    createdAt: complete.createdAt, confirmedAt: null, completedAt: null, nextActions: [], serverNow: complete.createdAt,
  };
  mockTransport({ readReceipt: () => complete, orders: [order],
    discover: (id) => catalog(id, 'Maker B Bakery', [[admittedMaker, 'Maker A from discovery']]) });
  const view = renderReceipt(page);
  await view.signIn();
  const orderRows = (await screen.findAllByText('Request submitted')).map((status) => within(status.closest('article')!));
  const expectedA = page === 'history' ? 'Maker A from the order' : 'Maker A from discovery';
  expect(await orderRows[0].findByRole('heading', { name: expectedA })).toBeTruthy();
  expect(orderRows[1].getByRole('heading', { name: 'Maker B Bakery' })).toBeTruthy();
  expect(orderRows[0].getByText('Not charged')).toBeTruthy();
  expect(orderRows[1].getByText('Not charged')).toBeTruthy();
  expect(screen.queryByText(new RegExp(`${admittedMaker}|${pendingMaker}`))).toBeNull();
});

it('keeps the maker label when the same detail page polls from processing to complete', async () => {
  vi.useFakeTimers();
  let current = processing;
  const fetchMock = mockTransport({ readReceipt: () => current,
    discover: (id) => catalog(id, 'Maker B Bakery', [[admittedMaker, 'Maker A Bakery']]) });
  const view = renderReceipt('detail');
  await view.signIn();
  const aWhileProcessing = screen.queryByRole('heading', { name: 'Maker A Bakery' });
  expect(pendingRow().getByRole('heading', { name: 'Maker B Bakery' })).toBeTruthy();
  current = complete;
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });

  expect(screen.queryByText('Still being placed')).toBeNull();
  expect(screen.getAllByText('Request submitted')).toHaveLength(2);
  expect(screen.getByRole('heading', { name: 'Maker B Bakery' })).toBeTruthy();
  expect(aWhileProcessing).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Maker A Bakery' })).toBeTruthy();
  expect(screen.queryByText(new RegExp(`${admittedMaker}|${pendingMaker}`))).toBeNull();
  expect(discoveryCalls(fetchMock)).toHaveLength(1);
  expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).pathname === detailPath)).toHaveLength(2);
});

it.each(pages)('labels rejected and needs-attention rows in %s with names or a localized fallback', async (page) => {
  const attention: CheckoutResult = { ...receipt, status: 'needs_attention', pendingMakers: [],
    needsAttention: [{ makerId: pendingMaker, status: 'needs_attention', chargedMinor: 0 }],
    rejected: [{ makerId: admittedMaker, code: 'offer_changed' }, { makerId: unlistedMaker, code: 'offer_expired' },
      { makerId: null, code: 'unknown_offer' }],
  };
  mockTransport({ readReceipt: () => attention,
    discover: (id) => catalog(id, 'Maker B Bakery', [[admittedMaker, 'Maker A Bakery'], [unlistedMaker, '  ']]) });
  const view = renderReceipt(page);
  await view.signIn();
  const rejectedRows = (await screen.findAllByText('Not submitted')).map((status) => within(status.closest('article')!));
  expect(await rejectedRows[0].findByRole('heading', { name: 'Maker A Bakery' })).toBeTruthy();
  for (const row of rejectedRows.slice(1)) {
    expect(row.getByRole('heading', { name: 'Unidentified maker' })).toBeTruthy();
    expect(row.getByText('Not charged')).toBeTruthy();
  }
  const attentionRow = within(screen.getByText('Our team is checking this maker’s request.').closest('article')!);
  expect(attentionRow.getByRole('heading', { name: 'Maker B Bakery' })).toBeTruthy();
  expect(screen.queryByText(new RegExp(`${admittedMaker}|${pendingMaker}|${unlistedMaker}`))).toBeNull();
});

it.each(pages)('labels a fresh real-mode %s receipt with the selected market’s public maker name', async (page) => {
  const delayed = holdCatalog();
  const fetchMock = mockTransport({ discover: () => delayed.response });
  const view = renderReceipt(page);
  await view.signIn();
  await screen.findByText('Still being placed');
  expect(pendingRow().getByText('Not charged')).toBeTruthy();
  await act(async () => { delayed.reply(catalog(marketA, 'Maker B Bakery')); });
  expect(await pendingRow().findByRole('heading', { name: 'Maker B Bakery' })).toBeTruthy();
  expect(screen.queryByText(new RegExp(pendingMaker))).toBeNull();

  const [[url, init]] = discoveryCalls(fetchMock);
  expect(new URL(String(url)).searchParams.get('marketId')).toBe(marketA);
  expect(init?.method).toBe('GET');
  expect(new Headers(init?.headers).has('authorization')).toBe(false);
  expect(init?.credentials).toBe('omit');
  const privatePath = page === 'history' ? '/v1/checkout-intents' : detailPath;
  const [, privateInit] = fetchMock.mock.calls.find(([input]) => new URL(String(input)).pathname === privatePath)!;
  expect(new Headers(privateInit?.headers).get('authorization')).toBe('Bearer test-' + buyer);
});

const unavailable = {
  missing: (id: string) => catalog(id),
  401: () => denial(401, 'unauthenticated'),
  403: () => denial(403, 'missing_grant'),
  network: () => Promise.reject(new TypeError('disconnected')),
  'foreign market': () => catalog(marketB, 'Maker B from another market'),
};

it.each(pages.flatMap((page) => Object.keys(unavailable).map((failure) => [page, failure] as const)))(
  'keeps the authorized %s receipt visible when public names are unavailable (%s)',
  async (page, failure) => {
    const fetchMock = mockTransport({ discover: unavailable[failure as keyof typeof unavailable] });
    const locale = failure === 'missing' ? 'ar' : 'en';
    const view = renderReceipt(page, locale);
    await view.signIn();
    await screen.findByText(locale === 'ar' ? 'قيد التسجيل' : 'Still being placed');
    expect(pendingRow(locale).getByRole('heading', { name: locale === 'ar' ? 'صانع غير معروف' : 'Unidentified maker' })).toBeTruthy();
    expect(screen.queryByText(new RegExp(pendingMaker))).toBeNull();
    expect(screen.queryByText('Maker B from another market')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(view.api.person?.personId).toBe(buyer);
    expect(JSON.parse(sessionStorage.getItem(view.api.storage.sessionKey)!).personId).toBe(buyer);
    expect(discoveryCalls(fetchMock)).toHaveLength(1);
    expect(new Headers(discoveryCalls(fetchMock)[0][1]?.headers).has('authorization')).toBe(false);
  },
);

it.each(pages.flatMap((page) => ([401, 403] as const).map((status) => [page, status] as const)))(
  'still signs out on private %s denial %s',
  async (page, status) => {
    const fetchMock = mockTransport({ privateStatus: status });
    const view = renderReceipt(page);
    await view.signIn();
    expect(await screen.findByRole('link', { name: 'Sign in' })).toBeTruthy();
    expect(view.api.person).toBeNull();
    expect(sessionStorage.getItem(view.api.storage.sessionKey)).toBeNull();
    expect(screen.queryByText('Still being placed')).toBeNull();
    expect(discoveryCalls(fetchMock)).toHaveLength(0);
  },
);

it('does not reveal or enrich a private receipt that returns 404', async () => {
  const fetchMock = mockTransport({ privateStatus: 404 });
  const view = renderReceipt('detail');
  await view.signIn();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(view.api.person?.personId).toBe(buyer);
  expect(screen.queryByText('Still being placed')).toBeNull();
  expect(discoveryCalls(fetchMock)).toHaveLength(0);
});

it.each(['market', 'account', 'client'] as const)('ignores a public catalog response from the earlier %s scope', async (scope) => {
  const stale = holdCatalog();
  const current = holdCatalog();
  let selectedMarket = marketA;
  const discover = vi.fn().mockReturnValueOnce(stale.response).mockReturnValue(current.response);
  mockTransport({ discover, receiptMarket: () => selectedMarket });
  const view = renderReceipt('history');
  await view.signIn();
  await waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
  const oldClient = view.api.client;
  if (scope === 'market') {
    selectedMarket = marketB;
    view.switchBackend({ ...backend, marketId: marketB });
  }
  await view.signIn(scope === 'account' ? otherBuyer : buyer);
  expect(view.api.client).not.toBe(oldClient);
  await waitFor(() => expect(discover.mock.calls).toEqual([[marketA], [selectedMarket]]));
  await act(async () => { stale.reply(catalog(marketA, 'Stale maker name')); });
  expect(pendingRow().getByRole('heading', { name: 'Unidentified maker' })).toBeTruthy();
  expect(screen.queryByText('Stale maker name')).toBeNull();
  await act(async () => { current.reply(catalog(selectedMarket, 'Current maker name')); });
  expect(await pendingRow().findByRole('heading', { name: 'Current maker name' })).toBeTruthy();
});
