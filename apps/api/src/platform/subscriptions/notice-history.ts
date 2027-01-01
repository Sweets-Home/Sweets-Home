import type { Tx } from '../../db/pool';
import { uuid } from '../../modules/payments/subscriptions/acceptance';
import type { Clock } from '../clock';
import { err } from '../errors';
import { noticeDetail, type Receipt } from './notice-details';

// Use one statement snapshot, including ownership. A restored database can
// serve this history in a read-only transaction without taking payout locks.
// A delivery key is specific to its topic. It is never an invoice lookup
// supplied by a client or inferred from the maker's most recent invoice.
const history = `
  WITH me AS (
    SELECT m.id AS maker_id,m.market_id,m.person_id,k.currency FROM makers m
    JOIN markets k ON k.id=m.market_id WHERE m.person_id=$1
  ), agreements AS (
    SELECT a.* FROM me JOIN subscription_agreements a
      ON (a.maker_id,a.market_id,a.currency,a.actor_id)=(me.maker_id,me.market_id,me.currency,me.person_id)
    WHERE a.accepted_at<=$2 AND a.recorded_at<=$2
      AND EXISTS (SELECT FROM audit_events v WHERE v.action='subscription_quote.accepted'
        AND v.subject_type='subscription_consent' AND v.subject_id::text=a.terms->>'id'
        AND v.actor_id=a.actor_id AND v.market_id=a.market_id AND v.at=a.accepted_at AND v.after=a.terms)
  ), bills AS (
    SELECT i.*,row_number() OVER (PARTITION BY i.agreement_id ORDER BY i.starts_at) AS month
    FROM agreements a JOIN subscription_invoices i ON i.agreement_id=a.id AND i.terms=a.terms
    WHERE i.recorded_at<=$2
  ), events AS (
    SELECT e.* FROM bills b JOIN subscription_events e ON e.invoice_id=b.id AND e.agreement_id=b.agreement_id
    WHERE e.source IN ('subscription.enroll','subscription.earnings','subscription.website','subscription.grace')
      AND EXISTS (SELECT FROM audit_events v
        WHERE v.subject_type='subscription_invoice' AND v.subject_id=b.id AND v.market_id=b.market_id
          AND v.at=e.recorded_at AND v.after->>'eventId'=e.id::text
          AND v.action=(CASE WHEN e.source='subscription.enroll' THEN 'subscription' ELSE e.source END)||'.'||e.kind)
  ), covered AS (
    SELECT b.*,p.settlement_id,p.closed_at,p.recorded_at AS covered_at
    FROM bills b JOIN subscription_periods p ON p.invoice_id=b.id AND p.maker_id=b.maker_id
    LEFT JOIN subscription_results r ON r.id=p.settlement_id AND r.outcome='settled' AND r.invoice_id=b.id
      AND (r.maker_id,r.market_id,r.currency)=(b.maker_id,b.market_id,b.currency)
    LEFT JOIN subscription_attempts t ON t.id=r.attempt_id AND t.invoice_id=b.id AND t.number=r.number
    WHERE EXISTS (
      SELECT FROM events e WHERE e.invoice_id=b.id
        AND e.recorded_at=p.recorded_at AND (
          (b.kind='grant' AND e.source='subscription.enroll' AND e.kind='granted')
          OR (r.recorded_at=p.recorded_at AND t.id IS NOT NULL AND (
            (t.route='website' AND e.payload->>'resultId'=r.id::text AND e.payload->>'attemptId'=t.id::text AND
              ((e.source='subscription.enroll' AND e.kind='first_settled') OR
               (e.source='subscription.website' AND e.kind='settled')))
            OR (t.route='earnings' AND e.source='subscription.earnings' AND e.kind='settled'
              AND e.payload->>'settlementId'=r.id::text AND e.payload->>'journalId'=r.journal_id::text)
          )))
    )
  ), facts(topic,ref,agreement_id,invoice_id,recorded,local_at,amount,route) AS (
    SELECT 'payment',settlement_id,agreement_id,id,covered_at,NULL::timestamptz,amount_minor,NULL::text
      FROM covered WHERE settlement_id IS NOT NULL
    UNION ALL
    SELECT 'activation',id,agreement_id,id,greatest(covered_at,starts_at),ends_at,NULL,NULL
      FROM covered WHERE kind IN ('first','grant')
    UNION ALL
    SELECT 'next_amount',id,agreement_id,id,greatest(covered_at,starts_at),ends_at,NULL,NULL
      FROM covered WHERE settlement_id IS NOT NULL
    UNION ALL
    SELECT 'expiry',id,agreement_id,id,greatest(covered_at,ends_at),ends_at,NULL,NULL
      FROM covered WHERE settlement_id IS NOT NULL AND closed_at IS NULL
    UNION ALL
    SELECT 'expiry',b.id,b.agreement_id,b.id,greatest(e.recorded_at,e.occurred_at),e.occurred_at,NULL,NULL
      FROM bills b JOIN events e ON e.invoice_id=b.id
      WHERE e.source='subscription.grace' AND (
        (b.kind='renewal' AND e.kind='closed' AND e.payload->>'reason'='expired' AND e.occurred_at=b.deadline_at)
        OR (b.kind='grant' AND e.kind='fallback' AND e.payload->>'reason'='grant_expired'
          AND EXISTS (SELECT FROM covered c WHERE c.id=b.id AND e.occurred_at=coalesce(c.closed_at,c.ends_at))))
    UNION ALL
    SELECT e.payload->>'reason',e.id,b.agreement_id,b.id,greatest(e.recorded_at,b.due_at),b.deadline_at,b.amount_minor,NULL
      FROM bills b JOIN events e ON e.invoice_id=b.id
      WHERE b.kind='renewal' AND e.source='subscription.grace' AND e.kind='reminder'
        AND e.payload->>'reason' IN ('shortfall','website') AND e.occurred_at=b.due_at
    UNION ALL
    SELECT CASE WHEN c.terms#>>'{choice,action}'='cancel' THEN 'cancellation' ELSE 'route' END,
      c.id,a.id,b.id,c.recorded_at,c.effective_at,NULL,c.route
      FROM agreements a JOIN subscription_consents c ON c.agreement_id=a.id AND c.actor_id=a.actor_id
      LEFT JOIN bills b ON b.agreement_id=a.id AND b.id::text=coalesce(c.invoice_id::text,c.terms->>'affectedInvoiceId')
      WHERE c.terms#>>'{choice,action}' IN ('cancel','revoke','future','invoice')
        AND (coalesce(c.invoice_id::text,c.terms->>'affectedInvoiceId') IS NULL OR b.id IS NOT NULL)
        AND c.terms->>'consentId'=c.id::text AND c.terms->>'route'=c.route
        AND c.terms->>'acceptanceId'=a.terms->>'id'
        AND EXISTS (SELECT FROM audit_events v WHERE v.action='subscription_funding.confirmed'
          AND v.subject_type='subscription_consent' AND v.subject_id=c.id AND v.actor_id=a.actor_id
          AND v.market_id=a.market_id AND v.at=c.recorded_at AND v.after=c.terms)
  ), receipts AS (
    SELECT n.id,n.kind,n.delivered_at AS at,a.locale,a.timezone,f.invoice_id AS "invoiceId",
      count(*) OVER (PARTITION BY n.id) AS matches,
      f.local_at AS "localAt",f.amount,f.route,b.month,
      CASE WHEN f.topic='next_amount' THEN a.terms#>'{quote,premium,schedule}' END AS schedule,
      n.payload->'amountMinor' AS "amountMinor",n.payload->'currency' AS "noticeCurrency",
      n.payload->'shortfallMinor' AS "shortfallMinor",n.payload->'dueMinor' AS "dueMinor",
      n.payload->'route' AS "noticeRoute",n.payload->'dueLocal' AS "dueLocal",
      n.payload->'effectiveLocal' AS "effectiveLocal",n.payload->'deadlineLocal' AS "deadlineLocal",
      n.payload->'endsLocal' AS "endsLocal",n.payload->'endedLocal' AS "endedLocal"
    FROM facts f JOIN agreements a ON a.id=f.agreement_id
    LEFT JOIN bills b ON b.id=f.invoice_id
    JOIN notifications n ON n.recipient_id=a.actor_id AND n.channel='in_app'
      AND n.kind='subscription.'||f.topic AND n.event_key=n.kind||':'||f.ref::text
      AND n.payload->>'locale'=a.locale AND n.created_at>=greatest(a.recorded_at,f.recorded)
      AND n.attempted_at=n.delivered_at AND n.created_at<=n.attempted_at AND n.delivered_at<=$2
  )
  SELECT me.maker_id AS "makerId",me.market_id AS "marketId",me.currency,receipts.*
  FROM me LEFT JOIN receipts ON receipts.matches=1 ORDER BY receipts.at DESC,receipts.id DESC`;

export async function makerSubscriptionNotices(tx: Tx, personId: string, clock: Clock) {
  const person = uuid.safeParse(personId);
  if (!person.success) throw err.unauthenticated();
  const now = clock.now();
  const { rows } = await tx.query<Receipt & { makerId: string; marketId: string }>(history, [person.data, now]);
  if (!rows.length) throw err.notFound();
  const { makerId, marketId, currency } = rows[0];
  if (currency !== 'USD') throw err.conflict('unsupported_subscription_currency');
  const notices = rows.flatMap(row => {
    if (!uuid.safeParse(row.id).success || (row.invoiceId && !uuid.safeParse(row.invoiceId).success)) return [];
    const detail = noticeDetail(row);
    if (!detail) return [];
    const { id, invoiceId, locale, timezone } = row;
    return [{ id, invoiceId, locale, timezone, at: row.at.toISOString(), detail }];
  });
  return { owner: { actorId: person.data, makerId, marketId, currency }, asOf: now.toISOString(), notices };
}
