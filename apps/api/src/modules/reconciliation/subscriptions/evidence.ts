import type { Tx } from '../../../db/pool';
import { safeMinor } from '../../ledger/journals';
import { resultInScope, validResultLink } from '../../ledger/subscription-statement/result-link';
import { scopeArgs, type PayoutScope } from '../../ledger/payouts/inputs';

interface Attempt {
  invoiceId: string;
  attemptId: string;
  number: number;
  route: 'website' | 'earnings';
  started: Date;
  consentId: string;
  consentVersion: number | null;
  validConsent: boolean;
  validJournal: boolean;
  validClaim: boolean;
  validResult: boolean;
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
      t.consent_id AS "consentId", c.version AS "consentVersion", r.outcome, r.id AS "resultId",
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
      -- Keep a damaged claim visible by matching its terms here, outside the join.
      ((t.agreement_id,t.amount_minor,t.currency)=(i.agreement_id,i.amount_minor,i.currency)
        AND t.recorded_at=t.started_at AND t.started_at<=$5 AND CASE WHEN t.route='earnings'
        THEN t.request_ref='internal:earnings:'||i.id||':'||t.number
        ELSE EXISTS (SELECT FROM subscription_events e WHERE e.invoice_id=i.id AND e.agreement_id=a.id
          AND e.actor_id=a.actor_id AND e.occurred_at=t.started_at AND e.payload->>'attemptId'=t.id::text
          AND e.payload->>'consentId'=t.consent_id::text AND CASE WHEN i.kind='first'
            THEN e.source='subscription.enroll' AND e.kind='first_claimed' AND t.request_ref='fake:first:'||i.id
            ELSE e.source='subscription.website' AND e.kind='claimed' AND t.request_ref='fake:website:'||t.id
              AND e.payload->>'requestRef'=t.request_ref AND e.payload->>'account'='fake-subscriptions' END)
        END) IS TRUE AS "validClaim",
      ${validResultLink} AS "validResult",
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
      (r.id IS NULL OR (proof.id IS NOT NULL AND proof.consistent AND r.recorded_at BETWEEN r.decided_at AND $5
        AND CASE WHEN r.outcome='failed' THEN r.journal_id IS NULL ELSE
          j.economic_event_key='subscription:'||i.id AND j.posted_at=r.recorded_at
          AND j.kind='subscription_collection' AND j.currency=i.currency AND j.seller_order_id IS NULL
          AND EXISTS (SELECT FROM subscription_periods p WHERE p.invoice_id=i.id AND p.settlement_id=r.id)
          AND CASE WHEN t.route='website' THEN j.provider_ref=r.evidence_ref
            ELSE j.provider_ref IS NULL AND r.evidence_ref=t.request_ref END END)) IS TRUE AS matched
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    JOIN subscription_attempts t ON t.invoice_id=i.id
    LEFT JOIN subscription_consents c ON c.id=t.consent_id AND c.agreement_id=a.id AND c.maker_id=i.maker_id
    LEFT JOIN subscription_results r ON r.attempt_id=t.id LEFT JOIN journals j ON j.id=r.journal_id
    LEFT JOIN LATERAL (
      -- Keep the linked event ID even on disagreement. A contradictory
      -- observation for one attempt must not be counted as a second charge.
      SELECT e.id, (e.source<>'subscription.website' OR e.payload->>'observed'=r.outcome
        OR (r.outcome='failed' AND e.payload->>'observed'='canceled')) AS consistent
      FROM subscription_events e WHERE e.invoice_id=i.id AND e.agreement_id=a.id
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

// An invoice covers a grant, a paid term, or grace followed immediately by
// any paid remainder. Use the same half-open window as the reported periods.
// A failed first claim has no coverage. Settlement stays linked by invoice ID.
export async function totals(tx: Tx, scope: PayoutScope, invoiceId: string,
  periods: { startsAt: string; endsAt: string }[] | null) {
  const { rows: [row] } = await tx.query(`
    WITH lines AS (
      SELECT p.*,j.kind='capture' AS food FROM journals j JOIN postings p ON p.journal_id=j.id
      LEFT JOIN seller_orders o ON o.id=j.seller_order_id
      WHERE j.currency=$3 AND p.currency=$3 AND (
        (j.kind='capture' AND o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3
          AND j.posted_at>=$4 AND j.posted_at<$5)
        OR j.id IN (SELECT r.journal_id FROM subscription_invoices i JOIN subscription_attempts t ON t.invoice_id=i.id
          JOIN subscription_results r ON r.attempt_id=t.id WHERE i.id=$6 AND r.outcome='settled'
            AND (i.maker_id,i.market_id,i.currency)=($1,$2,$3) AND ${resultInScope}))
    )
    SELECT
      -sum(amount_minor) FILTER (WHERE food AND account='liability:maker_payable' AND owner_id=$1) AS food,
      -sum(amount_minor) FILTER (WHERE food AND account='liability:tax_payable') AS food_tax,
      sum(amount_minor) FILTER (WHERE NOT food AND account='liability:maker_payable' AND owner_id=$1) AS earnings,
      sum(amount_minor) FILTER (WHERE NOT food AND account='asset:processor_clearing') AS website,
      -sum(amount_minor) FILTER (WHERE NOT food AND account='liability:tax_payable') AS tax,
      -sum(amount_minor) FILTER (WHERE NOT food AND account='revenue:subscription') AS revenue
    FROM lines`, [...scopeArgs(scope), periods?.[0]?.startsAt, periods?.at(-1)?.endsAt, invoiceId]);
  return {
    foodPayableMinor: periods ? safeMinor(row.food ?? '0') : null,
    foodTaxMinor: periods ? safeMinor(row.food_tax ?? '0') : null,
    earningsDeductedMinor: safeMinor(row.earnings ?? '0'), websiteMinor: safeMinor(row.website ?? '0'),
    subscriptionTaxMinor: safeMinor(row.tax ?? '0'), subscriptionRevenueMinor: safeMinor(row.revenue ?? '0'),
  };
}
