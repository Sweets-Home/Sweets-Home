import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { digest } from '../../../platform/idempotency';
import { event, invoice as paymentInvoice, reviewOpen } from './website-records';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { appendOutbox } from '../../../platform/outbox';
import { ACCOUNTS, postJournal } from '../../ledger/journals';
import { startsWith } from '../../markets/subscription-quotes';
import { owner, stale, type Owner } from './acceptance';

export interface Enrollment {
  agreementId: string;
  invoiceId: string;
  status: 'granted' | 'settled' | 'failed' | 'reconcile';
}

export interface FirstCharge {
  attemptId: string;
  invoiceId: string;
  requestRef: string;
  amountMinor: number;
  currency: string;
  startedAt: string;
}

export interface FakeEnrollmentGateway {
  mode: 'fake';
  charge(request: FirstCharge): Promise<unknown>;
}

const evidence = z.strictObject({
  attemptId:z.uuid(), invoiceId:z.uuid(), requestRef:z.string(),
  amountMinor:z.int().positive(), currency:z.string(), startedAt:z.string(),
  outcome:z.enum(['settled','failed']), evidenceRef:z.string().regex(/^[A-Za-z0-9:_-]{1,150}$/),
  decidedAt:z.iso.datetime({ precision:3 }),
});

export async function enrollmentEvent(tx: Tx, who: Owner, receipt: Enrollment, kind: string,
  payload: Record<string, unknown>, at: Date) {
  const { agreementId, invoiceId } = receipt;
  const { actorId, marketId } = who;
  const { rows:[event] } = await tx.query<{ id:string }>(
    `INSERT INTO subscription_events
      (source,event_ref,agreement_id,invoice_id,actor_id,kind,payload,occurred_at,recorded_at)
     VALUES ('subscription.enroll',$1,$2,$3,$4,$5,$6,$7,$7) RETURNING id`,
    [kind+':'+invoiceId, agreementId, invoiceId, actorId, kind, payload, at]);
  const action = 'subscription.'+kind;
  await recordAudit(tx, { actorId, action, subjectType:'subscription_invoice', subjectId:invoiceId,
    marketId, after:{ eventId:event.id, agreementId, ...payload }, at });
  await appendOutbox(tx, { eventType:action, aggregateType:'subscription_event', aggregateId:event.id,
    aggregateVersion:1, marketId, payload:{ invoiceId, agreementId }, occurredAt:at });
  return event.id;
}

async function reconcile(tx: Tx, who: Owner, receipt: Enrollment, attemptId: string, at: Date, reason: string) {
  const id = await enrollmentEvent(tx, who, receipt, 'first_uncertain', { attemptId, reason }, at);
  await tx.query(
    `INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,recorded_at) VALUES ($1,$2,$3,'open',$4)`,
    [id, who.actorId, reason, at]);
  return receipt;
}

/** Settle against the original invoice, never amounts taken from a callback. Caller owns the payout lock.
 * All payment evidence, journal, coverage and notifications commit together. */
export async function settleWebsite(tx: Tx, charge: FirstCharge, taxMinor: number,
  proof: z.infer<typeof evidence>, now: Date) {
  let journalId: string | null = null;
  if (proof.outcome === 'settled') {
    const journal = await postJournal(tx, {
      economicEventKey:'subscription:'+charge.invoiceId, kind:'subscription_collection', sellerOrderId:null,
      currency:charge.currency, providerRef:proof.evidenceRef, now,
      postings:[
        { account:ACCOUNTS.processorClearing, amountMinor:charge.amountMinor },
        { account:ACCOUNTS.taxPayable, amountMinor:-taxMinor },
        { account:'revenue:subscription', amountMinor:taxMinor-charge.amountMinor },
      ],
    });
    if (!journal.created) throw stale();
    journalId = journal.journalId;
  }
  const { rows:[result] } = await tx.query<{ id:string }>(
    `INSERT INTO subscription_results(attempt_id,outcome,journal_id,evidence_ref,decided_at,recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [charge.attemptId, proof.outcome, journalId, proof.evidenceRef, proof.decidedAt, now]);
  if (journalId) {
    await tx.query('INSERT INTO subscription_periods(invoice_id,settlement_id,recorded_at) VALUES ($1,$2,$3)',
      [charge.invoiceId, result.id, now]);
  }
  return result.id;
}

export async function completeFirstCharge(tx: Tx, who: Owner, receipt: Enrollment, charge: FirstCharge,
  dispatched: boolean, response: unknown, clock: Clock): Promise<Enrollment> {
  if (!isDeepStrictEqual(await owner(tx, who.actorId), who)) throw stale();
  const { rows:[invoice] } = await tx.query<{ tax:number; starts:Date; expires:Date;
    outcome:'settled'|'failed'|null; evidenceRef:string|null; decidedAt:Date|null }>(
    `SELECT i.tax_minor AS tax, i.starts_at AS starts, (a.terms->'quote'->>'expiresAt')::timestamptz AS expires,
       r.outcome,r.evidence_ref AS "evidenceRef",r.decided_at AS "decidedAt"
     FROM subscription_agreements a JOIN subscription_invoices i ON i.agreement_id=a.id
     JOIN subscription_attempts t ON t.invoice_id=i.id
     JOIN subscription_consents c ON c.id=t.consent_id
     LEFT JOIN subscription_results r ON r.attempt_id=t.id
     WHERE a.id=$1 AND i.id=$2 AND t.id=$3 AND t.request_ref=$4 AND t.amount_minor=$5 AND t.started_at=$6
       AND t.route='website' AND t.number=1 AND i.kind='first' AND c.invoice_id=i.id AND c.terms=i.terms
       AND a.terms=i.terms AND a.maker_id=$7 AND a.market_id=$8 AND a.actor_id=$9 AND a.currency=$10
     FOR SHARE OF a,i,t,c`,
    [receipt.agreementId, receipt.invoiceId, charge.attemptId, charge.requestRef, charge.amountMinor,
      charge.startedAt, who.makerId, who.marketId, who.actorId, charge.currency]);
  if (!invoice) throw stale();
  // An independent lookup can finish while the original call is outside our transaction.
  // Do not discard a distinct successful reply or post against a disputed first claim.
  if (invoice.outcome || await reviewOpen(tx,who)) {
    const prior={...charge,outcome:invoice.outcome,evidenceRef:invoice.evidenceRef,decidedAt:invoice.decidedAt?.toISOString()};
    const parsed=evidence.safeParse(response);
    if (response!=null && (!parsed.success || !isDeepStrictEqual(prior,parsed.data))) {
      const reason=invoice.outcome?'contradictory_result':'review_pending';
      const fingerprint=digest(parsed.success?{...parsed.data,account:'fake-subscriptions'}:{reason:'invalid_evidence'});
      await event(tx,await paymentInvoice(tx,receipt.invoiceId),charge.attemptId,'review',{},clock.now(),undefined,
        {reason,fingerprint});
    }
    return { ...receipt, status:invoice.outcome??'reconcile' };
  }
  const hold = (reason:string) => reconcile(tx, who, receipt, charge.attemptId, clock.now(), reason);
  if (!dispatched) return hold('anchor_changed_before_dispatch');
  const parsed = evidence.safeParse(response);
  if (!parsed.success) return hold('unverified_response');
  const { outcome, evidenceRef, decidedAt, ...details } = parsed.data;
  const decision = new Date(decidedAt);
  if (!isDeepStrictEqual(details, charge) || !Number.isFinite(decision.getTime()) ||
      decision < new Date(charge.startedAt)) return hold('claim_mismatch');
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('subscription_evidence:'||$1,0))", [evidenceRef]);
  if ((await tx.query('SELECT 1 FROM subscription_results WHERE evidence_ref=$1',[evidenceRef])).rowCount) {
    return hold('evidence_reused');
  }
  const at = clock.now();
  if (decision > at || (outcome === 'settled' &&
      (!startsWith(invoice.starts, decision) || at >= invoice.expires))) return hold('review_timing');
  // Include waits on the journal, coverage, deferred posting checks, audit and outbox.
  // Roll back only these effects so the original claim can still be reconciled.
  await tx.query('SAVEPOINT subscription_result');
  const resultId = await settleWebsite(tx, charge, invoice.tax, parsed.data, at);
  await enrollmentEvent(tx, who, receipt, 'first_'+outcome, { attemptId:charge.attemptId, resultId }, at);
  if (outcome === 'settled') {
    await tx.query('SET CONSTRAINTS subscription_settlement_totals IMMEDIATE');
    if (clock.now() >= invoice.expires) {
      await tx.query('ROLLBACK TO SAVEPOINT subscription_result');
      return hold('review_timing');
    }
  }
  return { ...receipt, status:outcome };
}
