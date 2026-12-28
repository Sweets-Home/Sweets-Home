import { webcrypto } from 'node:crypto';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, FinancePayouts, fixturePayoutDesk } from '@sah/contracts';
import { LocaleProvider } from '../../../lib/locale';
import { OpsConsole } from '../../OpsConsole';

const api = vi.hoisted(() => ({ value: {} }));
vi.mock('../../../lib/api', () => ({ useApi: () => api.value }));
const { finance: original, target: scope } = fixturePayoutDesk();
const { makerId, marketId } = scope;
const { currency, timezone } = original;
const [batch] = original.batches;
const { runDate, cutoffAt, runAt, batchId, scheduledAt, netMinor } = batch;
const target = { ...scope, currency, runDate, cutoffAt, runAt, netMinor, timezone };
const scheduled = { ...scope, currency, runDate, cutoffAt, runAt, netMinor, batchId, scheduledAt, state: 'scheduled' };
const queued = { ...scheduled, state: 'queued', queuedAt: runAt, attemptId: batchId };
const start = { ...scheduled, timezone };
const ready = { ...original.lines[0], state: 'available', batchId: null, providerRef: null, nextAction: 'await_run' };
const eligible = FinancePayouts.parse({ ...original, availableMinor: netMinor, scheduleReason: null, lines: [ready],
  nextRun: { runDate, cutoffAt, runAt }, batches: [] });
const sealed = FinancePayouts.parse({ ...original, lines: [{ ...ready, state: 'scheduled', batchId }],
  batches: [{ ...batch, state: 'scheduled', attempts: [], providerRef: null, nextAction: 'await_run' }] });
const key = { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) };
const grant = { role: 'FIN', marketId, expiresAt: null };
const setup = (statement: FinancePayouts, overrides: object = {}) => {
  const ops = {
    payouts: vi.fn().mockResolvedValue(statement),
    paymentReview: vi.fn().mockResolvedValue({ unresolvedPayments: [], refundsNeedingAttention: [],
      deadJobs: [], handoffReviews: [], pendingApprovals: [], reconciliationExceptions: [] }),
    schedulePayoutRun: vi.fn().mockResolvedValue(scheduled),
    startPayoutRun: vi.fn().mockResolvedValue(queued),
  };
  const current = vi.fn(() => true);
  api.value = { client: { ops }, isSessionCurrent: current, storage: { scope: 'synthetic' },
    mode: 'real', build: { status: 'ok', environment: 'test' }, marketId,
    market: { id: marketId, name: 'Demo', currency, currencyExponent: 2, timezone },
    person: { personId: 'finance-a', grants: [grant] }, ...overrides };
  return { ...ops, current };
};
const page = (locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}><OpsConsole/></LocaleProvider>;
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
async function review(ar = false) {
  fireEvent.change(screen.getByLabelText(ar ? 'معرّف صانع المستحقات' : 'Payout maker ID'), { target: { value: makerId } });
  click(ar ? 'مراجعة المستحقات' : 'Review payouts');
  await screen.findByText(ar ? 'لم يتأكد وصول المبلغ إلى البنك' : 'Bank arrival unconfirmed');
}
const confirm = () => fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed|راجعت/ }));
const scheduleButton = 'Schedule payout';
const startButton = 'Start payout';
const retryButton = 'Retry original request';
const request = (button: string) => { confirm(); click(button); };
beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('crypto', webcrypto); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('schedules the exact eligible window, then requires a fresh statement and separate explicit start', async () => {
  const api = setup(eligible);
  render(page());
  await review();
  const submit = screen.getByRole('button', { name: scheduleButton });
  expect(submit.hasAttribute('disabled')).toBe(true);
  expect(screen.queryByText(startButton)).toBeNull();
  expect(api.schedulePayoutRun).not.toHaveBeenCalled();
  confirm(); fireEvent.click(submit); fireEvent.click(submit);
  await screen.findByText('Payout scheduled');
  expect(api.payouts).toHaveBeenCalledTimes(2);
  expect(api.payouts).toHaveBeenLastCalledWith(scope);
  expect(api.schedulePayoutRun).toHaveBeenCalledExactlyOnceWith(target, key);
  expect(api.startPayoutRun).not.toHaveBeenCalled();
  expect(screen.getByText(batchId)).toBeTruthy();
  expect(screen.queryByText(startButton)).toBeNull();
  api.payouts.mockResolvedValue(sealed);
  await review();
  expect(screen.getByRole('button', { name: startButton }).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('checkbox', { checked: true })).toBeNull();
  request(startButton);
  await screen.findByText('Payout queued for processing');
  expect(api.startPayoutRun).toHaveBeenCalledExactlyOnceWith(start, key);
  expect(api.startPayoutRun.mock.calls[0][1]).not.toEqual(api.schedulePayoutRun.mock.calls[0][1]);
  expect(screen.getByText('Bank arrival unconfirmed')).toBeTruthy();
  expect(screen.queryByText(/payment sent|money arrived/i)).toBeNull();
  await review();
  expect(screen.queryByRole('button', { name: startButton })).toBeNull();
});

it('supports Arabic start with an explicit acknowledgement and a queued receipt', async () => {
  const api = setup(sealed);
  render(page('ar')); await review(true);
  expect(screen.getByRole('button', { name: 'بدء الدفعة' }).hasAttribute('disabled')).toBe(true);
  request('بدء الدفعة');
  await screen.findByText('أُدرجت الدفعة في قائمة المعالجة');
  expect(api.startPayoutRun).toHaveBeenCalledExactlyOnceWith(start, key);
  expect(api.schedulePayoutRun).not.toHaveBeenCalled();
  expect(screen.getByText('لم يتأكد وصول المبلغ إلى البنك')).toBeTruthy();
});

it('leaves a server refusal before the due time idle until a fresh review and consent', async () => {
  const api = setup(sealed);
  api.startPayoutRun.mockRejectedValueOnce(new ApiError(409, 'payout_not_due'));
  render(page()); await review(); request(startButton);
  await screen.findByText(/The run is not due yet/);
  expect(screen.queryByText(retryButton)).toBeNull();
  expect(api.startPayoutRun).toHaveBeenCalledTimes(1);
  await review();
  expect(screen.getByRole('button', { name: startButton }).hasAttribute('disabled')).toBe(true);
  request(startButton);
  await screen.findByText('Payout queued for processing');
  expect(api.startPayoutRun).toHaveBeenCalledTimes(2);
});

it.each(['amount', 'maker', 'batch', 'hold', 'source'] as const)('blocks a stale %s before starting', async field => {
  const api = setup(sealed);
  const changed = structuredClone(sealed);
  if (field === 'amount') {
    changed.batches[0].netMinor++;
    changed.lines[0].amountMinor++;
    changed.batches[0].items[0].amountMinor++;
  } else if (field === 'maker') changed.makerId = marketId;
  else if (field === 'batch') changed.batches[0].batchId = changed.lines[0].batchId = makerId;
  else if (field === 'source') changed.batches[0].items[0].orderId = changed.lines[0].orderId = marketId;
  else {
    for (const row of [changed.batches[0], changed.lines[0]]) {
      row.state = 'held'; row.reason = 'financial_hold'; row.nextAction = 'review_hold';
    }
  }
  api.payouts.mockResolvedValueOnce(sealed).mockResolvedValueOnce(FinancePayouts.parse(changed));
  render(page()); await review(); request(startButton);
  await screen.findByText(/Payout details changed/);
  expect(api.startPayoutRun).not.toHaveBeenCalled();
  expect(api.schedulePayoutRun).not.toHaveBeenCalled();
});

it('blocks substitution of a different source even when the schedule total is unchanged', async () => {
  const api = setup(eligible);
  const next = structuredClone(eligible);
  next.lines[0].orderId = makerId;
  api.payouts.mockResolvedValueOnce(eligible).mockResolvedValue(next);
  render(page()); await review(); request(scheduleButton);
  await screen.findByText(/Payout details changed/);
  expect(api.schedulePayoutRun).not.toHaveBeenCalled();
});

it('recovers a lost schedule reply with its original key after the batch appears without starting it', async () => {
  const api = setup(eligible);
  api.schedulePayoutRun.mockImplementationOnce(async () => {
    api.payouts.mockResolvedValue(sealed);
    throw new ApiError(0, 'network_error');
  });
  const view = render(page()); await review(); request(scheduleButton);
  await screen.findByText(retryButton);
  expect(api.payouts.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(screen.queryByText(startButton)).toBeNull();
  view.unmount();
  const restarted = setup(sealed);
  render(page()); await review();
  expect(screen.queryByText(startButton)).toBeNull();
  expect(restarted.schedulePayoutRun).not.toHaveBeenCalled();
  request(retryButton);
  await screen.findByText('Payout scheduled');
  expect(restarted.schedulePayoutRun.mock.calls[0]).toEqual(api.schedulePayoutRun.mock.calls[0]);
  expect(restarted.startPayoutRun).not.toHaveBeenCalled();
});

it.each([{ netMinor: 1 }, { marketId: makerId }, { batchId: makerId, attemptId: makerId },
  { scheduledAt: cutoffAt }, { queuedAt: cutoffAt }, { state: 'scheduled' }])(
  'treats a conflicting start receipt as ambiguous %o', async mismatch => {
    const api = setup(sealed);
    api.startPayoutRun.mockResolvedValueOnce({ ...queued, ...mismatch });
    render(page()); await review(); request(startButton);
    await screen.findByText(retryButton);
    expect(screen.queryByText('Payout queued for processing')).toBeNull();
    expect(api.startPayoutRun).toHaveBeenCalledTimes(1);
    request(retryButton);
    await screen.findByText('Payout queued for processing');
    expect(api.startPayoutRun.mock.calls[1]).toEqual(api.startPayoutRun.mock.calls[0]);
  });

it('preserves the original key through a lost response, denial and actor changes', async () => {
  const api = setup(sealed);
  api.startPayoutRun.mockRejectedValueOnce(new ApiError(0, 'network_error')).mockRejectedValueOnce(new ApiError(403, 'forbidden'));
  const view = render(page()); await review(); request(startButton);
  await screen.findByText(retryButton); request(retryButton);
  await screen.findByText(/Access unavailable/);
  expect(api.startPayoutRun.mock.calls[1]).toEqual(api.startPayoutRun.mock.calls[0]);
  const other = setup(sealed, { person: { personId: 'finance-b', grants: [grant] } });
  view.rerender(page()); await review();
  expect(screen.queryByText(retryButton)).toBeNull();
  expect(other.startPayoutRun).not.toHaveBeenCalled();
  const restored = setup(sealed);
  view.rerender(page()); await review(); request(retryButton);
  await screen.findByText('Payout queued for processing');
  expect(restored.startPayoutRun.mock.calls[0]).toEqual(api.startPayoutRun.mock.calls[0]);
});

it('drops a late receipt after changing the selected maker and keeps the pending operation', async () => {
  const api = setup(sealed);
  let finish!: () => void;
  api.startPayoutRun.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(queued); }));
  render(page()); await review(); request(startButton);
  await waitFor(() => expect(api.startPayoutRun).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByLabelText('Payout maker ID'), { target: { value: marketId } });
  await act(async () => finish());
  expect(screen.queryByText('Payout queued for processing')).toBeNull();
  await review(); request(retryButton);
  await screen.findByText('Payout queued for processing');
  expect(api.startPayoutRun.mock.calls[1]).toEqual(api.startPayoutRun.mock.calls[0]);
});

it('does not dispatch when the original grant expires during preflight before the timer runs', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const api = setup(eligible, { person: { personId: 'finance-a', grants: [{ ...grant, expiresAt: new Date(now + 60_000).toISOString() }] } });
  api.payouts.mockResolvedValueOnce(eligible).mockImplementationOnce(async () => {
    clock.mockReturnValue(now + 60_000); return eligible;
  });
  render(page()); await review(); request(scheduleButton);
  await waitFor(() => expect(api.payouts).toHaveBeenCalledTimes(2));
  expect(api.schedulePayoutRun).not.toHaveBeenCalled();
  expect(screen.queryByText('Payout scheduled')).toBeNull();
});

it('does not offer actions for paid, held, excluded-offset or insufficient runs', async () => {
  const held = structuredClone(sealed);
  for (const row of [held.batches[0], held.lines[0]]) {
    row.state = 'held'; row.reason = 'financial_hold'; row.nextAction = 'review_hold';
  }
  const offset = structuredClone(sealed);
  offset.batches[0].netMinor -= 1; offset.batches[0].offsetMinor = 1;
  for (const data of [original, held, offset]) {
    const api = setup(FinancePayouts.parse(data));
    const view = render(page()); await review();
    expect(screen.queryByText(scheduleButton)).toBeNull();
    expect(screen.queryByText(startButton)).toBeNull();
    expect(api.startPayoutRun).not.toHaveBeenCalled();
    view.unmount();
  }
});

it('keeps run controls unavailable without verified sandbox health', async () => {
  setup(eligible, { build: null });
  render(page()); await review();
  expect(screen.queryByText(scheduleButton)).toBeNull();
});

it('binds scheduled and queued proofs through the typed client and replays only the original start after an invalid HTTP status', async () => {
  let statement = eligible;
  const posts: { url: string; body: object; key: string | null }[] = [];
  const client = createApiClient({
    baseUrl: 'http://localhost:1', getToken: () => 'synthetic', fetchImpl: async (input, init) => {
      const url = new URL(String(input)).pathname;
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('idempotency-key') });
        if (posts.length === 1) { statement = sealed; return Response.json(scheduled); }
        return Response.json(queued, { status: posts.length === 2 ? 200 : 202 });
      }
      if (url === '/v1/ops/payment-review') return Response.json({ unresolvedPayments: [], refundsNeedingAttention: [],
        deadJobs: [], handoffReviews: [], pendingApprovals: [], reconciliationExceptions: [] });
      if (url === '/v1/ops/markets/' + marketId + '/makers/' + makerId + '/payouts') return Response.json(statement);
      return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    },
  });
  setup(eligible, { client });
  render(page()); await review(); request(scheduleButton);
  await screen.findByText('Payout scheduled');
  await review(); request(startButton);
  await screen.findByText(retryButton);
  expect(posts).toHaveLength(2);
  request(retryButton);
  await screen.findByText('Payout queued for processing');
  const expectPost = (action: string) => ({ url: '/v1/ops/payout-runs', body: { makerId, runDate, action },
    key: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  expect(posts).toEqual([expectPost('schedule'), expectPost('start'), posts[1]]);
  expect(posts[0].key).not.toEqual(posts[1].key);
});

it('blocks a different scheduled batch after reviewing the original schedule receipt', async () => {
  const api = setup(eligible);
  render(page()); await review(); request(scheduleButton);
  await screen.findByText('Payout scheduled');
  const different = structuredClone(sealed);
  different.batches[0].batchId = different.lines[0].batchId = makerId;
  api.payouts.mockResolvedValue(different);
  await review(); request(startButton);
  await screen.findByText(/Payout details changed/);
  expect(api.startPayoutRun).not.toHaveBeenCalled();
});

it('preserves uncertain start identity when a later retry is refused as early', async () => {
  const api = setup(sealed);
  api.startPayoutRun.mockRejectedValueOnce(new ApiError(0, 'network_error'))
    .mockRejectedValueOnce(new ApiError(409, 'payout_not_due'));
  render(page()); await review(); request(startButton);
  await screen.findByText(retryButton); request(retryButton);
  await screen.findByText(retryButton); request(retryButton);
  await screen.findByText('Payout queued for processing');
  expect(api.startPayoutRun.mock.calls).toEqual(Array(3).fill(api.startPayoutRun.mock.calls[0]));
});

it('keeps credit, reasons and receipt details out of tab storage and stops on unavailable storage', async () => {
  const api = setup(eligible);
  const setItem = vi.fn(() => { throw new Error('Quota exceeded'); });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem });
  render(page()); await review(); request(scheduleButton);
  await screen.findByText(/Cannot verify the saved request/);
  expect(setItem).toHaveBeenCalledOnce();
  expect(api.schedulePayoutRun).not.toHaveBeenCalled();
  const [, value] = setItem.mock.calls[0] as unknown as [string, string];
  const record = JSON.parse(value);
  expect(Object.keys(record.pending).sort()).toEqual(['action', 'digest', 'key', 'runDate']);
  expect(record.receipts).toEqual({});
});

it('hides a late start receipt after grant expiry and does not forget the pending request', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const api = setup(sealed, { person: { personId: 'finance-a', grants: [{ ...grant, expiresAt: new Date(now + 60_000).toISOString() }] } });
  api.startPayoutRun.mockImplementationOnce(async () => { clock.mockReturnValue(now + 60_001); return queued; });
  const view = render(page()); await review(); request(startButton);
  await waitFor(() => expect(api.startPayoutRun).toHaveBeenCalledOnce());
  expect(screen.queryByText('Payout queued for processing')).toBeNull();
  const renewed = setup(sealed);
  view.rerender(page()); await review(); request(retryButton);
  await screen.findByText('Payout queued for processing');
  expect(renewed.startPayoutRun.mock.calls[0]).toEqual(api.startPayoutRun.mock.calls[0]);
});

it('never treats a changed allocation after a lost reply as confirmation or permission for a fresh action', async () => {
  const api = setup(eligible);
  api.schedulePayoutRun.mockImplementationOnce(async () => {
    api.payouts.mockResolvedValue(original);
    throw new ApiError(0, 'network_error');
  });
  render(page()); await review(); request(scheduleButton);
  await screen.findByText(/Reconcile the original run/);
  expect(screen.queryByText(retryButton)).toBeNull();
  expect(screen.queryByText('Payout scheduled')).toBeNull();
  expect(screen.queryByText(startButton)).toBeNull();
  expect(api.schedulePayoutRun).toHaveBeenCalledOnce();
  expect(api.startPayoutRun).not.toHaveBeenCalled();
});

it.each(['en', 'ar'] as const)('requires a fresh review after an initial schedule outside the window (%s)', async locale => {
  const ar = locale === 'ar';
  const button = ar ? 'جدولة الدفعة' : scheduleButton;
  const api = setup(eligible);
  api.schedulePayoutRun.mockRejectedValueOnce(new ApiError(409, 'outside_payout_window'));
  render(page(locale)); await review(ar); request(button);
  const message = await screen.findByRole('alert');
  expect(message.textContent).toContain(ar ? 'خارج فترة الجدولة' : 'Outside the scheduling window');
  expect(screen.queryByRole('checkbox')).toBeNull();
  api.payouts.mockResolvedValue(FinancePayouts.parse(ar ? { ...eligible, nextRun: original.nextRun } : {
    ...eligible, availableMinor: netMinor + 300, lines: [ready, { ...ready, orderId: makerId, payableId: batchId, amountMinor: 300 }],
  }));
  await review(ar);
  expect(screen.getByRole('button', { name: button }).hasAttribute('disabled')).toBe(true);
  expect(api.schedulePayoutRun).toHaveBeenCalledTimes(1);
  expect(api.startPayoutRun).not.toHaveBeenCalled();
});

it('retains an uncertain schedule identity even after an outside-window retry', async () => {
  const api = setup(eligible);
  api.schedulePayoutRun.mockRejectedValueOnce(new ApiError(0, 'network_error'))
    .mockRejectedValueOnce(new ApiError(409, 'outside_payout_window'));
  render(page()); await review(); request(scheduleButton);
  for (let i = 0; i < 2; ++i) {
    await screen.findByText(retryButton);
    request(retryButton);
  }
  await screen.findByText('Payout scheduled');
  expect(api.schedulePayoutRun.mock.calls).toEqual(Array(3).fill(api.schedulePayoutRun.mock.calls[0]));
  expect(api.startPayoutRun).not.toHaveBeenCalled();
});

const change = { adjustmentId: '00000000-0000-4000-8000-000000000991', orderId: ready.orderId, amountMinor: -238,
  reason: 'order_change', batchId: null, includedInPreview: true };
const fresh = { ...ready, payableId: '00000000-0000-4000-8000-000000000992', orderId: '00000000-0000-4000-8000-000000000993' };
const missing = { adjustmentId: '00000000-0000-4000-8000-000000000994', orderId: ready.orderId, amountMinor: -100,
  reason: 'missing_item', batchId: null };
const bonus = { ...change, adjustmentId: '00000000-0000-4000-8000-000000000995', reason: 'tier_correction', amountMinor: 40 };
const earlier = original.lines[0];
it.each([
  ['a discount alone', [ready], [change], netMinor - 238],
  ['an increase alone', [ready], [{ ...change, amountMinor: 238 }], netMinor + 238],
  ['a missing item and a weekly bonus too', [ready], [change, missing, bonus], netMinor - 298],
  ['the difference of a sale that was paid before', [earlier, fresh], [change], netMinor - 238],
] as const)('schedules a payout with a price change: %s', async (_name, lines, adjustments, amount) => {
  const statement = FinancePayouts.parse({ ...eligible, lines, adjustments, availableMinor: amount,
    nextRun: original.nextRun, batches: lines.length > 1 ? original.batches : [] });
  const run = { ...target, ...original.nextRun, netMinor: amount };
  const api = setup(statement);
  api.schedulePayoutRun.mockResolvedValue({ ...scheduled, ...original.nextRun, scheduledAt: original.nextRun!.cutoffAt, netMinor: amount });
  render(page()); await review(); request(scheduleButton);
  await screen.findByText('Payout scheduled');
  expect(api.schedulePayoutRun).toHaveBeenCalledExactlyOnceWith(run, key);
});

it('leaves out a price change that waits for a later payout, and stops when one is replaced', async () => {
  const later = { ...change, amountMinor: 238, includedInPreview: false };
  const statement = FinancePayouts.parse({ ...eligible, lines: [earlier, fresh], adjustments: [later], nextRun: original.nextRun, batches: original.batches });
  let api = setup(statement);
  const view = render(page()); await review(); request(scheduleButton);
  await waitFor(() => expect(api.schedulePayoutRun).toHaveBeenCalled());
  expect(api.schedulePayoutRun).toHaveBeenCalledExactlyOnceWith({ ...target, ...original.nextRun }, key);
  view.unmount(); sessionStorage.clear();
  const reviewed = FinancePayouts.parse({ ...eligible, adjustments: [change], availableMinor: netMinor - 238 });
  const replaced = structuredClone(reviewed);
  replaced.adjustments[0].adjustmentId = missing.adjustmentId;
  api = setup(reviewed);
  api.payouts.mockResolvedValueOnce(reviewed).mockResolvedValue(replaced);
  render(page()); await review(); request(scheduleButton);
  await screen.findByText(/Payout details changed/);
  expect(api.schedulePayoutRun).not.toHaveBeenCalled();
});

it.each([['en', 'Price change'], ['ar', 'تغيير السعر']] as const)('names a price change for Finance in %s and leaves other reasons as they were', async (locale, label) => {
  setup(FinancePayouts.parse({ ...eligible, adjustments: [change, missing], availableMinor: netMinor - 338 }));
  render(page(locale)); await review(locale === 'ar');
  expect(screen.getByText(label)).toBeTruthy();
  expect(screen.queryByText('order_change')).toBeNull();
  expect(screen.getByText('missing_item')).toBeTruthy();
});
