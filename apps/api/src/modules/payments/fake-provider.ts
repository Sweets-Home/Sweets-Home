import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { applyBps, assertMinor } from '@sah/domain';
import {
  InvalidSignatureError,
  ProviderReplayUnavailableError,
  ProviderUnavailableError,
  type ChargeRequest,
  type WebsiteRequest,
  type WebsiteGateway,
  type ChargeSnapshot,
  type PaymentCancellation,
  type PaymentProvider,
  type PaymentReconciliation,
  type PaymentReconciliationRequest,
  type PaymentSetup,
  type ProviderEvent,
  type ProviderTransaction,
  type RefundDispatchGuard,
  type RefundRequest,
  type RefundSnapshot,
} from './provider';

export type ChargeScript = 'succeed' | 'fail' | 'requires_action' | 'processing' | 'transport_error' | 'lost_response';
export type RefundScript = 'succeed' | 'pending' | 'fail' | 'transport_error' | 'lost_response' | 'lost_pending_response';
export type CancellationScript = 'uncertain' | 'lost_response';
export type BlockScript = 'succeed' | 'uncertain' | 'lost_response';

interface StoredCharge {
  snapshot: Omit<ChargeSnapshot, 'feeMinor'>;
  attemptId: string | null;
}

interface Dispatch<Request> {
  request: Request;
  objectId?: string;
}

type ChargeDispatch = Dispatch<ChargeRequest> & { dispatchedAt: number; /** The answer to blockCharge, saved under the key. */ block?: ChargeSnapshot };

interface Options {
  account?: string;
  webhookSecret?: string;
  now?: () => Date;
  /** Use a fixed namespace only for an isolated fixture that needs repeatable object IDs. */
  objectIdNamespace?: string;
  /** Opt-in for fixtures that need a distinct payment method reference for each verified setup. */
  uniquePaymentMethodRefs?: boolean;
}

const chargeOutcomes = {
  succeed: 'succeeded',
  fail: 'failed',
  requires_action: 'requires_action',
  processing: 'processing',
  lost_response: 'succeeded',
} as const;

const refundOutcomes = {
  succeed: 'succeeded',
  pending: 'pending',
  fail: 'failed',
  lost_response: 'succeeded',
  lost_pending_response: 'pending',
} as const;

const transactionIdFor = (objectId: string): string => 'txn_fake_' + objectId;

export class FakePaymentProvider implements PaymentProvider {
  readonly name = 'fake' as const;
  readonly account: string;
  readonly environment = 'test' as const;
  readonly createReplayWindowMs = 24 * 60 * 60 * 1000;
  readonly calls = { createCharge: [] as ChargeRequest[], createRefund: [] as RefundRequest[] };
  feeBps = 290;
  feeFixedMinor = 30;
  /** Hide fees in snapshots of subsequently created charges until revealFee() is called. */
  deferFees = false;

  private readonly objectIdNamespace: string;
  private readonly uniquePaymentMethodRefs: boolean;
  private seq = 0;
  private readonly customerRefs = new Set<string>();
  private readonly setups = new Map<string, string>();
  private readonly charges = new Map<string, StoredCharge>();
  private readonly chargeDispatches = new Map<string, ChargeDispatch>();
  private readonly refunds = new Map<string, RefundSnapshot>();
  private readonly refundDispatches = new Map<string, Dispatch<RefundRequest>>();
  private readonly refundAttemptIds = new Set<string>();
  private readonly latestRefundDispatch = new Map<string, Dispatch<RefundRequest>>();
  private readonly chargeScript: ChargeScript[] = [];
  private readonly refundScript: RefundScript[] = [];
  private readonly cancellationScript: CancellationScript[] = [];
  private readonly blockScript: BlockScript[] = [];
  private readonly transactions = new Map<string, ProviderTransaction>();
  private readonly hiddenFees = new Set<string>();
  private readonly netOverrides = new Map<string, number>();
  private readonly reportedAt = new Map<string, Date>();
  private readonly availableAt = new Map<string, Date>();
  private readonly currencyOverrides = new Map<string, string>();

  constructor(private readonly opts: Options = {}) {
    this.account = opts.account ?? 'acct_fake_platform';
    this.objectIdNamespace = opts.objectIdNamespace ?? randomUUID();
    this.uniquePaymentMethodRefs = opts.uniquePaymentMethodRefs === true;
  }

  scriptCharges(...outcomes: ChargeScript[]): void { this.chargeScript.push(...outcomes); }
  scriptRefunds(...outcomes: RefundScript[]): void { this.refundScript.push(...outcomes); }
  scriptCancellations(...outcomes: CancellationScript[]): void { this.cancellationScript.push(...outcomes); }
  scriptBlocks(...outcomes: BlockScript[]): void { this.blockScript.push(...outcomes); }

  /** Payments that tried to charge. A block never does. */
  chargeCount(): number { return [...this.charges.values()].filter(({ snapshot }) => !snapshot.block).length; }

  async createPaymentSetup(customerRef: string | null, _email: string): Promise<PaymentSetup> {
    const id = ++this.seq;
    const setupId = 'seti_fake_' + id;
    let customer = customerRef;
    if (customer === null) {
      customer = 'cus_fake_' + id;
      while (this.customerRefs.has(customer)) customer = 'cus_fake_' + ++this.seq;
    }
    this.customerRefs.add(customer);
    this.setups.set(setupId, customer);
    return { setupId, customerRef: customer, clientSecret: setupId + '_secret_sandbox' };
  }

  async completePaymentSetup(setupId: string, customerRef: string): Promise<{ paymentMethodRef: string }> {
    const owner = this.setups.get(setupId);
    if (owner === undefined || owner !== customerRef) throw new Error('fake: payment setup does not belong to the supplied customer');
    if (!this.uniquePaymentMethodRefs) return { paymentMethodRef: 'pm_fake_visa' };
    const ref = createHash('sha256').update(JSON.stringify([this.objectIdNamespace, setupId, owner])).digest('hex');
    return { paymentMethodRef: `pm_fake_setup_${ref}` };
  }

  async createCharge(request: ChargeRequest): Promise<ChargeSnapshot> {
    assertMinor(request.amountMinor);
    if (request.amountMinor <= 0) throw new RangeError('fake: charge amount must be positive');
    if (!request.operationKey) throw new Error('fake: missing charge operation key');

    let dispatch = this.chargeDispatches.get(request.operationKey);
    if (dispatch) {
      this.assertReplayable(request, dispatch);
    } else {
      dispatch = {
        request: { ...request, metadata: { ...request.metadata } },
        dispatchedAt: this.now().getTime(),
      };
      this.chargeDispatches.set(request.operationKey, dispatch);
    }
    this.calls.createCharge.push({ ...request, metadata: { ...request.metadata } });
    if (dispatch.objectId) return this.chargeSnapshot(dispatch.objectId);

    const outcome = this.chargeScript.shift() ?? (request.paymentMethodRef === 'pm_fake_declined' ? 'fail' : 'succeed');
    if (outcome === 'transport_error') {
      throw new ProviderUnavailableError('fake: charge did not reach the provider', 'not_dispatched');
    }
    const objectId = `pi_fake_${this.objectIdNamespace}_${++this.seq}`;
    const status = chargeOutcomes[outcome];
    const snapshot: StoredCharge['snapshot'] = {
      objectId,
      status,
      amountMinor: request.amountMinor,
      currency: request.currency,
      failureCode: null,
      account: this.account,
      environment: this.environment,
      operationKey: request.operationKey,
      clientSecret: null,
    };
    if (status === 'requires_action') {
      snapshot.failureCode = 'authentication_required';
      snapshot.clientSecret = objectId + '_secret_sandbox';
    }
    if (status === 'failed') snapshot.failureCode = 'card_declined';
    if (status === 'succeeded') this.recordCapture(snapshot);
    if (this.deferFees) this.hiddenFees.add(objectId);
    this.charges.set(objectId, { snapshot, attemptId: dispatch.request.metadata.attempt_id ?? null });
    dispatch.objectId = objectId;
    if (outcome === 'lost_response') throw new ProviderUnavailableError('fake: charge response lost');
    return this.chargeSnapshot(objectId);
  }

  async retrievePayment(objectId: string): Promise<ChargeSnapshot> {
    return this.chargeSnapshot(objectId);
  }

  async retrieveCharge(objectId: string): Promise<ChargeSnapshot> {
    return this.retrievePayment(objectId);
  }

  async replayCreate(request: ChargeRequest, key: string): Promise<ChargeSnapshot> {
    if (request.operationKey !== key) throw new Error('fake: replay key must match the operation key');
    if (!this.chargeDispatches.has(key)) {
      throw new ProviderReplayUnavailableError('fake: original dispatch is unknown');
    }
    return this.createCharge(request);
  }

  async blockCharge(request: ChargeRequest): Promise<ChargeSnapshot | null> {
    assertMinor(request.amountMinor);
    const outcome = this.blockScript.shift() ?? 'succeed';
    if (outcome === 'uncertain') return null;
    const known = this.chargeDispatches.get(request.operationKey);
    if (known?.block) return isDeepStrictEqual(known.request, request) ? { ...known.block } : null;
    if (known?.objectId) return null; // the original arrived
    const objectId = `pi_fake_${this.objectIdNamespace}_${++this.seq}`;
    const snapshot: StoredCharge['snapshot'] = {
      objectId, status: 'processing', amountMinor: request.amountMinor, currency: request.currency, failureCode: null,
      account: this.account, environment: this.environment, operationKey: request.operationKey, clientSecret: null, block: true,
    };
    this.charges.set(objectId, { snapshot, attemptId: request.metadata.attempt_id ?? null });
    const block = this.chargeSnapshot(objectId);
    this.chargeDispatches.set(request.operationKey, { request: { ...request, metadata: { ...request.metadata } },
      dispatchedAt: this.now().getTime(), objectId, block });
    return outcome === 'lost_response' ? null : { ...block };
  }

  async reconcilePayment(request: PaymentReconciliationRequest): Promise<PaymentReconciliation> {
    const { provider, account, environment, attemptId } = request;
    if (provider !== this.name || account !== this.account || environment !== this.environment || !attemptId) {
      return { status: 'uncertain' };
    }
    const all = [...this.charges.values()].filter((charge) => charge.attemptId === attemptId);
    const real = all.filter(({ snapshot }) => !snapshot.block);
    const matches = real.length ? real : all; // a payment that tried to charge counts before a block
    if (matches.length !== 1) return { status: 'uncertain' };
    return { status: 'found', payment: this.chargeSnapshot(matches[0].snapshot.objectId) };
  }

  async cancelPayment(objectId: string): Promise<PaymentCancellation> {
    const charge = this.charges.get(objectId)?.snapshot;
    if (!charge) return 'uncertain';
    const outcome = this.cancellationScript.shift();
    if (outcome === 'uncertain') return 'uncertain';
    if (charge.status === 'succeeded') return outcome === 'lost_response' ? 'uncertain' : 'already_captured';
    charge.status = 'canceled';
    charge.failureCode = null;
    charge.clientSecret = null;
    return outcome === 'lost_response' ? 'uncertain' : 'canceled';
  }

  /** The provider removes a key after its retention, so that a request with it is new again. */
  forgetKey(operationKey: string): void { this.chargeDispatches.delete(operationKey); }

  /** Simulates the final bank result for an in-flight charge. */
  settleCharge(objectId: string, status: 'succeeded' | 'failed'): void {
    const charge = this.mustConfirmed(objectId);
    if (charge.status === status) return;
    if (charge.status !== 'processing' && charge.status !== 'requires_action') {
      throw new Error('fake: only an in-flight charge can settle');
    }
    if (status === 'succeeded') this.recordCapture(charge);
    charge.status = status;
    charge.failureCode = status === 'failed' ? 'card_declined' : null;
    charge.clientSecret = null;
  }

  requireAction(objectId: string): void {
    const charge = this.mustConfirmed(objectId);
    if (charge.status !== 'processing' && charge.status !== 'requires_action') {
      throw new Error('fake: only an in-flight charge can require verification');
    }
    charge.status = 'requires_action';
    charge.failureCode = 'authentication_required';
    charge.clientSecret = objectId + '_secret_sandbox';
  }

  revealFee(objectId: string): void {
    this.hiddenFees.delete(objectId);
  }

  async createRefund(request: RefundRequest, guard?: RefundDispatchGuard): Promise<RefundSnapshot> {
    const { remedyKey, chargeObjectId, amountMinor, refundAttemptId, currency } = request;
    const operationKey = request.operationKey ?? remedyKey;
    assertMinor(amountMinor);
    if (amountMinor <= 0) throw new RangeError('fake: refund amount must be positive');
    if (!remedyKey || !operationKey || refundAttemptId === '') throw new Error('fake: missing refund identity');
    if (guard) await guard.assertCanDispatch();

    const known = this.refundDispatches.get(operationKey);
    if (known) {
      if (!isDeepStrictEqual(known.request, request)) throw new Error('fake: refund key used with a different request');
      this.calls.createRefund.push({ ...request });
      if (known.objectId) return { ...this.mustRefund(known.objectId) };
    }

    const charge = this.mustCharge(chargeObjectId);
    if (charge.status !== 'succeeded') throw new Error('fake: cannot refund a charge in status ' + charge.status);
    if (currency !== undefined && currency !== charge.currency) throw new Error('fake: refund currency does not match the charge');
    if (!known) this.assertNewRefundAttempt(request);

    const allocated = [...this.refunds.values()]
      .filter((refund) => refund.chargeObjectId === chargeObjectId && refund.status !== 'failed')
      .reduce((sum, refund) => sum + refund.amountMinor, 0);
    if (amountMinor > charge.amountMinor - allocated) throw new Error('fake: refund exceeds captured amount');

    const dispatch = known ?? { request: { ...request } };
    if (!known) {
      this.refundDispatches.set(operationKey, dispatch);
      this.latestRefundDispatch.set(remedyKey, dispatch);
      if (refundAttemptId !== undefined) this.refundAttemptIds.add(refundAttemptId);
      this.calls.createRefund.push({ ...request });
    }
    const outcome = this.refundScript.shift() ?? 'succeed';
    if (outcome === 'transport_error') {
      throw new ProviderUnavailableError('fake: refund did not reach the provider', 'not_dispatched');
    }

    const objectId = `re_fake_${this.objectIdNamespace}_${++this.seq}`;
    const refund: RefundSnapshot = {
      objectId,
      status: refundOutcomes[outcome],
      amountMinor,
      currency: charge.currency,
      chargeObjectId,
      remedyKey,
      refundAttemptId: refundAttemptId ?? null,
      operationKey,
      provider: this.name,
      account: this.account,
      environment: this.environment,
    };
    if (refund.status === 'succeeded') this.recordRefund(refund);
    this.refunds.set(objectId, refund);
    dispatch.objectId = objectId;
    if (outcome === 'lost_response' || outcome === 'lost_pending_response') {
      throw new ProviderUnavailableError('fake: refund response lost');
    }
    return { ...refund };
  }

  settleRefund(objectId: string, status: 'succeeded' | 'failed'): void {
    const refund = this.mustRefund(objectId);
    if (refund.status === status) return;
    if (refund.status !== 'pending') throw new Error('fake: only a pending refund can settle');
    if (status === 'succeeded') this.recordRefund(refund);
    refund.status = status;
  }

  async retrieveRefund(objectId: string): Promise<RefundSnapshot> {
    return { ...this.mustRefund(objectId) };
  }

  signEvent(
    type: ProviderEvent['type'],
    objectId: string,
    eventId = 'evt_fake_' + ++this.seq,
  ): { rawBody: string; headers: Record<string, string> } {
    const rawBody = JSON.stringify({ id: eventId, type, objectId, account: this.account, livemode: false });
    return { rawBody, headers: { 'content-type': 'application/json', 'x-fake-signature': this.sign(Buffer.from(rawBody)).toString('hex') } };
  }

  verifyEvent(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): ProviderEvent {
    const given = headers['x-fake-signature'];
    if (typeof given !== 'string' || !/^[\da-f]{64}$/i.test(given)) {
      throw new InvalidSignatureError('fake: missing or malformed signature');
    }
    if (!timingSafeEqual(this.sign(rawBody), Buffer.from(given, 'hex'))) {
      throw new InvalidSignatureError('fake: signature mismatch');
    }
    let body: unknown;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new InvalidSignatureError('fake: invalid event JSON');
    }
    if (typeof body !== 'object' || body === null) throw new InvalidSignatureError('fake: invalid event payload');
    const { id, type, objectId, account, livemode } = body as Record<string, unknown>;
    if (typeof id !== 'string' || !id || typeof objectId !== 'string' || !objectId
      || typeof account !== 'string' || !account || typeof livemode !== 'boolean'
      || (type !== 'charge.updated' && type !== 'refund.updated' && type !== 'other')) {
      throw new InvalidSignatureError('fake: invalid event payload');
    }
    return { eventId: id, type, objectId, account, environment: livemode ? 'live' : 'test' };
  }

  setFee(transactionId: string, feeMinor: number): void {
    const transaction = this.transactions.get(transactionId);
    if (!transaction) throw new Error('fake: unknown balance transaction ' + transactionId);
    assertMinor(feeMinor, 'fee');
    if (feeMinor < 0) throw new RangeError('fake: fee must be nonnegative');
    const netMinor = transaction.amountMinor - feeMinor;
    assertMinor(netMinor, 'net');
    transaction.feeMinor = feeMinor;
    transaction.netMinor = netMinor;
  }

  /** Invalid-input fixture for testing rejection of inconsistent provider observations. */
  overrideNet(objectId: string, deltaMinor: number): void { this.netOverrides.set(objectId, deltaMinor); }
  setReportedAt(objectId: string, at: Date): void { this.reportedAt.set(objectId, new Date(at)); }
  setAvailableAt(objectId: string, at: Date): void { this.availableAt.set(objectId, new Date(at)); }
  overrideCurrency(objectId: string, currency: string): void { this.currencyOverrides.set(objectId, currency); }

  async listTransactions(range: { from: Date; to: Date }): Promise<ProviderTransaction[]> {
    const now = this.now();
    const entries: ProviderTransaction[] = [];
    for (const transaction of this.transactions.values()) {
      const { objectId } = transaction;
      const reportedAt = this.reportedAt.get(objectId) ?? transaction.createdAt;
      const availableAt = this.availableAt.get(objectId);
      if (availableAt && now < availableAt) continue;
      if (reportedAt < range.from || reportedAt >= range.to) continue;
      entries.push({
        ...transaction,
        netMinor: transaction.netMinor + (this.netOverrides.get(objectId) ?? 0),
        currency: this.currencyOverrides.get(objectId) ?? transaction.currency,
        createdAt: new Date(reportedAt),
      });
    }
    return entries;
  }

  private mustConfirmed(objectId: string): StoredCharge['snapshot'] {
    const charge = this.mustCharge(objectId);
    if (charge.block) throw new Error('fake: this payment was never confirmed');
    return charge;
  }

  private assertReplayable(request: ChargeRequest, dispatch: ChargeDispatch): void {
    if (dispatch.block) throw new ProviderReplayUnavailableError('fake: charge key used with a different request');
    if (!isDeepStrictEqual(dispatch.request, request)) throw new Error('fake: charge key used with a different request');
    const age = this.now().getTime() - dispatch.dispatchedAt;
    if (!(age >= 0 && age < this.createReplayWindowMs)) {
      throw new ProviderReplayUnavailableError('fake: original dispatch is outside the known replay window');
    }
  }

  private assertNewRefundAttempt(request: RefundRequest): void {
    const { remedyKey, refundAttemptId } = request;
    if (refundAttemptId !== undefined && this.refundAttemptIds.has(refundAttemptId)) {
      throw new Error('fake: refund attempt already has an operation key');
    }
    const previous = this.latestRefundDispatch.get(remedyKey);
    if (!previous) return;
    if (!previous.objectId || this.mustRefund(previous.objectId).status !== 'failed') {
      throw new Error('fake: previous refund attempt has not failed');
    }
    if (refundAttemptId === undefined || previous.request.chargeObjectId !== request.chargeObjectId
      || previous.request.amountMinor !== request.amountMinor) {
      throw new Error('fake: remedy used with a different request');
    }
  }

  private now(): Date {
    return this.opts.now ? this.opts.now() : new Date();
  }

  private sign(body: Buffer): Buffer {
    return createHmac('sha256', this.opts.webhookSecret ?? 'whsec_fake_local').update(body).digest();
  }

  private mustCharge(objectId: string): StoredCharge['snapshot'] {
    const charge = this.charges.get(objectId);
    if (!charge) throw new Error('fake: unknown charge ' + objectId);
    return charge.snapshot;
  }

  private mustRefund(objectId: string): RefundSnapshot {
    const refund = this.refunds.get(objectId);
    if (!refund) throw new Error('fake: unknown refund ' + objectId);
    return refund;
  }

  private chargeSnapshot(objectId: string): ChargeSnapshot {
    const charge = this.mustCharge(objectId);
    const transaction = this.transactions.get(transactionIdFor(objectId));
    return { ...charge, feeMinor: this.hiddenFees.has(objectId) ? null : transaction?.feeMinor ?? null };
  }

  private recordCapture(charge: StoredCharge['snapshot']): void {
    assertMinor(this.feeFixedMinor, 'fixed fee');
    if (this.feeFixedMinor < 0) throw new RangeError('fake: fixed fee must be nonnegative');
    const feeMinor = applyBps(charge.amountMinor, this.feeBps) + this.feeFixedMinor;
    assertMinor(feeMinor, 'fee');
    this.recordTransaction(charge.objectId, 'charge', charge.amountMinor, feeMinor, charge.currency);
  }

  private recordRefund(refund: RefundSnapshot): void {
    this.recordTransaction(refund.objectId, 'refund', -refund.amountMinor, 0, refund.currency);
  }

  private recordTransaction(
    objectId: string,
    kind: ProviderTransaction['kind'],
    amountMinor: number,
    feeMinor: number,
    currency: string,
  ): void {
    const transactionId = transactionIdFor(objectId);
    this.transactions.set(transactionId, {
      transactionId, objectId, kind, amountMinor, feeMinor, netMinor: amountMinor - feeMinor, currency,
      createdAt: new Date(this.now()),
    });
  }
}

/** Isolated per sandbox instance. A lost reply never authorizes a second debit.
 * Missing records are unknown, including after restarting this in-memory adapter. */
export class FakeSubscriptionGateway implements WebsiteGateway {
  readonly mode = 'fake';
  readonly account = 'fake-subscriptions';
  private readonly receipts = new Map<string, { request:WebsiteRequest; evidenceRef:string; decidedAt:string }>();

  constructor(private readonly clock: { now():Date }) {}

  readonly enrollment = {
    mode:'fake' as const,
    charge: async (request:Omit<WebsiteRequest,'account'>) => {
      const proof=await this.issue({...request,account:this.account},'fake:first:'+request.invoiceId);
      if (!proof) return;
      const {account:_, ...enrollment}=proof;
      return enrollment;
    },
  };

  async charge(request:WebsiteRequest) {
    return this.issue(request,'fake:website:'+request.attemptId);
  }

  private async issue(request:WebsiteRequest,expected:string) {
    if (request.account !== this.account || request.requestRef !== expected) {
      throw new Error('invalid subscription scope');
    }
    if (!this.receipts.has(request.requestRef)) {
      this.receipts.set(request.requestRef,{
        request:{ ...request }, evidenceRef:'fake:'+randomUUID(), decidedAt:this.clock.now().toISOString(),
      });
    }
    return this.lookup(request);
  }

  async lookup(request:WebsiteRequest) {
    const item = this.receipts.get(request.requestRef);
    if (!item) return;
    if (!isDeepStrictEqual(request,item.request)) throw new Error('subscription request mismatch');
    return { ...item.request, evidenceRef:item.evidenceRef, decidedAt:item.decidedAt, outcome:'settled' as const };
  }
}
