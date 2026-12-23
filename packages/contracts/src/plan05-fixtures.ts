import type { Market, PublicListing } from './schemas';

// Synthetic Plan 05 examples. Each audience receives only its own response body.
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const error = (status: number, code: string) => ({ status, body: { error: { code, messageKey: 'errors.' + code } } });

/** GET /v1/maker/trust and GET /v1/makers/:makerId/trust. Each case is a separate read. */
export function fixtureMakerTrust() {
  const window = { windowStartsAt: '2026-09-08T15:00:00.000Z', asOf: '2026-12-07T15:00:00.000Z' };
  const measured = { ...window, eligibleOrders: 20, verifiedReviews: 10, nextExpiryAt: '2027-02-01T15:00:00.000Z' };
  const unavailable = (reason: string) => ({
    eligibleOrders: null, verifiedReviews: null, pointUnits: null, successBps: null, ratingSum: null,
    recommended: false, reasons: [reason],
  });
  return {
    makerId: id(502),
    owner: {
      recommended: { ...measured, pointUnits: 190000, successBps: 9500, ratingSum: 48, recommended: true, reasons: [] },
      low: { ...measured, pointUnits: 0, successBps: 0, ratingSum: 47, recommended: false, reasons: ['low_success', 'low_rating'] },
      empty: { ...window, eligibleOrders: 0, verifiedReviews: 0, pointUnits: 0, successBps: null, ratingSum: 0,
        nextExpiryAt: null, recommended: false, reasons: ['insufficient_orders', 'insufficient_reviews'] },
      policy_unavailable: unavailable('policy_unavailable'),
      refresh_pending: unavailable('refresh_pending'),
      restricted: unavailable('restricted'),
    },
    publicView: {
      recommended: { recommended: true, verifiedReviewCount: 10 },
      low: { recommended: false, verifiedReviewCount: 10 },
      empty: { recommended: false, verifiedReviewCount: 0 },
      stale: { recommended: false, verifiedReviewCount: null },
    },
    errors: {
      publicUnavailable: error(404, 'maker_not_found'), signedOut: error(401, 'unauthenticated'),
      notMaker: error(403, 'maker_required'),
    },
  };
}

/** POST, PUT and purchaser GET share the order path. Keys belong to request headers.
 * A lost submit reply has no HTTP body. The purchaser GET recovers the current version. */
export function fixtureReviews() {
  const orderId = id(931);
  const reviewId = id(941);
  const submittedAt = '2026-12-07T15:00:00.000Z';
  const receipt = { reviewId, verified: true, version: 1 };
  const edited = { ...receipt, version: 2 };
  const first = { stars: 5, taste: null, packaging: 'Box intact', experience: null };
  const second = { stars: 4, taste: 'نَكْهَة التمر رائعة', packaging: null, experience: null };
  const visible = { ...edited, submittedAt, ...second };
  const criticism = { reviewId: id(942), verified: true, version: 1, submittedAt: '2026-12-06T15:00:00.000Z',
    stars: 1, taste: 'Too sweet for me', packaging: null, experience: null };
  const reportedAt = '2026-12-07T18:00:00.000Z';
  const dueAt = '2026-12-09T18:00:00.000Z';
  const moderatorId = id(1); // Founder A holds the seeded pilot OPS grant.
  const hiddenAt = '2026-12-07T19:00:00.000Z';
  const note = 'Check the reported privacy concern.';
  return {
    makerId: id(501), orderId, path: '/v1/orders/' + orderId + '/review',
    submit: { idempotencyKey: 'synthetic-review-submit', body: { stars: 5, packaging: 'Box intact' },
      response: { status: 201, body: receipt } },
    edit: { idempotencyKey: 'synthetic-review-edit', body: { expectedVersion: 1, stars: 4, taste: second.taste },
      response: { status: 200, body: edited } },
    buyer: {
      recovered: { ...receipt, submittedAt, state: 'published', ...first },
      edited: { ...visible, state: 'published' },
      hidden: { ...receipt, submittedAt, version: 3, state: 'hidden' },
    },
    // GET /v1/makers/:makerId/reviews. Storefront totals cover all published reviews.
    publicView: {
      published: { count: 2, starSum: 5, average: 2.5, reviews: [visible, criticism] },
      afterHide: { count: 1, starSum: 1, average: 1, reviews: [{ ...criticism }] },
      empty: { count: 0, starSum: 0, average: null, reviews: [] },
    },
    report: { idempotencyKey: 'synthetic-review-report', body: { expectedVersion: 2, reasonCode: 'privacy' },
      response: { status: 201, body: { reviewId, version: 2, dueAt } } },
    // Only the separately authorized sandbox OPS reader receives the history body.
    sandbox: {
      hide: { idempotencyKey: 'synthetic-review-hide', body: { action: 'hide', expectedVersion: 2, reasonCode: 'privacy', note },
        response: { status: 200, body: { version: 3 } } },
      history: {
        reviewId,
        versions: [
          { version: 1, previousVersion: null, actorId: id(21), at: submittedAt, state: 'published', ...first },
          { version: 2, previousVersion: 1, actorId: id(21), at: '2026-12-07T16:00:00.000Z', state: 'published', ...second },
          { version: 3, previousVersion: 2, actorId: moderatorId, at: hiddenAt, state: 'hidden', ...second },
        ],
        events: [
          { action: 'report', priorVersion: 2, version: null, actorId: id(22), at: reportedAt, reasonCode: 'privacy',
            note: null, dueAt, overdue: false, turnaroundMs: 3_600_000 },
          { action: 'hide', priorVersion: 2, version: 3, actorId: moderatorId, at: hiddenAt, reasonCode: 'privacy', note },
        ],
      },
    },
    errors: {
      staleEdit: error(409, 'review_version_conflict'), duplicateSubmit: error(409, 'review_exists'),
      otherBuyerRead: error(404, 'review_not_found'), otherBuyerWrite: error(404, 'order_not_found'),
      outsideScope: error(404, 'review_not_found'), conflictedParty: error(403, 'review_party'),
    },
  };
}

/** GET /v1/discovery with q=box in the synthetic pilot. A separate delivery setting
 * covers the Ghorayeba listing for ZIP 21236. The published base card stays unchanged. */
export function fixtureTrustDiscovery() {
  const market = { id: id(101), code: 'US-MD-PILOT', name: 'Maryland pilot (sandbox)', currency: 'USD',
    currencyExponent: 2, timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled: true } satisfies Market;
  const base = { currency: 'USD', storage: 'Synthetic seller storage note', methods: ['pickup'],
    orderTypes: ['ready'], crossContact: ['sesame'] };
  const dates = {
    ...base, listingId: id(602), versionId: id(702), title: 'Date maamoul box',
    description: 'Date maamoul box (synthetic sandbox listing)', portion: '10 pieces', priceMinor: 1800, available: 5,
    ingredients: ['semolina', 'dates', 'butter', 'orange blossom water'], allergensDeclared: ['wheat', 'milk'],
    maker: { id: id(501), publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
  } satisfies PublicListing;
  const cookies = {
    ...base, listingId: id(603), versionId: id(703), title: 'Ghorayeba box',
    description: 'Ghorayeba box (synthetic sandbox listing)', portion: '15 pieces', priceMinor: 1500, available: 3,
    ingredients: ['flour', 'ghee', 'sugar', 'pistachio'], allergensDeclared: ['wheat', 'milk', 'tree nuts'],
    maker: { id: id(502), publicName: 'Maker B Bakery (sandbox)', locality: 'Nottingham, MD' },
  } satisfies PublicListing;
  const promoted = { ...cookies, recommended: true, verifiedReviewCount: 10 };
  return {
    legacy: { market, listings: [dates, cookies] },
    fresh: { market, listings: [promoted, dates] },
    stale: { market, listings: [dates, cookies] },
    soldOut: { market, listings: [dates, { ...cookies, available: 0 }] },
    delivery: { market, listings: [promoted], alternatives: [dates] },
    errors: { unknownMarket: error(404, 'market_not_found') },
  };
}

/** Separate wire views of the same synthetic $100 order. Only Finance sees private evidence. */
export function fixtureEconomics() {
  const scope = { makerId: id(501), marketId: id(101), currency: 'USD' };
  const authorId = id(1);
  const orderId = id(931), weekId = id(950), policyId = id(951), qualificationId = id(952);
  const issued = '2026-11-02T05:00:00.000Z';
  const confirmedAt = '2026-12-08T15:00:00.000Z';
  const startsAt = '2026-12-07T05:00:00.000Z', endsAt = '2026-12-14T05:00:00.000Z';
  const asOf = '2026-12-14T15:00:00.000Z';
  const timezone = 'America/New_York';
  const thresholds: [number, number] = [1, 2];
  const policy = { policyId, version: 1, thresholds, effectiveAt: issued, noticeAt: issued };
  const rates = { ...policy, basicBps: 1400, premiumBps: 1200 };
  const week = {
    ...scope, timezone, localStart: '2026-12-07', week: '2026-12-07', startsAt, endsAt, asOf,
    state: 'closed', weekId, version: 1, marketplace: 2, acquired: 0, qualified: 2, plan: 'premium',
    policyId, schedule: '2026-12-17-v1', policies: [rates], thresholds, highestTierReached: true,
    unitsToNextTier: 0, earnedBps: 1200, benefitWeek: '2026-12-07', benefitStartsAt: startsAt, benefitEndsAt: endsAt,
  } as const;
  const original = {
    orderId, source: 'marketplace', currency: scope.currency, snapshotId: id(953), confirmedAt,
    originalBps: 1600, originalCommissionMinor: 1600, estimateBps: 1600, estimateCommissionMinor: 1600,
    basisMinor: 10000, retainedBasisMinor: 10000, policyId, confirmationPlan: 'premium', qualified: true,
    correctedCommissionMinor: 1600, postedAdjustmentMinor: 0, plannedCommissionMinor: null, requiresReview: false,
  } as const;
  const pending = { ...week, asOf: '2026-12-09T15:00:00.000Z', state: 'provisional', weekId: null, version: 0,
    orders: [{ ...original, corrections: [] }], adjustments: [], nextCursor: id(969) };
  const line = {
    lineId: id(954), version: 1, plan: 'premium', qualifyingWeekId: weekId, benefitWeekId: weekId, policyId,
    retainedBasisMinor: 10000, targetBps: 1200, targetCommissionMinor: 1200, makerDeltaMinor: 400,
    state: 'awaiting_next_payout', batchId: null, scheduledAt: null, runAt: null, actualBankArrivalAt: null,
  };
  const posted = { ...original, correctedCommissionMinor: 1200, postedAdjustmentMinor: 400, plannedCommissionMinor: 1200 };
  const closed = { ...week, orders: [{ ...posted, corrections: [line] }], adjustments: [400], nextCursor: id(970) };
  const journalId = id(955), adjustmentId = id(956);
  const finance = {
    ...scope, ...posted, entitlementId: id(957), qualificationId, qualificationReason: 'completed',
    confirmationPolicy: { ...policy, timezone, authorId, scope: 'global', scopeId: 'global' },
    corrections: [{ ...line, recalculationId: id(958), triggerEvent: id(959), inputVersion: 1, applicationId: id(960),
      originalApplicationId: null, recognizedCommissionMinor: 1600, priorAdjustmentMinor: 0, commissionDeltaMinor: -400,
      journalId, adjustmentId, position: null, cutoffAt: null, payoutRef: null, settlementAt: null, valid: true, producerVerified: true }],
    weeks: [{ ...week, policies: [{ ...rates, authorId }], members: [
      { orderId, source: original.source, qualificationId, policyId },
      { orderId: id(932), source: original.source, qualificationId: id(961), policyId },
    ] }],
    journals: [{ journalId: id(962), kind: 'capture', providerRef: 'synthetic-capture', commissionMinor: 1600, makerMinor: 8400, verified: true },
      { journalId, kind: 'tier_correction', providerRef: null, commissionMinor: -400, makerMinor: 400, verified: true }],
    adjustmentEvidence: [{ adjustmentId, journalId, verified: true }], providerReferences: ['synthetic-capture'],
    reviews: [], snapshotLines: [{ lineId: id(963), basisMinor: 10000, commissionMinor: 1600 }], invoices: [], refunds: [],
  };
  const legacy = {
    currency: scope.currency, lines: [{ sellerOrderId: orderId, createdAt: confirmedAt, orderStatus: 'completed',
      productNetMinor: 10000, commissionMinor: 1600, deliveryMinor: 0, makerPayableMinor: 8400, payableStatus: 'earned',
      payableMinor: 8400, eligibleAt: confirmedAt, providerRef: 'synthetic-capture', earningReason: 'verified_handoff' }],
    adjustments: [{ sellerOrderId: orderId, amountMinor: 400, reason: 'tier_correction', createdAt: asOf }],
    totals: { pendingMinor: 0, earnedMinor: 8400, adjustmentsMinor: 400, ledgerOwedToMakerMinor: 8800 },
  };
  const replay = { reviewId: id(964), body: { reason: 'source corrected', expectedVersion: 1 },
    response: { reviewId: id(965), version: 2, state: 'queued' } };
  return { scope, legacy, pending, closed, finance, replay, errors: {
    denied: error(403, 'finance_required'), stale: error(409, 'stale_review'), unavailable: error(409, 'week_evidence_pending'),
    missing: error(404, 'week_not_closed'), signedOut: error(401, 'unauthenticated'),
  } };
}

export function fixtureTierPolicy() {
  const scope = { scope: 'local_area' as const, scopeId: id(101) };
  const market = { marketId: scope.scopeId, name: 'Maryland pilot (sandbox)', timezone: 'America/New_York' };
  const thresholds: [number, number] = [4, 6];
  const previous: [number, number] = [3, 5];
  const terms = { policyId: id(971), version: 2, timezone: market.timezone, effectiveAt: '2026-12-14T05:00:00.000Z' };
  const local = { effectiveAt: terms.effectiveAt, effectiveLocal: '2026-12-14T00:00-05:00', timezone: market.timezone };
  const old = { policyId: id(972), version: 1, timezone: market.timezone, effectiveAt: '2026-12-07T05:00:00.000Z', thresholds: previous };
  const noticeAt = '2026-12-08T15:00:00.000Z';
  return {
    scope,
    history: { ...scope, currentVersion: 1, markets: [market], policies: [{ ...old, immediateException: false,
      createdAt: '2026-12-01T10:00:00.000Z', authorId: id(1), reason: 'initial pilot' }] },
    input: { ...scope, thresholds, expectedVersion: 1, reason: 'next pilot week' },
    receipt: { ...terms, markets: [{ ...market, ...local, previous }] },
    maker: { current: { ...old, effectiveLocal: '2026-12-07T00:00-05:00', scope: scope.scope, noticeAt: null },
      scheduled: [{ ...terms, ...local, scope: scope.scope, noticeAt, thresholds }], noticeAt },
    notice: { ...local, policyId: terms.policyId, scope: scope.scope, previousThresholds: previous, thresholds, agreementVersion: 'pilot' },
    stale: { status: 409, body: { error: { code: 'tier_policy_changed', messageKey: 'errors.tier_policy_changed', currentVersion: 2 } } },
    denied: error(403, 'missing_grant'),
  };
}

export function fixtureReferral() {
  const token = 'a'.repeat(43), contextId = 'sah_ref_' + 'b'.repeat(64);
  const makerId = id(501), issued = { linkId: id(981), shareUrl: 'https://example.test/en/r/' + token };
  return {
    token, issued, list: { links: [{ ...issued, purpose: 'storefront', status: 'active',
      issuedAt: '2026-12-07T12:00:00.000Z', revokedAt: null }] },
    resolved: { makerId, contextId, expiresAt: '2027-01-06T12:00:00.000Z' },
    signedIn: { makerId, contextId: null, expiresAt: null },
    replaced: { linkId: id(982), shareUrl: 'https://example.test/en/r/' + 'c'.repeat(43) },
    revoked: { linkId: issued.linkId, status: 'revoked' },
    invalid: error(404, 'referral_link_invalid'), denied: error(403, 'maker_required'),
  };
}
