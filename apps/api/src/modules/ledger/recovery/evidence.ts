import type { Tx } from '../../../db/pool';
import { lockActorAuthority, requireAnyRole } from '../../identity/actor';
import { lockOrder } from '../../orders/repo';
import { getAttempt } from '../../payments/attempts';
import { check, type Fact, type Proof, type RecoveryEvent, type RecoveryScope, type RefundProof } from './replay';

export interface HistoryEntry extends Fact {
  recordedAt: Date;
  journalId: string | null;
}

/** Use the same order → capture lock order as F3. All evidence and totals
 * are read in new statements after any competing transaction commits. */
export async function lockSale(tx: Tx, scope: RecoveryScope, actorId: string, clock = () => new Date()) {
  const order = await lockOrder(tx, scope.sellerOrderId);
  const capture = await getAttempt(tx, scope.paymentAttemptId, true);
  check(order.status === 'completed' && order.paymentStatus === 'succeeded'
    && order.makerId === scope.makerId && order.marketId === scope.marketId && order.currency === scope.currency
    && capture.status === 'succeeded' && capture.provider === 'fake' && capture.environment === 'test'
    && capture.account === scope.account && capture.providerObjectId === scope.chargeRef
    && capture.sellerOrderId === order.id && capture.amountMinor === order.totalMinor && capture.currency === order.currency,
  'Recovery scope must match the completed fake sale');
  const { actor, now } = await lockActorAuthority(tx, actorId, clock);
  requireAnyRole(actor, ['FIN'], scope.marketId);
  const original = await tx.query(
    `SELECT 1 FROM journals j JOIN payment_customers c ON c.person_id=$1 AND c.provider='fake'
       AND c.customer_ref=$2
     WHERE j.economic_event_key=$3 AND j.kind='capture' AND j.provider_ref=$4
       AND j.seller_order_id=$5 AND j.currency=$6`,
    [order.customerId, capture.customerRef, 'capture:' + capture.id, scope.chargeRef, order.id, scope.currency]);
  check(original.rowCount === 1, 'Missing verified capture journal');
  const { rows: history } = await tx.query<HistoryEntry>(
    `SELECT event,proof,journal_id AS "journalId",recorded_at AS "recordedAt" FROM payout_recovery_events
     WHERE payment_attempt_id=$1 ORDER BY sequence`, [capture.id]);
  const { rows: refunds } = await tx.query<RefundProof>(
    `SELECT r.id AS "refundId",rr.id AS "reservationId",r.provider_object_id AS "refundRef",
        rr.amount_minor AS "amountMinor",j.id AS "settlementJournalId"
     FROM refund_reservations rr
     LEFT JOIN refunds r ON r.reservation_id=rr.id AND r.status='settled' AND r.settled_at=rr.settled_at
       AND r.provider='fake' AND r.environment='test' AND r.provider_account=$2
     LEFT JOIN journals j ON j.economic_event_key='refund:' || rr.id::text AND j.kind='refund_settled'
       AND j.seller_order_id=rr.seller_order_id AND j.currency=rr.currency AND j.provider_ref=r.provider_object_id
     WHERE rr.payment_attempt_id=$1 AND rr.settled_at IS NOT NULL ORDER BY rr.id`,
    [capture.id, scope.account]);
  check(refunds.every(r => r.refundRef && r.settlementJournalId), 'Incomplete refund settlement evidence');
  // The grant locks prevent revocation, but not expiry during a later lock wait.
  const requireCurrentFinance = () => {
    const at = clock();
    const grants = actor.grants.filter(g => !g.expiresAt || at < g.expiresAt);
    requireAnyRole({ ...actor, grants }, ['FIN'], scope.marketId);
  };
  requireCurrentFinance();
  return { order, now, history, refunds, requireCurrentFinance };
}

type Sale = Awaited<ReturnType<typeof lockSale>>;

// 042 validates the reservation under the payable lock and prevents
// later allocations. Read the original amount and exact slice list again for
// the bridge and recovery, without consulting today's subscription eligibility.
export const frozenPayables = `(
  SELECT i.batch_id,i.payable_id,i.amount_minor,i.subscription_allocation_ids,
    p.seller_order_id,p.amount_minor AS original_minor
  FROM payout_items i JOIN payables p ON p.id=i.payable_id
  CROSS JOIN LATERAL (
    SELECT array_agg(a.id ORDER BY a.offset_minor) AS ids,coalesce(sum(a.amount_minor),0) AS used
    FROM subscription_allocations a WHERE a.payable_id=i.payable_id
  ) slices
  WHERE i.subscription_allocation_ids IS NOT DISTINCT FROM slices.ids
    AND i.amount_minor>0 AND i.amount_minor+slices.used=p.amount_minor
)`;

async function verifyPaid(tx: Tx, scope: RecoveryScope, sale: Sale, e: Extract<RecoveryEvent, {kind: 'paid'}>) {
  const paidAt = new Date(e.paidAt);
  // Only a line of the exact verified scheduler settlement may discharge an
  // adjusted payable or share its provider group with an offset.
  const { rows: [settlement] } = await tx.query<{ batchId: string; offsetMinor: number; valid: boolean }>(
    `SELECT s.batch_id AS "batchId",l.offset_minor AS "offsetMinor",
       CASE WHEN EXISTS (SELECT FROM payout_items r WHERE r.batch_id=b.id AND r.subscription_allocation_ids IS NOT NULL)
       THEN l.event_id='settlement:'||l.payable_id AND $7=b.id||':'||l.payable_id
         AND EXISTS (SELECT FROM payout_executions x JOIN payout_subscription_checks k ON k.batch_id=x.allocation_id
           WHERE x.allocation_id=b.id AND k.account=x.account AND x.account=$8)
         AND l.proceeds_minor=i.amount_minor::bigint+coalesce((
           SELECT sum(adj.amount_minor) FROM payout_items adj JOIN maker_adjustments a ON a.id=adj.adjustment_id
           WHERE adj.batch_id=b.id AND a.seller_order_id=i.seller_order_id
         ),0)
       ELSE true END AS valid
     FROM payout_settlements s JOIN payout_settlement_lines l USING(batch_id)
     JOIN payout_batches b ON b.id=s.batch_id
     JOIN ${frozenPayables} i ON i.batch_id=b.id AND i.payable_id=l.payable_id
     WHERE l.event_id=$1 AND l.payable_id=$2 AND s.payout_ref=$3 AND s.observed_at=$4
       AND b.net_minor=$5 AND l.proceeds_minor=$6`,
    [e.id, e.payableId, e.payoutRef, paidAt, e.payoutMinor, e.amountMinor, e.allocationRef, scope.account]);
  if (settlement) check(settlement.valid, 'Invalid subscription settlement line');
  const eligible = await tx.query(
    `SELECT 1 FROM payables p WHERE id=$1 AND seller_order_id=$2 AND maker_id=$3 AND currency=$4
       AND status='earned' AND eligible_at <= $5 AND amount_minor=$6
       AND ($7::boolean OR (NOT EXISTS (SELECT 1 FROM maker_adjustments WHERE seller_order_id=$2 AND created_at <= $5)
         AND NOT EXISTS (SELECT 1 FROM payout_items i JOIN payout_batch_bindings x USING(batch_id) WHERE i.payable_id=p.id)))
     FOR UPDATE`, [e.payableId, scope.sellerOrderId, scope.makerId, scope.currency, paidAt,
      sale.order.makerPayableMinor, !!settlement]);
  check(eligible.rowCount === 1 && (settlement || e.amountMinor === sale.order.makerPayableMinor) && paidAt <= sale.now,
    'Payout does not match an eligible unadjusted payable');

  const group = [e.payoutRef, scope.makerId, scope.marketId, scope.currency, scope.account, paidAt, e.payoutMinor];
  await tx.query(
    `INSERT INTO payout_recovery_groups (payout_ref,maker_id,market_id,currency,account,paid_at,amount_minor)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, group);
  const locked = await tx.query(
    `SELECT 1 FROM payout_recovery_groups WHERE payout_ref=$1 AND maker_id=$2 AND market_id=$3
       AND currency=$4 AND account=$5 AND paid_at=$6 AND amount_minor=$7 FOR UPDATE`, group);
  check(locked.rowCount === 1, 'Payout group mismatch');
  const { rows: [prior] } = await tx.query(
    `SELECT COALESCE(sum((event->>'amountMinor')::bigint -
       coalesce((proof->'settlement'->>'offsetMinor')::bigint,0)),0)::text AS total
     FROM payout_recovery_events WHERE event->>'payoutRef'=$1`, [e.payoutRef]);
  const cash = e.amountMinor - (settlement?.offsetMinor ?? 0);
  check(BigInt(prior.total) + BigInt(cash) <= BigInt(e.payoutMinor), 'Payout overallocated');
  return settlement ? { settlement: { batchId: settlement.batchId, offsetMinor: settlement.offsetMinor } } : {};
}

export async function verifyEvidence(tx: Tx, scope: RecoveryScope, sale: Sale, e: RecoveryEvent): Promise<Proof> {
  if (e.kind === 'paid') return verifyPaid(tx, scope, sale, e);
  if (e.kind === 'collected' || e.kind === 'failed') {
    const { rows: [binding] } = await tx.query<{ batchId: string; payoutRef: string | null }>(
      `SELECT b.id AS "batchId", s.payout_ref AS "payoutRef"
       FROM payout_batches b JOIN payout_batch_bindings x ON x.batch_id=b.id
       LEFT JOIN payout_settlements s ON s.batch_id=b.id WHERE b.offset_ref=$1`, [e.claimId]);
    if (binding) {
      check(e.kind === 'collected' && binding.payoutRef && e.balanceRef === 'offset:' + binding.payoutRef,
        'Bound offset requires verified payout settlement');
      return { settlement: { batchId: binding.batchId, offsetMinor: e.amountMinor } };
    }
  }
  if (e.kind === 'dispute') return { refundProof: sale.refunds };
  if (e.kind !== 'receivable') return {};

  // Owed remedies link to a reservation. The original attempt may have failed,
  // in which case only the settled successor and its economic journal count.
  const refund = sale.refunds.find(r => r.refundId === e.refundId);
  const paid = sale.history.find(h => h.event.kind === 'paid')?.event;
  check(refund && paid?.kind === 'paid', 'A verified payout and settled refund are required');
  const { rows: [row] } = await tx.query(
    `SELECT -a.amount_minor AS principal,j.id AS journal
     FROM refund_reservations rr
     JOIN owed_remedies o ON o.reservation_id=rr.id AND o.seller_order_id=rr.seller_order_id
       AND o.kind='missing_item' AND o.amount_minor=rr.amount_minor AND o.remedy_key=rr.remedy_key
     JOIN item_snapshots l ON l.id=o.line_id AND l.seller_order_id=o.seller_order_id
       AND l.net_minor+l.service_fee_minor=o.amount_minor
     JOIN maker_adjustments a ON a.adjustment_key=o.remedy_key AND a.seller_order_id=o.seller_order_id
       AND a.maker_id=$2 AND a.currency=rr.currency AND a.reason='missing_item'
       AND -a.amount_minor=l.net_minor-l.commission_minor
     JOIN journals j ON j.id=a.journal_id AND j.kind='missing_item_refund' AND j.economic_event_key=o.remedy_key
     WHERE rr.id=$1 AND rr.reason='missing_item' AND rr.created_at>$3 AND rr.settled_at>$3`,
    [refund.reservationId, scope.makerId, new Date(paid.paidAt)]);
  check(row && row.principal > 0 && row.principal <= refund.amountMinor, 'Missing post-payout remedy adjustment');
  return { correction: { ...refund, principalMinor: row.principal, adjustmentJournalId: row.journal } };
}
