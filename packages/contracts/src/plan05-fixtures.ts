import type { Market, PublicListing } from './schemas';

// Synthetic P05-13/15/16 examples for contract tests. No client methods or package exports yet.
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
