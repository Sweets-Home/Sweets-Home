import { act, render, screen, within } from '@testing-library/react';
import { subscriptionFixtures as f, Subscriptions as S } from '@sah/contracts';
import { formatMoney } from '@sah/i18n';
import { afterEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../lib/locale';
import { SubscriptionAdmin, captureSubscriptionRead, type Selection, type StaffSession } from './subscription-admin';

const { marketId, makerId } = f.owner;
const { invoiceId } = f.finance;
const finance = { role: 'FIN', makerId, invoiceId } as const;
const support = { role: 'SUP', makerId } as const;
const session = ({ role, actorId } = f.financeTarget as S.FinanceTarget | S.SupportTarget): StaffSession => ({
  mode: 'fixture', marketId, client: {}, restoring: false, isSessionCurrent: () => true,
  market: { id: marketId, currency: 'USD', currencyExponent: 2, timezone: 'America/New_York' },
  person: { personId: actorId, grants: [{ role, marketId, expiresAt: null }] },
});
function panel(api: StaffSession, selection: Selection, read: ReturnType<typeof captureSubscriptionRead>, locale: 'en' | 'ar' = 'en') {
  return <LocaleProvider locale={locale}><SubscriptionAdmin session={api} selection={selection} read={read} /></LocaleProvider>;
}
function show(api = session(), selection: Selection = finance, payload: unknown = f.finance, locale: 'en' | 'ar' = 'en') {
  const read = captureSubscriptionRead(api, selection, payload);
  const view = render(panel(api, selection, read, locale));
  return { ...view, change: (next: StaffSession, target = selection) => view.rerender(panel(next, target, read, locale)) };
}
function hidden() {
  expect(screen.getByRole('status').textContent).toBe('Subscription details unavailable.');
  expect(document.querySelector('time, bdi, details, dl, li, a, button, input')).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/00000000-|19\.99|raw-provider|Duplicate payment|Paid/);
}
afterEach(() => vi.useRealTimers());

it('keeps the balanced settlement distinct from an open duplicate review, with dated evidence and separate totals', () => {
  const { container } = show();
  const invoice = screen.getByRole('region', { name: 'Subscription investigation' });
  for (const label of ['Balanced', 'Review required', 'Paid', 'Duplicate payment', 'Open', 'Verified', 'Website',
    'Consent version', 'Grace period', 'USD', 'America/New_York', invoiceId, makerId, marketId, f.finance.agreementId,
    f.finance.attempts[0].consentId, f.finance.attempts[0].evidenceId, f.finance.attempts[0].journalId,
    f.finance.exceptions[0].evidenceId]) {
    expect(invoice.textContent).toContain(label);
  }
  expect(invoice.querySelectorAll('time[datetime="' + f.finance.asOf + '"]').length).toBeGreaterThanOrEqual(4);
  const food = within(invoice).getByRole('region', { name: 'Food orders' });
  expect(food.textContent).toContain('$9.00');
  expect(food.textContent).toContain('$0.61');
  expect(food.textContent).not.toContain('$19.99');
  const subscription = within(invoice).getByRole('region', { name: 'Subscription totals' });
  expect(subscription.textContent).toContain('$19.99');
  expect(subscription.textContent).toContain('$0.00');
  expect(subscription.textContent).not.toContain('$9.00');
  expect(container.querySelector('button, input, a, select, form, textarea')).toBeNull();
});

it('renders disputed and missing evidence without turning unknown amounts into zeros or implying verification', () => {
  const v = S.Reconciliation.parse(f.finance);
  v.balanced = false;
  v.periods = null;
  v.totals.foodPayableMinor = v.totals.foodTaxMinor = null;
  Object.assign(v.attempts[0], { consentVersion: null, verified: false, evidenceId: null, resultId: null,
    journalId: null, outcome: null, decidedAt: null });
  Object.assign(v.exceptions[0], { status: 'investigating', version: 2 });
  v.investigations = [{ invoiceId, evidenceId: v.exceptions[0].evidenceId, reason: 'duplicate_success',
    version: 2, explanation: 'awaiting_provider_confirmation', at: v.asOf }];
  show(session(), finance, v);
  expect(screen.getByText('Out of balance')).toBeTruthy();
  expect(screen.getByText('Unverified')).toBeTruthy();
  expect(screen.getByText('Investigating')).toBeTruthy();
  expect(screen.getByText('Awaiting provider confirmation')).toBeTruthy();
  expect(screen.queryByText('Settled')).toBeNull();
  const food = screen.getByRole('region', { name: 'Food orders' });
  expect(within(food).getAllByText('Unknown')).toHaveLength(2);
  expect(food.textContent).not.toContain('$0.00');
});

it('shows an earnings allocation, historical remainder and payout separately from a verified deduction', () => {
  const v = S.Reconciliation.parse(f.finance);
  Object.assign(v, { review: false, exceptions: [], route: 'earnings', remainingAfterDeductionMinor: 201,
    earningsDeductedMinor: 1999, websiteMinor: 0, payoutBatchIds: [f.approver.actorId] });
  v.attempts[0].route = 'earnings';
  Object.assign(v.totals, { earningsDeductedMinor: 1999, websiteMinor: 0, foodTaxMinor: -61 });
  v.allocations = [{ invoiceId, allocationId: f.admin.actorId, orderId: f.supportTarget.actorId,
    payableId: f.owner.actorId, amountMinor: 1999, offsetMinor: 0, verified: true, batchId: f.approver.actorId, payoutMinor: 504 }];
  const { container } = show(session(), finance, v);
  for (const label of ['No review required', 'Earnings', '$2.01', '$5.04', '-$0.61', v.allocations[0].payableId,
    v.allocations[0].batchId!, 'No open exceptions']) expect(container.textContent).toContain(label);
});

it('limits Support to localized time and status, including a correction one second after fallback', () => {
  const api = session(f.supportTarget);
  const timeline = [...f.support.timeline, { status: 'fallback', at: '2027-02-04T05:00:00.000Z' },
    { status: 'correction', at: '2027-02-04T05:00:01.000Z' }];
  const { container } = show(api, support, { ...f.support, timeline });
  const history = screen.getByRole('region', { name: 'Subscription history' });
  expect(within(history).getAllByRole('listitem')).toHaveLength(3);
  expect(history.textContent).toContain('Paid');
  expect(history.textContent).toContain('Correction');
  expect(history.querySelectorAll('time')[2].textContent).toContain(':01');
  expect(container.innerHTML).not.toMatch(/00000000-|USD|\$|Finance|Invoice|evidence|review|consent/i);
  expect(container.querySelector('button, a, input, details, dl')).toBeNull();
});

it.each([f.finance, { ...f.support, invoiceId }, { ...f.support, owner: f.financeTarget },
  { ...f.support, timeline: [{ ...f.support.timeline[0], payload: 'raw-provider' }] },
  { ...f.support, timeline: [{ ...f.support.timeline[0], status: 'raw-provider' }] },
])('rejects excess or foreign Support data %#', payload => {
  show(session(f.supportTarget), support, payload);
  hidden();
});

it.each([f.support, null, { ...f.finance, provider: 'raw-provider' },
  { ...f.finance, attempts: [{ ...f.finance.attempts[0], invoiceId: makerId }] },
  { ...f.finance, exceptions: [{ ...f.finance.exceptions[0], reason: 'raw-provider' }] },
  ...[{ actorId: makerId }, { marketId: makerId }, { makerId: marketId }, { currency: 'EUR' }, { role: 'SUP' }]
    .map(change => ({ ...f.finance, owner: { ...f.finance.owner, ...change } })),
])('rejects malformed or misbound Finance data %#', payload => {
  show(session(), finance, payload);
  hidden();
});

it.each(['OWN', 'OPS', 'LEAD', 'ADM', 'SUP', 'COMP', ''])('does not infer Finance access from %s', role => {
  const api = session();
  api.person!.grants[0].role = role;
  show(api);
  hidden();
});

it.each([{ makerId: invoiceId }, { invoiceId: makerId }, { role: undefined }, { role: 'SUP' }])(
  'requires an explicit current role, maker and Finance invoice %#', change => {
    show(session(), { ...finance, ...change } as Selection);
    hidden();
  });

it.each([{ marketId: makerId }, { expiresAt: 'not-a-date' }, { expiresAt: '2050-02-31T10:00:00Z' },
  { expiresAt: '2050-01-01T10:00:00' }, { expiresAt: '2021-01-01T00:00:00Z' }])(
  'requires an applicable, unexpired grant at capture %#', change => {
    const api = session();
    Object.assign(api.person!.grants[0], change);
    show(api);
    hidden();
  });

it('checks a platform grant against the selected market and hides Finance on an explicit Support switch', () => {
  const api = session();
  api.person!.grants[0].marketId = null;
  api.person!.grants.push({ role: 'SUP', marketId, expiresAt: null });
  const { change } = show(api);
  expect(screen.getByText(invoiceId)).toBeTruthy();
  change(api, support);
  hidden();
});

it.each(['client', 'person', 'restoring', 'signed out', 'not current', 'market', 'active market', 'currency',
  'exponent', 'role removed', 'grant replaced', 'grant renewed', 'mode', 'invoice', 'maker'])(
  'removes the old read immediately on a change to %s', reason => {
    const api = session();
    const { change } = show(api);
    expect(screen.getByText(invoiceId)).toBeTruthy();
    const next = { ...api };
    const target = { ...finance };
    switch (reason) {
      case 'client': next.client = {}; break;
      case 'person': next.person = { ...api.person! }; break;
      case 'restoring': next.restoring = true; break;
      case 'signed out': next.person = null; break;
      case 'not current': next.isSessionCurrent = () => false; break;
      case 'market': next.market = { ...api.market!, id: makerId }; break;
      case 'active market': next.marketId = makerId; break;
      case 'currency': next.market = { ...api.market!, currency: 'EUR' }; break;
      case 'exponent': next.market = { ...api.market!, currencyExponent: 3 }; break;
      case 'role removed': next.person!.grants = []; break;
      case 'grant replaced': next.person!.grants = [{ ...next.person!.grants[0] }]; break;
      case 'grant renewed': next.person!.grants[0].expiresAt = '2050-01-01T10:00:00Z'; break;
      case 'mode': next.mode = 'real'; break;
      case 'invoice': target.invoiceId = makerId; break;
      case 'maker': target.makerId = invoiceId; break;
    }
    change(next, target);
    hidden();
  });

it.each(['FIN', 'SUP'] as const)('expires an idle %s read without substitution by another grant', role => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-02-02T00:00:00Z'));
  const api = session(role === 'FIN' ? f.financeTarget : f.supportTarget);
  api.person!.grants[0].expiresAt = '2027-02-01T19:00:01-05:00';
  api.person!.grants.push({ role, marketId, expiresAt: null });
  if (role === 'FIN') show(api);
  else show(api, support, f.support);
  act(() => vi.advanceTimersByTime(999));
  expect(screen.getByText('Paid')).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  hidden();
});

it('will not reuse a previous read after logout and remount with the same actor', () => {
  const api = session();
  const read = captureSubscriptionRead(api, finance, f.finance);
  const view = render(panel(api, finance, read));
  view.rerender(panel({ ...api, person: null }, finance, read));
  hidden();
  view.unmount();
  render(panel(session(), finance, read));
  hidden();
});

it('renders RTL Arabic amounts, dates, review and reference disclosures without raw codes', () => {
  const { container } = show(session(), finance, f.finance, 'ar');
  const region = screen.getByRole('region', { name: 'التحقق من الاشتراك' });
  expect(region.closest('[dir]')?.getAttribute('dir')).toBe('rtl');
  expect(region.textContent).toContain('دفعة مكررة');
  for (const minor of [1999, 900, 61, 0]) expect(region.textContent).toContain(formatMoney('ar', minor, 'USD', 2));
  expect(region.querySelector('bdi[dir=ltr]')?.textContent).toBeTruthy();
  expect(region.querySelector('summary')).toBeTruthy();
  expect(container.textContent).not.toMatch(/duplicate_success|paid|Finance|Verified|Unknown/);
});

it('handles empty Arabic Support history without exposing references', () => {
  const { container } = show(session(f.supportTarget), support, { ...f.support, timeline: [] }, 'ar');
  expect(screen.getByText('لا توجد أحداث مسجّلة.')).toBeTruthy();
  expect(container.innerHTML).not.toMatch(/00000000-|USD|\$/);
});

it('checks the actor even if the account object and client are reused', () => {
  const api = session();
  const { change } = show(api);
  expect(screen.getByText(invoiceId)).toBeTruthy();
  api.person!.personId = f.supportTarget.actorId;
  change(api);
  hidden();
});

it('does not substitute a Finance read for Support on an account with both grants', () => {
  const api = session();
  api.person!.grants.push({ role: 'SUP', marketId, expiresAt: null });
  const { rerender } = show(api);
  const history = { ...f.support, owner: { ...f.support.owner, actorId: api.person!.personId } };
  rerender(panel(api, support, captureSubscriptionRead(api, support, history)));
  expect(screen.getByRole('region', { name: 'Subscription history' })).toBeTruthy();
  expect(document.body.innerHTML).not.toMatch(/00000000-|USD|\$|Finance|Invoice|evidence|review|consent/i);
});

it('keeps the original market scope even if the same grant object changes', () => {
  const api = session(f.supportTarget);
  const { change } = show(api, support, f.support);
  expect(screen.getByText('Paid')).toBeTruthy();
  api.person!.grants[0].marketId = null;
  change(api);
  hidden();
});

it('cannot revive a read first captured while signed out', () => {
  const api = session();
  const read = captureSubscriptionRead({ ...api, person: null }, finance, f.finance);
  render(panel(api, finance, read));
  hidden();
});
