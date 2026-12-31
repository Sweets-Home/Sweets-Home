import type { Tx } from '../../../../db/pool';
import type { Clock } from '../../../../platform/clock';
import { err } from '../../../../platform/errors';
import { coverage } from '../../../orders/subscription-entitlements/history';
import { transitionState } from '../../../payments/subscriptions/transitions';
import { lockPayoutScope, recordPayoutCycle, scopeArgs, type CycleVersion, type PayoutScope } from '../inputs';
import { tierReceipts } from '../../tiers/post';
import { frozenPayables } from '../../recovery/evidence';
import { payoutCaptures } from '../eligibility';
import { pendingResidualEvidence, subscriptionPayoutResiduals, subscriptionResiduals } from '../subscription-earnings';
import type { ResidualCommand } from '../../execution/store';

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

export async function allocationWindow(tx:Tx,scope:PayoutScope,cycle:CycleVersion,clock:Clock,account:string|null,
    whole?:{cutoffAt:Date;costIds:string[]})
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
  // Revalidate the exact cancellation costs and fully consumed history under
  // the sale locks. This payout-only proof must never price a due renewal.
  const costs=consumed.rowCount ? whole : undefined;
  if (costs && !await subscriptionPayoutResiduals(tx,scope,clock,account,costs.cutoffAt,costs.costIds)) return null;
  const proof=consumed.rowCount && !costs ? await subscriptionResiduals(tx,scope,clock,account) : undefined;
  if (proof===null) return null;
  for (const {id,actorId} of agreements) {
    // Use the maker's verified choice even if the invoice worker is late. Never
    // issue an invoice or create a payment as a side effect of a payout run.
    const state=await transitionState(tx,{...scope,actorId},{now:()=>at},id);
    if (costs && state.canStillSettle!=='none') return null;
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
export async function verifyDispatchEvidence(tx:Tx,batchId:string,account:string,clock:Clock,pending?:ResidualCommand) {
  if (pending && pending.batchId!==batchId) throw stale();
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
  const valid=pending ? await pendingResidualEvidence(tx,scope,clock,account,pending)
    : await subscriptionResiduals(tx,scope,clock,account);
  if (!valid) throw stale();
}

// Prove the original account for every opt-in replay, even when the batch
// contains only whole sales. A later hold or open refund blocks a new send
// but does not change which account captured the sale.
async function verifyBoundReplay(tx:Tx,batchId:string,account:string) {
  const {rows:[batch]}=await tx.query<PayoutScope & { orders:string[] }>(`
    SELECT b.maker_id AS "makerId",b.market_id AS "marketId",b.currency,array_agg(p.seller_order_id) AS orders
    FROM payout_batches b JOIN payout_batch_bindings x ON x.batch_id=b.id
    JOIN payout_subscription_checks k ON k.batch_id=b.id AND k.account=$2
    JOIN payout_items i ON i.batch_id=b.id JOIN payables p ON p.id=i.payable_id
    WHERE b.id=$1 GROUP BY b.id`,[batchId,account]);
  if (!batch) throw stale();
  const captures=await payoutCaptures(tx,batch,batch.orders,account);
  const captured=new Set(captures.map(c=>c.orderId));
  if (captures.length!==batch.orders.length || captured.size!==batch.orders.length ||
      batch.orders.some(id=>!captured.has(id))) throw stale();
}

/** Prove the sealed reservation. This alone cannot authorize a send.
 * The sealed amount, ordered slices, account and corrections are immutable.
 * A replay cannot adopt an unbound reservation. */
export async function verifyResidualReservation(tx:Tx,batchId:string,account:string,creating:boolean,pending?:ResidualCommand) {
  if (pending && (creating || pending.batchId!==batchId)) throw stale();
  if (!creating) await verifyBoundReplay(tx,batchId,account);
  const {rows:[partial]}=await tx.query<{valid:boolean}>(`
    SELECT (k.account=$2 AND b.offset_minor=0
      AND subscription_adjustments_match(b,$2)
      AND ((e.allocation_id IS NULL AND s.batch_id IS NULL) OR (e.account=$2 AND s.batch_id IS NOT NULL)
        OR (s.batch_id IS NULL AND e.account=$2 AND e.items_digest=$3 AND EXISTS (
          SELECT FROM payout_execution_commands c WHERE c.allocation_id=b.id AND c.attempt_id=$4)))
      AND NOT EXISTS (
        SELECT FROM payout_items i LEFT JOIN ${frozenPayables} f ON f.batch_id=b.id AND f.payable_id=i.payable_id
        LEFT JOIN maker_adjustments a ON a.id=i.adjustment_id
        WHERE i.batch_id=b.id AND (
          (i.adjustment_id IS NOT NULL AND (a.reason IS NULL OR a.reason NOT IN ('missing_item','order_change')))
          OR (i.payable_id IS NOT NULL AND (
            f.payable_id IS NULL OR f.amount_minor+coalesce((
              SELECT sum(adj.amount_minor) FROM payout_items adj JOIN maker_adjustments m ON m.id=adj.adjustment_id
              WHERE adj.batch_id=b.id AND m.seller_order_id=f.seller_order_id
            ),0)<=0
            -- 043 verifies every settled position. A standalone paid journal
            -- cannot establish a settlement, including on a whole companion.
            OR (s.batch_id IS NULL AND subscription_source_already_paid(i.payable_id))
          ))
        )
      )) AS valid
    FROM payout_batches b LEFT JOIN payout_subscription_checks k ON k.batch_id=b.id
    LEFT JOIN payout_executions e ON e.allocation_id=b.id
    LEFT JOIN payout_settlements s ON s.batch_id=b.id
    WHERE b.id=$1 AND EXISTS (
      SELECT FROM payout_items i WHERE i.batch_id=b.id AND i.subscription_allocation_ids IS NOT NULL
    )`,[batchId,account,pending?.itemsDigest,pending?.attemptId]);
  if (!partial) return verifyWindow(tx,batchId,account);
  if (!partial.valid) throw stale();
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
