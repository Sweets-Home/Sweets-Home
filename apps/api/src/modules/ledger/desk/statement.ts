import type { Tx } from '../../../db/pool';
import { DomainError, err } from '../../../platform/errors';
import { orderChangeReason } from '../../reconciliation/money-trail';
import { nextPayoutWindow, payoutWindow, type CycleVersion, type PayoutScope } from '../payouts';
import { chargeTimeline, payoutCandidates, payoutDecision } from '../payouts/eligibility';
import { scopeArgs } from '../payouts/inputs';
import { checkWindow } from '../payouts/subscription-cycle';
import { frozenPayables } from '../recovery/evidence';
import { tierReason } from '../tiers/post';
import { safeguards } from './actions';
import { arrival, batches } from './batches';

interface Market { timezone: string; enabled: boolean }
interface Payable {
  payableId: string; orderId: string; amountMinor: number; eligibleAt: Date | null;
  status: 'pending' | 'earned' | 'reversed'; batchId: string | null;
  held: boolean; reviewAt: Date | null; paidRef: string | null; paidJournal: boolean;
  dispute: boolean; frozenMinor: number | null;
}

async function payables(tx: Tx, scope: PayoutScope, account: string, now: Date) {
  return (await tx.query<Payable>(
    `WITH charge_sales AS (
       SELECT id,confirmed_at,completed_at,$5::timestamptz AS as_of,false AS verify_all
       FROM seller_orders WHERE maker_id=$1 AND market_id=$2 AND currency=$3
     ), timeline AS (${chargeTimeline})
     SELECT p.id AS "payableId", o.id AS "orderId", p.status, p.amount_minor AS "amountMinor",
       f.amount_minor AS "frozenMinor", p.eligible_at AS "eligibleAt", i.batch_id AS "batchId", h.held, h.review_at AS "reviewAt",
       j.id IS NOT NULL AS "paidJournal", g.payout_ref AS "paidRef",
       (EXISTS (SELECT 1 FROM payment_attempts a WHERE a.seller_order_id=o.id
         AND a.status='succeeded' AND manual_refund_disputed(a.id))
        OR o.id IN (SELECT seller_order_id FROM timeline WHERE (funded AND timely) IS NOT TRUE)) AS dispute
     FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id
     LEFT JOIN payout_items i ON i.payable_id=p.id
     LEFT JOIN ${frozenPayables} f ON f.batch_id=i.batch_id AND f.payable_id=p.id
     LEFT JOIN journals j ON j.economic_event_key='payout-paid:' || p.id::text
     LEFT JOIN payout_recovery_events r ON r.journal_id=j.id AND r.seller_order_id=o.id AND r.currency=p.currency
       AND r.event->>'kind'='paid' AND r.event->>'payableId'=p.id::text AND j.kind='payout_paid'
       AND j.seller_order_id=o.id AND j.currency=p.currency AND j.provider_ref=r.event->>'payoutRef'
     LEFT JOIN payout_recovery_groups g ON g.payout_ref=j.provider_ref AND r.journal_id IS NOT NULL
       AND g.maker_id=$1 AND g.market_id=$2 AND g.currency=$3 AND g.account=$4
     LEFT JOIN LATERAL (
       SELECT count(*)>0 AS held, min(s.review_at) AS review_at FROM payout_signals s
       WHERE s.maker_id=$1 AND s.market_id=$2 AND s.currency=$3 AND s.kind='hold'
         AND (s.payable_id IS NULL OR s.payable_id=p.id)
         AND NOT EXISTS (SELECT 1 FROM payout_signals x WHERE x.hold_ref=s.reference AND x.observed_at<=$5)
         -- Only the allocation recorded on this exact frozen position has
         -- already been accounted for. Other sale and scope holds still apply.
         AND NOT EXISTS (
           SELECT FROM subscription_allocations a JOIN subscription_results r ON r.id=a.settlement_id
           WHERE a.id=ANY(f.subscription_allocation_ids) AND a.payable_id=s.payable_id
             AND (a.maker_id,a.market_id,a.currency)=($1,$2,$3)
             AND s.reference='subscription-allocation:'||a.id AND s.reason='subscription:'||r.invoice_id
             AND s.observed_at=a.recorded_at AND s.review_at IS NULL
         )
     ) h ON true
     WHERE p.maker_id=$1 AND p.currency=$3 AND o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3
     ORDER BY p.created_at DESC,p.id`, [...scopeArgs(scope), account, now])).rows;
}

// The current run remains open between cutoff and run time, unless already sealed.
function openWindow(zone: string, cycle: CycleVersion, now: Date) {
  const next = nextPayoutWindow(zone, cycle, now);
  if (next.runDate === cycle.anchor) return next;
  const previous = new Date(next.runDate + 'T00:00:00Z');
  previous.setUTCDate(previous.getUTCDate() - (cycle.cadence === 'weekly' ? 7 : 14));
  const prior = payoutWindow(zone, cycle, previous.toISOString().slice(0, 10));
  return now <= prior.runAt ? prior : next;
}

async function schedule(tx: Tx, scope: PayoutScope, market: Market, clock: () => Date, account: string) {
  const now = clock();
  const { rows } = await tx.query<CycleVersion & { timezone: string }>(
    `SELECT DISTINCT ON (effective_at<=$4) version, plan, cadence, effective_at AS "effectiveAt", timezone, anchor::text,
       cutoff_days_before AS "cutoffDaysBefore", cutoff_time AS "cutoffTime", run_time AS "runTime",
       minimum_minor AS "minimumMinor" FROM payout_cycles
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3
     ORDER BY effective_at<=$4, CASE WHEN effective_at<=$4 THEN effective_at END DESC, effective_at`,
    [...scopeArgs(scope), now]);
  const cycle = rows.find(row => row.effectiveAt <= now) ?? null;
  const nextCycle = rows.find(row => row.effectiveAt > now) ?? null;
  const plan = { cycle, nextCycle, validity: undefined };
  if (!cycle) return { ...plan, preview: null, reason: 'cycle_required' };
  if (cycle.timezone !== market.timezone) return { ...plan, preview: null, reason: 'cycle_review' };
  let window;
  try {
    window = openWindow(market.timezone, cycle, now);
    // A prior cycle may have sealed a later date before the current one.
    // Reservations belong to the maker, market and currency across versions.
    const { rows: dates } = await tx.query<{ runDate: string }>(
      `SELECT run_date::text AS "runDate" FROM payout_batches
       WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND run_date>=$4`,
      [...scopeArgs(scope), window.runDate]);
    const reserved = new Set(dates.map(row => row.runDate));
    while (reserved.has(window.runDate)) {
      window = nextPayoutWindow(market.timezone, cycle, window.runAt);
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ...plan, preview: null, reason: 'cycle_review' };
  }
  if (nextCycle && nextCycle.effectiveAt <= window.runAt) {
    return { ...plan, preview: null, reason: 'cycle_transition' };
  }
  // Keep the same decision as inspectLockedPayout, with its expiry for the
  // remaining history reads and the final Finance authority check.
  // After a sale lock wait the old run date may not exist on the new
  // calendar. Restart before payoutCandidates applies that calendar to it.
  const cycleClock = () => {
    const at = clock();
    if (nextCycle && nextCycle.effectiveAt <= at) throw err.conflict('payout_subscription_changed');
    return at;
  };
  const preview = await payoutCandidates(tx, scope, window.runDate, cycleClock, market, account, 'withResiduals');
  if (preview.cycle.version !== cycle.version) throw err.conflict('payout_subscription_changed');
  const validity = await payoutDecision(tx, scope, clock, account, preview, 'preview');
  return { ...plan, preview, reason: null, validity };
}

export async function statement(
  tx: Tx, scope: PayoutScope, market: Market, clock: () => Date, account: string, verifyFinance?: () => Promise<unknown>,
) {
  const read = () => readStatement(tx, scope, market, clock, account, verifyFinance);
  try {
    return await read();
  } catch (error) {
    // Rebuild once under the same maker lock. A second expiry is a conflict.
    if (!(error instanceof DomainError) || error.code !== 'payout_subscription_changed') throw error;
    return read();
  }
}

async function readStatement(
  tx: Tx, scope: PayoutScope, market: Market, clock: () => Date, account: string, verifyFinance?: () => Promise<unknown>,
) {
  const finance = !!verifyFinance;
  const { cycle, nextCycle, preview, reason, validity } = await schedule(tx, scope, market, clock, account);
  const requiresReview = validity === null || preview?.requiresReview;
  // Use the candidate snapshot for releases too. A timed release during
  // consent reads cannot erase a hold that still governs this preview.
  const sources = await payables(tx, scope, account, preview?.now ?? clock());
  const held = new Set(sources.filter(p => p.held || p.dispute).map(p => p.payableId));
  const history = await batches(tx, scope, account, finance, held);
  // A settled source is only an adjustment item in a later batch. A hold
  // on it pauses that batch without rewriting the original paid status.
  const heldOrders = new Set(sources.filter(p => held.has(p.payableId)).map(p => p.orderId));
  for (const batch of history) {
    if (!batch.items.some(i => i.adjustmentId && heldOrders.has(i.orderId))) continue;
    if (batch.state === 'scheduled') {
      batch.state = 'held';
      batch.reason = 'financial_hold';
      batch.nextAction = 'review_hold';
    } else if (batch.state === 'failed' && batch.attempts.at(-1)?.balanceReturned) {
      batch.nextAction = 'review_hold';
    }
  }
  const byId = new Map(history.map(b => [b.batchId, b]));
  const eligibility = new Map(preview?.lines.map(line => [line.payableId, line]));
  const lines = sources.map(p => {
    const batch = p.batchId ? byId.get(p.batchId) : null;
    const check = eligibility.get(p.payableId);
    if (p.batchId && (!batch || p.frozenMinor === null)) throw err.conflict('payout_evidence_mismatch');
    const common = { payableId: p.payableId, orderId: p.orderId, eligibleAt: p.eligibleAt,
      amountMinor: p.frozenMinor ?? (p.status === 'reversed' ? 0 : check?.amountMinor ?? p.amountMinor), reviewAt: p.reviewAt,
      batchId: p.batchId, providerRef: batch?.providerRef ?? p.paidRef, ...arrival };
    if (batch) return { ...common, state: batch.state, reason: batch.reason, nextAction: batch.nextAction };
    if (p.paidRef) return { ...common, state: 'paid', reason: null, nextAction: null };
    if (p.status === 'reversed') return { ...common, state: 'reversed', reason: 'order_reversed', nextAction: null };
    if (p.paidJournal || p.dispute) {
      return { ...common, state: 'held', reason: 'reconciliation', nextAction: 'finance_review' };
    }
    // Only a proven residual has already excluded its exact allocation holds.
    if (p.held && !check?.subscriptionAllocationIds) {
      return { ...common, state: 'held', reason: 'financial_hold', nextAction: 'review_hold' };
    }
    const state = check?.state ?? 'pending';
    if (state === 'available' && validity === null) {
      return { ...common, state: 'held', reason: 'reconciliation', nextAction: 'finance_review' };
    }
    const nextAction = state === 'available' && !requiresReview ? 'await_run'
      : state === 'pending' && check ? 'await_eligibility' : 'finance_review';
    return { ...common, state, reason: check?.reason ?? reason, nextAction };
  });
  // Use the same account, sale corrections and review gate as the provider scheduler.
  const total = preview?.availableMinor ?? 0;
  const included = new Set(preview && !requiresReview ? preview.adjustments.map(a => a.adjustmentId) : []);
  // Explain an excluded credit only when an earned companion could otherwise include it.
  const deferred = !requiresReview && preview?.available.length ? preview.deferred : undefined;
  const adjustments = (await tx.query(
    `SELECT a.id AS "adjustmentId", a.seller_order_id AS "orderId", a.amount_minor AS "amountMinor", a.reason,
       i.batch_id AS "batchId", k.batch_id IS NOT NULL AS sealed
     FROM maker_adjustments a LEFT JOIN payout_items i ON i.adjustment_id=a.id
     LEFT JOIN payout_subscription_checks k ON k.batch_id=i.batch_id
     WHERE a.maker_id=$1 AND a.currency=$3 AND (a.seller_order_id IS NULL OR EXISTS
       (SELECT 1 FROM seller_orders o WHERE o.id=a.seller_order_id AND o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3))
     ORDER BY a.created_at, a.id`, scopeArgs(scope))).rows.map(({ sealed, ...a }) => {
    // Until Finance resolves the rest of a partly applied discount, this
    // credit is history only. It has no signed preview or deferral reason.
    if (!a.batchId && preview?.pendingReductionCredits.has(a.adjustmentId)) return a;
    // A standalone batch can contain fee corrections. Keep its historical
    // cost unflagged so readers don't treat it as an account-backed debit.
    if (a.reason === 'unrecovered_processor_cost') {
      if (a.batchId && !sealed) return a;
    } else if (![tierReason, orderChangeReason, 'customer_late_cancel_retained'].includes(a.reason)) return a;
    return {
      ...a, includedInPreview: !a.batchId && included.has(a.adjustmentId),
      ...(!a.batchId && deferred?.has(a.adjustmentId) ? { deferredReason: deferred.get(a.adjustmentId) } : {}),
    };
  });
  const scheduleReason = reason ?? (requiresReview ? 'finance_review'
    : cycle && total < cycle.minimumMinor ? 'below_minimum' : null);
  const extra = finance ? { safeguards: await safeguards(tx, scope) } : {};
  await verifyFinance?.();
  const at = clock();
  if (validity) checkWindow(validity, at);
  if ((nextCycle && nextCycle.effectiveAt <= at) || (preview && preview.runAt < at)) {
    throw err.conflict('payout_subscription_changed');
  }
  return {
    makerId: scope.makerId, marketId: scope.marketId, currency: scope.currency, timezone: market.timezone,
    cycle, nextCycle, scheduleReason, availableMinor: requiresReview ? 0 : Math.max(0, total),
    nextRun: preview ? { runDate: preview.runDate, cutoffAt: preview.cutoffAt, runAt: preview.runAt } : null,
    lines, adjustments, batches: history, ...extra,
  };
}
