import { render, screen, within } from '@testing-library/react';
import type { Order } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { describe, expect, it } from 'vitest';
import { LocaleProvider } from '../lib/locale';
import { OrderPanel } from './order';

const now = '2026-12-07T15:06:00.000Z';
const canceled: Order = {
  id: 'order-1', sessionId: 'session-1', status: 'canceled', paymentStatus: 'none', cancellationRequested: false,
  cancelReason: 'customer_free_cancel', maker: { id: 'maker-1', publicName: 'Maker A', locality: 'Perry Hall' },
  method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 4, createdAt: '2026-12-07T15:00:00.000Z',
  confirmedAt: null, completedAt: null, nextActions: [], serverNow: now,
};
const paid: Order = {
  ...canceled, paymentStatus: 'succeeded', cancellationRequested: true,
  payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: null, amountMinor: 2120 }], refunds: [] },
};
const settled = { amountMinor: 900, status: 'settled', reason: 'canceled_during_payment', settledAt: now } as const;
const due = { amountMinor: 1220, status: 'due', reason: 'canceled_during_payment', settledAt: null } as const;

const messages = {
  en: {
    pendingTitle: 'Cancellation requested', pendingDetail: 'The payment was charged. The refund has not fully settled.',
    canceledTitle: 'Canceled', refundedDetail: 'The payment was refunded in full.',
    unpaidDetail: 'You canceled. You were not charged.', charged: 'Charged', refunded: 'Refunded', queued: 'Refund queued', dir: 'ltr',
  },
  ar: {
    pendingTitle: 'طُلب الإلغاء', pendingDetail: 'خُصم مبلغ الدفع. لم يكتمل الاسترداد بعد.',
    canceledTitle: 'أُلغي الطلب', refundedDetail: 'استُرد مبلغ الدفع بالكامل.',
    unpaidDetail: 'ألغيت الطلب. لم يُخصم أي مبلغ.', charged: 'تم خصم', refunded: 'تم استرداد', queued: 'الاسترداد في الانتظار', dir: 'rtl',
  },
};

describe.each(['customer', 'maker'] as const)('OrderPanel cancellation for the %s', (viewer) => {
  it.each(['en', 'ar'] as const)('renders outstanding and fully settled charged returns in %s', (locale) => {
    const copy = messages[locale];
    const panel = (order: Order) => <LocaleProvider locale={locale}><OrderPanel order={order} viewer={viewer} onAction={() => {}} /></LocaleProvider>;
    const money = (amount: number) => isolate(formatMoney(locale, amount, 'USD', 2));
    const exactText = { normalizer: (text: string) => text };
    const view = render(panel({ ...paid, payment: { ...paid.payment, refunds: [settled, due] } }));
    const status = screen.getByRole('status');
    expect(within(status).getByRole('heading').textContent).toBe(copy.pendingTitle);
    expect(within(status).getByText(copy.pendingDetail)).toBeTruthy();
    expect(status.closest('[dir]')?.getAttribute('dir')).toBe(copy.dir);
    expect(screen.queryByText(copy.unpaidDetail)).toBeNull();
    expect(screen.getByText(`${copy.charged} ${money(1220)}`, exactText)).toBeTruthy();
    expect(screen.getByText(`${copy.queued} · ${money(1220)}`, exactText)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();

    view.rerender(panel({ ...paid, version: 5, payment: { ...paid.payment, refunds: [settled, { ...due, status: 'settled', settledAt: now }] } }));
    expect(within(status).getByRole('heading').textContent).toBe(copy.canceledTitle);
    expect(within(status).getByText(copy.refundedDetail)).toBeTruthy();
    expect(screen.getByText(`${copy.refunded} ${money(2120)}`, exactText)).toBeTruthy();
    expect(screen.queryByText(copy.unpaidDetail)).toBeNull();
  });

  it.each(['en', 'ar'] as const)('preserves the unpaid cancellation wording in %s', (locale) => {
    render(<LocaleProvider locale={locale}><OrderPanel order={canceled} viewer={viewer} onAction={() => {}} /></LocaleProvider>);
    const status = within(screen.getByRole('status'));
    expect(status.getByRole('heading').textContent).toBe(messages[locale].canceledTitle);
    expect(status.getByText(messages[locale].unpaidDetail)).toBeTruthy();
  });
});
