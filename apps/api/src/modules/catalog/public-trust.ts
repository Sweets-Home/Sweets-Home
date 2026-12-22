import type { Tx } from '../../db/pool';
import { digest } from '../../platform/idempotency';
import { day } from '../operations/trust/badge';

type Badge = { makerId: string; verifiedReviewCount: number };
type Candidate = Badge & {
  source: string; policy: string; request: string | null; status: string | null;
  makerVersion: number; marketVersion: number; completed: number; decisions: number; reviews: number; versions: number;
};

/**
 * Batch the freshness checks from P05-15 publicTrust. Only the projector can
 * award a badge. We compare the audited source revision, never recompute a
 * score or read private reviews, order identities or restriction reasons.
 */
export async function publicBadges(tx: Tx, marketId: string, now: Date): Promise<Badge[]> {
  await tx.query('SAVEPOINT discovery_trust');
  try {
    const { rows } = await tx.query<Candidate>(`
      WITH latest AS (
        SELECT DISTINCT ON (maker_id) id,maker_id,policy_id,verified_reviews,recommended,restricted,as_of,next_expiry_at
        FROM trust_snapshots WHERE market_id=$1 ORDER BY maker_id,input_version DESC,as_of DESC
      ), fresh AS (
        SELECT s.maker_id,s.verified_reviews,s.policy_id,a.after->>'source' AS source
        FROM latest s JOIN audit_events a ON a.subject_type='trust_snapshot' AND a.subject_id=s.id
          AND a.market_id=$1 AND a.action='trust.refreshed' AND a.actor_kind='service'
        WHERE s.recommended AND NOT s.restricted AND s.as_of>$3 AND s.as_of<=$2
          AND (s.next_expiry_at IS NULL OR s.next_expiry_at>$2)
          AND s.policy_id=(SELECT id FROM trust_policies WHERE valid_from<=$2 AND created_at<=$2
            ORDER BY valid_from DESC LIMIT 1)
      ), completions AS (
        SELECT o.maker_id,count(*) AS n FROM seller_orders o JOIN fresh f USING(maker_id)
        WHERE o.market_id=$1 AND o.status='completed' AND o.completed_at<=$2 GROUP BY o.maker_id
      ), decisions AS (
        SELECT d.maker_id,count(*) AS n FROM fulfillment_decisions d JOIN fresh f USING(maker_id)
        WHERE d.market_id=$1 AND d.measured_at<=$2 AND d.decided_at<=$2 AND d.recorded_at<=$2 GROUP BY d.maker_id
      ), reviews AS (
        SELECT r.maker_id,count(DISTINCT r.id) FILTER (WHERE r.submitted_at<=$2 AND r.updated_at<=$2) AS n,
          count(v.version) AS versions
        FROM verified_reviews r JOIN fresh f USING(maker_id)
        LEFT JOIN review_versions v ON v.review_id=r.id AND v.at<=$2 WHERE r.market_id=$1 GROUP BY r.maker_id
      )
      SELECT f.maker_id AS "makerId",f.verified_reviews AS "verifiedReviewCount",f.source,f.policy_id AS policy,
        m.version AS "makerVersion",k.version AS "marketVersion",g.request,g.status,
        coalesce(c.n,0) AS completed,coalesce(d.n,0) AS decisions,coalesce(r.n,0) AS reviews,coalesce(r.versions,0) AS versions
      FROM fresh f JOIN makers m ON m.id=f.maker_id AND m.market_id=$1
      JOIN markets k ON k.id=m.market_id AND k.state='active' AND k.browsing_enabled AND k.checkout_enabled
      LEFT JOIN completions c ON c.maker_id=m.id LEFT JOIN decisions d ON d.maker_id=m.id LEFT JOIN reviews r ON r.maker_id=m.id
      LEFT JOIN LATERAL (
        SELECT q.id AS request,e.payload->>'status' AS status FROM governance_requests q
        JOIN governance_events e ON e.request_id=q.id WHERE q.subject_key='suspend:'||m.id
          AND e.kind='execution' AND e.payload->>'status'<>'rejected' ORDER BY e.sequence DESC LIMIT 1
      ) g ON true
      WHERE m.status='active' AND m.suspension_request_id IS NULL AND (g.request IS NULL OR g.status='lifted')`,
    [marketId, now, new Date(+now - day)]);
    return rows.flatMap(({ makerId, verifiedReviewCount, source, policy, request, status, ...revisions }) => {
      const expected = digest({
        scope: { makerId, marketId }, policy, store: { ...revisions, status: 'active', suspension: null, active: true },
        request: request ?? undefined, status: status ?? undefined,
      });
      return source === expected ? [{ makerId, verifiedReviewCount }] : [];
    });
  } catch {
    // A missing or unavailable trust projection must not abort ordinary browsing.
    await tx.query('ROLLBACK TO SAVEPOINT discovery_trust');
    return [];
  } finally {
    await tx.query('RELEASE SAVEPOINT discovery_trust');
  }
}
