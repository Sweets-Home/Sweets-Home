import type { Tx } from '../../../../db/pool';
import type { Clock } from '../../../../platform/clock';
import { allocationEvidence } from './evidence';
import { safeMinor } from '../../journals';
import { classify, isSaleAdjustment, payoutCaptures, sources } from '../eligibility';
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

/** Compute released value at observation time, independently of bank calendar or minimum.
 * Locks match the scheduler's sale, capture, payable ordering. All evidence reads follow waits. */
export async function subscriptionResiduals(tx:Tx, scope:PayoutScope, clock:Clock, account:string) {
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
  const cutoff=new Date(now.getTime()+1);
  const {payables,holds,adjustments}=await sources(tx,scope,ids,now,cutoff);
  const captures=await payoutCaptures(tx,scope,ids,account);
  const deductions=new Map<string,{amount:bigint;ids:string[]}>();
  for (const a of adjustments) {
    // A positive correction is not itself a payable slice. Only a settled, journal-backed
    // reduction may be netted here. Unverified and cross-sale offsets require review.
    if (a.amountMinor>=0) continue;
    const sale=payables.find(p=>p.orderId===a.orderId);
    if (!sale || sealed.has(sale.payableId) || !isSaleAdjustment(a,now)) return null;
    // A verified price-only discount can also belong to a cancelled delivery.
    // Without an earned sale to absorb it, keep the whole scope in review.
    if (a.settledOrderChange) {
      if (sale.status!=='earned' || !sale.handoff || !sale.captured) return null;
    } else if (!a.settledMissingItem) return null;
    const debit=deductions.get(sale.payableId) ?? {amount:0n,ids:[]};
    debit.amount-=BigInt(a.amountMinor);
    debit.ids.push(a.adjustmentId);
    deductions.set(sale.payableId,debit);
  }
  const portions:Portion[]=[];
  const residuals:Residual[]=[];
  for (const p of payables.sort((a,b)=>(a.eligibleAt?.getTime() ?? 0)-(b.eligibleAt?.getTime() ?? 0)
      || a.payableId.localeCompare(b.payableId))) {
    const payableId=p.payableId;
    const prior=used.get(payableId);
    if (sealed.has(payableId)) {
      // 017 and 041 permit only full payouts. Two claims on a payable need review.
      if (prior) return null;
      continue;
    }
    const debit=deductions.get(payableId);
    const offsetMinor=prior?.amount ?? 0;
    const remaining=BigInt(p.amountMinor)-BigInt(offsetMinor)-(debit?.amount ?? 0n);
    if (remaining<0n) return null;
    const amountMinor=safeMinor(remaining);
    const held=holds.some(h=>!h.payableId || (h.payableId===payableId && fences.get(h.reference)!==payableId));
    const refs=captures.filter(c=>c.orderId===p.orderId);
    if (prior && refs.length!==1) return null;
    const available=refs.length===1 && !refs[0].blocked && classify(p,held,market.enabled,cutoff,now).state==='available';
    if (prior) residuals.push({
      payableId,grossMinor:p.amountMinor,deductedMinor:safeMinor(debit?.amount ?? 0n),allocatedMinor:offsetMinor,
      residualMinor:amountMinor,eligibleMinor:available?amountMinor:0,allocationIds:prior.ids,adjustmentIds:debit?.ids ?? [],
    });
    if (available && amountMinor && p.availabilityRef) {
      portions.push({payableId,offsetMinor,amountMinor,availabilityRef:p.availabilityRef});
    }
  }
  if (used.size!==residuals.length) return null;
  return {portions,eligibleMinor:safeMinor(portions.reduce((sum,p)=>sum+BigInt(p.amountMinor),0n)),residuals};
}

/** Preserve the collector's internal response. The proof is for reconciliation,
 * never a substitute for a scheduled batch or authorization to dispatch. */
export async function subscriptionEarnings(tx:Tx,scope:PayoutScope,clock:Clock,account:string) {
  const result=await subscriptionResiduals(tx,scope,clock,account);
  return result && {portions:result.portions,eligibleMinor:result.eligibleMinor};
}
