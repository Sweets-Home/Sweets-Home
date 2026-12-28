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

import {
  MakerTrust, PublicTrust, PublicReviews, ReviewHistory, OrderReview, TrustDiscovery, TierPolicyNotice,
  MakerEconomics, EconomicsTrace, Statement, fixtureEconomics, fixtureTierPolicy, fixtureReferral,
  prepareReviewAttempt, plan05CopyKey,
} from '../src';

const uid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const key = { idempotencyKey: 'synthetic-p05-command' };
const me = { personId: uid(21), displayName: 'Synthetic', preferredLanguage: 'en', grants: [] };
const ok = (body: unknown, status = 200) => ({ body, status });
function endpoint(...answers: (ReturnType<typeof ok> | 'lost')[]) {
  const calls: { path: string; init: RequestInit; body: unknown }[] = [];
  let token: string | null = 'synthetic';
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => token, newKey: () => 'synthetic-default',
    fetchImpl: async (url, init = {}) => {
      calls.push({ path: String(url).slice('https://example.test'.length), init,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined });
      const answer = answers.shift();
      if (!answer || answer === 'lost') throw new Error('no reply');
      return Response.json(answer.body, { status: answer.status });
    } });
  return { client, calls, signOut: () => { token = null; } };
}

describe('P05-17 reviewed public projections', () => {
  it('separates measured zero, unavailable, empty and exact thresholds', async () => {
    const { owner, publicView, makerId } = fixtureMakerTrust();
    for (const o of Object.values(owner)) expect(MakerTrust.parse(o)).toEqual(o);
    const wire = endpoint(ok(owner.empty), ok(publicView.stale));
    expect(await wire.client.getMakerTrust()).toEqual(owner.empty);
    expect(await wire.client.getPublicTrust(makerId)).toEqual(publicView.stale);
    for (const change of [{ pointUnits: 189999 }, { successBps: null }, { eligibleOrders: -1 }, { verifiedReviews: 9 },
      { ratingSum: 47 }, { reasons: ['unknown'] }, { asOf: owner.recommended.windowStartsAt }]) {
      expect(MakerTrust.safeParse({ ...owner.recommended, ...change }).success).toBe(false);
    }
    expect(MakerTrust.safeParse({ ...owner.empty, successBps: 0 }).success).toBe(false);
    expect(PublicTrust.safeParse({ ...publicView.recommended, reasons: [] }).success).toBe(false);
    expect(PublicTrust.safeParse({ ...publicView.stale, recommended: true }).success).toBe(false);
    expect(plan05CopyKey('insufficient_orders')).toBe('plan05.insufficient_orders');
    expect(plan05CopyKey('arbitrary_private_reason')).toBe('plan05.unavailable');
  });

  it('retains suitable discovery badges and alternatives only through the explicit typed view', async () => {
    const f = fixtureTrustDiscovery();
    const wire = endpoint(ok(f.delivery), ok(f.legacy), ok(f.fresh));
    const filters = { q: 'box', method: 'delivery' as const, region: 'MD', postalCode: '21236' };
    expect(await wire.client.getTrustDiscovery(f.delivery.market.id, filters)).toEqual(f.delivery);
    expect(wire.calls[0].path).toContain('postalCode=21236');
    expect(wire.calls[0].init.cache).toBe('no-store');
    expect(await wire.client.getTrustDiscovery(f.legacy.market.id)).toEqual(f.legacy);
    await expect(wire.client.getTrustDiscovery(uid(222))).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    const card = f.fresh.listings[0];
    for (const extra of [{ available: 0 }, { verifiedReviewCount: null }, { reasons: [] },
      { maker: { ...card.maker, customerId: uid(21) } }]) {
      expect(TrustDiscovery.safeParse({ ...f.fresh, listings: [{ ...card, ...extra }] }).success).toBe(false);
    }
    expect(TrustDiscovery.safeParse({ ...f.delivery, market: { ...f.delivery.market, authorId: uid(1) } }).success).toBe(false);
  });

  it('checks a page against full storefront totals, strips nothing from an accepted public receipt', async () => {
    const f = fixtureReviews();
    const page = f.publicView.published;
    const partial = { ...page, reviews: page.reviews.slice(1) };
    const wire = endpoint(ok(partial), ok({ ...page, reviews: [f.buyer.edited] }));
    expect(await wire.client.getMakerReviews(f.makerId, { offset: 1, limit: 1 })).toEqual(partial);
    await expect(wire.client.getMakerReviews(f.makerId)).rejects.toMatchObject({ code: 'invalid_response' });
    for (const extra of [{ stars: 6 }, { stars: 0 }, { actorId: me.personId }, { verified: false }, { taste: '<img>' }]) {
      expect(PublicReviews.safeParse({ ...page, reviews: [{ ...page.reviews[0], ...extra }] }).success).toBe(false);
    }
    expect(PublicReviews.safeParse({ ...page, starSum: 7, average: 3.5 }).success).toBe(false);
    expect(PublicReviews.safeParse({ ...f.publicView.empty, average: 0 }).success).toBe(false);
    expect(OrderReview.safeParse({ ...f.buyer.hidden, taste: 'private' }).success).toBe(false);
  });
});

describe('P05-17 review commands and recovery', () => {
  it('binds successful writes to owner GET, review, version, content, status and exact key', async () => {
    const f = fixtureReviews();
    const wire = endpoint(f.submit.response, ok(f.buyer.recovered), f.edit.response, ok(f.buyer.edited));
    expect(await wire.client.submitReview(f.orderId, f.submit.body, f.submit)).toEqual(f.submit.response.body);
    expect(await wire.client.editReview(f.orderId, f.edit.body, f.edit)).toEqual(f.edit.response.body);
    expect(wire.calls.map(c => c.path)).toEqual(Array(4).fill(f.path));
    expect(wire.calls.map(c => c.init.method)).toEqual(['POST', 'GET', 'PUT', 'GET']);
    expect(wire.calls[2].init.headers).toMatchObject({ 'idempotency-key': f.edit.idempotencyKey });
    const bad = endpoint(f.submit.response, ok({ ...f.buyer.recovered, reviewId: uid(555) }));
    await expect(bad.client.submitReview(f.orderId, f.submit.body, key)).rejects.toMatchObject({ status: 0 });
    for (const stars of [-1, 6, 2.5]) await expect(bad.client.submitReview(f.orderId, { stars }, key)).rejects.toMatchObject({ status: 422 });
    await expect(bad.client.submitReview(f.orderId, { stars: 3 }, { idempotencyKey: '' })).rejects.toMatchObject({ status: 422 });
    expect(bad.calls).toHaveLength(2);
  });
  it('recovers lost replies across navigation with the same actor and never silently resends', async () => {
    const f = fixtureReviews();
    const attempt = prepareReviewAttempt(me.personId, f.orderId, f.submit.body, f.submit.idempotencyKey);
    expect(JSON.stringify(attempt)).not.toContain(f.submit.body.packaging);
    const first = endpoint('lost');
    await expect(first.client.submitReview(f.orderId, f.submit.body, f.submit)).rejects.toMatchObject({ status: 0 });
    const restart = endpoint(ok(me), ok(f.buyer.recovered));
    expect(await restart.client.recoverReview(JSON.parse(JSON.stringify(attempt)))).toEqual({ state: 'confirmed', review: f.buyer.recovered });
    expect(restart.calls.map(c => c.init.method)).toEqual(['GET', 'GET']);
    const switched = endpoint(ok({ ...me, personId: uid(22) }));
    await expect(switched.client.recoverReview(attempt)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    expect(switched.calls).toHaveLength(1);
    const changed = endpoint(ok(me), ok(f.buyer.hidden));
    expect(await changed.client.recoverReview(attempt)).toEqual({ state: 'changed', review: f.buyer.hidden });
    const denied = endpoint(f.errors.otherBuyerRead);
    await expect(denied.client.getOrderReview(f.orderId)).rejects.toMatchObject({ status: 404 });
    denied.signOut();
    await expect(denied.client.recoverReview(attempt)).rejects.toMatchObject({ status: 401 });
    expect(denied.calls).toHaveLength(1);
  });
  it('only retries after lookup with the exact same draft, order, actor and key', async () => {
    const f = fixtureReviews();
    const attempt = prepareReviewAttempt(me.personId, f.orderId, f.submit.body, f.submit.idempotencyKey);
    const wire = endpoint(ok(me), f.errors.otherBuyerRead, f.submit.response, ok(f.buyer.recovered));
    await expect(wire.client.resumeReview(attempt, { stars: 2 })).rejects.toMatchObject({ status: 422 });
    await expect(wire.client.resumeReview({ ...attempt, orderId: uid(51) }, f.submit.body)).rejects.toMatchObject({ status: 422 });
    expect(wire.calls).toHaveLength(0);
    expect(await wire.client.resumeReview(attempt, f.submit.body)).toMatchObject({ state: 'confirmed', review: f.buyer.recovered });
    expect(wire.calls.map(c => c.init.method)).toEqual(['GET', 'GET', 'POST', 'GET']);
    expect(wire.calls[2].init.headers).toMatchObject({ 'idempotency-key': f.submit.idempotencyKey });
  });
  it('rejects stale edits and binds moderation and history to the reviewed object', async () => {
    const f = fixtureReviews();
    const id = f.buyer.edited.reviewId;
    const wire = endpoint(f.errors.staleEdit, f.report.response, f.sandbox.hide.response, ok(f.sandbox.history), ok(f.sandbox.history));
    await expect(wire.client.editReview(f.orderId, f.edit.body, key)).rejects.toMatchObject({ status: 409, code: 'review_version_conflict' });
    expect(await wire.client.reportReview(id, { expectedVersion: 2, reasonCode: 'privacy' }, key)).toEqual(f.report.response.body);
    expect(await wire.client.moderateReview(id, { expectedVersion: 2, action: 'hide', reasonCode: 'privacy' }, key)).toEqual({ version: 3 });
    expect(await wire.client.getReviewHistory(id)).toEqual(f.sandbox.history);
    await expect(wire.client.getReviewHistory(uid(777))).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    expect(ReviewHistory.safeParse({ ...f.sandbox.history, versions: f.sandbox.history.versions.slice(1) }).success).toBe(false);
    await expect(wire.client.moderateReview(id, { expectedVersion: 2, action: 'remove', reasonCode: 'spam', note: '' }, key))
      .rejects.toMatchObject({ status: 422 });
  });
});

describe('P05-17 financial views', () => {
  it('keeps old statements, provisional grants, closed pages, adjustments and staff evidence distinct', async () => {
    const f = fixtureEconomics();
    expect(Statement.parse(f.legacy)).toEqual(f.legacy);
    const wire = endpoint(ok(f.pending), ok(f.closed), ok(f.finance), ok(f.replay.response, 202));
    expect(await wire.client.getMakerEconomics(f.pending.week)).toEqual(f.pending);
    expect(await wire.client.getMakerEconomics(f.closed.week, { version: 1, ...f.scope })).toEqual(f.closed);
    expect(await wire.client.getEconomicsTrace(f.finance.orderId, f.scope)).toEqual(f.finance);
    expect(await wire.client.recheckEconomics(f.replay.reviewId, f.replay.body, key)).toEqual(f.replay.response);
    expect(wire.calls[3].body).toEqual(f.replay.body);
    for (const extra of [{ version: 0 }, { qualified: -1 }, { marketplace: 10 }, { state: 'unknown' }, { earnedBps: 1400 },
      { adjustments: [-400] }, { unitsToNextTier: 123 }, { providerReferences: ['private'] }, { benefitWeek: '2026-12-14' }]) {
      expect(MakerEconomics.safeParse({ ...f.closed, ...extra }).success).toBe(false);
    }
    const sale = f.closed.orders[0];
    for (const extra of [{ postedAdjustmentMinor: 0 }, { correctedCommissionMinor: 1600 }, { currency: 'GBP' },
      { corrections: [{ ...sale.corrections[0], state: 'paid' }] }]) {
      expect(MakerEconomics.safeParse({ ...f.closed, orders: [{ ...sale, ...extra }] }).success).toBe(false);
    }
    for (const extra of [{ correctedCommissionMinor: 1600 }, { providerReferences: [] }, { journals: [] },
      { snapshotLines: [] }, { corrections: [{ ...f.finance.corrections[0], makerDeltaMinor: -400 }] }]) {
      expect(EconomicsTrace.safeParse({ ...f.finance, ...extra }).success).toBe(false);
    }
  });
  it('binds scope, order, version and market before exposing receipts', async () => {
    const f = fixtureEconomics();
    const wire = endpoint(ok(f.closed), ok(f.closed), ok(f.finance), ok(f.finance), ok(f.replay.response, 202), f.errors.denied);
    await expect(wire.client.getMakerEconomics(f.closed.week, { version: 2 })).rejects.toMatchObject({ status: 0 });
    await expect(wire.client.getMakerEconomics(f.closed.week, { ...f.scope, makerId: uid(502) })).rejects.toMatchObject({ status: 0 });
    await expect(wire.client.getEconomicsTrace(uid(992))).rejects.toMatchObject({ status: 0 });
    await expect(wire.client.getEconomicsTrace(f.finance.orderId, { ...f.scope, currency: 'GBP' })).rejects.toMatchObject({ status: 0 });
    await expect(wire.client.recheckEconomics(f.replay.reviewId, { ...f.replay.body, expectedVersion: 4 }, key))
      .rejects.toMatchObject({ status: 0 });
    await expect(wire.client.getEconomicsTrace(f.finance.orderId)).rejects.toMatchObject({ status: 403 });
    await expect(wire.client.getMakerEconomics('2026-12-08')).rejects.toMatchObject({ status: 422 });
    expect(wire.calls).toHaveLength(6);
  });
  it('covers authorized policy changes, notices, denials and stale versions', async () => {
    const f = fixtureTierPolicy();
    const wire = endpoint(ok(f.maker), ok(f.history), ok(f.receipt, 201), f.stale);
    expect(await wire.client.getMakerTierPolicy()).toEqual(f.maker);
    expect(await wire.client.listTierPolicies(f.scope)).toEqual(f.history);
    expect(await wire.client.publishTierPolicy(f.input, key)).toEqual(f.receipt);
    await expect(wire.client.publishTierPolicy(f.input, key)).rejects.toMatchObject({ status: 409, code: 'tier_policy_changed' });
    await expect(wire.client.publishTierPolicy({ ...f.input, thresholds: [4, 4] }, key)).rejects.toMatchObject({ status: 422 });
    expect(TierPolicyNotice.parse(f.notice)).toEqual(f.notice);
    for (const extra of [{ authorId: uid(1) }, { providerRef: 'private' }, { contextId: 'private' }]) {
      expect(TierPolicyNotice.safeParse({ ...f.notice, ...extra }).success).toBe(false);
    }
  });
  it('exchanges referral tokens only in request bodies and checks replacements and revocations', async () => {
    const f = fixtureReferral();
    const wire = endpoint(ok(f.issued, 201), ok(f.list), ok(f.resolved), ok(f.signedIn), ok(f.replaced, 201),
      ok(f.revoked), ok(f.revoked), f.invalid);
    expect(await wire.client.issueReferralLink(key)).toEqual(f.issued);
    expect(await wire.client.listReferralLinks()).toEqual(f.list);
    expect(await wire.client.resolveReferral({ linkToken: f.token })).toEqual(f.resolved);
    expect(await wire.client.resolveReferral({ linkToken: f.token, contextId: f.resolved.contextId })).toEqual(f.signedIn);
    expect(wire.calls.every(c => !c.path.includes(f.token))).toBe(true);
    expect(wire.calls[2].body).toEqual({ linkToken: f.token });
    expect(await wire.client.replaceReferralLink(f.issued.linkId, { reason: 'replace' }, key)).toEqual(f.replaced);
    expect(await wire.client.revokeReferralLink(f.issued.linkId, { reason: 'revoke' }, key)).toEqual(f.revoked);
    await expect(wire.client.revokeReferralLink(f.replaced.linkId, { reason: 'revoke' }, key)).rejects.toMatchObject({ status: 0 });
    await expect(wire.client.resolveReferral({ linkToken: f.token })).rejects.toMatchObject({ status: 404 });
    await expect(wire.client.resolveReferral({ linkToken: '../unsafe' })).rejects.toMatchObject({ status: 422 });
    expect(wire.calls).toHaveLength(8);
  });
});

describe('P05-17 boundaries across navigation and reclassification', () => {
  it('allows excluded activity to expire without inventing a success percentage', () => {
    const { empty, low } = fixtureMakerTrust().owner;
    const excluded = { ...empty, nextExpiryAt: low.nextExpiryAt };
    expect(MakerTrust.parse(excluded)).toEqual(excluded);
    expect(MakerTrust.safeParse({ ...excluded, nextExpiryAt: excluded.asOf }).success).toBe(false);
    expect(MakerTrust.safeParse({ ...low, nextExpiryAt: null }).success).toBe(false);
  });

  it('discards a reply after sign-out and preserves an edited receipt on restart', async () => {
    const f = fixtureReviews();
    const attempt = prepareReviewAttempt(me.personId, f.orderId, f.edit.body, f.edit.idempotencyKey, f.buyer.recovered.reviewId);
    const agent = endpoint(ok(me), ok(f.buyer.edited));
    expect(await agent.client.resumeReview(attempt, f.edit.body)).toEqual({ state: 'confirmed', review: f.buyer.edited });
    expect(agent.calls).toHaveLength(2);
    let active: string | null = 'synthetic';
    const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => active, fetchImpl: async () => {
      active = null;
      return Response.json(f.buyer.edited);
    } });
    await expect(client.getOrderReview(f.orderId)).rejects.toMatchObject({ status: 401 });
    const declined = endpoint(f.submit.response, f.errors.otherBuyerRead);
    await expect(declined.client.submitReview(f.orderId, f.submit.body, key)).rejects.toMatchObject({ status: 0, code: 'review_outcome_unknown' });
    expect(declined.calls.map(c => c.init.method)).toEqual(['POST', 'GET']);
  });

  it('isolates referral context to the private signup or login body', async () => {
    const { contextId } = fixtureReferral().resolved;
    const session = { personId: me.personId, displayName: me.displayName, token: 'synthetic', expiresAt: '2026-12-09T15:00:00.000Z' };
    const input = { email: 'synthetic@example.test', password: 'synthetic-only', referralContextId: contextId };
    const wire = endpoint(ok(session, 201), ok(session));
    expect(await wire.client.accountSignup({ ...input, displayName: me.displayName })).toEqual(session);
    expect(await wire.client.accountLogin(input)).toEqual(session);
    for (const call of wire.calls) {
      expect(call.path).not.toContain(contextId);
      expect(call.body).toMatchObject({ referralContextId: contextId });
      expect(call.init.cache).toBe('no-store');
    }
    await expect(wire.client.accountLogin({ ...input, referralContextId: 'bad' })).rejects.toMatchObject({ status: 422 });
    expect(wire.calls).toHaveLength(2);
  });

  it('keeps legacy discovery free of private market metadata too', async () => {
    const { legacy } = fixtureTrustDiscovery();
    const wire = endpoint(ok({ ...legacy, market: { ...legacy.market, actorId: uid(1), suspension: 'private' } }));
    expect(await wire.client.discovery(legacy.market.id)).toEqual(legacy);
  });

  it('checks a signed unwind, a planned credit and a held discrepancy without recalculating a payout', () => {
    const { closed, finance } = fixtureEconomics();
    const order = closed.orders[0];
    const line = order.corrections[0];
    const unwind = { ...line, version: 2, lineId: uid(909), plan: null, policyId: null, makerDeltaMinor: -400,
      targetBps: 1600, targetCommissionMinor: 1600 };
    const reversed = { ...order, corrections: [line, unwind], plannedCommissionMinor: 1600, postedAdjustmentMinor: 0,
      correctedCommissionMinor: 1600 };
    const page = { ...closed, orders: [reversed], adjustments: [400, -400] };
    expect(MakerEconomics.parse(page)).toEqual(page);
    expect(MakerEconomics.safeParse({ ...page, adjustments: [400, 400] }).success).toBe(false);
    const planned = { ...closed, orders: [{ ...order, postedAdjustmentMinor: 0, correctedCommissionMinor: 1600,
      corrections: [{ ...line, state: 'planned' }] }], adjustments: [] };
    expect(MakerEconomics.parse(planned)).toEqual(planned);
    const issue = { id: uid(998), issue: 'disputed_allocation', reference: order.orderId, version: 1, status: 'open',
      action: 'investigate', reason: 'disputed_allocation', actorId: null, evidenceRef: order.orderId, recordedAt: closed.asOf };
    const held = { ...finance, requiresReview: true, reviews: [issue], correctedCommissionMinor: null,
      adjustmentEvidence: [...finance.adjustmentEvidence, { adjustmentId: uid(999), journalId: null, verified: false }] };
    expect(EconomicsTrace.parse(held)).toEqual(held);
    expect(EconomicsTrace.safeParse({ ...held, reviews: [{ ...issue, reference: uid(42) }] }).success).toBe(false);
  });
});

describe('P05-17 independent review corrections', () => {
  it('accepts stricter service denials without granting a badge below the pilot floor', () => {
    const row = fixtureMakerTrust().owner.recommended;
    for (const reason of ['low_success', 'low_rating', 'insufficient_orders', 'insufficient_reviews']) {
      const stricter = { ...row, recommended: false, reasons: [reason] };
      expect(MakerTrust.parse(stricter)).toEqual(stricter);
    }
    for (const change of [{ pointUnits: 189999, successBps: 9499 }, { eligibleOrders: 19, pointUnits: 180500 },
      { ratingSum: 47 }, { verifiedReviews: 9, ratingSum: 45 }, { recommended: false, reasons: ['low_success'], successBps: 9501 },
      { recommended: false, reasons: ['low_success'], pointUnits: 200000, successBps: 10000 },
      { recommended: false, reasons: ['insufficient_orders', 'low_success'] }]) {
      expect(MakerTrust.safeParse({ ...row, ...change }).success).toBe(false);
    }
  });

  it('preserves both refund attempts irrespective of ID ordering', async () => {
    const { finance } = fixtureEconomics();
    const superseded = { refundId: uid(711), providerRef: 'synthetic-retry-1', status: 'superseded', obligationMinor: 10600 };
    const settled = { ...superseded, refundId: uid(712), providerRef: 'synthetic-retry-2', status: 'settled' };
    for (const refunds of [[superseded, settled], [settled, superseded]]) {
      const body = { ...finance, refunds };
      expect(await endpoint(ok(body)).client.getEconomicsTrace(finance.orderId)).toEqual(body);
    }
    expect(EconomicsTrace.safeParse({ ...finance, refunds: [settled, settled] }).success).toBe(false);
    expect(EconomicsTrace.safeParse({ ...finance, refunds: [{ ...settled, status: 'invented' }] }).success).toBe(false);
  });

  it('compares retained product with the active invoice in Finance while preserving the original basis', () => {
    const { closed, finance } = fixtureEconomics();
    const updated = { basisMinor: 1000, retainedBasisMinor: 1500, estimateCommissionMinor: 160, originalCommissionMinor: 160,
      requiresReview: true, correctedCommissionMinor: null, postedAdjustmentMinor: 0, plannedCommissionMinor: null, corrections: [] };
    const page = { ...closed, orders: [{ ...closed.orders[0], ...updated }], adjustments: [] };
    expect(MakerEconomics.parse(page)).toEqual(page);
    const original = { invoiceId: uid(713), version: 1, basisMinor: 1000, totalMinor: 1590, issuedAt: finance.confirmedAt };
    const amended = { ...original, invoiceId: uid(714), version: 2, basisMinor: 1500 };
    const issue = { id: uid(715), issue: 'unreconciled_totals', reference: finance.orderId, version: 1, status: 'open',
      action: 'investigate', reason: 'unreconciled_totals', actorId: null, evidenceRef: finance.orderId, recordedAt: closed.asOf };
    const view = { ...finance, ...updated, journals: [], providerReferences: [], adjustmentEvidence: [],
      snapshotLines: [{ lineId: uid(716), basisMinor: 1000, commissionMinor: 160 }], reviews: [issue], invoices: [original, amended] };
    expect(EconomicsTrace.parse(view)).toEqual(view);
    for (const invoices of [[original], [amended], [original, { ...amended, version: 3 }],
      [original, { ...amended, totalMinor: 1 }], [{ ...original, basisMinor: 900 }, amended],
      [original, { ...amended, invoiceId: original.invoiceId }]]) {
      expect(EconomicsTrace.safeParse({ ...view, invoices }).success).toBe(false);
    }
  });

  it('accepts a commission above the original only when a recorded price change explains it', () => {
    const { closed, finance } = fixtureEconomics();
    const change = { revisionId: uid(720), version: 2, outcome: 'activated', appliedAt: closed.asOf,
      basisDeltaMinor: 283, commissionDeltaMinor: 45, deliveryDeltaMinor: 0, makerDeltaMinor: 238 };
    const plain = { basisMinor: 1800, retainedBasisMinor: 1800, estimateCommissionMinor: 288, originalCommissionMinor: 288,
      correctedCommissionMinor: 288, postedAdjustmentMinor: 0, plannedCommissionMinor: null, corrections: [] };
    const priceChange = { changes: [change], revisedBasisMinor: 2083, revisedCommissionMinor: 333 };
    const raised = { ...plain, correctedCommissionMinor: 333, priceChange };
    const page = (order: object) => ({ ...closed, orders: [{ ...closed.orders[0], ...order }], adjustments: [] });
    expect(MakerEconomics.parse(page(plain))).toEqual(page(plain));
    expect(MakerEconomics.parse(page(raised))).toEqual(page(raised));
    // A later missing item may lower it again. A discount lowers what may stay.
    expect(MakerEconomics.safeParse(page({ ...raised, correctedCommissionMinor: 300 })).success).toBe(true);
    const cut = { changes: [{ ...change, outcome: 'price_only', basisDeltaMinor: -283, commissionDeltaMinor: -45, makerDeltaMinor: -238 }],
      revisedBasisMinor: 1517, revisedCommissionMinor: 243 };
    expect(MakerEconomics.safeParse(page({ ...plain, correctedCommissionMinor: 243, priceChange: cut })).success).toBe(true);
    for (const wrong of [
      { ...plain, correctedCommissionMinor: 289 }, { ...plain, correctedCommissionMinor: 333 },
      { ...raised, correctedCommissionMinor: 334 }, { ...plain, priceChange: cut },
      { ...raised, priceChange: { ...priceChange, revisedCommissionMinor: 334 }, correctedCommissionMinor: 334 },
      { ...raised, priceChange: { ...priceChange, revisedBasisMinor: 2084 } },
      { ...raised, priceChange: { ...priceChange, changes: [] } },
      { ...raised, priceChange: { ...priceChange, changes: [{ ...change, makerDeltaMinor: 239 }] } },
      { ...raised, priceChange: { ...priceChange, changes: [{ ...change, outcome: 'price_only' }] } },
      { ...raised, priceChange: { changes: [change, change], revisedBasisMinor: 2366, revisedCommissionMinor: 378 } },
      { ...raised, priceChange: { ...priceChange, changes: [{ ...change, journalId: uid(721) }] } },
    ]) expect(MakerEconomics.safeParse(page(wrong)).success, JSON.stringify(wrong)).toBe(false);

    // A sale whose commission record is missing shows the difference, without figures to add it to.
    const unknown = { ...raised, snapshotId: null, source: null, confirmedAt: null, originalBps: null, originalCommissionMinor: null, estimateBps: null,
      estimateCommissionMinor: null, basisMinor: null, correctedCommissionMinor: null, requiresReview: true, qualified: null, policyId: null,
      confirmationPlan: null, retainedBasisMinor: null, priceChange: { ...priceChange, revisedBasisMinor: null, revisedCommissionMinor: null } };
    expect(MakerEconomics.parse(page(unknown))).toEqual(page(unknown));
    expect(MakerEconomics.safeParse(page({ ...unknown, priceChange })).success).toBe(false);
    expect(MakerEconomics.safeParse(page({ ...raised, priceChange: unknown.priceChange })).success).toBe(false);

    const capture = { ...finance.journals.find(j => j.kind === 'capture')!, commissionMinor: 288, makerMinor: 1512 };
    const journal = { journalId: uid(721), kind: 'revision_applied', providerRef: null, commissionMinor: 45, makerMinor: 238, verified: true };
    const original = { invoiceId: uid(722), version: 1, basisMinor: 1800, totalMinor: 1908, issuedAt: closed.asOf };
    const view = { ...finance, ...raised, priceChange: { ...priceChange, changes: [{ ...change, journalId: journal.journalId }] },
      journals: [capture, journal], providerReferences: [capture.providerRef],
      adjustmentEvidence: [{ adjustmentId: uid(723), journalId: journal.journalId, verified: true }],
      snapshotLines: [{ lineId: uid(724), basisMinor: 1800, commissionMinor: 288 }],
      invoices: [original, { ...original, invoiceId: uid(725), version: 2, basisMinor: 2083, totalMinor: 2208 }] };
    expect(EconomicsTrace.parse(view)).toEqual(view);
    for (const wrong of [
      { journals: [capture, { ...journal, commissionMinor: 44, makerMinor: 239 }], correctedCommissionMinor: 332 },
      { journals: [capture, { ...journal, kind: 'missing_item_refund' }] },
      { adjustmentEvidence: [] }, { priceChange: undefined }, { invoices: [original] },
      { journals: [capture, journal, { ...journal, journalId: uid(726), commissionMinor: 0, makerMinor: 0 }] },
    ]) expect(EconomicsTrace.safeParse({ ...view, ...wrong }).success, JSON.stringify(wrong)).toBe(false);

    // Two changes in force, one of them without a correct posting: Finance still sees the sale, marked for review.
    const [, second] = view.invoices;
    const third = { ...second, invoiceId: uid(727), version: 3, basisMinor: 1894, totalMinor: 2008 };
    const words = { ...second, invoiceId: uid(728), version: 3 };
    const under = { requiresReview: true, reviews: [{ id: uid(729), issue: 'unreconciled_totals', reference: view.orderId, version: 1, status: 'open',
      action: null, reason: 'Synthetic', evidenceRef: null, recordedAt: closed.asOf, actorId: null }] };
    const early = [original, { ...original, invoiceId: uid(730), version: 2, basisMinor: 1611, totalMinor: 1708 }, { ...third, basisMinor: 1894, totalMinor: 2008 }];
    for (const invoices of [[...view.invoices, third], early]) {
      expect(EconomicsTrace.safeParse({ ...view, ...under, invoices }).success).toBe(true);
      expect(EconomicsTrace.safeParse({ ...view, invoices }).success).toBe(false); // a real step without its change needs a review
    }
    // New words have an invoice and no posting. A moved total counts even when the product does not change.
    expect(EconomicsTrace.safeParse({ ...view, invoices: [...view.invoices, words] }).success).toBe(true);
    expect(EconomicsTrace.safeParse({ ...view, invoices: [...view.invoices, { ...words, totalMinor: 2300 }] }).success).toBe(false);
    for (const wrong of [
      { invoices: [original, { ...second, basisMinor: 2082 }] }, { invoices: [original, { ...second, basisMinor: 1800, totalMinor: 1908 }] },
      { invoices: view.invoices, priceChange: undefined }, { invoices: view.invoices, correctedCommissionMinor: 334 },
    ]) expect(EconomicsTrace.safeParse({ ...view, ...under, ...wrong }).success, JSON.stringify(wrong)).toBe(false);
  });

  it('binds qualifications, correction applications and verified evidence to their own records', () => {
    const { finance } = fixtureEconomics();
    const [week] = finance.weeks;
    const [target, other] = week.members;
    const [correction] = finance.corrections;
    for (const members of [[{ ...target, orderId: uid(719) }, other], [target, { ...other, qualificationId: target.qualificationId }]]) {
      expect(EconomicsTrace.safeParse({ ...finance, weeks: [{ ...week, members }] }).success).toBe(false);
    }
    const older = { ...week, members: [{ ...target, qualificationId: uid(717) }, other] };
    expect(EconomicsTrace.safeParse({ ...finance, weeks: [older] }).success).toBe(true);
    expect(EconomicsTrace.safeParse({ ...finance, corrections: [{ ...correction, originalApplicationId: correction.applicationId }] })
      .success).toBe(false);
    expect(EconomicsTrace.safeParse({ ...finance, adjustmentEvidence: [...finance.adjustmentEvidence,
      { adjustmentId: uid(718), journalId: null, verified: true }] }).success).toBe(false);
  });

  it('checks distinct snapshot ownership and counts only a complete week', async () => {
    const { closed } = fixtureEconomics();
    const [first] = closed.orders;
    const next = { ...first, orderId: uid(932), snapshotId: uid(720), postedAdjustmentMinor: 0,
      correctedCommissionMinor: 1600, plannedCommissionMinor: null, corrections: [] };
    const complete = { ...closed, orders: [first, next], nextCursor: null };
    const partial = { ...complete, orders: [next], adjustments: [] };
    expect(MakerEconomics.safeParse({ ...complete, orders: [first, { ...next, snapshotId: first.snapshotId }] }).success).toBe(false);
    const wire = endpoint(ok(complete), ok(partial), ok({ ...complete, orders: [{ ...first, qualified: false }, next] }));
    expect(await wire.client.getMakerEconomics(closed.week)).toEqual(complete);
    expect(await wire.client.getMakerEconomics(closed.week, { cursor: closed.nextCursor, limit: 1 })).toEqual(partial);
    await expect(wire.client.getMakerEconomics(closed.week)).rejects.toMatchObject({ status: 0 });
  });

  it('allows moderation to change visibility only, leaving ratings and comments intact', () => {
    const { history } = fixtureReviews().sandbox;
    const [original, edited, hidden] = history.versions;
    for (const extra of [{ stars: 1 }, { taste: null }, { packaging: 'altered' }, { experience: 'altered' }]) {
      expect(ReviewHistory.safeParse({ ...history, versions: [original, edited, { ...hidden, ...extra }] }).success).toBe(false);
    }
  });
});
