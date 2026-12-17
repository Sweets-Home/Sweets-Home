import AsyncStorage from '@react-native-async-storage/async-storage';
import { type ApiClient, type Order } from '@sah/contracts';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { useState, type ReactNode } from 'react';
import { ScrollView } from 'react-native';
import { ApiProvider, useApi, type Session } from '../src/api';
import { CardPicker } from '../src/components/CardPicker';
import { LocalizedText, LocaleProvider } from '../src/locale';
import { OrderDetail } from '../src/screens/OrderDetail';
import { deferred, fakeClient, MARKET } from './helpers';

// Resolve the preset's lazy ScrollView dependencies before the first
// OrderDetail interaction spends its timeout on a cold Jest transform.
void ScrollView;

jest.mock('@stripe/stripe-react-native', () => ({
  initStripe: jest.fn(),
  initPaymentSheet: jest.fn(),
  presentPaymentSheet: jest.fn(),
  retrieveSetupIntent: jest.fn(),
  retrievePaymentIntent: jest.fn(),
  handleNextAction: jest.fn(),
  confirmPayment: jest.fn(),
  handleURLCallback: jest.fn(),
  LinkDisplay: { NEVER: 'never' },
}));

const sdk = jest.requireMock('@stripe/stripe-react-native');
const buyer = { personId: 'p1', token: 'buyer-one-token', displayName: 'Buyer One' };
const buyerTwo = { personId: 'p2', token: 'buyer-two-token', displayName: 'Buyer Two' };
const setup = { provider: 'stripe' as const, setupId: 'seti_original', customerRef: 'cus_synthetic', clientSecret: 'seti_original_secret_synthetic' };
const fakeSetup = { ...setup, provider: 'fake' as const };
const card = 'pm_saved';
const payment = { id: 'pi_original', status: 'Succeeded', livemode: false, paymentMethod: { id: card } };
const deadline = '2026-12-07T15:10:00.000Z';
const serverNow = '2026-12-07T15:09:00.000Z';
const action = { provider: 'stripe' as const, clientSecret: 'pi_original_secret_synthetic', paymentMethodRef: card, until: deadline };

function order(providerRef: string | null = 'pi_original', patch: Partial<Order> = {}): Order {
  return {
    id: 'o1', sessionId: 's1', status: 'accepted', paymentStatus: 'action_required', cancellationRequested: false, cancelReason: null,
    maker: { id: 'm1', publicName: 'Demo Maker', locality: 'Perry Hall' }, method: 'pickup', currency: 'USD', items: [],
    totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
    deadlines: { bufferEndsAt: serverNow, responseDeadlineAt: null, retryDeadlineAt: deadline },
    payment: { attempts: [{ attemptNo: 1, status: 'action_required', failureCode: 'authentication_required', providerRef, amountMinor: 2120 }], refunds: [] },
    pickup: null, version: 1, createdAt: serverNow, confirmedAt: null, completedAt: null,
    nextActions: ['complete_payment_action'], serverNow, ...patch,
  };
}

const box = (children: ReactNode, client: ApiClient | undefined, session: Session | null = buyer, market = MARKET, locale: 'en' | 'ar' = 'en') =>
  <ApiProvider client={client} initialSession={session} initialMarket={market} mode="real">
    <LocaleProvider initial={locale}>{children}</LocaleProvider>
  </ApiProvider>;

function ChangeBuyer() {
  const { setSession } = useApi();
  return <>
    <LocalizedText accessibilityRole="button" onPress={() => setSession(null)}>Sign out</LocalizedText>
    <LocalizedText accessibilityRole="button" onPress={() => setSession(buyerTwo)}>Change buyer</LocalizedText>
  </>;
}

function Picker({ selected, onChange = () => {} }: { selected?: string; onChange?: (value: string | undefined) => void }) {
  const [value, choose] = useState(selected);
  return <CardPicker value={value} onChange={(ref) => { choose(ref); onChange(ref); }} />;
}

const pick = async () => fireEvent.press(await screen.findByRole('button', { name: 'Add a sandbox test card' }));
const openBank = async () => fireEvent.press(await screen.findByRole('button', { name: 'Confirm with bank' }));
const bank = async () => {
  await openBank();
  await fireEvent.press(await screen.findByRole('button', { name: 'Continue to bank' }));
};

function cardApi(overrides: Partial<ApiClient> = {}) {
  const calls = {
    setupPayment: jest.fn(async () => setup),
    completePayment: jest.fn(async () => ({ paymentMethodRef: card })),
    ...overrides,
  };
  return { ...calls, client: fakeClient(calls) };
}

function bankApi(overrides: Partial<ApiClient> = {}) {
  const calls = {
    order: jest.fn(async () => order()),
    paymentAction: jest.fn(async () => action),
    completePaymentAction: jest.fn(async () => ({ operationId: 'op1' })),
    ...overrides,
  };
  return { ...calls, client: fakeClient(calls) };
}

const nextJob = () => act(async () => { await Promise.resolve(); });
const response = (body: unknown) => new Response(JSON.stringify(body)) as Awaited<ReturnType<typeof expoFetch>>;

const initialKey = process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY;
const initialApi = process.env.EXPO_PUBLIC_API_URL;
beforeEach(() => {
  jest.clearAllMocks();
  for (const method of Object.values(sdk)) if (jest.isMockFunction(method)) method.mockReset();
  jest.mocked(expoFetch).mockReset();
  process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_synthetic';
  delete process.env.EXPO_PUBLIC_API_URL;
  sdk.initStripe.mockResolvedValue(undefined);
  sdk.initPaymentSheet.mockResolvedValue({});
  sdk.presentPaymentSheet.mockResolvedValue({});
  sdk.retrieveSetupIntent.mockResolvedValue({ setupIntent: {
    id: setup.setupId, status: 'Succeeded', livemode: false, paymentMethodId: card,
  } });
  sdk.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { ...payment, status: 'RequiresAction' } });
  sdk.handleNextAction.mockResolvedValue({ paymentIntent: payment });
  sdk.confirmPayment.mockResolvedValue({ paymentIntent: payment });
});
afterEach(() => {
  if (initialKey === undefined) delete process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  else process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY = initialKey;
  if (initialApi === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = initialApi;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('selects only the original SDK-verified SetupIntent method after server completion', async () => {
  const completion = deferred<{ paymentMethodRef: string }>();
  const completePayment = jest.fn(() => completion.promise);
  const api = cardApi({ completePayment });
  const onChange = jest.fn();
  await render(box(<Picker onChange={onChange} />, api.client));
  await pick();
  await waitFor(() => expect(completePayment).toHaveBeenCalledWith(setup.setupId));
  expect(onChange).not.toHaveBeenCalledWith(card);
  expect(sdk.initPaymentSheet).toHaveBeenCalledWith(expect.objectContaining({ setupIntentClientSecret: setup.clientSecret, returnURL: 'online-cook-portal://safepay', link: { display: 'never' } }));
  expect(sdk.initPaymentSheet.mock.calls[0][0]).not.toHaveProperty('paymentIntentClientSecret');
  expect(sdk.retrieveSetupIntent).toHaveBeenCalledWith(setup.clientSecret);
  await act(async () => { completion.resolve({ paymentMethodRef: card }); });
  expect(onChange).toHaveBeenLastCalledWith(card);
  expect(JSON.stringify(jest.mocked(AsyncStorage.setItem).mock.calls)).not.toContain(setup.clientSecret);
});

it.each(['Canceled', 'Failed'])('leaves the previous selection cleared when PaymentSheet returns %s', async (code) => {
  sdk.presentPaymentSheet.mockResolvedValue({ error: { code, message: setup.clientSecret } });
  const api = cardApi();
  const onChange = jest.fn();
  await render(box(<Picker selected="pm_old" onChange={onChange} />, api.client));
  await fireEvent.press(await screen.findByRole('button', { name: 'Replace test card' }));
  expect(onChange.mock.calls).toEqual([[undefined]]);
  expect(api.completePayment).not.toHaveBeenCalled();
  expect(screen.queryByText(setup.clientSecret)).toBeNull();
  if (code === 'Failed') expect(await screen.findByRole('alert')).toHaveTextContent(/We could not save this test card/);
});

it.each([
  { id: 'seti_other', status: 'Succeeded', livemode: false, paymentMethodId: card },
  { id: setup.setupId, status: 'RequiresPaymentMethod', livemode: false, paymentMethodId: card },
  { id: setup.setupId, status: 'Succeeded', livemode: true, paymentMethodId: card },
  { id: setup.setupId, status: 'Succeeded', livemode: false, paymentMethodId: '' },
])('refuses SDK SetupIntent evidence with the wrong identity or state %#', async (setupIntent) => {
  sdk.retrieveSetupIntent.mockResolvedValue({ setupIntent });
  const api = cardApi();
  await render(box(<Picker />, api.client));
  await pick();
  expect(await screen.findByRole('alert')).toHaveTextContent(/We could not save this test card/);
  expect(api.completePayment).not.toHaveBeenCalled();
});

it('rejects a different method supplied by server completion', async () => {
  const onChange = jest.fn();
  const api = cardApi({ completePayment: jest.fn(async () => ({ paymentMethodRef: 'pm_other' })) });
  await render(box(<Picker onChange={onChange} />, api.client));
  await pick();
  expect(await screen.findByRole('alert')).toHaveTextContent(/We could not save this test card/);
  expect(onChange).not.toHaveBeenCalledWith('pm_other');
});

it.each([undefined, 'pk_live_synthetic', 'pk_test_', ' pk_test_synthetic'])('fails closed for invalid configuration %#', async (key) => {
  if (key === undefined) delete process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  else process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY = key;
  const api = cardApi();
  await render(box(<Picker />, api.client));
  await pick();
  expect(await screen.findByRole('alert')).toHaveTextContent(/A valid test publishable key is required/);
  expect(sdk.initStripe).not.toHaveBeenCalled();
  expect(api.completePayment).not.toHaveBeenCalled();
  expect(screen.queryAllByRole('radio')).toHaveLength(0);
});

it('announces the configuration error in Arabic', async () => {
  delete process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  await render(box(<Picker />, cardApi().client, buyer, MARKET, 'ar'));
  await fireEvent.press(await screen.findByRole('button', { name: 'أضف بطاقة اختبار تجريبية' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/يلزم مفتاح نشر تجريبي صالح/);
});

it.each(['close', 'unmount', 'sign out', 'buyer', 'backend', 'market'])('does not follow up when %s retires the card form', async (change) => {
  const sheet = deferred<unknown>();
  sdk.presentPaymentSheet.mockReturnValue(sheet.promise);
  const onChange = jest.fn();
  const api = cardApi();
  const children = <><Picker onChange={onChange} /><ChangeBuyer /></>;
  const rendered = await render(box(children, api.client));
  await pick();
  await waitFor(() => expect(sdk.presentPaymentSheet).toHaveBeenCalled());
  if (change === 'close') await fireEvent.press(await screen.findByRole('button', { name: 'Close' }));
  if (change === 'sign out') await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
  if (change === 'buyer') await fireEvent.press(screen.getByRole('button', { name: 'Change buyer' }));
  if (change === 'unmount') await rendered.unmount();
  if (change === 'backend') await rendered.rerender(box(children, cardApi().client));
  if (change === 'market') await rendered.rerender(box(children, api.client, buyer, { ...MARKET, id: 'different-market' }));
  await act(async () => { sheet.resolve({}); });
  expect(api.completePayment).not.toHaveBeenCalled();
  expect(sdk.retrieveSetupIntent).not.toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalledWith(card);
});

it('keeps fake-provider setup available without initializing Stripe', async () => {
  const onChange = jest.fn();
  const api = cardApi({ setupPayment: jest.fn(async () => fakeSetup) });
  await render(box(<Picker onChange={onChange} />, api.client));
  await pick();
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(card));
  expect(sdk.initStripe).not.toHaveBeenCalled();
});

it.each(['RequiresAction', 'RequiresPaymentMethod'])('verifies %s on the same intent and saved card, then reconciles and rereads', async (status) => {
  const existing = status === 'RequiresAction' ? payment.paymentMethod : null;
  sdk.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { ...payment, status, paymentMethod: existing } });
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  await waitFor(() => expect(api.completePaymentAction).toHaveBeenCalledWith('o1'));
  if (status === 'RequiresAction') {
    expect(sdk.handleNextAction).toHaveBeenCalledWith(action.clientSecret, expect.any(String));
    expect(sdk.confirmPayment).not.toHaveBeenCalled();
  } else {
    expect(sdk.confirmPayment).toHaveBeenCalledWith(action.clientSecret, { paymentMethodType: 'Card', paymentMethodData: { paymentMethodId: card } });
    expect(sdk.handleNextAction).not.toHaveBeenCalled();
  }
  await waitFor(() => expect(api.order).toHaveBeenCalledTimes(2));
});

it.each([null, 'pi_other'])('does not authenticate the response intent when the visible reference is %s', async (ref) => {
  const api = bankApi({ order: jest.fn(async () => order(ref)) });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  expect(await screen.findByRole('alert')).toHaveTextContent(/Bank verification is no longer available/);
  expect(sdk.handleNextAction).not.toHaveBeenCalled();
  expect(sdk.confirmPayment).not.toHaveBeenCalled();
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it('refuses a historical actionable attempt when the latest attempt is not actionable', async () => {
  const old = order();
  const newest = { ...old.payment.attempts[0], attemptNo: 2, status: 'processing', providerRef: 'pi_other' };
  const api = bankApi({ order: jest.fn(async () => ({ ...old, payment: { ...old.payment, attempts: [newest, old.payment.attempts[0]] } })) });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  expect(await screen.findByRole('alert')).toHaveTextContent(/Bank verification is no longer available/);
  expect(sdk.handleNextAction).not.toHaveBeenCalled();
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it.each([
  { ...payment, id: 'pi_other' }, { ...payment, livemode: true },
  { ...payment, paymentMethod: { id: 'pm_other' } },
])('refuses mismatched verification result %#', async (paymentIntent) => {
  sdk.handleNextAction.mockResolvedValue({ paymentIntent });
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  expect(await screen.findByRole('alert')).toHaveTextContent(/We could not verify this payment/);
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it('refuses to open the challenge on a mismatched fetched saved method', async () => {
  sdk.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { ...payment, status: 'RequiresAction', paymentMethod: { id: 'pm_unrelated' } } });
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  expect(await screen.findByRole('alert')).toHaveTextContent(/We could not verify this payment/);
  expect(sdk.handleNextAction).not.toHaveBeenCalled();
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it('charges lookup latency against the original deadline and ignores a wall-clock rollback', async () => {
  const read = deferred<Order>();
  const api = bankApi({ order: jest.fn(() => read.promise) });
  let elapsed = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
  jest.spyOn(Date, 'now').mockImplementation(() => 200_000 - elapsed);
  await render(box(<OrderDetail orderId="o1" />, api.client));
  elapsed = 61_000;
  await act(async () => { read.resolve(order()); });
  await bank();
  expect(await screen.findByRole('alert')).toHaveTextContent(/Bank verification is no longer available/);
  expect(api.paymentAction).not.toHaveBeenCalled();
  expect(sdk.handleNextAction).not.toHaveBeenCalled();
});

it('rechecks the action deadline after SDK initialization', async () => {
  const loaded = deferred<void>();
  sdk.initStripe.mockReturnValue(loaded.promise);
  const until = new Date(Date.parse(serverNow) + 10_000).toISOString();
  const api = bankApi({ paymentAction: jest.fn(async () => ({ ...action, until })) });
  let elapsed = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  await waitFor(() => expect(sdk.initStripe).toHaveBeenCalled());
  elapsed = 10_000;
  await act(async () => { loaded.resolve(); });
  expect(await screen.findByRole('alert')).toHaveTextContent(/Bank verification is no longer available/);
  expect(sdk.retrievePaymentIntent).not.toHaveBeenCalled();
  expect(sdk.handleNextAction).not.toHaveBeenCalled();
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it('retires a pending bank result when polling replaces the PI at the same attempt and deadline', async () => {
  jest.useFakeTimers();
  const challenge = deferred<unknown>();
  sdk.handleNextAction.mockReturnValue(challenge.promise);
  const read = jest.fn(async () => order()).mockResolvedValueOnce(order()).mockResolvedValueOnce(order('pi_replaced'));
  const api = bankApi({ order: read });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  await waitFor(() => expect(sdk.handleNextAction).toHaveBeenCalled());
  await act(async () => { jest.advanceTimersByTime(3500); });
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => { challenge.resolve({ paymentIntent: payment }); });
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it('blocks a real transport completion after signout while its setup response body is still reading', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000';
  const body = deferred<typeof fakeSetup>();
  const fetch = jest.mocked(expoFetch);
  fetch.mockImplementation(async (input) => {
    if (String(input).endsWith('/setup')) return Object.assign(response(null), { json: () => body.promise });
    return response({ paymentMethodRef: card });
  });
  const onChange = jest.fn();
  await render(box(<><Picker onChange={onChange} /><ChangeBuyer /></>, undefined));
  await pick();
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:3000/v1/payment-methods/setup', expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer buyer-one-token' }) })));
  await fireEvent.press(screen.getByRole('button', { name: 'Change buyer' }));
  await act(async () => { body.resolve(fakeSetup); });
  expect(fetch.mock.calls.map(([url]) => String(url))).not.toContain('http://127.0.0.1:3000/v1/payment-methods/complete');
  expect(onChange).not.toHaveBeenCalledWith(card);
});

it('never sends Stripe secrets in requests or persists them during normal real-transport setup and bank reconciliation', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000';
  const fetch = jest.mocked(expoFetch);
  fetch.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    const body = path.endsWith('/setup') ? setup : path.endsWith('payment-methods/complete') ? { paymentMethodRef: card }
      : path.endsWith('/payment-action') ? action : path.endsWith('/payment-action/complete') ? { operationId: 'op1' } : order();
    return response(body);
  });
  const onChange = jest.fn();
  await render(box(<><Picker onChange={onChange} /><OrderDetail orderId="o1" /></>, undefined));
  await pick();
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(card));
  await bank();
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/payment-action/complete'))).toHaveLength(1));
  await nextJob();
  const writes = JSON.stringify([fetch.mock.calls, jest.mocked(AsyncStorage.setItem).mock.calls]);
  expect(writes).not.toContain(setup.clientSecret);
  expect(writes).not.toContain(action.clientSecret);
});

it('uses a newly verified card only after deliberate payment retry', async () => {
  const failed = order(null, { paymentStatus: 'definite_failure', nextActions: ['retry_payment'] });
  const retryPayment = jest.fn(async () => ({ operationId: 'retry', operationUrl: '/v1/operations/retry', order: failed }));
  const api = cardApi({ order: jest.fn(async () => failed), retryPayment });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
  expect(screen.getByRole('button', { name: 'Retry payment with this card' })).toBeDisabled();
  await pick();
  await screen.findByText('Sandbox test card registered');
  expect(retryPayment).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Retry payment with this card' }));
  await waitFor(() => expect(retryPayment).toHaveBeenCalledWith('o1', card));
});

it('retains real fake-provider bank approval without starting the native SDK', async () => {
  const approvePaymentAction = jest.fn(async () => ({ outcome: 'failed' }));
  const api = bankApi({
    paymentAction: jest.fn(async () => ({ ...action, provider: 'fake' as const })),
    dev: { ...fakeClient().dev, approvePaymentAction },
  });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  const reject = await screen.findByRole('button', { name: 'Fail test bank check' });
  expect(api.completePaymentAction).not.toHaveBeenCalled();
  await fireEvent.press(reject);
  await waitFor(() => expect(approvePaymentAction).toHaveBeenCalledWith('o1', 'failed'));
  expect(api.completePaymentAction).toHaveBeenCalledWith('o1');
  expect(sdk.initStripe).not.toHaveBeenCalled();
});

it('does not submit reconciliation when Stripe dismisses bank verification', async () => {
  sdk.handleNextAction.mockResolvedValue({ error: { code: 'Canceled' } });
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  await waitFor(() => expect(sdk.handleNextAction).toHaveBeenCalled());
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it.each(['close', 'buyer', 'expired'])('suppresses real transport reconciliation when a pending bank SDK call is %s', async (condition) => {
  process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000';
  const challenge = deferred<unknown>();
  sdk.handleNextAction.mockReturnValue(challenge.promise);
  const fetch = jest.mocked(expoFetch);
  fetch.mockImplementation(async (input) => response(String(input).endsWith('/payment-action') ? action : order()));
  let elapsed = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
  await render(box(<><OrderDetail orderId="o1" /><ChangeBuyer /></>, undefined));
  await bank();
  await waitFor(() => expect(sdk.handleNextAction).toHaveBeenCalled());
  if (condition === 'close') await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
  if (condition === 'buyer') await fireEvent.press(screen.getByRole('button', { name: 'Change buyer' }));
  if (condition === 'expired') elapsed = 60_000;
  await act(async () => { challenge.resolve({ paymentIntent: payment }); });
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/payment-action/complete'))).toHaveLength(0);
});

it.each(['close', 'expired'])('rejects a bank action after its real transport response body is %s', async (condition) => {
  process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000';
  const body = deferred<typeof action>();
  const json = jest.fn(() => body.promise);
  jest.mocked(expoFetch).mockImplementation(async (input) => String(input).endsWith('/payment-action')
    ? Object.assign(response(null), { json }) : response(order()));
  let elapsed = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
  await render(box(<OrderDetail orderId="o1" />, undefined));
  await bank();
  await waitFor(() => expect(json).toHaveBeenCalled());
  if (condition === 'close') await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
  else elapsed = 60_000;
  await act(async () => { body.resolve(action); });
  expect(sdk.initStripe).not.toHaveBeenCalled();
  expect(jest.mocked(expoFetch).mock.calls.filter(([url]) => String(url).endsWith('/payment-action/complete'))).toHaveLength(0);
});

it('a setup completion already sent finishes under its original actor without selecting it for a new buyer', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000';
  const reply = deferred<Awaited<ReturnType<typeof expoFetch>>>();
  const fetch = jest.mocked(expoFetch);
  fetch.mockImplementation(async (input) => String(input).endsWith('/setup') ? response(setup) : reply.promise);
  const onChange = jest.fn();
  await render(box(<><Picker onChange={onChange} /><ChangeBuyer /></>, undefined));
  await pick();
  const complete = 'http://127.0.0.1:3000/v1/payment-methods/complete';
  await waitFor(() => expect(fetch).toHaveBeenCalledWith(complete, expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer buyer-one-token' }), body: JSON.stringify({ setupId: setup.setupId }),
  })));
  await fireEvent.press(screen.getByRole('button', { name: 'Change buyer' }));
  await act(async () => { reply.resolve(response({ paymentMethodRef: card })); });
  expect(onChange).not.toHaveBeenCalledWith(card);
  expect(fetch.mock.calls.filter(([url]) => url === complete)).toHaveLength(1);
});

it('filters Stripe return links from Expo Router while preserving ordinary deep links', () => {
  const { redirectSystemPath } = require('../app/+native-intent');
  const callback = `online-cook-portal://safepay?payment_intent_client_secret=${action.clientSecret}`;
  expect(redirectSystemPath({ path: callback, initial: false })).toBeNull();
  expect(redirectSystemPath({ path: callback, initial: true })).toBe('/');
  expect(redirectSystemPath({ path: 'online-cook-portal://orders/o1', initial: false })).toBe('online-cook-portal://orders/o1');
});

it('checks the authenticated snapshot at the real fetch boundary before React commits a buyer change', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000';
  const rejected = jest.fn();
  const sent = jest.fn();
  jest.mocked(expoFetch).mockResolvedValue(response({ paymentMethodRef: card }));
  function StaleTransport() {
    const { paymentClient, setSession } = useApi();
    return <LocalizedText accessibilityRole="button" onPress={() => {
      const scoped = paymentClient(() => {});
      setSession(buyerTwo);
      void scoped.completePayment(fakeSetup.setupId).then(sent, rejected);
    }}>Change buyer and dispatch old request</LocalizedText>;
  }
  await render(box(<StaleTransport />, undefined));
  await fireEvent.press(screen.getByRole('button', { name: 'Change buyer and dispatch old request' }));
  expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: 'unauthenticated' }));
  expect(sent).not.toHaveBeenCalled();
  expect(expoFetch).not.toHaveBeenCalled();
});

it('closing the retry panel cancels a pending card without sending a retry or completing setup', async () => {
  const sheet = deferred<unknown>();
  sdk.presentPaymentSheet.mockReturnValue(sheet.promise);
  const failed = order(null, { paymentStatus: 'definite_failure', nextActions: ['retry_payment'] });
  const retryPayment = jest.fn(async () => ({ operationId: 'retry', operationUrl: '/v1/operations/retry', order: failed }));
  const api = cardApi({ order: jest.fn(async () => failed), retryPayment });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
  await pick();
  await waitFor(() => expect(sdk.presentPaymentSheet).toHaveBeenCalled());
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
  await act(async () => { sheet.resolve({}); });
  expect(api.completePayment).not.toHaveBeenCalled();
  expect(retryPayment).not.toHaveBeenCalled();
});

jest.mock('expo-linking', () => ({
  ...jest.requireActual('expo-linking'),
  addEventListener: jest.fn(() => ({ remove: jest.fn() })),
}));

it('independent probe rejects a same-card definite decline seen only by the fresh native read', async () => {
  sdk.retrievePaymentIntent.mockResolvedValue({ paymentIntent: {
    ...payment, status: 'RequiresPaymentMethod', paymentMethod: null,
    lastPaymentError: { code: 'card_declined', declineCode: 'insufficient_funds', paymentMethod: { id: card } },
  } });
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  await waitFor(() => expect(sdk.retrievePaymentIntent).toHaveBeenCalled());
  await nextJob();
  expect(sdk.confirmPayment).not.toHaveBeenCalled();
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it('independent probe does not dispatch a late callback identifying a retired setup to the new bank SDK operation', async () => {
  const { addEventListener } = jest.requireMock('expo-linking');
  addEventListener.mockClear();
  sdk.handleURLCallback.mockResolvedValue(true);
  const sheet = deferred<unknown>();
  const challenge = deferred<unknown>();
  sdk.presentPaymentSheet.mockReturnValue(sheet.promise);
  sdk.handleNextAction.mockReturnValue(challenge.promise);
  const api = bankApi({ setupPayment: cardApi().setupPayment });
  await render(box(<><Picker /><OrderDetail orderId="o1" /></>, api.client));
  await pick();
  await waitFor(() => expect(sdk.presentPaymentSheet).toHaveBeenCalled());
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
  await act(async () => { sheet.resolve({ error: { code: 'Canceled' } }); });
  await bank();
  await waitFor(() => expect(sdk.handleNextAction).toHaveBeenCalled());
  const receive = addEventListener.mock.calls.at(-1)[1] as (event: {url: string}) => void;
  const oldCallback = 'online-cook-portal://safepay?setup_intent=' + setup.setupId + '&setup_intent_client_secret=' + setup.clientSecret;
  await act(async () => { receive({ url: oldCallback }); });
  await act(async () => { challenge.resolve({ error: { code: 'Canceled' } }); });
  expect(sdk.handleURLCallback).not.toHaveBeenCalled();
});

it('independent probe retires a pending retry setup across an observed failed-attempt replacement', async () => {
  jest.useFakeTimers();
  const sheet = deferred<unknown>();
  sdk.presentPaymentSheet.mockReturnValue(sheet.promise);
  const fail = (attemptNo: number) => {
    const base = order(`pi_failed${attemptNo}`, { paymentStatus: 'definite_failure', nextActions: ['retry_payment'] });
    return { ...base, version: attemptNo, payment: { ...base.payment,
      attempts: [{ ...base.payment.attempts[0], attemptNo, status: 'definite_failure', failureCode: 'card_declined' }],
    } };
  };
  const read = jest.fn(async () => fail(2)).mockResolvedValueOnce(fail(1));
  const api = cardApi({ order: read });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
  await pick();
  await waitFor(() => expect(sdk.presentPaymentSheet).toHaveBeenCalled());
  await act(async () => { jest.advanceTimersByTime(3500); });
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => { sheet.resolve({}); });
  expect(api.completePayment).not.toHaveBeenCalled();
});

it.each([
  { code: 'authentication_required', declineCode: 'card_declined' },
  { code: 'card_declined', declineCode: 'authentication_required' },
])('accepts authentication evidence alongside a generic Stripe decline code %#', async (lastPaymentError) => {
  sdk.retrievePaymentIntent.mockResolvedValue({ paymentIntent: {
    ...payment, status: 'RequiresPaymentMethod', paymentMethod: null,
    lastPaymentError: { ...lastPaymentError, paymentMethod: { id: card } },
  } });
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  await waitFor(() => expect(api.completePaymentAction).toHaveBeenCalledWith('o1'));
  expect(sdk.confirmPayment).toHaveBeenCalledWith(action.clientSecret, { paymentMethodType: 'Card', paymentMethodData: { paymentMethodId: card } });
});

it.each([
  { lastPaymentError: { code: 'authentication_required', declineCode: 'insufficient_funds' } },
  { lastPaymentError: { code: 'card_declined' } },
  { lastPaymentError: { code: null, declineCode: null } },
  { lastPaymentError: { code: 'authentication_required', paymentMethod: { id: 'pm_other' } } },
  { id: 'pi_other' },
  { paymentMethod: { id: 'pm_other' } },
  { status: 'RequiresAction', paymentMethod: { id: card }, lastPaymentError: { code: 'card_declined', declineCode: 'insufficient_funds' } },
])('rejects contradictory fresh bank evidence %#', async (patch) => {
  sdk.retrievePaymentIntent.mockResolvedValue({ paymentIntent: {
    ...payment, status: 'RequiresPaymentMethod', paymentMethod: null, ...patch,
  } });
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  expect(await screen.findByRole('alert')).toHaveTextContent(/We could not verify this payment/);
  expect(sdk.handleNextAction).not.toHaveBeenCalled();
  expect(sdk.confirmPayment).not.toHaveBeenCalled();
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

it('requires original authentication evidence when the fresh Stripe read has cleared the error', async () => {
  sdk.retrievePaymentIntent.mockResolvedValue({ paymentIntent: { ...payment, status: 'RequiresPaymentMethod', lastPaymentError: null } });
  const current = order();
  const nonAuthenticationAttempt = { ...current.payment.attempts[0], failureCode: null };
  const api = bankApi({ order: jest.fn(async () => ({ ...current, payment: { ...current.payment, attempts: [nonAuthenticationAttempt] } })) });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  expect(await screen.findByRole('alert')).toHaveTextContent(/We could not verify this payment/);
  expect(sdk.confirmPayment).not.toHaveBeenCalled();
  expect(api.completePaymentAction).not.toHaveBeenCalled();
});

const returnURL = 'online-cook-portal://safepay';

function lastReturnListener(): (event: { url: string }) => void {
  return jest.requireMock('expo-linking').addEventListener.mock.calls.at(-1)[1];
}

it('delivers only matching or marker-free bank callbacks to the active SDK operation', async () => {
  sdk.handleURLCallback.mockResolvedValue(true);
  const challenge = deferred<unknown>();
  sdk.handleNextAction.mockReturnValue(challenge.promise);
  const api = bankApi();
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await bank();
  await waitFor(() => expect(sdk.handleNextAction).toHaveBeenCalled());
  const receive = lastReturnListener();
  const matching = `${returnURL}?payment%5Fintent=${payment.id}&payment_intent_client_secret=${action.clientSecret}`;
  const markerFree = `${returnURL}?redirect_status=succeeded`;
  await act(async () => {
    for (const query of [
      'payment_intent=pi_other',
      `setup_intent=${payment.id}`,
      `payment_intent=${payment.id}&setup_intent_client_secret=${setup.clientSecret}`,
      `payment_intent=${payment.id}&payment_intent_client_secret=pi_original_secret_old`,
      `payment_intent=${payment.id}&payment%5Fintent=${payment.id}`,
      `payment_intent_client_secret=${action.clientSecret}&payment_intent_client_secret=${action.clientSecret}`,
      `payment_intent=${payment.id}=unexpected`,
      'payment_intent_client_secret',
      'payment_intent=',
      'payment_intent=%ZZ',
    ]) receive({ url: `${returnURL}?${query}` });
    receive({ url: 'online-cook-portal://other?payment_intent=pi_original' });
    receive({ url: matching });
    receive({ url: markerFree });
  });
  expect(sdk.handleURLCallback.mock.calls).toEqual([[matching], [markerFree]]);
  await act(async () => { challenge.resolve({ paymentIntent: payment }); });
  await waitFor(() => expect(api.completePaymentAction).toHaveBeenCalledWith('o1'));
  await act(async () => { receive({ url: matching }); });
  expect(sdk.handleURLCallback).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(jest.mocked(AsyncStorage.setItem).mock.calls)).not.toContain(action.clientSecret);
});

it('delivers a matching SetupIntent callback and retires its listener when the picker closes', async () => {
  sdk.handleURLCallback.mockResolvedValue(true);
  const sheet = deferred<unknown>();
  sdk.presentPaymentSheet.mockReturnValue(sheet.promise);
  const api = cardApi();
  await render(box(<Picker />, api.client));
  await pick();
  await waitFor(() => expect(sdk.presentPaymentSheet).toHaveBeenCalled());
  const receive = lastReturnListener();
  const matching = `${returnURL}?setup_intent=${setup.setupId}&setup_intent_client_secret=${setup.clientSecret}`;
  await act(async () => {
    receive({ url: `${returnURL}?payment_intent=${payment.id}` });
    receive({ url: matching });
    receive({ url: returnURL });
  });
  expect(sdk.handleURLCallback.mock.calls).toEqual([[matching], [returnURL]]);
  await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
  await act(async () => { receive({ url: matching }); });
  await act(async () => { sheet.resolve({ error: { code: 'Canceled' } }); });
  await act(async () => { receive({ url: returnURL }); });
  expect(sdk.handleURLCallback).toHaveBeenCalledTimes(2);
  expect(api.completePayment).not.toHaveBeenCalled();
});

function failedOrder(attemptNo: number, providerRef = `pi_failed${attemptNo}`): Order {
  const base = order(providerRef, { paymentStatus: 'definite_failure', nextActions: ['retry_payment'] });
  return { ...base, version: attemptNo, payment: { ...base.payment,
    attempts: [{ ...base.payment.attempts[0], attemptNo, status: 'definite_failure', failureCode: 'card_declined' }],
  } };
}

it('keeps retry setup and the selected card across same-attempt polls', async () => {
  jest.useFakeTimers();
  const sheet = deferred<unknown>();
  sdk.presentPaymentSheet.mockReturnValue(sheet.promise);
  const failed = failedOrder(1);
  const read = jest.fn(async () => ({ ...failed, version: 2 })).mockResolvedValueOnce(failed);
  const retryPayment = jest.fn(async () => ({ operationId: 'retry', operationUrl: '/v1/operations/retry', order: failed }));
  const api = cardApi({ order: read, retryPayment });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
  await pick();
  await waitFor(() => expect(sdk.presentPaymentSheet).toHaveBeenCalled());
  await act(async () => { jest.advanceTimersByTime(3500); });
  await act(async () => { sheet.resolve({}); });
  await screen.findByText('Sandbox test card registered');
  await act(async () => { jest.advanceTimersByTime(3500); });
  await fireEvent.press(screen.getByRole('button', { name: 'Retry payment with this card' }));
  expect(read).toHaveBeenCalledTimes(4);
  expect(api.completePayment).toHaveBeenCalledWith(setup.setupId);
  expect(retryPayment).toHaveBeenCalledWith('o1', card);
});

it('clears a selected card when a poll replaces the provider reference and requires a fresh retry choice', async () => {
  jest.useFakeTimers();
  const failed = failedOrder(1);
  const replacement = failedOrder(1, 'pi_replacement');
  const read = jest.fn(async () => replacement).mockResolvedValueOnce(failed);
  const retryPayment = jest.fn(async () => ({ operationId: 'retry', operationUrl: '/v1/operations/retry', order: replacement }));
  const api = cardApi({ order: read, retryPayment });
  await render(box(<OrderDetail orderId="o1" />, api.client));
  await fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
  await pick();
  await screen.findByText('Sandbox test card registered');
  await act(async () => { jest.advanceTimersByTime(3500); });
  expect(screen.queryByRole('button', { name: 'Retry payment with this card' })).toBeNull();
  expect(retryPayment).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Retry payment' }));
  expect(screen.getByRole('button', { name: 'Retry payment with this card' })).toBeDisabled();
  await pick();
  await screen.findByText('Sandbox test card registered');
  await fireEvent.press(screen.getByRole('button', { name: 'Retry payment with this card' }));
  expect(retryPayment.mock.calls).toEqual([['o1', card]]);
});

it('discards a real transport setup response after a poll retires its retry choice', async () => {
  jest.useFakeTimers();
  process.env.EXPO_PUBLIC_API_URL = 'http://127.0.0.1:3000';
  const setupBody = deferred<typeof setup>();
  const json = jest.fn(() => setupBody.promise);
  let reads = 0;
  const fetch = jest.mocked(expoFetch);
  fetch.mockImplementation(async (input) => {
    const path = new URL(String(input)).pathname;
    if (path === '/v1/orders/o1') return response(failedOrder(++reads));
    if (path.endsWith('/setup')) return Object.assign(response(null), { json });
    return response({ paymentMethodRef: card });
  });
  await render(box(<OrderDetail orderId="o1" />, undefined));
  await fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
  await pick();
  await waitFor(() => expect(json).toHaveBeenCalled());
  await act(async () => { jest.advanceTimersByTime(3500); });
  expect(reads).toBe(2);
  expect(screen.queryByRole('button', { name: 'Retry payment with this card' })).toBeNull();
  await act(async () => { setupBody.resolve(setup); });
  expect(sdk.initStripe).not.toHaveBeenCalled();
  expect(fetch.mock.calls.filter(([url]) => /(?:payment-retry|payment-methods\/complete)$/.test(String(url)))).toHaveLength(0);
});
