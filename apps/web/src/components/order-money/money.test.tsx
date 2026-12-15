import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApiError, fixtureMixedCredit, fixturePayoutDesk, type Order } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { beforeEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../lib/locale';
import { MakerQueuePage, OrderCharge, OrderPage, OrderPanel, StatementPage } from '../order';
import { MyOrdersPage } from '../purchase';
import { BuyerCredit } from './credit';

const api = vi.hoisted(() => ({ value: {} }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));
const c = fixtureMixedCredit();
const desk = fixturePayoutDesk();
const now = '2026-12-07T15:06:00.000Z';
const order: Order = {
  id: c.orderId, sessionId: 'session-1', status: 'maker_pending', paymentStatus: 'none', cancellationRequested: false,
  cancelReason: null, maker: { id: desk.target.makerId, publicName: 'Maker A', locality: 'Perry Hall' },
  method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: now, responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 4, createdAt: now, confirmedAt: null,
  completedAt: null, nextActions: [], serverNow: now,
};
const market = { id: c.scope.marketId, currency: 'USD', currencyExponent: 2, timezone: desk.maker.timezone, checkoutEnabled: true };
const current = vi.fn(() => true);
const empty = { ...c.order, reservation: null };
const key = { idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/) };

function session(maker = false, who = maker ? 'maker' : 'buyer') {
  const client = {
    order: vi.fn().mockResolvedValue(order),
    intents: vi.fn().mockResolvedValue({ intents: [{ marketId: market.id, sessionId: order.sessionId,
      orders: [{ makerId: order.maker.id, sellerOrderId: order.id }] }] }),
    creditBalance: vi.fn().mockResolvedValue(c.balance),
    orderCredit: vi.fn().mockResolvedValue(empty),
    reserveCredit: vi.fn().mockResolvedValue(c.reserved),
    releaseCredit: vi.fn().mockResolvedValue(c.released),
    statement: vi.fn().mockResolvedValue({ currency: 'USD', totals: { pendingMinor: 0, earnedMinor: 1680, adjustmentsMinor: 0 }, lines: [] }),
    makerPayouts: vi.fn().mockResolvedValue(desk.maker),
    makerQueue: vi.fn().mockResolvedValue({ orders: [] }),
  };
  api.value = { client, person: { personId: who, grants: [] }, mode: 'real', marketId: market.id, market,
    build: { status: 'ok', environment: 'test' }, storage: { scope: 'synthetic' }, isSessionCurrent: current,
    ownedMaker: maker ? { personId: who, id: order.maker.id, marketId: market.id } : null };
  return client;
}

const page = (locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}><OrderPage id={order.id}/></LocaleProvider>;
const statement = (locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}><StatementPage/></LocaleProvider>;
const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const type = (amount: string) => fireEvent.change(screen.getByLabelText('Credit amount (USD)'), { target: { value: amount } });
async function choose() {
  await press('Order credit');
  await screen.findByLabelText('Credit amount (USD)');
  type('5.00');
  fireEvent.click(screen.getByRole('checkbox'));
  await press('Reserve credit');
}
beforeEach(() => { sessionStorage.clear(); current.mockReturnValue(true); });

it('opens buyer credit on demand, quotes the card remainder and requires a fresh explicit election', async () => {
  const client = session();
  client.orderCredit.mockResolvedValueOnce(empty).mockResolvedValue(c.order);
  render(page());
  await press('Order credit');
  await screen.findByLabelText('Credit amount (USD)');
  expect(client.creditBalance).toHaveBeenCalledWith(c.scope);
  expect(client.orderCredit).toHaveBeenCalledWith(order.id, c.scope);
  const submit = screen.getByRole('button', { name: 'Reserve credit' });
  for (const invalid of ['0', '5.01', '21.20', '0.001', '1e0', '-1', '1,00']) {
    type(invalid);
    expect(submit.hasAttribute('disabled')).toBe(true);
  }
  type('4.99');
  fireEvent.click(screen.getByRole('checkbox'));
  type('5');
  expect(submit.hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(/Card remainder/).textContent).toContain('$16.20');
  expect(client.reserveCredit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(submit);
  fireEvent.click(submit);
  await screen.findByText('Credit reserved');
  expect(client.reserveCredit).toHaveBeenCalledTimes(1);
  expect(client.reserveCredit).toHaveBeenCalledWith(order.id, c.reserve, key);
  expect(client.releaseCredit).not.toHaveBeenCalled();
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
  expect(screen.getByRole('button', { name: 'Release credit' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox'));
  await press('Release credit');
  await waitFor(() => expect(client.releaseCredit).toHaveBeenCalledWith(order.id, c.selection, key));
  expect(client.releaseCredit.mock.calls[0][2]).not.toEqual(client.reserveCredit.mock.calls[0][2]);
});

it('accepts Arabic decimal input, displays the localized remainder and disallows a credit-only purchase', async () => {
  const client = session();
  client.creditBalance.mockResolvedValue({ ...c.balance, issuedMinor: 3000, availableMinor: 2500 });
  render(page('ar'));
  await press('رصيد الطلب');
  const field = await screen.findByLabelText('مبلغ الرصيد بالدولار');
  fireEvent.change(field, { target: { value: '٢١٫٢٠' } });
  expect(screen.getByRole('button', { name: 'حجز الرصيد' }).hasAttribute('disabled')).toBe(true);
  fireEvent.change(field, { target: { value: '٥٫٠٠' } });
  expect(screen.getByText(/المتبقي على البطاقة/).textContent).toContain(isolate(formatMoney('ar', 1620, 'USD', 2)));
  fireEvent.click(screen.getByRole('checkbox'));
  await press('حجز الرصيد');
  await waitFor(() => expect(client.reserveCredit).toHaveBeenCalledWith(order.id, c.reserve, key));
});

it('retains the same reservation and key across a lost reply, denial, unmount and actor change', async () => {
  const first = session();
  first.reserveCredit.mockRejectedValueOnce(new ApiError(0, 'network_error')).mockRejectedValueOnce(new ApiError(403, 'forbidden'));
  const view = render(page());
  await choose();
  await press('Retry same request');
  await waitFor(() => expect(first.reserveCredit).toHaveBeenCalledTimes(2));
  expect(first.reserveCredit.mock.calls[1]).toEqual(first.reserveCredit.mock.calls[0]);
  expect(screen.queryByLabelText('Credit amount (USD)')).toBeNull();
  const other = session(false, 'other');
  view.rerender(page());
  await press('Order credit');
  await screen.findByLabelText('Credit amount (USD)');
  expect(screen.queryByText('Retry same request')).toBeNull();
  expect(other.reserveCredit).not.toHaveBeenCalled();
  const restored = session();
  restored.orderCredit.mockResolvedValue(c.order);
  view.rerender(page());
  await press('Order credit');
  await press('Retry same request');
  await waitFor(() => expect(restored.reserveCredit.mock.calls[0]).toEqual(first.reserveCredit.mock.calls[0]));
  await waitFor(() => expect(screen.queryByText('Retry same request')).toBeNull());
});

it('never replays an unconfirmed release against a replacement reservation', async () => {
  const client = session();
  client.orderCredit.mockResolvedValue(c.order);
  client.releaseCredit.mockResolvedValueOnce({ ...c.released, amountMinor: 501 });
  const first = render(page());
  await press('Order credit');
  await screen.findByText('Credit reserved');
  fireEvent.click(screen.getByRole('checkbox'));
  await press('Release credit');
  await screen.findByText('Retry same request');
  first.unmount();
  client.orderCredit.mockResolvedValue({ ...c.order, reservation: { ...c.order.reservation, reservationId: c.applied.id } });
  render(page());
  await press('Order credit');
  await press('Retry same request');
  await waitFor(() => expect(client.releaseCredit).toHaveBeenCalledTimes(2));
  expect(client.releaseCredit.mock.calls[1]).toEqual(client.releaseCredit.mock.calls[0]);
  expect(client.releaseCredit).toHaveBeenLastCalledWith(order.id, c.selection, key);
});

it('does not consume the first buyer’s request when a late success crosses an account change', async () => {
  const first = session();
  let finish!: (receipt: typeof c.reserved) => void;
  first.reserveCredit.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const view = render(page());
  await choose();
  const second = session(false, 'other');
  view.rerender(page());
  await press('Order credit');
  await screen.findByLabelText('Credit amount (USD)');
  await act(async () => finish(c.reserved));
  expect(screen.queryByText('Request confirmed.')).toBeNull();
  expect(second.orderCredit).toHaveBeenCalledTimes(1);
  const restored = session();
  view.rerender(page());
  await press('Order credit');
  await press('Retry same request');
  await waitFor(() => expect(restored.reserveCredit.mock.calls[0]).toEqual(first.reserveCredit.mock.calls[0]));
});

it('refreshes the latest order revision after a response races a background order update', async () => {
  const client = session();
  let finish!: (receipt: typeof c.reserved) => void;
  client.reserveCredit.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  client.orderCredit.mockResolvedValueOnce(empty).mockResolvedValue(c.order);
  const panel = (version: number) => <LocaleProvider locale="en">
    <BuyerCredit order={{ ...order, version }} busy={false} onRefresh={() => {}}/>
  </LocaleProvider>;
  const view = render(panel(1));
  await choose();
  view.rerender(panel(2));
  await waitFor(() => expect(client.orderCredit).toHaveBeenCalledTimes(2));
  await act(async () => finish(c.reserved));
  await screen.findByText('Credit reserved');
  expect(screen.queryByText('Retry same request')).toBeNull();
  expect(screen.getByText('Release credit')).toBeTruthy();
});

it('fails closed before dispatch if the replay selection cannot be saved', async () => {
  const client = session();
  const setItem = vi.fn(() => { throw new Error('no storage'); });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem });
  try {
    render(page());
    await choose();
    await screen.findByRole('alert');
    expect(setItem).toHaveBeenCalledOnce();
    expect(client.reserveCredit).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('rejects another order’s allocation and an inconsistent total before rendering either', async () => {
  const client = session();
  client.orderCredit.mockResolvedValueOnce({ ...c.order, orderId: c.reserved.id })
    .mockResolvedValue({ ...c.order, reservation: { ...c.order.reservation, cashDueMinor: 1 } });
  render(page());
  await press('Order credit');
  await screen.findByRole('alert');
  await press('Refresh credit');
  await waitFor(() => expect(client.orderCredit).toHaveBeenCalledTimes(2));
  await screen.findByRole('alert');
  expect(screen.queryByText('Credit reserved')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('does not open credit on a production, unknown or fixture backend', async () => {
  const client = session();
  Object.assign(api.value, { build: { status: 'ok', environment: 'production' } });
  const view = render(page());
  await screen.findByText(/Maker A/);
  expect(screen.queryByRole('button', { name: 'Order credit' })).toBeNull();
  Object.assign(api.value, { build: null });
  view.rerender(page());
  expect(screen.queryByRole('button', { name: 'Order credit' })).toBeNull();
  Object.assign(api.value, { mode: 'fixture', build: { status: 'ok', environment: 'sandbox' } });
  view.rerender(page());
  expect(screen.queryByRole('button', { name: 'Order credit' })).toBeNull();
  expect(client.creditBalance).not.toHaveBeenCalled();
});

it('allows a changed election after an authoritative refusal and rejects a mismatched remainder', async () => {
  const client = session();
  client.reserveCredit.mockRejectedValueOnce(new ApiError(409, 'insufficient_credit'))
    .mockResolvedValueOnce({ ...c.reserved, amountMinor: 400 });
  render(page());
  await choose();
  await screen.findByRole('alert');
  await waitFor(() => expect(screen.queryByRole('checkbox')).toBeTruthy());
  type('4');
  fireEvent.click(screen.getByRole('checkbox'));
  await press('Reserve credit');
  await screen.findByText('Retry same request');
  expect(client.reserveCredit.mock.calls[1][2]).not.toEqual(client.reserveCredit.mock.calls[0][2]);
});

it('suppresses commands when fake credit is unavailable or the current account is stale', async () => {
  const client = session();
  client.creditBalance.mockRejectedValueOnce(new ApiError(503, 'credit_unavailable'));
  render(page());
  await press('Order credit');
  await screen.findByRole('alert');
  expect(screen.queryByLabelText('Credit amount (USD)')).toBeNull();
  await press('Refresh credit');
  await screen.findByLabelText('Credit amount (USD)');
  type('1');
  fireEvent.click(screen.getByRole('checkbox'));
  current.mockReturnValue(false);
  await press('Reserve credit');
  expect(client.reserveCredit).not.toHaveBeenCalled();
});

it('shows returned credit independently after a partial restoration and stops new elections after payment starts', async () => {
  const client = session();
  client.order.mockResolvedValue({ ...order, status: 'completed', paymentStatus: 'succeeded' });
  client.orderCredit.mockResolvedValue({ ...c.order, reservation: { ...c.order.reservation, status: 'partially_restored', restoredMinor: 120 } });
  render(page());
  await press('Order credit');
  expect((await screen.findByText(/Credit returned/)).textContent).toContain('$1.20');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByText('Release credit')).toBeNull();
});

it.each(['en', 'ar'] as const)('keeps card and credit portions distinct on a %s refund', locale => {
  const refunded: Order = { ...order, status: 'completed', paymentStatus: 'succeeded', payment: {
    attempts: [{ attemptNo: 1, status: 'succeeded', amountMinor: 1620, failureCode: null, providerRef: null }],
    refunds: [{ amountMinor: 1740, cardMinor: 1620, creditMinor: 120, status: 'settled', reason: 'partial', settledAt: now }],
  } };
  render(<LocaleProvider locale={locale}><OrderPanel order={refunded} viewer="customer" onAction={() => {}}/></LocaleProvider>);
  expect(screen.getByText(locale === 'en' ? /Card portion/ : /حصة البطاقة/).textContent).toContain(isolate(formatMoney(locale, 1620, 'USD', 2)));
  expect(screen.getByText(locale === 'en' ? /Credit portion/ : /حصة الرصيد/).textContent).toContain(isolate(formatMoney(locale, 120, 'USD', 2)));
  expect(screen.getByText(locale === 'en' ? /Net card charge/ : /صافي المبلغ على البطاقة/).textContent).toContain(isolate(formatMoney(locale, 0, 'USD', 2)));
});

it.each([
  [500, 200, 1120, 300, '$11.20'],
  [1500, 200, 120, 300, '$1.20'],
  [1620, 200, 0, 300, '$0.00'],
] as const)('keeps a canceled mixed payment pending after %i card cents and %i credit cents settle',
  (card, credit, dueCard, dueCredit, net) => {
    const canceled: Order = { ...order, status: 'canceled', paymentStatus: 'succeeded', payment: {
      attempts: [{ attemptNo: 1, status: 'succeeded', amountMinor: 1620, failureCode: null, providerRef: null }],
      refunds: [
        { amountMinor: card + credit, cardMinor: card, creditMinor: credit, status: 'settled', reason: 'partial', settledAt: now },
        { amountMinor: dueCard + dueCredit, cardMinor: dueCard, creditMinor: dueCredit, status: 'due', reason: 'cancel', settledAt: null },
      ],
    } };
    const panel = () => <LocaleProvider locale="en"><OrderPanel order={canceled} viewer="customer" onAction={() => {}}/></LocaleProvider>;
    const view = render(panel());
    expect(screen.getByText(/Net card charge/).textContent).toContain(net);
    expect(screen.getByText(/The refund has not fully settled/)).toBeTruthy();
    expect(screen.queryByText('The payment was refunded in full.')).toBeNull();
    canceled.payment.refunds[1] = { ...canceled.payment.refunds[1], status: 'settled', settledAt: now };
    view.rerender(panel());
    expect(screen.getByText('The payment was refunded in full.')).toBeTruthy();
  });

it('shows the review date and next step for a held zero line without claiming a payout', async () => {
  const client = session(true);
  const line = { ...desk.maker.lines[0], state: 'held', amountMinor: 0, batchId: null, providerRef: null,
    reason: 'financial_hold', reviewAt: now, nextAction: 'review_hold' };
  client.makerPayouts.mockResolvedValue({ ...desk.maker, batches: [], lines: [line] });
  render(statement());
  await press('Payouts');
  await screen.findByText('Hold needs review');
  expect(screen.getByText('Financial hold')).toBeTruthy();
  expect(document.querySelector('time[datetime="' + now + '"]')).toBeTruthy();
  expect(screen.queryByText('Processor confirmed payment')).toBeNull();
});

const mixed: Order = { ...order, status: 'completed', paymentStatus: 'succeeded', payment: {
  attempts: [{ attemptNo: 1, status: 'succeeded', amountMinor: 1620, failureCode: null, providerRef: null }],
  refunds: [{ amountMinor: 1740, cardMinor: 1620, creditMinor: 120, status: 'settled', reason: 'partial', settledAt: now }],
} };

it.each(['en', 'ar'] as const)('hides buyer tender on maker order links, both before and after a refund in %s', async locale => {
  const seller = session(true);
  const amount = (n: number) => isolate(formatMoney(locale, n, 'USD', 2));
  const payment = locale === 'en' ? 'Payment received' : 'تم استلام الدفع';
  for (const refunds of [[], mixed.payment.refunds]) {
    seller.order.mockResolvedValue({ ...mixed, payment: { ...mixed.payment, refunds } });
    const view = render(page(locale));
    await screen.findByText(/Maker A/);
    const receipt = view.container.querySelector('.receipt')!.textContent;
    expect(receipt).toContain(amount(2120));
    expect(receipt).not.toContain(amount(1620));
    expect(receipt).not.toContain(amount(500));
    expect(receipt).not.toContain(amount(120));
    expect(receipt).not.toContain(amount(0));
    expect(receipt).not.toMatch(/card|credit|بطاقة|رصيد/i);
    expect(receipt).toContain(payment);
    if (refunds.length) expect(receipt).toContain(amount(1740));
    expect(screen.queryByRole('button', { name: locale === 'en' ? 'Order credit' : 'رصيد الطلب' })).toBeNull();
    expect(seller.creditBalance).not.toHaveBeenCalled();
    expect(seller.orderCredit).not.toHaveBeenCalled();
    view.unmount();
  }
});

it('keeps the shared charge view status-only after switching to a maker and blocks buyer order history', async () => {
  session();
  const row = (value: Order) => <LocaleProvider locale="en"><OrderCharge order={value}/></LocaleProvider>;
  const view = render(row(mixed));
  expect(screen.getByText(/Original card charge/).textContent).toContain('$16.20');
  const seller = session(true);
  view.rerender(row(mixed));
  expect(view.container.textContent).not.toContain('$');
  expect(screen.getByText('Payment received')).toBeTruthy();
  view.rerender(row({ ...mixed, payment: { ...mixed.payment, refunds: [] } }));
  expect(view.container.textContent).not.toContain('$');
  view.rerender(<LocaleProvider locale="en"><MyOrdersPage/></LocaleProvider>);
  expect(seller.intents).not.toHaveBeenCalled();
  expect(view.container.textContent).not.toContain('$');
  seller.makerQueue.mockResolvedValue({ orders: [mixed] });
  view.rerender(<LocaleProvider locale="en"><MakerQueuePage/></LocaleProvider>);
  await screen.findByText(/\$21\.20/);
  expect(view.container.textContent).not.toContain('$16.20');
  expect(seller.creditBalance).not.toHaveBeenCalled();
});

it('keeps a canceled maker order pending on gross returns after a full card refund', () => {
  const canceled: Order = { ...mixed, status: 'canceled', payment: { ...mixed.payment, refunds: [
    ...mixed.payment.refunds, { amountMinor: 380, cardMinor: 0, creditMinor: 380, status: 'due', reason: 'cancel', settledAt: null },
  ] } };
  const view = render(<LocaleProvider locale="en"><OrderPanel order={canceled} viewer="maker" real onAction={() => {}}/></LocaleProvider>);
  expect(screen.getByText('Cancellation requested')).toBeTruthy();
  expect(screen.getByText(/refund has not fully settled/)).toBeTruthy();
  expect(view.container.textContent).not.toContain('$16.20');
  expect(view.container.textContent).not.toMatch(/card|credit/i);
  expect(view.container.textContent).toContain('$17.40');
  expect(view.container.textContent).toContain('$3.80');
});

it('presents a maker-only payout history, current eligibility and replacement references without claiming bank arrival', async () => {
  const client = session(true);
  render(statement());
  await press('Payouts');
  expect(await screen.findByText('Below the payout minimum')).toBeTruthy();
  expect(client.makerPayouts).toHaveBeenCalledWith(desk.target);
  expect(screen.getByText('Bank arrival has not been confirmed.')).toBeTruthy();
  expect(screen.getByText('Balance returned')).toBeTruthy();
  for (const attempt of desk.maker.batches[0].attempts) expect(screen.getAllByText(attempt.providerRef).length).toBeGreaterThan(0);
  expect(screen.getByText('Replacement for')).toBeTruthy();
  expect(document.querySelector('time[datetime="' + desk.maker.nextRun.runAt + '"]')).toBeTruthy();
  expect(screen.queryByText('synthetic-balance')).toBeNull();
  expect(client.creditBalance).not.toHaveBeenCalled();
});

it('labels an Arabic Finance review without offering the available line for scheduling', async () => {
  const client = session(true);
  const line = { ...desk.maker.lines[0], state: 'available', batchId: null, providerRef: null, nextAction: 'finance_review' };
  client.makerPayouts.mockResolvedValue({ ...desk.maker, batches: [], lines: [line], scheduleReason: 'finance_review' });
  render(statement('ar'));
  await press('الدفعات');
  expect((await screen.findAllByText('مراجعة الفريق المالي مطلوبة')).length).toBeGreaterThan(0);
  expect(screen.getByText('لم يتم تأكيد وصول الدفعة إلى البنك.')).toBeTruthy();
  expect(screen.queryByText('finance_review')).toBeNull();
});

it('hides stale payout data on refresh failure and refuses a mismatched maker identity', async () => {
  const client = session(true);
  const view = render(statement());
  await press('Payouts');
  await screen.findByText('Balance returned');
  client.makerPayouts.mockRejectedValueOnce(new ApiError(404, 'not_found'));
  await press('Refresh payouts');
  await screen.findByRole('alert');
  expect(screen.queryByText('Balance returned')).toBeNull();
  Object.assign(api.value, { ownedMaker: { id: order.maker.id, marketId: market.id, personId: 'different' } });
  view.rerender(statement());
  expect(screen.queryByRole('button', { name: 'Payouts' })).toBeNull();
});

it('refuses a Finance projection and a payout response for another maker', async () => {
  const client = session(true);
  client.makerPayouts.mockResolvedValueOnce(desk.finance).mockResolvedValue({ ...desk.maker, makerId: c.orderId });
  render(statement());
  await press('Payouts');
  await screen.findByRole('alert');
  expect(screen.queryByText('Balance returned')).toBeNull();
  await press('Refresh payouts');
  await waitFor(() => expect(client.makerPayouts).toHaveBeenCalledTimes(2));
  await screen.findByRole('alert');
  expect(screen.queryByText('synthetic-balance')).toBeNull();
  expect(screen.queryByText('Balance returned')).toBeNull();
});
