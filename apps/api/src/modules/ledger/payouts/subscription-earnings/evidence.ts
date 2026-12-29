import type { Tx } from '../../../../db/pool';
import { scopeArgs, type PayoutScope } from '../inputs';

export const fence = (id:string) => 'subscription-allocation:'+id;

interface Slice {
  id:string;
  payableId:string;
  offset:number;
  amount:number;
  verified:boolean;
}

/** The maker and sales are locked. 039 checks the journal, funding sum, scope
 * and disjoint ranges. Also require the original earning receipt and fence.
 * A release of the fence is not a reversal of a journaled deduction. */
export async function allocationEvidence(tx:Tx,scope:PayoutScope,now:Date) {
  const {rows}=await tx.query<Slice>(`
    SELECT x.id,x.payable_id AS "payableId",x.offset_minor AS "offset",x.amount_minor AS amount,
      (r.outcome='settled' AND t.route='earnings' AND r.decided_at=x.recorded_at AND x.recorded_at<=$4
        AND e.invoice_id=r.invoice_id AND e.agreement_id=t.agreement_id AND e.kind='settled'
        AND e.occurred_at=r.decided_at AND e.recorded_at=r.recorded_at AND e.recorded_at<=$4
        AND e.payload->>'settlementId'=r.id::text AND e.payload->>'journalId'=r.journal_id::text
        AND e.payload->>'invoiceId'=r.invoice_id::text AND e.payload->>'status'='settled'
        AND jsonb_typeof(e.payload->'knownRefunds')='array'
        AND e.payload->'portions' @> jsonb_build_array(jsonb_build_object(
          'payableId',x.payable_id,'offsetMinor',x.offset_minor,'amountMinor',x.amount_minor))
        AND EXISTS(SELECT FROM subscription_periods p
          WHERE p.invoice_id=r.invoice_id AND p.settlement_id=r.id AND p.maker_id=$1 AND p.recorded_at<=$4)
        AND EXISTS(SELECT FROM payout_signals h
          WHERE h.reference='subscription-allocation:'||x.id::text AND h.kind='hold'
            AND h.payable_id=x.payable_id AND (h.maker_id,h.market_id,h.currency)=($1,$2,$3)
            AND h.reason='subscription:'||r.invoice_id::text AND h.observed_at=x.recorded_at AND h.review_at IS NULL)
        -- Reservations can commit after waiting on a capture even though their
        -- timestamp predates collection. Require the same evidence as refund review.
        AND NOT EXISTS(SELECT FROM refund_reservations f
          WHERE f.seller_order_id=p.seller_order_id AND NOT (e.payload->'knownRefunds' ? f.id::text)
            AND NOT EXISTS(SELECT FROM subscription_events review
              JOIN subscription_exceptions a ON a.event_id=review.id
              WHERE review.source='subscription.earnings' AND review.kind='refund_review'
                AND review.event_ref='refund:'||f.id::text||':'||r.invoice_id::text
                AND review.invoice_id=r.invoice_id AND review.agreement_id=t.agreement_id
                AND review.payload->>'settlementId'=r.id::text AND review.payload->>'reservationId'=f.id::text
                AND review.occurred_at>=r.decided_at AND review.recorded_at>=review.occurred_at
                AND review.payload->>'allocatedMinor'=x.amount_minor::text
                AND a.reason='post_settlement_refund' AND a.state='resolved' AND a.recorded_at<=$4
                -- 039 ensures contiguous versions. A resolution cannot
                -- predate any preceding review step, even by a millisecond.
                AND NOT EXISTS(SELECT FROM subscription_exceptions step
                  LEFT JOIN subscription_exceptions prior ON prior.event_id=step.event_id
                    AND prior.version=step.previous_version
                  WHERE step.event_id=a.event_id AND (step.version>a.version OR step.reason<>a.reason
                    OR step.recorded_at<coalesce(prior.recorded_at,review.recorded_at)
                    OR (step.version=1 AND step.state<>'open')))))
      ) AS verified
    FROM subscription_allocations x JOIN payables p ON p.id=x.payable_id
    JOIN subscription_results r ON r.id=x.settlement_id
    JOIN subscription_attempts t ON t.id=r.attempt_id
    LEFT JOIN subscription_events e ON e.source='subscription.earnings' AND e.event_ref=t.request_ref
    WHERE x.maker_id=$1 AND x.market_id=$2 AND x.currency=$3
    ORDER BY x.payable_id,x.offset_minor`,[...scopeArgs(scope),now]);

  const used=new Map<string,{amount:number;ids:string[]}>();
  const fences=new Map<string,string>();
  for (const slice of rows) {
    const prior=used.get(slice.payableId) ?? {amount:0,ids:[]};
    if (!slice.verified || prior.amount!==slice.offset) return null;
    prior.amount+=slice.amount;
    prior.ids.push(slice.id);
    used.set(slice.payableId,prior);
    fences.set(fence(slice.id),slice.payableId);
  }
  return {used,fences};
}
