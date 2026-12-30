import { MAKER_RATE_SCHEDULE_VERSION, type MakerPlan } from '@sah/domain';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { digest } from '../../../platform/idempotency';
import { RetryLater } from '../../../platform/jobs';
import { uuid } from '../../orders/validation';
import { readBeneficiaryQualification } from './qualification';
import { reductionExists } from './revision-basis';
import { summarize, weekScope, type WeekKey } from './weeks';

const keySchema = z.strictObject({ makerId: uuid, localStart: z.iso.date() });

interface Interval { makerId: string; startsAt: Date; endsAt: Date }
interface Fact { id: string; plan: MakerPlan; complete: boolean; contiguous: boolean }

// A revision replaces its entire interval. Decide coverage in PostgreSQL before converting any
// instants to JS, so even a one-microsecond overlap or gap cannot be rounded away.
// Include the preview instant at SQL precision, keeping the following Monday exclusive.
async function history(tx: Tx, week: Interval, now: Date) {
  const { rows } = await tx.query<Fact>(`
    WITH revisions AS (
      SELECT f.*,a.after->'basis' AS basis FROM entitlement_facts f
      LEFT JOIN audit_events a ON f.source='subscription' AND a.subject_type='entitlement' AND a.subject_id=f.id
        AND a.action='subscription.entitlement_recorded' AND a.actor_kind='service' AND a.at=f.recorded_at
        AND a.after->>'event'=f.source_event_id AND a.after->>'makerId'=f.maker_id::text
        AND a.after->>'plan'=f.plan AND a.after->'revision'=to_jsonb(f.revision)
      WHERE f.maker_id=$1 AND f.recorded_at<=$4
    ), latest AS (
      -- Closing a predecessor after this week cannot invalidate an earned
      -- application. Preserve its proof only for the same basis and whole slice.
      SELECT DISTINCT ON (source, entitlement_ref)
        CASE WHEN source='subscription' AND basis IS NOT NULL THEN
          first_value(id) OVER (PARTITION BY source,entitlement_ref,plan,basis,
            greatest(effective_from,$2),least(effective_to,$3) ORDER BY revision)
          ELSE id END AS id,plan,effective_from,effective_to,
        count(*) OVER (PARTITION BY source, entitlement_ref)=revision
          AND (source<>'subscription' OR basis IS NOT NULL) AS complete
      FROM revisions ORDER BY source, entitlement_ref, revision DESC
    ), spans AS (
      SELECT id,plan,complete,cutoff,greatest(effective_from,$2) AS first,least(effective_to,cutoff) AS last
      FROM latest CROSS JOIN (SELECT least($3::timestamptz,$4::timestamptz+interval '1 microsecond') AS cutoff) bounds
      WHERE effective_from<cutoff AND (effective_to IS NULL OR effective_to>$2)
    ) SELECT id,plan,complete,(lag(last,1,$2) OVER w=first AND lead(first,1,cutoff) OVER w=last) AS contiguous
      FROM spans WINDOW w AS (ORDER BY first,id) ORDER BY first,id`,
  [week.makerId, week.startsAt, week.endsAt, now]);
  if (!rows.length || rows.some(r => !r.complete || !r.contiguous)) throw new RetryLater('ambiguous entitlement history');
  const premium = rows.find(r => r.plan === 'premium');
  return { plan: premium ? 'premium' as const : 'basic' as const,
    entitlementId: (premium ?? rows[0]).id, entitlementIds: rows.map(r => r.id) };
}

interface Sale {
  orderId: string; snapshotId: string; currency: string; policyId: string; source: 'marketplace' | 'acquired';
  originalBps: number; retainedBasisMinor: number; eventId: string; counts: boolean; reason: string;
  verified: boolean; previouslyApplied: boolean;
}

// Read the live retained amount, not the original week member's amount. P05-08 deliberately
// reuses its version when only the retained product changes. Include lost beneficiaries too.
async function sales(tx: Tx, week: Interval & { localStart: string; currency: string }, now: Date) {
  const { rows } = await tx.query<Sale & { invoice: number | null; reduction: boolean }>(`
    SELECT o.id AS "orderId",s.id AS "snapshotId",s.currency,s.source,s.policy_id AS "policyId",
      s.applied_bps AS "originalBps",q.retained_product_minor AS "retainedBasisMinor",q.id AS "eventId",
      q.counts,q.reason,old.id IS NOT NULL AS "previouslyApplied",
      ${reductionExists} AS reduction,
      CASE
        WHEN a.seller_order_id IS NULL THEN o.net_product_minor
        WHEN i.version=1 AND i.net_product_minor=o.net_product_minor AND i.total_minor=o.total_minor
          THEN o.net_product_minor
        WHEN i.version>1 AND original.net_product_minor=o.net_product_minor AND original.total_minor=o.total_minor
          AND v.state='activated' AND v.resolved_at<=o.completed_at AND i.issued_at<=o.completed_at
          AND rs.state='succeeded' AND rs.settled_at<=o.completed_at THEN i.net_product_minor
      END AS invoice,
      (q.id IS NOT NULL AND q.recorded_at<=$4 AND q.occurred_at<=$4 AND c.updated_at<=$4
        AND q.completed_at=o.completed_at AND q.completed_at<=$4 AND q.completed_at>=$2 AND q.completed_at<$3
        AND q.currency=s.currency AND q.maker_id=s.maker_id AND q.market_id=s.market_id
        AND s.recorded_at<=$4 AND s.decided_at=o.confirmed_at AND s.decided_at<=q.completed_at
        AND s.rate_schedule_version=$5 AND s.policy_id IS NOT NULL AND s.basis_minor=o.net_product_minor
        AND f.recorded_at<=s.decided_at AND f.effective_from<=s.decided_at AND (f.effective_to IS NULL OR f.effective_to>s.decided_at)
        AND (NOT q.counts OR (o.status='completed' AND o.payment_status='succeeded' AND q.retained_product_minor>0))
      ) AS verified
    FROM commission_snapshots s JOIN seller_orders o ON o.id=s.seller_order_id
    LEFT JOIN order_agreements a ON a.seller_order_id=o.id
    LEFT JOIN order_invoices i ON i.seller_order_id=o.id AND i.version=a.active_invoice_version
    LEFT JOIN order_invoices original ON original.id=i.original_invoice_id
    LEFT JOIN order_revisions v ON v.id=i.revision_id
    LEFT JOIN revision_settlements rs ON rs.revision_id=v.id
    LEFT JOIN entitlement_facts f ON f.id=s.entitlement_id AND f.plan=s.plan AND f.maker_id=s.maker_id
    LEFT JOIN qualification_current c ON c.seller_order_id=o.id
    LEFT JOIN qualification_events q ON q.id=c.event_id
    LEFT JOIN LATERAL (SELECT id,candidates FROM benefit_applications WHERE seller_order_id=o.id
      ORDER BY version DESC LIMIT 1) old ON true
    WHERE s.maker_id=$1 AND ((o.completed_at>=$2 AND o.completed_at<$3) OR (q.completed_at>=$2 AND q.completed_at<$3)
      OR old.candidates->0->>'benefitWeek'=$6)
    ORDER BY o.id`, [week.makerId, week.startsAt, week.endsAt, now, MAKER_RATE_SCHEDULE_VERSION, week.localStart]);
  const sales: Sale[] = [];
  for (const { invoice, reduction, ...sale } of rows) {
    if (!sale.verified || invoice === null || sale.currency !== week.currency ||
        (sale.source === 'marketplace' && sale.originalBps !== 1600) || (!reduction && sale.retainedBasisMinor > invoice)) {
      throw new RetryLater('missing verified beneficiary evidence');
    }
    // A cheaper delivery can raise the product component. A ceiling alone
    // cannot verify that increase or catch a stale lower projection.
    if (reduction) {
      const live = await readBeneficiaryQualification(tx, sale.orderId, now);
      if (live.counts !== sale.counts || live.source !== sale.source || live.reason !== sale.reason ||
          live.retainedProductMinor !== sale.retainedBasisMinor) throw new RetryLater('stale beneficiary reduction');
    }
    sales.push(sale);
  }
  return sales;
}

async function evidence(tx: Tx, key: WeekKey, now: Date, preview: boolean) {
  const { prior, members, ...week } = await summarize(tx, key, now);
  // Bind the exact P05-08 fingerprint. A late volume correction must be re-closed first.
  if (!preview) {
    if (!prior || prior.watermarkAt < week.endsAt || now < week.endsAt) throw new RetryLater('closed week required');
    const fingerprint = digest({ state: 'closed', schedule: MAKER_RATE_SCHEDULE_VERSION, ...week,
      startsAt: week.startsAt.toISOString(), endsAt: week.endsAt.toISOString(),
      members: members.map(({ orderId, source, policyId }) => ({ orderId, source, policyId })) });
    const valid = await tx.query(`SELECT 1 FROM maker_weeks WHERE id=$1 AND state='closed'
      AND calculated_at<=$2 AND qualifying_count=$3`, [prior.id, now, week.count]);
    if (!valid.rowCount || prior.fingerprint !== fingerprint) throw new RetryLater('stale closed week');
  }
  const orders = await sales(tx, week, now);
  const counted = orders.filter(o => o.counts);
  if (counted.length !== members.length || counted.some((o, i) => o.orderId !== members[i].orderId || o.eventId !== members[i].eventId)) {
    throw new RetryLater('stale qualification membership');
  }
  const facts = orders.length ? await history(tx, week, now) : null;
  return { ...week, id: preview ? null : prior!.id, facts, orders };
}

export type WeekEvidence = Awaited<ReturnType<typeof evidence>>;
export type Beneficiary = Sale;

/** Keyed by the beneficiary week. Lock both local Mondays in the same order as other allocators.
 * The share locks serialize fixture publication and projection updates with this short calculation. */
export async function beneficiaries(tx: Tx, raw: WeekKey, clock: Clock, preview: boolean) {
  const key = keySchema.parse(raw);
  const { rows: [previous] } = await tx.query<{ label: string }>('SELECT ($1::date-7)::text AS label', [key.localStart]);
  const priorKey = { makerId: key.makerId, localStart: previous.label };
  for (const k of [priorKey, key]) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-week:' + k.makerId + ':' + k.localStart]);
  }
  await tx.query('LOCK TABLE entitlement_facts, order_agreements, qualification_current IN SHARE MODE');
  const now = clock.now();
  const current = await evidence(tx, key, now, preview);
  const prior = await weekScope(tx, priorKey);
  if (+prior.endsAt !== +current.startsAt || prior.currency !== current.currency) throw new RetryLater('ambiguous carry boundary');
  let carry: WeekEvidence | null = null;
  if (prior.prior) {
    carry = await evidence(tx, priorKey, now, false);
  } else {
    // First observed week is different from an unprocessed or missing close.
    const priorInput = await tx.query(`SELECT 1 WHERE EXISTS (
      SELECT 1 FROM seller_orders o JOIN commission_snapshots s ON s.seller_order_id=o.id
      WHERE o.maker_id=$1 AND o.completed_at>=$2 AND o.completed_at<$3)
      OR EXISTS (SELECT 1 FROM qualification_events q WHERE q.maker_id=$1 AND q.completed_at>=$2 AND q.completed_at<$3)
      OR EXISTS (SELECT 1 FROM benefit_applications a WHERE a.maker_id=$1 AND a.candidates->0->>'benefitWeek'=$4)`,
    [key.makerId, prior.startsAt, prior.endsAt, priorKey.localStart]);
    if (priorInput.rowCount) throw new RetryLater('preceding closed week required');
  }
  const orders = current.orders.filter(o => o.source === 'marketplace' && (o.counts || o.previouslyApplied));
  return { now, current, carry, orders };
}
