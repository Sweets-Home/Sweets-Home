import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import { currentSetting } from '../../identity/governance/records';
import { score } from './score';

export type Scope = { makerId: string; marketId: string };
type Thresholds = { minOrders: number; minReviews: number; minSuccessBps: number; minRatingTenths: number; windowDays: number };
type Totals = { eligibleOrders: number; pointUnits: number; verifiedReviews: number; ratingSum: number };
type Policy = Thresholds & { id: string; version: number };
type Snapshot = Totals & {
  policyId: string; inputVersion: number; source: string | null; windowStartsAt: Date; asOf: Date;
  nextExpiryAt: Date | null; recommended: boolean; reasons: string[]; restricted: boolean;
};

// D5 is a fixture for an authorized policy writer. Reads never invent or activate a policy.
export const pilotThresholds: Thresholds = {
  minOrders: 20, minReviews: 10, minSuccessBps: 9500, minRatingTenths: 48, windowDays: 90,
};
export const day = 86_400_000;

export function meetsThresholds(counts: Totals, policy: Thresholds) {
  const reasons: string[] = [];
  const orders = counts.eligibleOrders >= policy.minOrders;
  const reviews = counts.verifiedReviews >= policy.minReviews;
  if (!orders) reasons.push('insufficient_orders');
  if (!reviews) reasons.push('insufficient_reviews');
  if (orders && counts.pointUnits < policy.minSuccessBps * counts.eligibleOrders) reasons.push('low_success');
  if (reviews && 10 * counts.ratingSum < policy.minRatingTenths * counts.verifiedReviews) reasons.push('low_rating');
  return reasons;
}

async function latest(tx: Tx, scope: Scope) {
  const { rows: [row] } = await tx.query<Snapshot>(`
    SELECT s.policy_id AS "policyId", s.input_version AS "inputVersion", a.after->>'source' AS source,
      s.window_starts_at AS "windowStartsAt", s.as_of AS "asOf", s.next_expiry_at AS "nextExpiryAt",
      s.eligible_orders AS "eligibleOrders", s.point_units AS "pointUnits", s.verified_reviews AS "verifiedReviews",
      s.star_sum AS "ratingSum", s.recommended, s.reasons, s.restricted
    FROM trust_snapshots s LEFT JOIN audit_events a ON a.subject_type='trust_snapshot' AND a.subject_id=s.id
      AND a.market_id=s.market_id AND a.action='trust.refreshed' AND a.actor_kind='service'
    WHERE s.maker_id=$1 AND s.market_id=$2
    ORDER BY s.input_version DESC,s.as_of DESC LIMIT 1`, [scope.makerId, scope.marketId]);
  return row as Snapshot | undefined;
}

// Append-only decisions and review versions give a revision even if several
// changes share a timestamp. Count history before applying rolling cutoffs.
// The snapshot audit binds the exact revisions to a monotonic per-store version.
export async function trustState(tx: Tx, scope: Scope, now: Date) {
  const prior = await latest(tx, scope);
  const restriction = await currentSetting(tx, 'suspend:' + scope.makerId);
  const { rows: [policy] } = await tx.query<Policy>(`
    SELECT id,version,min_orders AS "minOrders",min_reviews AS "minReviews",
      min_success_bps AS "minSuccessBps",min_rating_tenths AS "minRatingTenths",window_days AS "windowDays"
    FROM trust_policies WHERE valid_from<=$1 AND created_at<=$1 ORDER BY valid_from DESC LIMIT 1`, [now]);
  const { rows: [store] } = await tx.query<{
    status: string; suspension: string | null; active: boolean; makerVersion: number; marketVersion: number;
    completed: number; decisions: number; reviews: number; versions: number;
  }>(`
    SELECT m.status,m.suspension_request_id AS suspension,m.version AS "makerVersion",k.version AS "marketVersion",
      k.browsing_enabled AND k.state='active' AS active,
      (SELECT count(*) FROM seller_orders WHERE maker_id=m.id AND market_id=m.market_id
        AND status='completed' AND completed_at<=$3) AS completed,
      (SELECT count(*) FROM fulfillment_decisions WHERE maker_id=m.id AND market_id=m.market_id
        AND measured_at<=$3 AND decided_at<=$3 AND recorded_at<=$3) AS decisions,
      (SELECT count(*) FROM verified_reviews WHERE maker_id=m.id AND market_id=m.market_id
        AND submitted_at<=$3 AND updated_at<=$3) AS reviews,
      (SELECT count(*) FROM verified_reviews r JOIN review_versions v ON v.review_id=r.id
        WHERE r.maker_id=m.id AND r.market_id=m.market_id AND v.at<=$3) AS versions
    FROM makers m JOIN markets k ON k.id=m.market_id WHERE m.id=$1 AND m.market_id=$2`,
  [scope.makerId, scope.marketId, now]);
  if (!store) throw err.notFound('maker_not_found');
  const restricted = store.status === 'restricted' || !!store.suspension || !!(restriction && restriction.status !== 'lifted');
  const restrictionRef = restricted ? store.suspension ?? restriction?.requestId ?? 'store:' + store.makerVersion : null;
  const blocked = restricted ? 'restricted' : store.status !== 'active' || !store.active ? 'inactive_store' : null;
  const source = digest({ scope, policy: policy?.id, store, request: restriction?.requestId, status: restriction?.status });
  const fresh = !!(policy && prior && prior.policyId === policy.id && prior.source === source
    && prior.asOf <= now && +now < +prior.asOf + day && (!prior.nextExpiryAt || now < prior.nextExpiryAt)
    && prior.restricted === restricted && (!blocked || !prior.recommended));
  return { policy, source, prior, restricted, restrictionRef, blocked, fresh };
}

export async function calculateBadge(tx: Tx, scope: Scope, asOf: Date, policy: Policy, blocked: string | null) {
  const result = await score(tx, scope, asOf, policy.windowDays);
  // Moderation and edits affect publication and stars, never the start of the
  // observation period. Reviews do not have to be on score-eligible orders.
  const { rows: [ratings] } = await tx.query<{ verifiedReviews: number; ratingSum: number; first: Date | null }>(`
    SELECT count(*) AS "verifiedReviews",coalesce(sum(r.stars),0) AS "ratingSum",min(r.submitted_at) AS first
    FROM verified_reviews r JOIN seller_orders o ON o.id=r.seller_order_id AND o.customer_id=r.customer_id
      AND o.maker_id=r.maker_id AND o.market_id=r.market_id
    JOIN makers m ON m.id=r.maker_id AND m.person_id<>r.customer_id
    WHERE r.maker_id=$1 AND r.market_id=$2 AND r.state='published' AND r.submitted_at>$3
      AND r.submitted_at<=$4 AND r.updated_at<=$4 AND o.status='completed' AND o.completed_at<=r.submitted_at
      AND r.submitted_at<o.completed_at+interval '336 hours'`,
  [scope.makerId, scope.marketId, result.windowStartsAt, asOf]);
  const counts = { eligibleOrders: result.eligible, pointUnits: result.pointUnits,
    verifiedReviews: ratings.verifiedReviews, ratingSum: ratings.ratingSum };
  const reasons = meetsThresholds(counts, policy);
  if (blocked) reasons.push(blocked);
  const expires = ratings.first && new Date(+ratings.first + policy.windowDays * day);
  const nextExpiryAt = expires && (!result.nextExpiryAt || expires < result.nextExpiryAt) ? expires : result.nextExpiryAt;
  return { ...counts, windowStartsAt: result.windowStartsAt, nextExpiryAt, reasons, recommended: !reasons.length };
}

export async function makerTrust(tx: Tx, scope: Scope, now: Date) {
  const { policy, prior, blocked, fresh } = await trustState(tx, scope, now);
  if (!fresh || !prior) return {
    eligibleOrders: null, verifiedReviews: null, successBps: null, pointUnits: null, ratingSum: null,
    recommended: false, reasons: [blocked ?? (policy ? 'refresh_pending' : 'policy_unavailable')],
  };
  return {
    eligibleOrders: prior.eligibleOrders, verifiedReviews: prior.verifiedReviews, ratingSum: prior.ratingSum,
    pointUnits: prior.pointUnits, successBps: prior.eligibleOrders ? Math.floor(prior.pointUnits / prior.eligibleOrders) : null,
    asOf: prior.asOf, windowStartsAt: prior.windowStartsAt, nextExpiryAt: prior.nextExpiryAt,
    recommended: !blocked && prior.recommended, reasons: prior.reasons,
  };
}

export async function publicTrust(tx: Tx, scope: Scope, now: Date) {
  const { prior, blocked, fresh } = await trustState(tx, scope, now);
  if (blocked) throw err.notFound('maker_not_found');
  return fresh && prior ? { recommended: prior.recommended, verifiedReviewCount: prior.verifiedReviews }
    : { recommended: false, verifiedReviewCount: null };
}
