import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ApiError, CheckoutResult, Order, fixtureNeedsAttention, fixtureProcessing, type IntentList } from '@sah/contracts';
import { useEffect } from 'react';
import { BasketProvider, useBasket } from '../lib/cart';
import { afterEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../lib/locale';
import { CheckoutResultPage, MyOrdersPage } from './purchase';

const mocks = vi.hoisted(() => ({ api: {} }));
vi.mock('../lib/api', () => ({ useApi: () => mocks.api }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }));
afterEach(() => { vi.useRealTimers(); });

function renderResult(receipt: CheckoutResult, intent: () => Promise<CheckoutResult>, checkoutReceipt: () => Promise<CheckoutResult>) {
  Object.assign(mocks.api, {
    person: { personId: 'fixture-buyer', grants: [{ role: 'customer' }] },
    restoring: false, market: { id: receipt.marketId }, client: { intent, checkoutReceipt },
  });
  function StoredReceipts() {
    const { history, rememberReceipt } = useBasket();
    useEffect(() => { rememberReceipt(receipt); }, [rememberReceipt]);
    return history[receipt.clientIntentId] ? <CheckoutResultPage intent={receipt.clientIntentId} /> : null;
  }
  return render(<LocaleProvider locale="en"><BasketProvider><StoredReceipts /></BasketProvider></LocaleProvider>);
}

it('retries a transient processing read and stops after the terminal per-maker receipt', async () => {
  vi.useFakeTimers();
  const receipt = fixtureProcessing();
  const poll = vi.fn()
    .mockRejectedValueOnce(new ApiError(503, 'temporarily_unavailable'))
    .mockResolvedValue(fixtureNeedsAttention());
  renderResult(receipt, async () => receipt, poll);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(poll).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(poll).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(screen.getByText('Our team is checking this maker’s request.')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(poll).toHaveBeenCalledTimes(2);
});

it('keeps a current maker charge when an older history read and a processing receipt are both available', async () => {
  vi.useFakeTimers();
  const older = fixtureProcessing();
  const newer: CheckoutResult = {
    ...older, orders: older.orders.map((order) => ({ ...order, currentStatus: 'confirmed', chargedMinor: 2120 })),
  };
  let release!: (value: CheckoutResult) => void;
  const initial = new Promise<CheckoutResult>((resolve) => { release = resolve; });
  const poll = vi.fn(async () => newer);
  renderResult(older, async () => initial, poll);
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  expect(poll).not.toHaveBeenCalled();
  await act(async () => { release(older); });
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  expect(screen.getByText('Charged \u2068$21.20\u2069')).toBeTruthy();
  expect(poll).toHaveBeenCalledTimes(1);
});


it('stops automatic polling on an identity failure and leaves a manual retry available', async () => {
  vi.useFakeTimers();
  const receipt = fixtureProcessing();
  const poll = vi.fn().mockResolvedValueOnce({ ...receipt, paymentMethodRef: 'pm_fake_declined' })
    .mockResolvedValue(fixtureNeedsAttention());
  renderResult(receipt, async () => receipt, poll);
  await act(async () => {});
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
  expect(screen.getByRole('alert')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(poll).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });
  expect(screen.getByText('Our team is checking this maker’s request.')).toBeTruthy();
  expect(poll).toHaveBeenCalledTimes(2);
});

it('opens purchase history with the confirmed maker’s actual charge and the other maker’s recovery status', async () => {
  const receipt = fixtureNeedsAttention();
  receipt.orders[0] = { ...receipt.orders[0], currentStatus: 'confirmed', chargedMinor: 1975 };
  const intents = vi.fn(async () => ({ intents: [receipt], nextCursor: null, serverNow: receipt.createdAt }));
  Object.assign(mocks.api, {
    person: { personId: 'fixture-buyer', grants: [{ role: 'customer' }] }, restoring: false,
    market: { id: receipt.marketId, currency: 'USD', currencyExponent: 2 },
    client: { intents, orders: async () => ({ orders: [] }) },
  });
  const page = () => <LocaleProvider locale="en"><MyOrdersPage /></LocaleProvider>;
  const first = render(page());
  const confirmed = (await screen.findByRole('heading', { name: 'Harbor & Hearth' })).closest('article')!;
  expect(within(confirmed).getByText(/Charged .*\$19\.75/)).toBeTruthy();
  const attention = screen.getByRole('heading', { name: 'Little Date Kitchen' }).closest('article')!;
  expect(within(attention).getByText('Our team is checking this maker’s request.')).toBeTruthy();
  expect(within(attention).getByText('Not charged')).toBeTruthy();
  first.unmount();
  render(page());
  expect(await screen.findByRole('heading', { name: 'Little Date Kitchen' })).toBeTruthy();
  expect(intents).toHaveBeenCalledTimes(2);
});

it('paginates past another market’s history without showing its maker charges', async () => {
  const receipt = fixtureNeedsAttention();
  const foreign = { ...receipt, marketId: 'other-market' };
  const intents = vi.fn().mockResolvedValueOnce({ intents: [foreign], nextCursor: 'next-page', serverNow: receipt.createdAt })
    .mockResolvedValueOnce({ intents: [receipt], nextCursor: null, serverNow: receipt.createdAt });
  Object.assign(mocks.api, {
    person: { personId: 'fixture-buyer', grants: [{ role: 'customer' }] }, restoring: false,
    market: { id: receipt.marketId, currency: 'USD', currencyExponent: 2 },
    client: { intents, orders: async () => ({ orders: [] }) },
  });
  render(<LocaleProvider locale="en"><MyOrdersPage /></LocaleProvider>);
  const more = await screen.findByRole('button', { name: 'Show older checkouts' });
  expect(screen.queryByRole('heading', { name: 'Harbor & Hearth' })).toBeNull();
  fireEvent.click(more);
  expect(await screen.findByRole('heading', { name: 'Harbor & Hearth' })).toBeTruthy();
  expect(intents.mock.calls).toEqual([[], ['next-page']]);
});

function historySample(label: string, name: string, chargedMinor: number, marketId = 'm1') {
  const original = fixtureNeedsAttention();
  const receipt = CheckoutResult.parse({ ...original, clientIntentId: `${label}-intent`, sessionId: `${label}-session`, marketId,
    orders: [{ ...original.orders[0], sellerOrderId: `${label}-order`, chargedMinor }],
  });
  const [summary] = receipt.orders;
  const order = Order.parse({
    id: summary.sellerOrderId, sessionId: receipt.sessionId, maker: { id: summary.makerId, publicName: name, locality: 'Synthetic locality' },
    status: 'confirmed', paymentStatus: 'succeeded', cancellationRequested: false, cancelReason: null,
    method: 'pickup', currency: 'USD', items: [],
    totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
    deadlines: { bufferEndsAt: summary.bufferEndsAt, responseDeadlineAt: null, retryDeadlineAt: null },
    payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: null, amountMinor: chargedMinor }], refunds: [] },
    pickup: null, version: 1, createdAt: receipt.createdAt, confirmedAt: receipt.createdAt, completedAt: null,
    nextActions: [], serverNow: receipt.createdAt,
  });
  return { order, receipt };
}

const local = historySample('local', 'In-market maker', 1250);
const foreign = historySample('foreign', 'Foreign market maker', 1975, 'outside');
const older = historySample('older', 'Older in-market maker', 850);
const unscoped = historySample('unscoped', 'Unassociated maker', 2120);
const pageOf = (intents: CheckoutResult[], nextCursor: string | null = null): IntentList => ({
  intents, nextCursor, serverNow: local.receipt.createdAt,
});

function renderHistory(intents: (cursor?: string) => Promise<IntentList>, orders: () => Promise<{ orders: Order[] }>) {
  Object.assign(mocks.api, {
    person: { personId: 'fixture-buyer', grants: [{ role: 'customer' }] }, restoring: false,
    market: { id: 'm1', currency: 'USD', currencyExponent: 2 }, client: { intents, orders },
  });
  return render(<LocaleProvider locale="en"><MyOrdersPage /></LocaleProvider>);
}

it('renders only order rows associated with a selected-market receipt, including legacy and later pages', async () => {
  const intents = vi.fn().mockResolvedValueOnce(pageOf([local.receipt, foreign.receipt], 'older-page'))
    .mockResolvedValueOnce(pageOf([older.receipt]));
  const ordered = [foreign.order, local.order, older.order, unscoped.order];
  renderHistory(intents, async () => ({ orders: ordered }));
  // These legacy views have identifiers but no canonical contents digest or order market field.
  expect(local.receipt.basketContentsDigest).toBeUndefined();
  await screen.findByRole('link', { name: 'In-market maker' });
  expect(screen.queryByText('Foreign market maker')).toBeNull();
  expect(screen.queryByText(/\$19\.75/)).toBeNull();
  expect(screen.queryByText('Unassociated maker')).toBeNull();
  expect(screen.queryByText('Older in-market maker')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show older checkouts' }));
  await screen.findByRole('link', { name: 'Older in-market maker' });
  expect(screen.getByRole('link', { name: 'In-market maker' })).toBeTruthy();
  expect(screen.queryByText('Foreign market maker')).toBeNull();
  expect(screen.queryByText('Unassociated maker')).toBeNull();
});

it.each([401, 403])('clears purchase details, order charge and pagination on current page denial %s, then reads fresh history', async (status) => {
  const intents = vi.fn().mockResolvedValueOnce(pageOf([local.receipt], 'denied-page'))
    .mockRejectedValueOnce(new ApiError(status, status === 401 ? 'unauthenticated' : 'missing_grant'))
    .mockResolvedValueOnce(pageOf([older.receipt]));
  const orders = vi.fn().mockResolvedValueOnce({ orders: [local.order] }).mockResolvedValueOnce({ orders: [older.order] });
  renderHistory(intents, orders);
  await screen.findByRole('link', { name: 'In-market maker' });
  fireEvent.click(screen.getByRole('button', { name: 'Show older checkouts' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('In-market maker')).toBeNull();
  expect(screen.queryByText(/\$12\.50/)).toBeNull();
  expect(screen.queryByText('Our team is checking this maker’s request.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Show older checkouts' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByRole('link', { name: 'Older in-market maker' })).toBeTruthy();
  expect(screen.queryByText('In-market maker')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(intents.mock.calls).toEqual([[], ['denied-page'], []]);
});

it.each(['page', 'refresh'] as const)('fences an older %s finishing after a newer refresh is denied', async (previous) => {
  let finish!: (value: IntentList) => void;
  const delayed = new Promise<IntentList>((resolve) => { finish = resolve; });
  const intents = vi.fn().mockResolvedValueOnce(pageOf([local.receipt], 'older-page'))
    .mockReturnValueOnce(delayed).mockRejectedValueOnce(new ApiError(403, 'missing_grant'));
  const orders = vi.fn().mockResolvedValue({ orders: [local.order, older.order] });
  renderHistory(intents, orders);
  await screen.findByRole('link', { name: 'In-market maker' });
  fireEvent.click(screen.getByRole('button', { name: previous === 'page' ? 'Show older checkouts' : 'Refresh' }));
  await waitFor(() => expect(intents).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('alert');
  await act(async () => { finish(pageOf([older.receipt], 'late-cursor')); });
  expect(screen.queryByText('In-market maker')).toBeNull();
  expect(screen.queryByText('Older in-market maker')).toBeNull();
  expect(screen.queryByText(/\$(12\.50|8\.50)/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Show older checkouts' })).toBeNull();
  expect(intents).toHaveBeenCalledTimes(3);
});

it('clears history when the current order read is denied after a sibling transport failure', async () => {
  let deny!: (error: ApiError) => void;
  const authorization = new Promise<{ orders: Order[] }>((_resolve, reject) => { deny = reject; });
  const intents = vi.fn().mockResolvedValueOnce(pageOf([local.receipt], 'older-page'))
    .mockRejectedValueOnce(new ApiError(503, 'temporarily_unavailable'));
  const orders = vi.fn().mockResolvedValueOnce({ orders: [local.order] }).mockReturnValueOnce(authorization);
  renderHistory(intents, orders);
  await screen.findByRole('link', { name: 'In-market maker' });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(orders).toHaveBeenCalledTimes(2));
  await act(async () => { deny(new ApiError(403, 'missing_grant')); });
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByText('In-market maker')).toBeNull();
  expect(screen.queryByText('Our team is checking this maker’s request.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Show older checkouts' })).toBeNull();
});
