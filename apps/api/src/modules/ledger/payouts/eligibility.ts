import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { safeMinor } from '../journals';
import { payoutWindow } from './calendar';
import { lockPayoutScope, scopeArgs, type CycleVersion, type PayoutScope } from './inputs';

interface Payable {
  payableId: string;
  orderId: string;
  amountMinor: number;
  status: 'pending' | 'reversed' | 'earned';
  eligibleAt: Date | null;
  captured: boolean;
  handoff: boolean;
  exception: boolean;
  availabilityRef: string | null;
  fundsAt: Date | null;
  fundsMinor: number | null;
}
interface Hold { reference: string; reason: string; reviewAt: Date | null }
interface Adjustment {
  adjustmentId: string;
  orderId: string | null;
  amountMinor: number;
  reason: string;
  journalKind: string | null;
  backed: boolean;
  createdAt: Date;
}

async function unpaidOrders(tx: Tx, scope: PayoutScope) {
  // Existing handoff, remedies and cancellation lock the order first. Read evidence
  // in a fresh statement after waits. Only examine sources whose orders we locked.
  const { rows } = await tx.query<{ id: string }>(
    `SELECT o.id FROM seller_orders o JOIN payables p ON p.seller_order_id=o.id
     WHERE o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3 AND p.maker_id=$1 AND p.currency=$3
       AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.payable_id=p.id)
     ORDER BY o.id FOR UPDATE OF o`, scopeArgs(scope),
  );
  // A paid import can commit while the first SELECT waits for the sale lock.
  // Exclude the whole order (including subsequent receivable adjustments).
  const { rows: unpaid } = await tx.query<{ orderId: string }>(
    `SELECT p.seller_order_id AS "orderId" FROM payables p
     WHERE p.seller_order_id=ANY($1::uuid[])
       AND NOT EXISTS (SELECT 1 FROM journals j WHERE j.economic_event_key='payout-paid:' || p.id::text)
     ORDER BY p.id FOR UPDATE OF p`, [rows.map(o => o.id)],
  );
  return unpaid.map(p => p.orderId);
}

export async function sources(
  tx: Tx, scope: PayoutScope, orderIds: string[], now: Date, cutoffAt: Date, batchId: string | null = null,
) {
  const args = scopeArgs(scope);
  const { rows: payables } = await tx.query<Payable>(
    `SELECT p.id AS "payableId", p.seller_order_id AS "orderId", p.status,
       p.amount_minor AS "amountMinor", p.eligible_at AS "eligibleAt",
       EXISTS (SELECT 1 FROM journals j JOIN postings t ON t.journal_id=j.id
         WHERE j.seller_order_id=p.seller_order_id AND j.kind='capture' AND j.currency=p.currency
           AND t.owner_id=p.maker_id AND t.account='liability:maker_payable' AND t.amount_minor=-p.amount_minor) AS captured,
       EXISTS (SELECT 1 FROM handoffs h JOIN seller_orders o ON o.id=h.seller_order_id
         WHERE h.seller_order_id=p.seller_order_id AND h.completed_at=p.earned_at AND o.completed_at=h.completed_at
           AND o.status='completed' AND o.payment_status='succeeded') AS handoff,
       (EXISTS (SELECT 1 FROM reconciliation_exceptions e WHERE e.seller_order_id=p.seller_order_id AND e.status='open')
        OR EXISTS (SELECT 1 FROM payment_reconciliation_exceptions e
          WHERE e.seller_order_id=p.seller_order_id AND e.status='open')) AS exception,
       CASE WHEN s.kind='available' THEN s.reference END AS "availabilityRef",
       LEAST(s.amount_minor, later.floor_minor) AS "fundsMinor", s.observed_at AS "fundsAt"
     FROM payables p LEFT JOIN LATERAL (
       SELECT * FROM payout_signals s WHERE s.payable_id=p.id AND s.kind IN ('available','unavailable')
         AND s.maker_id=$1 AND s.market_id=$2 AND s.currency=$3 AND s.observed_at<$5
       ORDER BY observed_at DESC LIMIT 1
     ) s ON true LEFT JOIN LATERAL (
       -- Keep the last pre-cutoff reference. Later observations can reduce its
       -- backing but cannot introduce new funds or restore interrupted coverage.
       SELECT min(CASE WHEN r.kind='available' THEN r.amount_minor ELSE 0 END) AS floor_minor
       FROM payout_signals r WHERE r.payable_id=p.id AND r.kind IN ('available','unavailable')
         AND r.maker_id=$1 AND r.market_id=$2 AND r.currency=$3 AND r.observed_at>=$5
     ) later ON true WHERE p.seller_order_id=ANY($4::uuid[]) ORDER BY p.id`, [...args, orderIds, cutoffAt],
  );
  const { rows: holds } = await tx.query<Hold & { payableId: string | null }>(
    `SELECT h.payable_id AS "payableId", h.reference, h.reason, h.review_at AS "reviewAt" FROM payout_signals h
     WHERE h.maker_id=$1 AND h.market_id=$2 AND h.currency=$3 AND h.kind='hold'
       AND NOT EXISTS (SELECT 1 FROM payout_signals r WHERE r.hold_ref=h.reference AND r.observed_at<=$4)
     ORDER BY h.reference`, [...args, now],
  );
  const { rows: adjustments } = await tx.query<Adjustment>(
    `SELECT a.id AS "adjustmentId", a.seller_order_id AS "orderId", a.amount_minor AS "amountMinor",
       a.reason, a.created_at AS "createdAt", j.kind AS "journalKind",
       EXISTS (SELECT 1 FROM postings p WHERE p.journal_id=j.id AND p.owner_id=a.maker_id
         AND p.account='liability:maker_payable' AND p.amount_minor=-a.amount_minor::bigint
         AND j.economic_event_key=a.adjustment_key) AS backed
     FROM maker_adjustments a LEFT JOIN journals j ON j.id=a.journal_id
     WHERE a.maker_id=$1 AND a.currency=$2 AND a.amount_minor<>0
       AND (a.seller_order_id IS NULL OR a.seller_order_id=ANY($3::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.adjustment_id=a.id AND i.batch_id IS DISTINCT FROM $4)
     ORDER BY a.id`, [scope.makerId, scope.currency, orderIds, batchId],
  );
  return { payables, holds, adjustments };
}

export function classify(p: Payable, held: boolean, enabled: boolean, cutoffAt: Date, now: Date) {
  if (p.status !== 'earned' || !p.eligibleAt || !p.amountMinor) return { state: 'pending', reason: 'not_earned' };
  if (held) return { state: 'held', reason: 'financial_hold' };
  if (!enabled) return { state: 'held', reason: 'destination_unverified' };
  if (!p.captured || !p.handoff || p.exception) return { state: 'held', reason: 'reconciliation' };
  if (p.eligibleAt >= cutoffAt || p.eligibleAt > now) return { state: 'pending', reason: 'eligibility_window' };
  if (!p.availabilityRef || !p.fundsAt || p.fundsAt >= cutoffAt || p.fundsAt > now ||
      p.fundsMinor === null || p.fundsMinor < p.amountMinor) return { state: 'pending', reason: 'provider_unavailable' };
  return { state: 'available', reason: null };
}

export async function inspectPayout(tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date) {
  return inspectLockedPayout(tx, scope, runDate, clock, await lockPayoutScope(tx, scope));
}

export async function inspectLockedPayout(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, market: { timezone: string; enabled: boolean },
) {
  const ids = await unpaidOrders(tx, scope);
  const now = clock();
  const { rows: [cycle] } = await tx.query<CycleVersion & { timezone: string }>(
    `SELECT version, effective_at AS "effectiveAt", timezone, plan, cadence, anchor::text,
       cutoff_days_before AS "cutoffDaysBefore", cutoff_time AS "cutoffTime", run_time AS "runTime",
       minimum_minor AS "minimumMinor" FROM payout_cycles
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND effective_at<=$4 ORDER BY effective_at DESC LIMIT 1`,
    [...scopeArgs(scope), now],
  );
  if (!cycle || cycle.timezone !== market.timezone) throw err.conflict('payout_cycle_required');
  const window = payoutWindow(cycle.timezone, cycle, runDate);
  const { payables, holds, adjustments } = await sources(tx, scope, ids, now, window.cutoffAt);
  const lines = payables.map(p => {
    const relevant = holds.filter(h => !h.payableId || h.payableId === p.payableId)
      .map(({ reference, reason, reviewAt }) => ({ reference, reason, reviewAt }));
    return { ...p, holds: relevant, ...classify(p, relevant.length > 0, market.enabled, window.cutoffAt, now) };
  });
  const available = lines.filter(line => line.state === 'available');
  const byOrder = new Map(lines.map(line => [line.orderId, line]));
  let requiresReview = false;
  const included = adjustments.filter(a => {
    const line = a.orderId && byOrder.get(a.orderId);
    // Paid allocations are excluded at source. Subsequent debt requires a separate,
    // explicitly authorized recovery reservation, never a second blanket deduction.
    if (line && a.backed && a.createdAt <= now) {
      if (line.status === 'earned' && a.journalKind === 'missing_item_refund' &&
          a.reason === 'missing_item' && a.amountMinor < 0) return line.state === 'available';
      if (line.status === 'reversed' && a.journalKind === 'maker_processor_cost' &&
          ['unrecovered_processor_cost', 'processor_cost_correction'].includes(a.reason)) {
        return !line.holds.length && !line.exception && (a.amountMinor < 0 || a.createdAt < window.cutoffAt);
      }
    }
    // Never infer a new payable from positive late-cancellation or unlinked credits.
    if (a.amountMinor < 0) requiresReview = true;
    return false;
  });
  const total = [...available, ...included].reduce((sum, item) => sum + BigInt(item.amountMinor), 0n);
  const backed = available.reduce((sum, p) => sum + BigInt(p.fundsMinor!), 0n);
  if (total > backed) requiresReview = true;
  return { cycle, ...window, now, lines, available, adjustments: included, availableMinor: safeMinor(total), requiresReview };
}
