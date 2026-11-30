import type { CheckoutRequest } from './client';
import type { CheckoutResult, CheckoutRevision } from './schemas';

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

export function matchesClaim(body: CheckoutRequest, purchase: CheckoutResult): boolean {
  if (purchase.marketId !== body.marketId || !purchase.clientIntentId || purchase.clientIntentId === body.clientIntentId) return false;
  if (!body.revises) return purchase.basketDigest === body.basketDigest;
  return purchase.revises?.clientIntentId === body.revises.clientIntentId
    && purchase.revises.makerId === body.revises.makerId;
}
