import { randomUUID } from 'node:crypto';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { recordAudit } from '../../../platform/audit';
import { appendOutbox } from '../../../platform/outbox';
import { ACCOUNTS, postJournal } from '../../ledger/journals';
import { lockPayoutScope, recordPayoutSignal, type PayoutScope } from '../../ledger/payouts/inputs';
import { fence, subscriptionEarnings, type Portion } from '../../ledger/payouts/subscription-earnings';
import { stale, uuid, type ConsentPolicy } from './acceptance';
import { materializeRenewal } from './invoice';

interface Invoice extends PayoutScope {
  actorId:string;
  agreementId:string;
  due:Date;
  deadline:Date;
  amount:number;
  tax:number;
}
interface Settlement {
  status:'settled';
  invoiceId:string;
  settlementId:string;
  journalId:string;
  eligibleMinor:number;
  shortfallMinor:number;
  remainingMinor:number;
  deadlineAt:string;
  portions:Portion[];
}
const source='subscription.earnings';

async function event(tx:Tx, bill:Invoice, invoiceId:string, kind:string, ref:string, payload:object, at:Date) {
  const {rows:[saved]}=await tx.query<{id:string}>(`
    INSERT INTO subscription_events(source,event_ref,invoice_id,agreement_id,kind,payload,occurred_at,recorded_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING id`,[source,ref,invoiceId,bill.agreementId,kind,payload,at]);
  const action=source+'.'+kind;
  await recordAudit(tx,{actorId:null,action,subjectType:'subscription_invoice',subjectId:invoiceId,
    marketId:bill.marketId,after:{eventId:saved.id,...payload},at});
  await appendOutbox(tx,{eventType:action,aggregateType:'subscription_event',aggregateId:saved.id,
    aggregateVersion:1,marketId:bill.marketId,payload:{invoiceId},occurredAt:at});
  return saved.id;
}

async function authority(tx:Tx, invoiceId:string, bill:Invoice, dueConsent:string, at:Date) {
  // A grace-period switch for future months does not replace the due election. A live
  // revocation does, and a single-invoice authority cannot be spent on any other claim.
  const {rows:[c]}=await tx.query<{id:string;ok:boolean;number:number}>(`
    SELECT c.id,
      c.route='earnings' AND c.actor_id=$4 AND c.recorded_at<=$5 AND c.effective_at<=$5
      AND c.terms->>'consentId'=c.id::text AND c.terms->>'version'=c.version::text
      AND c.terms->>'acceptanceId'=i.terms->>'id' AND c.terms->>'quoteId'=i.terms#>>'{quote,quoteId}'
      AND c.terms->>'agreementVersion'=i.terms->>'agreementVersion'
      AND c.terms->>'route'=c.route AND c.terms#>>'{choice,route}'=c.route
      AND c.terms#>>'{choice,agreementId}'=c.agreement_id::text
      AND EXISTS (SELECT FROM audit_events e WHERE e.subject_type='subscription_consent'
        AND e.subject_id=c.id AND e.action='subscription_funding.confirmed' AND e.actor_id=c.actor_id
        AND e.market_id=i.market_id AND e.at=c.recorded_at AND e.after=c.terms)
      AND ((c.id=$3 AND last.n=0) OR (c.invoice_id=i.id AND c.terms#>>'{choice,action}'='invoice'
        AND c.terms#>>'{choice,invoiceId}'=i.id::text AND c.terms->>'expectedAttempt'=last.n::text
        AND c.terms#>>'{period,totalMinor}'=i.amount_minor::text AND c.terms#>>'{period,currency}'=i.currency))
      AS ok, last.n+1 AS number
    FROM subscription_invoices i JOIN subscription_consents c ON c.agreement_id=i.agreement_id
    CROSS JOIN LATERAL (SELECT coalesce(max(number),0) AS n FROM subscription_attempts WHERE invoice_id=i.id) last
    WHERE i.id=$1 AND i.agreement_id=$2 AND (c.id=$3 OR c.invoice_id=i.id OR c.route='cancel')
    ORDER BY c.version DESC LIMIT 1`,[invoiceId,bill.agreementId,dueConsent,bill.actorId,at]);
  return c?.ok ? c : null;
}

async function allocate(tx:Tx,invoiceId:string,bill:Invoice,settlementId:string,available:Portion[],at:Date) {
  const portions:Portion[]=[];
  let need=bill.amount;
  for (const item of available) {
    if (!need) break;
    const amountMinor=Math.min(need,item.amountMinor);
    const {rows:[slice]}=await tx.query<{id:string}>(`
      INSERT INTO subscription_allocations(settlement_id,maker_id,market_id,currency,payable_id,offset_minor,amount_minor,recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [settlementId,bill.makerId,bill.marketId,bill.currency,item.payableId,item.offsetMinor,amountMinor,at]);
    // A legacy worker must never take a whole payable containing a settled slice. P06-12
    // can release residual value only after reconciling the exact slice and this fence.
    await recordPayoutSignal(tx,bill,{kind:'hold',payableId:item.payableId,reference:fence(slice.id),
      reason:'subscription:'+invoiceId,observedAt:at});
    portions.push({...item,amountMinor});
    need-=amountMinor;
  }
  if (need) throw stale();
  return portions;
}

/** Internal fake-provider rehearsal. No external funds movement or live worker registration.
 * Ledger, allocation fences and coverage are written under one maker lock in the caller's transaction. */
async function run(tx:Tx,invoiceId:string,clock:Clock,policy:ConsentPolicy,account:string,commit:boolean) {
  const review={status:'review',invoiceId} as const;
  const parsed=uuid.safeParse(invoiceId);
  if (!parsed.success || !account?.trim()) return review;
  invoiceId=parsed.data;
  const {rows:[bill]}=await tx.query<Invoice>(`
    SELECT i.maker_id AS "makerId",i.market_id AS "marketId",i.currency,i.agreement_id AS "agreementId",
      i.due_at AS due,i.deadline_at AS deadline,i.amount_minor AS amount,i.tax_minor AS tax,a.actor_id AS "actorId"
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    WHERE i.id=$1 AND i.kind='renewal'`,[invoiceId]);
  if (!bill) return review;
  await lockPayoutScope(tx,bill);
  const {rows:[prior]}=await tx.query<{payload:Settlement}>(`
    SELECT e.payload-'knownRefunds' AS payload FROM subscription_events e JOIN subscription_results r ON r.invoice_id=e.invoice_id
    WHERE e.invoice_id=$1 AND e.source=$2 AND e.kind='settled' AND r.outcome='settled'
      AND e.payload->>'settlementId'=r.id::text AND e.payload->>'journalId'=r.journal_id::text`,[invoiceId,source]);
  if (prior) return prior.payload;
  const renewal=await materializeRenewal(tx,bill.agreementId,bill.due,clock,policy);
  if (renewal.status==='pending' || renewal.status==='expired') return {status:renewal.status,invoiceId} as const;
  if (renewal.status==='canceled') return {status:'unauthorized',invoiceId} as const;
  if ((renewal.status!=='existing' && renewal.status!=='declined') || renewal.invoiceId!==invoiceId ||
      renewal.amountMinor!==bill.amount || renewal.taxMinor!==bill.tax) return review;
  const pool=await subscriptionEarnings(tx,bill,clock,account);
  const consent=await authority(tx,invoiceId,bill,renewal.consentId,clock.now());
  const at=clock.now();
  const expired={status:'expired',invoiceId} as const;
  if (at>=bill.deadline) return expired;
  if (at<bill.due) return review;
  if (!consent) return {status:'unauthorized',invoiceId} as const;
  if (!pool) return review;
  const {eligibleMinor}=pool;
  const balance={invoiceId,eligibleMinor,remainingMinor:eligibleMinor,
    shortfallMinor:Math.max(0,bill.amount-eligibleMinor),deadlineAt:bill.deadline.toISOString()};
  if (balance.shortfallMinor) return {status:'short',...balance} as const;
  if (!commit) return {status:'available',...balance} as const;

  await tx.query('SAVEPOINT subscription_earnings');
  const attempt=randomUUID();
  const ref='internal:earnings:'+invoiceId+':'+consent.number;
  await tx.query(`INSERT INTO subscription_attempts
    (id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
    VALUES ($1,$2,$3,$4,'earnings',$5,$6,$7,$8,$8)`,
    [attempt,invoiceId,consent.id,consent.number,bill.amount,bill.currency,ref,at]);
  const journal=await postJournal(tx,{economicEventKey:'subscription:'+invoiceId,kind:'subscription_collection',sellerOrderId:null,
    currency:bill.currency,now:at,postings:[
      {account:ACCOUNTS.makerPayable,ownerId:bill.makerId,amountMinor:bill.amount},
      {account:ACCOUNTS.taxPayable,amountMinor:-bill.tax},
      {account:'revenue:subscription',amountMinor:bill.tax-bill.amount},
    ]});
  if (!journal.created) throw stale();
  const {rows:[result]}=await tx.query<{id:string}>(`INSERT INTO subscription_results
    (attempt_id,outcome,journal_id,evidence_ref,decided_at,recorded_at)
    VALUES ($1,'settled',$2,$3,$4,$4) RETURNING id`,[attempt,journal.journalId,ref,at]);
  const portions=await allocate(tx,invoiceId,bill,result.id,pool.portions,at);
  await tx.query('INSERT INTO subscription_periods(invoice_id,settlement_id,recorded_at) VALUES ($1,$2,$3)',
    [invoiceId,result.id,at]);
  const receipt:Settlement={...balance,status:'settled',settlementId:result.id,journalId:journal.journalId,
    remainingMinor:eligibleMinor-bill.amount,portions};
  // A refund can sample its clock before blocking on our capture lock and commit later.
  // Snapshot the exact reservations we already considered. Never order commits by created_at.
  const {rows:known}=await tx.query<{id:string}>(`
    SELECT r.id FROM refund_reservations r JOIN payables p ON p.seller_order_id=r.seller_order_id
    WHERE p.id=ANY($1::uuid[]) ORDER BY r.id`,[portions.map(p=>p.payableId)]);
  await event(tx,bill,invoiceId,'settled',ref,{...receipt,knownRefunds:known.map(r=>r.id)},at);
  await tx.query('SET CONSTRAINTS subscription_settlement_totals, subscription_allocation_totals IMMEDIATE');
  await tx.query('SET CONSTRAINTS subscription_settlement_totals, subscription_allocation_totals DEFERRED');
  const completed=clock.now();
  if (completed>=bill.deadline || completed<at) {
    await tx.query('ROLLBACK TO SAVEPOINT subscription_earnings');
    await tx.query('RELEASE SAVEPOINT subscription_earnings');
    return completed>=bill.deadline ? expired : review;
  }
  await tx.query('RELEASE SAVEPOINT subscription_earnings');
  return receipt;
}

export function collectRenewalEarnings(tx:Tx,id:string,clock:Clock,policy:ConsentPolicy,account:string) {
  return run(tx,id,clock,policy,account,true);
}
export function previewRenewalEarnings(tx:Tx,id:string,clock:Clock,policy:ConsentPolicy,account:string) {
  return run(tx,id,clock,policy,account,false);
}

/** A committed customer refund can affect a previously used payable. Open one separate
 * Finance exception per invoice and refund. Never edit settlement, order, allocation or coverage. */
export async function reviewSubscriptionRefund(tx:Tx,reservationId:string,clock:Clock) {
  const {rows:[scope]}=await tx.query<PayoutScope & {orderId:string}>(`
    SELECT o.id AS "orderId",o.maker_id AS "makerId",o.market_id AS "marketId",o.currency
    FROM seller_orders o JOIN refund_reservations r ON r.seller_order_id=o.id WHERE r.id=$1`,[reservationId]);
  if (!scope) return [];
  await lockPayoutScope(tx,scope);
  const {rows}=await tx.query<Invoice & {invoiceId:string;settlementId:string;used:number}>(`
    SELECT i.id AS "invoiceId",i.agreement_id AS "agreementId",i.maker_id AS "makerId",i.market_id AS "marketId",
      i.currency,a.actor_id AS "actorId",s.id AS "settlementId",x.amount_minor AS used
    FROM payables p JOIN subscription_allocations x ON x.payable_id=p.id
    JOIN subscription_results s ON s.id=x.settlement_id JOIN subscription_invoices i ON i.id=s.invoice_id
    JOIN subscription_agreements a ON a.id=i.agreement_id JOIN refund_reservations r ON r.seller_order_id=p.seller_order_id
    WHERE p.seller_order_id=$1 AND r.id=$2 AND NOT EXISTS (
      SELECT FROM subscription_events e WHERE e.invoice_id=i.id AND e.source=$3 AND e.kind='settled'
        AND e.payload->>'settlementId'=s.id::text AND (e.payload->'knownRefunds') ? r.id::text
    )`,[scope.orderId,reservationId,source]);
  for (const row of rows) {
    const ref='refund:'+reservationId+':'+row.invoiceId;
    if ((await tx.query('SELECT FROM subscription_events WHERE source=$1 AND event_ref=$2',[source,ref])).rowCount) continue;
    const at=clock.now();
    const id=await event(tx,row,row.invoiceId,'refund_review',ref,
      {reservationId,settlementId:row.settlementId,allocatedMinor:row.used},at);
    await tx.query(`INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,recorded_at)
      VALUES ($1,$2,'post_settlement_refund','open',$3)`,[id,row.actorId,at]);
  }
  return rows.map(row=>row.invoiceId);
}
