import AsyncStorage from '@react-native-async-storage/async-storage';
import { createApiClient, fixtureMixedCredit, fixturePayoutDesk, type Order } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { ScrollView } from 'react-native';
import { MakerStatement } from '../src/screens/MakerStatement';
import { OrderDetail } from '../src/screens/OrderDetail';
import { deferred, MARKET, renderWithProviders } from './helpers';

// Load the lazy native preset during suite setup, as in support.test.tsx.
void ScrollView;
const credit = fixtureMixedCredit();
const payouts = fixturePayoutDesk();
const maker = { personId: '00000000-0000-4000-8000-000000000011', token: 'maker-test', displayName: 'Maker' };
const buyer = { personId: '00000000-0000-4000-8000-000000000023', token: 'buyer-test', displayName: 'Buyer' };
const timestamp = '2026-12-03T16:45:00.000Z';
const order: Order = {
  id: credit.orderId, sessionId: 's1', status: 'maker_pending', paymentStatus: 'none', currency: 'USD',
  cancellationRequested: false, cancelReason: null, method: 'pickup', pickup: null,
  maker: { id: payouts.target.makerId, publicName: 'Demo Kitchen', locality: 'Maryland' },
  items: [], nextActions: [], payment: { attempts: [], refunds: [] },
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: timestamp, responseDeadlineAt: null, retryDeadlineAt: null },
  createdAt: timestamp, serverNow: timestamp, version: 2, completedAt: null, confirmedAt: null,
};
const path = '/v1/orders/' + order.id;
const balance = '/v1/credit/balance';
const lookup = path + '/credit';
const reserve = lookup + '/reserve';
const release = lookup + '/release';
const statement = '/v1/maker/payouts';
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const button = (name: string) => screen.queryByRole('button', { name }) ?? screen.findByRole('button', { name });
const press = async (name: string) => fireEvent.press(await button(name));
const prior = process.env.EXPO_PUBLIC_API_URL;
beforeEach(() => { process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000'; jest.clearAllMocks(); });
afterEach(() => {
  if (prior === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = prior;
  jest.restoreAllMocks();
});

function sandbox(locale: 'en' | 'ar' = 'en', session = buyer) {
  const requests: string[] = [];
  const writes: { path: string; body: object; key: string | null }[] = [];
  const routes: Record<string, () => Response | Promise<Response>> = {
    [path]: () => json(order),
    [lookup]: () => json({ ...credit.order, reservation: null }),
    [balance]: () => json(credit.balance),
    '/v1/maker/statement': () => json({ currency: 'USD', lines: [], adjustments: [],
      totals: { pendingMinor: 0, earnedMinor: 1680, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 0 } }),
    '/v1/makers/me': () => json({ id: order.maker.id, personId: maker.personId, marketId: MARKET.id }),
    [statement]: () => json(payouts.maker),
  };
  const client = createApiClient({
    baseUrl: 'http://localhost:3000', getToken: () => session.token,
    fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url.pathname + url.search);
      if (init?.method === 'POST') writes.push({
        path: url.pathname, body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('idempotency-key'),
      });
      return routes[url.pathname]?.() ?? json({ error: { code: 'unexpected' } }, 404);
    },
  });
  const show = (ui = <OrderDetail orderId={order.id} />) =>
    renderWithProviders(ui, { client, locale, market: MARKET, mode: 'real', session });
  return { show, routes, requests, writes };
}

it.each([
  { locale: 'en', open: 'Order credit', input: 'Credit amount in USD', digits: '5.00',
    reserveLabel: 'Reserve credit', releaseLabel: 'Release credit', preview: 'Remaining on card', actual: 'Credit reserved' },
  { locale: 'ar', open: 'رصيد الطلب', input: 'مبلغ الرصيد بالدولار الأمريكي', digits: '٥٫٠٠',
    reserveLabel: 'حجز الرصيد', releaseLabel: 'تحرير الرصيد', preview: 'المتبقي على البطاقة', actual: 'الرصيد المحجوز' },
] as const)('requires a deliberate mixed election and refreshes after release in $locale',
  async ({ locale, open, input, digits, reserveLabel, releaseLabel, preview, actual }) => {
    const { show, routes, requests, writes } = sandbox(locale);
    let held = false;
    routes[lookup] = () => json(held ? credit.order : { ...credit.order, reservation: null });
    routes[reserve] = () => { held = true; return json(credit.reserved); };
    routes[release] = () => { held = false; return json(credit.released); };
    await show();
    await button(open);
    expect(requests).toEqual([path]);
    await press(open);
    const field = await screen.findByLabelText(input);
    expect(requests).toContain(balance + '?marketId=' + MARKET.id + '&currency=USD');
    expect(requests).toContain(lookup + '?marketId=' + MARKET.id + '&currency=USD');
    expect(await button(reserveLabel)).toBeDisabled();
    for (const invalid of ['0', '-1', '0.001', '1e0', '5.01']) {
      await fireEvent.changeText(field, invalid);
      expect(await button(reserveLabel)).toBeDisabled();
    }
    await fireEvent.changeText(field, digits);
    expect(screen.getByText(new RegExp(preview))).toHaveTextContent(preview + ' · ' + isolate(formatMoney(locale, 1620, 'USD', 2)));
    expect(writes).toEqual([]);
    await press(reserveLabel);
    await button(releaseLabel);
    expect(screen.getByText(new RegExp(actual))).toHaveTextContent(actual + ' · ' + isolate(formatMoney(locale, 500, 'USD', 2)));
    expect(writes).toEqual([{ path: reserve, key: expect.any(String), body: credit.reserve }]);
    await press(releaseLabel);
    await screen.findByLabelText(input);
    expect(writes[1]).toEqual({ path: release, key: expect.any(String), body: credit.selection });
    expect(writes[0].key).not.toBe(writes[1].key);
    expect(writes).toHaveLength(2);
    expect(requests.filter(url => url === path).length).toBeGreaterThanOrEqual(3);
    expect(requests.some(url => /ops|provider|payment-method/.test(url))).toBe(false);
  });

it('keeps a positive card remainder even when the whole order fits the balance', async () => {
  const { show, routes, writes } = sandbox();
  routes[balance] = () => json({ ...credit.balance, issuedMinor: 3500, availableMinor: 3000 });
  await show();
  await press('Order credit');
  const field = await screen.findByLabelText('Credit amount in USD');
  await fireEvent.changeText(field, '21.20');
  expect(await button('Reserve credit')).toBeDisabled();
  await fireEvent.changeText(field, '21.19');
  expect(screen.getByText(/Remaining on card/)).toHaveTextContent('Remaining on card · ' + isolate('$0.01'));
  expect(writes).toEqual([]);
});

it.each(['reserve', 'release'] as const)('retains the exact %s through an ambiguous response, remount and authorization loss', async kind => {
  const { show, routes, writes } = sandbox();
  const isReserve = kind === 'reserve';
  const active = isReserve ? reserve : release;
  let held = !isReserve;
  routes[lookup] = () => json(held ? credit.order : { ...credit.order, reservation: null });
  routes[active] = () => {
    held = isReserve;
    if (writes.length === 1) throw new Error('lost response');
    if (writes.length === 2) return json({ error: { code: 'unauthenticated' } }, 401);
    return json(isReserve ? credit.reserved : credit.released);
  };
  await show();
  await press('Order credit');
  if (isReserve) await fireEvent.changeText(await screen.findByLabelText('Credit amount in USD'), '5');
  await press(isReserve ? 'Reserve credit' : 'Release credit');
  await button('Retry same request');
  const saved = JSON.stringify(await AsyncStorage.multiGet(await AsyncStorage.getAllKeys()));
  expect(saved).toContain(writes[0].key);
  expect(saved).not.toContain(buyer.token);
  expect(saved).not.toContain(buyer.displayName);
  await screen.unmount();
  await show();
  await press('Order credit');
  await button('Retry same request');
  expect(writes).toHaveLength(1);
  expect(screen.queryByLabelText('Credit amount in USD')).toBeNull();
  expect(screen.queryByLabelText('Release credit')).toBeNull();
  await press('Retry same request');
  await waitFor(() => expect(writes).toHaveLength(2));
  await waitFor(() => expect(screen.getByLabelText('Retry same request')).toBeEnabled());
  await press('Retry same request');
  await button(isReserve ? 'Release credit' : 'Reserve credit');
  expect(writes).toEqual([writes[0], writes[0], writes[0]]);
});

it('blocks dispatch when durable storage fails and rechecks the scope after a delayed save', async () => {
  const { show, writes } = sandbox();
  await show();
  await press('Order credit');
  await fireEvent.changeText(await screen.findByLabelText('Credit amount in USD'), '5');
  const save = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('storage'));
  await press('Reserve credit');
  await screen.findByText(/Unable to save/);
  expect(writes).toEqual([]);
  const pause = deferred<void>();
  save.mockImplementationOnce(() => pause.promise);
  await fireEvent.changeText(await screen.findByLabelText('Credit amount in USD'), '5');
  await press('Reserve credit');
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  await screen.unmount();
  await act(async () => pause.resolve());
  expect(writes).toEqual([]);
});

it('refreshes a declined election and never preserves it as an automatic retry', async () => {
  const { show, routes, writes } = sandbox();
  routes[reserve] = () => json({ error: { code: 'insufficient_credit' } }, 409);
  await show();
  await press('Order credit');
  await fireEvent.changeText(await screen.findByLabelText('Credit amount in USD'), '5');
  await press('Reserve credit');
  await screen.findByText(/Credit request declined/);
  expect(screen.queryByLabelText('Retry same request')).toBeNull();
  expect(await button('Reserve credit')).toBeDisabled();
  expect(writes).toHaveLength(1);
});

it('keeps an inconsistent receipt in the original buyer scope and disables duplicate submission', async () => {
  const { show, routes, writes } = sandbox();
  const result = deferred<Response>();
  routes[reserve] = () => result.promise;
  await show();
  await press('Order credit');
  await fireEvent.changeText(await screen.findByLabelText('Credit amount in USD'), '5');
  await press('Reserve credit');
  expect(await button('Reserve credit')).toBeDisabled();
  await waitFor(() => expect(writes).toHaveLength(1));
  await act(async () => result.resolve(json({ ...credit.reserved, cashDueMinor: 1621 })));
  await button('Retry same request');
  await screen.unmount();
  const other = sandbox('en', { ...buyer, personId: '00000000-0000-4000-8000-000000000088' });
  await other.show();
  await press('Order credit');
  await button('Reserve credit');
  expect(screen.queryByLabelText('Retry same request')).toBeNull();
  expect(other.writes).toEqual([]);
  await screen.unmount();
  await show();
  await press('Order credit');
  routes[reserve] = () => json(credit.reserved);
  await press('Retry same request');
  await button('Reserve credit');
  expect(writes).toEqual([writes[0], writes[0]]);
});

const paid: Order = {
  ...order, status: 'completed', paymentStatus: 'succeeded', completedAt: timestamp,
  payment: {
    attempts: [{ attemptNo: 1, status: 'succeeded', amountMinor: 1620, providerRef: null, failureCode: null }],
    refunds: [
      { amountMinor: 700, cardMinor: 500, creditMinor: 200, status: 'settled', reason: 'synthetic', settledAt: timestamp },
      { amountMinor: 100, cardMinor: 0, creditMinor: 100, status: 'due', reason: 'synthetic', settledAt: null },
    ],
  },
};

function canceledDelivery(card: number, state: 'settled' | 'pending' | 'partial' | 'full', makerProjection: boolean): Order {
  const gross = 2620;
  const full = state === 'full';
  const reason = full ? 'maker_canceled' : 'customer_delivery_canceled_before_dispatch';
  const part = (amountMinor: number, remainingCard: number, status: 'processing' | 'settled') => ({
    amountMinor, reason, status, settledAt: status === 'settled' ? timestamp : null,
    ...(remainingCard < amountMinor ? { cardMinor: remainingCard, creditMinor: amountMinor - remainingCard } : {}),
  });
  return {
    ...order, method: 'delivery', status: 'canceled', confirmedAt: timestamp, dispatchedAt: null, paymentStatus: 'succeeded',
    cancelReason: full ? 'maker_canceled' : 'customer_delivery_cancel_before_dispatch',
    totals: { ...order.totals, deliveryMinor: 500, totalMinor: gross, ...(makerProjection ? { makerPayableMinor: 2180 } : {}) },
    payment: {
      attempts: [{ ...paid.payment.attempts[0], amountMinor: card }],
      refunds: state === 'partial'
        ? [part(300, card, 'settled'), part(200, card - 300, 'processing')]
        : [part(full ? gross : 500, card, state === 'pending' ? 'processing' : 'settled')],
    },
  };
}

for (const locale of ['en', 'ar'] as const) {
  const ar = locale === 'ar';
  const money = (minor: number) => isolate(formatMoney(locale, minor, 'USD', 2));
  const pending = ar ? 'خُصم مبلغ الدفع. لم يكتمل الاسترداد بعد.' : 'The payment was charged. The refund has not fully settled.';
  const full = ar ? 'استُرد مبلغ الدفع بالكامل.' : 'The payment was refunded in full.';
  const retained = ar ? 'المبلغ المحتفظ به' : 'Amount retained';
  const net = ar ? 'المبلغ بعد الاستردادات المكتملة' : 'Amount after settled refunds';
  const captured = ar ? 'تم تحصيل دفعة المشتري' : 'Customer payment captured';
  const cardLabel = ar ? 'البطاقة · ' : 'Card · ';

  for (const role of ['buyer', 'maker', 'maker link'] as const) {
    const buyerView = role === 'buyer';
    const display = async (receipt: Order) => {
      const { show, routes } = sandbox(locale, buyerView ? buyer : maker);
      routes[path] = () => json(receipt);
      await show(<OrderDetail orderId={receipt.id} viewer={role === 'maker' ? 'maker' : 'customer'} />);
      return screen.findByTestId('order-charge');
    };

    it.each([300, 500, 800])('shows a settled delivery-only return for ' + role + ' in ' + locale + ' with %i card cents', async card => {
      const charge = await display(canceledDelivery(card, 'settled', !buyerView));
      expect(screen.queryByText(pending)).toBeNull();
      expect(screen.queryByText(full)).toBeNull();
      expect(screen.getByText(ar ? /تُحتفظ بقيمة المنتجات/ : /Products and their service fee are retained/)).toBeOnTheScreen();
      expect(screen.getByText(retained + ' · ' + money(2120))).toBeOnTheScreen();
      expect(screen.getByText((ar ? 'تم الاسترداد' : 'Refunded') + ' · ' + money(500))).toBeOnTheScreen();
      if (buyerView) {
        const cardResult = card > 500 ? (ar ? 'تم خصم ' : 'Charged ') + money(card - 500)
          : (ar ? 'تم استرداد ' : 'Refunded ') + money(card);
        expect(charge).toHaveTextContent(cardLabel + cardResult);
        if (card < 500) expect(screen.getByText((ar ? 'إلى رصيد المنصة' : 'To platform credit') + ' · ' + money(200))).toBeOnTheScreen();
      } else {
        expect(charge).toHaveTextContent(captured);
        expect(screen.queryByText(/To platform credit|To card|إلى رصيد المنصة|إلى البطاقة/)).toBeNull();
        for (const amount of [200, 300, 800]) expect(screen.queryByText(money(amount), { exact: false })).toBeNull();
      }
    });

    it.each(['pending', 'partial'] as const)('preserves a %s delivery-only return for ' + role + ' in ' + locale, async state => {
      const charge = await display(canceledDelivery(300, state, !buyerView));
      expect(screen.getByText(pending)).toBeOnTheScreen();
      expect(screen.queryByText(full)).toBeNull();
      expect(screen.queryByText(new RegExp(retained))).toBeNull();
      expect(screen.getByText(net + ' · ' + money(state === 'pending' ? 2620 : 2320))).toBeOnTheScreen();
      expect(screen.getByText((ar ? 'الاسترداد قيد التنفيذ' : 'Refund in progress') + ' · ' + money(state === 'pending' ? 500 : 200))).toBeOnTheScreen();
      const cardState = state === 'pending' ? (ar ? 'تم خصم ' : 'Charged ') : (ar ? 'تم استرداد ' : 'Refunded ');
      expect(charge).toHaveTextContent(buyerView ? cardLabel + cardState + money(300) : captured);
    });

    it('preserves a fully refunded maker cancellation for ' + role + ' in ' + locale, async () => {
      const charge = await display(canceledDelivery(300, 'full', !buyerView));
      expect(screen.getByText(full)).toBeOnTheScreen();
      expect(screen.queryByText(pending)).toBeNull();
      expect(screen.queryByText(new RegExp(retained))).toBeNull();
      expect(charge).toHaveTextContent(buyerView ? cardLabel + (ar ? 'تم استرداد ' : 'Refunded ') + money(300)
        : (ar ? 'تم رد دفعة المشتري' : 'Customer payment refunded'));
    });
  }
}

it.each([1250, 1620])('keeps a canceled mixed return pending with %i card cents settled', async cardMinor => {
  const { show, routes } = sandbox();
  routes[path] = () => json({ ...paid, status: 'canceled', completedAt: null,
    payment: { ...paid.payment, refunds: [
      { ...paid.payment.refunds[0], cardMinor, amountMinor: cardMinor + 400, creditMinor: 400 },
      { ...paid.payment.refunds[1], cardMinor: 1620 - cardMinor, amountMinor: 1720 - cardMinor },
    ] } });
  await show();
  await screen.findByText('The payment was charged. The refund has not fully settled.');
  expect(screen.queryByText('The payment was refunded in full.')).toBeNull();
  expect(screen.getByText(/Refund queued/)).toBeOnTheScreen();
});

it('keeps credit read-only once the payment attempt exists', async () => {
  const { show, routes, writes } = sandbox();
  routes[path] = () => json(paid);
  routes[lookup] = () => json(credit.order);
  await show();
  await press('Order credit');
  await screen.findByText(/Credit reserved/);
  expect(screen.queryByLabelText(/Release credit|Reserve credit/)).toBeNull();
  expect(writes).toEqual([]);
});

it.each([
  { locale: 'en', queued: /Refund queued/, split: /To platform credit/, open: 'Order credit', restored: /Credit restored/ },
  { locale: 'ar', queued: /الاسترداد في الانتظار/, split: /إلى رصيد المنصة/, open: 'رصيد الطلب', restored: /الرصيد المسترد/ },
] as const)('shows actual card net and separate pending and settled allocations in $locale', async ({ locale, queued, split, open, restored }) => {
  const { show, routes, writes } = sandbox(locale);
  routes[path] = () => json(paid);
  routes[lookup] = () => json({ ...credit.order,
    reservation: { ...credit.order.reservation, status: 'partially_restored', restoredMinor: 200 } });
  await show();
  const money = (minor: number) => isolate(formatMoney(locale, minor, 'USD', 2));
  const charge = locale === 'ar' ? 'البطاقة · تم خصم ' : 'Card · Charged ';
  expect(await screen.findByTestId('order-charge')).toHaveTextContent(charge + money(1120));
  expect(screen.getByText(queued)).toHaveTextContent(queued.source + ' · ' + money(100));
  expect(screen.getAllByText(split)[0]).toHaveTextContent(split.source + ' · ' + money(200));
  expect(screen.getAllByText(split)[1]).toHaveTextContent(split.source + ' · ' + money(100));
  await press(open);
  expect(await screen.findByText(restored)).toHaveTextContent(restored.source + ' · ' + money(200));
  expect(screen.queryByLabelText(/Reserve credit|Release credit|حجز الرصيد|تحرير الرصيد/)).toBeNull();
  expect(writes).toEqual([]);
});

it.each(['maker view', 'maker deep link', 'remote origin'] as const)('does not expose buyer controls or fetch balances for %s', async kind => {
  if (kind === 'remote origin') process.env.EXPO_PUBLIC_API_URL = 'https://example.invalid';
  const { show, routes, requests } = sandbox('en', kind === 'remote origin' ? buyer : maker);
  routes[path] = () => json({ ...paid, totals: kind === 'maker deep link' ? { ...paid.totals, makerPayableMinor: 1680 } : paid.totals });
  await show(<OrderDetail orderId={order.id} viewer={kind === 'maker view' ? 'maker' : 'customer'} />);
  await screen.findByTestId('order-charge');
  expect(screen.queryByLabelText('Order credit')).toBeNull();
  expect(screen.queryByText(/To platform credit/)).toBeNull();
  expect(requests).toEqual([path]);
});

it.each([
  { locale: 'en', viewer: 'maker', detail: 'Customer payment captured', projection: {}, refunds: [] },
  { locale: 'ar', viewer: 'maker', detail: 'تم تحصيل دفعة المشتري', projection: {}, refunds: paid.payment.refunds },
  { locale: 'en', viewer: 'customer', detail: 'Customer payment captured', projection: { makerPayableMinor: 1680 }, refunds: paid.payment.refunds },
  { locale: 'ar', viewer: 'customer', detail: 'تم تحصيل دفعة المشتري', projection: { commissionMinor: 320 }, refunds: [] },
] as const)('keeps the original and remaining buyer card amounts private for $viewer in $locale',
  async ({ locale, viewer, detail, projection, refunds }) => {
    const { show, routes } = sandbox(locale, maker);
    routes[path] = () => json({ ...paid, totals: { ...paid.totals, ...projection }, payment: { ...paid.payment, refunds } });
    await show(<OrderDetail orderId={order.id} viewer={viewer} />);
    expect(await screen.findByTestId('order-charge')).toHaveTextContent(detail);
    for (const minor of [1620, 1120, 500, 200]) {
      expect(screen.queryByText(formatMoney(locale, minor, 'USD', 2), { exact: false })).toBeNull();
    }
    if (refunds.length) expect(screen.getByText(formatMoney(locale, 700, 'USD', 2), { exact: false })).toBeOnTheScreen();
  });

it('hides stale controls on an order identity mismatch', async () => {
  const { show, routes, writes } = sandbox();
  routes[lookup] = () => json({ ...credit.order, orderId: payouts.maker.lines[0].orderId });
  await show();
  await press('Order credit');
  await screen.findByText(/Unable to retrieve/);
  expect(screen.queryByLabelText(/Release credit|Reserve credit/)).toBeNull();
  expect(writes).toEqual([]);
});

it.each([
  { locale: 'en', open: 'Payout statement', cadence: /Every two weeks/, threshold: /Below the payout minimum/,
    bank: /Actual bank arrival unavailable/, estimated: /Estimated bank arrival unavailable/, returned: /Balance returned/ },
  { locale: 'ar', open: 'كشف الدفعات', cadence: /كل أسبوعين/, threshold: /أقل من الحد الأدنى للدفع/,
    bank: /تاريخ الوصول الفعلي إلى البنك غير متاح/, estimated: /تاريخ الوصول المتوقع إلى البنك غير متاح/, returned: /تمت إعادة الرصيد/ },
] as const)('shows own schedule and linked payout attempts without inventing a bank date in $locale',
  async ({ locale, open, cadence, threshold, bank, estimated, returned }) => {
    const { show, requests, writes } = sandbox(locale, maker);
    await show(<MakerStatement />);
    await button(open);
    expect(requests).toEqual(['/v1/maker/statement']);
    await press(open);
    await screen.findByText(cadence);
    expect(screen.getByText(threshold)).toBeOnTheScreen();
    expect(screen.getByText(bank)).toBeOnTheScreen();
    expect(screen.getByText(estimated)).toBeOnTheScreen();
    expect(screen.getByText(returned)).toBeOnTheScreen();
    for (const attempt of payouts.maker.batches[0].attempts) {
      expect(screen.getAllByText(new RegExp(attempt.providerRef)).length).toBeGreaterThan(0);
    }
    expect(screen.getAllByText(new RegExp(payouts.maker.lines[0].orderId)).length).toBeGreaterThan(0);
    expect(requests).toEqual(['/v1/maker/statement', '/v1/makers/me', statement]);
    expect(writes).toEqual([]);
  });

it.each(['ownership', 'maker', 'finance payload', 'currency'] as const)('rejects a payout %s mismatch', async mismatch => {
  const { show, routes, requests } = sandbox('en', maker);
  if (mismatch === 'ownership') routes['/v1/makers/me'] = () => json({ id: order.maker.id, marketId: MARKET.id, personId: buyer.personId });
  if (mismatch === 'maker') routes[statement] = () => json({ ...payouts.maker, makerId: buyer.personId });
  if (mismatch === 'finance payload') routes[statement] = () => json(payouts.finance);
  if (mismatch === 'currency') routes[statement] = () => json({ ...payouts.maker, currency: 'CAD' });
  await show(<MakerStatement />);
  await press('Payout statement');
  await screen.findByText(/Unable to retrieve/);
  if (mismatch === 'ownership') expect(requests).not.toContain(statement);
  expect(screen.queryByText(/fake_payout|Synthetic account discrepancy/)).toBeNull();
});

it('explains an unallocated hold, review time and next step and refreshes past history', async () => {
  const { show, routes, writes } = sandbox('en', maker);
  routes[statement] = () => json({ ...payouts.maker, batches: [], lines: [{
    ...payouts.maker.lines[0], batchId: null, providerRef: null, reason: 'financial_hold',
    state: 'held', nextAction: 'review_hold', reviewAt: timestamp,
  }] });
  await show(<MakerStatement />);
  await press('Payout statement');
  await screen.findByText('Financial hold');
  expect(screen.getByText('Next step · Review hold')).toBeOnTheScreen();
  expect(screen.getByText(/Review date .*2026/)).toBeOnTheScreen();
  expect(screen.queryByText(/fake_payout/)).toBeNull();
  routes[statement] = () => json(payouts.maker);
  await press('Refresh payouts');
  await screen.findByText('Balance returned');
  expect(screen.queryByText('Financial hold')).toBeNull();
  expect(writes).toEqual([]);
});

it.each([
  { locale: 'en', open: 'Payout statement', change: /^Price change · /, missing: /^Missing item adjustment · / },
  { locale: 'ar', open: 'كشف الدفعات', change: /^تغيير السعر · /, missing: /^تسوية صنف مفقود · / },
] as const)('names a price change in the payout list in $locale', async ({ locale, open, change, missing }) => {
  const { show, routes } = sandbox(locale, maker);
  const line = { ...payouts.maker.lines[0], state: 'available', batchId: null, providerRef: null, nextAction: 'await_run' };
  const item = { orderId: line.orderId, batchId: null };
  routes[statement] = () => json({ ...payouts.maker, batches: [], lines: [line], scheduleReason: null, availableMinor: 1342, adjustments: [
    { ...item, adjustmentId: '00000000-0000-4000-8000-000000000991', amountMinor: -238, reason: 'order_change', includedInPreview: true },
    { ...item, adjustmentId: '00000000-0000-4000-8000-000000000992', amountMinor: -100, reason: 'missing_item' },
  ] });
  await show(<MakerStatement />);
  await press(open);
  expect(await screen.findByText(change)).toBeOnTheScreen();
  expect(screen.getByText(missing)).toBeOnTheScreen();
});
