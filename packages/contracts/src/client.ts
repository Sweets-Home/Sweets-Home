import { z } from 'zod';
import * as Runs from './payout-run';
import { randomId } from './ids';
import * as S from './schemas';
import * as Cases from './cases';
import * as Governance from './governance';
import * as Missing from './missing-items';
import * as Payouts from './payouts';
import * as Credit from './mixed-credit';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details: Record<string, unknown> = {}) {
    super(code);
    this.name = 'ApiError';
  }
}

export interface ClientOptions {
  baseUrl: string;
  getToken: () => string | null;
  fetchImpl?: typeof fetch;
  newKey?: () => string;
  /** Runs after the body is read and before exposing the response to the caller. */
  checkResponse?: (response: { status: number; authenticated: boolean }) => void;
}

export const newIdempotencyKey = randomId;

export interface PreviewRequest {
  marketId: string;
  sellers: { makerId: string; fulfillment?: S.FulfillmentInput; lines: { listingVersionId: string; quantity: number }[] }[];
}

/** An accepted basket and offer references only. Card data stays with the payment provider. */
export interface CheckoutRequest {
  marketId: string;
  clientIntentId: string;
  basketDigest: string;
  paymentMethodRef?: string;
  offers: { offerId: string; digest: string }[];
  revises?: S.CheckoutRevision;
  repeatOf?: string;
}

const errorEnvelope = z.object({ error: z.object({ code: z.string() }).passthrough() });
const checkoutIntentId = z.string().uuid();
type WriteOptions = { idempotencyKey?: string };
type CheckoutAttentionOptions = { idempotencyKey: string };
export interface CommandOptions { idempotencyKey: string }

function validated<T>(schema: z.ZodType<T>, input: unknown) {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new ApiError(422, 'invalid_request');
  return parsed.data;
}
const pathId = (id: string) => validated(z.uuid().toLowerCase(), id);
function bound<T>(value: T, matches: boolean) {
  if (!matches) throw new ApiError(0, 'response_identity_mismatch');
  return value;
}

function caseActionResult(action: Cases.CaseAction, status: Cases.CaseReceipt['status']) {
  switch (action.type) {
    case 'statement': return status !== 'closed';
    case 'assess_safety': return status === 'assessed';
    case 'execute': return status === 'verifying';
    case 'decide':
      if (action.outcome === 'maker_debit') return status === 'awaiting_finance' || status === 'awaiting_maker';
      return status === (action.outcome === 'owed' ? 'verifying' : 'decided');
    case 'finance_review': return status === 'awaiting_maker';
    case 'withdraw': return status === 'open';
    case 'release':
    case 'accept': return status === 'awaiting_execution';
    case 'object':
    case 'appeal':
    case 'reopen': return status === 'under_review';
    case 'review':
      // A joint vote may still need the other founder or agreement.
      if (status === 'under_review') return true;
      return action.outcome === 'reverse' ? status === 'reversed'
        : ['decided','verifying','awaiting_maker','awaiting_execution'].includes(status);
    case 'close': return status === 'closed';
  }
}

export function createApiClient(opts: ClientOptions) {
  const doFetch = opts.fetchImpl ?? fetch;
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');

  async function request<T>(method: 'GET' | 'POST' | 'PUT', path: string, schema: z.ZodType<T>, body?: unknown,
    call: WriteOptions = {}, authenticated = false, expectedStatus?: number): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const token = opts.getToken();
    if (authenticated && !token) throw new ApiError(401, 'unauthenticated');
    if (token) headers.authorization = `Bearer ${token}`;
    const init: RequestInit = { method, headers };
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      headers['idempotency-key'] = call.idempotencyKey ?? (opts.newKey ?? newIdempotencyKey)();
      init.body = JSON.stringify(body ?? {});
    }

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, init);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(0, 'network_error');
    }
    const json: unknown = await response.json().catch(() => null);
    opts.checkResponse?.({ status: response.status, authenticated: Boolean(token) });
    if (!response.ok) {
      const parsed = errorEnvelope.safeParse(json);
      if (!parsed.success) throw new ApiError(response.status, 'internal_error');
      throw new ApiError(response.status, parsed.data.error.code, parsed.data.error);
    }
    if (expectedStatus !== undefined && response.status !== expectedStatus) throw new ApiError(0, 'invalid_response');
    if (!authenticated) return schema.parse(json);
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new ApiError(0, 'invalid_response');
    return parsed.data;
  }
  const q = encodeURIComponent;
  const intentPath = (clientIntentId: string) => `/v1/checkout-intents/${q(clientIntentId)}`;

  const read = <T>(path: string, schema: z.ZodType<T>) => request('GET', path, schema, undefined, {}, true);
  function command<T>(path: string, schema: z.ZodType<T>, body: unknown, call: CommandOptions, expectedStatus?: number) {
    const key = call?.idempotencyKey;
    // Preserve the exact caller key. Reject characters a transport could trim, fold or combine.
    if (typeof key !== 'string' || !/^[\x20-\x2b\x2d-\x7e]{8,200}$/.test(key) || key.trim() !== key) {
      throw new ApiError(422, 'idempotency_key_required');
    }
    return request('POST', path, schema, body, { idempotencyKey: key }, true, expectedStatus);
  }
  const creditQuery = (scope: Credit.CreditScope) => '?marketId=' + scope.marketId + '&currency=' + scope.currency;
  async function selectCredit(kind: 'release' | 'apply', orderId: string, body: Credit.CreditSelection, call: CommandOptions) {
    const selection = validated(Credit.CreditSelection, body);
    const path = (kind === 'apply' ? '/v1/ops/orders/' : '/v1/orders/') + pathId(orderId) + '/credit/' + kind;
    const receipt = await command(path, Credit.CreditReceipt, selection, call);
    return bound(receipt, receipt.kind === kind && receipt.reservationId === selection.reservationId);
  }
  const desk = (target: Payouts.PayoutTarget) => {
    const { marketId, makerId } = validated(Payouts.PayoutTarget, target);
    return '/v1/ops/markets/' + marketId + '/makers/' + makerId + '/payouts';
  };
  async function payoutStatement<T extends Payouts.PayoutTarget>(
    target: Payouts.PayoutTarget, path: string, schema: z.ZodType<T>,
  ) {
    const { marketId, makerId } = validated(Payouts.PayoutTarget, target);
    const result = await read(path, schema);
    return bound(result, result.marketId === marketId && result.makerId === makerId);
  }
  async function caseDetails<A extends Cases.CaseAudience>(caseId: string, audience: A): Promise<Cases.CaseDetail<A>> {
    const id = pathId(caseId);
    if (!Object.hasOwn(Cases.CaseDetails, audience)) throw new ApiError(422, 'invalid_request');
    const result = await read<Cases.CaseDetail>(`/v1/cases/${id}`, Cases.CaseDetails[audience]);
    return bound(result, result.caseId === id) as Cases.CaseDetail<A>;
  }
  async function makerStatement(requestId: string, kind: 'response' | 'appeal',
    body: Governance.SuspensionStatement, call: CommandOptions) {
    const id = pathId(requestId);
    const result = await command(`/v1/makers/me/suspensions/${id}/${kind}s`, Governance.SuspensionReceipt,
      validated(Governance.SuspensionStatement, body), call);
    return bound(result, result.requestId === id && result.recorded === kind);
  }

  async function payoutRun<T extends Runs.ScheduledPayoutRun | Runs.QueuedPayoutRun>(
    action: 'schedule' | 'start', target: Runs.PayoutRunStartTarget, schema: z.ZodType<T>, call: CommandOptions,
  ) {
    // The server derives scope and amount. A mismatch can follow a committed command.
    const { makerId, runDate } = target;
    const receipt = await command('/v1/ops/payout-runs', schema, { makerId, runDate, action },
      call, action === 'schedule' ? 200 : 202);
    return bound(receipt, receipt.makerId === makerId && receipt.marketId === target.marketId &&
      receipt.runDate === runDate && receipt.netMinor === target.netMinor &&
      receipt.cutoffAt === target.cutoffAt && receipt.runAt === target.runAt &&
      (!('batchId' in target) || (receipt.batchId === target.batchId && receipt.scheduledAt === target.scheduledAt)));
  }

  async function resolveCheckoutAttention(childId: string, action: 'admit' | 'reject',
    body: { marketId: string; reason?: string }, call: CheckoutAttentionOptions) {
    const key = call?.idempotencyKey;
    if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',') || key.trim() !== key) {
      throw new ApiError(422, 'idempotency_key_required');
    }
    const result = await request('POST', `/v1/ops/payment-review/checkout-children/${q(childId)}/${action}`,
      S.CheckoutAttentionResolution, body, call);
    if (result.childId !== childId || (action === 'reject' && result.status !== 'rejected')) {
      throw new ApiError(0, 'checkout_attention_identity_mismatch');
    }
    return result;
  }

  return {
    health: () => request('GET', '/health', S.Health),
    personas: () => request('GET', '/v1/dev/personas', S.Personas),
    signIn: (personId: string) => request('POST', '/v1/dev/sessions', S.Session, { personId }),
    accountLogin: (body: { email: string; password: string }) => request('POST', '/v1/auth/login', S.AccountSession, body),
    accountSignup: (body: { email: string; password: string; displayName: string; preferredLanguage?: 'en' | 'ar' }) => request('POST', '/v1/auth/signup', S.AccountSession, body),
    accountLogout: () => request('POST', '/v1/auth/logout', z.object({ signedOut: z.literal(true) }), {}),
    fulfillmentOptions: (makerId: string) => request('GET', `/v1/makers/${q(makerId)}/fulfillment`, S.FulfillmentOptions),
    updateFulfillment: (body: { enabled: boolean; listingIds: string[]; postalCodes: string[]; feeMinor: number; etaMinutes: number }) => request('PUT', '/v1/maker/fulfillment', z.object({ makerId: z.string(), enabled: z.boolean(), listingIds: z.array(z.string()), postalCodes: z.array(z.string()), feeMinor: z.number(), etaMinutes: z.number(), revision: z.number() }), body),
    me: () => request('GET', '/v1/me', S.Me),
    ownedMaker: () => request('GET', '/v1/makers/me', S.OwnedMaker),
    market: (id: string) => request('GET', `/v1/markets/${q(id)}`, S.Market),
    discovery: (marketId: string, text?: string) => request('GET', `/v1/discovery?marketId=${q(marketId)}${text ? `&q=${q(text)}` : ''}`, S.Discovery),
    listing: (id: string) => request('GET', `/v1/listings/${q(id)}`, S.PublicListing),
    setupPayment: () => request('POST', '/v1/payment-methods/setup', S.PaymentSetup, {}),
    completePayment: (setupId: string) => request('POST', '/v1/payment-methods/complete', z.object({ paymentMethodRef: z.string() }), { setupId }),
    preview: (body: PreviewRequest) => request('POST', '/v1/checkout/preview', S.Preview, body),
    checkout: (body: CheckoutRequest, call: WriteOptions = {}) => request('POST', '/v1/checkouts', S.CheckoutResult, body, call),
    intents: (cursor?: string) => request('GET', `/v1/checkout-intents${cursor ? `?cursor=${q(cursor)}` : ''}`, S.IntentList),
    intent: (clientIntentId: string) => request('GET', intentPath(clientIntentId), S.CheckoutResult),
    checkoutReceipt: async (lookup: string, clientIntentId: string) => {
      if (!checkoutIntentId.safeParse(clientIntentId).success || lookup !== intentPath(clientIntentId)) {
        throw new ApiError(0, 'invalid_checkout_lookup');
      }
      return request('GET', lookup, S.CheckoutResult);
    },
    recentIntents: (digest: string) => request('GET', `/v1/checkout-intents/recent?digest=${q(digest)}`, S.RecentIntents),
    orders: () => request('GET', '/v1/orders', z.object({ orders: z.array(S.Order) })),
    order: (id: string) => request('GET', `/v1/orders/${q(id)}`, S.Order),
    cancel: (id: string, expectedVersion: number) => request('POST', `/v1/orders/${q(id)}/cancel`, S.Order, { expectedVersion }),
    retryPayment: (id: string, paymentMethodRef?: string) => request('POST', `/v1/orders/${q(id)}/payment-retry`, S.AcceptResult, paymentMethodRef ? { paymentMethodRef } : {}),
    paymentAction: (id: string) => request('GET', `/v1/orders/${q(id)}/payment-action`, S.PaymentAction),
    completePaymentAction: (id: string) => request('POST', `/v1/orders/${q(id)}/payment-action/complete`, S.Operation202, {}),
    handoffCode: (id: string) => request('GET', `/v1/orders/${q(id)}/handoff-code`, z.object({ code: z.string() })),
    confirmHandoff: (id: string) => request('POST', `/v1/orders/${q(id)}/handoffs/confirm`, S.HandoffConfirmResult, {}),
    makerQueue: () => request('GET', '/v1/maker/orders', z.object({ orders: z.array(S.Order) })),
    makerCancel: (id: string, expectedVersion: number, reason: string, disposition: 'return_to_stock' | 'waste') =>
      request('POST', `/v1/orders/${q(id)}/maker-cancel`, S.Order, { expectedVersion, reason, disposition }),
    startDelivery: (id: string, expectedVersion: number) => request('POST', `/v1/orders/${q(id)}/start-delivery`, S.Order, { expectedVersion }),
    accept: (id: string, expectedVersion: number) => request('POST', `/v1/orders/${q(id)}/accept`, S.AcceptResult, { expectedVersion }),
    decline: (id: string, expectedVersion: number, reason: string) => request('POST', `/v1/orders/${q(id)}/decline`, S.Order, { expectedVersion, reason }),
    submitCode: (id: string, code: string) => request('POST', `/v1/orders/${q(id)}/handoffs/code`, S.HandoffCodeResult, { code }),
    statement: () => request('GET', '/v1/maker/statement', S.Statement),
    creditBalance: async (scope: Credit.CreditScope) =>
      read('/v1/credit/balance' + creditQuery(validated(Credit.CreditScope, scope)), Credit.CreditBalance),
    orderCredit: async (orderId: string, scope: Credit.CreditScope) => {
      const id = pathId(orderId);
      const target = validated(Credit.CreditScope, scope);
      const result = await read('/v1/orders/' + id + '/credit' + creditQuery(target), Credit.OrderCredit);
      return bound(result, result.orderId === id && result.marketId === target.marketId);
    },
    reserveCredit: async (orderId: string, body: Credit.CreditReserve, call: CommandOptions) => {
      const reserve = validated(Credit.CreditReserve, body);
      const receipt = await command('/v1/orders/' + pathId(orderId) + '/credit/reserve', Credit.CreditReceipt, reserve, call);
      return bound(receipt, receipt.kind === 'reserve' && receipt.amountMinor === reserve.amountMinor);
    },
    releaseCredit: (orderId: string, body: Credit.CreditSelection, call: CommandOptions) =>
      selectCredit('release', orderId, body, call),
    makerPayouts: (target: Payouts.PayoutTarget) => payoutStatement(target, '/v1/maker/payouts', Payouts.MakerPayouts),
    confirmMissingItem: async (orderId: string, body: Missing.MissingItemClaim, call: CommandOptions) => {
      const claim = validated(Missing.MissingItemClaim, body);
      const result = await command(`/v1/orders/${pathId(orderId)}/missing-items`, Missing.MissingItemReceipt, claim, call);
      return bound(result, 'quantity' in claim ? result.allocation?.quantity === claim.quantity : !result.allocation);
    },
    openCase: async (orderId: string, body: Cases.CaseIntake, call: CommandOptions) => {
      const intake = validated(Cases.CaseIntake, body);
      const result = await command(`/v1/orders/${pathId(orderId)}/cases`, Cases.CaseReceipt, intake, call);
      return bound(result, result.version === 1 && result.status === (intake.issue === 'safety' ? 'escalated' : 'open'));
    },
    orderCases: async (orderId: string) => {
      const id = pathId(orderId);
      const result = await read(`/v1/orders/${id}/cases`, Cases.CaseList);
      return bound(result, result.cases.every(c => c.orderId === id));
    },
    caseDetails,
    caseAction: async (caseId: string, body: Cases.CaseAction, call: CommandOptions) => {
      const id = pathId(caseId);
      const action = validated(Cases.CaseAction, body);
      const result = await command(`/v1/cases/${id}/actions`, Cases.CaseReceipt, action, call);
      return bound(result, result.caseId === id && result.version === action.expectedVersion + 1
        && caseActionResult(action, result.status));
    },
    suspension: async (requestId: string) => {
      const id = pathId(requestId);
      const result = await read(`/v1/makers/me/suspensions/${id}`, Governance.SuspensionNotice);
      return bound(result, result.requestId === id);
    },
    respondToSuspension: (requestId: string, body: Governance.SuspensionStatement, call: CommandOptions) =>
      makerStatement(requestId, 'response', body, call),
    appealSuspension: (requestId: string, body: Governance.SuspensionStatement, call: CommandOptions) =>
      makerStatement(requestId, 'appeal', body, call),
    ops: {
      applyCredit: (orderId: string, body: Credit.CreditSelection, call: CommandOptions) =>
        selectCredit('apply', orderId, body, call),
      payouts: async (target: Payouts.PayoutTarget) => payoutStatement(target, desk(target), Payouts.FinancePayouts),
      setPayoutCycle: async (target: Payouts.PayoutTarget, body: Payouts.PayoutCycle, call: CommandOptions) => {
        const cycle = validated(Payouts.PayoutCycle, body);
        const result = await command(desk(target) + '/cycles', Payouts.PayoutCycleReceipt, cycle, call);
        return bound(result, result.version === cycle.version);
      },
      holdPayout: async (target: Payouts.PayoutTarget, body: Payouts.PayoutSafeguard, call: CommandOptions) =>
        command(desk(target) + '/safeguards', Payouts.PayoutHoldReceipt, validated(Payouts.PayoutSafeguard, body), call),
      payoutSafeguard: async (target: Payouts.PayoutTarget, holdId: string) => {
        const id = pathId(holdId);
        const result = await read(desk(target) + '/safeguards/' + id, Payouts.PayoutHold);
        return bound(result, result.holdId === id);
      },
      releasePayout: async (target: Payouts.PayoutTarget, holdId: string, body: Payouts.PayoutRelease, call: CommandOptions) => {
        const id = pathId(holdId);
        const result = await command(desk(target) + '/safeguards/' + id + '/release', Payouts.PayoutReleaseReceipt,
          validated(Payouts.PayoutRelease, body), call);
        return bound(result, result.holdId === id);
      },
      cases: async (marketId: string) => read(`/v1/ops/cases?marketId=${pathId(marketId)}`, Cases.CaseList),
      proposeGovernance: async (body: Governance.GovernanceProposal, call: CommandOptions) => {
        const result = await command('/v1/ops/governance', Governance.GovernanceReceipt,
          validated(Governance.GovernanceProposal, body), call);
        return bound(result, result.phase === 'initial' && result.status === 'pending' && !result.disagreement);
      },
      governance: async (requestId: string) => {
        const id = pathId(requestId);
        const result = await read(`/v1/ops/governance/${id}`, Governance.GovernanceReview);
        return bound(result, result.requestId === id);
      },
      decideGovernance: async (requestId: string, body: Governance.GovernanceDecision, call: CommandOptions) => {
        const id = pathId(requestId);
        const decision = validated(Governance.GovernanceDecision, body);
        const result = await command(`/v1/ops/governance/${id}/decisions`, Governance.GovernanceReceipt, decision, call);
        const joint = decision.decision === 'lift' || decision.decision === 'uphold';
        return bound(result, result.requestId === id && result.termsHash === decision.termsHash
          && (result.phase === 'joint_reconsideration') === joint && Governance.matchesVote(decision.decision, result.status));
      },
      pause: (marketId: string, reason: string) => request('POST', `/v1/ops/markets/${q(marketId)}/pause`, S.Market, { reason }),
      resume: (marketId: string, reason: string) => request('POST', `/v1/ops/markets/${q(marketId)}/resume`, S.Market, { reason }),
      schedulePayoutRun: async (target: Runs.PayoutRunTarget, call: CommandOptions) =>
        payoutRun('schedule', validated(Runs.PayoutRunTarget, target), Runs.ScheduledPayoutRun, call),
      startPayoutRun: async (target: Runs.PayoutRunStartTarget, call: CommandOptions) =>
        payoutRun('start', validated(Runs.PayoutRunStartTarget, target), Runs.QueuedPayoutRun, call),
      paymentReview: async (marketId: string, options?: { view: 'finance' }) => {
        const suffix = options?.view === 'finance' ? '&view=finance' : '';
        const inbox = await request('GET', `/v1/ops/payment-review?marketId=${q(marketId)}${suffix}`, S.PaymentReview);
        if (inbox.checkoutAttention?.some((entry) => entry.marketId !== marketId)) {
          throw new ApiError(0, 'checkout_attention_identity_mismatch');
        }
        return inbox;
      },
      admitCheckoutAttention: (marketId: string, childId: string, call: CheckoutAttentionOptions) =>
        resolveCheckoutAttention(childId, 'admit', { marketId }, call),
      rejectCheckoutAttention: async (marketId: string, childId: string, reason: string, call: CheckoutAttentionOptions) => {
        const cleaned = reason.trim();
        if (!cleaned || cleaned.length > 500) throw new ApiError(422, 'invalid_request');
        return resolveCheckoutAttention(childId, 'reject', { marketId, reason: cleaned }, call);
      },
      timeline: (orderId: string) => request('GET', `/v1/ops/orders/${q(orderId)}/timeline`, S.Timeline),
      moneyTrail: async (orderId: string) => {
        const trail = await read(`/v1/ops/orders/${q(orderId)}/money-trail`, S.MoneyTrail);
        return bound(trail, trail.orderId === orderId);
      },
      /** One market-local business day; the server resolves it to UTC in the market's zone (A12). */
      reconcile: (marketId: string, localDate: string) => request('POST', '/v1/ops/reconciliation/runs', S.ReconciliationRun, { marketId, localDate }),
    },
    dev: {
      clock: () => request('GET', '/v1/dev/clock', z.object({ now: z.string() })),
      advanceClock: (ms: number) => request('POST', '/v1/dev/clock/advance', z.object({ now: z.string() }), { ms }),
      drain: () => request('POST', '/v1/dev/jobs/drain', z.object({ processed: z.number() }), {}),
      approvePaymentAction: (orderId: string, outcome: 'succeeded' | 'failed') =>
        request('POST', `/v1/dev/orders/${q(orderId)}/payment-action/approve`, z.object({ outcome: z.string() }), { outcome }),
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
