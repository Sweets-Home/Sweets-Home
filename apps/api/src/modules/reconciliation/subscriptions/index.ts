import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { scopeArgs, type PayoutScope } from '../../ledger/payouts/inputs';
import { history, invoiceView } from '../../ledger/subscription-statement/records';
import { allocations, attempts, totals } from './evidence';

export const investigation = 'subscription.investigated';
export const explanation = z.enum([
  'checking_consent', 'checking_allocation', 'awaiting_provider_confirmation',
  'confirming_duplicate', 'referred_for_approved_remedy',
]);
export const reason = z.enum([
  'duplicate_success', 'unmatched_success', 'stale_consent', 'expired_uncertainty', 'unmatched_claim',
  'coverage_mismatch', 'allocation_mismatch', 'journal_mismatch', 'contradictory_result',
  'invalid_evidence', 'claim_mismatch', 'review_pending', 'evidence_reused', 'invalid_time',
  'after_deadline', 'after_cancellation', 'first_anchor', 'coverage_conflict', 'anchor_changed_before_dispatch',
  'unverified_response', 'review_timing', 'post_settlement_refund', 'other_review',
]);
type Reason = z.infer<typeof reason>;
interface Finding {
  invoiceId: string;
  evidenceId: string;
  reason: Reason;
  opened: Date;
  version: number;
  durable: boolean;
}

const note = z.object({
  invoiceId: z.uuid(), evidenceId: z.uuid(), reason, version: z.int().positive(), explanation,
});

async function recorded(tx: Tx, scope: PayoutScope, invoiceId?: string) {
  const args = [...scopeArgs(scope), invoiceId];
  const { rows } = await tx.query<Finding>(`
    SELECT i.id AS "invoiceId", e.id AS "evidenceId", x.reason, x.recorded_at AS opened, latest.version
    FROM subscription_invoices i JOIN subscription_events e ON e.invoice_id=i.id
    JOIN subscription_exceptions x ON x.event_id=e.id AND x.version=1
    JOIN LATERAL (SELECT state,version FROM subscription_exceptions
      WHERE event_id=e.id ORDER BY version DESC LIMIT 1) latest ON latest.state<>'resolved'
    WHERE (i.maker_id,i.market_id,i.currency)=($1,$2,$3) AND ($4::uuid IS NULL OR i.id=$4)`, args);
  const findings: Finding[] = rows.map(row => ({ ...row, durable: true,
    reason: reason.safeParse(row.reason).data ?? 'other_review' }));
  const { rows: entries } = await tx.query<{ after: unknown; at: Date }>(`
    SELECT v.after,v.at FROM subscription_invoices i JOIN audit_events v ON v.after->>'invoiceId'=i.id::text
      AND v.subject_type='subscription_investigation' AND v.market_id=i.market_id AND v.action=$5
    WHERE (i.maker_id,i.market_id,i.currency)=($1,$2,$3) AND ($4::uuid IS NULL OR i.id=$4)
    ORDER BY v.at, v.after->>'evidenceId', (v.after->>'version')::int,v.id`, [...args, investigation]);
  const investigations = entries.map(e => ({ ...note.parse(e.after), at: e.at.toISOString() }));
  return { findings, investigations };
}

async function observations(tx: Tx, scope: PayoutScope, invoiceId?: string) {
  return (await tx.query<{ invoiceId: string; evidenceId: string; at: Date; kind: 'journal' | 'event' }>(`
    WITH bills AS (SELECT id FROM subscription_invoices WHERE (maker_id,market_id,currency)=($1,$2,$3)
      AND ($4::uuid IS NULL OR id=$4))
    SELECT i.id AS "invoiceId", e.id AS "evidenceId", e.recorded_at AS at, 'event' AS kind
    FROM bills i JOIN subscription_events e ON e.invoice_id=i.id
    WHERE (e.source='subscription.enroll' AND e.kind='first_settled')
      OR (e.source IN ('subscription.earnings','subscription.website') AND e.kind='settled')
    UNION ALL SELECT i.id, j.id, j.posted_at, 'journal' FROM bills i
      JOIN journals j ON j.economic_event_key='subscription:'||i.id AND j.kind='subscription_collection'
      AND j.currency=$3 AND j.seller_order_id IS NULL
      WHERE NOT EXISTS (SELECT FROM subscription_results r WHERE r.invoice_id=i.id AND r.journal_id=j.id)`,
  [...scopeArgs(scope), invoiceId])).rows;
}

// Repeated reads never open or close holds. Derived discrepancies use immutable
// evidence IDs. Their investigation history survives later confirmation.
export async function reconcile(tx: Tx, scope: PayoutScope, now: Date, invoiceId?: string) {
  const { bills, spans } = await history(tx, scope, now, invoiceId);
  const { findings, investigations } = await recorded(tx, scope, invoiceId);
  const claims = await attempts(tx, scope, now, invoiceId);
  const slices = await allocations(tx, scope, invoiceId);
  const add = (invoiceId: string, evidenceId: string, reason: Reason, opened: Date) => {
    if (findings.some(f => f.invoiceId === invoiceId && f.evidenceId === evidenceId && f.reason === reason)) return;
    const version = investigations.reduce((n, i) => i.invoiceId === invoiceId && i.evidenceId === evidenceId
      && i.reason === reason ? Math.max(n, i.version) : n, 1);
    findings.push({ invoiceId, evidenceId, reason, opened, version, durable: false });
  };
  const successes = new Set<string>();
  const matched = new Set<string>();
  for (const t of claims) {
    const { invoiceId: id, attemptId, started, outcome } = t;
    if (!t.validConsent) add(id, attemptId, 'stale_consent', started);
    if (!t.validClaim || (!outcome && t.route === 'earnings')) add(id, attemptId, 'unmatched_claim', started);
    if (!outcome && t.expires && t.expires <= now) add(id, attemptId, 'expired_uncertainty', t.expires);
    if (outcome === 'settled') {
      successes.add(id);
      if (!t.validJournal) add(id, t.journalId ?? attemptId, 'journal_mismatch', t.decided!);
      if (t.evidenceId) matched.add(t.evidenceId);
      if (!t.matched) add(id, attemptId, 'unmatched_success', t.decided!);
    } else if (!t.matched) add(id, attemptId, 'unmatched_claim', started);
  }
  for (const o of await observations(tx, scope, invoiceId)) {
    if (!matched.has(o.evidenceId)) add(o.invoiceId, o.evidenceId, o.kind === 'journal' ? 'journal_mismatch'
      : successes.has(o.invoiceId) ? 'duplicate_success' : 'unmatched_success', o.at);
  }
  for (const b of bills) {
    if (!spans || ((b.settlementId || b.kind === 'grant') && !b.periodId)) {
      add(b.invoiceId, b.invoiceId, 'coverage_mismatch', b.due);
    }
    const portions = slices.filter(s => s.invoiceId === b.invoiceId);
    if (b.settlementId && b.attemptRoute === 'earnings' && (b.remaining === null || portions.some(p => !p.verified)
        || portions.reduce((n, p) => n + BigInt(p.amountMinor), 0n) !== BigInt(b.dueMinor))) {
      add(b.invoiceId, b.settlementId, 'allocation_mismatch', b.decided!);
    }
  }
  findings.sort((a, b) => a.opened.getTime() - b.opened.getTime() || a.evidenceId.localeCompare(b.evidenceId)
    || a.reason.localeCompare(b.reason));
  return { bills, spans, claims, slices, findings, investigations };
}

export function publicFinding(f: Finding, now: Date) {
  const { invoiceId, evidenceId, reason, version } = f;
  return {
    invoiceId, evidenceId, reason, version, openedAt: f.opened.toISOString(),
    ageSeconds: Math.max(0, Math.floor((now.getTime() - f.opened.getTime()) / 1000)),
    status: version === 1 ? 'open' : 'investigating', nextAction: 'investigate',
  };
}

export async function report(tx: Tx, scope: PayoutScope, now: Date, invoiceId: string) {
  const { bills: [bill], spans, claims, slices, findings, investigations } = await reconcile(tx, scope, now, invoiceId);
  const amounts = await totals(tx, scope, bill);
  const line = invoiceView(bill, now);
  const balanced = line.earningsDeductedMinor === amounts.earningsDeductedMinor && line.websiteMinor === amounts.websiteMinor
    && line.collectedMinor === amounts.subscriptionRevenueMinor + amounts.subscriptionTaxMinor
    && amounts.subscriptionTaxMinor === (bill.settlementId ? bill.taxMinor : 0)
    && slices.reduce((n, x) => n + BigInt(x.amountMinor), 0n) === BigInt(line.earningsDeductedMinor)
    && slices.every(x => x.verified) && claims.every(t => t.validJournal);
  const periods = spans?.filter(s => s.evidence.invoice === invoiceId).map(s => ({
    kind: s.kind, startsAt: new Date(s.from).toISOString(), endsAt: new Date(s.to).toISOString(),
    proofId: s.evidence.proof, closureId: s.evidence.closure,
  })) ?? null;
  return {
    makerId: scope.makerId, marketId: scope.marketId, currency: scope.currency,
    ...line, review: line.review || findings.length > 0 || !balanced, periodId: bill.periodId, periods,
    totals: amounts, balanced, allocations: slices,
    attempts: claims.map(({ started, decided, validClaim, validConsent, validJournal, matched, expires, ...t }) => ({
      ...t, startedAt: started.toISOString(), decidedAt: decided?.toISOString() ?? null,
      verified: !!t.outcome && validClaim && validConsent && validJournal && matched && balanced && !!spans,
    })),
    exceptions: findings.map(f => publicFinding(f, now)), investigations,
  };
}
