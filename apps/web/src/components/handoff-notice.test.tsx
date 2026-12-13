import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Order } from '@sah/contracts';
import { LocaleProvider } from '../lib/locale';
import { OrderPage } from './order';

const api = vi.hoisted(() => ({ client: { order: vi.fn(), confirmHandoff: vi.fn() },
  person: { personId: 'maker', grants: [{ role: 'maker' }] }, marketId: 'm1',
  market: { id: 'm1', currency: 'USD', currencyExponent: 2, timezone: 'America/New_York' } }));
vi.mock('../lib/api', () => ({ useApi: () => api }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));

const now = '2026-12-07T15:00:00Z';
const order: Order = {
  id: 'pickup', sessionId: 's1', maker: { id: 'maker', publicName: 'Synthetic maker', locality: 'Test' },
  status: 'confirmed', paymentStatus: 'succeeded', cancellationRequested: false, cancelReason: null,
  method: 'pickup', currency: 'USD', items: [], version: 2, serverNow: now, createdAt: now, confirmedAt: now,
  completedAt: null, nextActions: ['confirm_handoff'], pickup: null,
  deadlines: { bufferEndsAt: now, responseDeadlineAt: null, retryDeadlineAt: null },
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, totalMinor: 2120, taxMinor: 0, deliveryMinor: 0 },
  payment: { attempts: [], refunds: [] },
};

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it.each(['completed', 'canceled'] as const)('retires the maker waiting notice when the next poll returns %s', async status => {
  vi.useFakeTimers();
  api.client.order.mockResolvedValue(order);
  api.client.confirmHandoff.mockResolvedValue({ status: 'pending_other_party', confirmedBy: ['maker'] });
  await act(async () => { render(<LocaleProvider locale="en"><OrderPage id={order.id} /></LocaleProvider>); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm handoff' })); });
  const message = 'Waiting for the other party to confirm.';
  expect(screen.getByText(message)).toBeTruthy();
  api.client.order.mockResolvedValue({ ...order, status, completedAt: status === 'completed' ? now : null,
    version: 3, nextActions: [] });
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(screen.queryByRole('button', { name: 'Confirm handoff' })).toBeNull();
  expect(screen.queryByText(message)).toBeNull();
  expect(api.client.confirmHandoff).toHaveBeenCalledTimes(1);
});
