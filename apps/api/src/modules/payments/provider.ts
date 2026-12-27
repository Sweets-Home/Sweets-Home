export type ProviderName = 'fake' | 'stripe';
export type ProviderEnvironment = 'test' | 'live';

export interface ProviderScope {
  provider: ProviderName;
  account: string;
  environment: ProviderEnvironment;
}

export type ChargeStatus = 'succeeded' | 'failed' | 'processing' | 'requires_action' | 'canceled';

export interface ChargeRequest {
  operationKey: string;
  amountMinor: number;
  currency: string;
  customerRef: string;
  paymentMethodRef: string;
  metadata: Record<string, string>;
}

export interface ChargeSnapshot {
  objectId: string;
  status: ChargeStatus;
  amountMinor: number;
  currency: string;
  failureCode: string | null;
  feeMinor: number | null;
  account: string;
  environment: ProviderEnvironment;
  operationKey: string | null;
  /** Present only while the customer can finish bank verification on this charge. Never log it. */
  clientSecret: string | null;
  /** Set only on a payment that blockCharge created: it was never confirmed and has no card and no charge. */
  block?: true;
}

export interface PaymentReconciliationRequest extends ProviderScope {
  /** The original create's metadata.attempt_id. */
  attemptId: string;
}

export type PaymentReconciliation =
  | { status: 'found'; payment: ChargeSnapshot }
  | { status: 'uncertain' };

export type PaymentCancellation = 'canceled' | 'already_captured' | 'uncertain';

interface RefundObligation {
  remedyKey: string;
  chargeObjectId: string;
  amountMinor: number;
}

/** Task 11 callers supply both the attempt's identity and its provider idempotency key. */
export type RefundAttemptRequest = RefundObligation & {
  refundAttemptId: string;
  operationKey: string;
  currency: string;
};

/** The original Task 3 single-attempt request uses the remedy key as its provider key. */
export type RefundRequest = RefundAttemptRequest | (RefundObligation & {
  refundAttemptId?: never;
  operationKey?: never;
  currency?: never;
});

export interface RefundSnapshot extends ProviderScope {
  objectId: string;
  status: 'succeeded' | 'pending' | 'failed';
  amountMinor: number;
  currency: string;
  chargeObjectId: string;
  remedyKey: string | null;
  refundAttemptId: string | null;
  operationKey: string | null;
}

/** Normalized event. Adapters map provider-specific types onto these three. */
export interface ProviderEvent {
  eventId: string;
  type: 'charge.updated' | 'refund.updated' | 'other';
  objectId: string;
  account: string;
  environment: ProviderEnvironment;
}

export interface ProviderTransaction {
  /** Provider balance-transaction ID. Reconciliation deduplicates by it within provider scope. */
  transactionId: string;
  objectId: string;
  kind: 'charge' | 'refund';
  amountMinor: number;
  feeMinor: number;
  netMinor: number;
  currency: string;
  createdAt: Date;
}

export interface PaymentSetup {
  customerRef: string;
  setupId: string;
  clientSecret: string;
}

/** A persisted attempt's final eligibility check after provider preflight and before sending. */
export interface RefundDispatchGuard {
  assertCanDispatch(): Promise<void>;
}

/** Only the authenticated buyer action route supplies this binding from the current stored attempt. */
export interface PaymentActionRead extends ProviderScope {
  kind: 'buyer_payment_action';
  providerObjectId: string;
  attemptId: string;
  sellerOrderId: string;
  operationId: string | null;
  operationKey: string;
  customerRef: string;
  paymentMethodRef: string;
  amountMinor: number;
  currency: string;
  recordedAuthentication: boolean;
}

export interface PaymentProvider {
  readonly name: ProviderName;
  readonly account: string;
  readonly environment: 'test';
  readonly createReplayWindowMs: number;
  createPaymentSetup(customerRef: string | null, email: string): Promise<PaymentSetup>;
  /** Adapters verify that setupId belongs to customerRef. */
  completePaymentSetup(setupId: string, customerRef: string): Promise<{ paymentMethodRef: string }>;
  /** Starts a new operation, idempotent on operationKey during provider retention. */
  createCharge(request: ChargeRequest): Promise<ChargeSnapshot>;
  retrievePayment(objectId: string, action?: PaymentActionRead): Promise<ChargeSnapshot>;
  /** Task 3 compatibility alias for retrievePayment. */
  retrieveCharge(objectId: string): Promise<ChargeSnapshot>;
  /**
   * The caller verifies the original dispatch time and provider retention before replaying
   * the identical request and key. At or beyond expiry, or with uncertain identity or retention,
   * use reconciliation. An uncertain reconciliation never authorizes another create.
   */
  replayCreate(request: ChargeRequest, key: string): Promise<ChargeSnapshot>;
  /**
   * Uses the original key for a payment that is not confirmed and has no card, so that the original request can never charge
   * under it. For a payment that may not be sent again and was not found, while the provider still keeps its keys.
   * Returns that payment, marked as a block. It proves nothing until the caller has cancelled it and read it back as canceled.
   * Null: nothing is proven (the original arrived, a conflict, no answer, another error). Look the payment up; do not close it.
   */
  blockCharge(request: ChargeRequest): Promise<ChargeSnapshot | null>;
  reconcilePayment(request: PaymentReconciliationRequest): Promise<PaymentReconciliation>;
  cancelPayment(objectId: string): Promise<PaymentCancellation>;
  /** Reuse an attempt key on an unknown outcome. A verified failure can start a new attempt. */
  createRefund(request: RefundRequest, guard?: RefundDispatchGuard): Promise<RefundSnapshot>;
  retrieveRefund(objectId: string): Promise<RefundSnapshot>;
  verifyEvent(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent;
  listTransactions(range: { from: Date; to: Date }): Promise<ProviderTransaction[]>;
}

/** Transport failure. Treat the outcome as unknown unless failure before dispatch was verified. */
export class ProviderUnavailableError extends Error {
  constructor(message?: string, readonly dispatch: 'unknown' | 'not_dispatched' = 'unknown') {
    super(message);
    this.name = new.target.name;
  }
}

/** Replay is unsafe. Retrieve a known object or reconcile the original attempt. */
export class ProviderReplayUnavailableError extends ProviderUnavailableError {}

export class InvalidSignatureError extends Error {}

/** Segregated sandbox port. No order payment methods, transfers or browser-supplied amounts. */
export interface WebsiteRequest {
  account: 'fake-subscriptions';
  attemptId: string;
  invoiceId: string;
  requestRef: string;
  amountMinor: number;
  currency: string;
  startedAt: string;
}

export interface WebsiteGateway {
  mode: 'fake';
  account: WebsiteRequest['account'];
  charge(request: WebsiteRequest): Promise<unknown>;
  lookup(request: WebsiteRequest): Promise<unknown>;
}
