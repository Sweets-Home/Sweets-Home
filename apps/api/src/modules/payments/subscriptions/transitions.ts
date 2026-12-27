import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { owner, stale, uuid, type Owner } from './acceptance';
import { reviewOpen } from './website-records';

type Method = 'earnings' | 'website';
type Route = Method | 'cancel';
type Settlement = Method | 'reconcile' | 'manual' | 'none';

interface Bill {
  id:string;
  kind:'first'|'grant'|'renewal';
  amount:number;
  starts:Date;
  ends:Date;
  deadline:Date|null;
  closed:Date|null;
  stopped:Date|null;
  attempt:number;
  outcome:'settled'|'failed'|null;
  attemptRoute:Method|null;
  instruction:Route|null;
  invoiceChoice:boolean;
  expectedAttempt:string|null;
  scheduled:Route|null;
  nextElection:Route|null;
  nextCanceled:boolean;
  nextRevoked:boolean;
  effective:Date|null;
  version:number;
  latestChange:unknown;
}

// Read the last invoice and both choices independently. A preference for the following
// month does not supersede an invoice instruction or restore consent after revocation.
async function latest(tx:Tx,who:Owner,id:string) {
  const {rows:[bill]}=await tx.query<Bill>(`
    SELECT i.id,i.kind,i.amount_minor AS amount,i.starts_at AS starts,i.ends_at AS ends,
      i.deadline_at AS deadline,p.closed_at AS closed,stop.effective_at AS stopped,
      coalesce(t.number,0) AS attempt,t.outcome,t.route AS "attemptRoute",
      choice.route AS instruction,choice.invoice_id IS NOT NULL AS "invoiceChoice",
      choice.terms->>'expectedAttempt' AS "expectedAttempt",
      election.route AS "nextElection",
      EXISTS(SELECT FROM subscription_consents c WHERE c.agreement_id=a.id AND c.route='cancel'
        AND c.recorded_at>=i.ends_at AND c.terms#>>'{choice,action}'='cancel') AS "nextCanceled",
      EXISTS(SELECT FROM subscription_consents c WHERE c.agreement_id=a.id AND c.route='cancel'
        AND c.recorded_at>=i.ends_at) AS "nextRevoked",
      pref.route AS scheduled,pref.effective_at AS effective,coalesce(last.version,0) AS version,
      CASE WHEN last.terms ? 'choice' THEN last.terms END AS "latestChange"
    FROM subscription_agreements a
    JOIN LATERAL (SELECT * FROM subscription_invoices WHERE agreement_id=a.id ORDER BY starts_at DESC LIMIT 1) i ON true
    LEFT JOIN subscription_periods p ON p.invoice_id=i.id
    LEFT JOIN LATERAL (
      SELECT t.number,r.outcome,t.route FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
      WHERE t.invoice_id=i.id ORDER BY t.number DESC LIMIT 1
    ) t ON true
    LEFT JOIN LATERAL (
      SELECT version,terms FROM subscription_consents WHERE agreement_id=a.id ORDER BY version DESC LIMIT 1
    ) last ON true
    LEFT JOIN LATERAL (
      SELECT route,effective_at FROM subscription_consents WHERE agreement_id=a.id AND invoice_id IS NULL
      ORDER BY version DESC LIMIT 1
    ) pref ON true
    LEFT JOIN LATERAL (
      SELECT route FROM subscription_consents WHERE agreement_id=a.id AND invoice_id IS NULL
        AND recorded_at<i.ends_at AND effective_at<=i.ends_at ORDER BY version DESC LIMIT 1
    ) election ON true
    LEFT JOIN LATERAL (
      SELECT route,invoice_id,terms FROM subscription_consents WHERE agreement_id=a.id AND
        (invoice_id=i.id OR route='cancel' OR (invoice_id IS NULL AND recorded_at<i.due_at AND effective_at<=i.due_at))
      ORDER BY version DESC LIMIT 1
    ) choice ON true
    LEFT JOIN LATERAL (
      SELECT effective_at FROM subscription_consents WHERE agreement_id=a.id AND invoice_id IS NULL
        AND route='cancel' AND terms#>>'{choice,action}'='cancel' AND recorded_at>=i.due_at AND recorded_at<i.deadline_at
      ORDER BY version LIMIT 1
    ) stop ON true
    WHERE a.id=$1 AND a.maker_id=$2 AND a.actor_id=$3 AND a.market_id=$4 AND a.currency=$5`,
    [id,who.makerId,who.actorId,who.marketId,who.currency]);
  if (!bill) throw err.notFound();
  return bill;
}

function route(b:Bill,pending:boolean):Method|null {
  if (pending) return b.attemptRoute;
  if (b.instruction==='cancel') return null;
  if (b.invoiceChoice) return b.expectedAttempt===String(b.attempt) ? b.instruction : null;
  // The recurring website preference allows an invoice only. It cannot initiate payment.
  return !b.attempt && b.instruction==='earnings' ? 'earnings' : null;
}

/** Maker lock held. Report the current agreement only. No invoice issuance, money movement
 * or provider lookup. Historical receipts remain unchanged when reconciliation completes. */
export async function transitionState(tx:Tx,who:Owner,clock:Clock,id:string) {
  const b=await latest(tx,who,id);
  const review=await reviewOpen(tx,who);
  const now=clock.now();
  const pending=b.attempt>0 && !b.outcome;
  const paid=b.outcome==='settled';
  const end=b.closed ?? (paid || b.kind==='grant' ? b.ends : b.stopped ?? b.deadline);
  const current=!!end && now<end;
  const grace=b.kind==='renewal' && !paid && current;
  // Before issuance there is no invoice or new coverage, but the committed due election
  // can still be collected. A future-only change at this point does not revoke it.
  const waiting=paid && !b.closed && !b.nextCanceled && b.nextElection && b.nextElection!=='cancel'
    && now>=b.ends && now.getTime()<b.ends.getTime()+72*3600_000;
  const method=route(b,pending);
  const activeInvoice=pending || grace ? {
    invoiceId:b.id,kind:b.kind,amountMinor:b.amount,currency:who.currency,
    dueAt:b.starts.toISOString(),endsAt:b.ends.toISOString(),deadlineAt:b.deadline?.toISOString() ?? null,
    status:review?'review':pending?'pending':'unpaid',route:method,attempt:b.attempt,
  } : null;
  const canStillSettle:Settlement=pending || (grace && review) ? 'reconcile' :
    grace ? method ?? 'manual' : waiting ? b.nextElection==='earnings' && !b.nextRevoked ? 'earnings' : 'manual' : 'none';
  const futureRoute=(current || waiting || pending) && b.scheduled!=='cancel' ? b.scheduled : null;
  return {
    agreementId:id,version:b.version,
    status:waiting?'awaiting_invoice':!current?'ended':now<b.starts?'scheduled':grace?'grace':paid?'paid':'grant',
    coverageEndsAt:end?.toISOString() ?? null,activeInvoice,canStillSettle,
    futureRoute,futureEffectiveAt:futureRoute ? b.effective!.toISOString() : null,
    latestChange:b.latestChange,
  };
}

export async function readSubscriptionTransition(tx:Tx,personId:string,clock:Clock,agreementId:string) {
  const who=await owner(tx,personId);
  const id=uuid.safeParse(agreementId);
  if (!id.success) throw err.notFound();
  return transitionState(tx,who,clock,id.data);
}

export function transitionPreview(state:Awaited<ReturnType<typeof transitionState>>,
  action:'future'|'invoice'|'revoke'|'cancel',methodAfter:Method|null,effectiveAt:string) {
  const {coverageEndsAt,activeInvoice,futureRoute}=state;
  let canStillSettle=state.canStillSettle;
  // describe rejects any pending or settled claim before this point. A definitive
  // failure followed by conflicting evidence may record a website choice only.
  // The check at dispatch still returns the held receipt without another attempt.
  if (action==='invoice') {
    if (!activeInvoice) throw stale();
    if (canStillSettle==='reconcile' &&
        (activeInvoice.status!=='review' || !activeInvoice.attempt || methodAfter!=='website')) throw stale();
  }
  if ((activeInvoice || state.status==='awaiting_invoice') && canStillSettle!=='reconcile') {
    if (action==='cancel') canStillSettle='none';
    if (action==='revoke') canStillSettle='manual';
    if (action==='invoice') canStillSettle=methodAfter!;
  }
  const coverageAfter=action==='cancel' && state.status==='grace' ? 'immediate' : coverageEndsAt;
  return {coverageEndsAt,activeInvoice,futureRoute,methodAfter,effectiveAt,coverageAfter,canStillSettle};
}
