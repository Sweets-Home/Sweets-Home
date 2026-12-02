import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { fixtureMixed, fixtureNeedsAttention, fixturePreview, type Order } from '@sah/contracts';
import { LocaleProvider } from '../lib/locale';
import { OrderPanel } from './order';
import { CheckoutReview, ResultRows } from './purchase';

const order: Order = {
  id: 'o1', sessionId: 's1', status: 'held', paymentStatus: 'none', cancellationRequested: false,
  cancelReason: null, maker: { id: 'a', publicName: 'Maker A', locality: 'Perry Hall' }, method: 'pickup',
  currency: 'USD', items: [], totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 1, createdAt: '2026-12-07T15:00:00.000Z',
  confirmedAt: null, completedAt: null, nextActions: ['cancel'], serverNow: '2026-12-07T15:00:01.000Z',
};

describe('W4 shared rendering', () => {
  it('announces the status separately from the timer and renders an absolute deadline', async () => {
    const action = vi.fn();
    render(<LocaleProvider locale="en"><OrderPanel order={order} viewer="customer" onAction={action} /></LocaleProvider>);
    expect(screen.getByRole('status').textContent).toContain('Request submitted');
    expect(screen.getByRole('timer').getAttribute('aria-live')).toBe('off');
    expect(screen.getByTestId('countdown-absolute').textContent?.replace(/\u202f/g, ' ')).toBe('until 10:05 AM');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel order' }));
    expect(action).toHaveBeenCalledWith('cancel');
  });

  it('isolates pickup codes in Arabic and renders the Arabic direction', () => {
    render(<LocaleProvider locale="ar"><OrderPanel order={{
      ...order, status: 'confirmed', pickup: { instructions: 'Meet the maker at the agreed pickup location.' },
    }} viewer="customer" code="001234" onAction={() => {}} /></LocaleProvider>);
    expect(document.body.contains(screen.getByText('\u2068001234\u2069'))).toBe(true);
    expect(screen.getByText('\u2068001234\u2069').closest('[dir]')?.getAttribute('dir')).toBe('rtl');
    expect(screen.getByText('Meet the maker at the agreed pickup location.').getAttribute('dir')).toBe('auto');
  });

  it('shows pickup, allergens, and reviewed totals before explicit placement', async () => {
    const place = vi.fn();
    const offers = fixturePreview().offers;
    render(<LocaleProvider locale="en"><CheckoutReview
      prompt={{ step: 'review', offers, differences: [], binding: { cartId: 'c', marketId: 'm1', cartVersion: 2, generation: 1, paymentMethodRef: 'pm_fake_visa', offerDigests: [offers[0].digest] } }}
      onPlace={place} onReview={() => {}}
    /></LocaleProvider>);
    expect(document.body.contains(screen.getByText(/Perry Hall/))).toBe(true);
    expect(document.body.contains(screen.getByText(/sesame/))).toBe(true);
    expect(place).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Place request' }));
    expect(place).toHaveBeenCalledWith('place_request');
  });

  it('keeps a failed duplicate lookup explicit and does not offer ordinary placement', async () => {
    const place = vi.fn();
    const checkAgain = vi.fn();
    const offers = fixturePreview().offers;
    render(<LocaleProvider locale="en"><CheckoutReview prompt={{
      step: 'duplicate_check_unavailable', offers, differences: [],
      binding: { cartId: 'c', marketId: 'm1', cartVersion: 2, generation: 1, paymentMethodRef: 'pm_fake_visa', offerDigests: [offers[0].digest] },
    }} onPlace={place} onReview={checkAgain} /></LocaleProvider>);
    expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain("We couldn't check for an earlier request.");
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(checkAgain).toHaveBeenCalledOnce();
    expect(place).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Send anyway' }));
    expect(place).toHaveBeenCalledExactlyOnceWith('send_anyway');
  });

  it('gives each maker its actual charge and displays fresh allergen terms', () => {
    const view = render(<LocaleProvider locale="en"><ResultRows result={fixtureNeedsAttention()} /></LocaleProvider>);
    expect(document.body.contains(screen.getByText('Charged \u2068$21.20\u2069'))).toBe(true);
    expect(document.body.contains(screen.getByText('Our team is checking this maker’s request.'))).toBe(true);
    expect(screen.getAllByText('Not charged')).toHaveLength(2);
    view.rerender(<LocaleProvider locale="en"><ResultRows result={fixtureMixed()} onReview={() => {}} /></LocaleProvider>);
    expect(document.body.contains(screen.getByText(/maker.s allergen declaration for Ghorayeba box now lists: peanut/))).toBe(true);
  });
});
