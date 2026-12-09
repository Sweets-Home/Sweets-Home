import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  fixtureIntent, fixturePreview, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  type Order, type PaymentAction, type PaymentSetup,
} from '@sah/contracts';
import { useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiProvider } from '../lib/api';
import { BasketProvider } from '../lib/cart';
import { LocaleProvider } from '../lib/locale';
import { sandboxStorage } from '../lib/sandbox-backend';
import { OrderPage } from './order';
import { BasketPage, CheckoutResultPage } from './purchase';

const mock = vi.hoisted(() => ({
  api: {} as Record<string, unknown>,
  useRealApi: false,
  store: null as ReturnType<typeof memoryCheckoutStore> | null,
  load: vi.fn(),
  confirmSetup: vi.fn(),
  confirmCardPayment: vi.fn(),
  elements: {},
  stripeOptions: vi.fn(),
}));
vi.mock('../lib/api', async (importOriginal) => {
  const api = await importOriginal<typeof import('../lib/api')>();
  return { ...api, useApi: () => mock.useRealApi ? api.useApi() : mock.api };
});
vi.mock('@sah/contracts/indexeddb', () => ({ indexedDbCheckoutStore: () => mock.store }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@stripe/stripe-js/pure', () => ({ loadStripe: mock.load }));
vi.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children, options }: { children: ReactNode; options: unknown }) => {
    mock.stripeOptions(options);
    return children;
  },
  useElements: () => mock.elements,
  useStripe: () => ({ confirmSetup: mock.confirmSetup }),
  PaymentElement: ({ onReady }: { onReady: () => void }) => {
    useEffect(() => { onReady(); }, [onReady]);
    return <div>Test card fields</div>;
  },
}));

const buyer = { personId: 'buyer-1', grants: [{ role: 'customer' }] };
const market = { id: 'm1', checkoutEnabled: true, currency: 'USD', currencyExponent: 2 };
const cardKey = 'w7:card:buyer-1';
const setup: PaymentSetup = {
  provider: 'stripe', setupId: 'seti_setup1', clientSecret: 'seti_setup1_secret_memoryOnly', customerRef: 'cus_buyer',
};
const bank: PaymentAction = {
  provider: 'stripe', clientSecret: 'pi_order1_secret_memoryOnly', paymentMethodRef: 'pm_original', until: '2026-12-09T11:11:00Z',
};
const stripeSetupIntent = { id: setup.setupId, status: 'succeeded', livemode: false, payment_method: 'pm_new' };
const stripePaymentIntent = { id: 'pi_order1', payment_method: bank.paymentMethodRef, status: 'succeeded', livemode: false };
const quote = fixturePreview();
const [offer] = quote.offers;
const lines = offer.lines.map((line) => ({
  listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId, makerName: 'Maker A',
  title: line.title, unitPriceMinor: line.unitPriceMinor, currency: offer.currency, quantity: line.quantity,
}));

const receipt = fixtureIntent({
  marketId: market.id, sessionId: 'session-1', orders: [{ ...fixtureIntent().orders[0], sellerOrderId: 'order-1', makerId: 'maker-1' }],
});
const order: Order = {
  id: 'order-1', sessionId: 'session-1', status: 'accepted', paymentStatus: 'action_required', cancellationRequested: false,
  cancelReason: null, maker: { id: 'maker-1', publicName: 'Maker A', locality: 'Perry Hall' },
  method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-09T11:05:00Z', responseDeadlineAt: null, retryDeadlineAt: bank.until },
  payment: { attempts: [{ attemptNo: 1, status: 'action_required', failureCode: null, providerRef: 'pi_order1', amountMinor: 2120 }], refunds: [] },
  pickup: null, version: 4, createdAt: '2026-12-09T11:00:00Z', confirmedAt: null,
  completedAt: null, nextActions: ['complete_payment_action'], serverNow: '2026-12-09T11:10:00Z',
};

const client = {
  setupPayment: vi.fn(),
  completePayment: vi.fn(),
  preview: vi.fn(),
  recentIntents: vi.fn(),
  checkout: vi.fn(),
  intents: vi.fn(),
  intent: vi.fn(),
  order: vi.fn(),
  paymentAction: vi.fn(),
  completePaymentAction: vi.fn(),
  retryPayment: vi.fn(),
  dev: { approvePaymentAction: vi.fn() },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'pk_test_unit');
  mock.api = {
    client, person: buyer, market, marketId: market.id, mode: 'real', storage: { scope: 'w7', cardPrefix: 'w7:card:' },
    isSessionCurrent: () => true,
    createPaymentClient: () => ({
      ...client,
      setupFakeCard: async ({ setupId }: PaymentSetup) => (await client.completePayment(setupId)).paymentMethodRef,
    }),
  };
  mock.load.mockResolvedValue({ confirmCardPayment: mock.confirmCardPayment });
  mock.confirmSetup.mockResolvedValue({ setupIntent: stripeSetupIntent });
  mock.confirmCardPayment.mockResolvedValue({ paymentIntent: stripePaymentIntent });
  client.setupPayment.mockResolvedValue(setup);
  client.completePayment.mockResolvedValue({ paymentMethodRef: 'pm_new' });
  client.preview.mockResolvedValue(quote);
  client.recentIntents.mockResolvedValue({ matches: [], since: receipt.createdAt, serverNow: receipt.createdAt });
  client.checkout.mockImplementation(async (body) => fixtureIntent({
    clientIntentId: body.clientIntentId, basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef,
  }));
  client.order.mockResolvedValue(order);
  client.intents.mockResolvedValue({ intents: [receipt], nextCursor: null });
  client.paymentAction.mockResolvedValue(bank);
  client.completePaymentAction.mockResolvedValue({ operationId: 'op_existing' });
});

afterEach(() => {
  mock.useRealApi = false;
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});

async function seedBasket() {
  mock.store = memoryCheckoutStore();
  const cart = await getOrCreateCart(mock.store, buyer.personId, market.id);
  await replaceCartLines(mock.store, buyer.personId, cart, lines);
}

async function showBasket(locale: 'en' | 'ar' = 'en') {
  await seedBasket();
  return render(<LocaleProvider locale={locale}><BasketProvider><BasketPage /></BasketProvider></LocaleProvider>);
}

async function startSetup() {
  const add = await screen.findByRole<HTMLButtonElement>('button', { name: 'Set up a test card' });
  await waitFor(() => expect(add.disabled).toBe(false));
  fireEvent.click(add);
  const save = await screen.findByRole<HTMLButtonElement>('button', { name: 'Save test card' });
  await waitFor(() => expect(save.disabled).toBe(false));
  return save;
}

function viewOrder() {
  return <LocaleProvider locale="en"><OrderPage id={order.id} /></LocaleProvider>;
}

async function startBank() {
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm with bank' }));
  return screen.findByRole('button', { name: 'Continue to bank' });
}

it('collects a Stripe test card, then binds fresh review to the server-verified replacement', async () => {
  sessionStorage.setItem(cardKey, 'pm_previous');
  const reply = deferred<{ paymentMethodRef: string }>();
  mock.confirmSetup.mockResolvedValue({ setupIntent: { ...stripeSetupIntent, payment_method: 'pm_serverReplacement' } });
  client.completePayment.mockReturnValue(reply.promise);
  await showBasket();
  const save = await startSetup();
  expect(mock.stripeOptions).toHaveBeenCalledWith(expect.objectContaining({ clientSecret: setup.clientSecret, locale: 'en' }));
  fireEvent.click(save);
  await waitFor(() => expect(client.completePayment).toHaveBeenCalledWith(setup.setupId));
  expect(mock.confirmSetup).toHaveBeenCalledWith({ elements: mock.elements, redirect: 'if_required' });
  expect((screen.getByRole('button', { name: 'Review' }) as HTMLButtonElement).disabled).toBe(true);
  expect(sessionStorage.getItem(cardKey)).toBeNull();
  await act(async () => reply.resolve({ paymentMethodRef: 'pm_serverReplacement' }));
  expect(sessionStorage.getItem(cardKey)).toBe('pm_serverReplacement');
  expect(screen.queryByText(/pm_previous/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Review' }));
  const review = await screen.findByRole('region', { name: 'Review your request' });
  expect(within(review).getByText(/pm_serverReplacement/)).toBeTruthy();
  expect(client.checkout).not.toHaveBeenCalled();
  expect(await mock.store!.transaction(buyer.personId, (tx) => tx.getPending())).toBeNull();
  fireEvent.click(within(review).getByRole('button', { name: 'Place request' }));
  await waitFor(() => expect(client.checkout).toHaveBeenCalledTimes(1));
  const [request] = client.checkout.mock.calls[0];
  expect(request.paymentMethodRef).toBe('pm_serverReplacement');
  expect(JSON.stringify({ request, ...sessionStorage, ...localStorage, html: document.body.innerHTML, url: location.href }))
    .not.toContain(setup.clientSecret);
});

it('retains real sandbox fake setup without loading Stripe or requiring a publishable key', async () => {
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', '');
  client.setupPayment.mockResolvedValue({ ...setup, provider: 'fake', setupId: 'seti_fake1' });
  client.completePayment.mockResolvedValue({ paymentMethodRef: 'pm_fake_visa' });
  await showBasket();
  fireEvent.click(await screen.findByRole('button', { name: 'Set up a test card' }));
  await waitFor(() => expect(sessionStorage.getItem(cardKey)).toBe('pm_fake_visa'));
  expect(client.completePayment).toHaveBeenCalledWith('seti_fake1');
  expect(mock.load).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review' }).disabled).toBe(false));
});

it('blocks new review for a previously selected Stripe card when the test key has been removed', async () => {
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', '');
  sessionStorage.setItem(cardKey, 'pm_previous_stripe');
  await showBasket();
  expect((await screen.findByRole('alert')).textContent).toMatch(/valid test publishable key/i);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review' }).disabled).toBe(true);
  expect(client.preview).not.toHaveBeenCalled();
  expect(client.checkout).not.toHaveBeenCalled();
});

it('blocks fresh assent on a rejected Stripe receipt when the test key has been removed', async () => {
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', '');
  mock.store = memoryCheckoutStore();
  const rejected = fixtureIntent({
    paymentMethodRef: 'pm_previous_stripe',
    rejected: [{ makerId: offer.makerId, code: 'offer_changed', offer }],
  });
  client.intent.mockResolvedValue(rejected);
  render(<LocaleProvider locale="en"><BasketProvider><CheckoutResultPage intent={rejected.clientIntentId} /></BasketProvider></LocaleProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Review updated offer' }));
  expect((await screen.findByRole('alert')).textContent).toMatch(/valid test publishable key/i);
  expect(client.preview).not.toHaveBeenCalled();
  expect(client.checkout).not.toHaveBeenCalled();
});

it('accepts a valid Stripe reference with additional underscores', async () => {
  const setupId = 'seti_setup_v2';
  const method = 'pm_setup_v2';
  client.setupPayment.mockResolvedValue({ ...setup, setupId, clientSecret: setupId + '_secret_memoryOnly' });
  client.completePayment.mockResolvedValue({ paymentMethodRef: method });
  mock.confirmSetup.mockResolvedValue({ setupIntent: { ...stripeSetupIntent, id: setupId, payment_method: method } });
  await showBasket();
  fireEvent.click(await startSetup());
  await waitFor(() => expect(sessionStorage.getItem(cardKey)).toBe(method));
});

it.each([
  ['', 'en', 'Set up a test card', 'Stripe test payments are unavailable. A valid test publishable key is required.'],
  ['pk_live_invalid', 'ar', 'إعداد بطاقة اختبار', 'مدفوعات Stripe التجريبية غير متاحة. يلزم مفتاح نشر تجريبي صالح.'],
] as const)('fails closed and announces invalid key %s in %s', async (key, locale, label, message) => {
  vi.stubEnv('NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', key);
  await showBasket(locale);
  fireEvent.click(await screen.findByRole('button', { name: label }));
  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(mock.load).not.toHaveBeenCalled();
  expect(client.completePayment).not.toHaveBeenCalled();
  expect(screen.queryByRole('combobox')).toBeNull();
});

it('announces a Stripe setup error without exposing raw SDK data or keeping the previous card', async () => {
  sessionStorage.setItem(cardKey, 'pm_previous');
  mock.confirmSetup.mockResolvedValue({ error: { type: 'card_error', message: setup.clientSecret } });
  await showBasket();
  fireEvent.click(await startSetup());
  expect((await screen.findByRole('alert')).textContent).toMatch(/could not save this test card/i);
  expect(client.completePayment).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(cardKey)).toBeNull();
  expect(document.body.textContent).not.toContain(setup.clientSecret);
});

it('rejects a readback referencing a different saved card', async () => {
  client.completePayment.mockResolvedValue({ paymentMethodRef: 'pm_other' });
  await showBasket();
  fireEvent.click(await startSetup());
  await screen.findByRole('alert');
  expect(client.completePayment).toHaveBeenCalledWith(setup.setupId);
  expect(sessionStorage.getItem(cardKey)).toBeNull();
  expect((screen.getByRole<HTMLButtonElement>('button', { name: 'Review' })).disabled).toBe(true);
});

it('lets the buyer correct a validation error in the same Stripe form', async () => {
  mock.confirmSetup.mockResolvedValueOnce({ error: { type: 'validation_error', message: setup.clientSecret } });
  await showBasket();
  const save = await startSetup();
  fireEvent.click(save);
  expect((await screen.findByRole('alert')).textContent).toMatch(/check the card details/i);
  expect(client.completePayment).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(sessionStorage.getItem(cardKey)).toBe('pm_new'));
});

it.each(['cancel', 'unmount', 'signout', 'buyer', 'backend', 'market'] as const)
('drops an in-flight SDK result on %s before issuing completion', async (exit) => {
  const result = deferred<unknown>();
  mock.confirmSetup.mockReturnValue(result.promise);
  let current = true;
  mock.api.isSessionCurrent = () => current;
  const view = await showBasket();
  fireEvent.click(await startSetup());
  await waitFor(() => expect(mock.confirmSetup).toHaveBeenCalled());
  if (exit === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'Cancel card setup' }));
  if (exit === 'unmount') view.unmount();
  if (exit === 'signout') current = false; // Retire the old session before React renders sign-out.
  if (exit === 'buyer' || exit === 'backend' || exit === 'market') {
    if (exit === 'buyer') mock.api.person = { ...buyer, personId: 'buyer-2' };
    if (exit === 'backend') mock.api.client = { ...client };
    if (exit === 'market') mock.api.marketId = 'm2';
    view.rerender(<LocaleProvider locale="en"><BasketProvider><BasketPage /></BasketProvider></LocaleProvider>);
  }
  await act(async () => result.resolve({ setupIntent: stripeSetupIntent }));
  expect(client.completePayment).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(cardKey)).toBeNull();
});

it('drops a server-completed method when its setup was canceled during readback', async () => {
  const response = deferred<{ paymentMethodRef: string }>();
  client.completePayment.mockReturnValue(response.promise);
  await showBasket();
  fireEvent.click(await startSetup());
  await waitFor(() => expect(client.completePayment).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: 'Cancel card setup' }));
  await act(async () => response.resolve({ paymentMethodRef: 'pm_stale' }));
  expect(sessionStorage.getItem(cardKey)).toBeNull();
  expect(screen.queryByText(/pm_stale/)).toBeNull();
});

it('makes a deliberate order retry with the newly verified method only', async () => {
  client.order.mockResolvedValue({ ...order, paymentStatus: 'definite_failure', nextActions: ['retry_payment'] });
  render(viewOrder());
  fireEvent.click(await screen.findByRole('button', { name: 'Retry payment' }));
  const region = screen.getByRole('region', { name: 'Retry payment' });
  const retry = within(region).getByRole('button', { name: 'Retry payment' });
  expect((retry as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(await startSetup());
  await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false));
  expect(client.retryPayment).not.toHaveBeenCalled();
  fireEvent.click(retry);
  await waitFor(() => expect(client.retryPayment).toHaveBeenCalledWith(order.id, 'pm_new'));
  expect(client.retryPayment).toHaveBeenCalledTimes(1);
  expect(client.completePaymentAction).not.toHaveBeenCalled();
});

it('authenticates the original PaymentIntent with its original saved method, then reads server state', async () => {
  render(viewOrder());
  const verify = await startBank();
  expect(client.paymentAction).not.toHaveBeenCalled();
  client.order.mockResolvedValue({ ...order, status: 'confirmed', paymentStatus: 'succeeded', nextActions: [] });
  fireEvent.click(verify);
  await waitFor(() => expect(client.completePaymentAction).toHaveBeenCalledWith(order.id));
  expect(mock.confirmCardPayment).toHaveBeenCalledExactlyOnceWith(bank.clientSecret, { payment_method: bank.paymentMethodRef });
  await screen.findByRole('heading', { name: 'Confirmed' });
  expect(client.retryPayment).not.toHaveBeenCalled();
  expect(client.dev.approvePaymentAction).not.toHaveBeenCalled();
  expect(JSON.stringify({ ...sessionStorage, ...localStorage, html: document.body.innerHTML, url: location.href })).not.toContain(bank.clientSecret);
});

it.each([
  ['expired', { ...bank, until: order.serverNow }],
  ['non-Stripe', { ...bank, provider: 'fake' }],
  ['different intent', { ...bank, clientSecret: 'pi_other_secret_memoryOnly' }],
] as const)('pauses bank verification for a %s action', async (_label, action) => {
  client.paymentAction.mockResolvedValue(action);
  render(viewOrder());
  fireEvent.click(await startBank());
  await screen.findByRole('alert');
  expect(mock.confirmCardPayment).not.toHaveBeenCalled();
  expect(client.completePaymentAction).not.toHaveBeenCalled();
  expect(client.dev.approvePaymentAction).not.toHaveBeenCalled();
});

it.each([
  ['different intent', { paymentIntent: { ...stripePaymentIntent, id: 'pi_other' } }],
  ['different card', { paymentIntent: { ...stripePaymentIntent, payment_method: 'pm_other' } }],
  ['live intent', { paymentIntent: { ...stripePaymentIntent, livemode: true } }],
  ['SDK error', { error: { type: 'api_error', message: bank.clientSecret } }],
  ['canceled challenge', { error: { code: 'payment_intent_authentication_failure',
    payment_intent: { ...stripePaymentIntent, status: 'requires_action' } } }],
])('does not signal server completion on %s', async (_label, result) => {
  mock.confirmCardPayment.mockResolvedValue(result);
  render(viewOrder());
  fireEvent.click(await startBank());
  await screen.findByRole('alert');
  expect(client.completePaymentAction).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain(bank.clientSecret);
});

it('asks the server to read back a definite same-intent authentication failure', async () => {
  mock.confirmCardPayment.mockResolvedValue({ error: {
    code: 'payment_intent_authentication_failure',
    payment_intent: { ...stripePaymentIntent, payment_method: null, status: 'requires_payment_method' },
  } });
  render(viewOrder());
  fireEvent.click(await startBank());
  await waitFor(() => expect(client.completePaymentAction).toHaveBeenCalledWith(order.id));
  expect(client.retryPayment).not.toHaveBeenCalled();
});

it.each(['close', 'signout', 'unmount', 'expire'] as const)('never nudges verification after %s during the bank challenge', async (exit) => {
  const result = deferred<unknown>();
  mock.confirmCardPayment.mockReturnValue(result.promise);
  let current = true;
  mock.api.isSessionCurrent = () => current;
  const view = render(viewOrder());
  fireEvent.click(await startBank());
  await waitFor(() => expect(mock.confirmCardPayment).toHaveBeenCalled());
  if (exit === 'close') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  if (exit === 'signout') current = false;
  if (exit === 'unmount') view.unmount();
  if (exit === 'expire') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
  await act(async () => result.resolve({ paymentIntent: stripePaymentIntent }));
  expect(client.completePaymentAction).not.toHaveBeenCalled();
  expect(client.retryPayment).not.toHaveBeenCalled();
});

it.each(['missing original reference', 'older actionable attempt'] as const)(
  'refuses to start a bank verification with %s', async (condition) => {
    const original = order.payment.attempts[0];
    const attempts = condition === 'missing original reference'
      ? [{ ...original, providerRef: null }]
      : [original, { ...original, attemptNo: 2, status: 'processing', providerRef: 'pi_newer' }];
    if (condition === 'missing original reference') {
      client.paymentAction.mockResolvedValue({ ...bank, clientSecret: 'pi_substitute_secret_memoryOnly' });
      mock.confirmCardPayment.mockResolvedValue({ paymentIntent: { ...stripePaymentIntent, id: 'pi_substitute' } });
    }
    client.order.mockResolvedValue({ ...order, payment: { attempts, refunds: [] } });
    render(viewOrder());
    const verify = await startBank();
    await act(async () => { fireEvent.click(verify); });
    expect(client.paymentAction).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/bank verification is no longer available/i);
    expect(mock.confirmCardPayment).not.toHaveBeenCalled();
    expect(client.completePaymentAction).not.toHaveBeenCalled();
  },
);

it('drops a pending bank verification when polling replaces the reference on the same attempt', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const loader = deferred<{ confirmCardPayment: typeof mock.confirmCardPayment }>();
  mock.load.mockReturnValue(loader.promise);
  render(viewOrder());
  const verify = await startBank();
  await act(async () => { fireEvent.click(verify); });
  expect(mock.load).toHaveBeenCalledOnce();
  client.order.mockResolvedValue({
    ...order,
    payment: { attempts: [{ ...order.payment.attempts[0], providerRef: 'pi_replacement' }], refunds: [] },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
  expect(client.order).toHaveBeenCalledTimes(2);
  await act(async () => loader.resolve({ confirmCardPayment: mock.confirmCardPayment }));
  expect(mock.confirmCardPayment).not.toHaveBeenCalled();
  expect(client.completePaymentAction).not.toHaveBeenCalled();
});

it.each(['order membership delay', 'device clock rollback'] as const)(
  'honors the original bank deadline through %s', async (condition) => {
    const membership = deferred<{ intents: typeof receipt[]; nextCursor: null }>();
    const loader = deferred<{ confirmCardPayment: typeof mock.confirmCardPayment }>();
    const wallStart = 2_000_000_000_000;
    let elapsed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => wallStart + (condition === 'device clock rollback' ? -elapsed : elapsed));
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    client.order.mockResolvedValue({ ...order, serverNow: '2026-12-09T11:10:57Z' });
    client.intents.mockReturnValue(membership.promise);
    client.paymentAction.mockResolvedValue({ ...bank, until: '2026-12-09T11:12:00Z' });
    mock.load.mockReturnValue(loader.promise);

    render(viewOrder());
    await waitFor(() => expect(client.intents).toHaveBeenCalled());
    elapsed = 2_000;
    await act(async () => membership.resolve({ intents: [receipt], nextCursor: null }));
    fireEvent.click(await startBank());
    await waitFor(() => expect(mock.load).toHaveBeenCalledOnce());
    elapsed = 3_100;
    await act(async () => loader.resolve({ confirmCardPayment: mock.confirmCardPayment }));
    expect(mock.confirmCardPayment).not.toHaveBeenCalled();
    expect(client.completePaymentAction).not.toHaveBeenCalled();
    expect((await screen.findByRole('alert')).textContent).toMatch(/bank verification is no longer available/i);
  },
);

async function showRealPaymentPage(page: 'order' | 'basket', {
  setupProvider = 'stripe', serverNow = order.serverNow, bankCompletion,
}: {
  setupProvider?: PaymentSetup['provider'];
  serverNow?: string;
  bankCompletion?: Promise<Response>;
} = {}) {
  const backend = { kind: 'real', origin: 'http://127.0.0.1:3100', marketId: market.id } as const;
  const health = { status: 'ok', environment: 'test', build: 'test' };
  const completionHealth = deferred<Response>();
  const healthStarted = deferred<void>();
  const setupCompletePath = '/v1/payment-methods/complete';
  const bankCompletePath = `/v1/orders/${order.id}/payment-action/complete`;
  let holdHealth = false;
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    switch (new URL(String(input)).pathname) {
      case '/health':
        if (holdHealth) {
          healthStarted.resolve();
          return completionHealth.promise;
        }
        return Response.json(health);
      case '/v1/me': return Response.json({
        ...buyer, displayName: 'Test buyer', preferredLanguage: 'en',
        grants: [{ role: 'customer', marketId: market.id, expiresAt: null }],
      });
      case '/v1/makers/me': return Response.json({ error: { code: 'maker_not_found' } }, { status: 404 });
      case `/v1/markets/${market.id}`: return Response.json({
        ...market, code: 'TEST', name: 'Test market', timezone: 'UTC', languages: ['en', 'ar'],
      });
      case `/v1/orders/${order.id}`: return Response.json({ ...order, serverNow });
      case '/v1/checkout-intents': return Response.json({ intents: [receipt], nextCursor: null, serverNow });
      case `/v1/orders/${order.id}/payment-action`:
        holdHealth = true;
        return Response.json(bank);
      case '/v1/payment-methods/setup':
        holdHealth = setupProvider === 'fake';
        return Response.json({ ...setup, provider: setupProvider });
      case setupCompletePath: return Response.json({ paymentMethodRef: setupProvider === 'fake' ? 'pm_fake_visa' : 'pm_new' });
      case bankCompletePath: return bankCompletion ?? Response.json({ operationId: 'op_existing' });
      default: return Response.json({ error: { code: 'not_found' } }, { status: 404 });
    }
  });
  vi.stubGlobal('fetch', fetchImpl);
  const { sessionKey } = sandboxStorage(backend);
  sessionStorage.setItem(sessionKey, JSON.stringify({ personId: buyer.personId, token: 'synthetic-session' }));
  if (page === 'basket') await seedBasket();
  mock.useRealApi = true;
  render(<ApiProvider backend={backend}><LocaleProvider locale="en">
    {page === 'order' ? <OrderPage id={order.id} /> : <BasketProvider><BasketPage /></BasketProvider>}
  </LocaleProvider></ApiProvider>);

  return {
    setupCompletePath, bankCompletePath, sessionKey, healthStarted: healthStarted.promise,
    holdNextHealth: () => { holdHealth = true; },
    releaseHealth: () => {
      holdHealth = false;
      completionHealth.resolve(Response.json(health));
    },
    requests: () => fetchImpl.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      auth: new Headers(init?.headers).get('authorization'),
      method: init?.method,
    })),
  };
}

it.each(['stripe', 'fake'] as const)('never sends %s setup completion after Cancel during real health preflight', async (setupProvider) => {
  const transport = await showRealPaymentPage('basket', { setupProvider });
  if (setupProvider === 'stripe') {
    const save = await startSetup();
    transport.holdNextHealth();
    fireEvent.click(save);
  } else {
    const add = await screen.findByRole<HTMLButtonElement>('button', { name: 'Set up a test card' });
    await waitFor(() => expect(add.disabled).toBe(false));
    fireEvent.click(add);
  }
  await transport.healthStarted;
  expect(transport.requests().at(-1)).toMatchObject({ path: '/health', auth: null });
  fireEvent.click(screen.getByRole('button', { name: 'Cancel card setup' }));
  await act(async () => transport.releaseHealth());
  expect(transport.requests().map(({ path }) => path)).not.toContain(transport.setupCompletePath);
});

it.each(['close', 'expiry', 'active'] as const)(
  'checks %s bank verification at the real completion dispatch boundary', async (condition) => {
    const wallStart = 2_000_000_000_000;
    let elapsed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => wallStart + elapsed);
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const transport = await showRealPaymentPage('order', { serverNow: '2026-12-09T11:10:57Z' });
    fireEvent.click(await startBank());
    await transport.healthStarted;
    expect(transport.requests().at(-1)).toMatchObject({ path: '/health', auth: null });
    expect(mock.confirmCardPayment).toHaveBeenCalledOnce();
    if (condition === 'close') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    if (condition === 'expiry') elapsed = 3_100;

    await act(async () => transport.releaseHealth());
    expect(transport.requests().filter(({ path }) => path === transport.bankCompletePath)).toEqual(
      condition === 'active' ? [{ path: transport.bankCompletePath, auth: 'Bearer synthetic-session', method: 'POST' }] : [],
    );
    if (condition === 'expiry') {
      expect((await screen.findByRole('alert')).textContent).toMatch(/bank verification is no longer available/i);
    }
  },
);

it('retires the session on an already dispatched bank completion denial after Close', async () => {
  const denial = deferred<Response>();
  const transport = await showRealPaymentPage('order', { bankCompletion: denial.promise });
  fireEvent.click(await startBank());
  await transport.healthStarted;
  await act(async () => transport.releaseHealth());
  expect(transport.requests().some(({ path }) => path === transport.bankCompletePath)).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(sessionStorage.getItem(transport.sessionKey)).not.toBeNull();
  await act(async () => denial.resolve(Response.json({ error: { code: 'missing_grant' } }, { status: 403 })));
  expect(sessionStorage.getItem(transport.sessionKey)).toBeNull();
});
