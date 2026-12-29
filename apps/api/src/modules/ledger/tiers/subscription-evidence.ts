import type { Tx } from '../../../db/pool';
import { RetryLater } from '../../../platform/jobs';

export const recheckRequested = 'subscription.entitlement_recheck_requested';

// Reconstruct P06-06's ordered list, including the predecessor whose end was shortened.
// The old predecessor's start may be years earlier. With an unchanged basis, only its
// changed tail is affected. Weeks that have yet to end will use the ordinary close.
export async function subscriptionWeeks(tx: Tx, eventId: string, now: Date) {
  const { rows } = await tx.query<{ makerId: string; marketId: string; currency: string; weeks: string[] }>(`
    WITH request AS (
      SELECT e.*,root.maker_id FROM outbox e JOIN entitlement_facts root ON root.id=e.aggregate_id
      WHERE e.id=$1 AND e.event_type=$2 AND e.aggregate_type='entitlement' AND e.aggregate_version=1
        AND e.occurred_at<=$3 AND root.recorded_at=e.occurred_at AND root.source='subscription'
        AND NOT EXISTS (SELECT FROM outbox d WHERE d.aggregate_type=e.aggregate_type
          AND d.aggregate_id=e.aggregate_id AND d.aggregate_version=e.aggregate_version AND d.id<>e.id)
      FOR SHARE OF e
    ), changes AS (
      SELECT f.id,f.effective_from,
        CASE WHEN a.after->'basis'=prior.after->'basis'
          THEN least(f.effective_to,p.effective_to) ELSE f.effective_from END AS affected,
        CASE WHEN p.id IS NULL THEN coalesce(f.effective_to,e.occurred_at)
          ELSE greatest(coalesce(f.effective_to,e.occurred_at),coalesce(p.effective_to,e.occurred_at)) END AS until,
        a.actor_kind='service' AND a.at=f.recorded_at AND a.market_id=e.market_id
          AND a.after->>'makerId'=f.maker_id::text AND a.after->>'event'=f.source_event_id
          AND a.after->>'plan'=f.plan AND a.after->'revision'=to_jsonb(f.revision)
          AND a.after->'basis' IS NOT NULL AND (p.id IS NULL OR prior.id IS NOT NULL) AS verified
      FROM request e JOIN entitlement_facts f ON f.maker_id=e.maker_id AND f.recorded_at=e.occurred_at
        AND f.source='subscription'
      LEFT JOIN audit_events a ON a.subject_type='entitlement' AND a.subject_id=f.id
        AND a.action='subscription.entitlement_recorded'
      LEFT JOIN entitlement_facts p ON p.maker_id=f.maker_id AND p.source=f.source
        AND p.entitlement_ref=f.entitlement_ref AND p.revision=f.previous_revision
      LEFT JOIN audit_events prior ON prior.subject_type='entitlement' AND prior.subject_id=p.id
        AND prior.action='subscription.entitlement_recorded'
    ), proof AS (
      SELECT array_agg(c.id ORDER BY c.effective_from) AS ids
      FROM changes c CROSS JOIN request e WHERE c.affected<e.occurred_at
      HAVING bool_and(coalesce(c.verified,false))
    )
    SELECT e.maker_id AS "makerId",e.market_id AS "marketId",m.currency,
      ARRAY(SELECT DISTINCT w.local_start::text FROM maker_weeks w WHERE w.maker_id=e.maker_id
        AND w.state='closed' AND w.ends_at<=e.occurred_at AND w.calculated_at<=$3
        AND EXISTS (SELECT FROM changes c WHERE c.id=ANY(p.ids) AND w.ends_at>c.affected AND w.starts_at<c.until)
        ORDER BY 1) AS weeks
    FROM request e JOIN markets m ON m.id=e.market_id CROSS JOIN proof p
    WHERE e.aggregate_id=p.ids[1] AND e.payload=jsonb_build_object('makerId',e.maker_id,'factIds',p.ids)`,
  [eventId, recheckRequested, now]);
  if (rows.length !== 1) throw new RetryLater('missing or conflicting entitlement recheck');
  return rows[0];
}

// Project the earned coverage even during reconciliation (including bounded grace).
// An unresolved claim or open investigation cannot authorize a new financial effect.
export async function subscriptionHeld(tx: Tx, makerId: string, at: Date) {
  return !!(await tx.query(`SELECT FROM subscription_invoices i
    WHERE i.maker_id=$1 AND (
      EXISTS (SELECT FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
        WHERE t.invoice_id=i.id AND (r.id IS NULL OR r.recorded_at>$2))
      OR EXISTS (SELECT FROM subscription_events e JOIN subscription_exceptions x ON x.event_id=e.id
        WHERE e.invoice_id=i.id AND (x.state<>'resolved' OR x.recorded_at>$2)
          AND NOT EXISTS (SELECT FROM subscription_exceptions n WHERE n.event_id=x.event_id AND n.version>x.version))
    ) LIMIT 1`, [makerId, at])).rowCount;
}
