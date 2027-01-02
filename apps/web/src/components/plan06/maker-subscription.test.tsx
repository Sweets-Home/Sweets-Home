import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { Subscriptions, subscriptionFixtures as f } from '@sah/contracts';
import { formatMoney } from '@sah/i18n';
import { LocaleProvider } from '../../lib/locale';
import { MakerSubscriptionPanel } from './MakerSubscriptionPanel';

const api = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));

const { makerId, marketId, actorId } = f.owner;
const maker = { id: makerId, personId: actorId, marketId };
const market = { id: marketId, timezone: 'America/New_York', currency: 'USD', currencyExponent: 2 };
const session = vi.fn(() => true);
const other = '00000000-0000-4000-8000-000000009999';
beforeEach(() => {
  session.mockReturnValue(true);
  api.value = { mode: 'real', restoring: false, person: { personId: actorId }, ownedMaker: maker, market,
    marketId, isSessionCurrent: session };
});

type Statement = Subscriptions.Statement;
function panel(statement: Statement | null, locale: 'en' | 'ar' = 'en') {
  return <LocaleProvider locale={locale}>
    <MakerSubscriptionPanel read={{ statement, isSessionCurrent: session }}/>
  </LocaleProvider>;
}

const region = (name: string) => screen.getByRole('region', { name });
const value = (section: string, label: string) => within(region(section)).getByText(label).nextElementSibling!;
const invoice = (label: string) => value('Latest invoice', label);
const payout = (label: string) => value('Earnings and payouts', label);

function withInvoice(i: Subscriptions.InvoiceLine, changes: Partial<Statement> = {}) {
  return Subscriptions.Statement.parse({ ...f.grace, invoice: i, invoices: [i, f.enrollment.invoice],
    actions: [], ...changes });
}
function basic(): Statement {
  return Subscriptions.Statement.parse({ ...f.grace, plan: 'basic', benefits: [], period: null,
    agreement: null, agreements: [], invoice: null, invoices: [], renewal: null, deductions: [], timeline: [],
    payoutCycle: null, nextCutoffAt: null, nextRunAt: null, actions: ['quote'] });
}

it('dates F9 grace in the market zone and separates the current invoice from the next choice', () => {
  const { container } = render(panel({ ...f.grace, renewal: { ...f.grace.renewal!, route: 'website' } }));
  expect(screen.getByRole('heading', { name: 'Premium' })).toBeTruthy();
  expect(container.querySelector('time')?.dateTime).toBe(f.grace.asOf);
  expect(screen.getByText('Grace period')).toBeTruthy();
  expect(invoice('Amount billed').textContent).toContain('$19.99');
  expect(invoice('Eligible for this invoice').textContent).toContain('$9.00');
  expect(invoice('Shortfall').textContent).toContain('$10.99');
  expect(invoice('Collected').textContent).toContain('$0.00');
  expect(invoice('Funding choice').textContent).toBe('Earnings');
  expect(invoice('Grace deadline').querySelector('time')?.dateTime).toBe(f.invoice.invoice.deadlineLocal);
  expect(invoice('Grace deadline').textContent).toMatch(/Feb 4, 2027.*00:00.*UTC-05:00/);
  expect(value('Future renewal', 'Method').textContent).toBe('Website');
  expect(value('Future renewal', 'Renewal amount').textContent).toContain('$19.99');
  expect(value('Future renewal', 'Due').querySelector('time')?.dateTime).toBe(f.grace.renewal?.dueAt);
  expect(container.querySelector('button, a, input, form')).toBeNull();
  expect(container.textContent).not.toContain(actorId);
});

it('distinguishes website-only eligibility from released earnings and keeps consent private', () => {
  const { container } = render(panel(withInvoice(f.authorized.invoice, { eligibleMinor: 2200 })));
  expect(invoice('Funding choice').textContent).toBe('Website');
  expect(invoice('Eligible for this invoice').textContent).toContain('$0.00');
  expect(invoice('Shortfall').textContent).toContain('$19.99');
  expect(payout('Available earnings').textContent).toContain('$22.00');
  expect(container.textContent).not.toContain(f.authorized.invoice.websiteConsent!.consentId);
  expect(container.querySelector('button, a, input, form')).toBeNull();
});

it('shows the signed deduction once, with the original remainder separate from current and scheduled money', () => {
  const data = { ...f.earnings, eligibleMinor: 300, nextPayout: { ...f.earnings.nextPayout!, netMinor: 401 } };
  const { container } = render(panel(data));
  expect(invoice('Earnings deduction').textContent).toContain('-$19.99');
  expect(container.textContent?.match(/-\$19\.99/g)).toHaveLength(1);
  expect(invoice('Balance after deduction').textContent).toContain('$2.01');
  expect(payout('Available earnings').textContent).toContain('$3.00');
  expect(payout('Scheduled net payout').textContent).toContain('$4.01');
  expect(payout('Scheduled run').querySelector('time')?.dateTime).toBe(data.nextPayout.runAt);
  expect(payout('Batch').textContent).toContain(data.nextPayout.batchId);
  expect(within(region('Latest invoice')).queryByText('Website payment')).toBeNull();
});

it('keeps paid coverage when future renewal stops and never converts a website receipt into a deduction', () => {
  const { container } = render(panel({ ...f.website, renewal: null, actions: [] }));
  expect(screen.getByText('No future renewal scheduled.')).toBeTruthy();
  expect(invoice('Website payment').textContent).toContain('$19.99');
  expect(invoice('Paid at').querySelector('time')?.dateTime).toBe(f.website.invoice?.paidAt);
  expect(screen.getByText('Paid coverage ends').nextElementSibling?.querySelector('time')?.dateTime).toBe(f.website.period?.endsAt);
  expect(payout('Scheduled net payout').textContent).toContain('$22.00');
  expect(container.textContent).not.toMatch(/Earnings deduction|Balance after deduction/);
  expect(container.textContent).not.toContain(f.website.invoice?.collection?.settlementId);
});

it('keeps a free Basic plan and an upcoming, active or expired grant separate without automatic renewal', () => {
  const { agreement, invoice: scheduled, asOf } = f.grant.result;
  const page = render(panel(basic()));
  expect(screen.getByRole('heading', { name: 'Basic' })).toBeTruthy();
  expect(screen.getByText('Free plan')).toBeTruthy();
  expect(screen.getByText('No invoices yet.')).toBeTruthy();
  expect(screen.getByText('Payout schedule unavailable.')).toBeTruthy();
  const grant = (i: Subscriptions.InvoiceLine, changes: Partial<Statement>) => Subscriptions.Statement.parse({
    ...basic(), agreement, agreements: [agreement], invoice: i, invoices: [i], actions: [], ...changes,
  });
  page.rerender(panel(grant(scheduled, { asOf })));
  expect(screen.getByRole('heading', { name: 'Basic' })).toBeTruthy();
  expect(screen.getByText('Grant scheduled')).toBeTruthy();
  page.rerender(panel(grant({ ...scheduled, status: 'grant' }, { plan: 'premium', period: {
    invoiceId: scheduled.invoiceId, kind: 'grant', startsAt: scheduled.startsAt, endsAt: scheduled.endsAt,
  } })));
  expect(screen.getByRole('heading', { name: 'Premium' })).toBeTruthy();
  expect(screen.getByText('Grant ends').nextElementSibling?.querySelector('time')?.dateTime).toBe(scheduled.endsAt);
  expect(invoice('Collected').textContent).toContain('$0.00');
  expect(screen.getByText('No future renewal scheduled.')).toBeTruthy();
  page.rerender(panel(grant({ ...scheduled, status: 'expired' }, { asOf: scheduled.endsAt })));
  expect(screen.getByRole('heading', { name: 'Basic' })).toBeTruthy();
  expect(screen.getByText('Expired')).toBeTruthy();
  expect(page.container.querySelector('button, a, input, form')).toBeNull();
});

it('keeps a missing invoice separate from the previous payment, its deadline and the future choice', () => {
  const first = f.enrollment.invoice;
  const i = f.invoice.invoice;
  const data = withInvoice(first, { plan: 'basic', period: null, benefits: [], invoices: [first], timeline: [],
    awaitingInvoice: { dueAt: i.startsAt, deadlineAt: i.deadlineAt!, deadlineLocal: i.deadlineLocal!,
      route: 'earnings', amountMinor: i.dueMinor, canStillSettle: 'earnings' } });
  render(panel(data));
  expect(screen.getByRole('heading', { name: 'Basic' })).toBeTruthy();
  expect(value('Awaiting renewal invoice', 'Grace deadline').textContent).toContain('UTC-05:00');
  expect(value('Awaiting renewal invoice', 'Expected amount').textContent).toContain('$19.99');
  expect(invoice('Website payment').textContent).toContain('$19.99');
  expect(value('Future renewal', 'Due').querySelector('time')?.dateTime).toBe(data.renewal?.dueAt);
});

it('shows unknown eligibility and a disputed failed payment without inventing spendable funds', () => {
  const page = render(panel(withInvoice({ ...f.invoice.invoice, eligibleMinor: null, shortfallMinor: null,
    actions: [] }, { eligibleMinor: null })));
  expect(invoice('Eligible for this invoice').textContent).toBe('Unknown');
  expect(invoice('Shortfall').textContent).toBe('Unknown');
  expect(payout('Available earnings').textContent).toBe('Unknown');
  page.rerender(panel(withInvoice({ ...f.failed.invoice, review: true, shortfallMinor: null, eligibleMinor: null },
    { renewal: { ...f.grace.renewal!, pendingReconciliation: true } })));
  expect(within(region('Latest invoice')).getByText('Under review')).toBeTruthy();
  expect(within(region('Latest invoice')).getByText('Website payment failed')).toBeTruthy();
  expect(invoice('Shortfall').textContent).toBe('Unknown');
  expect(screen.getByText('Renewal depends on the payment review.')).toBeTruthy();
  page.rerender(panel({ ...basic(), plan: 'review', actions: [] }));
  expect(screen.getByRole('heading', { name: 'Plan under review' })).toBeTruthy();
  expect(screen.queryByText('Free plan')).toBeNull();
});

it.each([f.pending, f.review])('keeps $receipt.status visible across cancellation and grace expiry', ({ invoice: i }) => {
  const page = render(panel(withInvoice(i, { renewal: { ...f.grace.renewal!, pendingReconciliation: true } })));
  expect(screen.getByText('Payment pending')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Premium' })).toBeTruthy();
  page.rerender(panel(withInvoice(i, { plan: 'basic', period: null, benefits: [], renewal: null })));
  expect(screen.getByRole('heading', { name: 'Basic' })).toBeTruthy();
  expect(screen.getByText('Payment pending')).toBeTruthy();
  page.rerender(panel(withInvoice(i, { plan: 'basic', period: null, benefits: [], asOf: i.deadlineAt!,
    renewal: { ...f.grace.renewal!, pendingReconciliation: true } })));
  expect(screen.getByText('Renewal depends on the payment review.')).toBeTruthy();
  expect(within(region('Latest invoice')).queryByText('Website payment')).toBeNull();
  expect(page.container.querySelector('button, a, input, form')).toBeNull();
});

it('provides keyboard focus for history and preserves signed Arabic amounts and isolated dates', async () => {
  const user = userEvent.setup();
  const page = render(panel(f.earnings, 'ar'));
  expect(region('الخطة وكشف الحساب').dir).toBe('rtl');
  const debit = value('أحدث فاتورة', 'الخصم من الأرباح').querySelector('bdi')!;
  expect(debit.dir).toBe('ltr');
  expect(debit.textContent).toContain(formatMoney('ar', -1999, 'USD', 2));
  await user.tab();
  const history = screen.getByText('الفواتير السابقة وسجل النشاط');
  expect(document.activeElement).toBe(history);
  await user.click(history);
  expect(history.closest('details')?.open).toBe(true);
  expect(history.closest('details')?.textContent).toContain(f.enrollment.invoice.invoiceId);
  expect(history.closest('details')?.textContent).toContain('صدرت الفاتورة');
  page.rerender(panel(f.grace, 'ar'));
  const deadline = value('أحدث فاتورة', 'نهاية المهلة').querySelector('time')!;
  expect(deadline.dateTime).toBe(f.invoice.invoice.deadlineLocal);
  expect(deadline.querySelector('bdi[dir=ltr]')?.textContent).toContain('UTC-05:00');
  expect(page.container.textContent).not.toMatch(/Premium|Earnings|Paid|Unknown/);
});

it('removes statement and history in the same render on session, account, maker or market changes', () => {
  const state = api.value;
  const page = render(panel(f.earnings));
  for (const change of [
    { person: null }, { restoring: true }, { person: { personId: other } }, { ownedMaker: null },
    { ownedMaker: { ...maker, id: other } }, { ownedMaker: { ...maker, personId: other } },
    { ownedMaker: { ...maker, marketId: other } }, { marketId: other }, { market: null },
    { market: { ...market, id: other } }, { market: { ...market, currency: 'EUR' } },
    { market: { ...market, currencyExponent: 3 } }, { market: { ...market, timezone: 'UTC' } },
    { isSessionCurrent: () => true },
  ]) {
    expect(page.container.textContent).toContain(f.enrollment.invoice.invoiceId);
    api.value = { ...state, ...change };
    page.rerender(panel(f.earnings));
    expect(page.container.textContent).not.toMatch(/Premium|19\.99|0000-4000/);
    api.value = state;
    page.rerender(panel(f.earnings));
  }
  session.mockReturnValue(false);
  page.rerender(panel(f.earnings));
  expect(page.container.textContent).not.toMatch(/Premium|19\.99|0000-4000/);
});

it('rejects malformed, foreign or inconsistent data without retaining financial details', () => {
  const page = render(panel(f.earnings));
  for (const bad of [
    null, { ...f.grace, injected: 'private' }, { ...f.grace, invoice: f.website.invoice },
    { ...f.earnings, deductions: [] }, { ...f.grace, agreements: [{ ...f.invoice.agreement, actorId: other }] },
    { ...basic(), owner: { ...f.owner, actorId: other } }, { ...basic(), owner: { ...f.owner, makerId: other } },
    { ...basic(), owner: { ...f.owner, marketId: other } },
  ]) {
    page.rerender(panel(bad));
    expect(page.container.textContent).toBe('Statement unavailable.');
  }
});

it('labels the original deadline after a cancellation, expiry or unresolved payment at the deadline', () => {
  const stopped = (status: 'expired' | 'canceled' | 'pending') => {
    const i = status === 'pending' ? f.pending.invoice : { ...f.invoice.invoice, status, currentRoute: null,
      shortfallMinor: null, eligibleMinor: null, actions: [] };
    return withInvoice(i, { plan: 'basic', period: null, renewal: null, benefits: [],
      asOf: status === 'canceled' ? f.grace.asOf : i.deadlineAt! });
  };
  const page = render(panel(stopped('canceled')));
  for (const status of ['canceled', 'expired', 'pending'] as const) {
    page.rerender(panel(stopped(status)));
    expect(screen.getByRole('heading', { name: 'Basic' })).toBeTruthy();
    expect(invoice('Original grace deadline').textContent).toMatch(/Feb 4, 2027.*UTC-05:00/);
    expect(screen.queryByText('Grace period')).toBeNull();
    expect(screen.queryByText('Shortfall')).toBeNull();
    expect(screen.queryByText('Paid coverage ends')).toBeNull();
  }
});

it('shows the accepted schedule as historical terms with the original offset across daylight saving time', async () => {
  const user = userEvent.setup();
  const page = render(panel({ ...f.website, renewal: null, actions: [] }));
  await user.tab();
  await user.tab();
  const toggle = screen.getByText('Accepted terms');
  expect(document.activeElement).toBe(toggle);
  await user.click(toggle);
  const details = toggle.closest('details')!;
  expect(details.open).toBe(true);
  expect(details.textContent).toContain('Original prices only. Check future renewal for the current choice.');
  const prices = within(details).getAllByRole('listitem');
  expect(prices).toHaveLength(4);
  expect(prices.map(item => item.querySelector('time')?.dateTime))
    .toEqual(f.quote.quote.premium?.schedule.map(b => b.dueLocal));
  expect(prices[0].textContent).toMatch(/UTC-05:00.*\$19\.99/);
  expect(prices[3].textContent).toMatch(/UTC-04:00.*\$29\.99/);
  expect(screen.getByText('Offer closed').nextElementSibling?.querySelector('time')?.dateTime)
    .toBe(f.quote.quote.premium?.offerClosesAt);
  expect(screen.getByText('No future renewal scheduled.')).toBeTruthy();
  const { agreement, invoice: i, asOf } = f.reactivation.result;
  page.rerender(panel(withInvoice(i, { asOf, agreement, agreements: [agreement], invoices: [i], timeline: [],
    renewal: null, period: { kind: 'paid', startsAt: i.startsAt, endsAt: i.endsAt, invoiceId: i.invoiceId } })));
  expect(page.container.textContent).not.toContain('$19.99');
  expect(page.container.textContent).toContain('$29.99');
});

it('keeps the original signed deduction in history after the next unpaid month starts', async () => {
  const user = userEvent.setup();
  const schedule = f.quote.quote.premium!.schedule;
  const i = { ...f.invoice.invoice, invoiceId: other, month: 2, startsAt: schedule[2].dueAt,
    endsAt: schedule[3].dueAt, deadlineAt: schedule[2].deadlineAt, deadlineLocal: schedule[2].deadlineLocal };
  const next = withInvoice(i, { asOf: i.startsAt, invoices: [i, ...f.earnings.invoices],
    deductions: f.earnings.deductions, period: { invoiceId: other, kind: 'grace', startsAt: i.startsAt,
      endsAt: i.deadlineAt! }, renewal: null, nextCutoffAt: null, nextRunAt: null, actions: ['invoice'] });
  render(panel(next));
  expect(within(region('Latest invoice')).queryByText('Earnings deduction')).toBeNull();
  const toggle = screen.getByText('Earlier invoices and activity');
  await user.click(toggle);
  expect(toggle.closest('details')?.textContent).toContain('-$19.99');
  expect(toggle.closest('details')?.textContent).toContain(f.earnings.deductions[0].invoiceId);
  expect(toggle.closest('details')?.textContent).toContain('$2.01');
  expect(invoice('Shortfall').textContent).toContain('$10.99');
});
