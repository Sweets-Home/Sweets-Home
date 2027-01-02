import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { withTx, type Pool, type Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import type { JobLease } from '../../../platform/jobs';
import { lockPayoutScope } from '../../ledger/payouts/inputs';
import { coverage } from '../../orders/subscription-entitlements/history';
import { startsWith } from '../../markets/subscription-quotes';
import type { WebsiteGateway, WebsiteRequest } from '../provider';
import { uuid } from './acceptance';
import { settleWebsite } from './first-charge';
import { closeCanceledGrace } from './grace';
import { event, invoice, reviewOpen, type WebsiteReceipt } from './website-records';

const reference=z.string().regex(/^fake:[A-Za-z0-9_-]{1,120}$/);
const evidence=z.strictObject({
  account:z.literal('fake-subscriptions'),attemptId:z.uuid(),invoiceId:z.uuid(),
  amountMinor:z.int().positive(),currency:z.string().regex(/^[A-Z]{3}$/),requestRef:z.string().max(100),
  startedAt:z.iso.datetime({precision:3}),decidedAt:z.iso.datetime({precision:3}),
  outcome:z.enum(['settled','failed','canceled']),evidenceRef:z.union([reference,z.uuid(),z.string().regex(/^fake-[a-f0-9-]{36}$/)]),
});

export function requireFake(gateway:WebsiteGateway) {
  if (gateway?.mode!=='fake' || gateway.account!=='fake-subscriptions' ||
      typeof gateway.charge!=='function' || typeof gateway.lookup!=='function') throw err.invalid('fake_provider_required');
}

// Rebuild the provider request solely from immutable claim records. No callback data
// can select a provider account, an amount or a different payment reference.
async function claim(tx:Tx,attemptId:string) {
  const id=uuid.safeParse(attemptId);
  if (!id.success) throw err.notFound();
  const {rows:[row]}=await tx.query<{invoiceId:string;started:Date;requestRef:string}>(`
    SELECT i.id AS "invoiceId",t.started_at AS started,t.request_ref AS "requestRef"
    FROM subscription_attempts t JOIN subscription_invoices i ON i.id=t.invoice_id
    JOIN subscription_consents c ON c.id=t.consent_id AND c.invoice_id=i.id
    JOIN subscription_agreements a ON a.id=i.agreement_id AND a.actor_id=c.actor_id
    JOIN subscription_events e ON e.invoice_id=i.id AND e.agreement_id=i.agreement_id
      AND e.actor_id=c.actor_id AND e.payload->>'attemptId'=t.id::text AND e.payload->>'consentId'=c.id::text
    WHERE t.id=$1 AND t.route='website' AND c.route=t.route AND c.recorded_at<=t.started_at
      AND ((i.kind='first' AND t.number=1 AND c.terms=i.terms AND e.source='subscription.enroll'
        AND e.kind='first_claimed' AND t.request_ref='fake:first:'||i.id::text)
        OR (i.kind='renewal' AND e.source='subscription.website' AND e.kind='claimed'
          AND e.payload->>'account'='fake-subscriptions' AND e.payload->>'requestRef'=t.request_ref
          AND t.request_ref='fake:website:'||t.id::text))`,[id.data]);
  if (!row) throw err.notFound();
  const bill=await invoice(tx,row.invoiceId);
  const request:WebsiteRequest={account:'fake-subscriptions',attemptId:id.data,invoiceId:bill.invoiceId,
    requestRef:row.requestRef,amountMinor:bill.amountMinor,currency:bill.currency,startedAt:row.started.toISOString()};
  return {bill,request};
}

interface Decision {
  outcome:'settled'|'failed'|null;
  evidence:string|null;
  decided:Date|null;
  stopped:Date|null;
  suppressed:boolean;
  fallback:string|null;
}

async function current(tx:Tx,attemptId:string) {
  return (await tx.query<Decision>(`
    SELECT r.outcome,r.evidence_ref AS evidence,r.decided_at AS decided,
      (SELECT min(effective_at) FROM subscription_consents c WHERE c.agreement_id=t.agreement_id
        AND c.route='cancel' AND c.terms#>>'{choice,action}'='cancel' AND c.recorded_at>=t.started_at) AS stopped,
      EXISTS(SELECT FROM subscription_events e WHERE e.invoice_id=t.invoice_id
        AND e.source='subscription.enroll' AND e.kind='first_uncertain'
        AND e.payload->>'reason'='anchor_changed_before_dispatch') AS suppressed,
      (SELECT e.id FROM subscription_events e WHERE e.invoice_id=t.invoice_id
        AND e.source='subscription.grace' AND e.kind='fallback' LIMIT 1) AS fallback
    FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id WHERE t.id=$1`,[attemptId])).rows[0];
}

function evidenceTx<T>(db:Pool,lease:JobLease|undefined,fn:(tx:Tx)=>Promise<T>) {
  return lease ? lease.withLease(fn) : withTx(db,fn);
}

/** The initial response and later authoritative reads converge here. A conflicting
 * observation is an exception, never a replacement for an immutable result. */
export function observe(db:Pool,attemptId:string,clock:Clock,body:unknown,lease?:JobLease):Promise<WebsiteReceipt> {
  return evidenceTx(db,lease,async tx=>{
    const {bill,request}=await claim(tx,attemptId);
    const {invoiceId,deadline}=bill;
    const reply=(status:WebsiteReceipt['status'])=>({attemptId:request.attemptId,invoiceId,status});
    await lockPayoutScope(tx,bill);
    const prior=await current(tx,attemptId);
    const blocked=await reviewOpen(tx,bill);
    if (body==null) {
      if (!prior.outcome) await event(tx,bill,attemptId,'pending',{},clock.now());
      return reply(blocked?'review':prior.outcome??'pending');
    }

    const parsed=evidence.safeParse(body);
    const quarantine=async(reason:string)=>{
      // Invalid bodies and provider errors never enter logs, audit, notices or exception fields.
      const fingerprint=digest(parsed.success?parsed.data:{reason});
      await event(tx,bill,attemptId,'review',{},clock.now(),undefined,{reason,fingerprint});
      return reply('review');
    };
    if (!parsed.success) return quarantine('invalid_evidence');
    const {outcome:observed,evidenceRef,decidedAt,...details}=parsed.data;
    const outcome=observed==='canceled'?'failed':observed;
    if (!isDeepStrictEqual(details,request) || (bill.kind==='renewal' && !reference.safeParse(evidenceRef).success)) {
      return quarantine('claim_mismatch');
    }
    if (prior.outcome) {
      if (prior.outcome!==outcome || prior.evidence!==evidenceRef || prior.decided?.toISOString()!==decidedAt) {
        return quarantine(prior.outcome==='settled' && outcome==='settled'?'duplicate_success':'contradictory_result');
      }
      return reply(blocked?'review':prior.outcome);
    }
    if (blocked) return quarantine('review_pending');
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('subscription_evidence:'||$1,0))",[evidenceRef]);
    if ((await tx.query('SELECT FROM subscription_results WHERE evidence_ref=$1',[evidenceRef])).rowCount) {
      return quarantine('evidence_reused');
    }
    const at=clock.now();
    const decision=new Date(decidedAt);
    if (!Number.isFinite(decision.getTime()) || decision<new Date(request.startedAt) || decision>at) {
      return quarantine('invalid_time');
    }
    if (outcome==='settled') {
      if (deadline && decision>=deadline) return quarantine('after_deadline');
      if (prior.stopped && decision>=prior.stopped) return quarantine('after_cancellation');
      if (bill.kind==='first' && (prior.suppressed || !startsWith(bill.due,decision))) return quarantine('first_anchor');
      const overlap=await tx.query(`
        SELECT FROM subscription_periods p JOIN subscription_invoices i ON i.id=$1
        WHERE p.maker_id=i.maker_id AND p.starts_at<i.ends_at AND coalesce(p.closed_at,p.ends_at)>i.starts_at
        LIMIT 1`,[invoiceId]);
      if (overlap.rowCount || !await coverage(tx,bill.makerId,at)) return quarantine('coverage_conflict');
    }
    await tx.query('SAVEPOINT website_result');
    const resultId=await settleWebsite(tx,request,bill.taxMinor,{...parsed.data,outcome},at);
    if (outcome==='settled' && !await coverage(tx,bill.makerId,at)) {
      await tx.query('ROLLBACK TO SAVEPOINT website_result');
      return quarantine('coverage_conflict');
    }
    await event(tx,bill,attemptId,outcome,{resultId,observed},at,decision);
    if (outcome==='failed' && prior.stopped) await closeCanceledGrace(tx,invoiceId,clock);
    if (outcome==='settled' && (prior.fallback || (deadline && at>=deadline))) {
      await event(tx,bill,attemptId,'correction',{resultId,fallbackId:prior.fallback,effectiveAt:decidedAt},at,decision);
    }
    return reply(outcome);
  });
}

/** Internal callback/recovery entry. A browser redirect is only a prompt to look up
 * a known claim. The provider call holds no transaction or payout lock. */
export async function reconcileSubscriptionWebsite(db:Pool,attemptId:string,clock:Clock,gateway:WebsiteGateway,lease?:JobLease) {
  requireFake(gateway);
  const {request}=await evidenceTx(db,lease,tx=>claim(tx,attemptId));
  let body:unknown;
  if (lease) await lease.assertLease();
  try { body=await gateway.lookup(request); }
  catch { /* A failed lookup is not a failed payment. */ }
  return observe(db,attemptId,clock,body,lease);
}
