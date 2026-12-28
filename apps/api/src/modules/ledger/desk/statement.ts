import type { Tx } from '../../../db/pool';
import { orderChangeReason } from '../../reconciliation/money-trail';
import { nextPayoutWindow, payoutWindow, type CycleVersion, type PayoutScope } from '../payouts';
import { inspectLockedPayout } from '../payouts/eligibility';
import { scopeArgs } from '../payouts/inputs';
import { tierReason } from '../tiers/post';
import { safeguards } from './actions';
import { arrival, batches } from './batches';

interface Market { timezone: string; enabled: boolean }
interface Payable {
  payableId: string; orderId: string; amountMinor: number; eligibleAt: Date | null;
  status: 'pending' | 'earned' | 'reversed'; batchId: string | null;
  held: boolean; reviewAt: Date | null; paidRef: string | null; paidJournal: boolean;
  dispute: boolean;
}

async function payables(tx: Tx, scope: PayoutScope, account: string, now: Date) {
  return (await tx.query<Payable>(
    `SELECT p.id AS "payableId", o.id AS "orderId", p.status, p.amount_minor AS "amountMinor",
       p.eligible_at AS "eligibleAt", i.batch_id AS "batchId", h.held, h.review_at AS "reviewAt",
       j.id IS NOT NULL AS "paidJournal", g.payout_ref AS "paidRef",
       EXISTS (SELECT 1 FROM payment_attempts a WHERE a.seller_order_id=o.id
         AND a.status='succeeded' AND manual_refund_disputed(a.id)) AS dispute
     FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id
     LEFT JOIN payout_items i ON i.payable_id=p.id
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

async function schedule(tx: Tx, scope: PayoutScope, market: Market, now: Date, account: string) {
  const { rows } = await tx.query<CycleVersion & { timezone: string }>(
    `SELECT DISTINCT ON (effective_at<=$4) version, plan, cadence, effective_at AS "effectiveAt", timezone, anchor::text,
       cutoff_days_before AS "cutoffDaysBefore", cutoff_time AS "cutoffTime", run_time AS "runTime",
       minimum_minor AS "minimumMinor" FROM payout_cycles
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3
     ORDER BY effective_at<=$4, CASE WHEN effective_at<=$4 THEN effective_at END DESC, effective_at`,
    [...scopeArgs(scope), now]);
  const cycle = rows.find(row => row.effectiveAt <= now) ?? null;
  const nextCycle = rows.find(row => row.effectiveAt > now) ?? null;
  const plan = { cycle, nextCycle };
  if (!cycle) return { ...plan, preview: null, reason: 'cycle_required' };
  if (cycle.timezone !== market.timezone) return { ...plan, preview: null, reason: 'cycle_review' };
  let window;
  try {
    window = openWindow(market.timezone, cycle, now);
    if ((await tx.query(
      'SELECT 1 FROM payout_batches WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND run_date=$4',
      [...scopeArgs(scope), window.runDate])).rowCount) {
      window = nextPayoutWindow(market.timezone, cycle, window.runAt);
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ...plan, preview: null, reason: 'cycle_review' };
  }
  if (nextCycle && nextCycle.effectiveAt <= window.runAt) {
    return { ...plan, preview: null, reason: 'cycle_transition' };
  }
  const preview = await inspectLockedPayout(tx, scope, window.runDate, () => now, market, account);
  return { ...plan, preview, reason: null };
}

export async function statement(
  tx: Tx, scope: PayoutScope, market: Market, now: Date, account: string, finance: boolean,
) {
  const { cycle, nextCycle, preview, reason } = await schedule(tx, scope, market, now, account);
  const sources = await payables(tx, scope, account, now);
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
    const common = { payableId: p.payableId, orderId: p.orderId, eligibleAt: p.eligibleAt,
      amountMinor: p.status === 'reversed' ? 0 : p.amountMinor, reviewAt: p.reviewAt,
      batchId: p.batchId, providerRef: batch?.providerRef ?? p.paidRef, ...arrival };
    if (batch) return { ...common, state: batch.state, reason: batch.reason, nextAction: batch.nextAction };
    if (p.paidRef) return { ...common, state: 'paid', reason: null, nextAction: null };
    if (p.status === 'reversed') return { ...common, state: 'reversed', reason: 'order_reversed', nextAction: null };
    if (p.paidJournal || p.batchId || p.dispute) {
      return { ...common, state: 'held', reason: 'reconciliation', nextAction: 'finance_review' };
    }
    if (p.held) return { ...common, state: 'held', reason: 'financial_hold', nextAction: 'review_hold' };
    const check = eligibility.get(p.payableId);
    const state = check?.state ?? 'pending';
    const nextAction = state === 'available' && !preview?.requiresReview ? 'await_run'
      : state === 'pending' && check ? 'await_eligibility' : 'finance_review';
    return { ...common, state, reason: check?.reason ?? reason, nextAction };
  });
  // Use the same account, sale corrections and review gate as the provider scheduler.
  const total = preview?.availableMinor ?? 0;
  const included = new Set(preview && !preview.requiresReview ? preview.adjustments.map(a => a.adjustmentId) : []);
  const adjustments = (await tx.query(
    `SELECT a.id AS "adjustmentId", a.seller_order_id AS "orderId", a.amount_minor AS "amountMinor", a.reason,
       i.batch_id AS "batchId" FROM maker_adjustments a LEFT JOIN payout_items i ON i.adjustment_id=a.id
     WHERE a.maker_id=$1 AND a.currency=$3 AND (a.seller_order_id IS NULL OR EXISTS
       (SELECT 1 FROM seller_orders o WHERE o.id=a.seller_order_id AND o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3))
     ORDER BY a.created_at, a.id`, scopeArgs(scope))).rows.map(a => a.reason !== tierReason && a.reason !== orderChangeReason ? a :
    { ...a, includedInPreview: !a.batchId && included.has(a.adjustmentId) });
  const scheduleReason = reason ?? (preview?.requiresReview ? 'finance_review'
    : cycle && total < cycle.minimumMinor ? 'below_minimum' : null);
  return {
    makerId: scope.makerId, marketId: scope.marketId, currency: scope.currency, timezone: market.timezone,
    cycle, nextCycle, scheduleReason, availableMinor: preview?.requiresReview ? 0 : Math.max(0, total),
    nextRun: preview ? { runDate: preview.runDate, cutoffAt: preview.cutoffAt, runAt: preview.runAt } : null,
    lines, adjustments, batches: history, ...(finance ? { safeguards: await safeguards(tx, scope) } : {}),
  };
}
