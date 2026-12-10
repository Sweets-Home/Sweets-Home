import { z } from 'zod';
import { hasValidExpectedContents, matchesCheckoutResult, matchesResultIdentity, readBoundPurchaseConflict } from './checkout-binding';
import { ApiError } from './client';
import type { BuyerState, CheckoutCart, PendingCheckout, StoredCheckoutResult } from './checkout-store';
import { purchaseIntentId } from './ids';
import { CheckoutResult, CheckoutRevision, IntentBodyChanged, FulfillmentInput } from './schemas';

// A technical budget for local decoding. Checkout rate and basket policy are owned by the server.
const maxTextUnits = 2 * 1024 * 1024;
const maxNodes = 100_000;
const maxDepth = 24;

export function invalidCheckoutStorage(): never {
  throw new ApiError(0, 'checkout_storage_invalid');
}

function checkBudget(value: unknown): void {
  let nodes = maxNodes;
  let text = maxTextUnits;
  const visiting = new Set<object>();

  function visit(entry: unknown, depth: number): void {
    if (--nodes < 0 || depth > maxDepth) invalidCheckoutStorage();
    if (typeof entry === 'string') {
      text -= entry.length;
      if (text < 0) invalidCheckoutStorage();
      return;
    }
    if (entry === null || entry === undefined || typeof entry === 'boolean' || typeof entry === 'number') return;
    if (typeof entry !== 'object' || visiting.has(entry)) invalidCheckoutStorage();

    visiting.add(entry);
    if (Array.isArray(entry)) {
      if (entry.length > nodes) invalidCheckoutStorage();
      for (let i = 0; i < entry.length; i++) {
        if (!Object.hasOwn(entry, i)) invalidCheckoutStorage();
        visit(entry[i], depth + 1);
      }
    } else {
      const prototype = Object.getPrototypeOf(entry);
      if (prototype !== Object.prototype && prototype !== null) invalidCheckoutStorage();
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        text -= key.length;
        if (text < 0) invalidCheckoutStorage();
        visit((entry as Record<string, unknown>)[key], depth + 1);
      }
    }
    visiting.delete(entry);
  }
  visit(value, 0);
}

const identifier = z.string().min(1);
const counter = z.number().int().positive();
const purchaseDraft = z.strictObject({
  cartId: z.uuid(), marketId: identifier, version: counter, generation: counter,
});
const cartLine = z.strictObject({
  listingId: identifier, versionId: identifier, makerId: identifier, makerName: z.string(),
  title: z.string(), unitPriceMinor: z.number().int().nonnegative(), currency: identifier, quantity: counter,
  fulfillment: FulfillmentInput.optional(),
  pickupLocality: z.string().refine((locality) => locality.trim().length > 0).optional(),
}).refine((line) => !Object.hasOwn(line, 'pickupLocality') || line.pickupLocality !== undefined);
const cartSchema = purchaseDraft.extend({
  lines: z.array(cartLine),
  repeatOf: z.uuid().optional(),
});
const offerRef = z.strictObject({ offerId: z.uuid(), digest: z.string().min(16).max(128) });
const checkoutBody = z.strictObject({
  marketId: identifier, clientIntentId: z.uuid(), basketDigest: z.string().regex(/^[a-f0-9]{64}$/),
  paymentMethodRef: z.string().min(3).max(255).optional(),
  offers: z.array(offerRef).min(1).max(10),
  revises: z.strictObject(CheckoutRevision.shape).optional(),
  repeatOf: z.uuid().optional(),
});
// Match the command header rule and reject values that Fetch cannot send unchanged.
const savedIdempotencyKey = z.string().min(8).max(200).refine((key) =>
  !key.includes(',') && !/[^\t\x20-\x7e\x80-\xff]/.test(key) && !/^[ \t]|[ \t]$/.test(key),
);
const pending = z.strictObject({
  key: savedIdempotencyKey, startedAt: z.iso.datetime({ offset: true }), draft: purchaseDraft, body: checkoutBody,
  expectedBasketContentsDigest: CheckoutResult.shape.basketContentsDigest,
});
const receipt = z.union([
  z.strictObject({ attempt: pending, result: CheckoutResult }),
  z.strictObject({
    attempt: pending, conflict: z.strictObject({
      status: z.literal(409),
      code: z.enum(['intent_body_changed', 'purchase_in_progress']),
      details: z.record(z.string(), z.unknown()),
    }),
  }),
]);
const buyerRecord = z.strictObject({
  version: z.literal(1), carts: z.array(z.tuple([identifier, cartSchema])),
  pending: pending.nullable(), results: z.array(z.tuple([identifier, receipt])),
});

export type StoredBuyerState = z.infer<typeof buyerRecord>;

function matchesAttempt(personId: string, attempt: PendingCheckout): boolean {
  const { draft, body } = attempt;
  if (!hasValidExpectedContents(attempt)
    || draft.marketId !== body.marketId || purchaseIntentId(personId, draft, body.revises) !== body.clientIntentId
    || body.repeatOf === body.clientIntentId || new Set(body.offers.map((offer) => offer.offerId)).size !== body.offers.length) return false;
  if (!body.revises) return true;
  return body.repeatOf === undefined && body.offers.length === 1 && body.offers[0].digest === body.revises.offerDigest;
}

function matchesReceipt(personId: string, intentId: string, record: StoredCheckoutResult): boolean {
  const { body } = record.attempt;
  if (body.clientIntentId !== intentId || !matchesAttempt(personId, record.attempt)) return false;
  if ('result' in record) return matchesCheckoutResult(body, record.result);
  const { details } = record.conflict;
  if (record.conflict.code === 'purchase_in_progress') {
    return readBoundPurchaseConflict(record.attempt, details) !== null;
  }
  const parsed = IntentBodyChanged.safeParse(details);
  if (!parsed.success || parsed.data.clientIntentId !== intentId) return false;
  if (details.purchase === undefined) return true;
  const purchase = CheckoutResult.safeParse(details.purchase);
  return purchase.success && purchase.data.claimedBy === undefined && matchesResultIdentity(body, purchase.data);
}

// Validate without replacing the stored value. Recovery keeps the original request and key.
function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  checkBudget(value);
  if (!schema.safeParse(value).success) invalidCheckoutStorage();
  return value as T;
}

export function checkedCart(marketId: string, value: unknown): CheckoutCart {
  const cart = checked(cartSchema, value);
  return cart.marketId === marketId ? cart : invalidCheckoutStorage();
}

export function checkedPending(personId: string, value: unknown): PendingCheckout {
  const attempt = checked(pending, value);
  return matchesAttempt(personId, attempt) ? attempt : invalidCheckoutStorage();
}

export function checkedReceipt(personId: string, intentId: string, value: unknown): StoredCheckoutResult {
  const saved = checked(receipt, value);
  return matchesReceipt(personId, intentId, saved) ? saved : invalidCheckoutStorage();
}

function checkedBuyerRecord(personId: string, value: unknown): StoredBuyerState {
  const stored = checked(buyerRecord, value);
  const markets = new Set<string>();
  for (const [marketId, cart] of stored.carts) {
    if (cart.marketId !== marketId || markets.has(marketId)) invalidCheckoutStorage();
    markets.add(marketId);
  }
  const attempts = new Set<string>();
  for (const [intentId, result] of stored.results) {
    if (attempts.has(intentId) || !matchesReceipt(personId, intentId, result)) invalidCheckoutStorage();
    attempts.add(intentId);
  }
  if (stored.pending && (!markets.has(stored.pending.draft.marketId) || !matchesAttempt(personId, stored.pending))) {
    invalidCheckoutStorage();
  }
  return stored;
}

export function readBuyerState(personId: string, text: string | null): BuyerState | undefined {
  if (text === null) return undefined;
  if (typeof text !== 'string' || text.length > maxTextUnits) invalidCheckoutStorage();
  let value: unknown;
  try { value = JSON.parse(text); } catch { invalidCheckoutStorage(); }
  const stored = checkedBuyerRecord(personId, value);
  return { carts: new Map(stored.carts), pending: stored.pending, results: new Map(stored.results) };
}

export function writeBuyerState(personId: string, state: BuyerState): string {
  const stored = checkedBuyerRecord(personId, {
    version: 1, carts: [...state.carts], pending: state.pending, results: [...state.results],
  });
  const text = JSON.stringify(stored);
  if (text.length > maxTextUnits) invalidCheckoutStorage();
  return text;
}
