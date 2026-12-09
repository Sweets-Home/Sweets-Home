import { z } from 'zod';
import { randomId } from './ids';
import * as S from './schemas';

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

export function createApiClient(opts: ClientOptions) {
  const doFetch = opts.fetchImpl ?? fetch;
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');

  async function request<T>(method: 'GET' | 'POST' | 'PUT', path: string, schema: z.ZodType<T>, body?: unknown, call: WriteOptions = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const token = opts.getToken();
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
    return schema.parse(json);
  }
  const q = encodeURIComponent;
  const intentPath = (clientIntentId: string) => `/v1/checkout-intents/${q(clientIntentId)}`;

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
    ops: {
      pause: (marketId: string, reason: string) => request('POST', `/v1/ops/markets/${q(marketId)}/pause`, S.Market, { reason }),
      resume: (marketId: string, reason: string) => request('POST', `/v1/ops/markets/${q(marketId)}/resume`, S.Market, { reason }),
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
      moneyTrail: (orderId: string) => request('GET', `/v1/ops/orders/${q(orderId)}/money-trail`, S.MoneyTrail),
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
