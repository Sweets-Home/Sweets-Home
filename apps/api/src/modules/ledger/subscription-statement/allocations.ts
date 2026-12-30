import type { Tx } from '../../../db/pool';
import { resultInScope } from './result-link';
import { scopeArgs, type PayoutScope } from '../payouts/inputs';

interface Allocation {
  invoiceId: string;
  allocationId: string;
  payableId: string;
  orderId: string;
  amountMinor: number;
  offsetMinor: number;
  batchId: string | null;
  payoutMinor: number | null;
  verified: boolean;
}

// Shared by Finance and the maker statement. A frozen payout must carry
// every slice of this payable in offset order, including earlier renewals.
export async function allocations(tx: Tx, scope: PayoutScope, invoiceId?: string) {
  return (await tx.query<Allocation>(`
    SELECT r.invoice_id AS "invoiceId", x.id AS "allocationId", x.payable_id AS "payableId", p.seller_order_id AS "orderId",
      x.amount_minor AS "amountMinor", x.offset_minor AS "offsetMinor",
      b.id AS "batchId", CASE WHEN b.id IS NOT NULL THEN item.amount_minor END AS "payoutMinor",
      (${resultInScope} AND r.outcome='settled' AND t.route='earnings' AND x.recorded_at=r.decided_at
        AND e.payload->>'journalId'=r.journal_id::text AND e.recorded_at=r.recorded_at
        AND e.agreement_id=t.agreement_id AND e.occurred_at=r.decided_at
        AND EXISTS (SELECT FROM payout_signals s WHERE s.payable_id=p.id AND s.kind='available'
          AND (s.maker_id,s.market_id,s.currency)=($1,$2,$3)
          AND s.observed_at BETWEEN p.created_at AND r.decided_at AND s.amount_minor>=p.amount_minor
          AND e.payload->'portions' @> jsonb_build_array(jsonb_build_object(
            'payableId',p.id,'offsetMinor',x.offset_minor,'amountMinor',x.amount_minor,'availabilityRef',s.reference)))
        AND h.observed_at=x.recorded_at AND h.review_at IS NULL
        AND NOT EXISTS (SELECT FROM payout_signals rel WHERE rel.hold_ref=h.reference)
        AND h.reason='subscription:'||r.invoice_id AND h.payable_id=p.id
        AND (h.maker_id,h.market_id,h.currency)=($1,$2,$3)
        AND (item.batch_id IS NULL OR (b.id IS NOT NULL AND b.scheduled_at>=x.recorded_at
          AND (item.subscription_allocation_ids,item.amount_minor)=(
            SELECT array_agg(y.id ORDER BY y.offset_minor),p.amount_minor-sum(y.amount_minor)
            FROM subscription_allocations y WHERE y.payable_id=p.id)))) IS TRUE AS verified
    FROM subscription_allocations x JOIN subscription_results r ON r.id=x.settlement_id
    JOIN subscription_invoices i ON i.id=r.invoice_id AND (i.maker_id,i.market_id,i.currency)=($1,$2,$3)
    JOIN subscription_attempts t ON t.id=r.attempt_id JOIN payables p ON p.id=x.payable_id
    LEFT JOIN subscription_events e ON e.event_ref=t.request_ref AND e.source='subscription.earnings'
      AND e.invoice_id=r.invoice_id AND e.payload->>'settlementId'=r.id::text AND e.kind='settled'
    LEFT JOIN payout_signals h ON h.reference='subscription-allocation:'||x.id AND h.kind='hold'
    LEFT JOIN payout_items item ON item.payable_id=x.payable_id
    LEFT JOIN payout_batches b ON b.id=item.batch_id AND (b.maker_id,b.market_id,b.currency)=($1,$2,$3)
    WHERE (x.maker_id,x.market_id,x.currency)=($1,$2,$3) AND (r.maker_id,r.market_id,r.currency)=($1,$2,$3)
      AND (p.maker_id,p.currency)=($1,$3) AND ($4::uuid IS NULL OR r.invoice_id=$4)
    ORDER BY p.eligible_at,p.id,x.offset_minor`, [...scopeArgs(scope), invoiceId])).rows;
}
