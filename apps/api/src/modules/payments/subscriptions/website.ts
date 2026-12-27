import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Pool, type Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import type { WebsiteGateway, WebsiteRequest } from '../provider';
import { owner, stale, uuid, validKey, type ConsentPolicy, type Owner } from './acceptance';
import { materializeRenewal } from './invoice';
import { observe, requireFake } from './website-evidence';
import { event, invoice, reviewOpen, source, type Bill, type WebsiteReceipt } from './website-records';

const command=z.strictObject({ invoiceId:uuid, consentId:uuid });

async function latest(tx:Tx,bill:Bill,attemptId:string|null=null) {
  const {rows:[last]}=await tx.query<WebsiteReceipt>(`
    SELECT t.id AS "attemptId", t.invoice_id AS "invoiceId",coalesce(r.outcome,'pending') AS status
    FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
    WHERE t.invoice_id=$1 AND ($2::uuid IS NULL OR t.id=$2)
    ORDER BY t.number DESC LIMIT 1`,[bill.invoiceId,attemptId]);
  if (await reviewOpen(tx,bill)) {
    if (!last) throw stale();
    last.status='review';
  }
  return last;
}

// A preference for the next month is independent. The newest immediate decision
// must be an audited, still unused election for this invoice and this attempt.
async function consent(tx:Tx,b:Bill,consentId:string,now:Date) {
  const {rows:[row]}=await tx.query<{number:number;valid:boolean}>(`
    SELECT last.n+1 AS number,c.id=$2 AND c.route='website' AND c.actor_id=$3
      AND c.recorded_at<=$4 AND c.effective_at=c.recorded_at AND c.invoice_id=i.id
      AND c.terms#>>'{choice,action}'='invoice' AND c.terms#>>'{choice,invoiceId}'=i.id::text
      AND c.terms#>>'{choice,agreementId}'=i.agreement_id::text AND c.terms#>>'{choice,route}'=c.route
      AND c.terms->>'route'=c.route AND c.terms->>'consentId'=c.id::text AND c.terms->>'version'=c.version::text
      AND c.terms->>'acceptanceId'=i.terms->>'id' AND c.terms->>'quoteId'=i.terms#>>'{quote,quoteId}'
      AND c.terms->>'agreementVersion'=i.terms->>'agreementVersion'
      AND c.terms->>'expectedAttempt'=last.n::text AND c.terms#>>'{period,totalMinor}'=i.amount_minor::text
      AND c.terms#>>'{period,taxMinor}'=i.tax_minor::text AND c.terms#>>'{period,currency}'=i.currency
      AND EXISTS (SELECT FROM audit_events e WHERE e.subject_type='subscription_consent'
        AND e.subject_id=c.id AND e.action='subscription_funding.confirmed' AND e.actor_id=c.actor_id
        AND e.market_id=i.market_id AND e.at=c.recorded_at AND e.after=c.terms) AS valid
    FROM subscription_invoices i JOIN subscription_consents c ON c.agreement_id=i.agreement_id
    CROSS JOIN LATERAL (SELECT coalesce(max(number),0) AS n FROM subscription_attempts WHERE invoice_id=i.id) last
    WHERE i.id=$1 AND (c.invoice_id=i.id OR c.route='cancel')
    ORDER BY c.version DESC LIMIT 1`,[b.invoiceId,consentId,b.actorId,now]);
  if (!row?.valid) throw stale();
  return row.number;
}

async function prepare(tx:Tx,bill:Bill,consentId:string,clock:Clock,policy:ConsentPolicy) {
  const {invoiceId,agreementId,due,deadline,amountMinor,currency}=bill;
  const last=await latest(tx,bill);
  if (last && last.status!=='failed') return {receipt:last};
  const renewal=await materializeRenewal(tx,agreementId,due,clock,policy);
  if ((renewal.status!=='existing' && renewal.status!=='declined') || renewal.invoiceId!==invoiceId ||
      renewal.amountMinor!==amountMinor || renewal.taxMinor!==bill.taxMinor || !deadline) throw stale();
  const number=await consent(tx,bill,consentId,clock.now());
  const at=clock.now();
  if (at<due || at>=deadline) throw stale();
  const attemptId=randomUUID();
  const request:WebsiteRequest={account:'fake-subscriptions',attemptId,invoiceId,requestRef:'fake:website:'+attemptId,
    amountMinor,currency,startedAt:at.toISOString()};
  await tx.query(`
    INSERT INTO subscription_attempts(id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
    VALUES ($1,$2,$3,$4,'website',$5,$6,$7,$8,$8)`,
    [attemptId,invoiceId,consentId,number,amountMinor,currency,request.requestRef,at]);
  await event(tx,bill,attemptId,'claimed',{consentId,account:request.account,requestRef:request.requestRef},at);
  return {receipt:{attemptId,invoiceId,status:'pending'} as const,request};
}

function owned(who:Owner,bill:Bill) {
  if (bill.kind!=='renewal' || who.makerId!==bill.makerId || who.actorId!==bill.actorId ||
      who.marketId!==bill.marketId || who.currency!==bill.currency) throw err.notFound();
}

/** Only the committing creator calls the provider. No duplicate command, including one
 * submitted under a different key, can dispatch or release a committed claim. */
export async function paySubscriptionWebsite(db:Pool,personId:string,clock:Clock,policy:ConsentPolicy,
  key:string,body:unknown,gateway:WebsiteGateway):Promise<WebsiteReceipt> {
  requireFake(gateway);
  validKey(key);
  const parsed=command.safeParse(body);
  if (!parsed.success) throw err.invalid('invalid_subscription_payment');
  const {invoiceId,consentId}=parsed.data;
  const claim=await withTx(db,async tx=>{
    const who=await owner(tx,personId);
    const bill=await invoice(tx,invoiceId);
    owned(who,bill);
    let request:WebsiteRequest|undefined;
    const result=await runIdempotent(tx,{actorId:who.actorId,verb:source,key,body:{who,...parsed.data},now:clock.now()},
      async()=>{
        const next=await prepare(tx,bill,consentId,clock,policy);
        request=next.request;
        return {statusCode:request?201:200,body:next.receipt};
      });
    const saved=result.body as WebsiteReceipt;
    const receipt=result.replayed ? await latest(tx,bill,saved.attemptId) : saved;
    if (!receipt) throw stale();
    if (request && (!bill.deadline || clock.now()>=bill.deadline || clock.now()<new Date(request.startedAt))) throw stale();
    return {receipt,request,deadline:bill.deadline};
  });
  const {request,receipt,deadline}=claim;
  if (!request || !deadline) return receipt;

  // Recheck decisions that committed during the first commit. The claim remains
  // pending if the dispatch window closed. Only authoritative reconciliation can release it.
  const dispatch=await withTx(db,async tx=>{
    const bill=await invoice(tx,invoiceId);
    owned(await owner(tx,personId),bill);
    const prior=await latest(tx,bill,request.attemptId);
    if (prior?.status!=='pending') return false;
    const newer=await tx.query(`
      SELECT FROM subscription_consents c JOIN subscription_consents chosen ON chosen.id=$1
      WHERE c.agreement_id=chosen.agreement_id AND c.version>chosen.version
        AND (c.route='cancel' OR c.invoice_id=$2)
      UNION ALL SELECT FROM subscription_events WHERE invoice_id=$2 AND source='subscription.grace'
        AND kind IN ('closed','fallback')`,[consentId,invoiceId]);
    return !newer.rowCount;
  });
  let proof:unknown;
  const now=clock.now();
  if (dispatch && now>=new Date(request.startedAt) && now<deadline) {
    try { proof=await gateway.charge({...request}); }
    catch { /* Transport status and raw errors are not payment evidence. */ }
  }
  return observe(db,request.attemptId,clock,proof);
}
