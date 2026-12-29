import type { Tx } from '../../../db/pool';
import { appliedChanges, orderChangeReason } from '../../reconciliation/money-trail';
import { ACCOUNTS } from '../journals';
import { scopeArgs, type PayoutScope } from './inputs';

/**
 * Return only complete sets of price adjustments undone by postMakerCancelChanges.
 * The caller holds the payout scope, order, payment and payable locks. This proof
 * says nothing about other debts, refund settlement or eligibility to pay out.
 */
export async function cancelledChangeIds(
  tx: Tx, scope: PayoutScope, orderIds: string[], now: Date,
): Promise<ReadonlySet<string>> {
  if (!orderIds.length) return new Set();
  const { rows } = await tx.query<{ ids: string[] }>(`
    WITH reversals AS (
      SELECT o.id AS order_id, p.created_at, p.reversed_at, j.id AS journal_id, j.posting_count, a.id AS adjustment_id
      FROM seller_orders o
      JOIN payables p ON p.seller_order_id=o.id AND p.maker_id=o.maker_id AND p.currency=o.currency
        AND p.status='reversed' AND p.reversed_at=o.terminal_at AND p.earned_at IS NULL
      JOIN journals j ON j.seller_order_id=o.id AND j.economic_event_key='maker-cancel-changes:'||o.id
        AND j.kind='maker_cancel_changes' AND j.currency=o.currency AND j.provider_ref IS NULL AND j.posted_at=o.terminal_at
      JOIN maker_adjustments a ON a.adjustment_key=j.economic_event_key AND a.journal_id=j.id
        AND a.seller_order_id=o.id AND a.maker_id=o.maker_id AND a.currency=o.currency AND a.created_at=j.posted_at
        AND a.reason='order_change_reversed' AND a.amount_minor<>0
      WHERE (o.maker_id,o.market_id,o.currency::text)=($1,$2,$3) AND o.id=ANY($4::uuid[])
        AND o.status='canceled' AND o.cancel_reason='maker_canceled' AND o.payment_status='succeeded' AND o.terminal_at<=$5
        AND NOT EXISTS (SELECT FROM journals other WHERE other.seller_order_id=o.id
          AND other.kind='maker_cancel_changes' AND other.id<>j.id)
    ), originals AS (
      SELECT x.order_id, x.journal_id, x.adjustment_id
      FROM reversals r JOIN ${appliedChanges} x ON x.order_id=r.order_id
        AND x.applied_at BETWEEN r.created_at AND r.reversed_at
      JOIN order_revisions v ON v.id=x.revision_id AND v.resolved_at=x.applied_at
      JOIN order_invoices i ON i.revision_id=x.revision_id AND i.issued_at=x.applied_at
    ), price_sets AS (
      -- Consider every price adjustment on the order, even if already batched.
      -- A missing, extra or allocated member invalidates the entire set.
      SELECT r.order_id, array_agg(a.id) AS ids
      FROM reversals r JOIN maker_adjustments a ON a.seller_order_id=r.order_id
        AND a.reason IN ('${orderChangeReason}','order_change_reversed')
      LEFT JOIN originals x ON x.order_id=r.order_id AND x.adjustment_id=a.id
      LEFT JOIN payout_items b ON b.adjustment_id=a.id
      GROUP BY r.order_id
      HAVING sum(a.amount_minor)=0 AND count(b.batch_id)=0
        AND bool_and(a.id=r.adjustment_id OR x.adjustment_id IS NOT NULL)
    ), expected AS (
      -- Undo the net of each verified account and owner. The buyer's share
      -- becomes a refund obligation. Shares with zero net have no posting.
      SELECT x.order_id, CASE p.account WHEN '${ACCOUNTS.revisionUnapplied}' THEN '${ACCOUNTS.refundObligation}'
        ELSE p.account END AS account, p.owner_id, -sum(p.amount_minor) AS amount
      FROM originals x JOIN postings p ON p.journal_id=x.journal_id
      GROUP BY 1,2,3 HAVING sum(p.amount_minor)<>0
    )
    SELECT s.ids FROM price_sets s JOIN reversals r USING (order_id)
    WHERE NOT EXISTS (SELECT FROM journals j WHERE j.seller_order_id=r.order_id AND j.kind='revision_applied'
      AND NOT EXISTS (SELECT FROM originals x WHERE x.order_id=r.order_id AND x.journal_id=j.id))
      AND r.posting_count=(SELECT count(*) FROM expected e WHERE e.order_id=r.order_id)
      AND r.posting_count=(SELECT count(*) FROM postings p WHERE p.journal_id=r.journal_id)
      AND NOT EXISTS (
        SELECT e.account,e.owner_id,e.amount FROM expected e WHERE e.order_id=r.order_id
        EXCEPT ALL
        SELECT p.account,p.owner_id,p.amount_minor FROM postings p WHERE p.journal_id=r.journal_id
      )`, [...scopeArgs(scope), orderIds, now]);
  return new Set(rows.flatMap(row => row.ids));
}
