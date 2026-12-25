import { MAKER_RATE_SCHEDULE_VERSION, marketplaceBps, type MakerPlan } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import { RetryLater } from '../../../platform/jobs';
import { appliedChanges, evidenceIds, tierJournalTrail, type EvidenceIds } from '../../reconciliation/money-trail';
import { safeMinor } from '../journals';
import { beneficiaries } from './beneficiaries';
import { weekBounds, type WeekKey } from './weeks';

interface Rate { policyId: string; basicBps: number; premiumBps: number }
interface Week extends WeekKey {
  weekId: string | null; marketId: string; currency: string; timezone: string;
  startsAt: Date; endsAt: Date; asOf: Date; state: 'closed' | 'provisional'; version: number;
  marketplace: number; acquired: number; qualified: number; plan: MakerPlan | null;
  policyId: string; rates: Rate[]; schedule: string;
}
type Policy = Rate & { authorId: string; noticeAt: Date | null; thresholds: [number, number]; effectiveAt: Date; version: number };
const mondayAfter = (start: string) => new Date(Date.parse(start) + 7 * 86400000).toISOString().slice(0, 10);

// A zero-order preview or a close awaiting P05-10 has no calculation
// receipt yet. Resolve only entitlement facts recorded by this watermark,
// including a last-day Premium activation. Overlap and gaps earn no guess.
async function recordedPlan(tx: Tx, w: Week) {
  const { rows: [history] } = await tx.query<{ plan: MakerPlan | null }>(`
    WITH latest AS (
      SELECT DISTINCT ON (source,entitlement_ref) * FROM entitlement_facts
      WHERE maker_id=$1 AND recorded_at<=$4 ORDER BY source,entitlement_ref,revision DESC
    ), intervals AS (
      SELECT id,plan,greatest(effective_from,$2) AS starts,least(effective_to,cutoff) AS ends,cutoff
      FROM latest CROSS JOIN (SELECT least($3::timestamptz,$4::timestamptz+interval '1 microsecond') AS cutoff) c
      WHERE effective_from<cutoff AND (effective_to IS NULL OR effective_to>$2)
    ), coverage AS (
      SELECT plan,lag(ends,1,$2) OVER w=starts AND lead(starts,1,cutoff) OVER w=ends AS valid
      FROM intervals WINDOW w AS (ORDER BY starts,id)
    ) SELECT CASE WHEN bool_and(valid) THEN CASE WHEN bool_or(plan='premium') THEN 'premium' ELSE 'basic' END END AS plan
      FROM coverage`, [w.makerId, w.startsAt, w.endsAt, w.asOf]);
  return history.plan;
}

async function explainWeek(tx: Tx, w: Week, finance: boolean) {
  if (!w.plan) w.plan = await recordedPlan(tx, w);
  const { rows } = await tx.query<Policy>(`
    SELECT p.id AS "policyId",p.author_id AS "authorId",p.version,p.effective_at AS "effectiveAt",
      ARRAY[p.first_threshold,p.second_threshold] AS thresholds,
      (SELECT min(n.created_at) FROM policy_notices n WHERE n.maker_id=$1 AND n.policy_id=p.id) AS "noticeAt"
    FROM tier_policies p WHERE p.id=ANY($2::uuid[]) ORDER BY p.id`, [w.makerId, w.rates.map(r => r.policyId)]);
  const policies = rows.map(({ authorId, ...p }) => {
    const rate = w.rates.find(r => r.policyId === p.policyId);
    if (!rate || w.schedule !== MAKER_RATE_SCHEDULE_VERSION ||
        rate.basicBps !== marketplaceBps('basic', w.qualified, p.thresholds) ||
        rate.premiumBps !== marketplaceBps('premium', w.qualified, p.thresholds)) throw err.conflict('week_evidence_conflict');
    return { ...p, ...rate, ...(finance ? { authorId } : {}) };
  });
  const opening = policies.find(p => p.policyId === w.policyId);
  if (!opening || policies.length !== w.rates.length || w.qualified !== w.marketplace + w.acquired) {
    throw err.conflict('week_evidence_conflict');
  }
  const { rates: _rates, ...week } = w;
  const benefitWeek = w.plan === 'premium' ? w.localStart : w.plan === 'basic' ? mondayAfter(w.localStart) : null;
  const benefit = benefitWeek && weekBounds(benefitWeek, w.timezone);
  const next = opening.thresholds.find(n => n > w.qualified);
  return { ...week, week: w.localStart, policies, thresholds: opening.thresholds,
    benefitWeek, benefitStartsAt: benefit ? benefit.startsAt : null, benefitEndsAt: benefit ? benefit.endsAt : null,
    highestTierReached: next === undefined, unitsToNextTier: next === undefined ? 0 : next - w.qualified,
    earnedBps: w.plan === 'premium' ? opening.premiumBps : w.plan === 'basic' ? opening.basicBps : null };
}

// A closed statement is reconstructed from its own members, historical rates
// and calculation receipt. Never consult today's maker plan or location.
async function frozen(tx: Tx, makerId: string, weekId: string) {
  const { rows } = await tx.query<Week>(`
    SELECT w.id AS "weekId",w.maker_id AS "makerId",w.market_id AS "marketId",w.timezone,w.currency,
      w.local_start::text AS "localStart",w.starts_at AS "startsAt",w.ends_at AS "endsAt",w.version,w.state,
      w.marketplace_count AS marketplace,w.acquired_count AS acquired,w.qualifying_count AS qualified,
      w.watermark_at AS "asOf",a.after->>'policyId' AS "policyId",a.after->>'schedule' AS schedule,
      f.plan,
      (SELECT jsonb_agg(jsonb_build_object('policyId',b.policy_id,'basicBps',b.bps,'premiumBps',p.bps) ORDER BY b.policy_id)
        FROM week_rates b JOIN week_rates p ON p.week_id=b.week_id AND p.policy_id=b.policy_id AND p.plan='premium'
        WHERE b.week_id=w.id AND b.plan='basic') AS rates
    FROM maker_weeks w JOIN audit_events a ON a.action='tier.week_calculated' AND a.subject_type='maker_week'
      AND a.subject_id=w.id AND a.market_id=w.market_id AND a.actor_kind='service' AND a.at=w.watermark_at
    CROSS JOIN LATERAL (
      -- Several calculations can share the same clock value. Only a later
      -- revision of the same entitlement or application proves succession.
      WITH receipts AS (
        SELECT r.id,e.after->>'plan' AS plan,e.after->'entitlementIds' AS facts,e.id AS audit
        FROM tier_recalculations r
        LEFT JOIN audit_events e ON e.subject_id=r.id AND e.subject_type='tier_recalculation'
          AND e.action='tier.recalculated' AND e.actor_kind='service' AND e.market_id=w.market_id
          AND e.at=r.created_at AND e.after->>'weekId'=w.id::text AND e.after->>'recalculationId'=r.id::text
          AND e.after->>'eventId'=r.trigger_event AND e.after->'inputVersion'=to_jsonb(r.input_version)
        WHERE r.qualifying_week_id=w.id AND r.created_at=(
          SELECT max(prior.created_at) FROM tier_recalculations prior WHERE prior.qualifying_week_id=w.id)
      ), revisions AS (
        SELECT r.id,f.source,f.entitlement_ref,f.revision FROM receipts r
        JOIN entitlement_facts f ON f.maker_id=w.maker_id AND r.facts ? f.id::text
      ), applications AS (
        SELECT r.id,v.seller_order_id,v.version FROM receipts r JOIN correction_lines l ON l.recalculation_id=r.id
        JOIN benefit_applications v ON v.id=l.replacement_application_id AND v.maker_id=w.maker_id
      ), candidates AS (
        SELECT r.* FROM receipts r WHERE NOT EXISTS (
          SELECT 1 FROM revisions x JOIN revisions y USING(source,entitlement_ref)
          WHERE x.id=r.id AND y.id<>x.id AND y.revision>x.revision)
        AND NOT EXISTS (
          SELECT 1 FROM applications x JOIN applications y USING(seller_order_id)
          WHERE x.id=r.id AND y.id<>x.id AND y.version>x.version)
      )
      SELECT min(plan) AS plan FROM candidates
      HAVING NOT EXISTS (SELECT 1 FROM receipts) OR (
        NOT EXISTS (SELECT 1 FROM receipts GROUP BY id HAVING count(audit)<>1)
        AND count(*)>0 AND count(DISTINCT coalesce(plan,''))=1
        AND bool_and(plan IS NULL OR plan IN ('basic','premium')))
    ) f
    WHERE w.id=$2 AND w.maker_id=$1 AND w.state='closed' AND w.qualifying_count=(
      SELECT count(*) FROM week_members m WHERE m.week_id=w.id)`, [makerId, weekId]);
  if (rows.length !== 1 || !rows[0].rates) throw err.conflict('week_evidence_conflict');
  return rows[0];
}

export async function makerWeek(tx: Tx, key: WeekKey, version: number | undefined, clock: () => Date) {
  // The live P05-09 preview also locks the previous Monday.
  const prior = new Date(Date.parse(key.localStart) - 7 * 86400000).toISOString().slice(0, 10);
  for (const label of [prior, key.localStart]) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-week:' + key.makerId + ':' + label]);
  }
  const { rows: [closed] } = await tx.query<{ id: string }>(`
    SELECT id FROM maker_weeks WHERE maker_id=$1 AND local_start=$2 AND state='closed'
      AND ($3::int IS NULL OR version=$3) ORDER BY version DESC LIMIT 1`, [key.makerId, key.localStart, version ?? null]);
  if (closed) {
    const w = await frozen(tx, key.makerId, closed.id);
    if (w.endsAt > clock()) throw err.conflict('future_week_evidence');
    // Keep lost beneficiaries visible. A retained-amount-only correction can
    // leave the membership and version unchanged.
    const { rows } = await tx.query<{ id: string }>(`
      SELECT seller_order_id AS id FROM week_members WHERE week_id=$1
      UNION SELECT a.seller_order_id FROM benefit_applications a
        WHERE a.maker_id=$2 AND a.candidates->0->>'benefitWeekId'=$1::uuid::text`, [closed.id, key.makerId]);
    return { summary: await explainWeek(tx, w, false), orderIds: rows.map(o => o.id) };
  }
  if (version !== undefined) throw err.notFound('week_not_found');
  try {
    const { current: w, now } = await beneficiaries(tx, key, { now: clock }, true);
    if (w.endsAt <= now) throw err.notFound('week_not_closed');
    const summary = await explainWeek(tx, { ...key, weekId: null, state: 'provisional', version: 0,
      marketId: w.marketId, currency: w.currency, timezone: w.timezone, startsAt: w.startsAt, endsAt: w.endsAt,
      asOf: now, marketplace: w.marketplace, acquired: w.acquired, qualified: w.count, plan: w.facts?.plan ?? null,
      policyId: w.policyId, rates: w.rates, schedule: MAKER_RATE_SCHEDULE_VERSION }, false);
    return { summary, orderIds: w.orders.map(o => o.orderId) };
  } catch (error) {
    if (error instanceof RetryLater) throw err.conflict('week_evidence_pending');
    throw error;
  }
}

interface Correction {
  lineId: string; recalculationId: string; triggerEvent: string; inputVersion: number;
  applicationId: string; version: number; plan: MakerPlan | null; policyId: string | null;
  qualifyingWeekId: string; benefitWeekId: string; targetBps: number; targetCommissionMinor: number;
  retainedBasisMinor: number; originalApplicationId: string | null; recognizedCommissionMinor: number;
  priorAdjustmentMinor: number; commissionDeltaMinor: number; makerDeltaMinor: number;
  journalId: string | null; adjustmentId: string | null; batchId: string | null; scheduledAt: Date | null;
  payoutRef: string | null; settlementAt: Date | null; valid: boolean;
  runAt: Date | null; cutoffAt: Date | null; position: number | null;
}

async function history(tx: Tx, ids: EvidenceIds) {
  const { rows } = await tx.query<Correction>(`
    SELECT l.id AS "lineId",l.recalculation_id AS "recalculationId",r.trigger_event AS "triggerEvent",
      r.input_version AS "inputVersion",a.id AS "applicationId",a.version,b.plan,b.policy_id AS "policyId",
      coalesce(b.qualifying_week_id,r.qualifying_week_id) AS "qualifyingWeekId",
      a.candidates->0->>'benefitWeekId' AS "benefitWeekId",l.target_bps AS "targetBps",
      l.target_commission_minor AS "targetCommissionMinor",l.retained_basis_minor AS "retainedBasisMinor",
      l.original_application_id AS "originalApplicationId",l.recognized_commission_minor AS "recognizedCommissionMinor",
      l.prior_adjustment_minor AS "priorAdjustmentMinor",l.commission_delta_minor AS "commissionDeltaMinor",
      l.maker_delta_minor AS "makerDeltaMinor",p.journal_id AS "journalId",p.adjustment_id AS "adjustmentId",
      i.batch_id AS "batchId",batch.scheduled_at AS "scheduledAt",i.position,batch.run_at AS "runAt",
      batch.cutoff_at AS "cutoffAt",ps.payout_ref AS "payoutRef",ps.observed_at AS "settlementAt",
      (a.snapshot_id=$6 AND a.seller_order_id=l.seller_order_id
       AND EXISTS (SELECT 1 FROM audit_events e WHERE e.subject_id=l.id AND e.subject_type='correction_line'
         AND e.action='tier.correction_planned' AND e.after->>'replacementApplicationId'=a.id::text
         AND e.after->'replacementRules'=a.candidates AND e.after->'delta'=to_jsonb(l.commission_delta_minor))
       AND (p.adjustment_id IS NULL OR (m.amount_minor=l.maker_delta_minor AND m.reason='tier_correction'
         AND m.journal_id=p.journal_id AND m.seller_order_id=l.seller_order_id AND m.maker_id=l.maker_id
         AND EXISTS (SELECT 1 FROM audit_events e WHERE e.subject_id=l.id AND e.subject_type='correction_line'
           AND e.action='tier.posted' AND e.after->>'adjustmentId'=m.id::text AND e.after->>'journalId'=p.journal_id::text)))
       AND (i.batch_id IS NULL OR (i.amount_minor=l.maker_delta_minor AND batch.maker_id=l.maker_id
         AND batch.currency=l.currency AND batch.market_id=o.market_id))) AS valid
    FROM correction_lines l JOIN tier_recalculations r ON r.id=l.recalculation_id
    JOIN seller_orders o ON o.id=l.seller_order_id
    JOIN benefit_applications a ON a.id=l.replacement_application_id
    LEFT JOIN tier_benefits b ON b.id=a.benefit_id
    LEFT JOIN correction_postings p ON p.correction_line_id=l.id AND p.journal_id=ANY($3::uuid[])
      AND p.correction_line_id=ANY($7::uuid[]) AND p.adjustment_id=ANY($8::uuid[])
    LEFT JOIN maker_adjustments m ON m.id=p.adjustment_id
    LEFT JOIN payout_items i ON i.adjustment_id=m.id AND i.batch_id=ANY($4::uuid[])
    LEFT JOIN payout_batches batch ON batch.id=i.batch_id
    LEFT JOIN payout_settlements ps ON ps.batch_id=i.batch_id AND ps.batch_id=ANY($5::uuid[])
    WHERE l.id=ANY($2::uuid[]) AND l.seller_order_id=$1 ORDER BY a.version`,
  [ids.orderId, ids.lines, ids.journals, ids.batches, ids.paid, ids.snapshotId, ids.posted, ids.adjustments]);
  return rows;
}

interface PriceChange {
  revisionId: string; version: number; outcome: 'activated' | 'price_only'; appliedAt: Date; journalId: string;
  basisDeltaMinor: number; commissionDeltaMinor: number; deliveryDeltaMinor: number; makerDeltaMinor: number;
}

/** The agreed price changes posted within this evidence, in the order they were agreed. */
async function priceChanges(tx: Tx, ids: EvidenceIds) {
  const { rows } = await tx.query<PriceChange>(`
    SELECT x.revision_id AS "revisionId",x.version,x.outcome,x.applied_at AS "appliedAt",x.journal_id AS "journalId",
      x.product AS "basisDeltaMinor",x.commission AS "commissionDeltaMinor",x.delivery AS "deliveryDeltaMinor",x.maker AS "makerDeltaMinor"
    FROM ${appliedChanges} x WHERE x.order_id=$1 AND x.journal_id=ANY($2::uuid[]) ORDER BY x.version`, [ids.orderId, ids.journals]);
  return rows;
}

interface Snapshot {
  source: string | null; originalCommissionMinor: number | null; originalBps: number | null;
  basisMinor: number | null; estimateBps: number | null; estimateCommissionMinor: number | null;
  confirmedAt: Date | null; policyId: string | null; entitlementId: string | null;
  confirmationPlan: MakerPlan | null; retainedBasisMinor: number | null; qualificationReason: string | null;
  qualified: boolean | null; currency: string; sourceVerified: boolean;
}

export async function saleTrace(tx: Tx, ids: EvidenceIds, makerId: string, account: string) {
  const { rows: [s] } = await tx.query<Snapshot>(`
    SELECT s.source,s.commission_minor AS "originalCommissionMinor",s.applied_bps AS "originalBps",
      s.basis_minor AS "basisMinor",s.estimate_bps AS "estimateBps",s.estimate_commission_minor AS "estimateCommissionMinor",
      s.decided_at AS "confirmedAt",s.policy_id AS "policyId",s.entitlement_id AS "entitlementId",s.plan AS "confirmationPlan",
      q.retained_product_minor AS "retainedBasisMinor",q.reason AS "qualificationReason",q.counts AS qualified,o.currency,
      (s.id IS NOT NULL AND s.decided_at=o.confirmed_at AND s.plan IS NOT NULL AND s.policy_id IS NOT NULL
       AND s.basis_minor=o.net_product_minor AND s.commission_minor=o.commission_minor
       AND s.maker_payable_minor=o.maker_payable_minor AND s.rate_schedule_version=$5
       AND (q.id IS NOT NULL OR o.completed_at IS NULL)) AS "sourceVerified"
    FROM seller_orders o LEFT JOIN commission_snapshots s ON s.id=$2 AND s.seller_order_id=o.id
      AND s.maker_id=o.maker_id AND s.market_id=o.market_id AND s.currency=o.currency AND s.customer_id=o.customer_id
    LEFT JOIN qualification_events q ON q.id=$3 AND q.seller_order_id=o.id AND q.market_id=o.market_id
      AND q.maker_id=o.maker_id AND q.currency=o.currency
    WHERE o.id=$1 AND o.maker_id=$4`, [ids.orderId, ids.snapshotId, ids.qualificationId, makerId, MAKER_RATE_SCHEDULE_VERSION]);
  if (!s) throw err.notFound('economics_not_found');
  const { journals, correctedCommissionMinor, adjustments: adjustmentEvidence, disputed } = await tierJournalTrail(tx, ids, account);
  const corrections = await history(tx, ids);
  const changes = await priceChanges(tx, ids);
  const revised = (original: number | null, delta: 'basisDeltaMinor' | 'commissionDeltaMinor') =>
    original === null ? null : safeMinor(changes.reduce((n, c) => n + BigInt(c[delta]), BigInt(original)));
  // Next to the original figures, never instead of them. A sale without a change has no such field.
  const priceChange = <T>(shown: (c: PriceChange) => T) => changes.length ? { priceChange: { changes: changes.map(shown),
    revisedBasisMinor: revised(s.basisMinor, 'basisDeltaMinor'),
    revisedCommissionMinor: revised(s.originalCommissionMinor, 'commissionDeltaMinor') } } : {};
  const issues: string[] = [];
  if (!s.sourceVerified) issues.push('ambiguous_source');
  if (correctedCommissionMinor === null) issues.push('unreconciled_totals');
  if (disputed || journals.some(j => j.kind === 'tier_correction' && !j.verified) ||
      corrections.length !== ids.lines.length || corrections.some(c => !c.valid ||
      (c.journalId && !journals.some(j => j.journalId === c.journalId && j.verified)))) issues.push('disputed_allocation');
  const posted = corrections.filter(c => c.journalId && c.valid && journals.some(j => j.journalId === c.journalId && j.verified));
  const summary = { orderId: ids.orderId, source: s.source, currency: s.currency, snapshotId: ids.snapshotId,
    confirmedAt: s.confirmedAt, originalBps: s.originalBps, originalCommissionMinor: s.originalCommissionMinor,
    estimateBps: s.estimateBps, estimateCommissionMinor: s.estimateCommissionMinor,
    basisMinor: s.basisMinor, retainedBasisMinor: s.retainedBasisMinor, policyId: s.policyId,
    confirmationPlan: s.confirmationPlan, qualified: s.qualified, correctedCommissionMinor,
    postedAdjustmentMinor: safeMinor(posted.reduce((n, c) => n + BigInt(c.makerDeltaMinor), 0n)),
    plannedCommissionMinor: corrections.at(-1)?.targetCommissionMinor ?? null, requiresReview: !!issues.length || !!ids.holds.length };
  const lines = corrections.map(c => ({ ...c, actualBankArrivalAt: null,
    state: !c.valid ? 'disputed' : c.payoutRef ? 'paid' : c.batchId ? 'allocated' : c.journalId ? 'awaiting_next_payout'
      : ids.holds.includes(c.lineId) ? 'finance_review' : c.makerDeltaMinor ? 'planned' : 'zero' }));
  return { issues, adjustments: posted.map(c => c.makerDeltaMinor),
    maker: { ...summary, ...priceChange(({ journalId: _journal, ...c }) => c), corrections: lines.map(c => ({
      lineId: c.lineId, version: c.version, plan: c.plan,
      qualifyingWeekId: c.qualifyingWeekId, benefitWeekId: c.benefitWeekId, policyId: c.policyId,
      retainedBasisMinor: c.retainedBasisMinor, targetBps: c.targetBps, targetCommissionMinor: c.targetCommissionMinor,
      makerDeltaMinor: c.makerDeltaMinor, state: c.state, batchId: c.batchId, scheduledAt: c.scheduledAt,
      runAt: c.runAt, actualBankArrivalAt: null })) },
    finance: { ...summary, ...priceChange(c => c), entitlementId: s.entitlementId, qualificationId: ids.qualificationId,
      qualificationReason: s.qualificationReason, corrections: lines, journals, adjustmentEvidence,
      providerReferences: journals.flatMap(j => j.providerRef ? [j.providerRef] : []) } };
}

export interface Scope { orderId: string; makerId: string; marketId: string; currency: string }

// Compare the exact P05-10 producer fingerprint without calling a writer.
// An invalid source opens a discrepancy. It never erases an actual posting.
async function producerEvidence(tx: Tx, scope: Scope, lines: Correction[]) {
  const { rows } = await tx.query<{ id: string; fingerprint: string; event: unknown }>(`
    SELECT r.id,a.after->>'triggerFingerprint' AS fingerprint,jsonb_build_object('id',e.id,'kind',e.event_type,
      'entity',e.aggregate_type,'subject',e.aggregate_id,'version',e.aggregate_version,'market',e.market_id,
      'payload',e.payload,'instant',extract(epoch FROM e.occurred_at)::text) AS event
    FROM tier_recalculations r JOIN maker_weeks w ON w.id=r.qualifying_week_id
    JOIN audit_events a ON a.subject_id=r.id AND a.subject_type='tier_recalculation' AND a.action='tier.recalculated'
      AND a.at=r.created_at AND a.market_id=w.market_id AND a.actor_kind='service'
      AND a.after->>'weekId'=w.id::text AND a.after->>'eventId'=r.trigger_event
      AND a.after->'inputVersion'=to_jsonb(r.input_version) AND a.after->>'recalculationId'=r.id::text
    JOIN outbox e ON e.id::text=r.trigger_event AND e.aggregate_version=r.input_version
      AND e.occurred_at<=r.created_at
    WHERE r.id=ANY($1::uuid[]) AND r.maker_id=$2 AND r.currency=$3 AND w.market_id=$4
      AND NOT EXISTS (SELECT 1 FROM outbox other WHERE other.aggregate_type=e.aggregate_type
        AND other.aggregate_id=e.aggregate_id AND other.aggregate_version=e.aggregate_version AND other.id<>e.id)`,
  [lines.map(c => c.recalculationId), scope.makerId, scope.currency, scope.marketId]);
  const verified = new Set<string>();
  for (const r of rows) {
    if (rows.filter(x => x.id === r.id).length === 1 && digest(r.event) === r.fingerprint) verified.add(r.id);
  }
  return verified;
}

export async function investigation(tx: Tx, scope: Scope, account: string) {
  const [ids] = await evidenceIds(tx, scope.makerId, [scope.orderId]);
  const result = await saleTrace(tx, ids, scope.makerId, account);
  const verified = await producerEvidence(tx, scope, result.finance.corrections);
  const corrections = result.finance.corrections.map(c => ({ ...c, producerVerified: verified.has(c.recalculationId) }));
  if (corrections.some(c => !c.producerVerified)) result.issues.push('disputed_allocation');
  // A new price without its posting leaves the split of that money unexplained.
  if ((await tx.query(`SELECT 1 FROM order_revisions v WHERE v.seller_order_id=$1 AND v.state='activated'
      AND v.base_agreement->'totals'<>v.proposed_snapshot->'totals'
      AND NOT EXISTS (SELECT 1 FROM ${appliedChanges} x WHERE x.revision_id=v.id)`, [scope.orderId])).rowCount) {
    result.issues.push('unreconciled_totals');
  }
  const linked = corrections.flatMap(c => [c.qualifyingWeekId, c.benefitWeekId]);
  const { rows } = await tx.query<{ id: string }>(`SELECT w.id FROM maker_weeks w
    WHERE w.maker_id=$1 AND w.market_id=$2 AND w.currency=$3 AND w.state='closed'
      AND (w.id=ANY($4::uuid[]) OR EXISTS (SELECT 1 FROM week_members m WHERE m.week_id=w.id AND m.seller_order_id=$5))
    ORDER BY w.local_start,w.version`, [scope.makerId, scope.marketId, scope.currency, linked, scope.orderId]);
  const weeks: (Awaited<ReturnType<typeof explainWeek>> & { members: unknown[] })[] = [];
  for (const { id } of rows) {
    const week = await frozen(tx, scope.makerId, id);
    const { rows: members } = await tx.query(`SELECT m.seller_order_id AS "orderId",m.source,
        m.qualification_event_id AS "qualificationId",s.policy_id AS "policyId"
      FROM week_members m JOIN seller_orders o ON o.id=m.seller_order_id AND o.market_id=$2
      JOIN commission_snapshots s ON s.seller_order_id=m.seller_order_id
      WHERE m.week_id=$1 ORDER BY m.seller_order_id`, [id, scope.marketId]);
    weeks.push({ ...await explainWeek(tx, week, true), members });
  }
  if (linked.some(id => !weeks.some(w => w.weekId === id))) result.issues.push('disputed_allocation');
  const { rows: [confirmationPolicy] } = await tx.query(`
    SELECT p.id AS "policyId",p.author_id AS "authorId",p.version,p.effective_at AS "effectiveAt",p.scope_type AS scope,
      p.scope_id AS "scopeId",p.timezone,ARRAY[p.first_threshold,p.second_threshold] AS thresholds,
      (SELECT min(n.created_at) FROM policy_notices n WHERE n.maker_id=$2 AND n.policy_id=p.id) AS "noticeAt"
    FROM tier_policies p WHERE p.id=$1`, [result.finance.policyId, scope.makerId]);
  const { rows: snapshotLines } = await tx.query<{ lineId: string; basisMinor: number; commissionMinor: number }>(
    `SELECT line_id AS "lineId",basis_minor AS "basisMinor",commission_minor AS "commissionMinor"
      FROM commission_snapshot_lines WHERE snapshot_id=$1 ORDER BY line_id`, [ids.snapshotId]);
  const { rows: invoices } = await tx.query(
    `SELECT id AS "invoiceId",version,net_product_minor AS "basisMinor",total_minor AS "totalMinor",issued_at AS "issuedAt"
      FROM order_invoices WHERE seller_order_id=$1 AND maker_id=$2 AND market_id=$3 AND currency=$4 ORDER BY version`,
  [scope.orderId, scope.makerId, scope.marketId, scope.currency]);
  const { rows: refunds } = await tx.query(
    `SELECT r.id AS "refundId",r.provider_object_id AS "providerRef",r.status,rr.amount_minor AS "obligationMinor"
      FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id
      WHERE rr.seller_order_id=$1 AND rr.currency=$2 AND r.provider='fake' AND r.environment='test'
        AND r.provider_account=$3 ORDER BY rr.created_at,r.id`, [scope.orderId, scope.currency, account]);
  if (ids.snapshotId && (!snapshotLines.length ||
    snapshotLines.reduce((n, l) => n + l.commissionMinor, 0) !== result.finance.originalCommissionMinor ||
    snapshotLines.reduce((n, l) => n + l.basisMinor, 0) !== result.finance.basisMinor)) {
    result.issues.push('disputed_allocation');
  }
  return { ...result, weeks, finance: { ...result.finance, corrections, confirmationPolicy: confirmationPolicy ?? null,
    snapshotLines, invoices, refunds } };
}
