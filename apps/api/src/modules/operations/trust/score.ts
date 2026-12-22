import type { Queryable } from '../../../db/pool';
import { err } from '../../../platform/errors';
import type { Decision } from './outcomes';

type Effective = Decision & { sellerOrderId: string; responsibility: string; measuredAt: Date; clockBasis: string };
type Scope = { makerId: string; marketId: string };

/** Internal only. As-of includes decisions known by that instant. Each measurement
 * expires exactly windowDays * 24h later, irrespective of appeals and DST. */
export async function score(db: Queryable, scope: Scope, asOf: Date, windowDays = 90) {
  const duration = windowDays * 86_400_000;
  const windowStartsAt = new Date(asOf.getTime() - duration);
  if (!Number.isSafeInteger(windowDays) || windowDays < 1 || !Number.isFinite(windowStartsAt.getTime())) {
    throw err.invalid('score_window_invalid');
  }
  // Pick the effective version before checking eligibility. Excluding a newer
  // decision must never restore the old version's points.
  const { rows: effective } = await db.query<Effective>(`
    SELECT * FROM (
      SELECT DISTINCT ON (seller_order_id) seller_order_id AS "sellerOrderId", version, outcome, responsibility,
        eligible, point_units AS "pointUnits", measured_at AS "measuredAt", clock_basis AS "clockBasis"
      FROM fulfillment_decisions
      WHERE maker_id=$1 AND market_id=$2 AND measured_at>$3 AND measured_at<=$4
        AND decided_at<=$4 AND recorded_at<=$4
      ORDER BY seller_order_id,version DESC
    ) current_orders ORDER BY "measuredAt","sellerOrderId"`, [scope.makerId, scope.marketId, windowStartsAt, asOf]);

  const excluded = { unresolved: 0, mixed: 0, customer_canceled: 0, verified_no_show: 0 };
  let eligible = 0;
  let pointUnits = 0;
  for (const row of effective) {
    if (row.eligible && row.pointUnits !== null) {
      eligible++;
      pointUnits += row.pointUnits;
    } else if (row.outcome === 'verified_no_show' || row.outcome === 'customer_canceled') {
      excluded[row.outcome]++;
    } else {
      excluded[row.responsibility === 'mixed' ? 'mixed' : 'unresolved']++;
    }
  }
  // Only the display value truncates. Threshold checks use pointUnits >= bps * eligible.
  return { eligible, pointUnits, successBps: eligible ? Math.floor(pointUnits / eligible) : null,
    reason: eligible ? null : 'insufficient_history', excluded, effective, windowStartsAt, asOf,
    nextExpiryAt: effective.length ? new Date(effective[0].measuredAt.getTime() + duration) : null };
}
