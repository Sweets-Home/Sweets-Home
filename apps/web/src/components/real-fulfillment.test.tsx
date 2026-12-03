import { fireEvent, render, screen } from '@testing-library/react';
import type { Order } from '@sah/contracts';
import { describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../lib/locale';
import { OrderPanel } from './order';

const confirmed: Order = {
  id: 'order-1', sessionId: 'session-1', status: 'confirmed', paymentStatus: 'succeeded', cancellationRequested: false,
  cancelReason: null, maker: { id: 'maker-1', publicName: 'Maker A', locality: 'Perry Hall' },
  method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: null, amountMinor: 2120 }], refunds: [] },
  pickup: null, version: 4, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: '2026-12-07T15:06:00.000Z',
  completedAt: null, nextActions: [], serverNow: '2026-12-07T15:06:00.000Z',
};

describe('real sandbox fulfillment actions', () => {
  it('lets the buyer request the server-authorized pickup code', () => {
    const action = vi.fn();
    render(<LocaleProvider locale="en"><OrderPanel real order={{ ...confirmed, nextActions: ['show_handoff_code'] }} viewer="customer" onAction={action} /></LocaleProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Show pickup code' }));
    expect(action).toHaveBeenCalledWith('show_handoff_code');
  });

  it('lets the maker use the authorized pickup and cancellation flows', () => {
    const action = vi.fn();
    render(<LocaleProvider locale="en"><OrderPanel real order={{ ...confirmed, nextActions: ['enter_handoff_code', 'confirm_handoff', 'maker_cancel'] }} viewer="maker" onAction={action} /></LocaleProvider>);
    for (const name of ['Enter pickup code', 'Confirm handoff', 'Cancel this order']) fireEvent.click(screen.getByRole('button', { name }));
    expect(action.mock.calls.map(([value]) => value)).toEqual(['enter_handoff_code', 'confirm_handoff', 'maker_cancel']);
  });

  it('keeps fake bank simulation and unavailable retry off the real API screen', () => {
    render(<LocaleProvider locale="en"><OrderPanel real order={{ ...confirmed, nextActions: ['retry_payment', 'complete_payment_action'] }} viewer="customer" onAction={() => {}} /></LocaleProvider>);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('does not invent an action absent from the current server response', () => {
    render(<LocaleProvider locale="en"><OrderPanel real order={confirmed} viewer="maker" onAction={() => {}} /></LocaleProvider>);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
