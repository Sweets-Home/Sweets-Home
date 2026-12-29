import type { Tx } from '../../../../db/pool';
import type { Clock } from '../../../../platform/clock';
import { allocationEvidence } from './evidence';
import { frozenPayables } from '../../recovery/evidence';
import { ACCOUNTS, safeMinor } from '../../journals';
import { orderChangeReason } from '../../../reconciliation/money-trail';
import { allocationSources, classify, isSaleAdjustment } from '../eligibility';
import { lockPayoutScope, scopeArgs, type PayoutScope } from '../inputs';

export interface Portion {
  payableId:string;
  offsetMinor:number;
  amountMinor:number;
  availabilityRef:string;
}

export { fence } from './evidence';

// A recovery or unverified debit is a Finance hold. Do not give a subscription priority
// over an obligation by netting it against somebody else's adjustment or tax.
async function blocked(tx:Tx, scope:PayoutScope) {
  return !!(await tx.query(`
    SELECT 1 FROM correction_lines l JOIN seller_orders o ON o.id=l.seller_order_id
      WHERE l.maker_id=$1 AND o.market_id=$2 AND l.currency=$3 AND l.maker_delta_minor<0
        AND NOT EXISTS (SELECT FROM correction_postings p WHERE p.correction_line_id=l.id)
    UNION ALL
    SELECT 1 FROM postings p JOIN journals j ON j.id=p.journal_id
      JOIN seller_orders o ON o.id=j.seller_order_id
      WHERE p.owner_id=$1 AND o.market_id=$2 AND p.currency=$3 AND p.account='asset:maker_receivable'
      GROUP BY o.id HAVING sum(p.amount_minor)<>0
    UNION ALL
    SELECT 1 FROM subscription_exceptions x JOIN subscription_events e ON e.id=x.event_id
      JOIN subscription_invoices i ON i.id=e.invoice_id
      WHERE i.maker_id=$1 AND i.market_id=$2 AND i.currency=$3 AND x.state<>'resolved'
        AND NOT EXISTS (SELECT FROM subscription_exceptions n WHERE n.event_id=x.event_id AND n.version>x.version)
    LIMIT 1`,scopeArgs(scope))).rowCount;
}

interface Residual {
  payableId:string;
  grossMinor:number;
  deductedMinor:number;
  allocatedMinor:number;
  residualMinor:number;
  eligibleMinor:number;
  allocationIds:string[];
  adjustmentIds:string[];
}

// A subscription and a payout may share a sale only through the exact 042
// remainder. Validate every sale in that batch, including whole companions.
// 043 verifies and seals paid lines at commit. Until then only a reservation
// without an execution is supported. Never infer payment from a journal alone.
async function sealedRemainders(tx:Tx,scope:PayoutScope,account:string,now:Date,claims:string[]) {
  const verified=new Map<string,{amount:bigint;ids:string[]}>();
  const recovered=new Set<string>();
  if (!claims.length) return {verified,recovered};
  const {rows}=await tx.query<{id:string;valid:boolean;debit:string;ids:string[];recovery:string|null}>(`
    WITH batches AS MATERIALIZED (
      SELECT b.id,s.payout_ref,paid.id AS recovery
      FROM payout_batches b
      JOIN payout_batch_bindings binding ON binding.batch_id=b.id
      JOIN payout_subscription_checks k ON k.batch_id=b.id AND k.account=$4
      LEFT JOIN payout_executions x ON x.allocation_id=b.id
      LEFT JOIN payout_settlements s ON s.batch_id=b.id
      -- 043 checks the original payout, refund, permission, principal and
      -- both collection postings. Exempt only that exact, fully repaid debit.
      LEFT JOIN LATERAL (
        SELECT a.id FROM payout_recovery_events claim
        JOIN refunds f ON f.id::text=claim.event->>'refundId'
        JOIN refund_reservations rr ON rr.id=f.reservation_id
        JOIN maker_adjustments a ON a.adjustment_key=rr.remedy_key
        JOIN payout_recovery_events r ON r.event_id='collection:'||b.id
        WHERE claim.event_id=b.offset_ref AND r.recorded_at<=$5
          AND b.offset_minor=-a.amount_minor::bigint AND s.batch_id IS NOT NULL
          AND subscription_offset_matches(b,s,k.account)
      ) paid ON true
      WHERE (b.maker_id,b.market_id,b.currency)=($1,$2,$3) AND b.scheduled_at<=$5
        AND b.id IN (SELECT batch_id FROM payout_items WHERE payable_id=ANY($6::uuid[]))
        AND (b.offset_minor=0 OR paid.id IS NOT NULL) AND subscription_adjustments_match(b,k.account)
        AND EXISTS (SELECT FROM payout_items i WHERE i.batch_id=b.id
          HAVING count(*)=b.item_count AND sum(i.amount_minor)=b.net_minor+b.offset_minor)
        AND NOT EXISTS (SELECT FROM payout_items i JOIN maker_adjustments a ON a.id=i.adjustment_id
          WHERE i.batch_id=b.id AND a.reason<>'missing_item')
        AND ((x.allocation_id IS NULL AND s.batch_id IS NULL)
          OR (x.account=k.account AND s.observed_at<=$5))
    )
    SELECT i.payable_id AS id,d.debit::text,d.ids,b.recovery,
      (f.payable_id IS NOT NULL AND f.amount_minor>d.debit
        AND NOT EXISTS (SELECT FROM maker_adjustments a WHERE a.seller_order_id=f.seller_order_id
          AND a.amount_minor<0 AND NOT (a.id=ANY(d.ids))
          -- A later batch can fully recover this specific post-payout debit.
          -- Keep the original proceeds intact and check every other debit.
          AND NOT EXISTS (SELECT FROM batches later WHERE later.id<>b.id AND later.recovery=a.id))
        AND CASE WHEN b.payout_ref IS NULL THEN j.id IS NULL
          ELSE l.event_id='settlement:'||i.payable_id AND r.event->>'kind'='paid' AND r.journal_id=j.id
            AND l.proceeds_minor=f.amount_minor-d.debit AND j.provider_ref=b.payout_ref
            AND j.kind='payout_paid' AND j.posted_at<=$5 END) AS valid
    FROM batches b JOIN payout_items i ON i.batch_id=b.id
    LEFT JOIN ${frozenPayables} f ON f.batch_id=b.id AND f.payable_id=i.payable_id
    LEFT JOIN payout_settlement_lines l ON l.batch_id=b.id AND l.payable_id=i.payable_id
    LEFT JOIN payout_recovery_events r ON r.event_id=l.event_id
    LEFT JOIN journals j ON j.economic_event_key='payout-paid:'||i.payable_id
    CROSS JOIN LATERAL (
      SELECT coalesce(-sum(adj.amount_minor),0) AS debit,coalesce(array_agg(a.id ORDER BY a.id),'{}') AS ids
      FROM payout_items adj JOIN maker_adjustments a ON a.id=adj.adjustment_id
      WHERE adj.batch_id=b.id AND a.seller_order_id=f.seller_order_id
    ) d
    WHERE i.payable_id IS NOT NULL`,[...scopeArgs(scope),account,now,claims]);
  for (const row of rows) {
    if (!row.valid) return null;
    if (row.recovery) recovered.add(row.recovery);
    verified.set(row.id,{amount:BigInt(row.debit),ids:row.ids});
  }
  return claims.every(id=>verified.has(id)) ? {verified,recovered} : null;
}

interface PendingDiscount { id:string; attempt:string }

// sources already verified the agreed totals and exact posting split.
// Before handover require an activated invoice and the matching refund
// of the original capture on this provider account.
async function verifiedDiscounts(tx:Tx,discounts:PendingDiscount[],account:string,now:Date) {
  const active=await tx.query(`
    SELECT DISTINCT a.id FROM unnest($1::uuid[],$2::uuid[]) d(id,attempt)
    JOIN maker_adjustments a ON a.id=d.id
    JOIN seller_orders o ON o.id=a.seller_order_id
    JOIN order_revisions r ON r.seller_order_id=o.id AND a.adjustment_key='revision-applied:'||r.id
    JOIN order_invoices i ON i.revision_id=r.id AND i.seller_order_id=o.id
    JOIN order_agreements g ON g.seller_order_id=o.id AND g.active_invoice_version>=i.version
    JOIN revision_settlements s ON s.revision_id=r.id
    JOIN revision_settlement_links l ON l.settlement_id=s.id
    JOIN refund_reservations b ON b.id=l.refund_reservation_id AND b.payment_attempt_id=d.attempt
    JOIN journals reduction ON reduction.id=s.journal_id AND reduction.kind='revision_reduction'
      AND reduction.economic_event_key=b.remedy_key AND reduction.posted_at=b.created_at
      AND reduction.seller_order_id=o.id AND reduction.currency=o.currency AND reduction.provider_ref IS NULL
    JOIN refunds f ON f.reservation_id=b.id AND f.status='settled'
    JOIN journals j ON j.economic_event_key='refund:'||b.id AND j.kind='refund_settled'
      AND j.seller_order_id=o.id AND j.currency=o.currency AND j.provider_ref=f.provider_object_id
    WHERE o.status='confirmed' AND o.payment_status='succeeded' AND o.confirmed_at<=s.created_at
      AND o.cancel_requested_at IS NULL AND o.terminal_at IS NULL AND o.completed_at IS NULL
      AND NOT EXISTS (SELECT FROM handoffs h WHERE h.seller_order_id=o.id)
      AND r.state='activated' AND r.delta_minor<0 AND r.resolved_at BETWEEN s.settled_at AND $3
      AND i.delta_minor=r.delta_minor AND i.issued_at BETWEEN s.settled_at AND $3
      AND s.evidence->>'reservationId'=b.id::text AND b.remedy_key='revision:'||r.id
      AND b.reason='order_change_reduction' AND b.amount_minor=-r.delta_minor AND b.credit_minor=0
      AND b.created_at BETWEEN s.created_at AND s.settled_at AND b.settled_at=s.settled_at
    -- The sealed journals must each contain exactly their own debit and credit.
    -- The whole refund is cash here because this path excludes credit tender.
      AND reduction.posting_count=2 AND j.posting_count=2 AND NOT EXISTS (
        VALUES (reduction.id,'${ACCOUNTS.revisionUnapplied}', b.amount_minor::bigint),
               (reduction.id,'${ACCOUNTS.refundObligation}',-b.amount_minor::bigint),
               (j.id,'${ACCOUNTS.refundObligation}', b.amount_minor::bigint),
               (j.id,'${ACCOUNTS.processorClearing}',-b.amount_minor::bigint)
        EXCEPT SELECT p.journal_id,p.account,p.amount_minor FROM postings p
          WHERE p.journal_id IN (reduction.id,j.id) AND p.owner_id IS NULL AND p.currency=o.currency)
      AND f.settled_at=b.settled_at AND j.posted_at=f.settled_at
      AND f.provider='fake' AND f.environment='test' AND f.provider_account=$4
      AND (s.provider,s.environment,s.provider_account,s.provider_ref)
        =(f.provider,f.environment,f.provider_account,f.provider_object_id)`,
  [discounts.map(d=>d.id),discounts.map(d=>d.attempt),now,account]);
  return active.rowCount===discounts.length;
}

/** Both readers use the scheduler's sale, capture, payable lock order. Only
 * the provider backing and sale eligibility use a calendar cutoff. Deductions,
 * commitments, holds and refund reviews are always read after the waits. */
async function lockedResiduals(tx:Tx, scope:PayoutScope, clock:Clock, account:string, cutoffAt?:Date) {
  const market=await lockPayoutScope(tx,scope);
  const orders=await tx.query<{id:string}>(
    `SELECT o.id FROM seller_orders o WHERE o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3
       AND EXISTS (SELECT FROM payables p WHERE p.seller_order_id=o.id)
       ORDER BY o.id FOR UPDATE OF o`,scopeArgs(scope));
  const ids=orders.rows.map(o=>o.id);
  for (const table of ['payment_attempts','payables']) {
    await tx.query(`SELECT id FROM ${table} WHERE seller_order_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,[ids]);
  }
  if (await blocked(tx,scope)) return null;
  const {rows:committed}=await tx.query<{id:string}>(
    `SELECT p.id FROM payables p WHERE p.seller_order_id=ANY($1::uuid[]) AND (
       EXISTS(SELECT FROM payout_items x WHERE x.payable_id=p.id)
       OR EXISTS(SELECT FROM journals j WHERE j.economic_event_key='payout-paid:'||p.id::text))`,[ids]);
  const sealed=new Set(committed.map(p=>p.id));
  const now=clock.now();
  const evidence=await allocationEvidence(tx,scope,now);
  if (!evidence) return null;
  const {used,fences}=evidence;
  const frozen=await sealedRemainders(tx,scope,account,now,[...used.keys()].filter(id=>sealed.has(id)));
  if (!frozen) return null;
  const {verified,recovered}=frozen;
  const cutoff=cutoffAt ?? new Date(now.getTime()+1);
  const {payables,holds,adjustments,captures}=await allocationSources(tx,scope,ids,now,cutoff,account);
  const deductions=new Map<string,{amount:bigint;ids:string[]}>();
  const pendingDiscounts:PendingDiscount[]=[];
  for (const a of adjustments) {
    // A missing reversal can leave just a positive price increase. Require
    // the same complete cancellation proof for either sign.
    if (a.reason==='order_change_reversed' || (a.reason===orderChangeReason &&
        payables.some(p=>p.orderId===a.orderId && p.status==='reversed'))) return null;
    // A positive correction is not itself a payable slice. Only a settled,
    // journal-backed reduction may be netted against its own sale.
    if (a.amountMinor>=0) continue;
    const sale=payables.find(p=>p.orderId===a.orderId);
    if (!sale || !isSaleAdjustment(a,now)) return null;
    if (sealed.has(sale.payableId)) {
      if (a.settledMissingItem && recovered.delete(a.adjustmentId)) continue;
      return null;
    }
    // The pending sale cannot fund anything. Still accumulate its debits
    // below so two discounts together can never overdraw the original sale.
    if (a.settledOrderChange && sale.status==='pending') {
      const refs=captures.filter(c=>c.orderId===sale.orderId);
      if (!sale.captured || sale.exception || refs.length!==1 || refs[0].blocked || used.has(sale.payableId)) return null;
      pendingDiscounts.push({id:a.adjustmentId,attempt:refs[0].paymentAttemptId});
    } else if (a.settledOrderChange) {
      if (sale.status!=='earned' || !sale.handoff || !sale.captured) return null;
    } else if (!a.settledMissingItem) return null;
    const debit=deductions.get(sale.payableId) ?? {amount:0n,ids:[]};
    debit.amount-=BigInt(a.amountMinor);
    debit.ids.push(a.adjustmentId);
    deductions.set(sale.payableId,debit);
  }
  if (recovered.size) return null;
  if (pendingDiscounts.length) {
    // Preserve P06-12G's pending-only review. An unrelated earned sale
    // can already be fully reserved, leaving zero free portions to spend.
    if (!payables.some(p=>p.status==='earned') || !await verifiedDiscounts(tx,pendingDiscounts,account,now)) return null;
  }
  const portions:Portion[]=[];
  const residuals:Residual[]=[];
  for (const p of payables.sort((a,b)=>(a.eligibleAt?.getTime() ?? 0)-(b.eligibleAt?.getTime() ?? 0)
      || a.payableId.localeCompare(b.payableId))) {
    const payableId=p.payableId;
    const prior=used.get(payableId);
    const receipt=verified.get(payableId);
    const refs=captures.filter(c=>c.orderId===p.orderId);
    if (receipt && (refs.length!==1 || refs[0].blocked || !p.captured || !p.handoff ||
        p.status!=='earned' || p.exception)) return null;
    if (sealed.has(payableId) && !prior) continue;
    const debit=receipt ?? deductions.get(payableId);
    const offsetMinor=prior?.amount ?? 0;
    const remaining=BigInt(p.amountMinor)-BigInt(offsetMinor)-(debit?.amount ?? 0n);
    if (remaining<0n) return null;
    const amountMinor=safeMinor(remaining);
    const held=holds.some(h=>!h.payableId || (h.payableId===payableId && fences.get(h.reference)!==payableId));
    if (prior && refs.length!==1) return null;
    const available=!receipt && refs.length===1 && !refs[0].blocked && classify(p,held,market.enabled,cutoff,now).state==='available';
    if (prior) residuals.push({
      payableId,grossMinor:p.amountMinor,deductedMinor:safeMinor(debit?.amount ?? 0n),allocatedMinor:offsetMinor,
      residualMinor:amountMinor,eligibleMinor:available?amountMinor:0,allocationIds:prior.ids,adjustmentIds:debit?.ids ?? [],
    });
    if (available && amountMinor && p.availabilityRef) {
      portions.push({payableId,offsetMinor,amountMinor,availabilityRef:p.availabilityRef});
    }
  }
  if (used.size!==residuals.length) return null;
  const eligibleMinor=safeMinor(portions.reduce((sum,p)=>sum+BigInt(p.amountMinor),0n));
  return {balance:{portions,eligibleMinor,residuals},now,payables,adjustments};
}

/** Renewal funding uses current availability, independently of any bank calendar or minimum. */
export async function subscriptionResiduals(tx:Tx,scope:PayoutScope,clock:Clock,account:string) {
  const result=await lockedResiduals(tx,scope,clock,account);
  return result?.balance ?? null;
}

/** Internal evidence for partial payout positions only. The caller owns the calendar,
 * due-renewal decision, minimum and reservation. This read never authorizes a send. */
export async function subscriptionPayoutResiduals(
  tx:Tx,scope:PayoutScope,clock:Clock,account:string,cutoffAt:Date,
) {
  if (!account?.trim() || !Number.isFinite(cutoffAt?.getTime())) return null;
  const result=await lockedResiduals(tx,scope,clock,account,cutoffAt);
  if (!result) return null;
  const {balance,now,payables,adjustments}=result;
  const eligible=balance.residuals.filter(r=>r.eligibleMinor>0);

  // 042 needs the original backing signal and a result recorded no earlier
  // than its decision. Check for corrections missing from sources too, including
  // those another batch claimed. Support only 043's settled missing-item debit.
  const items=[];
  for (const r of eligible) {
    const p=payables.find(p=>p.payableId===r.payableId);
    if (!p?.availabilityRef) return null;
    const debits=adjustments.filter(a=>a.orderId===p.orderId);
    if (debits.some(a=>!a.settledMissingItem || !r.adjustmentIds.includes(a.adjustmentId))) return null;
    items.push({payableId:r.payableId,orderId:p.orderId,availabilityRef:p.availabilityRef,
      amountMinor:r.grossMinor-r.allocatedMinor,subscriptionAllocationIds:r.allocationIds,
      adjustments:debits.map(({adjustmentId,amountMinor})=>({adjustmentId,amountMinor})),proceedsMinor:r.eligibleMinor});
  }
  if (items.length) {
    const invalid=await tx.query(`
      SELECT FROM unnest($1::uuid[],$2::text[]) item(id,ref)
      JOIN payables p ON p.id=item.id
      WHERE NOT EXISTS (SELECT FROM payout_signals s WHERE s.payable_id=p.id AND s.reference=item.ref
        AND s.observed_at>=p.created_at)
      OR EXISTS (SELECT FROM subscription_allocations x JOIN subscription_results r ON r.id=x.settlement_id
        WHERE x.payable_id=p.id AND r.recorded_at<r.decided_at)
      OR EXISTS (
        SELECT FROM maker_adjustments a WHERE a.seller_order_id=p.seller_order_id AND a.amount_minor<>0
          AND (NOT (a.id=ANY($3::uuid[])) OR a.reason<>'missing_item' OR NOT EXISTS (
            SELECT FROM owed_remedies m JOIN refund_reservations rr ON rr.id=m.reservation_id
            JOIN refunds f ON f.reservation_id=rr.id AND f.status='settled' AND f.settled_at=rr.settled_at
            WHERE m.remedy_key=a.adjustment_key AND m.seller_order_id=p.seller_order_id AND m.kind='missing_item'
              AND m.product_minor-m.commission_minor=-a.amount_minor::bigint
              AND rr.seller_order_id=p.seller_order_id AND rr.reason='missing_item' AND rr.amount_minor=m.amount_minor
              AND rr.settled_at<=$4 AND f.provider='fake' AND f.environment='test' AND f.provider_account=$5
          ))) LIMIT 1`,[items.map(i=>i.payableId),items.map(i=>i.availabilityRef),
        eligible.flatMap(r=>r.adjustmentIds),now,account]);
    if (invalid.rowCount) return null;
  }
  const eligibleMinor=safeMinor(items.reduce((sum,item)=>sum+BigInt(item.proceedsMinor),0n));
  return {eligibleMinor,items};
}

/** Preserve the collector's internal response. The proof is for reconciliation,
 * never a substitute for a scheduled batch or authorization to dispatch. */
export async function subscriptionEarnings(tx:Tx,scope:PayoutScope,clock:Clock,account:string) {
  const result=await subscriptionResiduals(tx,scope,clock,account);
  return result && {portions:result.portions,eligibleMinor:result.eligibleMinor};
}
