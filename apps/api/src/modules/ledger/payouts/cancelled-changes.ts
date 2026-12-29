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

/**
 * A reversed price split alone does not prove the buyer was paid back.
 * Start with the single unblocked fulfillment capture on each locked sale.
 * Check every additional charge and every refund before testing the split.
 */
export async function refundedChangeIds(
  tx: Tx, scope: PayoutScope, candidates: { orderId: string; paymentAttemptId: string }[], now: Date, account: string,
): Promise<ReadonlySet<string>> {
  if (!candidates.length) return new Set();
  const { rows } = await tx.query<{ id: string }>(`
    WITH sales AS (
      SELECT o.id,o.currency,o.confirmed_at,o.terminal_at,o.total_minor,o.customer_id,d.original
      FROM unnest($1::uuid[],$2::uuid[]) d(id,original)
      JOIN seller_orders o ON o.id=d.id
      JOIN payables p ON p.seller_order_id=o.id AND p.created_at=o.confirmed_at
      JOIN order_agreements g ON g.seller_order_id=o.id
      JOIN journals j ON j.seller_order_id=o.id AND j.economic_event_key='maker-cancel:'||o.id
        AND j.kind='maker_cancel_reversal' AND j.posted_at=o.terminal_at AND j.provider_ref IS NULL
      WHERE o.completed_at IS NULL AND o.cancel_requested_at IS NULL
        AND NOT EXISTS (SELECT FROM handoffs h WHERE h.seller_order_id=o.id)
        AND NOT EXISTS (SELECT FROM order_invoices i WHERE i.seller_order_id=o.id AND i.version>g.active_invoice_version)
        AND NOT EXISTS (SELECT FROM subscription_allocations a WHERE a.payable_id=p.id)
        AND NOT EXISTS (SELECT FROM payout_items i WHERE i.payable_id=p.id)
        AND NOT subscription_source_already_paid(p.id)
        -- This exception is for cash with no outstanding balance, including
        -- processing costs and any subsequent fee corrections. Never net
        -- different accounts, owners or orders against one another.
        AND NOT EXISTS (
          SELECT FROM journals h JOIN postings l ON l.journal_id=h.id
          WHERE h.seller_order_id=o.id GROUP BY l.account,l.owner_id HAVING sum(l.amount_minor)<>0)
    ), charges AS (
      SELECT a.id,o.id AS order_id,a.amount_minor,a.id=o.original AS original,o.terminal_at
      FROM sales o JOIN payment_attempts a ON a.seller_order_id=o.id
      JOIN payment_customers c ON c.person_id=o.customer_id AND c.provider=a.provider AND c.customer_ref=a.customer_ref
      JOIN journals j ON j.economic_event_key='capture:'||a.id AND j.provider_ref=a.provider_object_id
        AND j.seller_order_id=o.id AND j.posted_at=a.resolved_at
      WHERE a.provider='fake' AND a.environment='test' AND a.provider_account=$3 AND a.currency=o.currency
        AND a.status='succeeded' AND a.fee_minor=0 AND a.credit_reservation_id IS NULL
        AND a.provider_object_id ~ '[^[:space:]]' AND a.dispatched_at BETWEEN a.created_at AND a.resolved_at
        -- Require a reported zero and an effective zero per attempt (payments/fees.ts).
        AND 0=(SELECT coalesce(sum(p.amount_minor),0) FROM reconciliation_exceptions e
          JOIN postings p ON p.journal_id=e.correction_journal_id
          WHERE e.payment_attempt_id=a.id AND p.account='${ACCOUNTS.processingExpense}')
        AND a.resolved_at BETWEEN o.confirmed_at AND o.terminal_at AND NOT manual_refund_disputed(a.id)
        AND EXISTS (SELECT FROM postings p WHERE p.journal_id=j.id AND p.owner_id IS NULL
          AND p.account='${ACCOUNTS.processorClearing}' AND p.amount_minor=a.amount_minor)
        AND CASE WHEN a.id=o.original THEN j.kind='capture' AND a.revision_settlement_id IS NULL
            AND a.amount_minor=o.total_minor AND a.resolved_at=o.confirmed_at
          ELSE j.kind='revision_topup' AND j.posting_count=2 AND EXISTS (
            SELECT FROM revision_settlement_links l JOIN revision_settlements s ON s.id=l.settlement_id
            JOIN order_invoices i ON i.revision_id=s.revision_id
            JOIN postings p ON p.journal_id=j.id AND p.account='${ACCOUNTS.revisionUnapplied}'
              AND p.owner_id IS NULL AND p.amount_minor=-a.amount_minor
            WHERE l.payment_attempt_id=a.id AND s.id=a.revision_settlement_id AND s.journal_id=j.id
              AND s.settled_at=a.resolved_at AND s.settled_at<=i.issued_at AND s.evidence->>'attemptId'=a.id::text
              AND (s.provider,s.environment,s.provider_account,s.provider_ref)
                =(a.provider,a.environment,a.provider_account,a.provider_object_id))
          END
    ), returned AS (
      SELECT r.id,r.payment_attempt_id,r.amount_minor
      FROM charges a JOIN refund_reservations r ON r.payment_attempt_id=a.id
      JOIN refunds f ON f.reservation_id=r.id AND f.status='settled' AND f.settled_at=r.settled_at
        AND f.provider='fake' AND f.environment='test' AND f.provider_account=$3
        AND f.provider_object_id ~ '[^[:space:]]' AND r.created_at<=f.created_at
        AND f.dispatched_at BETWEEN f.created_at AND f.settled_at
      JOIN journals j ON j.economic_event_key='refund:'||r.id AND j.kind='refund_settled'
        AND j.seller_order_id=a.order_id AND j.provider_ref=f.provider_object_id AND j.posted_at=f.settled_at
      WHERE r.credit_minor=0 AND r.settled_at BETWEEN r.created_at AND $4 AND j.posting_count=2
        AND NOT EXISTS (
          VALUES ('${ACCOUNTS.refundObligation}',r.amount_minor::bigint),
                 ('${ACCOUNTS.processorClearing}',-r.amount_minor::bigint)
          EXCEPT SELECT p.account,p.amount_minor FROM postings p WHERE p.journal_id=j.id AND p.owner_id IS NULL)
        AND CASE r.reason
          WHEN 'maker_canceled' THEN r.created_at=a.terminal_at AND r.remedy_key='maker-cancel:'||a.order_id||
            CASE WHEN a.original THEN '' ELSE ':'||a.id END
          WHEN 'order_change_reduction' THEN a.original AND EXISTS (
            SELECT FROM revision_settlement_links l JOIN revision_settlements s ON s.id=l.settlement_id
            JOIN order_invoices i ON i.revision_id=s.revision_id
            JOIN journals d ON d.id=s.journal_id AND d.kind='revision_reduction' AND d.economic_event_key=r.remedy_key
              AND d.posted_at=r.created_at AND d.provider_ref IS NULL AND d.posting_count=2
            WHERE l.refund_reservation_id=r.id AND r.remedy_key='revision:'||s.revision_id
              AND s.settled_at=r.settled_at AND s.settled_at<=i.issued_at AND s.amount_minor=-r.amount_minor
              AND s.evidence->>'reservationId'=r.id::text
              AND NOT EXISTS (
                VALUES ('${ACCOUNTS.revisionUnapplied}',r.amount_minor::bigint),
                       ('${ACCOUNTS.refundObligation}',-r.amount_minor::bigint)
                EXCEPT SELECT p.account,p.amount_minor FROM postings p WHERE p.journal_id=d.id AND p.owner_id IS NULL)
              AND (s.provider,s.environment,s.provider_account,s.provider_ref)
                =(f.provider,f.environment,f.provider_account,f.provider_object_id))
          ELSE false END
    )
    SELECT o.id FROM sales o
    WHERE EXISTS (SELECT FROM charges a WHERE a.id=o.original)
      AND NOT EXISTS (SELECT FROM payment_attempts a WHERE a.seller_order_id=o.id
        AND a.status NOT IN ('definite_failure','suppressed') AND NOT EXISTS (SELECT FROM charges c WHERE c.id=a.id))
      AND NOT EXISTS (SELECT FROM refund_reservations r WHERE r.seller_order_id=o.id
        AND NOT EXISTS (SELECT FROM returned b WHERE b.id=r.id))
      AND NOT EXISTS (SELECT FROM charges a WHERE a.order_id=o.id AND a.amount_minor IS DISTINCT FROM
        (SELECT sum(r.amount_minor) FROM returned r WHERE r.payment_attempt_id=a.id))`,
  [candidates.map(c => c.orderId), candidates.map(c => c.paymentAttemptId), account, now]);
  return cancelledChangeIds(tx, scope, rows.map(r => r.id), now);
}
