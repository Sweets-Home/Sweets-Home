import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { appendOutbox } from '../../../platform/outbox';
import { lockPayoutScope, type PayoutScope } from '../../ledger/payouts/inputs';
import { localWithOffset } from '../../markets/subscription-quotes/calendar';
import { coverage } from '../../orders/subscription-entitlements/history';
import { uuid, type ConsentPolicy } from './acceptance';
import { collectRenewalEarnings, previewRenewalEarnings } from './earnings';
import { materializeRenewal } from './invoice';

const source='subscription.grace';
const review={status:'review'} as const;

interface Bill extends PayoutScope {
  invoiceId:string;
  agreementId:string;
  kind:'renewal'|'grant';
  due:Date;
  deadline:Date;
  amount:number;
  timezone:string;
  locale:string;
}

async function load(tx:Tx,id:string) {
  if (!uuid.safeParse(id).success) return;
  const {rows:[bill]}=await tx.query<Bill>(`
    SELECT i.id AS "invoiceId",i.agreement_id AS "agreementId",i.maker_id AS "makerId",
      i.market_id AS "marketId",i.currency,i.kind,i.due_at AS due,
      coalesce(i.deadline_at,i.ends_at) AS deadline,i.amount_minor AS amount,a.timezone,a.locale
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    WHERE i.id=$1 AND (i.kind='grant' OR (i.kind='renewal' AND EXISTS (
      SELECT FROM subscription_events e WHERE e.invoice_id=i.id AND e.agreement_id=a.id
        AND e.source='subscription.renewal' AND e.kind='renewal_issued'
        AND e.event_ref='issued:'||i.id::text)))`,[id]);
  if (!bill) return;
  await lockPayoutScope(tx,bill);
  return bill;
}

type Reason='shortfall'|'website';
type Kind='reminder'|'closed'|'fallback'|'reconcile';

function reference(b:Bill,kind:Kind,reason:string) {
  return [b.invoiceId,kind,reason,b.deadline.toISOString()].join(':');
}

/** Immutable intent. Delivery and queue ownership belong to P06-14. */
async function note(tx:Tx,b:Bill,kind:Kind,reason:string,effective:Date,clock:Clock) {
  const at=clock.now();
  const ref=reference(b,kind,reason);
  const payload={reason,deadlineAt:b.deadline.toISOString(),locale:b.locale};
  const {rows:[saved]}=await tx.query<{id:string}>(`
    INSERT INTO subscription_events(source,event_ref,agreement_id,invoice_id,kind,payload,occurred_at,recorded_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(source,event_ref) DO NOTHING RETURNING id`,
    [source,ref,b.agreementId,b.invoiceId,kind,payload,effective,at]);
  if (!saved) {
    const {rows:[prior]}=await tx.query<{id:string}>(`
      SELECT id FROM subscription_events WHERE source=$1 AND event_ref=$2 AND invoice_id=$3
        AND agreement_id=$4 AND kind=$5 AND payload=$6`,[source,ref,b.invoiceId,b.agreementId,kind,payload]);
    if (!prior) throw Error('inconsistent grace event');
    return prior.id;
  }
  const action=source+'.'+kind;
  const link={eventId:saved.id,invoiceId:b.invoiceId,agreementId:b.agreementId};
  await recordAudit(tx,{actorId:null,action,subjectType:'subscription_invoice',subjectId:b.invoiceId,
    marketId:b.marketId,after:{...link,...payload},at});
  await appendOutbox(tx,{eventType:action,aggregateType:'subscription_event',aggregateId:saved.id,
    aggregateVersion:1,marketId:b.marketId,payload:link,occurredAt:at});
  return saved.id;
}

function summary(b:Bill) {
  return {invoiceId:b.invoiceId,agreementId:b.agreementId,currency:b.currency,dueMinor:b.amount,
    dueAt:b.due.toISOString(),deadlineAt:b.deadline.toISOString(),timezone:b.timezone,locale:b.locale,
    deadlineLocal:localWithOffset(b.deadline,b.timezone)};
}

async function close(tx:Tx,b:Bill,clock:Clock,reason:'canceled'|'expired'|'grant_expired',end=b.deadline) {
  // A stale worker can observe an existing fallback but must not backdate a closure.
  if (b.kind==='renewal' && clock.now()>=end) await note(tx,b,'closed',reason,end,clock);
  // An uncertain attempt may already have ended the benefit. Its definitive failure
  // closes the debt without publishing a second fallback under a different reason.
  if (!await fellBack(tx,b)) await note(tx,b,'fallback',reason,end,clock);
  // This event ends only this invoice's entitlement. Plan 05 resolves any successor independently.
  return {...summary(b),status:reason,plan:'basic',collectedMinor:0,endedAt:end.toISOString()} as const;
}

async function fellBack(tx:Tx,b:Bill) {
  return !!(await tx.query(`SELECT FROM subscription_events
    WHERE invoice_id=$1 AND source=$2 AND kind='fallback'`,[b.invoiceId,source])).rowCount;
}

async function stopped(tx:Tx,b:Bill) {
  return (await tx.query<{at:Date}>(`
    SELECT effective_at AS at FROM subscription_consents WHERE agreement_id=$1 AND invoice_id IS NULL
      AND route='cancel' AND terms#>>'{choice,action}'='cancel' AND recorded_at>=$2 AND recorded_at<$3
    ORDER BY version LIMIT 1`,[b.agreementId,b.due,b.deadline])).rows[0]?.at;
}

async function reconcilePending(tx:Tx,b:Bill,clock:Clock,claimId:string,end:Date) {
  await note(tx,b,'reconcile',claimId,clock.now(),clock);
  const prior=await fellBack(tx,b);
  const ended=prior || clock.now()>=end;
  if (ended && !prior) await note(tx,b,'fallback','unresolved',end,clock);
  return {...summary(b),status:'pending',plan:ended?'basic':'premium'} as const;
}

/** In the same transaction as cancellation or its eventual failed claim, close only
 * an issued, confirmed-unpaid renewal. Pending claims must retain their evidence. */
export async function closeCanceledGrace(tx:Tx,invoiceId:string,clock:Clock) {
  const b=await load(tx,invoiceId);
  if (!b || b.kind!=='renewal') return;
  const cancellation=await stopped(tx,b);
  // A late cancellation cannot grant extra access if the deadline worker missed its run.
  const end=cancellation ?? b.deadline;
  if (clock.now()<end) return;
  const {rows:[claim]}=await tx.query<{id:string;outcome:string|null}>(`
    SELECT t.id,r.outcome FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
    WHERE t.invoice_id=$1 ORDER BY t.number DESC LIMIT 1`,[invoiceId]);
  if (claim?.outcome==='settled') return;
  if (claim && !claim.outcome) {
    await reconcilePending(tx,b,clock,claim.id,end);
  } else {
    await close(tx,b,clock,cancellation?'canceled':'expired',end);
  }
}

async function balance(tx:Tx,b:Bill,clock:Clock,policy:ConsentPolicy,account:string,collect:boolean) {
  const result=await (collect ? collectRenewalEarnings : previewRenewalEarnings)(tx,b.invoiceId,clock,policy,account);
  if (result.status==='settled' || result.status==='available' || result.status==='expired') return result;
  if (result.status==='short' || result.status==='unauthorized') {
    // Revocation, a website choice, or an exhausted single-use consent leaves only manual payment.
    const reason:Reason=result.status==='short' ? 'shortfall' : 'website';
    const eligibleMinor=result.status==='short' ? result.eligibleMinor : 0;
    return {status:'grace',...summary(b),plan:'premium',route:reason==='shortfall'?'earnings':'website',
      eligibleMinor,shortfallMinor:b.amount-eligibleMinor,collectedMinor:0,reason} as const;
  }
  return review;
}

/** Worker-only command for a committed invoice, under the same lock as funding and payout.
 * Invoke after issuance, after committed earnings changes or for a bounded catch-up candidate. */
export async function runSubscriptionGrace(tx:Tx,invoiceId:string,clock:Clock,policy:ConsentPolicy,account:string) {
  const b=await load(tx,invoiceId);
  if (!b) return review;
  if (clock.now()<b.due) return {status:'early'} as const;
  if (b.kind==='grant') {
    const spans=await coverage(tx,b.makerId,clock.now());
    const grant=spans?.find(s=>s.kind==='grant' && s.evidence.invoice===b.invoiceId);
    if (!grant) return review;
    if (await fellBack(tx,b) || clock.now().getTime()>=grant.to) {
      return close(tx,b,clock,'grant_expired',new Date(grant.to));
    }
    return {...summary(b),status:'grant',plan:'premium',collectedMinor:0} as const;
  }
  const state=await materializeRenewal(tx,b.agreementId,b.due,clock,policy);
  if (state.status==='expired') return close(tx,b,clock,'expired');
  if (state.status==='canceled') {
    const end=await stopped(tx,b);
    return end ? close(tx,b,clock,'canceled',end) : review;
  }
  if (state.status==='pending') {
    const {rows:[claim]}=await tx.query<{id:string}>(`
      SELECT id FROM subscription_attempts WHERE invoice_id=$1 ORDER BY number DESC LIMIT 1`,[b.invoiceId]);
    const end=await stopped(tx,b) ?? b.deadline;
    return reconcilePending(tx,b,clock,claim.id,end);
  }
  const paid={...summary(b),status:'settled',plan:'premium',collectedMinor:b.amount} as const;
  if (state.status==='settled') return paid;
  if (state.status!=='existing' && state.status!=='declined') return review;
  const result=await balance(tx,b,clock,policy,account,true);
  if (result.status==='settled') return paid;
  if (result.status==='expired' || clock.now()>=b.deadline) return close(tx,b,clock,'expired');
  if (result.status!=='grace') return review;

  await tx.query('SAVEPOINT subscription_reminder');
  const reminderId=await note(tx,b,'reminder',result.reason,b.due,clock);
  const complete=clock.now();
  if (complete>=b.deadline || complete<b.due) {
    await tx.query('ROLLBACK TO SAVEPOINT subscription_reminder');
    await tx.query('RELEASE SAVEPOINT subscription_reminder');
    return complete>=b.deadline ? close(tx,b,clock,'expired') : review;
  }
  await tx.query('RELEASE SAVEPOINT subscription_reminder');
  return {...result,reminderId};
}

/** Check again at delivery, including after waiting on locks. Never send from a saved balance. */
export async function currentGraceReminder(tx:Tx,eventId:string,clock:Clock,policy:ConsentPolicy,account:string) {
  if (!uuid.safeParse(eventId).success) return null;
  const {rows:[event]}=await tx.query<{id:string;ref:string}>(`
    SELECT invoice_id AS id,event_ref AS ref FROM subscription_events
    WHERE id=$1 AND source=$2 AND kind='reminder'`,[eventId,source]);
  if (!event) return null;
  const b=await load(tx,event.id);
  if (!b || b.kind!=='renewal' || clock.now()<b.due || clock.now()>=b.deadline) return null;
  const state=await materializeRenewal(tx,b.agreementId,b.due,clock,policy);
  if (state.status!=='existing' && state.status!=='declined') return null;
  const result=await balance(tx,b,clock,policy,account,false);
  if (result.status!=='grace' || clock.now()>=b.deadline || event.ref!==reference(b,'reminder',result.reason)) return null;
  return {...result,reminderId:eventId};
}

/** Keyset page. Give each candidate its own transaction. Restart from the beginning on the next sweep. */
export async function graceCandidates(tx:Tx,makerId:string,clock:Clock,limit:number,afterId?:string) {
  if (!uuid.safeParse(makerId).success || (afterId!==undefined && !uuid.safeParse(afterId).success)
    || !Number.isInteger(limit) || limit<1 || limit>100) throw RangeError('invalid grace page');
  return (await tx.query<{id:string}>(`
    SELECT i.id FROM subscription_invoices i WHERE i.maker_id=$1 AND ($2::uuid IS NULL OR i.id>$2)
      AND ((i.kind='renewal' AND i.due_at<=$3) OR (i.kind='grant' AND EXISTS (
        SELECT FROM subscription_periods p WHERE p.invoice_id=i.id AND coalesce(p.closed_at,p.ends_at)<=$3)))
      AND NOT EXISTS (SELECT FROM subscription_results r WHERE r.invoice_id=i.id AND r.outcome='settled')
      AND NOT EXISTS (SELECT FROM subscription_events e WHERE e.invoice_id=i.id AND e.source=$4
        AND (e.kind='closed' OR (e.kind='fallback' AND (i.kind='grant' OR EXISTS (
          SELECT FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
          WHERE t.invoice_id=i.id AND r.id IS NULL)))))
    ORDER BY i.id LIMIT $5`,[makerId,afterId ?? null,clock.now(),source,limit])).rows.map(row=>row.id);
}
