import type { Tx } from '../../../../db/pool';
import type { Clock } from '../../../../platform/clock';
import type { ResidualCommand } from '../../execution/store';
import { allocationEvidence } from './evidence';
import { frozenPayables } from '../../recovery/evidence';
import { ACCOUNTS, safeMinor } from '../../journals';
import { orderChangeReason } from '../../../reconciliation/money-trail';
import { cancellationPositions } from '../cancellation-positions';
import { allocationSources, changeMinor, classify, isSaleAdjustment, payoutCaptures, sources, validResidualSales } from '../eligibility';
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
  deductedMinor:number; // Signed net deduction. A sealed price increase is a credit.
  allocatedMinor:number;
  residualMinor:number;
  eligibleMinor:number;
  allocationIds:string[];
  adjustmentIds:string[];
}

// A subscription and a payout may share a sale only through the exact 042
// remainder. Validate every sale in that batch, including whole companions.
// 043 verifies paid lines. Only the explicit dispatch check may also see its
// own uncompleted command. It remains sealed, never a source of new funds.
async function sealedRemainders(tx:Tx,scope:PayoutScope,account:string,now:Date,claims:string[],pending?:ResidualCommand) {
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
          WHERE i.batch_id=b.id AND a.reason NOT IN ('missing_item','order_change'))
        AND ((x.allocation_id IS NULL AND s.batch_id IS NULL)
          OR (s.batch_id IS NULL AND x.account=k.account AND x.allocation_id=$7 AND x.items_digest=$8
            AND EXISTS (SELECT FROM payout_execution_commands c WHERE c.allocation_id=b.id AND c.attempt_id=$9))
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
    WHERE i.payable_id IS NOT NULL`,[...scopeArgs(scope),account,now,claims,
      pending?.batchId,pending?.itemsDigest,pending?.attemptId]);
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

// A reserved fee no longer appears among free adjustments, but its price
// change and reversal remain in history. Only the dispatch of that exact
// whole batch can use the sealed fee to verify the pair. Re-read backing at
// its original cutoff under the same sale locks as the subscription proof.
async function sealedDiscounts(tx:Tx,scope:PayoutScope,now:Date,account:string,batchId:string) {
  const {rows:costs}=await tx.query<{orderId:string;id:string;cutoffAt:Date}>(`
    SELECT a.seller_order_id AS "orderId",a.id,b.cutoff_at AS "cutoffAt"
    FROM payout_batches b JOIN payout_subscription_checks k ON k.batch_id=b.id AND k.account=$4
    JOIN payout_items i ON i.batch_id=b.id JOIN maker_adjustments a ON a.id=i.adjustment_id
    WHERE (b.maker_id,b.market_id,b.currency)=($1,$2,$3) AND b.id=$5 AND b.scheduled_at<=$6
      AND a.reason='unrecovered_processor_cost' AND i.amount_minor=a.amount_minor
      AND NOT EXISTS (SELECT FROM payout_items p WHERE p.batch_id=b.id AND p.subscription_allocation_ids IS NOT NULL)`,
  [...scopeArgs(scope),account,batchId,now]);
  const neutral=new Set<string>();
  if (!costs.length) return neutral;
  const cutoff=costs[0].cutoffAt;
  // Include this batch's own items. A second fee need not have a price
  // change to make it visible among otherwise unallocated adjustments.
  const orders=costs.map(c=>c.orderId);
  const source=await sources(tx,scope,orders,now,cutoff,batchId);
  const captures=await payoutCaptures(tx,scope,orders,account);
  const proof=await cancellationPositions(tx,scope,{...source,captures},account,now,cutoff,batchId);
  if (costs.some(c=>!proof.signed.has(c.id))) return null;
  const charged=new Set(orders);
  for (const a of source.adjustments) {
    if (a.orderId && charged.has(a.orderId) && proof.excluded.has(a.adjustmentId)) neutral.add(a.adjustmentId);
  }
  return neutral;
}

/** Both readers use the scheduler's sale, capture, payable lock order. Only
 * the provider backing and sale eligibility use a calendar cutoff. Deductions,
 * commitments, holds and refund reviews are always read after the waits. */
async function lockedResiduals(tx:Tx, scope:PayoutScope, clock:Clock, account:string, cutoffAt?:Date,
    dispatch?:{batchId:string;pending?:ResidualCommand}) {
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
  const frozen=await sealedRemainders(tx,scope,account,now,[...used.keys()].filter(id=>sealed.has(id)),dispatch?.pending);
  if (!frozen) return null;
  const {verified,recovered}=frozen;
  const cutoff=cutoffAt ?? new Date(now.getTime()+1);
  const source=await allocationSources(tx,scope,ids,now,cutoff,account);
  const {payables,holds,adjustments,captures}=source;
  // Only the payout reader has a cutoff. Leave verified fees on the whole
  // proposal as their own signed positions, never as renewal deductions.
  const costIds=new Set<string>();
  let neutral=new Set<string>();
  if (cutoffAt && used.size && adjustments.some(a=>a.reason==='unrecovered_processor_cost')) {
    const {signed,excluded}=await cancellationPositions(tx,scope,source,account,now,cutoff);
    const charged=new Set<string>();
    for (const a of adjustments) {
      if (a.reason!=='unrecovered_processor_cost') continue;
      if (!a.orderId || !signed.has(a.adjustmentId)) return null;
      costIds.add(a.adjustmentId);
      charged.add(a.orderId);
    }
    // Other excluded rows can be deferred credits. Require the signed
    // processor cost on the same order as each neutral price adjustment.
    for (const a of adjustments) {
      if (a.orderId && charged.has(a.orderId) && excluded.has(a.adjustmentId)) neutral.add(a.adjustmentId);
    }
  } else if (dispatch && !dispatch.pending && adjustments.some(a=>a.reason==='order_change_reversed')) {
    const history=await sealedDiscounts(tx,scope,now,account,dispatch.batchId);
    if (!history) return null;
    neutral=history;
  }
  const deductions=new Map<string,{amount:bigint;ids:string[]}>();
  const pendingDiscounts:PendingDiscount[]=[];
  for (const a of adjustments) {
    if (costIds.has(a.adjustmentId)) continue;
    if (neutral.has(a.adjustmentId) && ((a.reason===orderChangeReason && a.amountMinor<0) ||
        (a.reason==='order_change_reversed' && a.amountMinor>0))) continue;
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
  const payoutSales=new Map<string,(typeof payables)[number]>();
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
    // Renewals never consume an increase. Payouts must cover it on the
    // original sale, before reducing that sale by any subscription slices.
    const available=!receipt && refs.length===1 && !refs[0].blocked && classify(p,held,market.enabled,cutoff,now,
      cutoffAt ? changeMinor(p.orderId,adjustments,now) : 0).state==='available';
    // Even a held or ineligible remainder must keep cross-sale costs out.
    if (costIds.size && prior && (!available || p.amountMinor!==offsetMinor)) return null;
    // A debit can use the last renewable cent while a same-sale credit
    // leaves positive proceeds. 042 still requires a positive original item.
    if (cutoffAt && prior && available && p.amountMinor>offsetMinor) payoutSales.set(payableId,p);
    if (prior) residuals.push({
      payableId,grossMinor:p.amountMinor,deductedMinor:safeMinor(debit?.amount ?? 0n),allocatedMinor:offsetMinor,
      residualMinor:amountMinor,eligibleMinor:available?amountMinor:0,allocationIds:prior.ids,adjustmentIds:debit?.ids ?? [],
    });
    if (available && amountMinor && p.availabilityRef) {
      portions.push({payableId,offsetMinor,amountMinor,availabilityRef:p.availabilityRef});
    }
  }
  if (used.size!==residuals.length || (costIds.size && !portions.length)) return null;
  const eligibleMinor=safeMinor(portions.reduce((sum,p)=>sum+BigInt(p.amountMinor),0n));
  return {balance:{portions,eligibleMinor,residuals},now,payoutSales,adjustments,costIds};
}

// No balance is exposed for a pending execution, even to its own worker.
export async function dispatchResidualEvidence(tx:Tx,scope:PayoutScope,clock:Clock,account:string,batchId:string,pending?:ResidualCommand) {
  return !!await lockedResiduals(tx,scope,clock,account,undefined,{batchId,pending});
}

/** Renewal funding uses current availability, independently of any bank calendar or minimum. */
export async function subscriptionResiduals(tx:Tx,scope:PayoutScope,clock:Clock,account:string) {
  const result=await lockedResiduals(tx,scope,clock,account);
  return result?.balance ?? null;
}

/** Internal payout evidence. A verified whole-sale fee requires no remaining
 * slices and contributes no partial items. The caller owns the calendar,
 * due-renewal decision, minimum and reservation. This read never authorizes a send. */
export async function subscriptionPayoutResiduals(
  tx:Tx,scope:PayoutScope,clock:Clock,account:string,cutoffAt:Date,expectedCosts?:string[],
) {
  if (!account?.trim() || !Number.isFinite(cutoffAt?.getTime())) return null;
  const result=await lockedResiduals(tx,scope,clock,account,cutoffAt);
  if (!result) return null;
  const {balance,now,payoutSales,adjustments,costIds}=result;
  if (expectedCosts && (!costIds.size || costIds.size!==expectedCosts.length ||
      [...costIds].some((id,i)=>id!==expectedCosts[i]))) return null;

  // Renewal eligibility already subtracts each debit. Rebuild payout proceeds
  // from the original remainder so every signed position is counted once.
  const items=[];
  const corrections:typeof adjustments=[];
  for (const r of balance.residuals) {
    const p=payoutSales.get(r.payableId);
    if (!p) continue;
    if (!p.availabilityRef) return null;
    const own=adjustments.filter(a=>a.orderId===p.orderId);
    if (own.some(a=>a.amountMinor<0 && !r.adjustmentIds.includes(a.adjustmentId))) return null;
    const amountMinor=r.grossMinor-r.allocatedMinor;
    const proceedsMinor=safeMinor(own.reduce((sum,a)=>sum+BigInt(a.amountMinor),BigInt(amountMinor)));
    if (proceedsMinor<=0) continue;
    corrections.push(...own);
    items.push({payableId:r.payableId,orderId:p.orderId,availabilityRef:p.availabilityRef,
      amountMinor,subscriptionAllocationIds:r.allocationIds,proceedsMinor,
      adjustments:own.map(({adjustmentId,amountMinor})=>({adjustmentId,amountMinor}))});
  }
  if (items.length && !await validResidualSales(tx,scope,items,corrections,account,now,cutoffAt)) return null;
  const eligibleMinor=safeMinor(items.reduce((sum,item)=>sum+BigInt(item.proceedsMinor),0n));
  return {eligibleMinor,items};
}

/** Preserve the collector's internal response. The proof is for reconciliation,
 * never a substitute for a scheduled batch or authorization to dispatch. */
export async function subscriptionEarnings(tx:Tx,scope:PayoutScope,clock:Clock,account:string) {
  const result=await subscriptionResiduals(tx,scope,clock,account);
  return result && {portions:result.portions,eligibleMinor:result.eligibleMinor};
}
