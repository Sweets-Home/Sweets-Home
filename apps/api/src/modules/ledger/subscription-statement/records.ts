import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { localWithOffset, type BillingAnchor } from '../../markets/subscription-quotes/calendar';
import { coverage } from '../../orders/subscription-entitlements/history';
import { uuid } from '../../payments/subscriptions/acceptance';
import { scopeArgs, type PayoutScope } from '../payouts/inputs';
import { allocations } from './allocations';
import { resultInScope, validResultLink } from './result-link';

type Route = 'earnings' | 'website';
interface InvoiceRecord {
  invoiceId: string;
  agreementId: string;
  kind: 'grant' | 'first' | 'renewal';
  due: Date;
  deadline: Date | null;
  ends: Date;
  closed: Date | null;
  canceled: Date | null;
  timezone: string;
  dueMinor: number;
  taxMinor: number;
  month: number;
  schedule: { totalMinor: number }[];
  anchor: BillingAnchor;
  periodId: string | null;
  settlementId: string | null;
  attemptRoute: Route | null;
  outcome: 'failed' | 'settled' | null;
  decided: Date | null;
  remaining: string | null;
  review: boolean;
}
export type Invoice = InvoiceRecord & { payoutBatchIds: string[]; allocationMismatch: boolean };

// Caller owns the maker payout lock. Never infer settlement from a claimed
// amount, invoice state, browser callback, or an unlinked success event.
export async function history(tx: Tx, scope: PayoutScope, now: Date, invoiceId?: string) {
  const id = invoiceId === undefined ? null : uuid.safeParse(invoiceId);
  if (id && !id.success) throw err.notFound();
  const { rows } = await tx.query<InvoiceRecord>(`
    SELECT i.id AS "invoiceId", i.agreement_id AS "agreementId", i.kind, a.timezone,
      i.due_at AS due, i.deadline_at AS deadline, i.ends_at AS ends, p.closed_at AS closed,
      i.amount_minor AS "dueMinor", i.tax_minor AS "taxMinor", p.id AS "periodId",
      attempt.route AS "attemptRoute", CASE WHEN attempt.intact THEN attempt.outcome END AS outcome,
      CASE WHEN attempt.intact THEN attempt.decided_at END AS decided,
      CASE WHEN attempt.intact AND attempt.outcome='settled' THEN attempt.result END AS "settlementId",
      (SELECT min(c.effective_at) FROM subscription_consents c WHERE c.agreement_id=i.agreement_id
        AND c.route='cancel' AND c.terms#>>'{choice,action}'='cancel'
        AND c.recorded_at>=i.due_at AND c.recorded_at<i.deadline_at) AS canceled,
      (SELECT count(*) FROM subscription_invoices prev
        WHERE prev.agreement_id=a.id AND prev.starts_at<i.starts_at) AS month,
      i.terms#>'{quote,premium,anchor}' AS anchor, i.terms#>'{quote,premium,schedule}' AS schedule,
      (SELECT e.payload->>'remainingMinor' FROM subscription_events e
        WHERE e.invoice_id=i.id AND e.agreement_id=a.id AND e.source='subscription.earnings'
          AND e.kind='settled' AND e.event_ref=attempt.request_ref AND e.occurred_at=attempt.decided_at
          AND e.payload->>'settlementId'=attempt.result::text AND e.payload->>'journalId'=attempt.journal_id::text
          AND e.payload->>'status'='settled' AND e.payload->>'invoiceId'=i.id::text
          AND e.recorded_at=attempt.recorded_at AND e.actor_id IS NULL
          AND EXISTS (SELECT FROM audit_events v WHERE v.action='subscription.earnings.settled'
            AND v.subject_type='subscription_invoice' AND v.subject_id=i.id AND v.market_id=i.market_id
            AND v.actor_id IS NULL AND v.actor_kind='service' AND v.at=e.recorded_at
            AND v.after=e.payload||jsonb_build_object('eventId',e.id))
          AND jsonb_typeof(e.payload->'remainingMinor')='number' AND jsonb_typeof(e.payload->'eligibleMinor')='number'
          AND CASE WHEN (e.payload->>'remainingMinor') ~ '^[0-9]{1,16}$'
              AND (e.payload->>'eligibleMinor') ~ '^[0-9]{1,16}$'
            THEN (e.payload->>'eligibleMinor')::bigint<=9007199254740991
              AND (e.payload->>'remainingMinor')::bigint+i.amount_minor=(e.payload->>'eligibleMinor')::bigint END
      ) AS remaining,
      attempt.intact IS FALSE OR EXISTS(SELECT FROM subscription_events e JOIN subscription_exceptions x ON x.event_id=e.id
        WHERE e.invoice_id=i.id AND x.state<>'resolved' AND NOT EXISTS (
          SELECT FROM subscription_exceptions n WHERE n.event_id=x.event_id AND n.version>x.version)) AS review
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    LEFT JOIN subscription_periods p ON p.invoice_id=i.id
    LEFT JOIN LATERAL (
      SELECT t.route,t.request_ref,r.outcome,r.id AS result,r.journal_id,r.decided_at,r.recorded_at,
        ${validResultLink} AS intact
      FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
      WHERE t.invoice_id=i.id ORDER BY t.number DESC LIMIT 1
    ) attempt ON true
    WHERE (i.maker_id,i.market_id,i.currency)=($1,$2,$3) AND ($4::uuid IS NULL OR i.id=$4)
    ORDER BY i.starts_at DESC`, [...scopeArgs(scope), id?.data ?? null]);
  if (id && !rows.length) throw err.notFound();
  const slices = await allocations(tx, scope, id?.data);
  const byInvoice = new Map<string, typeof slices>();
  for (const slice of slices) {
    const entries = byInvoice.get(slice.invoiceId) ?? [];
    entries.push(slice);
    byInvoice.set(slice.invoiceId, entries);
  }
  const bills: Invoice[] = rows.map(row => {
    const portions = byInvoice.get(row.invoiceId) ?? [];
    const earnings = row.settlementId !== null && row.attemptRoute === 'earnings';
    const allocationMismatch = (earnings && row.remaining === null) || portions.some(p => !p.verified)
      || portions.reduce((n, p) => n + BigInt(p.amountMinor), 0n) !== BigInt(earnings ? row.dueMinor : 0);
    const payoutBatchIds = [...new Set(portions.flatMap(p => p.verified && p.batchId ? [p.batchId] : []))].sort();
    return { ...row, payoutBatchIds, allocationMismatch };
  });
  const spans = await coverage(tx, scope.makerId, now);
  const active = spans?.find(s => s.from <= now.getTime() && now.getTime() < s.to
    && bills.some(b => b.invoiceId === s.evidence.invoice));
  const period = active ? { invoiceId: active.evidence.invoice, kind: active.kind,
    startsAt: new Date(active.from).toISOString(), endsAt: new Date(active.to).toISOString() } : null;
  const plan = !spans ? 'review' : period ? 'premium' : 'basic';
  return { bills, spans, plan, period, slices };
}

export function invoiceView(bill: Invoice, at: Date) {
  const { invoiceId, agreementId, kind, dueMinor, taxMinor, timezone, due, ends, deadline, payoutBatchIds } = bill;
  const route = bill.settlementId ? bill.attemptRoute : null;
  const status = bill.settlementId ? 'paid'
    : kind === 'grant' ? at < due ? 'scheduled' : at < (bill.closed ?? ends) ? 'grant' : 'expired'
    : bill.attemptRoute && !bill.outcome ? 'pending'
    : bill.canceled ? 'canceled'
    : deadline ? at < deadline ? 'grace' : 'expired' : 'failed';
  const remaining = route === 'earnings' && bill.remaining !== null ? Number(bill.remaining) : null;
  return {
    invoiceId, agreementId, kind, status, route, dueMinor, taxMinor, timezone,
    startsAt: due.toISOString(), endsAt: ends.toISOString(), closedAt: bill.closed?.toISOString() ?? null,
    deadlineAt: deadline?.toISOString() ?? null, deadlineLocal: deadline ? localWithOffset(deadline, timezone) : null,
    paidAt: route ? bill.decided!.toISOString() : null, collectedMinor: route ? dueMinor : 0,
    websiteMinor: route === 'website' ? dueMinor : 0, earningsDeductedMinor: route === 'earnings' ? dueMinor : 0,
    remainingAfterDeductionMinor: Number.isSafeInteger(remaining) ? remaining : null,
    payoutBatchIds, review: bill.review || bill.allocationMismatch,
  };
}

// Derive the public timeline from facts, not free text, provider observations or staff notes.
export async function timeline(tx: Tx, scope: PayoutScope, now: Date) {
  const { rows } = await tx.query<{ invoiceId: string | null; at: Date; status: string }>(`
    WITH bills AS (
      SELECT * FROM subscription_invoices WHERE (maker_id,market_id,currency)=($1,$2,$3)
    ), decisions AS (
      SELECT r.* FROM bills i JOIN subscription_attempts t ON t.invoice_id=i.id
        JOIN subscription_results r ON r.attempt_id=t.id WHERE ${resultInScope}
    ), entries AS (
      SELECT id AS "invoiceId", recorded_at AS at,
        CASE kind WHEN 'grant' THEN 'grant_scheduled' ELSE 'invoiced' END AS status FROM bills
      UNION ALL SELECT i.id, r.decided_at, CASE WHEN r.outcome='settled' THEN 'paid' ELSE 'failed' END
        FROM bills i JOIN decisions r ON r.invoice_id=i.id
      UNION ALL SELECT i.id,t.started_at,'pending' FROM bills i JOIN subscription_attempts t ON t.invoice_id=i.id
        WHERE NOT EXISTS (SELECT FROM decisions r WHERE r.attempt_id=t.id)
      UNION ALL SELECT i.id,p.starts_at,'granted' FROM bills i JOIN subscription_periods p ON p.invoice_id=i.id
        WHERE i.kind='grant'
      UNION ALL SELECT i.id,coalesce(p.closed_at,p.ends_at),'period_ended' FROM bills i
        JOIN subscription_periods p ON p.invoice_id=i.id
      UNION ALL SELECT c.invoice_id,c.recorded_at,
        CASE WHEN c.route='cancel' THEN 'renewal_stopped' ELSE 'preference_changed' END
        FROM subscription_consents c JOIN subscription_agreements a ON a.id=c.agreement_id
        WHERE (a.maker_id,a.market_id,a.currency)=($1,$2,$3) AND c.terms ? 'choice'
      UNION ALL SELECT i.id,e.occurred_at,'fallback' FROM bills i JOIN subscription_events e ON e.invoice_id=i.id
        WHERE e.source='subscription.grace' AND e.kind='fallback'
      -- Effective payment stays at decided_at. A later confirmation can
      -- correct the fallback even when both were recorded in the same tick.
      UNION ALL SELECT i.id,e.recorded_at,'correction' FROM bills i
        JOIN decisions r ON r.invoice_id=i.id AND r.outcome='settled'
        JOIN subscription_events e ON e.invoice_id=i.id AND e.agreement_id=i.agreement_id
          AND e.source='subscription.website' AND e.kind='correction' AND e.event_ref='correction:'||r.attempt_id
          AND e.payload->>'resultId'=r.id::text AND e.payload->>'attemptId'=r.attempt_id::text
          AND e.occurred_at=r.decided_at AND e.recorded_at=r.recorded_at
    ) SELECT * FROM entries WHERE at<=$4 ORDER BY at, "invoiceId", status='correction', status`, [...scopeArgs(scope), now]);
  return rows.map(({ invoiceId, at, status }) => ({ invoiceId, at: at.toISOString(), status }));
}
