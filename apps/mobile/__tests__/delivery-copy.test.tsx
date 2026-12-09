import type { Order } from '@sah/contracts';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { fixtureIntent } from '@sah/contracts';
import { ResultRows } from '../src/components/ResultRows';
import { MakerStatement } from '../src/screens/MakerStatement';
import { CodeEntry } from '../src/components/CodeEntry';
import { OrderDetail } from '../src/screens/OrderDetail';
import { fakeClient, MARKET, renderWithProviders } from './helpers';
import { customerApiOrigin } from '../src/config';

const order: Order = {
  id: 'delivery', sessionId: 'session', status: 'confirmed', paymentStatus: 'succeeded', cancellationRequested: false, cancelReason: null,
  dispatchedAt: '2026-12-09T00:00:00Z', maker: { id: 'maker', publicName: 'Synthetic Maker', locality: 'Nottingham' }, method: 'delivery', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 450, taxMinor: 0, totalMinor: 2570 },
  deadlines: { bufferEndsAt: '2026-12-09T00:00:00Z', responseDeadlineAt: null, retryDeadlineAt: null }, payment: { attempts: [], refunds: [] }, pickup: null,
  fulfillment: { method: 'delivery', address: { line1: '1 Synthetic Street', line2: 'Unit 2', city: 'Nottingham', region: 'MD', postalCode: '21236' }, feeMinor: 450, etaMinutes: 45, revision: 1 },
  version: 1, createdAt: '2026-12-09T00:00:00Z', confirmedAt: '2026-12-09T00:00:00Z', completedAt: null,
  nextActions: ['show_handoff_code', 'confirm_handoff'], serverNow: '2026-12-09T00:00:00Z',
};
test('delivery order uses delivery instructions and shows the complete address', async () => {
  await renderWithProviders(<OrderDetail orderId="delivery" />, { market: MARKET, session: { personId: 'buyer', token: 'synthetic', displayName: 'Synthetic' }, client: fakeClient({ order: async () => order }) });
  expect(await screen.findByText('Show this code to the maker when your delivery arrives.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show delivery code' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show pickup code' })).toBeNull();
  expect(screen.getByText(/Unit 2 Nottingham, MD 21236/)).toBeTruthy();
  expect(screen.getByText('Delivery fee')).toBeTruthy();
});

test('completed delivery says Delivered and method-less purchase history says Completed', async () => {
  await renderWithProviders(<OrderDetail orderId="delivery" />, { client: fakeClient({ order: async () => ({ ...order, status: 'completed', nextActions: [] }) }) });
  expect(await screen.findByRole('header', { name: 'Delivered' })).toBeTruthy();
  expect(screen.queryByText('Picked up')).toBeNull();
  const result = fixtureIntent({ orders: [{ sellerOrderId: 'delivery', makerId: 'maker', status: 'held', currentStatus: 'completed', totalMinor: 2570, chargedMinor: 2570, bufferEndsAt: order.serverNow }] });
  await renderWithProviders(<ResultRows result={result} makerNames={{ maker: 'Synthetic' }} />, { client: fakeClient() });
  expect(screen.getByText('Completed')).toBeTruthy();
  expect(screen.queryByText('Picked up')).toBeNull();
});

test('confirmed delivery cancellation requires explicit retained-charge consent', async () => {
  const current: Order = { ...order, dispatchedAt: null, nextActions: ['cancel'] };
  const cancel = jest.fn(async () => ({ ...current, status: 'canceled' as const, nextActions: [] }));
  await renderWithProviders(<OrderDetail orderId="delivery" />, { client: fakeClient({ order: async () => current, cancel }) });
  await fireEvent.press(await screen.findByRole('button', { name: 'Cancel order' }));
  expect(cancel).not.toHaveBeenCalled();
  expect(screen.getByText(/Products and their service fee will not be refunded/)).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm cancellation with these terms' }));
  expect(cancel).toHaveBeenCalledWith('delivery', 1);
});

test('a dispatch update invalidates the previous cancellation consent', async () => {
  jest.useFakeTimers();
  try {
    const initial: Order = { ...order, dispatchedAt: null, nextActions: ['cancel'] };
    const dispatched: Order = { ...order, nextActions: ['cancel'], version: 2 };
    const get = jest.fn().mockResolvedValueOnce(initial).mockResolvedValue(dispatched);
    const cancel = jest.fn(async () => dispatched);
    await renderWithProviders(<OrderDetail orderId="delivery" />, { market: MARKET, client: fakeClient({ order: get, cancel }) });
    await fireEvent.press(await screen.findByRole('button', { name: 'Cancel order' }));
    const oldButton = screen.getByRole('button', { name: 'Confirm cancellation with these terms' });
    // React Native exposes the actual press config for native testing. Capture the old assent callback.
    const oldPress = oldButton.props.onStartShouldSetResponder.testOnly_pressabilityConfig().onPress as () => void;
    expect(typeof oldPress).toBe('function');
    await act(() => jest.advanceTimersByTime(3500));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByRole('button', { name: 'Confirm cancellation with these terms' })).toBeNull();
    await act(() => oldPress());
    expect(cancel).not.toHaveBeenCalled();
  } finally { jest.useRealTimers(); }
});

test('canceled delivery receipt identifies the original maker amount instead of promising it again', async () => {
  await renderWithProviders(<OrderDetail orderId="delivery" viewer="maker" />, { market: MARKET, client: fakeClient({ order: async () => ({ ...order, status: 'canceled', dispatchedAt: null, cancelReason: 'customer_delivery_cancel_before_dispatch', totals: { ...order.totals, makerPayableMinor: 2130 }, nextActions: [] }) }) });
  expect(await screen.findByText('Original maker amount')).toBeTruthy();
  expect(screen.queryByText('You receive')).toBeNull();
});

test.each(['settled', 'failed'] as const)('canceled delivery keeps refreshing its refund until %s', async (outcome) => {
  jest.useFakeTimers();
  try {
    const refund = { amountMinor: 450, status: 'due' as const, reason: 'customer_delivery_canceled_before_dispatch', settledAt: null };
    const canceled: Order = { ...order, status: 'canceled', nextActions: [], payment: { ...order.payment, refunds: [refund] } };
    const final: Order = { ...canceled, payment: { ...canceled.payment, refunds: [{ ...refund, status: outcome, settledAt: outcome === 'settled' ? order.serverNow : null }] } };
    const get = jest.fn().mockResolvedValueOnce(canceled).mockResolvedValue(final);
    await renderWithProviders(<OrderDetail orderId="delivery" />, { market: MARKET, client: fakeClient({ order: get }) });
    expect(await screen.findByText(/Refund queued/)).toBeTruthy();
    await act(() => jest.advanceTimersByTime(3500));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.getByText(outcome === 'settled' ? /Refunded ·/ : /Refund needs attention/)).toBeTruthy();
    await act(() => jest.advanceTimersByTime(7000));
    expect(get).toHaveBeenCalledTimes(2);
  } finally { jest.useRealTimers(); }
});

test('maker receipt explains delivery passed through to its payable', async () => {
  const statement = { currency: 'USD', lines: [{ sellerOrderId: 'delivery', createdAt: order.serverNow, orderStatus: 'confirmed' as const, productNetMinor: 2000, commissionMinor: 320, deliveryMinor: 450, makerPayableMinor: 2130, payableStatus: 'pending' as const, payableMinor: 2130, eligibleAt: null, providerRef: null, earningReason: 'awaiting_handoff' }], adjustments: [], totals: { pendingMinor: 2130, earnedMinor: 0, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 2130 } };
  await renderWithProviders(<MakerStatement />, { mode: 'real', client: fakeClient({ statement: async () => statement }) });
  expect(await screen.findByText('Delivery fee passed to maker')).toBeTruthy();
});
test('maker delivery code entry retains its protected action with delivery-specific copy', async () => {
  const submitCode = jest.fn(async () => ({ status: 'completed' as const, method: 'code', alreadyCompleted: false }));
  await renderWithProviders(<CodeEntry delivery orderId="delivery" onDone={() => {}} />, { client: fakeClient({ submitCode }) });
  await fireEvent.changeText(screen.getByLabelText('Customer delivery code'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Complete delivery' }));
  expect(submitCode).toHaveBeenCalledWith('delivery', '123456');
  expect(screen.queryByRole('button', { name: 'Complete pickup' })).toBeNull();
});
test('customer test transport rejects remote HTTPS and HTTP rather than exposing seeded persona access', () => {
  expect(customerApiOrigin('https://public.example.test')).toBeNull();
  expect(customerApiOrigin('http://192.168.1.10:3000')).toBeNull();
  expect(customerApiOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
});
