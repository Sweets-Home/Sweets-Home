import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { fakeRef } from '../execution/reference';
import { replayPayout, type PayoutEvent } from '../payout-retry';
import { scopeArgs, type PayoutScope } from '../payouts/inputs';

// No seller bank receipt feed exists. An internal eligibility date, provider
// status or processor clearing batch supplies neither of these dates.
export const arrival = { expectedBankArrivalAt: null, actualBankArrivalAt: null };

interface Item {
  orderId: string; adjustmentId: string | null; payableId: string | null; amountMinor: number;
}
interface Batch {
  batchId: string; netMinor: number; offsetMinor: number; version: string; runDate: string;
  cutoffAt: Date; runAt: Date; scheduledAt: Date; items: Item[]; valid: boolean;
  events: PayoutEvent[];
}

export async function batches(tx: Tx, scope: PayoutScope, account: string, finance: boolean, held: Set<string>) {
  const { rows } = await tx.query<Batch>(
    `SELECT b.id AS "batchId", b.version, b.run_date::text AS "runDate", b.cutoff_at AS "cutoffAt",
       b.scheduled_at AS "scheduledAt", b.run_at AS "runAt", b.net_minor AS "netMinor", b.offset_minor AS "offsetMinor",
       e.allocation_id IS NULL OR
         (e.maker_id=b.maker_id AND e.market_id=b.market_id AND e.currency=b.currency AND e.amount_minor=b.net_minor
           AND e.run_at=b.run_at AND e.account=$4 AND e.provider='fake' AND e.environment='test') AS valid,
       (SELECT jsonb_agg(jsonb_build_object('orderId',coalesce(p.seller_order_id,a.seller_order_id),
          'payableId',i.payable_id,'adjustmentId',i.adjustment_id,'amountMinor',i.amount_minor)
          ORDER BY i.position)
        FROM payout_items i LEFT JOIN payables p ON p.id=i.payable_id LEFT JOIN maker_adjustments a ON a.id=i.adjustment_id
        WHERE i.batch_id=b.id) AS items,
       COALESCE((SELECT jsonb_agg(f.event ORDER BY f.ordinal) FROM payout_execution_events f
         WHERE f.allocation_id=e.allocation_id),'[]') AS events
     FROM payout_batches b LEFT JOIN payout_executions e ON e.allocation_id=b.id
     WHERE b.maker_id=$1 AND b.market_id=$2 AND b.currency=$3 ORDER BY b.run_at DESC,b.id`,
    [...scopeArgs(scope), account]);

  return rows.map(({ events, valid, ...batch }) => {
    if (!valid) throw err.conflict('payout_evidence_mismatch');
    const allocation = { allocationId: batch.batchId, amountMinor: batch.netMinor, currency: scope.currency };
    let history;
    try {
      history = replayPayout(allocation, events);
    } catch {
      throw err.conflict('payout_evidence_mismatch');
    }
    const paused = history.activeHolds.length > 0 || batch.items.some(i => i.payableId && held.has(i.payableId));
    const attempts = history.attempts.map(({ status, attemptId, replaces, returnRef }) => ({
      status, attemptId, replaces, providerRef: fakeRef(attemptId), balanceReturned: returnRef !== null,
      ...(finance ? { returnRef } : {}),
    }));
    const last = attempts.at(-1);
    const state = last?.status ?? (paused ? 'held' : 'scheduled');
    const nextAction = state === 'paid' ? null
      : state === 'sent' ? 'verify_provider_status'
      : state === 'failed' && !last?.balanceReturned ? 'verify_return'
      : paused ? 'review_hold'
      : state === 'failed' ? history.retryAllowed ? 'finance_review' : 'verify_destination'
      : 'await_run';
    const reason = state === 'failed' ? 'provider_failed' : state === 'held' ? 'financial_hold'
      : state === 'sent' ? 'awaiting_confirmation' : null;
    return { ...batch, attempts, state, reason, providerRef: last?.providerRef ?? null, nextAction, ...arrival };
  });
}
