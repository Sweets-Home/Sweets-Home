import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError, fixtureNeedsAttention, fixtureProcessing, type CheckoutResult } from '@sah/contracts';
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
