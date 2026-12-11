import type { Order } from '@sah/contracts';
import { act, screen } from '@testing-library/react-native';
import { OrderDetail } from '../src/screens/OrderDetail';
import { deferred, fakeClient, MARKET, renderWithProviders } from './helpers';

function canceledPickup(refundStatus: 'due' | 'processing' | 'settled' | 'failed', id = 'pickup'): Order {
  return {
    id, sessionId: 'checkout', status: 'canceled', paymentStatus: 'succeeded', cancellationRequested: true,
    cancelReason: 'maker_canceled', maker: { id: 'maker-a', publicName: 'Maker A (sandbox)', locality: 'Perry Hall, MD' },
    method: 'pickup', currency: 'USD', items: [],
    totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
    deadlines: { bufferEndsAt: '2026-12-07T15:05:00Z', responseDeadlineAt: null, retryDeadlineAt: null },
    payment: {
      attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi_fake_pickup', amountMinor: 2120 }],
      refunds: [{ amountMinor: 2120, status: refundStatus, reason: 'maker_canceled', settledAt: refundStatus === 'settled' ? '2026-12-07T15:10:00Z' : null }],
    },
    pickup: null, version: 3, createdAt: '2026-12-07T15:00:00Z', confirmedAt: '2026-12-07T15:06:00Z',
    completedAt: null, nextActions: [], serverNow: '2026-12-07T15:10:00Z',
  };
}

describe.each(['customer', 'maker'] as const)('%s pending pickup refund', viewer => {
  test.each(['settled', 'failed'] as const)('refreshes due and processing refunds until %s, then stops', async outcome => {
    jest.useFakeTimers();
    const get = jest.fn().mockResolvedValueOnce(canceledPickup('due'))
      .mockResolvedValueOnce(canceledPickup('processing')).mockResolvedValue(canceledPickup(outcome));
    const view = await renderWithProviders(<OrderDetail orderId="pickup" viewer={viewer} />, {
      client: fakeClient({ order: get }), market: MARKET,
    });
    try {
      expect(await screen.findByText(/Refund queued/)).toBeTruthy();
      await act(() => jest.advanceTimersByTime(3500));
      expect(get).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/Refund in progress/)).toBeTruthy();
      await act(() => jest.advanceTimersByTime(3500));
      expect(get).toHaveBeenCalledTimes(3);
      expect(screen.getByText(outcome === 'settled' ? /Refunded ·/ : /Refund needs attention/)).toBeTruthy();
      await act(() => jest.advanceTimersByTime(10500));
      expect(get).toHaveBeenCalledTimes(3);
    } finally { await view.unmount(); jest.useRealTimers(); }
  });
});

test('stops pickup refund polling after unmount while a refund read is still in flight', async () => {
  jest.useFakeTimers();
  const pending = deferred<Order>();
  const get = jest.fn().mockResolvedValueOnce(canceledPickup('due')).mockReturnValue(pending.promise);
  const view = await renderWithProviders(<OrderDetail orderId="pickup" />, { client: fakeClient({ order: get }), market: MARKET });
  try {
    expect(await screen.findByText(/Refund queued/)).toBeTruthy();
    await act(() => jest.advanceTimersByTime(3500));
    expect(get).toHaveBeenCalledTimes(2);
    await view.unmount();
    await act(() => pending.resolve(canceledPickup('settled')));
    await act(() => jest.advanceTimersByTime(10500));
    expect(get).toHaveBeenCalledTimes(2);
  } finally { jest.useRealTimers(); }
});
