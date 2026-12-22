import type { MakerPlan } from '@sah/domain';
import type { Queryable } from '../../db/pool';

interface Entitlement {
  id: string;
  source: string;
  sourceEventId: string;
  entitlementRef: string;
  revision: number;
  plan: MakerPlan;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  recordedAt: Date;
}

function checkedInstant(at: Date): Date {
  if (!Number.isFinite(at.getTime())) throw new RangeError('a valid decision instant is required');
  return new Date(at);
}

/**
 * One reference describes one interval. A correction replaces the whole interval,
 * so resolve revisions BEFORE filtering by effective time. A transition uses a new
 * reference. knownAt defaults to the confirmation instant for historical replay.
 */
export async function entitlementAt(db: Queryable, makerId: string, at: Date, knownAt: Date = at) {
  const selection = { makerId, at: checkedInstant(at), knownAt: checkedInstant(knownAt) };
  const { rows } = await db.query<Entitlement & { complete: boolean }>(
    `WITH latest AS (
       SELECT DISTINCT ON (source, entitlement_ref) *,
         count(*) OVER (PARTITION BY source, entitlement_ref) = revision AS complete
       FROM entitlement_facts WHERE maker_id = $1 AND recorded_at <= $3
       ORDER BY source, entitlement_ref, revision DESC
     )
     SELECT id, complete, source, source_event_id AS "sourceEventId", entitlement_ref AS "entitlementRef",
       revision, plan, effective_from AS "effectiveFrom", effective_to AS "effectiveTo", recorded_at AS "recordedAt"
     FROM latest WHERE effective_from <= $2 AND (effective_to IS NULL OR $2 < effective_to)
     LIMIT 2`, [makerId, selection.at, selection.knownAt],
  );
  if (!rows.length) return { ...selection, status: 'review', reason: 'missing_entitlement' } as const;
  if (rows.length > 1) return { ...selection, status: 'review', reason: 'conflicting_entitlements' } as const;
  const { complete, ...fact } = rows[0];
  if (!complete) return { ...selection, status: 'review', reason: 'incomplete_entitlement' } as const;
  return { ...selection, status: 'resolved', ...fact } as const;
}

interface Pair { acquisitionId: string; makerId: string; customerId: string }
interface Anniversary {
  acquisitionVersion: number;
  milestoneId: string | null;
  milestoneVersion: number | null;
  firstOrderId: string | null;
  anchorAt: Date | null;
  timezone: string | null;
  anniversaryAt: Date | null;
  year: 1 | 2;
}

/**
 * P05-04 supplies the pair. P05-07 owns the first paid completion and its revisions.
 * Use the frozen local anniversary checked by acquisition_milestones_year, even if
 * a later refund removed that sale from qualification_current. Compare in PostgreSQL
 * at full precision. Year 2 represents all confirmations at or after the anniversary.
 */
export async function acquisitionYearAt(db: Queryable, pair: Pair, at: Date) {
  const selection = { ...pair, at: checkedInstant(at) };
  const { rows } = await db.query<Anniversary>(
    `WITH current_pair AS (
       SELECT acquisition_id, version, maker_id FROM acquisition_events
       WHERE acquisition_id = $1 AND at <= $4 ORDER BY version DESC LIMIT 1
     ), milestone AS (
       SELECT * FROM acquisition_milestones
       WHERE acquisition_id = $1 AND recorded_at <= $4 ORDER BY version DESC LIMIT 1
     )
     SELECT p.version AS "acquisitionVersion", m.id AS "milestoneId", m.version AS "milestoneVersion",
       m.seller_order_id AS "firstOrderId", m.anchor_at AS "anchorAt", m.timezone,
       m.anniversary_at AS "anniversaryAt", CASE WHEN $4 >= m.anniversary_at THEN 2 ELSE 1 END AS year
     FROM current_pair p
     JOIN acquisition_accounts a ON a.acquisition_id = p.acquisition_id AND a.added_version <= p.version
     LEFT JOIN milestone m ON m.acquisition_id = p.acquisition_id
     WHERE p.maker_id = $2 AND a.customer_id = $3
       AND (m.id IS NULL OR (m.state = 'effective' AND m.maker_id = p.maker_id
         AND m.acquisition_version <= p.version AND m.anchor_at <= $4))`,
    [pair.acquisitionId, pair.makerId, pair.customerId, selection.at],
  );
  if (!rows.length) return { ...selection, status: 'review', reason: 'unresolved_acquisition' } as const;
  return { ...selection, status: 'resolved', ...rows[0] } as const;
}
