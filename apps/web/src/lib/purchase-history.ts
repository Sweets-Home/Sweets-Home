import { ApiError, type ApiClient, type CheckoutHistory, type CheckoutResult } from '@sah/contracts';

function bindKnownReceipt(next: CheckoutResult, known?: CheckoutHistory): CheckoutResult {
  const id = next.clientIntentId;
  if (!known || !Object.hasOwn(known, id)) return next;
  const previous = known[id];
  if (next.sessionId !== previous.sessionId || next.basketDigest !== previous.basketDigest
    || (previous.paymentMethodRef !== undefined && next.paymentMethodRef !== undefined && next.paymentMethodRef !== previous.paymentMethodRef)
    || next.revises?.clientIntentId !== previous.revises?.clientIntentId
    || next.revises?.makerId !== previous.revises?.makerId
    || next.revises?.offerDigest !== previous.revises?.offerDigest) {
    throw new ApiError(409, 'checkout_identity_mismatch');
  }
  return next.paymentMethodRef === undefined && previous.paymentMethodRef !== undefined
    ? { ...next, paymentMethodRef: previous.paymentMethodRef } : next;
}

export async function readPurchaseHistory(client: Pick<ApiClient, 'intent'>, id: string, marketId: string, known?: CheckoutHistory) {
  const root = await client.intent(id);
  if (root.clientIntentId !== id || root.marketId !== marketId) throw new ApiError(409, 'checkout_identity_mismatch');
  const receipts = [bindKnownReceipt(root, known)];
  const seen = new Set([id]);
  for (const parent of receipts) {
    for (const revision of parent.revisedBy ?? []) {
      if (seen.has(revision.clientIntentId)) continue;
      const child = await client.intent(revision.clientIntentId);
      if (child.clientIntentId !== revision.clientIntentId || child.marketId !== marketId
        || child.revises?.clientIntentId !== parent.clientIntentId
        || child.revises.makerId !== revision.makerId || child.revises.offerDigest !== revision.offerDigest) {
        throw new ApiError(409, 'checkout_identity_mismatch');
      }
      seen.add(child.clientIntentId);
      receipts.push(bindKnownReceipt(child, known));
    }
  }
  return receipts;
}

/** In-memory history can contain unrelated purchases or a revision that completed before its parent refreshed. */
export function isLinkedPurchase(result: CheckoutResult, rootId: string, history: CheckoutHistory) {
  let candidate: CheckoutResult | undefined = result;
  const visited = new Set<string>();
  while (candidate && !visited.has(candidate.clientIntentId)) {
    if (candidate.clientIntentId === rootId) return true;
    visited.add(candidate.clientIntentId);
    const parentId: string | undefined = candidate.revises?.clientIntentId;
    candidate = parentId && Object.hasOwn(history, parentId) ? history[parentId] : undefined;
  }
  return false;
}
