import { basketContentsDigest, type BasketContentsSeller } from '@sah/domain';
import { z } from 'zod';
import type { CheckoutRequest } from './client';
import type { PendingCheckout } from './checkout-store';
import { CheckoutResult, PurchaseInProgress, type CheckoutDifference, type CheckoutRevision } from './schemas';

const materialTerms = new Set<CheckoutDifference>(['terms', 'allergens', 'pickup', 'price']);
const contentsDigestSchema = CheckoutResult.shape.basketContentsDigest.unwrap();
const checkoutIntentId = z.uuid();

export function sameRevision(first: CheckoutRevision | undefined, second: CheckoutRevision | undefined): boolean {
  if (!first) return second === undefined;
  return second?.clientIntentId === first.clientIntentId
    && second.makerId === first.makerId
    && second.offerDigest === first.offerDigest;
}

export function matchesResultIdentity(body: CheckoutRequest, result: CheckoutResult): boolean {
  if (result.marketId !== body.marketId || !sameRevision(body.revises, result.revises)) return false;
  if (result.claimedBy === undefined) return result.clientIntentId === body.clientIntentId;
  return Boolean(result.clientIntentId)
    && result.claimedBy === result.clientIntentId
    && result.clientIntentId !== body.clientIntentId;
}

export function matchesCheckoutResult(body: CheckoutRequest, result: CheckoutResult): boolean {
  return matchesResultIdentity(body, result)
    && result.basketDigest === body.basketDigest
    && (body.paymentMethodRef === undefined || body.paymentMethodRef === result.paymentMethodRef);
}

export function hasValidExpectedContents(attempt: PendingCheckout): boolean {
  return !Object.hasOwn(attempt, 'expectedBasketContentsDigest')
    || contentsDigestSchema.safeParse(attempt.expectedBasketContentsDigest).success;
}

/** Bind a typed 409 to this attempt before caching, restoring, or showing its earlier purchase. */
export function readBoundPurchaseConflict(
  attempt: PendingCheckout, details: unknown, reviewed?: readonly BasketContentsSeller[],
): PurchaseInProgress | null {
  const parsed = PurchaseInProgress.safeParse(details);
  if (!parsed.success || !hasValidExpectedContents(attempt)) return null;
  return matchesClaim(attempt, parsed.data, reviewed) ? parsed.data : null;
}

function matchesClaim(
  attempt: PendingCheckout, { purchase, differs }: PurchaseInProgress, reviewed?: readonly BasketContentsSeller[],
): boolean {
  const { body, expectedBasketContentsDigest: expected } = attempt;
  if (purchase.marketId !== body.marketId || !purchase.clientIntentId || purchase.clientIntentId === body.clientIntentId) return false;
  if (body.revises) {
    return purchase.revises?.clientIntentId === body.revises.clientIntentId
      && purchase.revises.makerId === body.revises.makerId;
  }

  const canonical = purchase.basketContentsDigest;
  if (purchase.basketDigest === body.basketDigest) return expected === undefined || canonical === undefined || expected === canonical;
  return purchase.claimedBy === undefined
    && purchase.revises === undefined
    && checkoutIntentId.safeParse(purchase.clientIntentId).success
    && (purchase.lookup === undefined || purchase.lookup === `/v1/checkout-intents/${purchase.clientIntentId}`)
    && expected !== undefined
    && canonical === expected
    && !differs.includes('contents')
    && differs.some((difference) => materialTerms.has(difference))
    && (reviewed === undefined || basketContentsDigest(reviewed) === expected);
}
