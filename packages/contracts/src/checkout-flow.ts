import { basketDigest } from '@sah/domain';
import { ApiError, type ApiClient } from './client';
import { readBoundPurchaseConflict } from './checkout-binding';
import { basketToPreview, groupByMaker, priceDifferences, type PriceDifference } from './basket';
import {
  clearCartIfVersion, matchesDraft, startRepeatPurchase, type CheckoutCart,
  type PendingCheckoutStore, type StoredCheckoutResult,
} from './checkout-store';
import {
  checkRecentDuplicate, pollCheckoutReceipt, resumePendingCheckout, revisionOf, submitCheckoutOnce, type CheckoutSubmission,
} from './checkout-once';
import { purchaseIntentId, type PurchaseDraft } from './ids';
import { CheckoutResult, type CheckoutDifference, type CheckoutRevision, type Offer, type Preview } from './schemas';

type CheckoutClient = Pick<ApiClient, 'preview' | 'recentIntents' | 'checkout' | 'intent' | 'checkoutReceipt'>;
type ReviewClient = Pick<CheckoutClient, 'preview' | 'recentIntents'>;

export interface CheckoutReviewInput {
  personId: string;
  draft: PurchaseDraft;
  paymentMethodRef?: string;
}

export interface CheckoutBinding {
  cartId: string;
  marketId: string;
  cartVersion: number;
  generation: number;
  paymentMethodRef?: string;
  offerDigests: readonly string[];
}

interface ReviewedTerms {
  binding: CheckoutBinding;
  offers: readonly Offer[];
  differences: readonly PriceDifference[];
  revises?: CheckoutRevision;
}

export type CheckoutPrompt = Readonly<ReviewedTerms & (
  | { step: 'review' }
  | { step: 'duplicate'; earlier: CheckoutResult }
  | { step: 'duplicate_check_unavailable' }
  | { step: 'purchase_in_progress'; earlier: CheckoutResult; differs: readonly CheckoutDifference[] }
)>;

export type CheckoutStep =
  | CheckoutPrompt
  | { step: 'stale' }
  | { step: 'unavailable'; code: string; preview?: Preview }
  | { step: 'recover'; state: 'pending' | 'sent' };

export type CheckoutAction = 'place_request' | 'send_anyway' | 'send_new_request';

export interface CheckoutOutcome {
  step: 'result';
  result: CheckoutResult;
  draft: PurchaseDraft;
  disposition: 'own' | 'claimed' | 'earlier';
  alreadySent: boolean;
}

function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

function immutableSnapshot<T>(value: T): T {
  return freezeTree(JSON.parse(JSON.stringify(value)) as T);
}

function terms(input: CheckoutReviewInput, offers: readonly Offer[], differences: PriceDifference[], revises?: CheckoutRevision): ReviewedTerms {
  const { cartId, marketId, version, generation } = input.draft;
  return {
    binding: { cartId, marketId, cartVersion: version, generation, paymentMethodRef: input.paymentMethodRef, offerDigests: offers.map((offer) => offer.digest) },
    offers, differences,
    ...(revises && { revises }),
  };
}

function matchesPreview(cart: CheckoutCart, preview: Preview): boolean {
  if (preview.marketId !== cart.marketId || new Set(preview.offers.map((offer) => offer.makerId)).size !== preview.offers.length) return false;
  const requested = cart.lines.map((line) => JSON.stringify([line.makerId, line.listingId, line.quantity]));
  const offered = preview.offers.flatMap((offer) => offer.lines.map((line) => JSON.stringify([offer.makerId, line.listingId, line.quantity])));
  return JSON.stringify(requested.sort()) === JSON.stringify(offered.sort());
}

async function isCurrentCart(store: PendingCheckoutStore, input: CheckoutReviewInput): Promise<boolean> {
  return store.transaction(input.personId, async (tx) => matchesDraft(await tx.getCart(input.draft.marketId), input.draft));
}

/** Review always exposes the server's terms. Existing purchases take the recovery path before any preview. */
export async function prepareCheckout(
  client: ReviewClient, store: PendingCheckoutStore, input: CheckoutReviewInput, isSelected = () => true,
): Promise<CheckoutStep> {
  const entry = await store.transaction(input.personId, async (tx) => {
    const cart = await tx.getCart(input.draft.marketId);
    if (!matchesDraft(cart, input.draft)) return null;
    if (await tx.getPending()) return { state: 'pending' } as const;
    const intentId = purchaseIntentId(input.personId, input.draft);
    const saved = await tx.getResult(intentId);
    if (!saved) return { cart };
    if ('conflict' in saved && saved.conflict.status === 409 && saved.conflict.code === 'purchase_in_progress'
      && saved.attempt.body.clientIntentId === intentId && readBoundPurchaseConflict(saved.attempt, saved.conflict.details)) {
      return { cart, savedClaim: saved };
    }
    return { state: 'sent' } as const;
  });
  if (!entry || !isSelected()) return { step: 'stale' };
  if ('state' in entry && entry.state) return { step: 'recover', state: entry.state };
  const cart = entry.cart;
  if (!cart.lines.length) return { step: 'unavailable', code: 'basket_empty' };
  try {
    const preview = await client.preview(basketToPreview(cart.lines, cart.marketId));
    if (!await isCurrentCart(store, input) || !isSelected()) return { step: 'stale' };
    if (preview.unavailable.length) return { step: 'unavailable', code: preview.unavailable[0].code, preview };
    if (!matchesPreview(cart, preview)) return { step: 'unavailable', code: 'checkout_preview_mismatch' };
    const reviewed = immutableSnapshot<CheckoutPrompt>({
      step: 'review',
      ...terms(input, preview.offers, priceDifferences(groupByMaker(cart.lines), preview.offers)),
    });
    if ('savedClaim' in entry && entry.savedClaim) {
      const { attempt, conflict } = entry.savedClaim;
      const claim = readBoundPurchaseConflict(attempt, conflict.details, reviewed.offers);
      if (!claim) return { step: 'recover', state: 'sent' };
      return immutableSnapshot<CheckoutPrompt>({
        ...reviewed, step: 'purchase_in_progress', earlier: claim.purchase, differs: claim.differs,
      });
    }
    const duplicate = await checkRecentDuplicate(client, reviewed.offers, purchaseIntentId(input.personId, input.draft), cart.marketId);
    if (!await isCurrentCart(store, input) || !isSelected()) return { step: 'stale' };
    if (duplicate.state === 'match' && duplicate.earlier.basketDigest === basketDigest([...reviewed.offers])) {
      if (cart.repeatOf === duplicate.earlier.clientIntentId) return reviewed;
      return immutableSnapshot<CheckoutPrompt>({ ...reviewed, step: 'duplicate', earlier: duplicate.earlier });
    }
    if (duplicate.state !== 'none') return immutableSnapshot<CheckoutPrompt>({ ...reviewed, step: 'duplicate_check_unavailable' });
    return reviewed;
  } catch (error) {
    if (!isSelected() || !await isCurrentCart(store, input)) return { step: 'stale' };
    throw error;
  }
}

function isPrompt(step: CheckoutStep): step is CheckoutPrompt {
  return 'binding' in step;
}

function intendedAction(prompt: CheckoutPrompt): CheckoutAction | null {
  switch (prompt.step) {
    case 'review': return 'place_request';
    case 'duplicate_check_unavailable': return 'send_anyway';
    case 'duplicate':
    case 'purchase_in_progress': return prompt.revises ? null : 'send_new_request';
  }
}

export interface CheckoutFlow {
  setSelection(draft: PurchaseDraft, paymentMethodRef?: string): void;
  currentPrompt(): CheckoutPrompt | null;
  prepareCheckout(): Promise<CheckoutStep>;
  prepareRevision(original: CheckoutResult, makerId: string): Promise<CheckoutStep>;
  placeRequest(prompt: CheckoutPrompt, action?: CheckoutAction): Promise<CheckoutStep | CheckoutOutcome>;
  recoverCheckout(): Promise<CheckoutOutcome | null>;
  pollOutcome(outcome: CheckoutOutcome): Promise<CheckoutOutcome>;
  sendAgain(outcome: CheckoutOutcome): Promise<CheckoutStep>;
  acknowledge(outcome: CheckoutOutcome): Promise<boolean>;
}

/** One controller per mounted buyer view. Cart state remains in the shared transactional store. */
export function createCheckoutFlow(client: CheckoutClient, store: PendingCheckoutStore, personId: string): CheckoutFlow {
  let selected: CheckoutReviewInput | null = null;
  let active: CheckoutPrompt | null = null;
  let epoch = 0;
  const outcomes = new WeakMap<CheckoutOutcome, { draft: PurchaseDraft; paymentMethodRef?: string }>();

  function setSelection(draft: PurchaseDraft, paymentMethodRef?: string): void {
    if (selected && matchesDraft(selected.draft, draft) && selected.paymentMethodRef === paymentMethodRef) return;
    const { cartId, marketId, version, generation } = draft;
    selected = { personId, draft: { cartId, marketId, version, generation }, paymentMethodRef };
    active = null;
    epoch++;
  }

  function publish(step: CheckoutStep): CheckoutStep {
    active = isPrompt(step) ? step : null;
    return step;
  }

  async function review(): Promise<CheckoutStep> {
    const input = selected;
    if (!input) return { step: 'stale' };
    active = null;
    const request = ++epoch;
    const step = await prepareCheckout(client, store, input, () => epoch === request);
    return epoch === request ? publish(step) : { step: 'stale' };
  }

  function resultView(submission: CheckoutSubmission, paymentMethodRef: string | undefined, current: boolean): CheckoutOutcome {
    const own = current && selected && matchesDraft(selected.draft, submission.draft)
      && selected.paymentMethodRef === paymentMethodRef;
    const view = immutableSnapshot<CheckoutOutcome>({
      step: 'result', result: submission.result, draft: submission.draft, alreadySent: submission.alreadySent,
      disposition: submission.disposition === 'claimed' ? 'claimed' : own ? 'own' : 'earlier',
    });
    outcomes.set(view, { draft: { ...submission.draft }, paymentMethodRef });
    return view;
  }

  function storedView(record: StoredCheckoutResult, current: boolean, alreadySent = true): CheckoutOutcome {
    if ('conflict' in record) {
      const { status, code, details } = record.conflict;
      throw new ApiError(status, code, details);
    }
    return resultView({
      result: record.result, draft: record.attempt.draft, alreadySent, resumed: true,
      disposition: record.result.claimedBy ? 'claimed' : 'own',
    }, record.attempt.body.paymentMethodRef, current);
  }

  async function rejectedView(error: unknown, intentIds: readonly string[], current: boolean, alreadySent = true): Promise<CheckoutOutcome> {
    // W1 saves valid definitive views first. Use only that matching persisted view.
    if (error instanceof ApiError && error.status === 409 && error.code === 'checkout_rejected') {
      const parsed = CheckoutResult.safeParse(error.details);
      if (parsed.success) {
        const view = parsed.data;
        const saved = await store.transaction(personId, async (tx) => {
          for (const id of new Set([...intentIds, view.clientIntentId])) {
            const record = await tx.getResult(id);
            if (record && 'result' in record && record.result.clientIntentId === view.clientIntentId) return record;
          }
          return null;
        });
        if (saved) return storedView(saved, current && saved.attempt.body.clientIntentId === intentIds[0], alreadySent);
      }
    }
    throw error;
  }

  function stillSelected(outcome: CheckoutOutcome): PurchaseDraft | null {
    const binding = outcomes.get(outcome);
    if (!binding || !selected || outcome.disposition !== 'own' || !matchesDraft(selected.draft, binding.draft)
      || selected.paymentMethodRef !== binding.paymentMethodRef) return null;
    return binding.draft;
  }

  return {
    setSelection,
    currentPrompt: () => active,
    prepareCheckout: review,

    async prepareRevision(original, makerId) {
      const input = selected;
      active = null;
      const request = ++epoch;
      if (!input || input.draft.marketId !== original.marketId
        || !await isCurrentCart(store, input) || epoch !== request) return { step: 'stale' };
      const revises = revisionOf(original, makerId);
      const rejection = original.rejected.find((entry) => entry.makerId === makerId
        && entry.offer?.makerId === makerId && entry.offer.digest === revises?.offerDigest);
      const offer = rejection?.offer;
      if (!revises || !offer) return { step: 'unavailable', code: 'checkout_revision_offer_missing' };
      if (!original.paymentMethodRef || input.paymentMethodRef !== original.paymentMethodRef) {
        return { step: 'unavailable', code: 'checkout_revision_card_changed' };
      }
      const wasMinor = rejection.previousTotalMinor ?? offer.totalMinor;
      const changes = rejection.changes?.length ? rejection.changes : offer.changes;
      const differences = wasMinor !== offer.totalMinor || changes.length
        ? [{ makerId, wasMinor, nowMinor: offer.totalMinor, changes }]
        : [];
      return publish(immutableSnapshot<CheckoutPrompt>({ ...terms(input, [offer], differences, revises), step: 'review' }));
    },

    async placeRequest(prompt, action = 'place_request') {
      const input = selected;
      if (!input || active !== prompt) return { step: 'stale' };
      if (intendedAction(prompt) !== action) return prompt;

      active = null;
      let request = ++epoch;
      if (!await isCurrentCart(store, input) || request !== epoch) return { step: 'stale' };
      let draft = input.draft;
      if (action === 'send_new_request' && 'earlier' in prompt) {
        try {
          draft = await startRepeatPurchase(store, personId, draft, prompt.earlier.clientIntentId);
        } catch (error) {
          if (error instanceof ApiError && error.code === 'cart_changed') return { step: 'stale' };
          throw error;
        }
        if (request !== epoch) return { step: 'stale' };
        setSelection(draft, input.paymentMethodRef);
        request = epoch;
      }

      const pending = await store.transaction(personId, (tx) => tx.getPending());
      if (request !== epoch) return { step: 'stale' };
      const clientIntentId = purchaseIntentId(personId, draft, prompt.revises);
      let alreadySent = true;
      try {
        const result = await submitCheckoutOnce(client, store, {
          personId, draft, paymentMethodRef: input.paymentMethodRef, offers: prompt.offers, revises: prompt.revises,
          onClaim: (kind) => { alreadySent = kind !== 'new'; },
        });
        return resultView(result, input.paymentMethodRef, request === epoch && !result.resumed);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'cart_changed') return { step: 'stale' };
        if (request === epoch && error instanceof ApiError && error.status === 409 && error.code === 'purchase_in_progress') {
          const record = await store.transaction(personId, (tx) => tx.getResult(clientIntentId));
          if (request === epoch && record && 'conflict' in record && record.conflict.status === 409
            && record.conflict.code === error.code && record.attempt.body.clientIntentId === clientIntentId) {
            const conflict = readBoundPurchaseConflict(record.attempt, record.conflict.details, prompt.offers);
            if (conflict) {
              return publish(immutableSnapshot<CheckoutPrompt>({
                ...prompt, ...terms({ ...input, draft }, prompt.offers, [...prompt.differences], prompt.revises),
                step: 'purchase_in_progress', earlier: conflict.purchase, differs: conflict.differs,
              }));
            }
          }
        }
        return rejectedView(error, [clientIntentId, pending?.body.clientIntentId ?? clientIntentId], request === epoch, alreadySent);
      }
    },

    async recoverCheckout() {
      const expectedIntent = selected ? purchaseIntentId(personId, selected.draft) : null;
      const request = epoch;
      const pending = await store.transaction(personId, (tx) => tx.getPending());
      if (pending) {
        const attemptedIntent = pending.body.clientIntentId;
        try {
          const result = await resumePendingCheckout(client, store, personId);
          if (!result) return null;
          const own = request === epoch && attemptedIntent === expectedIntent && result.result.clientIntentId === expectedIntent;
          return resultView(result, pending.body.paymentMethodRef, own);
        } catch (error) {
          return rejectedView(error, [attemptedIntent], request === epoch && attemptedIntent === expectedIntent);
        }
      }
      if (!expectedIntent) return null;
      const record = await store.transaction(personId, (tx) => tx.getResult(expectedIntent));
      return record ? storedView(record, request === epoch) : null;
    },

    async pollOutcome(outcome) {
      const binding = outcomes.get(outcome);
      if (!binding) throw new ApiError(0, 'checkout_outcome_unknown');
      const result = await pollCheckoutReceipt(client, outcome.result);
      const disposition = outcome.disposition === 'own' && !stillSelected(outcome) ? 'earlier' : outcome.disposition;
      const updated = immutableSnapshot<CheckoutOutcome>({ ...outcome, result, disposition });
      outcomes.set(updated, binding);
      return updated;
    },

    async sendAgain(outcome) {
      const draft = stillSelected(outcome);
      if (!draft || outcome.result.revises || outcome.result.status !== 'complete'
        || outcome.result.orders.length || !outcome.result.rejected.length) return { step: 'stale' };
      const input = selected!;
      const request = ++epoch;
      active = null;
      try {
        const next = await startRepeatPurchase(store, personId, draft, outcome.result.clientIntentId);
        if (request !== epoch) return { step: 'stale' };
        setSelection(next, input.paymentMethodRef);
        return review();
      } catch (error) {
        if (error instanceof ApiError && error.code === 'cart_changed') return { step: 'stale' };
        throw error;
      }
    },

    async acknowledge(outcome) {
      const draft = stillSelected(outcome);
      if (!draft || outcome.result.revises || outcome.result.status !== 'complete' || !outcome.result.orders.length) return false;
      return clearCartIfVersion(store, personId, draft);
    },
  };
}
