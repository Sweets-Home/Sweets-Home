import type { Tx } from '../../../../db/pool';
import type { Clock } from '../../../../platform/clock';
import { err } from '../../../../platform/errors';
import { coverage } from '../../../orders/subscription-entitlements/history';
import { transitionState } from '../../../payments/subscriptions/transitions';
import { lockPayoutScope, recordPayoutCycle, scopeArgs, type CycleVersion, type PayoutScope } from '../inputs';
import { tierReceipts } from '../../tiers/post';
import { subscriptionResiduals } from '../subscription-earnings';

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
  // A whole sale must not escape a pending recovery on a previously used
  // payable. Never pledge a partial residual to a legacy whole-payable batch.
  const consumed=await tx.query(`SELECT FROM subscription_allocations
    WHERE maker_id=$1 AND market_id=$2 AND currency=$3 LIMIT 1`,scopeArgs(scope));
  const proof=consumed.rowCount ? await subscriptionResiduals(tx,scope,clock,account) : undefined;
  if (proof===null) return null;
  for (const {id,actorId} of agreements) {
    // Use the maker's verified choice even if the invoice worker is late. Never
    // issue an invoice or create a payment as a side effect of a payout run.
    const state=await transitionState(tx,{...scope,actorId},{now:()=>at},id);
    if (state.canStillSettle==='reconcile') return null;
    if (state.canStillSettle!=='earnings') continue;
    if (!state.activeInvoice) return null;
    const released=proof ?? await subscriptionResiduals(tx,scope,clock,account);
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

/** Only an account-bound freeze is eligible for the fake bridge. The legacy
 * scheduler can still simulate an allocation but cannot upgrade it to a send. */
export async function sealWindow(tx:Tx,batchId:string,account:string|null) {
  if (account===null) return;
  // A first enrollment can commit at exactly the same wall time as the
  // preceding reservation. Seal its provenance even without an agreement.
  await tx.query('INSERT INTO payout_subscription_checks(batch_id,account) VALUES ($1,$2)',[batchId,account]);
}

/** New commands and send markers only. A refund on an earlier, partially
 * consumed sale can invalidate the maker's proof after a different sale
 * was reserved. Never resize a frozen batch or block paid reconciliation. */
export async function verifyDispatchEvidence(tx:Tx,batchId:string,account:string,clock:Clock) {
  const {rows:[scope]}=await tx.query<PayoutScope>(`
    SELECT maker_id AS "makerId",market_id AS "marketId",currency
    FROM payout_batches WHERE id=$1`,[batchId]);
  if (!scope) throw stale();
  await lockPayoutScope(tx,scope);
  const consumed=await tx.query(`SELECT FROM subscription_allocations
    WHERE maker_id=$1 AND market_id=$2 AND currency=$3 LIMIT 1`,scopeArgs(scope));
  if (!consumed.rowCount) return;

  // Follow lockSources' week-before-sale order. Pin the frozen batch's
  // week receipts before the wider sale, capture and payable locks. The
  // normal dispatch check still verifies every item and Finance grant.
  await tierReceipts(tx,scope,batchId,()=>clock.now());
  if (!await subscriptionResiduals(tx,scope,clock,account)) throw stale();
}

export async function verifyWindow(tx:Tx,batchId:string,account:string) {
  const mismatch=await tx.query(`
    SELECT FROM payout_batches b LEFT JOIN payout_subscription_checks c ON c.batch_id=b.id
    WHERE b.id=$1 AND (
      c.account<>$2 OR EXISTS(SELECT FROM payout_items i JOIN subscription_allocations a ON a.payable_id=i.payable_id
        WHERE i.batch_id=b.id)
      OR (EXISTS(SELECT FROM subscription_agreements a WHERE a.maker_id=b.maker_id
        AND a.market_id=b.market_id AND a.currency=b.currency AND a.accepted_at<=b.scheduled_at)
        AND c.batch_id IS NULL)
    )`,[batchId,account]);
  if (mismatch.rowCount) throw stale();
}
