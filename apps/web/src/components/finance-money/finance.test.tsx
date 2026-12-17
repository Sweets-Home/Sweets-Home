import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, fixtureCaseExecution, fixtureMixedCredit, fixturePayoutDesk } from '@sah/contracts';
import { LocaleProvider } from '../../lib/locale';
import { OpsConsole } from '../OpsConsole';

const api = vi.hoisted(() => ({ value: {} }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));
const credit = fixtureMixedCredit();
const desk = fixturePayoutDesk();
const refund = fixtureCaseExecution();
const { marketId, makerId } = desk.target;
const market = { id: marketId, name: 'Pilot', currency: 'USD', currencyExponent: 2, timezone: desk.finance.timezone };
const fin = { role: 'FIN', marketId, expiresAt: null };
const actor = '00000000-0000-4000-8000-000000000058';
const key = { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const enter = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
function setup(overrides: object = {}, lang: 'en' | 'ar' = 'en') {
  const client = {
    ops: {
      cases: vi.fn().mockResolvedValue({ cases: [refund.finance] }),
      paymentReview: vi.fn().mockResolvedValue({ unresolvedPayments: [], refundsNeedingAttention: [],
        deadJobs: [], handoffReviews: [], pendingApprovals: [], reconciliationExceptions: [] }),
      applyCredit: vi.fn().mockResolvedValue(credit.applied),
      payouts: vi.fn().mockResolvedValue(desk.finance),
    },
    orderCredit: vi.fn().mockResolvedValue(credit.order),
    caseDetails: vi.fn().mockResolvedValue(refund.finance),
    caseAction: vi.fn().mockResolvedValue(refund.receipt),
  };
  const current = vi.fn(() => true);
  api.value = { client, marketId, market, person: { personId: actor, grants: [fin] }, mode: 'real',
    storage: { scope: 'synthetic' }, isSessionCurrent: current, ...overrides };
  const view = render(<LocaleProvider locale={lang}><OpsConsole/></LocaleProvider>);
  return { ...client, current, view };
}
beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('crypto', webcrypto); });
afterEach(() => vi.unstubAllGlobals());

async function openCase() {
  click('View queue');
  fireEvent.click(await screen.findByRole('button', { name: /Missing item/ }));
  await screen.findByText(refund.finance.decision.reason);
}
async function prepareCredit() {
  enter('Credit order ID', credit.orderId);
  click('Review credit');
  await screen.findByText(credit.selection.reservationId);
  fireEvent.click(screen.getByLabelText(/I confirm the buyer/));
}

it('records one independent obligation at the reviewed case version without claiming settlement', async () => {
  const { caseAction, caseDetails } = setup();
  await openCase();
  enter('Execution reason', refund.execute.reason);
  fireEvent.click(screen.getByLabelText(/I did not propose/));
  click('Record refund obligation');
  expect(await screen.findByText(/Refund obligation recorded.*Verifying refund/)).toBeTruthy();
  expect(caseAction).toHaveBeenCalledExactlyOnceWith(refund.receipt.caseId, refund.execute, key);
  expect(caseDetails).toHaveBeenCalledWith(refund.receipt.caseId, 'finance');
  expect(screen.queryByText('Record refund obligation')).toBeNull();
  expect(screen.queryByText('Settled')).toBeNull();
});

it('hides execution from a disclosed participant and an unrelated support reviewer', async () => {
  for (const grants of [[fin, { ...fin, role: 'SUP' }], [{ ...fin, role: 'SUP' }]]) {
    const { caseDetails } = setup({ person: { personId: actor, grants } });
    caseDetails.mockResolvedValue({ ...refund.finance, events: refund.finance.events.map(e =>
      ({ ...e, actorId: e.action === 'decide' ? actor : makerId })) });
    await openCase();
    expect(screen.queryByText('Record refund obligation')).toBeNull();
    cleanup();
  }
});

it('does not execute a changed case or overwrite a disabled deployment with a retry', async () => {
  for (const changed of [true, false]) {
    const { caseAction, caseDetails } = setup();
    await openCase();
    if (changed) caseDetails.mockResolvedValue({ ...refund.finance, version: 4, status: 'under_review' });
    else caseAction.mockRejectedValue(new ApiError(503, 'case_execution_unavailable'));
    enter('Execution reason', refund.execute.reason);
    fireEvent.click(screen.getByLabelText(/I did not propose/));
    click('Record refund obligation');
    await screen.findByRole('alert');
    expect(caseAction).toHaveBeenCalledTimes(changed ? 0 : 1);
    expect(screen.queryByText('Retry same request')).toBeNull();
    cleanup();
  }
});

it('rechecks an uncertain execution and retries only the original payload and key', async () => {
  const { caseAction, caseDetails } = setup();
  await openCase();
  caseAction.mockRejectedValueOnce(new ApiError(0, 'network_error'));
  enter('Execution reason', refund.execute.reason);
  fireEvent.click(screen.getByLabelText(/I did not propose/));
  click('Record refund obligation');
  await screen.findByText('Retry same request');
  expect(caseAction).toHaveBeenCalledTimes(1);
  expect(caseDetails.mock.calls.length).toBeGreaterThan(1);
  expect(JSON.stringify(sessionStorage)).not.toContain(refund.execute.reason);
  click('Retry same request');
  await screen.findByText(/Refund obligation recorded.*Verifying refund/);
  expect(caseAction.mock.calls[1]).toEqual(caseAction.mock.calls[0]);
});

it('applies only the reviewed buyer reservation, suppressing rapid duplicate submits', async () => {
  const { ops, orderCredit } = setup();
  await prepareCredit();
  expect(orderCredit).toHaveBeenCalledWith(credit.orderId, credit.scope);
  const form = screen.getByRole('button', { name: 'Apply reserved credit' }).closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(await screen.findByText(credit.applied.id)).toBeTruthy();
  expect(ops.applyCredit).toHaveBeenCalledExactlyOnceWith(credit.orderId, credit.selection, key);
  expect(screen.queryByText('Apply reserved credit')).toBeNull();
});

it('reconciles a lost application against the order before offering another action', async () => {
  const { ops, orderCredit } = setup();
  await prepareCredit();
  ops.applyCredit.mockImplementationOnce(async () => {
    orderCredit.mockResolvedValue({ ...credit.order, reservation: { ...credit.order.reservation, status: 'applied' } });
    throw new ApiError(0, 'network_error');
  });
  click('Apply reserved credit');
  await screen.findByText(/Credit applied/);
  expect(ops.applyCredit).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Retry same request')).toBeNull();
});

it('preserves the credit key on an unresolved retry and blocks a substituted election', async () => {
  const { ops, orderCredit } = setup();
  await prepareCredit();
  ops.applyCredit.mockRejectedValueOnce(new ApiError(0, 'invalid_response'));
  click('Apply reserved credit');
  await screen.findByText('Retry same request');
  click('Retry same request');
  await screen.findByText(credit.applied.id);
  expect(ops.applyCredit.mock.calls[1]).toEqual(ops.applyCredit.mock.calls[0]);
  enter('Credit order ID', '');
  await prepareCredit();
  orderCredit.mockResolvedValue({ ...credit.order, reservation: { ...credit.order.reservation, reservationId: actor } });
  click('Apply reserved credit');
  await screen.findByRole('alert');
  expect(ops.applyCredit).toHaveBeenCalledTimes(2);
});

it('blocks dispatch if the session changes while verifying the credit reservation', async () => {
  const { current, ops, orderCredit } = setup();
  await prepareCredit();
  orderCredit.mockImplementationOnce(async () => { current.mockReturnValue(false); return credit.order; });
  await act(async () => { click('Apply reserved credit'); });
  expect(ops.applyCredit).not.toHaveBeenCalled();
});

it.each([
  ['en', 'Payout maker ID', 'Review payouts', 'Bank arrival unconfirmed'],
  ['ar', 'معرّف صانع المستحقات', 'مراجعة المستحقات', 'لم يتأكد وصول المبلغ إلى البنك'],
] as const)('shows read-only %s history with separate provider and bank evidence', async (lang, input, action, bank) => {
  const { ops } = setup({}, lang);
  enter(input, makerId);
  click(action);
  expect(await screen.findByText(bank)).toBeTruthy();
  expect(screen.getByText(lang === 'en' ? 'Estimated bank arrival unavailable' : 'تاريخ الوصول المتوقع إلى البنك غير متاح')).toBeTruthy();
  expect(screen.getByText(lang === 'en' ? 'Actual bank arrival unavailable' : 'تاريخ الوصول الفعلي إلى البنك غير متاح')).toBeTruthy();
  expect(ops.payouts).toHaveBeenCalledExactlyOnceWith(desk.target);
  for (const attempt of desk.finance.batches[0].attempts) {
    expect(screen.getAllByText(attempt.providerRef).length).toBeGreaterThan(0);
  }
  expect(screen.getByText('synthetic-balance')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /start payout|schedule payout|بدء الدفع/i })).toBeNull();
  enter(input, '');
  expect(screen.queryByText('synthetic-balance')).toBeNull();
});

it('does not show out-of-scope evidence or own-maker results', async () => {
  const { ops } = setup({ ownedMaker: { id: actor } });
  enter('Payout maker ID', actor);
  click('Review payouts');
  expect(ops.payouts).not.toHaveBeenCalled();
  ops.payouts.mockResolvedValue({ ...desk.finance, marketId: actor });
  enter('Payout maker ID', makerId);
  click('Review payouts');
  await waitFor(() => expect(ops.payouts).toHaveBeenCalled());
  await screen.findByRole('alert');
  expect(screen.queryByText('synthetic-balance')).toBeNull();
});

it('does not mount Finance controls for fixtures, expired, unrelated or cross-market grants', () => {
  for (const overrides of [{ mode: 'fixture' }, ...[{ ...fin, marketId: actor }, { ...fin, role: 'OWN' },
    { ...fin, expiresAt: '2001-01-01T00:00:00Z' }].map(grant => ({ person: { personId: actor, grants: [grant] } }))]) {
    setup(overrides);
    expect(screen.queryByText('Review payouts')).toBeNull();
    expect(screen.queryByText('Review credit')).toBeNull();
    cleanup();
  }
});

it('protects the original case reason across a closed queue and never writes on a denied reread', async () => {
  const { caseAction, caseDetails } = setup();
  await openCase();
  caseAction.mockRejectedValueOnce(new ApiError(0, 'network_error'));
  const record = (reason: string) => {
    enter('Execution reason', reason);
    fireEvent.click(screen.getByLabelText(/I did not propose/));
    click('Record refund obligation');
  };
  record(refund.execute.reason);
  await screen.findByText('Retry same request');
  click('Hide queue');
  await openCase();
  record('A different justification');
  await screen.findByRole('alert');
  expect(caseAction).toHaveBeenCalledTimes(1);
  click('Hide queue');
  await openCase();
  caseDetails.mockRejectedValueOnce(new ApiError(404, 'case_not_found'));
  record(refund.execute.reason);
  await screen.findByRole('alert');
  expect(screen.queryByText(refund.finance.decision.reason)).toBeNull();
  expect(caseAction).toHaveBeenCalledTimes(1);
});

it('keeps the original credit key through remount and checks the actual restoration status', async () => {
  const first = setup();
  await prepareCredit();
  first.ops.applyCredit.mockRejectedValueOnce(new ApiError(0, 'network_error'));
  click('Apply reserved credit');
  await screen.findByText('Retry same request');
  cleanup();
  const second = setup();
  await prepareCredit();
  second.ops.applyCredit.mockImplementationOnce(async () => {
    second.orderCredit.mockResolvedValue({ ...credit.order, reservation: { ...credit.order.reservation, status: 'restored', restoredMinor: 500 } });
    throw new ApiError(0, 'network_error');
  });
  click('Apply reserved credit');
  await screen.findByRole('alert');
  expect(second.ops.applyCredit.mock.calls[0]).toEqual(first.ops.applyCredit.mock.calls[0]);
  expect(screen.queryByText('Credit applied')).toBeNull();
  click('Review credit');
  await screen.findByText('Credit restored');
  expect(screen.queryByText('Apply reserved credit')).toBeNull();
});

it('expires Finance controls while the operator is still looking at the record', async () => {
  vi.useFakeTimers();
  try {
    setup({ person: { personId: actor, grants: [{ ...fin, expiresAt: new Date(Date.now() + 500).toISOString() }] } });
    expect(screen.getByText('Review payouts')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.queryByText('Review payouts')).toBeNull();
    expect(screen.queryByText('Review credit')).toBeNull();
  } finally { vi.useRealTimers(); }
});

const staffCase = { ...refund.finance, events: refund.staff.events.slice(0, 3) };
async function selectTimedCase() {
  await act(async () => { click('View queue'); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Missing item/ })); });
}

it.each([['SUP', marketId], ['LEAD', null], ['OWN', marketId]])(
  'ends the private case view when %s expires and reopens as Finance', async (role, scope) => {
    vi.useFakeTimers();
    try {
      const grant = { role, marketId: scope, expiresAt: new Date(Date.now() + 500).toISOString() };
      const { caseDetails, caseAction } = setup({ person: { personId: actor, grants: [grant, fin] } });
      caseDetails.mockResolvedValueOnce(staffCase);
      await selectTimedCase();
      expect(screen.getByText('One tray was missing.')).toBeTruthy();
      enter('Execution reason', refund.execute.reason);
      fireEvent.click(screen.getByLabelText(/I did not propose/));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(screen.getByText('Review credit')).toBeTruthy();
      expect(screen.queryByText('One tray was missing.')).toBeNull();
      expect(screen.queryByText('Record refund obligation')).toBeNull();
      await selectTimedCase();
      expect(caseDetails.mock.calls.map(call => call[1])).toEqual(['staff', 'finance']);
      expect(screen.queryByText('One tray was missing.')).toBeNull();
      expect(screen.queryByDisplayValue(refund.execute.reason)).toBeNull();
      expect(caseAction).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  },
);

it('discards a late staff response after global Support expires', async () => {
  vi.useFakeTimers();
  try {
    const grant = { role: 'SUP', marketId: null, expiresAt: new Date(Date.now() + 500).toISOString() };
    const { caseDetails } = setup({ person: { personId: actor, grants: [grant, fin] } });
    let deliver!: () => void;
    caseDetails.mockReturnValueOnce(new Promise(resolve => { deliver = () => resolve(staffCase); }));
    await selectTimedCase();
    expect(caseDetails).toHaveBeenCalledWith(refund.finance.caseId, 'staff');
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    await act(async () => { deliver(); });
    expect(screen.queryByText('One tray was missing.')).toBeNull();
    expect(screen.queryByText('Record refund obligation')).toBeNull();
    expect(screen.getByText('Review credit')).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it.each(['queue', 'staff case', 'finance case', 'credit', 'payout'])(
  'withholds a delayed %s read when the audience expires before its timer runs', async target => {
    vi.useFakeTimers();
    try {
      const until = Date.now() + 500;
      const staff = target === 'queue' || target === 'staff case';
      const expiring = { role: staff ? 'SUP' : 'FIN', marketId: null, expiresAt: new Date(until).toISOString() };
      const retained = staff ? fin : { ...fin, role: 'COMP' };
      const { ops, caseDetails, orderCredit, caseAction } = setup({ person: { personId: actor, grants: [expiring, retained] } });
      let deliver!: () => void;
      function delayed(value: unknown) {
        return new Promise(resolve => { deliver = () => resolve(value); });
      }
      if (target === 'queue') {
        ops.cases.mockImplementationOnce(() => delayed({ cases: [staffCase] }));
        await act(async () => { click('View queue'); });
      } else if (target === 'credit') {
        orderCredit.mockImplementationOnce(() => delayed(credit.order));
        enter('Credit order ID', credit.orderId);
        await act(async () => { click('Review credit'); });
      } else if (target === 'payout') {
        ops.payouts.mockImplementationOnce(() => delayed(desk.finance));
        enter('Payout maker ID', makerId);
        await act(async () => { click('Review payouts'); });
      } else {
        caseDetails.mockImplementationOnce(() => delayed(staff ? staffCase : refund.finance));
        await selectTimedCase();
      }
      vi.setSystemTime(until);
      await act(async () => { deliver(); });
      expect(screen.queryByRole('button', { name: /Missing item/ })).toBeNull();
      expect(screen.queryByText('One tray was missing.')).toBeNull();
      expect(screen.queryAllByText(refund.finance.decision.reason)).toHaveLength(0);
      expect(screen.queryByText(credit.selection.reservationId)).toBeNull();
      expect(screen.queryByText('synthetic-balance')).toBeNull();
      expect(ops.applyCredit).not.toHaveBeenCalled();
      expect(caseAction).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  },
);

it('stops an in-flight case check at audience expiry even if the timer is delayed', async () => {
  vi.useFakeTimers();
  try {
    const until = Date.now() + 500;
    const grant = { role: 'SUP', marketId, expiresAt: new Date(until).toISOString() };
    const { caseDetails, caseAction } = setup({ person: { personId: actor, grants: [grant, fin] } });
    caseDetails.mockResolvedValueOnce(staffCase);
    await selectTimedCase();
    caseDetails.mockImplementationOnce(async () => { vi.setSystemTime(until); return staffCase; });
    const digest = vi.fn().mockResolvedValue(new Uint8Array(32).buffer);
    vi.stubGlobal('crypto', { randomUUID: () => actor, subtle: { digest } });
    enter('Execution reason', refund.execute.reason);
    fireEvent.click(screen.getByLabelText(/I did not propose/));
    await act(async () => { click('Record refund obligation'); });
    expect(caseDetails).toHaveBeenCalledTimes(2);
    expect(caseAction).not.toHaveBeenCalled();
    expect(digest).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('requires fresh confirmation and keeps accounting actions separate in Arabic', async () => {
  const { ops, caseAction } = setup({}, 'ar');
  click('عرض الحالات');
  fireEvent.click(await screen.findByRole('button', { name: /منتج مفقود/ }));
  await screen.findByText(refund.finance.decision.reason);
  enter('سبب التنفيذ', 'تحقّقت من سجل التغليف');
  fireEvent.click(screen.getByLabelText(/لم أقترح/));
  enter('سبب التنفيذ', 'تأكدت من سجل التغليف');
  click('تسجيل التزام الاسترداد');
  expect(caseAction).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText(/لم أقترح/));
  click('تسجيل التزام الاسترداد');
  await screen.findByText(/تم تسجيل التزام الاسترداد.*جارٍ التحقق/);
  expect(ops.applyCredit).not.toHaveBeenCalled();
  enter('معرّف طلب الرصيد', credit.orderId);
  click('مراجعة الرصيد');
  await screen.findByText(credit.selection.reservationId);
  fireEvent.click(screen.getByLabelText(/أؤكد أن المشتري/));
  click('تطبيق الرصيد المحجوز');
  await screen.findByText('تم تطبيق الرصيد');
  expect(ops.applyCredit).toHaveBeenCalledExactlyOnceWith(credit.orderId, credit.selection, key);
  expect(caseAction).toHaveBeenCalledTimes(1);
});
