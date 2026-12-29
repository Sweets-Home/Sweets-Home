import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { fakeRef } from '../execution/reference';
import { replayPayout, type PayoutEvent } from '../payout-retry';
import { payoutCaptures } from '../payouts/eligibility';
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
  events: PayoutEvent[]; residual: boolean; settledBy: string | null;
}

export async function batches(tx: Tx, scope: PayoutScope, account: string, finance: boolean, held: Set<string>) {
  const { rows } = await tx.query<Batch>(
    `SELECT b.id AS "batchId", b.version, b.run_date::text AS "runDate", b.cutoff_at AS "cutoffAt",
       b.scheduled_at AS "scheduledAt", b.run_at AS "runAt", b.net_minor AS "netMinor", b.offset_minor AS "offsetMinor",
       r.residual, s.attempt_id AS "settledBy",
       (e.allocation_id IS NULL OR
         (e.maker_id=b.maker_id AND e.market_id=b.market_id AND e.currency=b.currency AND e.amount_minor=b.net_minor
           AND e.run_at=b.run_at AND e.account=$4 AND e.provider='fake' AND e.environment='test'))
         AND (k.batch_id IS NULL OR k.account=$4)
         AND CASE WHEN r.residual THEN k.account=$4 AND x.batch_id IS NOT NULL
           AND b.cutoff_at<b.run_at AND subscription_adjustments_match(b,$4)
           -- Only the completed 043 collection proves the offset claim,
           -- its authorization and both postings on this account.
           AND (b.offset_minor=0 OR (s.batch_id IS NOT NULL AND subscription_offset_matches(b,s,$4)))
           -- Each sale must cover its own signed adjustments before offsets.
           -- A paid journal must belong to the settlement of that exact line.
           AND NOT EXISTS (
             SELECT FROM payout_items i JOIN payables p ON p.id=i.payable_id
             LEFT JOIN journals j ON j.economic_event_key='payout-paid:'||p.id
             LEFT JOIN payout_settlement_lines l ON l.batch_id=b.id AND l.payable_id=p.id
             LEFT JOIN payout_recovery_events paid ON paid.event_id=l.event_id
             CROSS JOIN LATERAL (
               SELECT i.amount_minor+coalesce(sum(adj.amount_minor),0) AS proceeds
               FROM payout_items adj JOIN maker_adjustments a ON a.id=adj.adjustment_id
               WHERE adj.batch_id=b.id AND a.seller_order_id=p.seller_order_id
             ) sale
             WHERE i.batch_id=b.id AND (sale.proceeds<=0 OR CASE
               WHEN s.batch_id IS NULL THEN j.id IS NOT NULL
               ELSE (l.proceeds_minor=sale.proceeds AND paid.journal_id=j.id AND j.provider_ref=s.payout_ref) IS NOT TRUE
             END)
           )
           ELSE true END AS valid,
       (SELECT jsonb_agg(jsonb_build_object('orderId',coalesce(p.seller_order_id,a.seller_order_id),
          'payableId',i.payable_id,'adjustmentId',i.adjustment_id,'amountMinor',i.amount_minor)
          ORDER BY i.position)
        FROM payout_items i LEFT JOIN payables p ON p.id=i.payable_id LEFT JOIN maker_adjustments a ON a.id=i.adjustment_id
        WHERE i.batch_id=b.id) AS items,
       COALESCE((SELECT jsonb_agg(f.event ORDER BY f.ordinal) FROM payout_execution_events f
         WHERE f.allocation_id=e.allocation_id),'[]') AS events
     FROM payout_batches b LEFT JOIN payout_executions e ON e.allocation_id=b.id
     LEFT JOIN payout_subscription_checks k ON k.batch_id=b.id
     LEFT JOIN payout_batch_bindings x ON x.batch_id=b.id
     LEFT JOIN payout_settlements s ON s.batch_id=b.id
     CROSS JOIN LATERAL (SELECT EXISTS (
       SELECT FROM payout_items i WHERE i.batch_id=b.id AND i.subscription_allocation_ids IS NOT NULL
     ) AS residual) r
     WHERE b.maker_id=$1 AND b.market_id=$2 AND b.currency=$3 ORDER BY b.run_at DESC,b.id`,
    [...scopeArgs(scope), account]);

  // A residual batch must have one matching capture on the sealed account
  // for every sale, including whole companions. Current eligibility cannot
  // rewrite history. Migration 043 verifies each paid position at settlement.
  const orders = rows.filter(b => b.residual).flatMap(b => b.items.filter(i => i.payableId).map(i => i.orderId));
  if (orders.length) {
    const captures = await payoutCaptures(tx, scope, orders, account);
    const captured = new Set(captures.map(c => c.orderId));
    if (captures.length !== orders.length || orders.some(id => !captured.has(id))) {
      throw err.conflict('payout_evidence_mismatch');
    }
  }
  return rows.map(({ events, valid, residual, settledBy, ...batch }) => {
    if (!valid) throw err.conflict('payout_evidence_mismatch');
    const allocation = { allocationId: batch.batchId, amountMinor: batch.netMinor, currency: scope.currency };
    let history;
    try {
      history = replayPayout(allocation, events);
    } catch {
      throw err.conflict('payout_evidence_mismatch');
    }
    if (residual && history.settledBy !== settledBy) throw err.conflict('payout_evidence_mismatch');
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
