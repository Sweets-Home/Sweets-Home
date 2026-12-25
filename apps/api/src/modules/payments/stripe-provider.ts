import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { err } from '../../platform/errors';
import {
  InvalidSignatureError, ProviderReplayUnavailableError, ProviderUnavailableError,
  type ChargeRequest, type ChargeSnapshot, type PaymentActionRead, type PaymentCancellation, type PaymentProvider, type PaymentReconciliation,
  type PaymentReconciliationRequest, type PaymentSetup, type ProviderEvent, type ProviderTransaction,
  type RefundDispatchGuard, type RefundRequest, type RefundSnapshot,
} from './provider';
import {
  balanceObservation, capturedCharge, chargeActionSnapshot, chargeSnapshot, clientSecretFor, currency, customer, eventEnvelope, eventPaymentRef, key,
  expandedRefundPayment, listedPayment, paymentIntent, paymentMethod, positiveMinor, refundSnapshot, sanitizedErrorCode, setupIntent, stripeId,
} from './stripe/snapshots';
import { StripeTransport, stripeResponse, verifyScopeHeaders } from './stripe/transport';

const chargesPath = '/v1/payment_intents';
const refundsPath = '/v1/refunds';
const setupsPath = '/v1/setup_intents';
const captureExpansion = 'latest_charge.balance_transaction';
const chargeQuery = () => new URLSearchParams({ 'expand[]': captureExpansion });
const refundQuery = () => new URLSearchParams({ 'expand[]': 'payment_intent.latest_charge' });
const reconcilePageLimit = 20;
const signatureToleranceSeconds = 300;
/** metadata.purpose of a payment that only uses up the key of one that never arrived. */
const blockPurpose = 'block_unsent_charge';

function requireRef(prefix: string, value: string) {
  if (!stripeId(prefix).safeParse(value).success) throw new ProviderUnavailableError('Invalid Stripe object reference', 'not_dispatched');
  return value;
}

/** A block is reported as one only while nothing has touched it. A cancelled one with a card or a charge is not reported at all. */
function paymentSnapshot(payment: ReturnType<typeof paymentIntent.parse>, account: string): ChargeSnapshot {
  const snapshot = chargeSnapshot(payment, account);
  if (payment.metadata.purpose !== blockPurpose) return snapshot;
  if ((payment.status === 'requires_payment_method' || payment.status === 'canceled') && payment.payment_method === null
    && payment.latest_charge === null && payment.amount_received === 0 && !payment.last_payment_error) return { ...snapshot, block: true };
  if (payment.status === 'canceled') throw new ProviderUnavailableError('Stripe cancellation of a blocked payment could not be verified');
  return snapshot;
}

function cancelOutcome(snapshot: ChargeSnapshot): PaymentCancellation {
  if (snapshot.status === 'canceled') return 'canceled';
  if (snapshot.status === 'succeeded') return 'already_captured';
  return 'uncertain';
}

/** A single platform account, using its Stripe sandbox and the application payment port. */
export class StripePaymentProvider implements PaymentProvider {
  readonly name = 'stripe';
  readonly environment = 'test';
  // Stripe v1 can prune at 24 hours. Leave margin for elapsed time before an HTTP retry reaches Stripe.
  readonly createReplayWindowMs = 23 * 60 * 60 * 1000;
  readonly account: string;
  readonly #webhookSecret: string;

  private constructor(private readonly transport: StripeTransport, webhookSecret: string) {
    this.account = transport.account;
    this.#webhookSecret = webhookSecret;
  }

  static async create(secretKey: string, webhookSecret: string, httpClient?: Stripe.HttpClient): Promise<StripePaymentProvider> {
    if (!/^sk_test_[A-Za-z0-9_]+$/.test(secretKey)) throw new Error('Stripe requires a test-mode secret key');
    if (!/^whsec_[A-Za-z0-9_]+$/.test(webhookSecret)) throw new Error('Stripe requires a webhook signing secret');
    return new StripePaymentProvider(await StripeTransport.connect(secretKey, httpClient), webhookSecret);
  }

  async createPaymentSetup(customerRef: string | null, email: string): Promise<PaymentSetup> {
    const customerId = customerRef === null ? stripeResponse(customer, await this.post(
      '/v1/customers', { email }, `payment.customer:${randomUUID()}`,
    )).id : requireRef('cus', customerRef);
    const setup = stripeResponse(setupIntent, await this.post(setupsPath, {
      customer: customerId, usage: 'off_session', allowed_payment_method_types: ['card'],
    }, `payment.setup:${randomUUID()}`));
    const clientSecret = clientSecretFor(setup.client_secret, setup.id);
    if (setup.customer !== customerId || setup.usage !== 'off_session' || setup.status !== 'requires_payment_method'
      || setup.payment_method_types.length !== 1 || setup.payment_method_types[0] !== 'card' || !clientSecret) {
      throw new ProviderUnavailableError('Stripe response did not identify the requested payment setup');
    }
    return { customerRef: customerId, setupId: setup.id, clientSecret };
  }

  async completePaymentSetup(setupId: string, customerRef: string): Promise<{ paymentMethodRef: string }> {
    const customerId = requireRef('cus', customerRef);
    const setup = stripeResponse(setupIntent, await this.transport.read(`${setupsPath}/${requireRef('seti', setupId)}`,
      new URLSearchParams({ 'expand[]': 'payment_method' })));
    if (setup.id !== setupId) throw new ProviderUnavailableError('Stripe response SetupIntent identity could not be verified');
    if (setup.customer !== customerId) throw err.forbidden('setup_not_owned');
    if (setup.status !== 'succeeded' || setup.usage !== 'off_session' || !setup.payment_method) {
      throw err.conflict('payment_setup_incomplete', { status: setup.status });
    }
    const methodId = typeof setup.payment_method === 'string' ? requireRef('pm', setup.payment_method) : null;
    const method = stripeResponse(paymentMethod, methodId
      ? await this.transport.read(`/v1/payment_methods/${methodId}`) : setup.payment_method);
    if (methodId && method.id !== methodId) throw new ProviderUnavailableError('Stripe response payment method identity could not be verified');
    if (method.customer !== customerId) throw err.forbidden('setup_not_owned');
    if (method.type !== 'card' || !method.card) throw err.conflict('payment_setup_incomplete', { status: setup.status });
    return { paymentMethodRef: method.id };
  }

  async createCharge(request: ChargeRequest): Promise<ChargeSnapshot> {
    const { operationKey, amountMinor, customerRef, paymentMethodRef, metadata } = request;
    const requestCurrency = currency.safeParse(request.currency);
    if (!key.safeParse(operationKey).success || !positiveMinor.safeParse(amountMinor).success || !requestCurrency.success
      || (metadata.operation_key !== undefined && metadata.operation_key !== operationKey)) {
      throw new ProviderUnavailableError('Invalid Stripe charge request', 'not_dispatched');
    }
    const expectedMetadata = { ...metadata, operation_key: operationKey };
    const params = {
      amount: amountMinor, currency: requestCurrency.data.toLowerCase(), customer: requireRef('cus', customerRef),
      payment_method: requireRef('pm', paymentMethodRef), confirm: true, off_session: true, capture_method: 'automatic',
      allowed_payment_method_types: ['card'], metadata: expectedMetadata, expand: [captureExpansion],
    };
    let payment: ReturnType<typeof paymentIntent.parse>;
    let cardError: { code: string | null; declineCode: string | null } | undefined;
    try {
      payment = stripeResponse(paymentIntent, await this.transport.post(chargesPath, params, operationKey));
    } catch (error) {
      if (error instanceof ProviderUnavailableError) throw error;
      if (error instanceof Stripe.errors.StripeIdempotencyError) {
        throw new ProviderReplayUnavailableError('Stripe charge idempotency could not be verified');
      }
      if (!(error instanceof Stripe.errors.StripeCardError) || error.statusCode !== 402 || !error.payment_intent) {
        throw new ProviderUnavailableError('Stripe charge outcome unavailable');
      }
      verifyScopeHeaders(error.headers, this.account);
      payment = stripeResponse(paymentIntent, error.payment_intent);
      cardError = { code: sanitizedErrorCode(error.code), declineCode: sanitizedErrorCode(error.decline_code) };
      if (payment.status !== 'requires_payment_method' && payment.status !== 'requires_action') {
        throw new ProviderUnavailableError('Stripe card error did not identify a declined payment or bank action');
      }
    }
    if (payment.amount !== amountMinor || payment.currency !== requestCurrency.data || payment.customer !== customerRef
      || (payment.payment_method !== paymentMethodRef && !(payment.status === 'requires_payment_method' && payment.payment_method === null))
      || Object.entries(expectedMetadata).some(([name, value]) => payment.metadata[name] !== value)) {
      throw new ProviderUnavailableError('Stripe response did not identify the requested charge');
    }
    return chargeSnapshot(payment, this.account, cardError);
  }

  async retrievePayment(objectId: string, action?: PaymentActionRead): Promise<ChargeSnapshot> {
    if (action && (action.kind !== 'buyer_payment_action' || action.provider !== this.name || action.account !== this.account
      || action.environment !== this.environment || action.providerObjectId !== objectId)) {
      throw new ProviderUnavailableError('Stripe bank action scope could not be verified', 'not_dispatched');
    }
    const payment = await this.loadPayment(objectId);
    return action ? chargeActionSnapshot(payment, this.account, action) : paymentSnapshot(payment, this.account);
  }

  async retrieveCharge(objectId: string): Promise<ChargeSnapshot> {
    return this.retrievePayment(objectId);
  }

  async replayCreate(request: ChargeRequest, replayKey: string): Promise<ChargeSnapshot> {
    if (request.operationKey !== replayKey || !key.safeParse(replayKey).success) {
      throw new ProviderReplayUnavailableError('Stripe charge replay identity unavailable', 'not_dispatched');
    }
    // The caller owns the persisted dispatch time and only calls within createReplayWindowMs.
    return this.createCharge(request);
  }

  async blockCharge(request: ChargeRequest): Promise<ChargeSnapshot | null> {
    const { operationKey, amountMinor, customerRef } = request;
    const requestCurrency = currency.safeParse(request.currency);
    if (!key.safeParse(operationKey).success || !positiveMinor.safeParse(amountMinor).success || !requestCurrency.success
      || !stripeId('cus').safeParse(customerRef).success) return null;
    const metadata: Record<string, string> = { ...request.metadata, operation_key: operationKey, purpose: blockPurpose };
    try {
      // Stripe answers a repeat of this request with the saved answer, and the original with an error, for as long as it keeps the key.
      const payment = stripeResponse(paymentIntent, await this.transport.post(chargesPath, {
        amount: amountMinor, currency: requestCurrency.data.toLowerCase(), customer: customerRef, confirm: false, capture_method: 'automatic',
        allowed_payment_method_types: ['card'], metadata, expand: [captureExpansion],
      }, operationKey));
      if (payment.amount !== amountMinor || payment.currency !== requestCurrency.data || payment.customer !== customerRef
        || Object.entries(metadata).some(([name, value]) => payment.metadata[name] !== value)) return null;
      const snapshot = paymentSnapshot(payment, this.account);
      return snapshot.block ? snapshot : null;
    } catch {
      // Other parameters, a conflict, a limit, a saved error or no answer: none of them says that the original can no longer charge.
      return null;
    }
  }

  async reconcilePayment(request: PaymentReconciliationRequest): Promise<PaymentReconciliation> {
    const uncertain = { status: 'uncertain' } as const;
    if (request.provider !== this.name || request.account !== this.account || request.environment !== this.environment
      || !request.attemptId) return uncertain;
    try {
      // Search API indexing is eventually consistent. Complete a bounded List scan before
      // accepting a single attempt_id match. An incomplete scan must remain uncertain.
      // A payment that tried to charge counts before a block of the same attempt.
      let match: ReturnType<typeof listedPayment.parse> | null = null;
      let block: ReturnType<typeof listedPayment.parse> | null = null;
      for await (const row of this.transport.list(chargesPath, new URLSearchParams(), reconcilePageLimit)) {
        const candidate = stripeResponse(listedPayment, row);
        if (candidate.metadata.attempt_id !== request.attemptId) continue;
        const isBlock = candidate.metadata.purpose === blockPurpose;
        if ((isBlock ? block : match) || !candidate.metadata.operation_key) return uncertain;
        if (isBlock) block = candidate; else match = candidate;
      }
      match ??= block;
      if (!match) return uncertain;
      const payment = await this.loadPayment(match.id);
      if (payment.metadata.attempt_id !== request.attemptId || payment.metadata.operation_key !== match.metadata.operation_key) return uncertain;
      return { status: 'found', payment: paymentSnapshot(payment, this.account) };
    } catch {
      return uncertain;
    }
  }

  async cancelPayment(objectId: string): Promise<PaymentCancellation> {
    try {
      const id = requireRef('pi', objectId);
      const payment = stripeResponse(paymentIntent, await this.post(`${chargesPath}/${id}/cancel`,
        { expand: [captureExpansion] }, `payment.cancel:${id}`));
      if (payment.id === id) {
        const outcome = cancelOutcome(paymentSnapshot(payment, this.account));
        if (outcome !== 'uncertain') return outcome;
      }
    } catch {
      // A lost response or noncancelable status requires a fresh read of the same intent.
    }
    try { return cancelOutcome(await this.retrievePayment(objectId)); } catch { return 'uncertain'; }
  }

  async createRefund(request: RefundRequest, guard?: RefundDispatchGuard): Promise<RefundSnapshot> {
    const { chargeObjectId, amountMinor, remedyKey } = request;
    const operationKey = request.operationKey ?? remedyKey;
    const refundAttemptId = request.refundAttemptId ?? null;
    if (refundAttemptId !== null && !guard) {
      throw new ProviderReplayUnavailableError('Stripe refund dispatch guard is required', 'not_dispatched');
    }
    const requestCurrency = request.currency === undefined ? null : currency.safeParse(request.currency);
    if (!key.safeParse(operationKey).success || !remedyKey || refundAttemptId === ''
      || !positiveMinor.safeParse(amountMinor).success || requestCurrency?.success === false) {
      throw new ProviderUnavailableError('Invalid Stripe refund request', 'not_dispatched');
    }
    const capture = await this.loadPayment(chargeObjectId);
    if (capture.status !== 'succeeded' || capture.amount_received < amountMinor
      || (requestCurrency && capture.currency !== requestCurrency.data)) {
      throw new ProviderUnavailableError('Stripe refund capture could not be verified', 'not_dispatched');
    }
    capturedCharge(capture);
    const params = {
      payment_intent: chargeObjectId, amount: amountMinor, expand: ['payment_intent'],
      metadata: { remedy_key: remedyKey, operation_key: operationKey, ...(refundAttemptId && { refund_attempt_id: refundAttemptId }) },
    };
    if (guard) await guard.assertCanDispatch();
    const response = await this.post(refundsPath, params, operationKey);
    const refund = refundSnapshot(response, this.account, capture);
    if (refund.chargeObjectId !== chargeObjectId || refund.amountMinor !== amountMinor || refund.currency !== capture.currency
      || refund.remedyKey !== remedyKey || refund.refundAttemptId !== refundAttemptId || refund.operationKey !== operationKey) {
      throw new ProviderUnavailableError('Stripe response did not identify the requested refund');
    }
    return refund;
  }

  async retrieveRefund(objectId: string): Promise<RefundSnapshot> {
    const response = await this.transport.read(`${refundsPath}/${requireRef('re', objectId)}`, refundQuery());
    const { payment_intent: capture } = stripeResponse(expandedRefundPayment, response);
    const refund = refundSnapshot(response, this.account, capture);
    if (refund.objectId !== objectId) throw new ProviderUnavailableError('Stripe response refund identity could not be verified');
    return refund;
  }

  verifyEvent(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent {
    try {
      const signatures = Object.keys(headers).filter((name) => name.toLowerCase() === 'stripe-signature');
      const signature = signatures.length === 1 ? headers[signatures[0]] : undefined;
      if (typeof signature !== 'string') throw new InvalidSignatureError();
      const timestamps = signature.split(',').filter((part) => part.startsWith('t='));
      const timestamp = timestamps.length === 1 && /^t=\d{1,12}$/.test(timestamps[0]) ? Number(timestamps[0].slice(2)) : NaN;
      const now = Date.now();
      if (!(Math.abs(Math.floor(now / 1000) - timestamp) <= signatureToleranceSeconds)) throw new InvalidSignatureError();
      const payload = rawBody.toString('utf8');
      if (!Buffer.from(payload).equals(rawBody)) throw new InvalidSignatureError();
      const event = stripeResponse(eventEnvelope,
        Stripe.webhooks.constructEvent(payload, signature, this.#webhookSecret, signatureToleranceSeconds, undefined, now));
      if ((event.account != null && event.account !== this.account) || (event.context != null && event.context !== this.account)) {
        throw new InvalidSignatureError();
      }
      const object = event.data.object;
      let type: ProviderEvent['type'] = 'other';
      let objectId = object.id ?? event.id;
      if (event.type.startsWith('payment_intent.')) {
        if (object.object !== 'payment_intent') throw new InvalidSignatureError();
        objectId = stripeId('pi').parse(object.id);
        type = 'charge.updated';
      } else if (event.type.startsWith('refund.') || event.type.startsWith('charge.refund.')) {
        if (object.object !== 'refund') throw new InvalidSignatureError();
        objectId = stripeId('re').parse(object.id);
        type = 'refund.updated';
      } else if (event.type.startsWith('charge.') && object.object === 'charge') {
        stripeId('ch').parse(object.id);
        const paymentId = eventPaymentRef.parse(object.payment_intent);
        if (paymentId) { objectId = paymentId; type = 'charge.updated'; }
      }
      return { eventId: event.id, type, objectId, account: this.account, environment: this.environment };
    } catch {
      throw new InvalidSignatureError('Stripe webhook signature, scope, or event could not be verified');
    }
  }

  async listTransactions(range: { from: Date; to: Date }): Promise<ProviderTransaction[]> {
    if (!(range.from < range.to)) throw new ProviderUnavailableError('Invalid Stripe balance transaction range', 'not_dispatched');
    // Stripe timestamps are integer seconds. A ceiling on both edges preserves [from, to).
    const from = Math.ceil(range.from.getTime() / 1000);
    const to = Math.ceil(range.to.getTime() / 1000);
    if (from === to) return [];
    const query = new URLSearchParams({ 'created[gte]': String(from), 'created[lt]': String(to), 'expand[]': 'data.source' });
    const result: ProviderTransaction[] = [];
    for await (const row of this.transport.list('/v1/balance_transactions', query)) {
      const transaction = balanceObservation(row, range);
      if (transaction) result.push(transaction);
    }
    return result;
  }

  private async loadPayment(objectId: string) {
    const payment = stripeResponse(paymentIntent, await this.transport.read(`${chargesPath}/${requireRef('pi', objectId)}`, chargeQuery()));
    if (payment.id !== objectId) throw new ProviderUnavailableError('Stripe response PaymentIntent identity could not be verified');
    return payment;
  }

  private async post(path: string, data: Record<string, unknown>, operationKey: string) {
    try { return await this.transport.post(path, data, operationKey); } catch {
      throw new ProviderUnavailableError('Stripe sandbox write outcome unavailable');
    }
  }
}
