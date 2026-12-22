import { describe, expect, it } from 'vitest';
import { createApiClient, Discovery, PublicListing } from '../src';
import { fixtureMakerTrust, fixtureReviews, fixtureTrustDiscovery } from '../src/plan05-fixtures';

function failure(status: number, code: string) {
  return { status, body: { error: { code, messageKey: 'errors.' + code } } };
}

describe('P05-15 staged trust examples', () => {
  it('keeps owner units, sample windows and reasons consistent with D5', () => {
    const { owner, publicView } = fixtureMakerTrust();
    for (const name of ['recommended', 'empty', 'low'] as const) {
      const row = owner[name];
      for (const n of [row.eligibleOrders, row.pointUnits, row.verifiedReviews, row.ratingSum]) {
        expect(Number.isSafeInteger(n) && n >= 0).toBe(true);
      }
      expect(row.pointUnits).toBeLessThanOrEqual(10000 * row.eligibleOrders);
      expect(row.ratingSum).toBeGreaterThanOrEqual(row.verifiedReviews);
      expect(row.ratingSum).toBeLessThanOrEqual(5 * row.verifiedReviews);
      expect(row.successBps).toBe(row.eligibleOrders ? Math.floor(row.pointUnits / row.eligibleOrders) : null);
      expect(Date.parse(row.asOf) - Date.parse(row.windowStartsAt)).toBe(90 * 86_400_000);
      expect(row.recommended).toBe(row.reasons.length === 0);
      expect(publicView[name]).toStrictEqual({ recommended: row.recommended, verifiedReviewCount: row.verifiedReviews });
    }
    expect(owner.recommended).toMatchObject({ eligibleOrders: 20, pointUnits: 190000, successBps: 9500,
      verifiedReviews: 10, ratingSum: 48, recommended: true, reasons: [] });
    expect(owner.empty).toMatchObject({ eligibleOrders: 0, successBps: null, verifiedReviews: 0, nextExpiryAt: null,
      reasons: ['insufficient_orders', 'insufficient_reviews'] });
    expect(owner.low).toMatchObject({ successBps: 0, ratingSum: 47, verifiedReviews: 10,
      reasons: ['low_success', 'low_rating'] });
  });

  it('suppresses unavailable metrics, stale badges and private reasons', () => {
    const { owner, publicView, errors } = fixtureMakerTrust();
    for (const reason of ['policy_unavailable', 'refresh_pending', 'restricted'] as const) {
      expect(owner[reason]).toStrictEqual({ eligibleOrders: null, pointUnits: null, successBps: null,
        verifiedReviews: null, ratingSum: null, recommended: false, reasons: [reason] });
    }
    expect(publicView.stale).toStrictEqual({ recommended: false, verifiedReviewCount: null });
    expect(errors.publicUnavailable).toStrictEqual(failure(404, 'maker_not_found'));
    expect(errors.signedOut).toStrictEqual(failure(401, 'unauthenticated'));
    expect(errors.notMaker).toStrictEqual(failure(403, 'maker_required'));
  });
});

describe('P05-13 staged review examples', () => {
  it('recovers the purchaser receipt by order after a lost reply and preserves original submission time on edit', () => {
    const { orderId, path, submit, edit, buyer, errors } = fixtureReviews();
    expect(path).toBe('/v1/orders/' + orderId + '/review');
    expect(submit.idempotencyKey).not.toBe(edit.idempotencyKey);
    const first = submit.response.body;
    expect(submit.response).toStrictEqual({ status: 201, body: { reviewId: first.reviewId, verified: true, version: 1 } });
    expect(buyer.recovered).toStrictEqual({ ...first, state: 'published', submittedAt: buyer.recovered.submittedAt,
      stars: submit.body.stars, packaging: submit.body.packaging, taste: null, experience: null });
    expect(edit.body.expectedVersion).toBe(first.version);
    expect(edit.response).toStrictEqual({ status: 200, body: { ...first, version: 2 } });
    expect(buyer.edited).toStrictEqual({ ...edit.response.body, state: 'published', submittedAt: buyer.recovered.submittedAt,
      stars: edit.body.stars, taste: edit.body.taste, packaging: null, experience: null });
    expect(errors.staleEdit).toStrictEqual(failure(409, 'review_version_conflict'));
    expect(errors.duplicateSubmit).toStrictEqual(failure(409, 'review_exists'));
    expect(errors.otherBuyerRead).toStrictEqual(failure(404, 'review_not_found'));
    expect(errors.otherBuyerWrite).toStrictEqual(failure(404, 'order_not_found'));
  });

  it('exposes only published fields and keeps a legitimate one-star review after a different review is hidden', () => {
    const { buyer, publicView } = fixtureReviews();
    const { state, ...visible } = buyer.edited;
    expect(state).toBe('published');
    expect(publicView.published.reviews[0]).toStrictEqual(visible);
    expect(publicView.afterHide.reviews).toStrictEqual([publicView.published.reviews[1]]);
    expect(publicView.afterHide.average).toBe(1);
    expect(publicView.empty).toStrictEqual({ count: 0, starSum: 0, average: null, reviews: [] });
    for (const page of Object.values(publicView)) {
      const sum = page.reviews.reduce((total, r) => total + r.stars, 0);
      expect(page).toStrictEqual({ count: page.reviews.length, starSum: sum, reviews: page.reviews,
        average: page.count ? sum / page.count : null });
      for (const row of page.reviews) {
        expect(Object.keys(row).sort()).toStrictEqual([
          'experience', 'packaging', 'reviewId', 'stars', 'submittedAt', 'taste', 'verified', 'version',
        ]);
        expect(row.verified).toBe(true);
        expect([1, 2, 3, 4, 5]).toContain(row.stars);
      }
    }
  });

  it('attributes both sandbox hide records to the seeded pilot OPS moderator', () => {
    // apps/api/src/sandbox/seed.ts grants pilot OPS to Founder A (grant 203).
    // The support persona has only SUP and cannot moderate reviews.
    const pilotOps = '00000000-0000-4000-8000-000000000001';
    const { versions, events } = fixtureReviews().sandbox.history;
    expect(versions.find(v => v.state === 'hidden')?.actorId).toBe(pilotOps);
    expect(events.find(e => e.action === 'hide')?.actorId).toBe(pilotOps);
  });

  it('keeps the report separate from the sandbox moderation decision and restricted history', () => {
    const { buyer, report, sandbox, errors, publicView, orderId } = fixtureReviews();
    const { reviewId, submittedAt } = buyer.edited;
    expect(report.response).toStrictEqual({ status: 201, body: { reviewId, version: report.body.expectedVersion,
      dueAt: '2026-12-09T18:00:00.000Z' } });
    expect(sandbox.hide.body.expectedVersion).toBe(report.response.body.version);
    expect(sandbox.hide.response).toStrictEqual({ status: 200, body: { version: 3 } });
    expect(buyer.hidden).toStrictEqual({ reviewId, version: 3, verified: true, state: 'hidden', submittedAt });
    expect(sandbox.history.reviewId).toBe(reviewId);
    const [initial, replacement, hidden] = sandbox.history.versions;
    expect(initial).toMatchObject({ version: 1, previousVersion: null, at: submittedAt, stars: buyer.recovered.stars });
    expect(replacement).toMatchObject({ version: 2, previousVersion: 1, actorId: initial.actorId, state: 'published',
      stars: buyer.edited.stars, taste: buyer.edited.taste, packaging: null, experience: null });
    expect(Date.parse(replacement.at) - Date.parse(submittedAt)).toBeLessThan(48 * 3_600_000);
    const [flag, decision] = sandbox.history.events;
    expect(hidden).toStrictEqual({ ...replacement, state: 'hidden', version: 3, previousVersion: 2,
      actorId: decision.actorId, at: decision.at });
    expect(initial.actorId).not.toBe(decision.actorId);
    expect(Date.parse(report.response.body.dueAt) - Date.parse(flag.at)).toBe(48 * 3_600_000);
    expect(flag).toMatchObject({ action: 'report', priorVersion: 2, version: null, overdue: false,
      dueAt: report.response.body.dueAt, turnaroundMs: Date.parse(decision.at) - Date.parse(flag.at) });
    expect(decision).toMatchObject({ action: 'hide', priorVersion: 2, version: 3 });
    expect(errors.outsideScope).toStrictEqual(failure(404, 'review_not_found'));
    expect(errors.conflictedParty).toStrictEqual(failure(403, 'review_party'));
    for (const value of [orderId, initial.actorId, decision.actorId, flag.actorId, sandbox.hide.body.note]) {
      expect(JSON.stringify(publicView)).not.toContain(value);
    }
    expect(JSON.stringify(publicView.afterHide)).not.toContain(buyer.edited.taste);
  });
});

describe('P05-16 staged discovery examples', () => {
  it('limits the public addition to the badge pair on a suitable card and omits both fields when stale or sold out', () => {
    const { legacy, fresh, stale, soldOut, delivery, errors } = fixtureTrustDiscovery();
    const { makerId, publicView } = fixtureMakerTrust();
    const [ordinary, eligible] = legacy.listings;
    expect(ordinary.maker.id).toBe(fixtureReviews().makerId);
    for (const view of [fresh, stale, soldOut, delivery]) {
      expect(view.market).toStrictEqual(legacy.market);
      expect(Object.keys(view).sort()).toEqual(view === delivery ? ['alternatives', 'listings', 'market'] : ['listings', 'market']);
    }
    expect(eligible.maker.id).toBe(makerId);
    expect(fresh.listings).toStrictEqual([{ ...eligible, ...publicView.recommended }, ordinary]);
    expect(stale).toStrictEqual(legacy);
    expect(soldOut.listings).toStrictEqual([ordinary, { ...eligible, available: 0 }]);
    expect(delivery.listings).toStrictEqual([fresh.listings[0]]);
    expect(delivery.alternatives).toStrictEqual([ordinary]);
    expect(errors.unknownMarket).toStrictEqual(failure(404, 'market_not_found'));
    expect(Object.keys(legacy.market).sort()).toStrictEqual([
      'checkoutEnabled', 'code', 'currency', 'currencyExponent', 'id', 'languages', 'name', 'timezone',
    ]);
    for (const card of legacy.listings) {
      expect(PublicListing.parse(card)).toStrictEqual(card);
      expect(card.currency).toBe(legacy.market.currency);
      expect(card.available).toBeGreaterThan(0);
    }
  });

  it('round-trips legacy discovery through the existing client and accepts richer wire responses without activation', async () => {
    const { legacy, fresh, delivery } = fixtureTrustDiscovery();
    for (const body of [legacy, fresh]) {
      const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => null,
        fetchImpl: async () => Response.json(body), newKey: () => { throw new Error('unexpected write'); } });
      const result = await client.discovery(body.market.id, 'box');
      expect(result).toStrictEqual({ market: legacy.market, listings: body.listings.map(card => PublicListing.parse(card)) });
    }
    expect(Discovery.parse(legacy)).toStrictEqual(legacy);
    expect(Discovery.parse(delivery).listings).toStrictEqual([legacy.listings[1]]);
  });
});
