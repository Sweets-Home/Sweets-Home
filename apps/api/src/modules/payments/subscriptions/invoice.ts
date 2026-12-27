import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { recordAudit } from '../../../platform/audit';
import { appendOutbox } from '../../../platform/outbox';
import { billingDue } from '../../markets/subscription-quotes';
import { coverage } from '../../orders/subscription-entitlements/history';
import { owner, uuid, type Acceptance, type ConsentPolicy } from './acceptance';
import { renewalPreference } from './funding';

const review = {status:'review'} as const;
const source = 'subscription.renewal';
const graceMs = 72 * 3600_000;

interface Agreement {
  actorId: string;
  makerId: string;
  marketId: string;
  currency: string;
  kind: 'grant' | 'paid';
  receipt: Acceptance;
}

/** Immutable agreement identity and exact terms originally confirmed by its maker. */
async function agreement(tx: Tx, id: string) {
  return (await tx.query<Agreement>(`
    SELECT a.actor_id AS "actorId", a.maker_id AS "makerId", a.market_id AS "marketId",
           a.currency, a.kind, a.terms AS receipt
    FROM subscription_agreements a
    JOIN audit_events e ON e.subject_type='subscription_consent' AND e.action='subscription_quote.accepted'
      AND e.subject_id::text=a.terms->>'id' AND e.market_id=a.market_id AND e.actor_id=a.actor_id
      AND e.after=a.terms AND e.at=a.accepted_at
    WHERE a.id=$1 AND a.offer_id::text=a.terms#>>'{quote,premium,offerId}'
      AND a.kind=a.terms#>>'{quote,premium,kind}' AND a.locale=a.terms#>>'{quote,locale}'
      AND a.timezone=a.terms#>>'{quote,premium,anchor,timezone}'
      AND to_char(a.anchor_local,'YYYY-MM-DD"T"HH24:MI:SS.MS')=a.terms#>>'{quote,premium,anchor,anchorLocal}'
      AND date_trunc('milliseconds',a.anchor_local)=a.anchor_local`,[id])).rows[0];
}

async function election(tx: Tx, id: string, due: Date, receipt: Acceptance) {
  const pref = await renewalPreference(tx,id,due);
  if (!pref) {
    const stopped = await tx.query(`SELECT FROM subscription_consents WHERE agreement_id=$1
      AND invoice_id IS NULL AND route='cancel' AND recorded_at<$2 AND effective_at<=$2`,[id,due]);
    return stopped.rowCount ? {status:'canceled'} as const : {status:'no_choice'} as const;
  }
  // Only a confirmed recurring choice can carry forward. One-invoice consent is never reused.
  const proof = await tx.query(`
    SELECT FROM subscription_consents c
    JOIN audit_events e ON e.subject_type='subscription_consent' AND e.subject_id=c.id
      AND e.action='subscription_funding.confirmed' AND e.actor_id=c.actor_id AND e.market_id=$2
      AND e.at=c.recorded_at AND e.after=c.terms
    WHERE c.id=$1 AND c.terms->>'acceptanceId'=$3 AND c.terms->>'agreementVersion'=$4
      AND c.terms->>'quoteId'=$5 AND c.terms->>'route'=c.route
      AND c.terms#>>'{choice,action}'='future' AND c.terms#>>'{choice,route}'=c.route
      AND c.terms#>>'{choice,agreementId}'=c.agreement_id::text
      AND c.terms->>'consentId'=c.id::text AND c.terms->>'version'=c.version::text
      AND c.recorded_at<c.effective_at AND c.terms->>'effectiveAt'=
        to_char(c.effective_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
    [pref.id,receipt.quote.marketId,receipt.id,receipt.agreementVersion,receipt.quote.quoteId]);
  return proof.rowCount ? {status:'authorized',consentId:pref.id,consentVersion:pref.version,route:pref.route} as const : review;
}

interface Existing {
  id: string;
  payload: unknown;
  outcome: 'failed' | 'settled' | null;
  attempted: boolean;
  covered: boolean;
  closed: boolean;
}

async function existing(tx: Tx, makerId: string, due: Date) {
  return (await tx.query<Existing>(`
    SELECT i.id,e.payload,last.outcome,last.id IS NOT NULL AS attempted,
      p.settlement_id IS NOT NULL AS covered,p.closed_at IS NOT NULL AS closed
    FROM subscription_invoices i
    LEFT JOIN subscription_events e ON e.invoice_id=i.id AND e.agreement_id=i.agreement_id
      AND e.source=$3 AND e.kind='renewal_issued' AND e.event_ref='issued:'||i.id::text
      AND e.occurred_at=i.due_at AND e.recorded_at=i.recorded_at
    LEFT JOIN subscription_periods p ON p.invoice_id=i.id
    LEFT JOIN LATERAL (
      SELECT t.id,r.outcome FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
      WHERE t.invoice_id=i.id ORDER BY t.number DESC LIMIT 1
    ) last ON true
    WHERE i.maker_id=$1 AND i.starts_at=$2`,[makerId,due,source])).rows[0];
}

/** Internal worker entry only. The due instant identifies the expected period, never a price
 * or a new anchor. No payment, access grant, payout trigger or caller-provided maker decision. */
export async function materializeRenewal(tx: Tx, agreementId: string, expectedDue: Date, clock: Clock,
  policy: ConsentPolicy) {
  const identity = uuid.safeParse(agreementId);
  if (!identity.success || !Number.isFinite(expectedDue?.getTime())) return review;
  const id = identity.data;
  const due = new Date(expectedDue);
  const a = await agreement(tx,id);
  if (!a) return review;
  const who = await owner(tx,a.actorId); // Acquires the shared maker payout lock before reading evolving state.
  const { receipt } = a;
  const { quote } = receipt;
  const premium = quote.premium;
  if (!premium || a.makerId!==who.makerId || a.marketId!==who.marketId || a.currency!==who.currency ||
      quote.makerId!==who.makerId || quote.marketId!==who.marketId || quote.currency!==who.currency ||
      receipt.actorId!==who.actorId) return review;
  if (a.kind==='grant') {
    return clock.now() < new Date(premium.coverage.endsAt) ? {status:'grant'} as const : {status:'grant_expired'} as const;
  }
  if (receipt.route!=='website' || receipt.agreementVersion!==policy.agreementVersion ||
      !isDeepStrictEqual(quote.policy,policy.quote)) return review;
  if (clock.now()<due) return {status:'early'} as const;

  // Validate the contiguous paid history and its original prices with the same evidence as Plan 05.
  const spans = await coverage(tx,who.makerId,clock.now());
  if (!spans) return review;
  const { rows: [prior] } = await tx.query<{id:string;closed:boolean;month:number}>(`
    SELECT i.id,p.closed_at IS NOT NULL AS closed,
      (SELECT count(*) FROM subscription_invoices WHERE agreement_id=$1 AND starts_at<$2) AS month
    FROM subscription_invoices i JOIN subscription_periods p ON p.invoice_id=i.id
    WHERE i.agreement_id=$1 AND i.ends_at=$2 AND p.settlement_id IS NOT NULL FOR SHARE OF p`,[id,due]);
  if (!prior) return {status:'unpaid'} as const;
  if (prior.closed) return {status:'closed'} as const;
  if (!spans.some(s=>s.kind==='paid' && s.evidence.invoice===prior.id && s.to===due.getTime()) ||
      billingDue(premium.anchor,prior.month).getTime()!==due.getTime()) return review;
  const electionAtDue = await election(tx,id,due,receipt);
  if (electionAtDue.status!=='authorized') return electionAtDue;
  const {consentId,consentVersion,route} = electionAtDue;
  const ends = billingDue(premium.anchor,prior.month+1);
  const price = premium.schedule[Math.min(prior.month,premium.schedule.length-1)];
  const deadline = new Date(due.getTime()+graceMs);
  const terms = {
    agreementId:id, acceptanceId:receipt.id, consentId, consentVersion, route, month:prior.month,
    amountMinor:price.totalMinor, taxMinor:price.taxMinor, currency:who.currency,
    dueAt:due.toISOString(), deadlineAt:deadline.toISOString(), endsAt:ends.toISOString(),
  };
  const found = await existing(tx,who.makerId,due);
  if (found && !isDeepStrictEqual(found.payload,terms)) return review;
  if (found?.closed) return {status:'closed'} as const;
  if (found?.covered) return {status:'settled',invoiceId:found.id,...terms} as const;
  if (found?.attempted && !found.outcome) return {status:'pending',invoiceId:found.id,...terms} as const;
  const stopped = await tx.query(`SELECT FROM subscription_consents WHERE agreement_id=$1 AND invoice_id IS NULL
    AND route='cancel' AND terms#>>'{choice,action}'='cancel' AND recorded_at>=$2 AND recorded_at<$3`,[id,due,deadline]);
  if (stopped.rowCount) return {status:'canceled'} as const;
  // A delayed worker may carry a clock sampled before another worker closed grace.
  // The durable end fences all routes, including direct earnings retries. A pending
  // or already settled claim above still retains its own evidence for reconciliation.
  if (found && (await tx.query(`SELECT FROM subscription_events
      WHERE invoice_id=$1 AND source='subscription.grace' AND kind IN ('closed','fallback')`,
      [found.id])).rowCount) return {status:'expired'} as const;
  const now = clock.now();
  if (now>=deadline) return {status:'expired'} as const;
  if (now<due) return {status:'early'} as const;
  if (found) return {status:found.outcome==='failed' ? 'declined' : 'existing',invoiceId:found.id,...terms} as const;

  // A missed run leaves a window for a fresh enrollment to commit first. Check the entire
  // would-be month (including scheduled grants), not just the 72 hours when payment is due.
  // A definitive failure carries no coverage, but a pending first claim can still settle.
  if (spans.some(s=>s.from<ends.getTime() && s.to>due.getTime())) return review;
  const competing = await tx.query(`
    SELECT FROM subscription_invoices i
    LEFT JOIN LATERAL (
      SELECT t.id,r.outcome FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
      WHERE t.invoice_id=i.id ORDER BY t.number DESC LIMIT 1
    ) last ON true
    WHERE i.maker_id=$1 AND i.agreement_id<>$2 AND last.outcome IS NULL
      AND (i.kind='first' OR last.id IS NOT NULL) LIMIT 1`,[who.makerId,id]);
  if (competing.rowCount) return review;

  await tx.query('SAVEPOINT issue_renewal');
  const {rows:[bill]} = await tx.query<{id:string}>(`
    INSERT INTO subscription_invoices
      (agreement_id,maker_id,market_id,currency,kind,amount_minor,tax_minor,terms,starts_at,ends_at,due_at,recorded_at)
    VALUES ($1,$2,$3,$4,'renewal',$5,$6,$7,$8,$9,$8,$10) RETURNING id`,
    [id,who.makerId,who.marketId,who.currency,price.totalMinor,price.taxMinor,receipt,due,ends,now]);
  const invoiceId = bill.id;
  await tx.query(`
    INSERT INTO subscription_events
      (source,event_ref,agreement_id,invoice_id,kind,payload,occurred_at,recorded_at)
    VALUES ($1,$2,$3,$4,'renewal_issued',$5,$6,$7)`,
    [source,'issued:'+invoiceId,id,invoiceId,terms,due,now]);
  const action = 'subscription.renewal_issued';
  await recordAudit(tx,{actorId:null,action,subjectType:'subscription_invoice',subjectId:invoiceId,
    marketId:who.marketId,after:terms,at:now});
  await appendOutbox(tx,{eventType:action,aggregateType:'subscription_invoice',aggregateId:invoiceId,
    aggregateVersion:1,marketId:who.marketId,payload:{invoiceId,agreementId:id},occurredAt:now});
  // A worker blocked writing any of these records cannot create a debt after grace has closed.
  const complete = clock.now();
  if (complete>=deadline || complete<now) {
    await tx.query('ROLLBACK TO SAVEPOINT issue_renewal');
    await tx.query('RELEASE SAVEPOINT issue_renewal');
    return complete>=deadline ? {status:'expired'} as const : review;
  }
  await tx.query('RELEASE SAVEPOINT issue_renewal');
  return {status:'issued',invoiceId,...terms} as const;
}
