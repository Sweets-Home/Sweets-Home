import type { Tx } from '../../../../db/pool';
import type { Clock } from '../../../../platform/clock';
import { recordAudit } from '../../../../platform/audit';
import { err } from '../../../../platform/errors';
import { coverage } from '../../../orders/subscription-entitlements/history';
import { transitionState } from '../../../payments/subscriptions/transitions';
import { lockPayoutScope, recordPayoutCycle, scopeArgs, type CycleVersion, type PayoutScope } from '../inputs';
import { subscriptionEarnings } from '../subscription-earnings';

const stale = () => err.conflict('payout_subscription_changed');

function matches(cycle:CycleVersion, premium:boolean) {
  return premium ? cycle.plan==='premium' && cycle.cadence==='weekly'
    : cycle.plan==='basic' && cycle.cadence==='fortnightly';
}

/** Only resolved, approved market calendars. Never pick a run, cutoff or minimum here.
 * A later cancellation or payment can invalidate this forecast before a new freeze. */
export async function recordSubscriptionCycle(tx:Tx, scope:PayoutScope, cycle:CycleVersion, clock:Clock) {
  await lockPayoutScope(tx,scope);
  const prior=await tx.query(`SELECT FROM payout_cycles WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND version=$4`,
    [...scopeArgs(scope),cycle.version]);
  if (!prior.rowCount) {
    const spans=await coverage(tx,scope.makerId,clock.now());
    const at=cycle.effectiveAt.getTime();
    if (!spans || at<clock.now().getTime() || !matches(cycle,spans.some(s=>s.from<=at && at<s.to))) throw stale();
  }
  // The existing writer verifies identical retries even after the effective date.
  await recordPayoutCycle(tx,scope,cycle);
  if (!prior.rowCount && cycle.effectiveAt < clock.now()) throw stale();
}

/** The maker lock is held. Preserve P04 reservation identity, with an extra guard
 * against released synthetic holds. A release never reverses a posted subscription. */
export async function unallocated(tx:Tx,payables:string[]) {
  return !(await tx.query('SELECT FROM subscription_allocations WHERE payable_id=ANY($1::uuid[]) LIMIT 1',
    [payables])).rowCount;
}

type Window = { until:number; observed:number };

export async function allocationWindow(tx:Tx,scope:PayoutScope,cycle:CycleVersion,clock:Clock,account:string|null)
    :Promise<Window|null> {
  const {rows:agreements}=await tx.query<{id:string;actorId:string}>(`
    SELECT id,actor_id AS "actorId" FROM subscription_agreements
    WHERE maker_id=$1 AND market_id=$2 AND currency=$3 ORDER BY accepted_at DESC,id`,scopeArgs(scope));
  const {rows:[next]}=await tx.query<{at:Date}>(`
    SELECT effective_at AS at FROM payout_cycles WHERE maker_id=$1 AND market_id=$2 AND currency=$3
      AND effective_at>$4 ORDER BY effective_at LIMIT 1`,[...scopeArgs(scope),cycle.effectiveAt]);
  const observed=clock.now().getTime();
  let until=next?.at.getTime() ?? Infinity;
  if (observed>=until) return null;
  if (!agreements.length || account===null) return {until,observed};

  const at=new Date(observed);
  const spans=await coverage(tx,scope.makerId,at);
  if (!spans || !matches(cycle,spans.some(s=>s.from<=observed && observed<s.to))) return null;
  for (const s of spans) {
    if (s.from>observed) until=Math.min(until,s.from);
    if (s.to>observed) until=Math.min(until,s.to);
  }
  for (const {id,actorId} of agreements) {
    // Use the maker's verified choice even if the invoice worker is late. Never
    // issue an invoice or create a payment as a side effect of a payout run.
    const state=await transitionState(tx,{...scope,actorId},{now:()=>at},id);
    if (state.canStillSettle==='reconcile') return null;
    if (state.canStillSettle!=='earnings') continue;
    if (!state.activeInvoice) return null;
    const released=await subscriptionEarnings(tx,scope,clock,account);
    if (!released || released.eligibleMinor>=state.activeInvoice.amountMinor) return null;
    // A shortfall reserves nothing. But the next eligible sale, release or
    // balance observation can make the complete invoice payable during a wait.
    const {rows:[boundary]}=await tx.query<{at:Date|null}>(`
      SELECT min(at) AS at FROM (
        SELECT observed_at AS at FROM payout_signals WHERE maker_id=$1 AND market_id=$2
          AND currency=$3 AND observed_at>$4 AND kind IN ('release','available')
        UNION ALL
        SELECT p.eligible_at FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id
          WHERE p.maker_id=$1 AND o.market_id=$2 AND p.currency=$3 AND p.eligible_at>$4
      ) dates`,[...scopeArgs(scope),at]);
    if (boundary.at) until=Math.min(until,boundary.at.getTime());
  }
  return {until,observed};
}

export function checkWindow(window:Window,at:Date) {
  if (!(at.getTime()>=window.observed && at.getTime()<window.until)) throw stale();
}

const source='subscription.payout_allocated';

/** Only an account-bound freeze is eligible for the fake bridge. The legacy
 * scheduler can still simulate an allocation but cannot upgrade it to a send. */
export async function sealWindow(tx:Tx,scope:PayoutScope,batchId:string,account:string|null,version:string,at:Date) {
  if (account===null) return;
  // A first enrollment can commit at exactly the same wall time as the
  // preceding reservation. Seal its provenance even without an agreement.
  await recordAudit(tx,{actorId:null,action:source,subjectType:'payout_batch',subjectId:batchId,
    marketId:scope.marketId,after:{makerId:scope.makerId,currency:scope.currency,account,version},at});
}

export async function verifyWindow(tx:Tx,batchId:string,account:string) {
  const mismatch=await tx.query(`
    SELECT FROM payout_batches b WHERE b.id=$1 AND (
      EXISTS(SELECT FROM payout_items i JOIN subscription_allocations a ON a.payable_id=i.payable_id
        WHERE i.batch_id=b.id)
      OR (EXISTS(SELECT FROM subscription_agreements a WHERE a.maker_id=b.maker_id
        AND a.market_id=b.market_id AND a.currency=b.currency AND a.accepted_at<=b.scheduled_at)
        AND NOT EXISTS(SELECT FROM audit_events e WHERE e.action=$2 AND e.subject_type='payout_batch'
          AND e.subject_id=b.id AND e.market_id=b.market_id AND e.actor_id IS NULL AND e.at=b.scheduled_at
          AND e.after->>'account'=$3 AND e.after->>'version'=b.version
          AND e.after->>'makerId'=b.maker_id::text AND e.after->>'currency'=b.currency))
    )`,[batchId,source,account]);
  if (mismatch.rowCount) throw stale();
}
