import { basketDigest } from '@sah/domain';
import { ApiError, type ApiClient, type CheckoutRequest } from './client';
import {
  requireCurrentCart, type CheckoutStoreTransaction, type PendingCheckout, type PendingCheckoutStore,
} from './checkout-store';
import { purchaseIntentId, randomId, type PurchaseDraft } from './ids';
import { CheckoutResult, IntentBodyChanged, PurchaseInProgress, type CheckoutRevision, type Offer } from './schemas';

type CheckoutClient = Pick<ApiClient, 'checkout' | 'intent'>;
type OfferTerms = Pick<Offer, 'offerId' | 'digest' | 'makerId' | 'lines'>;

export interface SubmitInput {
  personId: string;
  draft: PurchaseDraft;
  revises?: CheckoutRevision;
  paymentMethodRef?: string;
  offers: readonly OfferTerms[];
}

export interface CheckoutSubmission {
  result: CheckoutResult;
  draft: PurchaseDraft;
  disposition: 'own' | 'claimed';
  resumed: boolean;
  alreadySent: boolean;
}

const definiteRejections = new Set([400, 403, 404, 409, 410, 422]);

function matchesAttempt(active: PendingCheckout | null, expected: PendingCheckout): boolean {
  return active?.key === expected.key && active.body.clientIntentId === expected.body.clientIntentId;
}

async function clearAttempt(tx: CheckoutStoreTransaction, attempt: PendingCheckout): Promise<void> {
  if (matchesAttempt(await tx.getPending(), attempt)) await tx.putPending(null);
}

function sameRevision(first: CheckoutRevision | undefined, second: CheckoutRevision | undefined): boolean {
  if (!first) return second === undefined;
  return second?.clientIntentId === first.clientIntentId
    && second.makerId === first.makerId
    && second.offerDigest === first.offerDigest;
}

function matchesResultIdentity(body: CheckoutRequest, result: CheckoutResult): boolean {
  if (result.marketId !== body.marketId || !sameRevision(body.revises, result.revises)) return false;
  if (result.claimedBy === undefined) return result.clientIntentId === body.clientIntentId;
  return Boolean(result.clientIntentId)
    && result.claimedBy === result.clientIntentId
    && result.clientIntentId !== body.clientIntentId;
}

function cardDiffers(expected: string | undefined, actual: string | undefined): boolean {
  return expected !== undefined && actual !== undefined && expected !== actual;
}

function assertCheckoutResult(body: CheckoutRequest, result: CheckoutResult): void {
  if (!matchesResultIdentity(body, result)
    || result.basketDigest !== body.basketDigest
    || (body.paymentMethodRef !== undefined && body.paymentMethodRef !== result.paymentMethodRef)) {
    throw new ApiError(0, 'checkout_identity_mismatch');
  }
}

async function settle(
  store: PendingCheckoutStore, personId: string, attempt: PendingCheckout, result: CheckoutResult,
): Promise<CheckoutResult> {
  assertCheckoutResult(attempt.body, result);
  return store.transaction(personId, async (tx) => {
    const saved = await tx.getResult(attempt.body.clientIntentId);
    if (matchesAttempt(await tx.getPending(), attempt)) {
      await tx.putResult({ attempt, result });
      await tx.putPending(null);
    } else if (saved?.attempt.key === attempt.key && 'result' in saved) {
      if (result.status === 'processing' && saved.result.status !== 'processing') return saved.result;
      if (saved.result.status === 'processing' && result.status !== 'processing') await tx.putResult({ attempt, result });
    }
    return result;
  });
}

function matchesClaim(body: CheckoutRequest, purchase: CheckoutResult): boolean {
  if (purchase.marketId !== body.marketId || !purchase.clientIntentId || purchase.clientIntentId === body.clientIntentId) return false;
  if (!body.revises) return purchase.basketDigest === body.basketDigest;
  return purchase.revises?.clientIntentId === body.revises.clientIntentId
    && purchase.revises.makerId === body.revises.makerId;
}

async function validatedConflict(
  client: CheckoutClient, attempt: PendingCheckout, error: ApiError,
): Promise<{ error: ApiError; details: Record<string, unknown> } | null> {
  if (error.code === 'purchase_in_progress') {
    const parsed = PurchaseInProgress.safeParse(error.details);
    if (!parsed.success || !matchesClaim(attempt.body, parsed.data.purchase)) return null;
    return { error, details: { ...error.details, ...parsed.data } };
  }
  if (error.code !== 'intent_body_changed') return null;

  const parsed = IntentBodyChanged.safeParse(error.details);
  if (!parsed.success || parsed.data.clientIntentId !== attempt.body.clientIntentId) return null;
  const { purchase: _unverifiedPurchase, ...serverDetails } = error.details;
  const details = { ...serverDetails, ...parsed.data };
  const purchase = await client.intent(parsed.data.clientIntentId).catch(() => undefined);
  const verified = purchase && purchase.claimedBy === undefined && matchesResultIdentity(attempt.body, purchase);
  const enriched = verified ? { ...details, purchase } : details;
  return { error: new ApiError(error.status, error.code, enriched), details: enriched };
}

async function persistConflict(
  store: PendingCheckoutStore, personId: string, attempt: PendingCheckout, conflict: ApiError,
  details = conflict.details,
): Promise<void> {
  await store.transaction(personId, async (tx) => {
    if (!matchesAttempt(await tx.getPending(), attempt)) return;
    const { status, code } = conflict;
    await tx.putResult({ attempt, conflict: { status, code, details } });
    await tx.putPending(null);
  });
}

async function rejectCheckout(
  client: CheckoutClient, store: PendingCheckoutStore, personId: string, attempt: PendingCheckout, error: unknown,
): Promise<never> {
  if (!(error instanceof ApiError) || !definiteRejections.has(error.status)) throw error;

  if (error.status === 409 && error.code === 'checkout_rejected') {
    const parsed = CheckoutResult.safeParse(error.details);
    if (parsed.success) {
      await settle(store, personId, attempt, parsed.data);
      throw error;
    }
  }

  const conflict = error.status === 409 ? await validatedConflict(client, attempt, error) : null;
  if (conflict) {
    await persistConflict(store, personId, attempt, conflict.error, conflict.details);
    throw conflict.error;
  }

  await store.transaction(personId, (tx) => clearAttempt(tx, attempt));
  throw error;
}

async function send(client: CheckoutClient, store: PendingCheckoutStore, personId: string, attempt: PendingCheckout): Promise<CheckoutResult> {
  let result: CheckoutResult;
  try {
    result = await client.checkout(attempt.body, { idempotencyKey: attempt.key });
  } catch (error) {
    return rejectCheckout(client, store, personId, attempt, error);
  }
  return settle(store, personId, attempt, result);
}

async function finish(client: CheckoutClient, store: PendingCheckoutStore, personId: string, attempt: PendingCheckout): Promise<CheckoutResult> {
  let result: CheckoutResult;
  try {
    result = await client.intent(attempt.body.clientIntentId);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404 || error.code !== 'intent_not_found') throw error;
    return send(client, store, personId, attempt);
  }
  const { body } = attempt;
  if (result.claimedBy !== undefined || !matchesResultIdentity(body, result)) {
    throw new ApiError(0, 'checkout_identity_mismatch');
  }
  const differs: IntentBodyChanged['differs'] = [];
  if (cardDiffers(body.paymentMethodRef, result.paymentMethodRef)) differs.push('payment_method');
  if (body.basketDigest !== result.basketDigest) differs.push('contents');
  if (differs.length) {
    const conflict = new ApiError(409, 'intent_body_changed', {
      clientIntentId: body.clientIntentId, differs, purchase: result,
    });
    await persistConflict(store, personId, attempt, conflict);
    throw conflict;
  }
  // The intent GET may omit a lookup path that the checkout POST includes in its receipt.
  const receipt = result.status === 'processing' && result.lookup === undefined
    ? { ...result, lookup: `/v1/checkout-intents/${encodeURIComponent(body.clientIntentId)}` }
    : result;
  return settle(store, personId, attempt, receipt);
}

function assertEquivalent(body: CheckoutRequest, attempt: PendingCheckout, purchase?: CheckoutResult): void {
  const previous = attempt.body;
  const differs: IntentBodyChanged['differs'] = [];
  if (body.paymentMethodRef !== previous.paymentMethodRef) differs.push('payment_method');
  if (body.basketDigest !== previous.basketDigest) differs.push('contents');
  const digests = (offers: CheckoutRequest['offers']) => JSON.stringify([...new Set(offers.map((offer) => offer.digest))].sort());
  if (digests(body.offers) !== digests(previous.offers)) differs.push('terms');
  if (differs.length) {
    throw new ApiError(409, 'intent_body_changed', { clientIntentId: body.clientIntentId, differs, purchase });
  }
}

function submission(result: CheckoutResult, attempt: PendingCheckout, resumed: boolean, alreadySent: boolean): CheckoutSubmission {
  return { result, draft: attempt.draft, disposition: result.claimedBy ? 'claimed' : 'own', resumed, alreadySent };
}

export async function submitCheckoutOnce(
  client: CheckoutClient, store: PendingCheckoutStore, input: SubmitInput, newKey: () => string = randomId,
): Promise<CheckoutSubmission> {
  const { personId, offers } = input;
  const { cartId, marketId, version, generation } = input.draft;
  const draft = Object.freeze({ cartId, marketId, version, generation });
  const revises = input.revises && Object.freeze({
    clientIntentId: input.revises.clientIntentId,
    makerId: input.revises.makerId,
    offerDigest: input.revises.offerDigest,
  });
  if (revises && (offers.length !== 1 || offers[0].makerId !== revises.makerId || offers[0].digest !== revises.offerDigest)) {
    throw new ApiError(422, 'invalid_checkout_revision');
  }
  const offerReferences = offers.map(({ offerId, digest }) => Object.freeze({ offerId, digest }));
  Object.freeze(offerReferences);
  const body: CheckoutRequest = {
    clientIntentId: purchaseIntentId(personId, draft, revises),
    marketId: draft.marketId,
    basketDigest: basketDigest([...offers]),
    paymentMethodRef: input.paymentMethodRef,
    offers: offerReferences,
    ...(revises && { revises }),
  };
  const claim = await store.transaction(personId, async (tx) => {
    const saved = await tx.getResult(body.clientIntentId);
    if (saved) {
      if ('conflict' in saved) {
        const { status, code, details } = saved.conflict;
        throw new ApiError(status, code, details);
      }
      assertEquivalent(body, saved.attempt, saved.result);
      return { kind: 'saved', ...saved } as const;
    }
    const pending = await tx.getPending();
    if (pending) {
      if (pending.body.clientIntentId === body.clientIntentId) assertEquivalent(body, pending);
      return { kind: 'pending', attempt: pending } as const;
    }
    const cart = await requireCurrentCart(tx, draft);
    const attempt: PendingCheckout = Object.freeze({
      key: newKey(), startedAt: new Date().toISOString(), draft,
      body: Object.freeze({ ...body, ...(!revises && cart.repeatOf && { repeatOf: cart.repeatOf }) }),
    });
    await tx.putPending(attempt);
    return { kind: 'new', attempt } as const;
  });

  if (claim.kind === 'saved') return submission(claim.result, claim.attempt, false, true);
  if (claim.kind === 'new') return submission(await send(client, store, personId, claim.attempt), claim.attempt, false, false);

  const result = await finish(client, store, personId, claim.attempt);
  const same = claim.attempt.body.clientIntentId === body.clientIntentId;
  return submission(result, claim.attempt, !same, same);
}

export async function resumePendingCheckout(
  client: CheckoutClient, store: PendingCheckoutStore, personId: string,
): Promise<CheckoutSubmission | null> {
  const attempt = await store.transaction(personId, (tx) => tx.getPending());
  if (!attempt) return null;
  return submission(await finish(client, store, personId, attempt), attempt, true, true);
}

export async function pollCheckoutReceipt(
  client: Pick<ApiClient, 'checkoutReceipt'>, receipt: CheckoutResult,
): Promise<CheckoutResult> {
  if (receipt.status !== 'processing') return receipt;
  if (!receipt.lookup) throw new ApiError(0, 'invalid_checkout_lookup');
  const next = await client.checkoutReceipt(receipt.lookup, receipt.clientIntentId);
  if (next.clientIntentId !== receipt.clientIntentId
    || next.marketId !== receipt.marketId
    || next.sessionId !== receipt.sessionId
    || next.basketDigest !== receipt.basketDigest
    || cardDiffers(receipt.paymentMethodRef, next.paymentMethodRef)
    || !sameRevision(receipt.revises, next.revises)
    || (next.claimedBy !== undefined && next.claimedBy !== receipt.claimedBy)) {
    throw new ApiError(0, 'checkout_identity_mismatch');
  }
  return {
    ...next,
    ...(next.status === 'processing' && !next.lookup && { lookup: receipt.lookup }),
    ...(receipt.claimedBy && { claimedBy: receipt.claimedBy }),
    ...(receipt.paymentMethodRef !== undefined && next.paymentMethodRef === undefined
      && { paymentMethodRef: receipt.paymentMethodRef }),
  };
}

export type DuplicateCheck = { state: 'none' } | { state: 'match'; earlier: CheckoutResult } | { state: 'unavailable' };

export async function checkRecentDuplicate(
  client: Pick<ApiClient, 'recentIntents'>, offers: readonly Pick<Offer, 'makerId' | 'lines'>[], ownIntentId: string, marketId: string,
): Promise<DuplicateCheck> {
  const digest = basketDigest([...offers]);
  try {
    const { matches } = await client.recentIntents(digest);
    const earlier = matches.find((match) => match.clientIntentId !== ownIntentId && match.marketId === marketId);
    return earlier ? { state: 'match', earlier } : { state: 'none' };
  } catch {
    return { state: 'unavailable' };
  }
}

/** Gives the new offer a stable revision identity; absence of an offer means there is nothing to accept. */
export function revisionOf(original: CheckoutResult, makerId: string): CheckoutRevision | null {
  const offer = original.rejected.find((outcome) => outcome.makerId === makerId && outcome.offer?.makerId === makerId)?.offer;
  if (!offer) return null;
  return { clientIntentId: original.clientIntentId, makerId, offerDigest: offer.digest };
}

type MakerOutcome =
  | { kind: 'order'; value: CheckoutResult['orders'][number] }
  | { kind: 'rejected'; value: CheckoutResult['rejected'][number] }
  | { kind: 'pending'; value: string | null }
  | { kind: 'attention'; value: NonNullable<CheckoutResult['needsAttention']>[number] };

const registrationRejectionCodes = new Set(['duplicate_maker', 'offer_not_found', 'offer_digest_mismatch', 'unknown_offer']);

/** Projects one purchase's maker outcomes. Use each original receipt for polling. */
export function mergeIntents(intents: CheckoutResult[]): CheckoutResult {
  const [original, ...revisions] = intents;
  if (!original) throw new RangeError('checkout_intent_required');
  const outcomes = new Map<string, MakerOutcome>();
  const registrationRejections: CheckoutResult['rejected'] = [];
  const children = new Map<string, CheckoutResult[]>();
  const seen = new Set<string>();
  for (const revision of revisions) {
    if (!revision.revises || revision.claimedBy || revision.marketId !== original.marketId) continue;
    const parent = revision.revises.clientIntentId;
    const successors = children.get(parent) ?? [];
    successors.push(revision);
    children.set(parent, successors);
  }

  function apply(intent: CheckoutResult): void {
    if (seen.has(intent.clientIntentId)) return;
    seen.add(intent.clientIntentId);
    const onlyMaker = intent === original ? undefined : intent.revises?.makerId;
    const keyFor = (makerId: string | null, index: number) =>
      makerId === null ? `intent:${intent.clientIntentId}:${index}` : `maker:${makerId}`;
    intent.orders.forEach((value) => {
      if (onlyMaker === undefined || value.makerId === onlyMaker) outcomes.set(keyFor(value.makerId, 0), { kind: 'order', value });
    });
    for (const value of intent.rejected) {
      if (value.makerId !== null && onlyMaker !== undefined && value.makerId !== onlyMaker) continue;
      if (value.makerId === null || registrationRejectionCodes.has(value.code)) {
        registrationRejections.push(value);
      } else {
        outcomes.set(keyFor(value.makerId, 0), { kind: 'rejected', value });
      }
    }
    intent.pendingMakers.forEach((value, index) => {
      if (onlyMaker === undefined || value === onlyMaker) outcomes.set(keyFor(value, intent.rejected.length + index), { kind: 'pending', value });
    });
    intent.needsAttention?.forEach((value) => {
      if (onlyMaker === undefined || value.makerId === onlyMaker) outcomes.set(keyFor(value.makerId, 0), { kind: 'attention', value });
    });
    for (const child of children.get(intent.clientIntentId) ?? []) {
      if (onlyMaker === undefined || child.revises?.makerId === onlyMaker) apply(child);
    }
  }

  apply(original);
  if (seen.size === 1) return original;
  const all = [...outcomes.values()];
  const pendingMakers = all.flatMap((outcome) => outcome.kind === 'pending' ? [outcome.value] : []);
  const needsAttention = all.flatMap((outcome) => outcome.kind === 'attention' ? [outcome.value] : []);
  return {
    ...original,
    status: pendingMakers.length ? 'processing' : needsAttention.length ? 'needs_attention' : 'complete',
    lookup: undefined,
    orders: all.flatMap((outcome) => outcome.kind === 'order' ? [outcome.value] : []),
    rejected: [...registrationRejections, ...all.flatMap((outcome) => outcome.kind === 'rejected' ? [outcome.value] : [])],
    pendingMakers,
    needsAttention,
  };
}
