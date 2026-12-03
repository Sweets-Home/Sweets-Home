import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ApiError, createApiClient, fixtureMoneyTrail, type ApiClient, type Market, type Me } from '@sah/contracts';
import { beforeEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../lib/locale';
import { canOpenOps } from '../lib/staff-access';
import { OpsConsole } from './OpsConsole';

const api = vi.hoisted(() => ({ value: {} }));
vi.mock('../lib/api', () => ({ useApi: () => api.value }));

const market: Market = {
  id: 'm1', code: 'MD-SANDBOX', name: 'Maryland pilot', currency: 'USD', currencyExponent: 2,
  timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled: true,
};
const person: Me = {
  personId: 'staff-fixture', displayName: 'Synthetic staff', preferredLanguage: 'en',
  grants: [{ role: 'OWN', marketId: 'm1', expiresAt: null }, { role: 'FIN', marketId: null, expiresAt: null }],
};
const review = {
  unresolvedPayments: [{ id: 'attempt-review', sellerOrderId: 'o2', status: 'unknown', since: '2026-12-07T15:00:00.000Z' }],
  refundsNeedingAttention: [{ id: 'refund-review' }], deadJobs: [{ id: 'dead-job', kind: 'response_expiry' }],
  handoffReviews: [{ sellerOrderId: 'o2' }], pendingApprovals: [{ id: 'approval-review' }],
  reconciliationExceptions: [{ id: 'recon-review', kind: 'missing_provider' }],
};
const consolePage = (locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}><OpsConsole /></LocaleProvider>;
const refreshMarket = vi.fn(async () => {});
const open = (ops: Partial<ApiClient['ops']> = {}) => {
  Object.assign(api.value, { person, market, mode: 'fixture', restoring: false, refreshMarket, client: { ops: {
    paymentReview: async () => review, ...ops,
  } } });
  return render(consolePage());
};
const order = (value: string) => fireEvent.change(screen.getByLabelText('Order ID'), { target: { value } });

function deferred<T>() {
  let finish!: (value: T) => void;
  const result = new Promise<T>((resolve) => { finish = resolve; });
  return { finish, result };
}

beforeEach(() => { refreshMarket.mockClear(); });

const attention = {
  childId: '00000000-0000-4000-8000-000000000101', clientIntentId: '00000000-0000-8000-8000-000000000102',
  makerId: 'b', marketId: market.id, since: '2026-12-07T15:30:00.000Z', status: 'needs_attention', chargedMinor: 0,
} as const;
const scopedStaff: Me = { ...person, grants: [{ role: 'OPS', marketId: market.id, expiresAt: null }] };

function openAttention(ops: Record<string, unknown>, staff: Me = scopedStaff) {
  Object.assign(api.value, { person: staff, market, mode: 'fixture', restoring: false, refreshMarket, client: { ops } });
  return render(consolePage());
}

it('blocks duplicate admits, retries busy with the same key, and reports a rejected admission after refresh', async () => {
  const paymentReview = vi.fn().mockResolvedValueOnce({ ...review, checkoutAttention: [attention] }).mockResolvedValue(review);
  let fail!: (reason: unknown) => void;
  const held = new Promise<never>((_, reject) => { fail = reject; });
  const admitCheckoutAttention = vi.fn().mockImplementationOnce(() => held)
    .mockResolvedValue({ childId: attention.childId, status: 'rejected' });
  const rejectCheckoutAttention = vi.fn();
  openAttention({ paymentReview, admitCheckoutAttention, rejectCheckoutAttention });
  const inbox = await screen.findByRole('region', { name: 'Checkout requests needing attention' });
  expect(within(inbox).getByText('Little Date Kitchen')).toBeTruthy();
  expect(within(inbox).getByText('Not charged')).toBeTruthy();
  const admit = within(inbox).getByRole('button', { name: 'Admit now' });
  act(() => { fireEvent.click(admit); fireEvent.click(admit); });
  expect(admitCheckoutAttention).toHaveBeenCalledTimes(1);
  expect(admitCheckoutAttention.mock.calls[0]).toEqual([market.id, attention.childId, { idempotencyKey: expect.any(String) }]);
  await act(async () => { fail(new ApiError(503, 'checkout_attention_busy')); });
  expect(within(inbox).getByRole('alert')).toBeTruthy();
  expect(rejectCheckoutAttention).not.toHaveBeenCalled();
  fireEvent.click(within(inbox).getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Checkout request rejected.')).toBeTruthy();
  expect(admitCheckoutAttention.mock.calls[1]).toEqual(admitCheckoutAttention.mock.calls[0]);
  expect(paymentReview).toHaveBeenCalledTimes(2);
  expect(within(inbox).queryByText('Little Date Kitchen')).toBeNull();
});

it.each([[408, 'request_timeout'], [0, 'network_error']] as const)(
  'retains the exact reject command after ambiguous failure %s and blocks an opposing admit', async (status, code) => {
    const paymentReview = vi.fn().mockResolvedValueOnce({ ...review, checkoutAttention: [attention] }).mockResolvedValue(review);
    const rejectCheckoutAttention = vi.fn().mockRejectedValueOnce(new ApiError(status, code))
      .mockResolvedValueOnce({ childId: attention.childId, status: 'rejected' });
    const admitCheckoutAttention = vi.fn();
    openAttention({ paymentReview, rejectCheckoutAttention, admitCheckoutAttention });
    const inbox = await screen.findByRole('region', { name: 'Checkout requests needing attention' });
    fireEvent.change(within(inbox).getByRole('textbox', { name: 'Reason' }), { target: { value: '  Original reason  ' } });
    fireEvent.click(within(inbox).getByRole('button', { name: 'Reject with reason' }));
    const retry = await within(inbox).findByRole('button', { name: 'Try again' });
    expect(within(inbox).queryByRole('button', { name: 'Admit now' })).toBeNull();
    expect(within(inbox).queryByRole('textbox', { name: 'Reason' })).toBeNull();
    expect(admitCheckoutAttention).not.toHaveBeenCalled();
    expect(rejectCheckoutAttention).toHaveBeenCalledExactlyOnceWith(
      market.id, attention.childId, 'Original reason', { idempotencyKey: expect.any(String) },
    );
    fireEvent.click(retry);
    expect(await within(inbox).findByText('Checkout request rejected.')).toBeTruthy();
    expect(rejectCheckoutAttention.mock.calls[1]).toEqual(rejectCheckoutAttention.mock.calls[0]);
  },
);

it('allows a corrected reason and a fresh key after a definitive invalid input response', async () => {
  const rejectCheckoutAttention = vi.fn().mockRejectedValueOnce(new ApiError(422, 'invalid_request'))
    .mockResolvedValueOnce({ childId: attention.childId, status: 'rejected' });
  const paymentReview = vi.fn().mockResolvedValueOnce({ ...review, checkoutAttention: [attention] }).mockResolvedValue(review);
  openAttention({ paymentReview, rejectCheckoutAttention });
  const inbox = await screen.findByRole('region', { name: 'Checkout requests needing attention' });
  fireEvent.change(within(inbox).getByRole('textbox', { name: 'Reason' }), { target: { value: ' First reason ' } });
  fireEvent.click(within(inbox).getByRole('button', { name: 'Reject with reason' }));
  await within(inbox).findByRole('alert');
  fireEvent.change(within(inbox).getByRole('textbox', { name: 'Reason' }), { target: { value: ' Corrected reason ' } });
  fireEvent.click(within(inbox).getByRole('button', { name: 'Reject with reason' }));
  await within(inbox).findByText('Checkout request rejected.');
  expect(rejectCheckoutAttention.mock.calls[1][2]).toBe('Corrected reason');
  expect(rejectCheckoutAttention.mock.calls[1][3].idempotencyKey).not.toBe(rejectCheckoutAttention.mock.calls[0][3].idempotencyKey);
});

it('requires a reason and hides foreign entries and stale responses after changing staff scope', async () => {
  const outcome = deferred<{ childId: string; status: 'rejected' }>();
  const rejectCheckoutAttention = vi.fn(() => outcome.result);
  const paymentReview = vi.fn().mockResolvedValueOnce({ ...review, checkoutAttention: [attention] })
    .mockResolvedValue({ ...review, checkoutAttention: [{ ...attention, marketId: 'outside' }] });
  const view = openAttention({ paymentReview, rejectCheckoutAttention });
  const inbox = await screen.findByRole('region', { name: 'Checkout requests needing attention' });
  const reject = within(inbox).getByRole('button', { name: 'Reject with reason' }) as HTMLButtonElement;
  const reason = within(inbox).getByRole('textbox', { name: 'Reason' });
  expect(reject.disabled).toBe(true);
  fireEvent.change(reason, { target: { value: '   ' } });
  expect(reject.disabled).toBe(true);
  fireEvent.change(reason, { target: { value: '  Could not fulfil  ' } });
  fireEvent.click(reject);
  expect(rejectCheckoutAttention).toHaveBeenCalledExactlyOnceWith(market.id, attention.childId, 'Could not fulfil', { idempotencyKey: expect.any(String) });
  Object.assign(api.value, { person: { ...scopedStaff, personId: 'other-staff' } });
  view.rerender(consolePage());
  await act(async () => { outcome.finish({ childId: attention.childId, status: 'rejected' }); });
  expect(screen.queryByText('Could not fulfil')).toBeNull();
  expect(screen.queryByText('Checkout request rejected.')).toBeNull();
  expect(screen.queryByText('Little Date Kitchen')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Admit now' })).toBeNull();
  expect(paymentReview).toHaveBeenCalledTimes(2);
});

it('keeps existing inbox counts for a finance role while withholding checkout attention controls', async () => {
  openAttention({ paymentReview: async () => ({ ...review, checkoutAttention: [attention] }) }, person);
  expect(await screen.findByText('Unresolved payments')).toBeTruthy();
  expect(screen.queryByText('Little Date Kitchen')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reject with reason' })).toBeNull();
});

it('does not let a read already in flight clear a newer action denial', async () => {
  const olderRead = deferred<typeof review & { checkoutAttention: (typeof attention)[] }>();
  const paymentReview = vi.fn().mockResolvedValueOnce({ ...review, checkoutAttention: [attention] })
    .mockImplementationOnce(() => olderRead.result).mockResolvedValue({ ...review, checkoutAttention: [] });
  let deny!: (reason: unknown) => void;
  const pending = new Promise<never>((_, reject) => { deny = reject; });
  const admitCheckoutAttention = vi.fn(() => pending);
  openAttention({ paymentReview, admitCheckoutAttention });
  const panel = await screen.findByRole('region', { name: 'Payment review' });
  fireEvent.click(await within(panel).findByRole('button', { name: 'Admit now' }));
  fireEvent.click(within(panel).getByRole('button', { name: 'Refresh' }));
  await act(async () => { deny(new ApiError(403, 'missing_grant')); });
  await act(async () => { olderRead.finish({ ...review, checkoutAttention: [attention] }); });
  expect(within(panel).getByRole('alert')).toBeTruthy();
  expect(within(panel).queryByText('Little Date Kitchen')).toBeNull();
  fireEvent.click(within(panel).getByRole('button', { name: 'Refresh' }));
  expect(await within(panel).findByText('No checkout requests need attention.')).toBeTruthy();
  expect(within(panel).queryByRole('alert')).toBeNull();
});

it('shows journal lines, maker payable and adjustments in the money trail beside the charge, refund and balance transaction', async () => {
  const moneyTrail = vi.fn(async () => fixtureMoneyTrail());
  open({ moneyTrail });
  order('  o2  ');
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  const trail = await screen.findByRole('region', { name: 'Money trail' });
  expect(moneyTrail).toHaveBeenCalledExactlyOnceWith('o2');
  const showing = within(trail);
  for (const name of ['Charges', 'Refunds', 'Provider balance transactions', 'Journal entries', 'Maker payable', 'Adjustments', 'Reconciliation runs', 'Open exceptions']) {
    expect(showing.getByRole('heading', { name })).toBeTruthy();
  }
  const expected = [
    ['Charges', 'pi_fixture_charge'], ['Refunds', 're_fixture_refund'],
    ['Provider balance transactions', 'txn_fixture_charge'], ['Journal entries', 'journal_fixture_charge'],
    ['Journal entries', 'maker-processor-cost:o2'], ['Reconciliation runs', 'run_fixture_md'], ['Adjustments', 'processor_cost'],
  ];
  for (const [section, value] of expected) {
    const block = showing.getByRole('heading', { name: section }).closest('section')!;
    expect(within(block).getByText(value)).toBeTruthy();
  }
  expect(showing.getAllByText(/\$21\.20/).length).toBeGreaterThan(1);
  expect(showing.getByText(/\$16\.80/)).toBeTruthy();
});

it('requires a trimmed reason and blocks duplicate pause writes until the server confirms', async () => {
  const response = deferred<Market>();
  const pause = vi.fn(() => response.result);
  const resume = vi.fn(async () => market);
  open({ pause, resume });
  const reason = screen.getByRole('textbox', { name: 'Reason' }) as HTMLInputElement;
  const submit = screen.getByRole('button', { name: 'Pause new orders' }) as HTMLButtonElement;
  expect(submit.disabled).toBe(true);
  fireEvent.change(reason, { target: { value: '    ' } });
  expect(submit.disabled).toBe(true);
  fireEvent.change(reason, { target: { value: '  coverage gap  ' } });
  const form = submit.closest('form')!;
  act(() => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(pause).toHaveBeenCalledExactlyOnceWith('m1', 'coverage gap');
  expect(submit.disabled).toBe(true);
  await act(async () => { response.finish({ ...market, checkoutEnabled: false }); });
  expect(reason.value).toBe('');
  expect(refreshMarket).toHaveBeenCalledTimes(1);
  fireEvent.change(reason, { target: { value: ' cover restored ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Resume new orders' }));
  await screen.findByRole('button', { name: 'Pause new orders' });
  expect(resume).toHaveBeenCalledExactlyOnceWith('m1', 'cover restored');
});

it('shows all six inbox counts and a localized 403 independently of other panels', async () => {
  const paymentReview = vi.fn<() => ReturnType<ApiClient['ops']['paymentReview']>>()
    .mockResolvedValueOnce(review).mockRejectedValueOnce(new ApiError(403, 'missing_grant'));
  open({ paymentReview });
  const inbox = await screen.findByRole('region', { name: 'Payment review' });
  await within(inbox).findByText('Unresolved payments');
  for (const label of ['Unresolved payments', 'Refunds needing attention', 'Dead jobs', 'Handoff reviews', 'Pending approvals', 'Reconciliation exceptions']) {
    expect(within(inbox).getByText(label).parentElement?.textContent).toMatch(/1/);
  }
  fireEvent.click(within(inbox).getByRole('button', { name: 'Refresh' }));
  expect(await within(inbox).findByText('Your role does not allow this action here.')).toBeTruthy();
});

it.each([
  ['2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z', '23 hours'],
  ['2026-11-01', '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z', '25 hours'],
])('shows the exact server window for market day %s', async (localDate, rangeFrom, rangeTo, duration) => {
  const reconcile = vi.fn(async () => ({
    runId: 'run_fixture_md', marketId: market.id, localDate, timeZone: market.timezone, rangeFrom, rangeTo,
    imported: false, matched: 2, openExceptions: [],
  }));
  open({ reconcile });
  fireEvent.change(screen.getByLabelText('Business day (market time)'), { target: { value: localDate } });
  fireEvent.click(screen.getByRole('button', { name: 'Run reconciliation' }));
  expect(await screen.findByText(rangeFrom)).toBeTruthy();
  expect(screen.getByText(rangeTo)).toBeTruthy();
  expect(screen.getByText(duration)).toBeTruthy();
  expect(reconcile).toHaveBeenCalledExactlyOnceWith(market.id, localDate);
});

it('discards a late lookup after the staff member changes the order or session', async () => {
  const old = deferred<ReturnType<typeof fixtureMoneyTrail>>();
  const moneyTrail = vi.fn(async (id: string) => id === 'o-old' ? old.result : { ...fixtureMoneyTrail(), orderId: id });
  const view = open({ moneyTrail });
  order('o-old');
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  order('o-new');
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  expect(await screen.findByText('o-new')).toBeTruthy();
  await act(async () => { old.finish({ ...fixtureMoneyTrail(), orderId: 'o-old' }); });
  expect(screen.queryByText('o-old')).toBeNull();
  Object.assign(api.value, { person: { ...person, personId: 'buyer', grants: [{ role: 'customer', marketId: market.id, expiresAt: null }] } });
  view.rerender(consolePage('ar'));
  expect(screen.getByRole('alert').textContent).toContain('دورك لا يسمح بهذا الإجراء هنا.');
  expect(screen.queryByText('o-new')).toBeNull();
});


it('distinguishes missing projections from explicit empty and null data', async () => {
  const trail = fixtureMoneyTrail();
  const moneyTrail = vi.fn(async (id: string) => id === 'legacy' ? {
    ...trail, orderId: id, journals: undefined, makerPayable: undefined, adjustments: undefined,
    payable: { status: 'earned', amountMinor: 999999 }, unexpectedSecret: 'unlisted-fixture-field',
  } : {
    ...trail, orderId: id, journals: [], makerPayable: null, adjustments: [],
  });
  open({ moneyTrail });
  order('legacy');
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  const first = await screen.findByRole('region', { name: 'Money trail' });
  expect(within(first).getAllByText('Data unavailable')).toHaveLength(3);
  expect(within(first).queryByText(/unlisted-fixture-field|9,999\.99/)).toBeNull();
  order('explicit');
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  expect(await screen.findByText('No maker payable recorded')).toBeTruthy();
  const second = screen.getByRole('region', { name: 'Money trail' });
  expect(within(second).getAllByText('None recorded')).toHaveLength(3);
});

it('coalesces reconciliation writes and drops a late reply after a market change', async () => {
  const first = deferred<Awaited<ReturnType<ApiClient['ops']['reconcile']>>>();
  const reconcile = vi.fn(() => first.result);
  const view = open({ reconcile });
  const localDate = '2026-12-07';
  fireEvent.change(screen.getByLabelText('Business day (market time)'), { target: { value: localDate } });
  const submit = screen.getByRole('button', { name: 'Run reconciliation' });
  act(() => { fireEvent.submit(submit.closest('form')!); fireEvent.submit(submit.closest('form')!); });
  expect(reconcile).toHaveBeenCalledExactlyOnceWith('m1', localDate);
  Object.assign(api.value, { market: { ...market, id: 'm2', name: 'London fixture', timezone: 'Europe/London' } });
  view.rerender(consolePage());
  expect(screen.queryByRole('button', { name: 'Pause new orders' })).toBeNull();
  await act(async () => {
    first.finish({ runId: 'old-run', marketId: 'm1', localDate, timeZone: market.timezone,
      rangeFrom: '2026-12-07T05:00:00.000Z', rangeTo: '2026-12-08T05:00:00.000Z',
      imported: true, matched: 1, openExceptions: [] });
  });
  expect(screen.queryByText('old-run')).toBeNull();
});

it('rejects a cross-market order reply and an import reported for a scoped Finance grant', async () => {
  const moneyTrail = vi.fn(async () => ({ ...fixtureMoneyTrail(), marketId: 'm2' }));
  const reconcile = vi.fn(async () => ({
    runId: 'not-authorized', marketId: market.id, localDate: '2026-12-07', timeZone: market.timezone,
    rangeFrom: '2026-12-07T05:00:00.000Z', rangeTo: '2026-12-08T05:00:00.000Z',
    imported: true, matched: 1, openExceptions: [],
  }));
  const view = open({ moneyTrail, reconcile });
  Object.assign(api.value, { person: { ...person, grants: [{ role: 'FIN', marketId: 'm1', expiresAt: null }] } });
  view.rerender(consolePage());
  order('o2');
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  const lookup = screen.getByRole('region', { name: 'Order lookup' });
  expect(await within(lookup).findByRole('alert')).toBeTruthy();
  expect(within(lookup).queryByRole('region', { name: 'Money trail' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Business day (market time)'), { target: { value: '2026-12-07' } });
  fireEvent.click(screen.getByRole('button', { name: 'Run reconciliation' }));
  expect(await within(screen.getByRole('region', { name: 'Reconciliation' })).findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('not-authorized')).toBeNull();
});

it('shows explicit zero amounts and leaves unknown or foreign provider currency in minor units', async () => {
  const moneyTrail = vi.fn(async () => ({
    ...fixtureMoneyTrail(),
    makerPayable: { status: 'earned', amountMinor: 0, eligibleAt: null },
    providerTransactions: [
      { transactionId: 'without-currency', kind: 'charge', amountMinor: 1234, feeMinor: 0, netMinor: 1234 },
      { transactionId: 'foreign-currency', kind: 'refund', amountMinor: -1235, feeMinor: 0, netMinor: -1235, currency: 'GBP' },
    ],
  }));
  open({ moneyTrail });
  order('o2');
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  const trail = await screen.findByRole('region', { name: 'Money trail' });
  const providerHeading = within(trail).getByRole('heading', { name: 'Provider balance transactions' });
  const provider = within(providerHeading.closest('section')!);
  expect(provider.getAllByText(/1,234\u2069 minor units/).length).toBeGreaterThan(0);
  expect(provider.getAllByText(/-1,235\u2069 minor units/).length).toBeGreaterThan(0);
  expect(provider.getByText('GBP')).toBeTruthy();
  expect(provider.queryByText(/\$12\.34|\$12\.35/)).toBeNull();
  const payable = within(within(trail).getByRole('heading', { name: 'Maker payable' }).closest('section')!);
  expect(payable.getByText(/\$0\.00/)).toBeTruthy();
  expect(payable.queryByText('Data unavailable')).toBeNull();
});

const liveMarket = { ...market, id: '00000000-0000-4000-8000-000000000201' };
const otherMarket = { ...market, id: '00000000-0000-4000-8000-000000000202' };
const liveOrder = '00000000-0000-4000-8000-000000000203';
const liveAttention = { ...attention, marketId: liveMarket.id };
const emptyReview = {
  unresolvedPayments: [], refundsNeedingAttention: [], deadJobs: [], handoffReviews: [], pendingApprovals: [],
  reconciliationExceptions: [], checkoutAttention: [],
};
const liveReview = {
  ...review,
  deadJobs: [{ ...review.deadJobs[0], marketId: liveMarket.id }],
  reconciliationExceptions: [{ ...review.reconciliationExceptions[0], marketId: liveMarket.id }],
};
const inboxPath = (marketId: string, finance: boolean) =>
  `/v1/ops/payment-review?marketId=${marketId}${finance ? '&view=finance' : ''}`;
const origin = 'http://127.0.0.1:4310';
const staffIn = (...roles: string[]): Me => ({
  ...person, grants: roles.map((role) => ({ role, marketId: liveMarket.id, expiresAt: null })),
});
const liveClient = (fetchImpl: typeof fetch) => createApiClient({
  baseUrl: origin, getToken: () => 'synthetic-staff-token', fetchImpl,
});
function openLive(staff: Me, client: ApiClient) {
  Object.assign(api.value, { person: staff, market: liveMarket, mode: 'real', restoring: false, refreshMarket, client });
  return render(consolePage());
}
const inboxCount = (label: string) =>
  within(screen.getByRole('region', { name: 'Payment review' })).getByText(label).nextElementSibling?.textContent;
const reconcileRun = {
  runId: 'live-synthetic-run', marketId: liveMarket.id, localDate: '2026-03-08', timeZone: liveMarket.timezone,
  rangeFrom: '2026-03-08T05:00:00.000Z', rangeTo: '2026-03-09T04:00:00.000Z', imported: false, matched: 2,
  openExceptions: [{ id: 'live-scoped-exception', kind: 'missing_provider', marketId: liveMarket.id }],
};
function runLiveReconciliation() {
  fireEvent.change(screen.getByLabelText('Business day (market time)'), { target: { value: reconcileRun.localDate } });
  fireEvent.click(screen.getByRole('button', { name: 'Run reconciliation' }));
}

it.each([
  ['OWN', true, true, false, true], ['FIN', true, false, true, true], ['LEAD', true, false, false, false],
  ['OPS', false, true, false, true], ['SUP', null, false, false, false], ['COMP', null, false, false, false],
] as const)('opens only the authorized real panels for %s', async (role, finance, marketControls, reconciliation, moneyTrail) => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
    ...liveReview, reconciliationExceptions: role === 'FIN' ? liveReview.reconciliationExceptions : [],
    checkoutAttention: [liveAttention],
  }));
  const staff = staffIn(role);
  expect(canOpenOps(staff, liveMarket.id, true)).toBe(true);
  openLive(staff, liveClient(fetchImpl));
  expect(screen.getByRole('region', { name: 'Order lookup' })).toBeTruthy();
  expect(Boolean(screen.queryByRole('button', { name: 'Money trail' }))).toBe(moneyTrail);
  expect(Boolean(screen.queryByRole('button', { name: 'Pause new orders' }))).toBe(marketControls);
  expect(Boolean(screen.queryByRole('button', { name: 'Run reconciliation' }))).toBe(reconciliation);
  if (finance === null) {
    expect(screen.queryByRole('region', { name: 'Payment review' })).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  } else {
    await screen.findByText('Unresolved payments');
    expect(inboxCount('Unresolved payments')).toBe('1');
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${origin}${inboxPath(liveMarket.id, finance)}`, expect.objectContaining({ method: 'GET' }));
  }
  expect(Boolean(screen.queryByRole('button', { name: 'Admit now' }))).toBe(role === 'OPS');
  expect(Boolean(screen.queryByRole('button', { name: 'Reject with reason' }))).toBe(role === 'OPS');
});

it('uses Finance view for dual-role staff and clears the checkout controls after the scoped OPS grant is removed', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ...liveReview, checkoutAttention: [liveAttention] }));
  const page = openLive(staffIn('FIN', 'OPS'), liveClient(fetchImpl));
  expect(await screen.findByRole('button', { name: 'Admit now' })).toBeTruthy();
  Object.assign(api.value, { person: staffIn('FIN') });
  page.rerender(consolePage());
  expect(screen.queryByRole('button', { name: 'Admit now' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reject with reason' })).toBeNull();
  await screen.findByText('Unresolved payments');
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(`${origin}${inboxPath(liveMarket.id, true)}`));
});

it.each([401, 403])('hides real inbox counts after a %s and makes no default or fixture fallback', async (status) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(liveReview))
    .mockResolvedValueOnce(Response.json({ error: { code: status === 401 ? 'unauthenticated' : 'missing_grant' } }, { status }));
  openLive(staffIn('FIN'), liveClient(fetchImpl));
  await screen.findByText('Reconciliation exceptions');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('Unresolved payments')).toBeNull();
  expect(screen.queryByText('Reconciliation exceptions')).toBeNull();
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(`${origin}${inboxPath(liveMarket.id, true)}`));
});

it.each(['role', 'person', 'market', 'grant', 'client'] as const)(
  'fences outstanding real inbox and money evidence after the %s changes', async (change) => {
    const oldInbox = deferred<Response>();
    const oldTrail = deferred<Response>();
    const globalStaff: Me = { ...staffIn('FIN'), grants: [{ role: 'FIN', marketId: null, expiresAt: null }] };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(emptyReview))
      .mockImplementationOnce(() => oldTrail.result).mockImplementationOnce(() => oldInbox.result)
      .mockImplementation(async () => Response.json(emptyReview));
    const client = liveClient(fetchImpl);
    const page = openLive(globalStaff, client);
    await screen.findByText('Unresolved payments');
    order(liveOrder);
    fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await act(async () => {});
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${origin}${inboxPath(liveMarket.id, true)}`, `${origin}/v1/ops/orders/${liveOrder}/money-trail`,
      `${origin}${inboxPath(liveMarket.id, true)}`,
    ]);

    const nextFetch = vi.fn<typeof fetch>(async () => Response.json(emptyReview));
    if (change === 'role') Object.assign(api.value, { person: staffIn('OPS') });
    if (change === 'person') Object.assign(api.value, { person: { ...globalStaff, personId: 'other-finance' } });
    if (change === 'market') Object.assign(api.value, { market: otherMarket });
    if (change === 'grant') Object.assign(api.value, { person: {
      ...globalStaff, grants: [{ role: 'FIN', marketId: null, expiresAt: '2099-01-01T00:00:00.000Z' }],
    } });
    if (change === 'client') Object.assign(api.value, { client: liveClient(nextFetch) });
    page.rerender(consolePage());
    expect((screen.getByLabelText('Order ID') as HTMLInputElement).value).toBe('');
    await screen.findByText('Unresolved payments');
    const currentUrl = `${origin}${inboxPath(change === 'market' ? otherMarket.id : liveMarket.id, change !== 'role')}`;
    if (change === 'client') {
      expect(nextFetch).toHaveBeenCalledExactlyOnceWith(currentUrl, expect.objectContaining({ method: 'GET' }));
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } else {
      expect(fetchImpl).toHaveBeenCalledTimes(4);
      expect(fetchImpl.mock.calls[3][0]).toBe(currentUrl);
    }
    await act(async () => {
      oldInbox.finish(Response.json(liveReview));
      oldTrail.finish(Response.json({ ...fixtureMoneyTrail(), orderId: liveOrder, marketId: liveMarket.id }));
    });
    expect(inboxCount('Unresolved payments')).toBe('0');
    expect(inboxCount('Reconciliation exceptions')).toBe('0');
    expect(screen.queryByText('journal_fixture_charge')).toBeNull();
  },
);

it('does not request a real inbox for any expired or out-of-market staff grants', () => {
  const fetchImpl = vi.fn<typeof fetch>();
  openLive({ ...person, grants: [
    { role: 'FIN', marketId: liveMarket.id, expiresAt: '2020-01-01T00:00:00.000Z' },
    { role: 'LEAD', marketId: otherMarket.id, expiresAt: null },
  ] }, liveClient(fetchImpl));
  expect(screen.getByRole('alert').textContent).toContain('Your role does not allow this action here.');
  expect(screen.queryByRole('region', { name: 'Order lookup' })).toBeNull();
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each([false, true])('runs real reconciliation for the selected Finance market and permits import only with a platform grant (%s)', async (platform) => {
  const unattributed = { id: 'live-unattributed-exception', kind: 'unmatched_provider', marketId: null };
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(emptyReview))
    .mockResolvedValueOnce(Response.json(platform ? {
      ...reconcileRun, imported: true, openExceptions: [...reconcileRun.openExceptions, unattributed],
    } : reconcileRun))
    .mockResolvedValueOnce(Response.json({ ...reconcileRun, runId: 'wrong-import', imported: true }))
    .mockResolvedValueOnce(Response.json({ ...reconcileRun, runId: 'unattributed', openExceptions: [unattributed] }));
  const staff: Me = platform ? { ...person, grants: [{ role: 'FIN', marketId: null, expiresAt: null }] } : staffIn('FIN');
  openLive(staff, liveClient(fetchImpl));
  await screen.findByText('Unresolved payments');
  runLiveReconciliation();
  expect(await screen.findByText(reconcileRun.runId)).toBeTruthy();
  expect(screen.getByText('23 hours')).toBeTruthy();
  expect(screen.getByText(reconcileRun.rangeFrom)).toBeTruthy();
  expect(screen.getByText(reconcileRun.rangeTo)).toBeTruthy();
  expect(within(screen.getByRole('region', { name: 'Reconciliation' })).getByText('Open exceptions').nextElementSibling?.textContent)
    .toBe(platform ? '2' : '1');
  expect(fetchImpl.mock.calls[1]).toEqual([`${origin}/v1/ops/reconciliation/runs`, expect.objectContaining({
    method: 'POST', body: JSON.stringify({ marketId: liveMarket.id, localDate: reconcileRun.localDate }),
  })]);
  if (platform) return;
  runLiveReconciliation();
  await screen.findByRole('alert');
  expect(screen.queryByText('wrong-import')).toBeNull();
  expect(screen.queryByText(reconcileRun.runId)).toBeNull();
  runLiveReconciliation();
  await screen.findByRole('alert');
  expect(screen.queryByText('unattributed')).toBeNull();
});

it('shows scoped real timeline and money evidence, then drops cached evidence on a fresh denial', async () => {
  const trail = { ...fixtureMoneyTrail(), orderId: liveOrder, marketId: liveMarket.id };
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(emptyReview))
    .mockResolvedValueOnce(Response.json({ orderId: liveOrder, marketId: liveMarket.id, status: 'canceled', paymentStatus: 'succeeded',
      entries: [{ source: 'journal', type: 'synthetic.capture', at: '2026-12-07T15:30:00.000Z' }],
    })).mockResolvedValueOnce(Response.json(trail))
    .mockResolvedValueOnce(Response.json({ error: { code: 'missing_grant' } }, { status: 403 }));
  openLive(staffIn('FIN'), liveClient(fetchImpl));
  await screen.findByText('Unresolved payments');
  order(liveOrder);
  fireEvent.click(screen.getByRole('button', { name: 'Look up timeline' }));
  expect(await screen.findByText('synthetic.capture')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  expect(await screen.findByText('journal_fixture_charge')).toBeTruthy();
  expect(within(screen.getByRole('heading', { name: 'Charges' }).closest('section')!).getByText('pi_fixture_charge')).toBeTruthy();
  expect(within(screen.getByRole('heading', { name: 'Refunds' }).closest('section')!).getByText('re_fixture_refund')).toBeTruthy();
  expect(screen.getByText('txn_fixture_charge')).toBeTruthy();
  expect(screen.getByText(/\$16\.80/)).toBeTruthy();
  expect(screen.getByText('processor_cost')).toBeTruthy();
  expect(screen.queryByText('synthetic.capture')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Money trail' }));
  await within(screen.getByRole('region', { name: 'Order lookup' })).findByRole('alert');
  expect(screen.queryByText('journal_fixture_charge')).toBeNull();
  expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
    `${origin}${inboxPath(liveMarket.id, true)}`, `${origin}/v1/ops/orders/${liveOrder}/timeline`,
    `${origin}/v1/ops/orders/${liveOrder}/money-trail`, `${origin}/v1/ops/orders/${liveOrder}/money-trail`,
  ]);
});

it('rejects real Finance inbox replies with explicit cross-market or unattributed exception evidence', async () => {
  const fetched = (marketId: string | null) => Response.json({
    ...liveReview, reconciliationExceptions: [{ ...liveReview.reconciliationExceptions[0], marketId }],
  });
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(liveReview))
    .mockResolvedValueOnce(fetched(otherMarket.id)).mockResolvedValueOnce(fetched(null));
  openLive(staffIn('FIN'), liveClient(fetchImpl));
  await screen.findByText('Reconciliation exceptions');
  expect(inboxCount('Reconciliation exceptions')).toBe('1');
  for (let refresh = 0; refresh < 2; refresh++) {
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await act(async () => {});
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Reconciliation exceptions')).toBeNull();
  }
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

it.each([
  { role: 'OPS', marketId: 'm2', expiresAt: null },
  { role: 'OPS', marketId: 'm1', expiresAt: '2020-01-01T00:00:00.000Z' },
  { role: 'ADM', marketId: null, expiresAt: null },
])('denies the current market console before reading inbox for %j', (grant) => {
  const paymentReview = vi.fn(async () => review);
  Object.assign(api.value, { person: { ...person, grants: [grant] }, market, restoring: false, client: { ops: { paymentReview } } });
  render(consolePage());
  expect(screen.getByRole('alert').textContent).toContain('Your role does not allow this action here.');
  expect(paymentReview).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Money trail' })).toBeNull();
});
