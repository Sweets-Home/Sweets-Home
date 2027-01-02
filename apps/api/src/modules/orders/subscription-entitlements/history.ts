import type { Tx } from '../../../db/pool';
import { billingDue, startsWith } from '../../markets/subscription-quotes/calendar';
import type { Acceptance } from '../../payments/subscriptions/acceptance';

export interface Segment {
  from: number;
  to: number;
  kind: 'paid' | 'grant' | 'grace';
  evidence: { invoice: string; period?: string; proof: string; closure: string | null };
}

interface Bill {
  id: string;
  agreement: string;
  kind: 'first' | 'renewal' | 'grant';
  receipt: Acceptance;
  starts: Date;
  ends: Date;
  deadline: Date | null;
  amount: number;
  tax: number;
  period: string | null;
  closure: string | null;
  closed: Date | null;
  settled: string | null;
  decision: Date | null;
  grant: string | null;
  election: string | null;
  cancellation: string | null;
  stopped: Date | null;
  verified: boolean;
}

// Project only durable evidence. A claim, failed result or positive invoice amount is never payment.
// Validate enrollment against the acceptance receipt rather than trusting invoice JSON alone.
async function invoices(tx: Tx, makerId: string, now: Date) {
  return (await tx.query<Bill>(`
    SELECT i.id, i.agreement_id AS agreement, i.kind, a.terms AS receipt,
      i.starts_at AS starts, i.ends_at AS ends, i.deadline_at AS deadline,
      i.amount_minor AS amount, i.tax_minor AS tax,
      p.id AS period, c.id AS closure, p.closed_at AS closed,
      r.id AS settled, r.decided_at AS decision, g.id AS grant,
      e.id AS election, stop.id AS cancellation, stop.effective_at AS stopped,
      (a.terms=i.terms AND a.terms->'quote'->'premium'->>'offerId'=a.offer_id::text
       AND EXISTS (SELECT FROM audit_events av WHERE av.action='subscription_quote.accepted'
         AND av.subject_type='subscription_consent' AND av.subject_id::text=a.terms->>'id'
         AND av.actor_id=a.actor_id AND av.market_id=a.market_id AND av.after=a.terms AND av.at=a.accepted_at)
       AND a.recorded_at<=$2 AND i.recorded_at<=$2 AND i.starts_at=i.due_at
       AND date_trunc('milliseconds',i.starts_at)=i.starts_at AND date_trunc('milliseconds',i.ends_at)=i.ends_at
       AND (p.id IS NULL OR (p.recorded_at<=$2 AND p.settlement_id IS NOT DISTINCT FROM r.id))
       AND (c.id IS NULL OR (c.recorded_at<=$2 AND c.closed_at<=c.recorded_at
         AND date_trunc('milliseconds',c.closed_at)=c.closed_at))
       AND (r.id IS NULL OR (r.recorded_at<=$2 AND r.decided_at<=r.recorded_at
         AND date_trunc('milliseconds',r.decided_at)=r.decided_at))
       AND (i.kind<>'renewal' OR (e.terms->>'acceptanceId'=a.terms->>'id'
         AND e.terms->>'route'=e.route AND e.terms->'choice'->>'action'='future'
         AND EXISTS (SELECT FROM audit_events av WHERE av.subject_type='subscription_consent'
           AND av.subject_id=e.id AND av.actor_id=a.actor_id AND av.market_id=a.market_id
           AND av.action='subscription_funding.confirmed' AND av.after=e.terms AND av.at=e.recorded_at)))
       AND (stop.id IS NULL OR (stop.terms->>'acceptanceId'=a.terms->>'id'
         AND EXISTS (SELECT FROM audit_events av WHERE av.subject_type='subscription_consent'
           AND av.subject_id=stop.id AND av.actor_id=a.actor_id AND av.market_id=a.market_id
           AND av.action='subscription_funding.confirmed' AND av.after=stop.terms AND av.at=stop.recorded_at)
         AND stop.recorded_at<=$2 AND stop.effective_at=stop.recorded_at
         AND date_trunc('milliseconds',stop.effective_at)=stop.effective_at))) AS verified
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    LEFT JOIN subscription_periods p ON p.invoice_id=i.id
    LEFT JOIN subscription_closures c ON c.period_id=p.id
    LEFT JOIN subscription_results r ON r.invoice_id=i.id AND r.outcome='settled'
    JOIN subscription_offers o ON o.id=a.offer_id
    JOIN subscription_publications pub ON pub.offer_id=o.id
    LEFT JOIN subscription_events g ON g.invoice_id=i.id AND g.agreement_id=a.id AND g.kind='granted'
      AND g.source='subscription.enroll' AND g.actor_id=a.actor_id AND g.recorded_at<=$2
      AND g.event_ref='granted:'||i.id::text AND g.occurred_at=g.recorded_at AND g.occurred_at=i.recorded_at
      AND o.kind='grant' AND o.maker_id=i.maker_id AND o.market_id=i.market_id
      AND g.payload->>'acceptanceId'=a.terms->>'id' AND g.payload->>'issuerId'=o.author_id::text
      AND g.payload->>'approvalId'=pub.id::text AND g.payload->>'approverId'=pub.approver_id::text
      AND g.payload->>'approvedAt'=to_char(pub.approved_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND g.payload->>'startsAt'=a.terms#>>'{quote,premium,coverage,startsAt}'
      AND g.payload->>'endsAt'=a.terms#>>'{quote,premium,coverage,endsAt}'
    LEFT JOIN LATERAL (
      SELECT id,route,terms,recorded_at FROM subscription_consents
      WHERE agreement_id=a.id AND invoice_id IS NULL AND effective_at<=i.due_at AND recorded_at<i.due_at
      ORDER BY version DESC LIMIT 1
    ) e ON e.route<>'cancel'
    LEFT JOIN LATERAL (
      SELECT id,effective_at,recorded_at,terms FROM subscription_consents
      WHERE agreement_id=a.id AND invoice_id IS NULL AND route='cancel'
        AND terms->'choice'->>'action'='cancel' AND recorded_at>=i.due_at AND recorded_at<i.deadline_at
      ORDER BY version LIMIT 1
    ) stop ON true
    WHERE i.maker_id=$1 ORDER BY i.starts_at`, [makerId,now])).rows;
}

/** Return null for a broken chain. Future fallback is bounded by known dates, never polling time. */
export async function coverage(tx: Tx, makerId: string, now: Date) {
  if ((await tx.query(`SELECT FROM subscription_agreements a WHERE a.maker_id=$1 AND NOT EXISTS
      (SELECT FROM subscription_invoices i WHERE i.agreement_id=a.id AND i.kind IN ('first','grant')) LIMIT 1`,
    [makerId])).rowCount) return null;
  const spans: Segment[] = [];
  const prior = new Map<string, { end:number; month:number }>();
  for (const bill of await invoices(tx,makerId,now)) {
    if (!bill.verified) return null;
    const premium = bill.receipt.quote.premium;
    if (!premium) return null;
    const from = bill.starts.getTime();
    const to = (bill.closed ?? bill.ends).getTime();
    if (bill.kind !== 'renewal') {
      if (premium.coverage.startsAt !== bill.starts.toISOString() || premium.coverage.endsAt !== bill.ends.toISOString()
        || premium.dueNow.totalMinor !== bill.amount || premium.dueNow.taxMinor !== bill.tax) return null;
    }
    let month = 0;
    if (bill.kind === 'renewal') {
      const previous = prior.get(bill.agreement);
      if (!previous || previous.end !== from || !bill.election || !bill.deadline || from > now.getTime()) return null;
      month = previous.month + 1;
      const price = premium.schedule[Math.min(month,premium.schedule.length-1)];
      if (!price || price.totalMinor !== bill.amount || price.taxMinor !== bill.tax
        || billingDue(premium.anchor, month+1).getTime() !== bill.ends.getTime()) return null;
      // Canceling a settled term preserves paid coverage. Canceling unpaid grace ends it immediately.
      const until = (bill.decision ?? bill.stopped ?? bill.deadline).getTime();
      if (bill.stopped && bill.decision && bill.stopped < bill.decision) return null;
      if (until > from) spans.push({ from, to:until, kind:'grace',
        evidence:{ invoice:bill.id, proof:bill.election, closure:bill.decision ? null : bill.cancellation } });
    }
    if (!bill.period) {
      if (bill.settled || bill.kind === 'grant') return null;
      continue;
    }
    const grant = bill.kind === 'grant';
    const proof = grant ? bill.grant : bill.settled;
    if (!proof || (!grant && !bill.decision) || (bill.kind==='first' && !startsWith(bill.starts,bill.decision!))) return null;
    const start = bill.decision?.getTime() ?? from;
    if (start >= to) return null;
    spans.push({ from:start, to, kind:grant ? 'grant' : 'paid',
      evidence:{ invoice:bill.id, period:bill.period, proof, closure:bill.closure } });
    if (!grant && !bill.closed) prior.set(bill.agreement,{end:to,month});
  }
  return spans;
}
