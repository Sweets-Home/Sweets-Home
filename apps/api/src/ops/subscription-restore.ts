import { isDeepStrictEqual } from 'node:util';
import type { Queryable } from '../db/pool';

// Only static, subscription-specific sources. Fenced food jobs may legitimately
// update the same jobs, notifications, audit and outbox tables in the copy.
const journal = "kind='subscription_collection' OR starts_with(economic_event_key,'subscription:')";
const receipt = "(kind LIKE 'subscription.%' OR event_key LIKE 'subscription.%')";
const sources = {
  jobs: "jobs r WHERE kind LIKE 'subscription.%' OR operation_key LIKE 'subscription.%'",
  inAppReceipts: `notifications r WHERE channel='in_app' AND ${receipt}`,
  otherReceipts: `notifications r WHERE channel<>'in_app' AND ${receipt}`,
  offers: 'subscription_offers r',
  publications: 'subscription_publications r',
  agreements: 'subscription_agreements r',
  consents: 'subscription_consents r',
  invoices: 'subscription_invoices r',
  attempts: 'subscription_attempts r',
  results: 'subscription_results r',
  paidPeriods: 'subscription_periods r WHERE settlement_id IS NOT NULL',
  grantPeriods: 'subscription_periods r WHERE settlement_id IS NULL',
  closures: 'subscription_closures r',
  allocations: 'subscription_allocations r',
  // A release can have an unrelated reference of its own and identify the hold only by hold_ref.
  payoutSignals: `payout_signals r WHERE starts_with(reference,'subscription-allocation:')
    OR starts_with(hold_ref,'subscription-allocation:')`,
  payoutItems: 'payout_items r WHERE subscription_allocation_ids IS NOT NULL',
  payoutChecks: 'payout_subscription_checks r',
  journals: `journals r WHERE ${journal}`,
  postings: `postings r WHERE journal_id IN (SELECT id FROM journals WHERE ${journal})`,
  events: 'subscription_events r',
  exceptions: 'subscription_exceptions r',
  entitlements: "entitlement_facts r WHERE source='subscription'",
  tierRecalculations: 'rechecks r',
  makerWeeks: 'maker_weeks r WHERE id IN (SELECT qualifying_week_id FROM rechecks)',
  correctionLines: 'recheck_lines r',
  benefitApplications: 'recheck_applications r',
  tierBenefits: 'tier_benefits r WHERE id IN (SELECT benefit_id FROM recheck_applications)',
  // Compare every linked receipt, including duplicates and conflicting payloads.
  tierAudits: `audit_events r WHERE
    (subject_type='tier_recalculation' AND action='tier.recalculated' AND subject_id IN (SELECT id FROM rechecks))
    OR (subject_type='correction_line' AND action='tier.correction_planned' AND subject_id IN (SELECT id FROM recheck_lines))
    OR (subject_type='benefit_application' AND action='tier.benefit_applied' AND subject_id IN (SELECT id FROM recheck_applications))`,
  // Tier replay requires a unique aggregate version across all event names.
  outbox: `outbox r WHERE starts_with(event_type,'subscription') OR starts_with(aggregate_type,'subscription')
    OR (aggregate_type,aggregate_id,aggregate_version) IN (
      SELECT aggregate_type,aggregate_id,aggregate_version FROM recheck_events
    )`,
  audit: "audit_events r WHERE starts_with(action,'subscription') OR starts_with(subject_type,'subscription')",
  commands: "commands r WHERE starts_with(verb,'subscription')",
};

type Category = keyof typeof sources;
export type SubscriptionCounts = Record<Category, number>;
const maxRows = 100_000;

// PostgreSQL 16 on both sides, built-in column types only. Binary rows retain
// UUIDs, exact numeric values, JSONB and microseconds independently of session
// time zones. Sort fixed-size row digests, never timestamps or physical offsets.
// Follow the original event and immutable versions. A food refund can reprice
// the same maker, Monday and orders later without changing the recheck receipt.
const query = `
  WITH recheck_events AS (
    SELECT id,aggregate_type,aggregate_id,aggregate_version FROM outbox
    WHERE event_type='subscription.entitlement_recheck_requested'
  ), rechecks AS (
    SELECT t.* FROM tier_recalculations t JOIN recheck_events o ON o.id::text=t.trigger_event
  ), recheck_lines AS (
    SELECT * FROM correction_lines WHERE recalculation_id IN (SELECT id FROM rechecks)
  ), recheck_applications AS (
    SELECT * FROM benefit_applications WHERE id IN (
      SELECT original_application_id FROM recheck_lines
      UNION ALL SELECT replacement_application_id FROM recheck_lines
    )
  ), evidence AS (
    ${Object.entries(sources).map(([category, from]) =>
      `SELECT '${category}' AS category, sha256(record_send(r)) AS digest FROM ${from}`
    ).join('\nUNION ALL\n')}
    LIMIT $1
  )
  SELECT category, count(*) AS n, sha256(string_agg(digest, ''::bytea ORDER BY digest)) AS signature
  FROM evidence GROUP BY category ORDER BY category COLLATE "C"`;

async function snapshot(db: Queryable) {
  const { rows } = await db.query<{ category: Category; n: number; signature: Buffer }>(query, [maxRows + 1]);
  if (rows.reduce((total, row) => total + row.n, 0) > maxRows) {
    throw new Error('subscription restore rehearsal exceeds the evidence row limit');
  }
  return rows;
}

/** Capture within the exported read-only snapshot. No row data or signatures go into the drill report. */
export async function captureSubscriptionState(db: Queryable) {
  const baseline = await snapshot(db);
  const counts = Object.fromEntries(Object.keys(sources).map(key => [key, 0])) as SubscriptionCounts;
  for (const row of baseline) counts[row.category] = row.n;
  return { counts, matches: async (copy: Queryable) => isDeepStrictEqual(baseline, await snapshot(copy)) };
}
