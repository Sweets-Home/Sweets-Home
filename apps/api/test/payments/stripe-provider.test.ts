import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';
import { InvalidSignatureError, ProviderReplayUnavailableError, ProviderUnavailableError, type PaymentActionRead, type RefundDispatchGuard } from '../../src/modules/payments/provider';
import { StripePaymentProvider } from '../../src/modules/payments/stripe-provider';

const account = 'acct_fixture';
const customer = 'cus_fixture';
const setupId = 'seti_fixture';
const card = 'pm_fixture';
const paymentId = 'pi_fixture';
const chargeId = 'ch_fixture';
const refundId = 're_fixture';
const signingSecret = 'whsec_fixture';
const scope = { account, environment: 'test' } as const;
const chargeRequest = {
  operationKey: 'payment.create:attempt-one', amountMinor: 2120, currency: 'USD',
  customerRef: customer, paymentMethodRef: card,
  metadata: { attempt_id: 'attempt-one', seller_order_id: 'order-one', operation_id: 'operation-one' },
};
const refundRequest = {
  remedyKey: 'maker_cancel:order-one', operationKey: 'refund.send:refund-one',
  refundAttemptId: 'refund-one', chargeObjectId: paymentId, amountMinor: 1200, currency: 'USD',
};
const chargeMetadata = { ...chargeRequest.metadata, operation_key: chargeRequest.operationKey };
const allowRefund = { assertCanDispatch: async () => {} };
const refundMetadata = {
  remedy_key: refundRequest.remedyKey, operation_key: refundRequest.operationKey, refund_attempt_id: refundRequest.refundAttemptId,
};
const bankActionRead: PaymentActionRead = {
  kind: 'buyer_payment_action', provider: 'stripe', ...scope, providerObjectId: paymentId,
  attemptId: chargeRequest.metadata.attempt_id, sellerOrderId: chargeRequest.metadata.seller_order_id,
  operationId: chargeRequest.metadata.operation_id, operationKey: chargeRequest.operationKey,
  customerRef: customer, paymentMethodRef: card, amountMinor: 2120, currency: 'USD', recordedAuthentication: true,
};

function balance(overrides: Record<string, unknown> = {}) {
  return { id: 'txn_capture', object: 'balance_transaction', type: 'charge', amount: 2120, fee: 91,
    net: 2029, currency: 'usd', created: 1_800_000_001, source: chargeId, ...overrides };
}

function charge(overrides: Record<string, unknown> = {}) {
  return { object: 'charge', id: chargeId, livemode: false, payment_intent: paymentId, paid: true, captured: true,
    amount: 2120, amount_captured: 2120, currency: 'usd', balance_transaction: balance(), ...overrides };
}

function payment(overrides: Record<string, unknown> = {}) {
  return { object: 'payment_intent', id: paymentId, livemode: false, status: 'succeeded', amount: 2120,
    amount_received: 2120, currency: 'usd', customer, payment_method: card, metadata: chargeMetadata,
    latest_charge: charge(), last_payment_error: null, client_secret: `${paymentId}_secret_fixture`, ...overrides };
}

function unclearBankAction(overrides: Record<string, unknown> = {}) {
  return payment({ status: 'requires_payment_method', amount_received: 0, payment_method: null,
    latest_charge: null, last_payment_error: null, ...overrides });
}

function method(overrides: Record<string, unknown> = {}) {
  return { object: 'payment_method', id: card, livemode: false, customer, type: 'card', card: { last4: '4242' }, ...overrides };
}

function setup(overrides: Record<string, unknown> = {}) {
  return { object: 'setup_intent', id: setupId, livemode: false, customer, usage: 'off_session',
    status: 'requires_payment_method', client_secret: `${setupId}_secret_fixture`, payment_method: null,
    payment_method_types: ['card'], ...overrides };
}

function refund(overrides: Record<string, unknown> = {}) {
  return { object: 'refund', id: refundId, status: 'succeeded', amount: 1200, currency: 'usd',
    payment_intent: payment(), charge: chargeId,
    metadata: refundMetadata, ...overrides };
}

function page(data: unknown[], has_more = false) {
  return { object: 'list', data, has_more };
}

function json(value: unknown, status = 200, headers?: Record<string, string>) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function apiError(status: number, type: string, extra: Record<string, unknown> = {}) {
  return json({ error: { type, message: 'provider-message-must-not-escape', ...extra } }, status);
}

async function offline() {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
    throw new Error('No offline fixture matched this request');
  });
  fetch.mockResolvedValueOnce(json({ id: account, object: 'account' }));
  const provider = await StripePaymentProvider.create('sk_test_fixture', signingSecret, Stripe.createFetchHttpClient(fetch));
  const requests = () => fetch.mock.calls.map(([input, init]) => ({
    url: new URL(String(input)), method: init?.method, headers: new Headers(init?.headers),
    params: new URLSearchParams(String(init?.body ?? '')),
  }));
  return { provider, fetch, requests };
}

function signed(type: string, object: Record<string, unknown>, overrides: Record<string, unknown> = {}, timestamp?: number) {
  const payload = JSON.stringify({ id: 'evt_fixture', object: 'event', type, livemode: false,
    data: { object }, ...overrides });
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret, timestamp });
  return { raw: Buffer.from(payload), header: { 'stripe-signature': signature } };
}

describe('Stripe sandbox setup', () => {
  it('pins the proof API version, creates a Customer only when absent, and limits setup to off-session cards', async () => {
    const { provider, fetch, requests } = await offline();
    fetch.mockResolvedValueOnce(json({ object: 'customer', id: customer, livemode: false }))
      .mockResolvedValueOnce(json(setup()))
      .mockResolvedValueOnce(json(setup()));
    const expected = { customerRef: customer, setupId, clientSecret: `${setupId}_secret_fixture` };
    await expect(provider.createPaymentSetup(null, 'buyer@example.test')).resolves.toEqual(expected);
    await expect(provider.createPaymentSetup(customer, 'buyer@example.test')).resolves.toEqual(expected);
    const calls = requests();
    expect(calls.map(({ url }) => url.pathname)).toEqual(['/v1/account', '/v1/customers', '/v1/setup_intents', '/v1/setup_intents']);
    expect(calls.every(({ headers }) => headers.get('stripe-version') === '2026-11-18.endive')).toBe(true);
    expect(calls[1].params.get('email')).toBe('buyer@example.test');
    expect(Object.fromEntries(calls[2].params)).toEqual({ customer, usage: 'off_session', 'allowed_payment_method_types[0]': 'card' });
  });

  it('refuses non-test keys before any request and rejects a mismatched account response', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = Stripe.createFetchHttpClient(fetch);
    await expect(StripePaymentProvider.create('sk_live_fixture', signingSecret, client)).rejects.toThrow(/test-mode/);
    await expect(StripePaymentProvider.create('sk_test_fixture', '', client)).rejects.toThrow(/webhook/);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(json({ id: account, object: 'account' }, 200, { 'stripe-account': 'acct_other' }));
    await expect(StripePaymentProvider.create('sk_test_fixture', signingSecret, client)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('returns only a succeeded, attached card for the original customer and setup', async () => {
    const { provider, fetch, requests } = await offline();
    fetch.mockResolvedValueOnce(json(setup({ status: 'succeeded', payment_method: method() })));
    await expect(provider.completePaymentSetup(setupId, customer)).resolves.toEqual({ paymentMethodRef: card });
    expect(requests()[1].url.pathname).toBe(`/v1/setup_intents/${setupId}`);
    expect(requests()[1].url.searchParams.get('expand[]')).toBe('payment_method');
  });

  it('withholds a setup secret when Stripe returns an unexpected method or secret identity', async () => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(setup({ payment_method_types: ['card', 'link'] })))
      .mockResolvedValueOnce(json(setup({ client_secret: 'seti_other_secret_fixture' })));
    for (let index = 0; index < 2; ++index) {
      await expect(provider.createPaymentSetup(customer, 'buyer@example.test')).rejects.toBeInstanceOf(ProviderUnavailableError);
    }
  });

  it.each([
    [setup({ customer: 'cus_other' }), 'setup_not_owned'],
    [setup(), 'payment_setup_incomplete'],
    [setup({ status: 'succeeded', payment_method: method({ customer: 'cus_other' }) }), 'setup_not_owned'],
    [setup({ status: 'succeeded', payment_method: method({ type: 'link', card: null }) }), 'payment_setup_incomplete'],
    [setup({ status: 'succeeded', payment_method: method({ livemode: true }) }), 'Stripe response'],
    [setup({ id: 'seti_other', status: 'succeeded', payment_method: method() }), 'Stripe response'],
  ])('rejects unowned, incomplete, non-card or out-of-scope setup responses', async (body, message) => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(body));
    await expect(provider.completePaymentSetup(setupId, customer)).rejects.toThrow(message);
  });
});

describe('Stripe charge identity and recovery', () => {
  it('uses recorded authentication proof only for a scoped buyer read of the same original intent', async () => {
    const { provider, fetch, requests } = await offline();
    fetch.mockResolvedValueOnce(json(unclearBankAction())).mockResolvedValueOnce(json(unclearBankAction()));
    await expect(provider.retrievePayment(paymentId)).resolves.toMatchObject({ status: 'processing', clientSecret: null });
    await expect(provider.retrievePayment(paymentId, bankActionRead)).resolves.toMatchObject({ status: 'requires_action',
      objectId: paymentId, clientSecret: `${paymentId}_secret_fixture`, failureCode: 'authentication_required' });
    expect(requests().map(({ method }) => method)).toEqual(['GET', 'GET', 'GET']);
  });

  it('cannot infer action from a nullable error without recorded authentication evidence', async () => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(unclearBankAction()));
    await expect(provider.retrievePayment(paymentId, { ...bankActionRead, recordedAuthentication: false })).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('rejects a foreign action-read scope before initiating a provider call', async () => {
    const { provider, fetch } = await offline();
    await expect(provider.retrievePayment(paymentId, { ...bankActionRead, account: 'acct_other' })).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['foreign intent', { id: 'pi_other' }], ['live intent', { livemode: true }], ['foreign buyer', { customer: 'cus_other' }],
    ['different card', { payment_method: 'pm_other' }], ['different amount', { amount: 1200 }], ['different currency', { currency: 'eur' }],
    ['foreign attempt', { metadata: { ...chargeMetadata, attempt_id: 'other' } }],
    ['foreign operation', { metadata: { ...chargeMetadata, operation_id: 'other' } }],
    ['foreign operation key', { metadata: { ...chargeMetadata, operation_key: 'other' } }],
    ['foreign order', { metadata: { ...chargeMetadata, seller_order_id: 'other' } }],
    ['fresh card decline', { last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' } }],
    ['contradictory authentication', { last_payment_error: { code: 'authentication_required', decline_code: 'insufficient_funds' } }],
    ['foreign declined card', { last_payment_error: { code: 'authentication_required', payment_method: 'pm_other' } }],
    ['missing card on an explicit action', { status: 'requires_action' }], ['terminal cancellation', { status: 'canceled' }],
    ['terminal capture', { status: 'succeeded', amount_received: 2120, latest_charge: charge() }],
    ['provider processing', { status: 'processing' }], ['foreign secret', { client_secret: 'pi_other_secret_fixture' }],
  ])('withholds the bank action when the provider returns %s', async (_label, overrides) => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(unclearBankAction(overrides)));
    await expect(provider.retrievePayment(paymentId, bankActionRead)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('sends the same economic request on original-key replay and retrieves without creating', async () => {
    const { provider, fetch, requests } = await offline();
    for (let index = 0; index < 4; ++index) fetch.mockResolvedValueOnce(json(payment()));
    const result = await provider.createCharge(chargeRequest);
    expect(result).toEqual({ ...scope, objectId: paymentId, operationKey: chargeRequest.operationKey,
      status: 'succeeded', amountMinor: 2120, currency: 'USD', feeMinor: 91, failureCode: null, clientSecret: null });
    await expect(provider.replayCreate(chargeRequest, chargeRequest.operationKey)).resolves.toEqual(result);
    await expect(provider.retrievePayment(paymentId)).resolves.toEqual(result);
    await expect(provider.retrieveCharge(paymentId)).resolves.toEqual(result);
    const [, create, replay, lookup, alias] = requests();
    expect(create.method).toBe('POST');
    expect(create.url.pathname).toBe('/v1/payment_intents');
    expect(create.headers.get('idempotency-key')).toBe(chargeRequest.operationKey);
    expect(replay.headers.get('idempotency-key')).toBe(chargeRequest.operationKey);
    expect(replay.params.toString()).toBe(create.params.toString());
    expect(Object.fromEntries(create.params)).toMatchObject({
      amount: '2120', currency: 'usd', customer, payment_method: card, confirm: 'true', off_session: 'true',
      capture_method: 'automatic', 'allowed_payment_method_types[0]': 'card',
      'metadata[operation_key]': chargeRequest.operationKey, 'metadata[attempt_id]': chargeRequest.metadata.attempt_id,
      'metadata[seller_order_id]': chargeRequest.metadata.seller_order_id, 'metadata[operation_id]': chargeRequest.metadata.operation_id,
      'expand[0]': 'latest_charge.balance_transaction',
    });
    for (const call of [lookup, alias]) {
      expect(call.method).toBe('GET');
      expect(call.url.pathname).toBe(`/v1/payment_intents/${paymentId}`);
      expect(call.url.searchParams.get('expand[]')).toBe('latest_charge.balance_transaction');
    }
    expect(provider.createReplayWindowMs).toBeGreaterThan(0);
    expect(provider.createReplayWindowMs).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('rejects replay identity mismatches without dispatching and surfaces provider idempotency conflict as unsafe', async () => {
    const { provider, fetch } = await offline();
    await expect(provider.replayCreate(chargeRequest, 'different')).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(apiError(400, 'idempotency_error'));
    await expect(provider.replayCreate(chargeRequest, chargeRequest.operationKey)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('distinguishes local preflight rejection from an unknown connection error', async () => {
    const { provider, fetch } = await offline();
    await expect(provider.createCharge({ ...chargeRequest, paymentMethodRef: 'pm_fixture?other=true' }))
      .rejects.toMatchObject({ dispatch: 'not_dispatched' });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockRejectedValueOnce(new Error('transport-message-must-not-escape'));
    await expect(provider.createCharge(chargeRequest)).rejects.toMatchObject({ dispatch: 'unknown', message: 'Stripe charge outcome unavailable' });
  });

  it.each([
    payment({ livemode: true }), payment({ amount_received: 1200 }), payment({ customer: 'cus_other' }),
    payment({ metadata: { ...chargeMetadata, operation_id: 'wrong' } }),
    payment({ latest_charge: charge({ payment_intent: 'pi_other' }) }),
    payment({ latest_charge: charge({ balance_transaction: balance({ source: 'ch_other' }) }) }),
    payment({ latest_charge: charge({ balance_transaction: balance({ net: 2000 }) }) }),
  ])('rejects wrong scope, economic identity, capture, or fee evidence', async (body) => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(body));
    await expect(provider.createCharge(chargeRequest)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('keeps late fees unknown until an actual balance transaction is present', async () => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(payment({ latest_charge: charge({ balance_transaction: null }) })));
    await expect(provider.retrievePayment(paymentId)).resolves.toMatchObject({ status: 'succeeded', feeMinor: null });
  });

  it('normalizes confirmed card decline and recovers bank action on the same original PaymentIntent', async () => {
    const { provider, fetch } = await offline();
    const declined = payment({ status: 'requires_payment_method', amount_received: 0, payment_method: null,
      latest_charge: null, last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' } });
    const bankAction = { ...declined, last_payment_error: { code: 'authentication_required' } };
    fetch.mockResolvedValueOnce(apiError(402, 'card_error', { code: 'card_declined', payment_intent: declined }))
      .mockResolvedValueOnce(apiError(402, 'card_error', { code: 'authentication_required', payment_intent: bankAction }))
      .mockResolvedValueOnce(json(bankAction));
    await expect(provider.createCharge(chargeRequest)).resolves.toMatchObject({ status: 'failed', failureCode: 'insufficient_funds', clientSecret: null });
    const expected = { status: 'requires_action', objectId: paymentId, clientSecret: `${paymentId}_secret_fixture` };
    await expect(provider.createCharge(chargeRequest)).resolves.toMatchObject(expected);
    await expect(provider.retrievePayment(paymentId)).resolves.toMatchObject(expected);
  });

  it('uses matched SDK 402 authentication evidence when the PaymentIntent lacks its last error', async () => {
    const { provider, fetch } = await offline();
    const action = payment({ status: 'requires_payment_method', amount_received: 0,
      payment_method: null, latest_charge: null, last_payment_error: null });
    fetch.mockResolvedValueOnce(apiError(402, 'card_error', { code: 'authentication_required', payment_intent: action }))
      .mockResolvedValueOnce(apiError(402, 'card_error', { code: 'authentication_required', payment_intent: {
        ...action, last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' },
      } }))
      .mockResolvedValueOnce(apiError(402, 'card_error', { code: 'card_declined', decline_code: 'insufficient_funds', payment_intent: action }));
    await expect(provider.createCharge(chargeRequest)).resolves.toMatchObject({ status: 'requires_action', objectId: paymentId,
      failureCode: 'authentication_required', clientSecret: `${paymentId}_secret_fixture` });
    await expect(provider.createCharge(chargeRequest)).rejects.toBeInstanceOf(ProviderUnavailableError);
    await expect(provider.createCharge(chargeRequest)).resolves.toMatchObject({ status: 'failed', failureCode: 'insufficient_funds', clientSecret: null });
  });

  it.each([apiError(402, 'card_error'), apiError(500, 'api_error'), apiError(429, 'rate_limit_error'),
    json(payment({ status: 'unknown_future_status' })), json(payment(), 200, { 'stripe-account': 'acct_other' }),
    json(payment(), 200, { 'stripe-context': 'acct_other' }), json(payment(), 502),
  ])('keeps indeterminate provider errors unknown without leaking raw error data', async (response) => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(response);
    const outcome = await provider.createCharge(chargeRequest).catch((error: unknown) => error);
    expect(outcome).toBeInstanceOf(ProviderUnavailableError);
    expect(outcome).toMatchObject({ dispatch: 'unknown' });
    expect(String(outcome)).not.toContain('provider-message');
  });

  it('reconciles an exact attempt over all list pages and retrieves its verified snapshot', async () => {
    const { provider, fetch, requests } = await offline();
    fetch.mockResolvedValueOnce(json(page([payment({ id: 'pi_unrelated', metadata: {} })], true)))
      .mockResolvedValueOnce(json(page([payment()])))
      .mockResolvedValueOnce(json(payment()));
    const input = { provider: 'stripe', ...scope, attemptId: 'attempt-one' } as const;
    await expect(provider.reconcilePayment(input)).resolves.toMatchObject({ status: 'found', payment: { objectId: paymentId, feeMinor: 91 } });
    expect(requests().map(({ method }) => method)).toEqual(['GET', 'GET', 'GET', 'GET']);
    expect(requests()[2].url.searchParams.get('starting_after')).toBe('pi_unrelated');
  });

  it('returns uncertainty for a scope mismatch, absence, duplicate attempt, changed metadata, or incomplete scan', async () => {
    const { provider, fetch, requests } = await offline();
    const input = { provider: 'stripe', ...scope, attemptId: 'attempt-one' } as const;
    await expect(provider.reconcilePayment({ ...input, account: 'acct_other' })).resolves.toEqual({ status: 'uncertain' });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(json(page([])))
      .mockResolvedValueOnce(json(page([payment()], true)))
      .mockResolvedValueOnce(json(page([payment({ id: 'pi_second' })])))
      .mockResolvedValueOnce(json(page([payment()])))
      .mockResolvedValueOnce(json(payment({ metadata: {} })))
      .mockResolvedValueOnce(json(page([payment()], true)))
      .mockResolvedValueOnce(apiError(503, 'api_error'));
    for (let index = 0; index < 4; ++index) {
      await expect(provider.reconcilePayment(input)).resolves.toEqual({ status: 'uncertain' });
    }
    expect(requests().every(({ method }) => method === 'GET')).toBe(true);
  });

  it('reports cancellation only from verified terminal statuses, recovering a lost reply by read', async () => {
    const { provider, fetch, requests } = await offline();
    const canceled = payment({ status: 'canceled', amount_received: 0, latest_charge: null });
    fetch.mockResolvedValueOnce(json(canceled))
      .mockResolvedValueOnce(apiError(500, 'api_error'))
      .mockResolvedValueOnce(json(payment()))
      .mockResolvedValueOnce(apiError(500, 'api_error'))
      .mockResolvedValueOnce(apiError(500, 'api_error'));
    await expect(provider.cancelPayment(paymentId)).resolves.toBe('canceled');
    await expect(provider.cancelPayment(paymentId)).resolves.toBe('already_captured');
    await expect(provider.cancelPayment(paymentId)).resolves.toBe('uncertain');
    expect(requests()[1].url.pathname).toBe(`/v1/payment_intents/${paymentId}/cancel`);
    expect(requests()[1].headers.get('idempotency-key')).toBe(`payment.cancel:${paymentId}`);
  });
});

describe('Stripe: blocking the key of a payment that never arrived', () => {
  const blockMetadata = { ...chargeMetadata, purpose: 'block_unsent_charge' };
  /** What Stripe answers to our own unconfirmed request: no card, no charge, nothing received. */
  const block = (overrides: Record<string, unknown> = {}) => payment({ status: 'requires_payment_method', amount_received: 0, payment_method: null,
    latest_charge: null, metadata: blockMetadata, ...overrides });
  const expected = { objectId: paymentId, status: 'processing', block: true, amountMinor: 2120, currency: 'USD', operationKey: chargeRequest.operationKey,
    ...scope, failureCode: null, feeMinor: null, clientSecret: null };

  it('sends one unconfirmed payment without a card under the original key', async () => {
    const { provider, fetch, requests } = await offline();
    fetch.mockResolvedValueOnce(json(block()));
    await expect(provider.blockCharge(chargeRequest)).resolves.toEqual(expected);
    const [, sent] = requests();
    expect([requests().length, sent.method, sent.url.pathname, sent.headers.get('idempotency-key')]).toEqual([2, 'POST', '/v1/payment_intents', chargeRequest.operationKey]);
    expect(Object.fromEntries(sent.params)).toEqual({ amount: '2120', currency: 'usd', customer, confirm: 'false', capture_method: 'automatic',
      'allowed_payment_method_types[0]': 'card', 'expand[0]': 'latest_charge.balance_transaction',
      ...Object.fromEntries(Object.entries(blockMetadata).map(([name, value]) => [`metadata[${name}]`, value])) });
  });

  it('recognises its own answer when Stripe replays it, and its cancellation', async () => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(block(), 200, { 'idempotent-replayed': 'true' }))
      .mockResolvedValueOnce(json(block({ status: 'canceled' })))
      .mockResolvedValueOnce(json(block({ status: 'canceled' })));
    await expect(provider.blockCharge(chargeRequest)).resolves.toEqual(expected);
    await expect(provider.cancelPayment(paymentId)).resolves.toBe('canceled');
    await expect(provider.retrievePayment(paymentId)).resolves.toEqual({ ...expected, status: 'canceled' });
  });

  it('is found by the ordinary lookup when it was created and not yet cancelled', async () => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(page([block()]))).mockResolvedValueOnce(json(block()));
    await expect(provider.reconcilePayment({ provider: 'stripe', ...scope, attemptId: 'attempt-one' })).resolves.toEqual({ status: 'found', payment: expected });
  });

  it.each([['first', true], ['last', false]])('finds the real payment when the list also has a block, listed %s', async (_where, blockFirst) => {
    const { provider, fetch } = await offline();
    const listed = [block({ id: 'pi_block', status: 'canceled' }), payment()];
    fetch.mockResolvedValueOnce(json(page(blockFirst ? listed : listed.reverse()))).mockResolvedValueOnce(json(payment()));
    await expect(provider.reconcilePayment({ provider: 'stripe', ...scope, attemptId: 'attempt-one' }))
      .resolves.toMatchObject({ status: 'found', payment: { objectId: paymentId, status: 'succeeded' } });
  });

  it.each<[string, () => Response]>([
    ['other parameters under this key', () => apiError(400, 'idempotency_error')],
    ['another request with this key is running', () => apiError(409, 'idempotency_error', { code: 'idempotency_key_in_use' })],
    ['a saved error 500', () => json({ error: { type: 'api_error', message: 'saved' } }, 500, { 'idempotent-replayed': 'true' })],
    ['too many requests', () => apiError(429, 'rate_limit_error')],
    ['failed validation', () => apiError(400, 'invalid_request_error')],
    ['a card error', () => apiError(402, 'card_error', { payment_intent: block() })],
    ['the original payment', () => json(payment())],
    ['the original, cancelled', () => json(payment({ status: 'canceled', amount_received: 0, latest_charge: null }))],
    ['another amount', () => json(block({ amount: 2121 }))],
    ['another currency', () => json(block({ currency: 'cad' }))],
    ['another customer', () => json(block({ customer: 'cus_other' }))],
    ['another attempt', () => json(block({ metadata: { ...blockMetadata, attempt_id: 'attempt-two' } }))],
    ['another key', () => json(block({ metadata: { ...blockMetadata, operation_key: 'payment.create:attempt-two' } }))],
    ['a payment with a card', () => json(block({ payment_method: card }))],
    ['a payment that was charged', () => json(block({ latest_charge: charge() }))],
    ['a payment that received money', () => json(block({ amount_received: 1 }))],
    ['a payment that was confirmed', () => json(block({ status: 'processing' }))],
    ['a payment ready to be confirmed', () => json(block({ status: 'requires_confirmation' }))],
    ['a success', () => json(block({ status: 'succeeded', amount_received: 2120, latest_charge: charge() }))],
    ['another account', () => json(block(), 200, { 'stripe-account': 'acct_other' })],
  ])('proves nothing when Stripe answers with %s', async (_what, answer) => {
    const { provider, fetch, requests } = await offline();
    fetch.mockResolvedValueOnce(answer());
    await expect(provider.blockCharge(chargeRequest)).resolves.toBeNull();
    expect(requests()).toHaveLength(2);
  });

  it('proves nothing without an answer, and sends nothing for an invalid request', async () => {
    const { provider, fetch } = await offline();
    fetch.mockRejectedValueOnce(new Error('synthetic: connection lost'));
    await expect(provider.blockCharge(chargeRequest)).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const wrong of [{ amountMinor: 0 }, { currency: 'US' }, { operationKey: '' }, { customerRef: 'other' }]) {
      await expect(provider.blockCharge({ ...chargeRequest, ...wrong })).resolves.toBeNull();
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('never reports a marked payment as cancelled when it was charged after all', async () => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(block({ status: 'canceled', latest_charge: charge() })));
    await expect(provider.retrievePayment(paymentId)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('Stripe refund identity', () => {
  it.each([0, 1])('rechecks retention after the capture read at the boundary plus %i ms', async (over) => {
    const { provider, fetch, requests } = await offline();
    let age = provider.createReplayWindowMs - 1;
    fetch.mockImplementationOnce(async () => {
      age += 1 + over;
      return json(payment());
    }).mockResolvedValueOnce(json(refund()));
    const guard: RefundDispatchGuard = {
      async assertCanDispatch() {
        if (age >= provider.createReplayWindowMs) throw new ProviderReplayUnavailableError('Refund hold', 'not_dispatched');
      },
    };
    await expect(provider.createRefund(refundRequest, guard)).rejects.toMatchObject({ dispatch: 'not_dispatched' });
    expect(requests().map(({ method }) => method)).toEqual(['GET', 'GET']);
  });

  it('requires a dispatch guard for a modern refund before sending and binds the confirmed Stripe Charge', async () => {
    const { provider, fetch, requests } = await offline();
    await expect(provider.createRefund(refundRequest)).rejects.toMatchObject({ dispatch: 'not_dispatched' });
    expect(requests().map(({ method }) => method)).toEqual(['GET']);
    fetch.mockResolvedValueOnce(json(payment()))
      .mockResolvedValueOnce(json(refund({ charge: 'ch_conflicting' })))
      .mockResolvedValueOnce(json(refund({ charge: 'ch_conflicting' })));
    await expect(provider.createRefund(refundRequest, allowRefund)).rejects.toBeInstanceOf(ProviderUnavailableError);
    await expect(provider.retrieveRefund(refundId)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(requests().filter(({ method }) => method === 'POST')).toHaveLength(1);
  });

  it('uses the prepared attempt key, distinguishes equal amounts, retrieves by refund ID, and supports the legacy key', async () => {
    const { provider, fetch, requests } = await offline();
    const second = { ...refundRequest, operationKey: 'refund.send:refund-two', refundAttemptId: 'refund-two' };
    const legacy = { remedyKey: 'legacy-remedy', chargeObjectId: paymentId, amountMinor: 1200 };
    fetch.mockResolvedValueOnce(json(payment())).mockResolvedValueOnce(json(refund()))
      .mockResolvedValueOnce(json(payment())).mockResolvedValueOnce(json(refund({ id: 're_second', status: 'pending', metadata: {
        ...refundMetadata, operation_key: second.operationKey, refund_attempt_id: second.refundAttemptId,
      } })))
      .mockResolvedValueOnce(json(refund()))
      .mockResolvedValueOnce(json(payment())).mockResolvedValueOnce(json(refund({ metadata: {
        remedy_key: legacy.remedyKey, operation_key: legacy.remedyKey,
      } })));
    const expected = { ...scope, provider: 'stripe', objectId: refundId, status: 'succeeded', ...refundRequest };
    await expect(provider.createRefund(refundRequest, allowRefund)).resolves.toEqual(expected);
    await expect(provider.createRefund(second, allowRefund)).resolves.toMatchObject({ objectId: 're_second', status: 'pending', operationKey: second.operationKey });
    await expect(provider.retrieveRefund(refundId)).resolves.toEqual(expected);
    await expect(provider.createRefund(legacy)).resolves.toMatchObject({ operationKey: legacy.remedyKey, refundAttemptId: null });
    const [, , create, , retry, retrieve, , legacyCreate] = requests();
    expect(create.headers.get('idempotency-key')).toBe(refundRequest.operationKey);
    expect(Object.fromEntries(create.params)).toMatchObject({ payment_intent: paymentId, amount: '1200',
      'metadata[remedy_key]': refundRequest.remedyKey, 'metadata[refund_attempt_id]': refundRequest.refundAttemptId,
      'metadata[operation_key]': refundRequest.operationKey });
    expect(retry.headers.get('idempotency-key')).toBe(second.operationKey);
    expect(retrieve.method).toBe('GET');
    expect(retrieve.url.pathname).toBe(`/v1/refunds/${refundId}`);
    expect(legacyCreate.headers.get('idempotency-key')).toBe(legacy.remedyKey);
  });

  it('refuses wrong-currency refund before POST and rejects an otherwise valid sibling refund reply', async () => {
    const { provider, fetch, requests } = await offline();
    fetch.mockResolvedValueOnce(json(payment()))
      .mockResolvedValueOnce(json(payment())).mockResolvedValueOnce(json(refund({ metadata: { ...refundMetadata, refund_attempt_id: 'sibling' } })));
    await expect(provider.createRefund({ ...refundRequest, currency: 'EUR' }, allowRefund)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(requests().every(({ method }) => method === 'GET')).toBe(true);
    await expect(provider.createRefund(refundRequest, allowRefund)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('derives refund status from Stripe and fences the related payment mode', async () => {
    const { provider, fetch } = await offline();
    fetch.mockResolvedValueOnce(json(refund({ status: 'canceled' })))
      .mockResolvedValueOnce(json(refund({ status: 'requires_action' })))
      .mockResolvedValueOnce(json(refund({ status: null, metadata: null })))
      .mockResolvedValueOnce(json(refund({ payment_intent: { id: paymentId, object: 'payment_intent', livemode: true } })));
    await expect(provider.retrieveRefund(refundId)).resolves.toMatchObject({ status: 'failed' });
    await expect(provider.retrieveRefund(refundId)).resolves.toMatchObject({ status: 'pending', remedyKey: refundRequest.remedyKey });
    await expect(provider.retrieveRefund(refundId)).resolves.toMatchObject({ status: 'pending', remedyKey: null });
    await expect(provider.retrieveRefund(refundId)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

describe('Stripe signed events and balance transactions', () => {
  it.each([
    ['payment_intent.succeeded', payment(), 'charge.updated', paymentId],
    ['charge.refunded', charge(), 'charge.updated', paymentId],
    ['charge.refund.updated', refund(), 'refund.updated', refundId],
    ['refund.created', refund(), 'refund.updated', refundId],
    ['setup_intent.succeeded', setup(), 'other', setupId],
    ['balance.available', { object: 'balance', livemode: false }, 'other', 'evt_fixture'],
    ['charge.dispute.created', { object: 'dispute', id: 'dp_fixture', livemode: false }, 'other', 'dp_fixture'],
  ])('verifies and maps %s from the signed Stripe object type', async (type, object, mapped, objectId) => {
    const { provider } = await offline();
    const { raw, header } = signed(type, object);
    expect(provider.verifyEvent(raw, header)).toEqual({ ...scope, eventId: 'evt_fixture', type: mapped, objectId });
  });

  it('rejects altered, duplicated-header, stale, live, misrouted, and incorrectly typed events', async () => {
    const { provider } = await offline();
    const stamp = Math.floor(Date.now() / 1000);
    const { raw, header } = signed('payment_intent.succeeded', payment());
    expect(() => provider.verifyEvent(Buffer.concat([raw, Buffer.from(' ')]), header)).toThrow(InvalidSignatureError);
    expect(() => provider.verifyEvent(raw, { 'stripe-signature': [header['stripe-signature']] })).toThrow(InvalidSignatureError);
    for (const event of [signed('payment_intent.succeeded', payment(), {}, stamp - 400),
      signed('payment_intent.succeeded', payment(), {}, stamp + 400),
      signed('payment_intent.succeeded', payment(), { livemode: true }),
      signed('payment_intent.succeeded', payment({ livemode: true })),
      signed('payment_intent.succeeded', payment(), { account: 'acct_other' }),
      signed('payment_intent.succeeded', payment(), { context: 'acct_other' }),
      signed('refund.updated', charge()),
    ]) expect(() => provider.verifyEvent(event.raw, event.header)).toThrow(InvalidSignatureError);
  });

  it('paginates balance transactions with signed values, exact UTC bounds, and provider source object IDs', async () => {
    const { provider, fetch, requests } = await offline();
    const refundBalance = balance({ id: 'txn_refund', type: 'refund', amount: -1200, fee: 0, net: -1200,
      created: 1_800_000_002, source: refund() });
    const unrelated = balance({ id: 'txn_reversal', type: 'refund_failure', source: refund() });
    fetch.mockResolvedValueOnce(json(page([balance({ source: charge() }), unrelated], true)))
      .mockResolvedValueOnce(json(page([refundBalance])));
    const from = new Date(1_800_000_000_900);
    const to = new Date(1_800_000_002_250);
    await expect(provider.listTransactions({ from, to })).resolves.toEqual([
      { transactionId: 'txn_capture', objectId: paymentId, kind: 'charge', amountMinor: 2120, feeMinor: 91,
        netMinor: 2029, currency: 'USD', createdAt: new Date(1_800_000_001_000) },
      { transactionId: 'txn_refund', objectId: refundId, kind: 'refund', amountMinor: -1200, feeMinor: 0,
        netMinor: -1200, currency: 'USD', createdAt: new Date(1_800_000_002_000) },
    ]);
    const [, first, next] = requests();
    expect(first.url.pathname).toBe('/v1/balance_transactions');
    expect(first.url.searchParams.get('created[gte]')).toBe('1800000001');
    expect(first.url.searchParams.get('created[lt]')).toBe('1800000003');
    expect(first.url.searchParams.get('expand[]')).toBe('data.source');
    expect(next.url.searchParams.get('starting_after')).toBe('txn_reversal');
  });

  it('fails a broken cursor or malformed economic report instead of returning a partial result', async () => {
    const { provider, fetch } = await offline();
    const body = balance({ source: charge() });
    fetch.mockResolvedValueOnce(json(page([body], true))).mockResolvedValueOnce(json(page([body], true)))
      .mockResolvedValueOnce(json(page([{ ...body, net: 2119 }])));
    const range = { from: new Date(1_800_000_000_000), to: new Date(1_800_000_003_000) };
    await expect(provider.listTransactions(range)).rejects.toBeInstanceOf(ProviderUnavailableError);
    await expect(provider.listTransactions(range)).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});
