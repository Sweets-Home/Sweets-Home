import { basketContentsDigest, basketDigest } from '@sah/domain';
import type { CheckoutResult, IntentList, MoneyTrail, Offer, Preview, PurchaseInProgress, TermChange } from './schemas';

const createdAt = '2026-12-07T15:00:00.000Z';
const bufferEndsAt = '2026-12-07T15:05:00.000Z';
const expiresAt = '2026-12-07T15:15:00.000Z';

export function fixtureOffer(patch: Partial<Offer> = {}): Offer {
  return {
    offerId: '00000000-0000-4000-8000-0000000000f1',
    digest: 'a'.repeat(64),
    expiresAt,
    makerId: 'a',
    currency: 'USD',
    changes: [],
    pickup: { method: 'pickup', locality: 'Perry Hall, MD' },
    lines: [{
      listingId: 'l1',
      listingVersionId: 'v1',
      title: 'Brownie tray',
      quantity: 1,
      unitPriceMinor: 2000,
      netMinor: 2000,
      serviceFeeMinor: 120,
      allergensDeclared: ['wheat', 'milk', 'egg'],
      crossContact: ['sesame'],
      available: 1,
    }],
    netProductMinor: 2000,
    serviceFeeMinor: 120,
    deliveryMinor: 0,
    taxMinor: 0,
    totalMinor: 2120,
    ...patch,
  };
}

function ghorayebaOffer(): Offer {
  return {
    offerId: '00000000-0000-4000-8000-0000000000f2',
    digest: 'b'.repeat(64),
    expiresAt,
    makerId: 'b',
    currency: 'USD',
    changes: [],
    pickup: { method: 'pickup', locality: 'Kingsville, MD' },
    lines: [{
      listingId: 'l2',
      listingVersionId: 'v2-1',
      title: 'Ghorayeba box',
      quantity: 1,
      unitPriceMinor: 1500,
      netMinor: 1500,
      serviceFeeMinor: 90,
      allergensDeclared: ['wheat', 'milk'],
      crossContact: [],
      available: 3,
    }],
    netProductMinor: 1500,
    serviceFeeMinor: 90,
    deliveryMinor: 0,
    taxMinor: 0,
    totalMinor: 1590,
  };
}

export function fixturePreview(patch: Partial<Preview> = {}): Preview {
  return { marketId: 'm1', offers: [fixtureOffer()], unavailable: [], totals: [{ currency: 'USD', totalMinor: 2120 }], ...patch };
}

export function fixtureMixedPreview(): Preview {
  return fixturePreview({
    offers: [fixtureOffer(), ghorayebaOffer()],
    totals: [{ currency: 'USD', totalMinor: 3710 }],
  });
}

export function fixtureIntent(patch: Partial<CheckoutResult> = {}): CheckoutResult {
  const clientIntentId = patch.clientIntentId ?? '00000000-0000-8000-8000-0000000000a1';
  return {
    clientIntentId,
    sessionId: 's1',
    marketId: 'm1',
    createdAt,
    basketDigest: basketDigest(fixturePreview().offers),
    paymentMethodRef: 'pm_fake_visa',
    status: 'complete',
    lookup: `/v1/checkout-intents/${clientIntentId}`,
    orders: [{ sellerOrderId: 'o1', makerId: 'a', status: 'held', currentStatus: 'held', totalMinor: 2120, chargedMinor: 0, bufferEndsAt }],
    rejected: [],
    pendingMakers: [],
    needsAttention: [],
    ...patch,
  };
}

/** Maker B is pending. The unknown offer was rejected during registration. */
export function fixtureProcessing(patch: Partial<CheckoutResult> = {}): CheckoutResult {
  return fixtureIntent({
    basketDigest: basketDigest(fixtureMixedPreview().offers),
    status: 'processing',
    pendingMakers: ['b'],
    rejected: [{ makerId: null, code: 'unknown_offer' }],
    ...patch,
  });
}

/** Maker B's updated Ghorayeba offer adds peanut without changing its price. */
export function fixtureMixed(): CheckoutResult {
  const original = ghorayebaOffer();
  const changes: TermChange[] = [{
    kind: 'allergens',
    listingId: 'l2',
    title: 'Ghorayeba box',
    added: ['peanut'],
    removed: [],
    crossContactAdded: [],
    crossContactRemoved: [],
  }];
  const replacement: Offer = {
    ...original,
    offerId: '00000000-0000-4000-8000-0000000000f3',
    digest: 'c'.repeat(64),
    changes,
    lines: [{ ...original.lines[0], listingVersionId: 'v2-2', allergensDeclared: ['wheat', 'milk', 'peanut'] }],
  };
  return fixtureIntent({
    basketDigest: basketDigest(fixtureMixedPreview().offers),
    rejected: [{ makerId: 'b', code: 'offer_changed', previousTotalMinor: original.totalMinor, changes, offer: replacement }],
  });
}

export function fixtureNeedsAttention(): CheckoutResult {
  const receipt = fixtureProcessing();
  return {
    ...receipt,
    status: 'needs_attention',
    pendingMakers: [],
    orders: [{ ...receipt.orders[0], currentStatus: 'confirmed', chargedMinor: 2120 }],
    needsAttention: [{ makerId: 'b', status: 'needs_attention', chargedMinor: 0 }],
  };
}

export function fixtureRecoveredOffer(): CheckoutResult {
  const attention = fixtureNeedsAttention();
  const rejected = fixtureMixed().rejected[0];
  return {
    ...attention,
    status: 'complete',
    needsAttention: [],
    rejected: [...attention.rejected, { ...rejected, code: 'offer_expired' }],
  };
}

export function fixtureIntentList(intents: CheckoutResult[] = [fixtureIntent()]): IntentList {
  return { intents, nextCursor: null, serverNow: '2026-12-07T15:01:00.000Z' };
}

export function fixturePurchaseInProgress(): PurchaseInProgress {
  return { purchase: fixtureIntent(), differs: ['payment_method', 'allergens', 'pickup', 'price'] };
}

/** The same listing was published again with a new allergen after another device sent its purchase. */
export function fixtureCrossVersionPurchaseConflict(): { preview: Preview; conflict: PurchaseInProgress } {
  const earlier = fixtureOffer();
  const line = earlier.lines[0];
  const reviewed = fixtureOffer({
    offerId: '00000000-0000-4000-8000-0000000000f8',
    digest: 'd'.repeat(64),
    lines: [{ ...line, listingVersionId: 'v1-2', allergensDeclared: [...line.allergensDeclared, 'peanut'] }],
    changes: [{
      kind: 'allergens', listingId: line.listingId, title: line.title,
      added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [],
    }],
  });
  return {
    preview: fixturePreview({ offers: [reviewed] }),
    conflict: {
      purchase: fixtureIntent({ basketContentsDigest: basketContentsDigest([earlier]) }),
      differs: ['allergens'],
    },
  };
}


/** Synthetic canceled-order projection for staff display and contract tests. */
export function fixtureMoneyTrail(): MoneyTrail {
  return {
    orderId: 'o2', marketId: 'm1', status: 'canceled', totalMinor: 2120,
    charges: [{ providerObjectId: 'pi_fixture_charge', amountMinor: 2120, status: 'succeeded' }],
    refunds: [{ providerRefundId: 're_fixture_refund', amountMinor: 2120, status: 'settled' }],
    providerTransactions: [
      { transactionId: 'txn_fixture_charge', kind: 'charge', amountMinor: 2120, feeMinor: 91, netMinor: 2029, currency: 'USD' },
      { transactionId: 'txn_fixture_refund', kind: 'refund', amountMinor: -2120, feeMinor: 0, netMinor: -2120, currency: 'USD' },
    ],
    journals: [
      { journalId: 'journal_fixture_charge', kind: 'charge', economicEventKey: 'charge:o2', providerRef: 'pi_fixture_charge', postedAt: '2026-12-07T15:00:00.000Z' },
      { journalId: 'journal_fixture_refund', kind: 'refund', economicEventKey: 'refund:o2', providerRef: 're_fixture_refund', postedAt: '2026-12-07T15:02:00.000Z' },
      { journalId: 'journal_fixture_fee', kind: 'maker_processor_cost', economicEventKey: 'maker-processor-cost:o2', providerRef: null, postedAt: '2026-12-07T15:03:00.000Z' },
    ],
    makerPayable: { status: 'reversed', amountMinor: 1680, eligibleAt: null },
    adjustments: [{ amountMinor: -91, reason: 'processor_cost', createdAt: '2026-12-07T15:03:00.000Z' }],
    reconciliationRuns: [{ runId: 'run_fixture_md', localDate: '2026-12-07' }],
    openExceptions: [],
  };
}
