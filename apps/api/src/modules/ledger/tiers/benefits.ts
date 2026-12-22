import { isDeepStrictEqual } from 'node:util';
import { MAKER_RATE_SCHEDULE_VERSION, rateFor, type MakerPlan } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { RetryLater } from '../../../platform/jobs';
import { beneficiaries, type Beneficiary, type WeekEvidence } from './beneficiaries';
import type { WeekKey } from './weeks';

type Reason = 'no_prior_week' | 'empty_week' | 'premium_week' | 'no_premium' | 'order_ineligible'
  | 'selected' | 'tie' | 'higher_rate';

interface Candidate {
  source: MakerPlan;
  qualifyingWeek: string | null;
  qualifyingWeekId: string | null;
  benefitWeek: string;
  benefitWeekId: string | null;
  policyId: string | null;
  entitlementId: string | null;
  entitlementIds: string[];
  count: number | null;
  bps: number | null;
  reason: Reason;
  benefitId: string | null;
}

function candidate(source: MakerPlan, earned: WeekEvidence | null, week: WeekEvidence, order: Beneficiary): Candidate {
  const fact = earned?.facts;
  const excluded = !order.counts ? 'order_ineligible' : !earned ? 'no_prior_week'
    : !fact ? 'empty_week' : source === fact.plan ? null : source === 'basic' ? 'premium_week' : 'no_premium';
  // Premium follows the order's actual confirmation terms. Basic remains tied to the
  // qualifying week's rates even when a new policy takes effect the following Monday.
  const group = earned?.rates.find(r => r.policyId === order.policyId)
    ?? (source === 'basic' && earned?.rates.length === 1 ? earned.rates[0] : null);
  if (!group && !excluded) throw new RetryLater('ambiguous historical benefit policy');
  return {
    source, qualifyingWeek: earned?.localStart ?? null, qualifyingWeekId: earned?.id ?? null,
    benefitWeek: week.localStart, benefitWeekId: week.id,
    policyId: group?.policyId ?? null, entitlementId: fact?.entitlementId ?? null, entitlementIds: fact?.entitlementIds ?? [],
    count: earned?.count ?? null, bps: group ? (source === 'basic' ? group.basicBps : group.premiumBps) : null,
    reason: excluded ?? 'selected', benefitId: null,
  };
}

// tier_benefits is the immutable award for this (week version, policy, plan, interval).
// A correction to entitlement history can replace the evidence without changing this rate.
// Each application keeps its own exact qualifying facts alongside the original award ID.
async function benefit(tx: Tx, c: Candidate, week: WeekEvidence, now: Date) {
  const values = [c.qualifyingWeekId, week.makerId, week.currency, c.policyId, c.source, c.bps,
    week.startsAt, week.endsAt, now, c.entitlementId];
  const result = await tx.query<{ id: string }>(`
    INSERT INTO tier_benefits(qualifying_week_id,maker_id,currency,policy_id,plan,bps,starts_at,ends_at,created_at,entitlement_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (qualifying_week_id,policy_id,plan,starts_at)
    DO NOTHING RETURNING id`, values);
  if (result.rows.length) return result.rows[0].id;
  const { rows: [prior] } = await tx.query<{ id: string }>(`
    SELECT id FROM tier_benefits WHERE qualifying_week_id=$1 AND maker_id=$2 AND currency=$3
      AND policy_id=$4 AND plan=$5 AND bps=$6 AND starts_at=$7 AND ends_at=$8 AND created_at<=$9
      AND entitlement_id IS NOT NULL`, values.slice(0, 9));
  if (!prior) throw new RetryLater('conflicting historical benefit');
  return prior.id;
}

interface Decision {
  candidates: Candidate[];
  source: MakerPlan | null;
  bps: number;
  benefitId: string | null;
}

async function persist(tx: Tx, order: Beneficiary, week: WeekEvidence, decision: Decision, now: Date) {
  const { rows: [prior] } = await tx.query<{
    id: string; version: number; candidates: Candidate[]; basis: number; bps: number; benefit: string | null; inTime: boolean;
  }>(`SELECT id,version,candidates,retained_basis_minor AS basis,applied_bps AS bps,benefit_id AS benefit,
      created_at<=$2 AS "inTime" FROM benefit_applications WHERE seller_order_id=$1 ORDER BY version DESC LIMIT 1`,
  [order.orderId, now]);
  if (prior && !prior.inTime) throw new RetryLater('stale benefit clock');
  if (prior && prior.basis === order.retainedBasisMinor && prior.bps === decision.bps && prior.benefit === decision.benefitId
    && isDeepStrictEqual(prior.candidates, decision.candidates)) {
    return { applicationId: prior.id, version: prior.version, created: false };
  }
  const version = (prior?.version ?? 0) + 1;
  const { rows: [app] } = await tx.query<{ id: string }>(`
    INSERT INTO benefit_applications(seller_order_id,version,snapshot_id,maker_id,currency,benefit_id,
      retained_basis_minor,original_bps,applied_bps,candidates,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
  [order.orderId, version, order.snapshotId, week.makerId, week.currency, decision.benefitId, order.retainedBasisMinor,
    order.originalBps, decision.bps, JSON.stringify(decision.candidates), now]);
  await recordAudit(tx, { actorId: null, action: 'tier.benefit_applied', subjectType: 'benefit_application',
    subjectId: app.id, marketId: week.marketId, at: now, after: { orderId: order.orderId, previousId: prior?.id ?? null,
      version, schedule: MAKER_RATE_SCHEDULE_VERSION, qualificationEventId: order.eventId, reason: order.reason,
      retainedBasisMinor: order.retainedBasisMinor, policyId: order.policyId, ...decision } });
  return { applicationId: app.id, version, created: true };
}

async function evaluate(tx: Tx, key: WeekKey, clock: Clock, preview: boolean) {
  const { current, carry, orders, now } = await beneficiaries(tx, key, clock, preview);
  const awards = new Map<string, string>();
  const applications = [];
  for (const order of orders) {
    const basic = candidate('basic', carry, current, order);
    const premium = candidate('premium', current, current, order);
    const candidates = [basic, premium];
    const eligible = candidates.filter(c => c.reason === 'selected');
    const rate = rateFor({ pair: false, plan: current.facts!.plan, productMinor: order.retainedBasisMinor,
      eligibleMarketplaceBps: {
        basic: eligible.includes(basic) ? basic.bps : null, premium: eligible.includes(premium) ? premium.bps : null,
      } });
    // Stable Basic-first tie break. Both awards remain linked, only one rate is applied.
    const winner = eligible.find(c => c.bps === rate.bps);
    for (const c of eligible) {
      if (c !== winner) c.reason = c.bps === rate.bps ? 'tie' : 'higher_rate';
      if (!preview) {
        const key = c.source + ':' + c.policyId;
        c.benefitId = awards.get(key) ?? await benefit(tx, c, current, now);
        awards.set(key, c.benefitId);
      }
    }
    const decision = { bps: rate.bps, source: winner?.source ?? null, benefitId: winner?.benefitId ?? null, candidates };
    const saved = preview ? { applicationId: null, version: null, created: false } : await persist(tx, order, current, decision, now);
    applications.push({ orderId: order.orderId, qualifyingWeek: winner?.qualifyingWeek ?? null, benefitWeek: current.localStart,
      retainedBasisMinor: order.retainedBasisMinor, ...decision, ...saved });
  }
  return { benefitWeek: current.localStart, preview, applications };
}

/** Recompute a beneficiary Monday under both latest closed week versions. No journal or payout writes. */
export function allocate(tx: Tx, key: WeekKey, clock: Clock) {
  return evaluate(tx, key, clock, false);
}

/** Non-earning projection. A threshold crossing can change all eligible completed sales in this week. */
export function previewBenefits(tx: Tx, key: WeekKey, clock: Clock) {
  return evaluate(tx, key, clock, true);
}
