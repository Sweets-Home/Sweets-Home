import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { localWithOffset, type BillingAnchor } from '../../markets/subscription-quotes/calendar';
import { coverage } from '../../orders/subscription-entitlements/history';
import { uuid } from '../../payments/subscriptions/acceptance';
import { scopeArgs, type PayoutScope } from '../payouts/inputs';

type Route = 'earnings' | 'website';
export interface Invoice {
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
  payoutBatchIds: string[];
  review: boolean;
}

// Caller owns the maker payout lock. Never infer settlement from a claimed
// amount, invoice state, browser callback, or an unlinked success event.
export async function history(tx: Tx, scope: PayoutScope, now: Date, invoiceId?: string) {
  const id = invoiceId === undefined ? null : uuid.safeParse(invoiceId);
  if (id && !id.success) throw err.notFound();
  const { rows: bills } = await tx.query<Invoice>(`
    SELECT i.id AS "invoiceId", i.agreement_id AS "agreementId", i.kind, a.timezone,
      i.due_at AS due, i.deadline_at AS deadline, i.ends_at AS ends, p.closed_at AS closed,
      i.amount_minor AS "dueMinor", i.tax_minor AS "taxMinor", p.id AS "periodId",
      attempt.route AS "attemptRoute", attempt.outcome, attempt.decided_at AS decided,
      CASE WHEN attempt.outcome='settled' THEN attempt.result END AS "settlementId",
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
          AND CASE WHEN (e.payload->>'remainingMinor') ~ '^[0-9]{1,16}$'
              AND (e.payload->>'eligibleMinor') ~ '^[0-9]{1,16}$'
            THEN (e.payload->>'remainingMinor')::bigint+i.amount_minor=(e.payload->>'eligibleMinor')::bigint END
      ) AS remaining,
      ARRAY(SELECT DISTINCT b.id FROM subscription_allocations x JOIN payout_items item
          ON item.payable_id=x.payable_id AND x.id=ANY(item.subscription_allocation_ids)
        JOIN payout_batches b ON b.id=item.batch_id AND (b.maker_id,b.market_id,b.currency)=($1,$2,$3)
        WHERE x.settlement_id=attempt.result ORDER BY b.id) AS "payoutBatchIds",
      EXISTS(SELECT FROM subscription_events e JOIN subscription_exceptions x ON x.event_id=e.id
        WHERE e.invoice_id=i.id AND x.state<>'resolved' AND NOT EXISTS (
          SELECT FROM subscription_exceptions n WHERE n.event_id=x.event_id AND n.version>x.version)) AS review
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    LEFT JOIN subscription_periods p ON p.invoice_id=i.id
    LEFT JOIN LATERAL (
      SELECT t.route,t.request_ref,r.outcome,r.id AS result,r.journal_id,r.decided_at
      FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
      WHERE t.invoice_id=i.id ORDER BY t.number DESC LIMIT 1
    ) attempt ON true
    WHERE (i.maker_id,i.market_id,i.currency)=($1,$2,$3) AND ($4::uuid IS NULL OR i.id=$4)
    ORDER BY i.starts_at DESC`, [...scopeArgs(scope), id?.data ?? null]);
  if (id && !bills.length) throw err.notFound();
  const spans = await coverage(tx, scope.makerId, now);
  const active = spans?.find(s => s.from <= now.getTime() && now.getTime() < s.to
    && bills.some(b => b.invoiceId === s.evidence.invoice));
  const period = active ? { invoiceId: active.evidence.invoice, kind: active.kind,
    startsAt: new Date(active.from).toISOString(), endsAt: new Date(active.to).toISOString() } : null;
  const plan = !spans ? 'review' : period ? 'premium' : 'basic';
  return { bills, spans, plan, period };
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
    payoutBatchIds, review: bill.review || (route === 'earnings' && !Number.isSafeInteger(remaining)),
  };
}

// Derive the public timeline from facts, not free text, provider observations or staff notes.
export async function timeline(tx: Tx, scope: PayoutScope, now: Date) {
  const { rows } = await tx.query<{ invoiceId: string | null; at: Date; status: string }>(`
    WITH bills AS (
      SELECT * FROM subscription_invoices WHERE (maker_id,market_id,currency)=($1,$2,$3)
    ), entries AS (
      SELECT id AS "invoiceId", recorded_at AS at,
        CASE kind WHEN 'grant' THEN 'grant_scheduled' ELSE 'invoiced' END AS status FROM bills
      UNION ALL SELECT i.id, r.decided_at, CASE WHEN r.outcome='settled' THEN 'paid' ELSE 'failed' END
        FROM bills i JOIN subscription_results r ON r.invoice_id=i.id
      UNION ALL SELECT i.id,t.started_at,'pending' FROM bills i JOIN subscription_attempts t ON t.invoice_id=i.id
        WHERE NOT EXISTS (SELECT FROM subscription_results r WHERE r.attempt_id=t.id)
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
    ) SELECT * FROM entries WHERE at<=$4 ORDER BY at, "invoiceId", status`, [...scopeArgs(scope), now]);
  return rows.map(({ invoiceId, at, status }) => ({ invoiceId, at: at.toISOString(), status }));
}
