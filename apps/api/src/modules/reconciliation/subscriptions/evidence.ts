import type { Tx } from '../../../db/pool';
import { safeMinor } from '../../ledger/journals';
import { scopeArgs, type PayoutScope } from '../../ledger/payouts/inputs';
import type { Invoice } from '../../ledger/subscription-statement/records';

interface Attempt {
  invoiceId: string;
  attemptId: string;
  number: number;
  route: 'website' | 'earnings';
  started: Date;
  consentId: string;
  consentVersion: number;
  validConsent: boolean;
  validJournal: boolean;
  validClaim: boolean;
  expires: Date | null;
  outcome: 'settled' | 'failed' | null;
  resultId: string | null;
  decided: Date | null;
  journalId: string | null;
  evidenceId: string | null;
  matched: boolean;
}

// Reconcile each historical attempt at its own decision time. In particular a
// website preference for future invoices is never a payment authorization.
// A later withdrawal or method change cannot invalidate an earlier receipt.
export async function attempts(tx: Tx, scope: PayoutScope, at: Date, invoiceId?: string) {
  return (await tx.query<Attempt>(`
    SELECT i.id AS "invoiceId", t.id AS "attemptId", t.number, t.route, t.started_at AS started,
      c.id AS "consentId", c.version AS "consentVersion", r.outcome, r.id AS "resultId",
      r.decided_at AS decided, r.journal_id AS "journalId", proof.id AS "evidenceId",
      coalesce(i.deadline_at, (i.terms#>>'{quote,expiresAt}')::timestamptz) AS expires,
      (c.actor_id=a.actor_id AND c.recorded_at<=t.started_at AND c.effective_at<=t.started_at
       AND c.route=t.route AND a.terms=i.terms
       AND CASE WHEN i.kind='first' THEN c.invoice_id=i.id AND c.terms=i.terms
         AND c.terms->>'route'='website' AND t.number=1
       ELSE c.terms->>'consentId'=c.id::text AND c.terms->>'version'=c.version::text
         AND c.terms->>'route'=c.route AND c.terms#>>'{choice,route}'=c.route
         AND c.terms#>>'{choice,agreementId}'=a.id::text AND c.terms->>'acceptanceId'=a.terms->>'id'
         AND c.terms->>'quoteId'=a.terms#>>'{quote,quoteId}'
         AND c.terms->>'agreementVersion'=a.terms->>'agreementVersion'
         AND EXISTS (SELECT FROM audit_events av WHERE av.subject_id=c.id AND av.subject_type='subscription_consent'
           AND av.action='subscription_funding.confirmed' AND av.after=c.terms AND av.actor_id=a.actor_id
           AND av.market_id=i.market_id AND av.at=c.recorded_at)
         AND NOT EXISTS (SELECT FROM subscription_consents n WHERE n.agreement_id=a.id
           AND n.version>c.version AND n.recorded_at<t.started_at
           AND (n.route='cancel' OR n.invoice_id=i.id OR (n.invoice_id IS NULL AND n.recorded_at<i.due_at
             AND n.effective_at<=i.due_at AND c.invoice_id IS NULL)))
         AND CASE WHEN c.invoice_id IS NULL THEN c.route='earnings' AND t.number=1
           AND c.terms#>>'{choice,action}'='future' AND c.recorded_at<i.due_at AND c.effective_at<=i.due_at
           AND EXISTS (SELECT FROM subscription_events e WHERE e.invoice_id=i.id AND e.agreement_id=a.id
             AND e.source='subscription.renewal' AND e.kind='renewal_issued' AND e.payload->>'consentId'=c.id::text
             AND e.payload->>'consentVersion'=c.version::text AND e.payload->>'route'=c.route)
         ELSE c.invoice_id=i.id AND c.terms#>>'{choice,action}'='invoice'
           AND c.terms#>>'{choice,invoiceId}'=i.id::text AND c.terms->>'expectedAttempt'=(t.number-1)::text
           AND c.terms#>>'{period,totalMinor}'=i.amount_minor::text AND c.terms#>>'{period,currency}'=i.currency
           AND c.terms#>>'{period,taxMinor}'=i.tax_minor::text END END) IS TRUE AS "validConsent",
      (t.recorded_at=t.started_at AND t.started_at<=$5 AND CASE WHEN t.route='earnings'
        THEN t.request_ref='internal:earnings:'||i.id||':'||t.number
        ELSE EXISTS (SELECT FROM subscription_events e WHERE e.invoice_id=i.id AND e.agreement_id=a.id
          AND e.actor_id=a.actor_id AND e.occurred_at=t.started_at AND e.payload->>'attemptId'=t.id::text
          AND e.payload->>'consentId'=c.id::text AND CASE WHEN i.kind='first'
            THEN e.source='subscription.enroll' AND e.kind='first_claimed' AND t.request_ref='fake:first:'||i.id
            ELSE e.source='subscription.website' AND e.kind='claimed' AND t.request_ref='fake:website:'||t.id
              AND e.payload->>'requestRef'=t.request_ref AND e.payload->>'account'='fake-subscriptions' END)
        END) AS "validClaim",
      (r.outcome IS DISTINCT FROM 'settled' OR EXISTS (
        SELECT FROM postings p WHERE p.journal_id=j.id AND p.currency=i.currency
        HAVING count(*)=j.posting_count AND sum(p.amount_minor)=0
          AND sum(p.amount_minor) FILTER (WHERE p.amount_minor>0)=i.amount_minor
          AND coalesce(-sum(p.amount_minor) FILTER (WHERE p.account='liability:tax_payable'),0)=i.tax_minor
          AND coalesce(-sum(p.amount_minor) FILTER (WHERE p.account='revenue:subscription'),0)=i.amount_minor-i.tax_minor
          AND bool_and(CASE WHEN p.amount_minor<0 THEN p.owner_id IS NULL
              AND p.account IN ('liability:tax_payable','revenue:subscription')
            WHEN t.route='website' THEN p.account='asset:processor_clearing' AND p.owner_id IS NULL
            ELSE p.account='liability:maker_payable' AND p.owner_id IS NOT DISTINCT FROM i.maker_id END)
      )) AS "validJournal",
      (r.id IS NULL OR (proof.id IS NOT NULL AND r.recorded_at BETWEEN r.decided_at AND $5
        AND CASE WHEN r.outcome='failed' THEN r.journal_id IS NULL ELSE
          j.economic_event_key='subscription:'||i.id AND j.posted_at=r.recorded_at
          AND j.kind='subscription_collection' AND j.currency=i.currency AND j.seller_order_id IS NULL
          AND EXISTS (SELECT FROM subscription_periods p WHERE p.invoice_id=i.id AND p.settlement_id=r.id)
          AND CASE WHEN t.route='website' THEN j.provider_ref=r.evidence_ref
            ELSE j.provider_ref IS NULL AND r.evidence_ref=t.request_ref END END)) IS TRUE AS matched
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    JOIN subscription_attempts t ON t.invoice_id=i.id JOIN subscription_consents c ON c.id=t.consent_id
    LEFT JOIN subscription_results r ON r.attempt_id=t.id LEFT JOIN journals j ON j.id=r.journal_id
    LEFT JOIN LATERAL (
      SELECT e.id FROM subscription_events e WHERE e.invoice_id=i.id AND e.agreement_id=a.id
        AND e.recorded_at=r.recorded_at AND (
          (t.route='earnings' AND e.source='subscription.earnings' AND e.kind='settled'
            AND e.event_ref=t.request_ref AND e.occurred_at=r.decided_at
            AND e.payload->>'settlementId'=r.id::text AND e.payload->>'journalId'=r.journal_id::text)
          OR (t.route='website' AND e.actor_id=a.actor_id AND e.payload->>'resultId'=r.id::text
            AND e.payload->>'attemptId'=t.id::text AND (
              (i.kind='first' AND e.source='subscription.enroll' AND e.kind='first_'||r.outcome
                AND e.event_ref=e.kind||':'||i.id)
              OR (e.source='subscription.website' AND e.kind=r.outcome AND e.occurred_at=r.decided_at
                AND e.event_ref=e.kind||':'||t.id))))
      ORDER BY e.id LIMIT 1
    ) proof ON true
    WHERE (i.maker_id,i.market_id,i.currency)=($1,$2,$3) AND ($4::uuid IS NULL OR i.id=$4)
    ORDER BY i.id,t.number`, [...scopeArgs(scope), invoiceId, at])).rows;
}

interface Allocation {
  invoiceId: string;
  allocationId: string;
  payableId: string;
  orderId: string;
  amountMinor: number;
  offsetMinor: number;
  batchId: string | null;
  payoutMinor: number | null;
  verified: boolean;
}

export async function allocations(tx: Tx, scope: PayoutScope, invoiceId?: string) {
  return (await tx.query<Allocation>(`
    SELECT r.invoice_id AS "invoiceId", x.id AS "allocationId", x.payable_id AS "payableId", p.seller_order_id AS "orderId",
      x.amount_minor AS "amountMinor", x.offset_minor AS "offsetMinor",
      b.id AS "batchId", CASE WHEN b.id IS NOT NULL THEN item.amount_minor END AS "payoutMinor",
      (r.outcome='settled' AND t.route='earnings' AND x.recorded_at=r.decided_at
        AND e.payload->>'journalId'=r.journal_id::text AND e.recorded_at=r.recorded_at
        AND EXISTS (SELECT FROM payout_signals s WHERE s.payable_id=p.id AND s.kind='available'
          AND (s.maker_id,s.market_id,s.currency)=($1,$2,$3) AND s.observed_at<=r.decided_at
          AND e.payload->'portions' @> jsonb_build_array(jsonb_build_object(
            'payableId',p.id,'offsetMinor',x.offset_minor,'amountMinor',x.amount_minor,'availabilityRef',s.reference)))
        AND h.observed_at=x.recorded_at AND h.review_at IS NULL
        AND NOT EXISTS (SELECT FROM payout_signals rel WHERE rel.hold_ref=h.reference)
        AND h.reason='subscription:'||r.invoice_id AND h.payable_id=p.id
        AND (h.maker_id,h.market_id,h.currency)=($1,$2,$3)
        AND (item.batch_id IS NULL OR (b.id IS NOT NULL AND x.id=ANY(item.subscription_allocation_ids)
          AND item.amount_minor=p.amount_minor-(SELECT sum(y.amount_minor)
            FROM subscription_allocations y WHERE y.payable_id=p.id)))) IS TRUE AS verified
    FROM subscription_allocations x JOIN subscription_results r ON r.id=x.settlement_id
    JOIN subscription_attempts t ON t.id=r.attempt_id JOIN payables p ON p.id=x.payable_id
    LEFT JOIN subscription_events e ON e.event_ref=t.request_ref AND e.source='subscription.earnings'
      AND e.invoice_id=r.invoice_id AND e.payload->>'settlementId'=r.id::text AND e.kind='settled'
    LEFT JOIN payout_signals h ON h.reference='subscription-allocation:'||x.id AND h.kind='hold'
    LEFT JOIN payout_items item ON item.payable_id=x.payable_id
    LEFT JOIN payout_batches b ON b.id=item.batch_id AND (b.maker_id,b.market_id,b.currency)=($1,$2,$3)
    WHERE (x.maker_id,x.market_id,x.currency)=($1,$2,$3) AND (r.maker_id,r.market_id,r.currency)=($1,$2,$3)
      AND (p.maker_id,p.currency)=($1,$3) AND ($4::uuid IS NULL OR r.invoice_id=$4)
    ORDER BY p.eligible_at,p.id,x.offset_minor`, [...scopeArgs(scope), invoiceId])).rows;
}

// Sum sealed postings independently of the invoice and allocations. Food
// capture totals describe sales posted during the half-open invoice window,
// not the older released sales which may have funded this renewal.
export async function totals(tx: Tx, scope: PayoutScope, invoice: Invoice) {
  const { rows: [row] } = await tx.query(`
    WITH lines AS (
      SELECT p.*,j.kind='capture' AS food FROM journals j JOIN postings p ON p.journal_id=j.id
      LEFT JOIN seller_orders o ON o.id=j.seller_order_id
      WHERE j.currency=$3 AND p.currency=$3 AND (
        (j.kind='capture' AND o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3
          AND j.posted_at>=$4 AND j.posted_at<$5)
        OR j.id=(SELECT journal_id FROM subscription_results WHERE invoice_id=$6 AND outcome='settled'
          AND (maker_id,market_id,currency)=($1,$2,$3)))
    )
    SELECT
      -sum(amount_minor) FILTER (WHERE food AND account='liability:maker_payable' AND owner_id=$1) AS food,
      -sum(amount_minor) FILTER (WHERE food AND account='liability:tax_payable') AS food_tax,
      sum(amount_minor) FILTER (WHERE NOT food AND account='liability:maker_payable' AND owner_id=$1) AS earnings,
      sum(amount_minor) FILTER (WHERE NOT food AND account='asset:processor_clearing') AS website,
      -sum(amount_minor) FILTER (WHERE NOT food AND account='liability:tax_payable') AS tax,
      -sum(amount_minor) FILTER (WHERE NOT food AND account='revenue:subscription') AS revenue
    FROM lines`, [...scopeArgs(scope), invoice.due, invoice.ends, invoice.invoiceId]);
  return {
    foodPayableMinor: safeMinor(row.food ?? '0'), foodTaxMinor: safeMinor(row.food_tax ?? '0'),
    earningsDeductedMinor: safeMinor(row.earnings ?? '0'), websiteMinor: safeMinor(row.website ?? '0'),
    subscriptionTaxMinor: safeMinor(row.tax ?? '0'), subscriptionRevenueMinor: safeMinor(row.revenue ?? '0'),
  };
}
