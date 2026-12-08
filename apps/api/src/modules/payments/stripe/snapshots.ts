import { z } from 'zod';
import { ProviderUnavailableError, type ChargeSnapshot, type ChargeStatus, type PaymentActionRead, type ProviderTransaction, type RefundSnapshot } from '../provider';
import { stripeResponse } from './transport';

export const stripeId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_]+$`));
export const currency = z.string().regex(/^[A-Za-z]{3}$/).transform((value) => value.toUpperCase());
export const key = z.string().regex(/^[!-~]{1,255}$/);
const minor = z.number().int();
export const positiveMinor = minor.positive();
const metadata = z.record(z.string(), z.string());
const notLive = z.literal(false).optional();
const errorCode = z.string().regex(/^[a-z0-9_]{1,80}$/).nullish();
export const sanitizedErrorCode = (value: unknown) => errorCode.safeParse(value).data ?? null;

function objectRef(prefix: string, object: string) {
  const id = stripeId(prefix);
  return z.union([id, z.object({ id, object: z.literal(object), livemode: notLive })])
    .transform((value) => typeof value === 'string' ? value : value.id);
}

export const customer = z.object({ id: stripeId('cus'), object: z.literal('customer'), livemode: z.literal(false) });
const customerRef = objectRef('cus', 'customer').nullable();
const paymentRef = objectRef('pi', 'payment_intent');
const chargeRef = objectRef('ch', 'charge');
const methodRef = objectRef('pm', 'payment_method');

export const setupIntent = z.object({
  id: stripeId('seti'), object: z.literal('setup_intent'), livemode: z.literal(false), customer: customerRef,
  status: z.enum(['requires_payment_method', 'requires_confirmation', 'requires_action', 'processing', 'canceled', 'succeeded']),
  usage: z.enum(['off_session', 'on_session']), client_secret: z.string().nullable(),
  payment_method: z.unknown(), payment_method_types: z.array(z.string()),
});

export const paymentMethod = z.object({
  id: stripeId('pm'), object: z.literal('payment_method'), livemode: z.literal(false),
  customer: customerRef, type: z.string(), card: z.object({ last4: z.string().regex(/^\d{4}$/) }).nullish(),
});

const balanceTransaction = z.object({
  object: z.literal('balance_transaction'), id: stripeId('txn'), livemode: notLive, type: z.string(),
  amount: minor, fee: minor, net: minor, currency, created: z.number().int().nonnegative(), source: z.unknown(),
}).refine(({ amount, fee, net }) => amount - fee === net);

const charge = z.object({
  id: stripeId('ch'), object: z.literal('charge'), livemode: z.literal(false), payment_intent: paymentRef.nullable(),
  paid: z.boolean(), captured: z.boolean(), amount_captured: minor.nonnegative(), currency,
  balance_transaction: z.union([stripeId('txn'), balanceTransaction]).nullable(),
});

export const listedPayment = z.object({
  id: stripeId('pi'), object: z.literal('payment_intent'), livemode: z.literal(false), metadata,
});

export const paymentIntent = listedPayment.extend({
  status: z.enum(['succeeded', 'processing', 'requires_action', 'requires_payment_method', 'requires_confirmation', 'requires_capture', 'canceled']),
  amount: positiveMinor, amount_received: minor.nonnegative(), currency, customer: customerRef,
  payment_method: methodRef.nullable(), latest_charge: z.union([stripeId('ch'), charge]).nullable(),
  last_payment_error: z.object({ code: errorCode, decline_code: errorCode, payment_method: methodRef.nullish() }).nullish(),
  client_secret: z.string().nullish(),
});

type PaymentIntent = z.infer<typeof paymentIntent>;

export function clientSecretFor(secret: string | null | undefined, objectId: string) {
  const prefix = `${objectId}_secret_`;
  if (!secret?.startsWith(prefix) || secret.length <= prefix.length) return null;
  return secret;
}

export function capturedCharge(payment: PaymentIntent) {
  if (payment.status !== 'succeeded' || payment.amount_received !== payment.amount) {
    throw new ProviderUnavailableError('Stripe capture amount could not be verified');
  }
  const stripeCharge = payment.latest_charge;
  if (stripeCharge === null) throw new ProviderUnavailableError('Stripe capture has no charge evidence');
  if (typeof stripeCharge === 'string') return stripeCharge;
  if (stripeCharge.payment_intent !== payment.id || !stripeCharge.paid || !stripeCharge.captured
    || stripeCharge.amount_captured !== payment.amount || stripeCharge.currency !== payment.currency) {
    throw new ProviderUnavailableError('Stripe charge does not match the capture');
  }
  return stripeCharge;
}

function chargeFee(payment: PaymentIntent) {
  const stripeCharge = capturedCharge(payment);
  if (typeof stripeCharge === 'string') return null;
  const balance = stripeCharge.balance_transaction;
  if (balance === null || typeof balance === 'string') return null;
  if (balance.type !== 'charge' || stripeResponse(chargeRef, balance.source) !== stripeCharge.id || balance.fee < 0) {
    throw new ProviderUnavailableError('Stripe fee does not match the charge');
  }
  // A fee on a converted settlement is not denominated in the order's currency.
  if (balance.currency !== payment.currency) return null;
  if (balance.amount !== payment.amount) throw new ProviderUnavailableError('Stripe fee does not match the capture');
  return balance.fee;
}

export function chargeSnapshot(payment: PaymentIntent, account: string, cardError?: { code: string | null; declineCode: string | null }): ChargeSnapshot {
  const reportedCodes = [payment.last_payment_error?.decline_code, payment.last_payment_error?.code, cardError?.declineCode, cardError?.code];
  const specificCodes = new Set(reportedCodes.filter((code) => code && code !== 'card_declined'));
  if (cardError && specificCodes.size > 1) throw new ProviderUnavailableError('Stripe card error disagrees with the PaymentIntent');
  const authenticationRequired = specificCodes.has('authentication_required');
  if (cardError && payment.status === 'requires_action' && specificCodes.size && !authenticationRequired) {
    throw new ProviderUnavailableError('Stripe card error did not confirm bank action');
  }
  const failureCode = authenticationRequired ? 'authentication_required'
    : reportedCodes.find((code) => code && code !== 'card_declined') ?? reportedCodes.find((code) => code) ?? null;
  let status: ChargeStatus = 'processing';
  let feeMinor: number | null = null;
  let clientSecret: string | null = null;
  if (payment.status === 'succeeded') {
    status = 'succeeded';
    feeMinor = chargeFee(payment);
  } else if (payment.status === 'canceled') {
    if (payment.amount_received !== 0) throw new ProviderUnavailableError('Stripe cancellation amount could not be verified');
    status = 'canceled';
  } else if (payment.status === 'requires_action' || (payment.status === 'requires_payment_method' && authenticationRequired)) {
    clientSecret = clientSecretFor(payment.client_secret, payment.id);
    if (!clientSecret || payment.amount_received !== 0) throw new ProviderUnavailableError('Stripe bank action could not be verified');
    status = 'requires_action';
  } else if (payment.status === 'requires_payment_method' && failureCode && payment.amount_received === 0) {
    status = 'failed';
  }
  return { objectId: payment.id, status, amountMinor: payment.amount, currency: payment.currency,
    operationKey: payment.metadata.operation_key || null, account, environment: 'test',
    failureCode: status === 'failed' || status === 'requires_action' ? failureCode : null, feeMinor, clientSecret };
}

export function chargeActionSnapshot(payment: PaymentIntent, account: string, action: PaymentActionRead): ChargeSnapshot {
  const { status, metadata, last_payment_error: priorError } = payment;
  const needsMethod = status === 'requires_payment_method';
  const allowsMissingMethod = needsMethod && action.recordedAuthentication;
  if (payment.id !== action.providerObjectId || payment.customer !== action.customerRef
    || payment.amount !== action.amountMinor || payment.currency !== action.currency || payment.amount_received !== 0
    || (payment.payment_method !== action.paymentMethodRef && !(payment.payment_method === null && allowsMissingMethod))
    || (priorError?.payment_method && priorError.payment_method !== action.paymentMethodRef)
    || metadata.attempt_id !== action.attemptId || metadata.seller_order_id !== action.sellerOrderId
    || (metadata.operation_id ?? null) !== action.operationId || metadata.operation_key !== action.operationKey) {
    throw new ProviderUnavailableError('Stripe bank action identity could not be verified');
  }

  const codes = [priorError?.code, priorError?.decline_code];
  const freshAuthentication = codes.includes('authentication_required');
  const conflictingError = codes.some(code => code && code !== 'authentication_required' && !(code === 'card_declined' && freshAuthentication));
  // Stripe can clear last_payment_error. Only the authenticated, original
  // attempt may supply its already verified bank-action evidence in that case.
  const recordedAuthentication = action.recordedAuthentication && priorError == null;
  const needsAction = status === 'requires_action' || (needsMethod && (freshAuthentication || recordedAuthentication));
  const clientSecret = clientSecretFor(payment.client_secret, payment.id);
  if (!needsAction || conflictingError || !clientSecret) throw new ProviderUnavailableError('Stripe bank action is unavailable');
  const snapshot = chargeSnapshot(payment, account);
  return { ...snapshot, status: 'requires_action', clientSecret, failureCode: needsMethod ? 'authentication_required' : snapshot.failureCode };
}

const refund = z.object({
  id: stripeId('re'), object: z.literal('refund'), livemode: notLive,
  status: z.enum(['succeeded', 'pending', 'requires_action', 'failed', 'canceled']).nullable(),
  amount: positiveMinor, currency, payment_intent: paymentRef, charge: chargeRef, metadata: metadata.nullable(),
});

export function refundSnapshot(data: unknown, account: string, capture: PaymentIntent): RefundSnapshot {
  const result = stripeResponse(refund, data);
  const stripeCharge = capturedCharge(capture);
  const chargeId = typeof stripeCharge === 'string' ? stripeCharge : stripeCharge.id;
  if (result.payment_intent !== capture.id || result.charge !== chargeId || result.currency !== capture.currency
    || result.amount > capture.amount_received) throw new ProviderUnavailableError('Stripe refund does not match the verified captured Charge');
  const status = result.status === 'succeeded' ? 'succeeded'
    : result.status === 'canceled' || result.status === 'failed' ? 'failed' : 'pending';
  return { objectId: result.id, provider: 'stripe', account, environment: 'test', status, amountMinor: result.amount,
    currency: result.currency, chargeObjectId: result.payment_intent, remedyKey: result.metadata?.remedy_key || null,
    refundAttemptId: result.metadata?.refund_attempt_id || null, operationKey: result.metadata?.operation_key || null };
}

export const expandedRefundPayment = z.object({ payment_intent: paymentIntent });

const chargeSource = charge.pick({ id: true, object: true, livemode: true, payment_intent: true });
const refundSource = refund.pick({ id: true, object: true, livemode: true });

export function balanceObservation(data: unknown, range: { from: Date; to: Date }): ProviderTransaction | null {
  const movement = stripeResponse(balanceTransaction, data);
  if (movement.type !== 'charge' && movement.type !== 'refund') return null;
  const createdAt = new Date(movement.created * 1000);
  if (!(createdAt >= range.from && createdAt < range.to)) {
    throw new ProviderUnavailableError('Stripe balance transaction is outside the requested range');
  }
  const kind = movement.type;
  const objectId = kind === 'charge' ? stripeResponse(chargeSource, movement.source).payment_intent
    : stripeResponse(refundSource, movement.source).id;
  if (!objectId) return null; // A legacy Charge without a PaymentIntent has no port identity.
  if ((kind === 'charge' && movement.amount <= 0) || (kind === 'refund' && movement.amount >= 0)) {
    throw new ProviderUnavailableError('Stripe balance transaction amount has the wrong sign');
  }
  return { transactionId: movement.id, objectId, kind, amountMinor: movement.amount, feeMinor: movement.fee,
    netMinor: movement.net, currency: movement.currency, createdAt };
}

export const eventEnvelope = z.object({
  id: stripeId('evt'), object: z.literal('event'), type: z.string().min(1), livemode: z.literal(false),
  account: stripeId('acct').nullish(), context: z.string().nullish(),
  data: z.object({ object: z.object({
    id: z.string().min(1).optional(), object: z.string().min(1), livemode: notLive, payment_intent: z.unknown().optional(),
  }) }),
});
export const eventPaymentRef = paymentRef.nullish();
