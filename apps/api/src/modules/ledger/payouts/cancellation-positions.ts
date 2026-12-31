import type { Tx } from '../../../db/pool';
import { appliedChanges } from '../../reconciliation/money-trail';
import { ACCOUNTS as A } from '../journals';
import { cancelledChangeIds } from './cancelled-changes';
import type { allocationSources } from './eligibility';
import { scopeArgs, type PayoutScope } from './inputs';

// Mirror postJournal: omit zero amounts, keep both sides even when the
// cancellation debits and credits the same maker for the same amount.
function exact(journal: string, lines: string) {
  return `NOT EXISTS (
    SELECT * FROM (VALUES ${lines}) line(account,owner,amount) WHERE line.amount<>0
    EXCEPT ALL SELECT account,owner_id,amount_minor FROM postings WHERE journal_id=${journal}.id
  ) AND ${journal}.posting_count=(SELECT count(*) FROM (VALUES ${lines}) line(account,owner,amount) WHERE line.amount<>0)`;
}

const capture = exact('cap', `
  ('${A.processorClearing}',NULL::uuid,o.total_minor::bigint),
  ('${A.makerPayable}',o.maker_id,-o.maker_payable_minor::bigint),
  ('${A.commissionRevenue}',NULL,-o.commission_minor::bigint),
  ('${A.serviceFeeRevenue}',NULL,-o.service_fee_minor::bigint),
  ('${A.taxPayable}',NULL,-o.tax_minor::bigint)`);
const reversal = exact('j', `
  ('${A.makerPayable}',o.maker_id,o.maker_payable_minor::bigint),
  ('${A.commissionRevenue}',NULL,o.commission_minor::bigint),
  ('${A.serviceFeeRevenue}',NULL,o.service_fee_minor::bigint),
  ('${A.taxPayable}',NULL,o.tax_minor::bigint),
  ('${A.refundObligation}',NULL,-o.total_minor::bigint)`);
const retainedAgainst = (account: string) => exact('j', `
  ('${A.makerPayable}',o.maker_id,o.maker_payable_minor::bigint),
  ('${A.makerPayable}',o.maker_id,-adj.amount_minor::bigint),
  ('${A.taxPayable}',NULL,d.tax_minor::bigint),
  ('${account}',NULL,-d.refund_total_minor::bigint)`);
const fee = exact('f', `
  ('${A.processingExpense}',NULL::uuid,a.fee_minor::bigint),
  ('${A.processorClearing}',NULL::uuid,-a.fee_minor::bigint)`);
const cost = exact('cost', `
  ('${A.makerPayable}',o.maker_id,a.fee_minor::bigint),
  ('${A.makerCostRecovery}',NULL,-a.fee_minor::bigint)`);
const refund = exact('j', `
  ('${A.refundObligation}',NULL::uuid,r.amount_minor::bigint),
  ('${A.processorClearing}',NULL::uuid,-r.amount_minor::bigint)`);

// P03-14. Nobody cancels these: support decided that the customer did not come or
// said no, the food expired, and the order ended by itself. The empty actor is
// accepted only here, with the decision, the closed attempt and the expired hold.
const byItself = `d.trigger_kind IN ('customer_no_show','customer_undelivered')`;
const endedByItself = `d.actor_id IS NULL AND d.refund_total_minor=0
  AND CASE o.method WHEN 'pickup' THEN o.cancel_reason='customer_pickup_cancel'
    WHEN 'delivery' THEN o.cancel_reason='customer_delivery_cancel_after_dispatch'
      AND o.dispatched_at<=d.decided_at AND d.departure_id IS NOT NULL
    ELSE false END
  AND EXISTS (SELECT FROM handoff_attempts t
    JOIN LATERAL (SELECT e.* FROM attempt_events e WHERE e.attempt_id=t.id AND e.kind='reviewed'
      ORDER BY (e.details->>'decision')::int DESC LIMIT 1) said ON true
    WHERE t.seller_order_id=o.id AND t.departure_id IS NOT DISTINCT FROM d.departure_id
      AND NOT EXISTS (SELECT FROM handoff_attempts later WHERE later.seller_order_id=o.id AND later.sequence>t.sequence)
      AND t.result=CASE d.trigger_kind WHEN 'customer_no_show' THEN 'no_show' ELSE 'refused' END
      AND t.reason='customer' AND t.resolved_at=d.decided_at AND t.disposition='expired' AND t.site_verified
      AND said.details->>'result'=t.result AND said.details->>'fault'='customer' AND said.occurred_at<=d.decided_at
      AND said.actor_id<>o.customer_id AND said.actor_id<>(SELECT person_id FROM makers WHERE id=o.maker_id)
      AND (SELECT min((e.details->>'holdUntil')::timestamptz) FROM attempt_events e
        WHERE e.attempt_id=t.id AND e.kind IN ('reviewed','hold'))<=d.decided_at)`;

interface Evidence {
  orderId: string;
  baseId: string;
  full: boolean;
  late: boolean;
  fundsMinor: number;
  requiredMinor: string;
  changes: string[];
  priceIds: string[];
  assigned: string | null;
}

type Source = Awaited<ReturnType<typeof allocationSources>>;

// P03-FIX-6. A settled discount without new terms never makes a cancelled
// delivery payable. Before departure its refund can cover delivery and leave
// a balance for Finance. After departure the posted price-only debit itself
// requires review. In either case leave only the retained credit out of the
// proposal. Never sign it or suppress a fee, price change or other adjustment.
async function waitingDeliveryCredits(tx: Tx, source: Source, account: string | null, now: Date) {
  const candidates = source.adjustments.filter(a => a.reason === 'customer_late_cancel_retained' &&
    a.backed && a.amountMinor > 0 && a.createdAt <= now && a.journalKind === 'customer_delivery_cancel');
  if (!candidates.length) return [];
  const changes = source.adjustments.filter(a => a.settledOrderChange && a.amountMinor < 0 && a.createdAt <= now);
  const { rows } = await tx.query<{ id: string; orderId: string; partial: boolean }>(`
    SELECT adj.id,o.id AS "orderId",d.trigger_kind='customer_before_departure' AS partial
    FROM maker_adjustments adj
    JOIN seller_orders o ON o.id=adj.seller_order_id AND o.maker_id=adj.maker_id AND o.currency=adj.currency
    JOIN cancel_decisions d ON d.seller_order_id=o.id AND d.decided_at=o.terminal_at
    JOIN order_invoices i ON i.id=d.invoice_id
    JOIN order_agreements g ON g.seller_order_id=o.id AND g.active_invoice_version=i.version
    JOIN journals j ON j.id=d.journal_id AND j.id=adj.journal_id AND j.posted_at=o.terminal_at
      AND j.economic_event_key='customer-delivery-cancel:'||o.id AND j.provider_ref IS NULL
    JOIN order_revisions v ON v.seller_order_id=o.id AND v.state='settling' AND v.base_version=i.version
    JOIN revision_settlements s ON s.revision_id=v.id AND s.amount_minor<0
    WHERE adj.id=ANY($1::uuid[]) AND adj.created_at=j.posted_at AND adj.amount_minor=o.maker_payable_minor-d.delivery_minor
      AND o.status='canceled' AND o.method='delivery' AND o.payment_status='succeeded' AND o.completed_at IS NULL
      AND d.product_minor=0 AND d.service_fee_minor=0 AND ${retainedAgainst(A.revisionUnapplied)}
      AND subscription_change_funded(s,coalesce($2,s.provider_account),$3,NULL::payout_items)
      AND NOT EXISTS (SELECT FROM cancel_decisions other WHERE other.seller_order_id=o.id AND other.id<>d.id)
      AND NOT EXISTS (SELECT FROM reconciliation_exceptions e WHERE e.seller_order_id=o.id AND e.status='open')
      AND NOT EXISTS (SELECT FROM payment_reconciliation_exceptions e WHERE e.seller_order_id=o.id AND e.status='open')
      AND CASE WHEN ${byItself} THEN ${endedByItself} ELSE d.actor_id=o.customer_id END
      AND CASE d.trigger_kind
        WHEN 'customer_before_departure' THEN o.cancel_reason='customer_delivery_cancel_before_dispatch'
          AND o.dispatched_at IS NULL AND d.departure_id IS NULL AND d.delivery_minor=i.delivery_minor
          AND d.tax_minor=CASE WHEN o.tax_minor=0 THEN 0 ELSE
            (SELECT delivery_tax_minor FROM synthetic_order_taxes WHERE seller_order_id=o.id AND o.delivery_minor=d.delivery_minor) END
          AND d.refund_total_minor>0 AND -s.amount_minor::bigint>d.refund_total_minor
          AND s.settled_at<=d.decided_at
          AND (SELECT sum(p.amount_minor) FROM journals j JOIN postings p ON p.journal_id=j.id
            WHERE j.seller_order_id=o.id AND p.account='${A.revisionUnapplied}')=-s.amount_minor::bigint-d.refund_total_minor
          AND NOT EXISTS (SELECT FROM refund_reservations r WHERE r.seller_order_id=o.id
            AND NOT EXISTS (SELECT FROM revision_settlement_links l WHERE l.settlement_id=s.id AND l.refund_reservation_id=r.id))
        ELSE (${byItself} OR (d.trigger_kind='customer_after_departure' AND o.cancel_reason='customer_delivery_cancel_after_dispatch'
          AND o.dispatched_at<=d.decided_at AND d.departure_id IS NOT NULL AND d.refund_total_minor=0))
          AND EXISTS (SELECT FROM ${appliedChanges} x WHERE x.revision_id=v.id AND x.outcome='price_only'
            AND x.adjustment_id=ANY($4::uuid[])) END`, [candidates.map(a => a.adjustmentId), account, now, changes.map(a => a.adjustmentId)]);
  return rows;
}

/** The caller has taken the normal scope, order, attempt and payable locks.
 * A reversal never becomes a payable. Only the independent signed positions
 * below can join an earned whole sale. Recheck the complete set before send. */
export async function cancellationPositions(
  tx: Tx, scope: PayoutScope, source: Source, account: string | null, now: Date, cutoff: Date,
  batchId: string | null = null,
) {
  const signed = new Set<string>();
  const excluded = new Set<string>();
  const deferred = new Map<string, 'held' | 'after_cutoff'>();
  const pendingReductionCredits = new Set<string>();
  const result = { signed, excluded, deferred, pendingReductionCredits };
  if (source.holds.some(h => !h.payableId)) return result;
  const held = new Set(source.holds.map(h => h.payableId));
  const changed = new Set(source.adjustments.map(a => a.orderId));
  const orders = new Map(source.payables.filter(p => {
    if (p.status !== 'reversed' || !changed.has(p.orderId) || !p.captured) return false;
    const matches = source.captures.filter(c => c.orderId === p.orderId);
    return matches.length === 1 && !matches[0].blocked;
  }).map(p => [p.orderId, p]));
  // An unposted settling change is itself an exception. Check for this
  // specific balance before rejecting exceptions from every signed position.
  if (orders.size && batchId === null) {
    for (const row of await waitingDeliveryCredits(tx, source, account, now)) {
      const payable = orders.get(row.orderId);
      if (!payable || held.has(payable.payableId)) continue;
      excluded.add(row.id);
      if (row.partial) pendingReductionCredits.add(row.id);
      orders.delete(row.orderId);
    }
  }
  if (!account?.trim()) return result;
  for (const [id, p] of orders) if (p.exception) orders.delete(id);
  if (!orders.size) return result;

  const { rows } = await tx.query<Evidence>(`
    WITH decisions AS (
      SELECT o.id,o.currency,o.maker_id,o.confirmed_at,o.terminal_at,o.total_minor,
        i.total_minor AS final_minor,d.id AS decision_id,d.refund_total_minor,
        cap.id AS capture_id,j.id AS cancellation_id,f.id AS fee_id,cost.id AS cost_id,
        a.id AS original,adj.id AS base_id,o.cancel_reason='maker_canceled' AS full_refund,
        sent.batch_id AS assigned,adj.created_at>=$7 AS late,p.amount_minor AS original_minor,
        adj.amount_minor AS base_minor,funds.amount_minor AS funds_minor
      FROM seller_orders o
      JOIN payables p ON p.seller_order_id=o.id AND p.maker_id=o.maker_id AND p.currency=o.currency
        AND p.created_at=o.confirmed_at AND p.status='reversed' AND p.reversed_at=o.terminal_at
        AND p.earned_at IS NULL AND p.amount_minor=o.maker_payable_minor
      -- A late cancellation may itself have been captured after the cutoff.
      -- Its latest evidence can justify deferral only, never this run.
      JOIN LATERAL (
        SELECT * FROM payout_signals s WHERE s.payable_id=p.id AND s.kind IN ('available','unavailable')
          AND (s.observed_at<$7 OR (o.terminal_at>=$7 AND s.observed_at<=$6))
        ORDER BY s.observed_at DESC LIMIT 1
      ) funds ON funds.kind='available' AND funds.observed_at BETWEEN p.created_at AND $6
        AND (funds.maker_id,funds.market_id,funds.currency)=(o.maker_id,o.market_id,o.currency)
      JOIN order_agreements g ON g.seller_order_id=o.id
      JOIN cancel_decisions d ON d.seller_order_id=o.id AND d.decided_at=o.terminal_at AND d.created_at=d.decided_at
      JOIN order_invoices i ON i.id=d.invoice_id AND i.version=g.active_invoice_version AND i.issued_at<=d.decided_at
      JOIN payment_attempts a ON a.seller_order_id=o.id AND a.revision_settlement_id IS NULL AND a.status='succeeded'
        AND a.credit_reservation_id IS NULL AND a.amount_minor=o.total_minor AND a.currency=o.currency
        AND (a.provider,a.environment,a.provider_account)=('fake','test',$5)
        AND a.provider_object_id ~ '[^[:space:]]' AND a.dispatched_at BETWEEN a.created_at AND a.resolved_at
        AND a.resolved_at=o.confirmed_at AND a.fee_minor>=0
      JOIN journals cap ON cap.seller_order_id=o.id AND cap.economic_event_key='capture:'||a.id
        AND cap.kind='capture' AND cap.provider_ref=a.provider_object_id AND cap.posted_at=o.confirmed_at
        AND cap.currency=o.currency AND NOT EXISTS (SELECT FROM journals other WHERE other.seller_order_id=o.id
          AND other.kind='capture' AND other.id<>cap.id)
      JOIN journals j ON j.id=d.journal_id AND j.posted_at=o.terminal_at AND j.provider_ref IS NULL
      JOIN maker_adjustments adj ON adj.seller_order_id=o.id AND adj.maker_id=o.maker_id AND adj.currency=o.currency
        AND adj.created_at BETWEEN o.terminal_at AND $6
      LEFT JOIN payout_items sent ON sent.adjustment_id=adj.id
      LEFT JOIN journals f ON f.economic_event_key='fee:'||a.id
      LEFT JOIN journals cost ON cost.id=adj.journal_id AND cost.economic_event_key=adj.adjustment_key
      WHERE current_setting('transaction_isolation') IN ('read committed','read uncommitted')
        AND (o.maker_id,o.market_id,o.currency::text)=($1,$2,$3) AND o.id=ANY($4::uuid[])
        AND o.status='canceled' AND o.payment_status='succeeded' AND o.completed_at IS NULL
        AND o.cancel_requested_at IS NULL AND o.terminal_at BETWEEN o.confirmed_at AND $6
        AND NOT EXISTS (SELECT FROM handoffs h WHERE h.seller_order_id=o.id)
        AND NOT EXISTS (SELECT FROM order_invoices later WHERE later.seller_order_id=o.id AND later.version>i.version)
        AND NOT EXISTS (SELECT FROM cancel_decisions other WHERE other.seller_order_id=o.id AND other.id<>d.id)
        AND NOT EXISTS (SELECT FROM subscription_allocations x WHERE x.payable_id=p.id)
        AND NOT EXISTS (SELECT FROM payout_items x WHERE x.payable_id=p.id)
        AND NOT subscription_source_already_paid(p.id) AND ${capture}
        AND CASE WHEN a.fee_minor=0 THEN f.id IS NULL
          ELSE f.seller_order_id=o.id AND f.kind='processing_fee' AND f.currency=o.currency
            AND f.provider_ref IS NULL AND f.posted_at BETWEEN a.resolved_at AND $6
            AND (f.posted_at<$7 OR o.terminal_at>=$7) AND ${fee} END
        AND NOT EXISTS (SELECT FROM reconciliation_exceptions e JOIN payment_attempts paid ON paid.id=e.payment_attempt_id
          WHERE paid.seller_order_id=o.id AND e.correction_journal_id IS NOT NULL)
        AND CASE WHEN o.cancel_reason='maker_canceled' THEN
          adj.created_at<$7 AND d.trigger_kind IN ('maker','support_for_maker','customer_free')
          AND (d.product_minor,d.service_fee_minor,d.delivery_minor,d.tax_minor)
            =(i.net_product_minor,i.service_fee_minor,i.delivery_minor,i.tax_minor)
          AND j.kind='maker_cancel_reversal' AND j.economic_event_key='maker-cancel:'||o.id AND ${reversal}
          AND adj.reason='unrecovered_processor_cost' AND adj.amount_minor=-a.fee_minor AND a.fee_minor>0
          AND adj.adjustment_key='maker-processor-cost:'||o.id AND cost.kind='maker_processor_cost'
          AND cost.provider_ref IS NULL AND cost.posted_at=adj.created_at AND f.posted_at<=cost.posted_at AND ${cost}
        ELSE
          d.product_minor=0 AND d.service_fee_minor=0
          AND CASE WHEN ${byItself} THEN ${endedByItself} ELSE d.actor_id=o.customer_id AND CASE d.trigger_kind
            WHEN 'customer_pickup' THEN o.cancel_reason='customer_pickup_cancel' AND o.method='pickup' AND d.refund_total_minor=0
            WHEN 'customer_before_departure' THEN o.cancel_reason='customer_delivery_cancel_before_dispatch'
              AND o.method='delivery' AND o.dispatched_at IS NULL AND d.departure_id IS NULL AND d.delivery_minor=i.delivery_minor
              AND d.tax_minor=CASE WHEN o.tax_minor=0 THEN 0 ELSE
                (SELECT delivery_tax_minor FROM synthetic_order_taxes WHERE seller_order_id=o.id AND o.delivery_minor=d.delivery_minor) END
            WHEN 'customer_after_departure' THEN o.cancel_reason='customer_delivery_cancel_after_dispatch'
              AND o.method='delivery' AND o.dispatched_at<=d.decided_at AND d.departure_id IS NOT NULL AND d.refund_total_minor=0
            ELSE false END END
          AND j.kind='customer_delivery_cancel' AND j.economic_event_key='customer-delivery-cancel:'||o.id
          AND adj.journal_id=j.id AND adj.adjustment_key=j.economic_event_key AND adj.created_at=j.posted_at
          AND adj.reason='customer_late_cancel_retained' AND adj.amount_minor=o.maker_payable_minor-d.delivery_minor
          AND adj.amount_minor>0 AND ${retainedAgainst(A.refundObligation)}
        END
    ), changes AS (
      SELECT d.id,x.adjustment_id,x.journal_id,x.maker,s.amount_minor,s.journal_id AS funding_id,l.payment_attempt_id,l.refund_reservation_id
      FROM decisions d JOIN ${appliedChanges} x ON x.order_id=d.id AND x.outcome='activated'
      JOIN order_revisions v ON v.id=x.revision_id AND v.resolved_at=x.applied_at
      JOIN order_invoices i ON i.revision_id=v.id AND i.issued_at=x.applied_at AND i.created_at=i.issued_at
      JOIN revision_votes buyer ON buyer.revision_id=v.id AND buyer.party='customer' AND buyer.decision='approve'
        AND buyer.actor_id=i.customer_approved_by
      JOIN revision_votes maker ON maker.revision_id=v.id AND maker.party='maker' AND maker.decision='approve'
        AND maker.actor_id=i.maker_approved_by
      JOIN revision_settlements s ON s.revision_id=v.id
      JOIN revision_settlement_links l ON l.settlement_id=s.id
      WHERE v.created_at BETWEEN d.confirmed_at AND s.created_at AND x.applied_at BETWEEN s.settled_at AND d.terminal_at
        AND buyer.decided_at BETWEEN v.created_at AND s.created_at AND maker.decided_at BETWEEN v.created_at AND s.created_at
        AND subscription_change_funded(s,$5,d.terminal_at,NULL::payout_items)
    ), returned AS (
      SELECT d.id,r.id AS refund_id,r.amount_minor,j.id AS journal_id
      FROM decisions d JOIN cancel_decision_refunds link ON link.decision_id=d.decision_id
      JOIN refund_reservations r ON r.id=link.refund_reservation_id AND r.payment_attempt_id=d.original
        AND r.credit_minor=0 AND r.created_at=d.terminal_at AND r.settled_at BETWEEN d.terminal_at AND $6
        AND (r.settled_at<$7 OR (d.late AND NOT d.full_refund))
      JOIN refunds f ON f.reservation_id=r.id AND f.status='settled' AND f.settled_at=r.settled_at
        AND (f.provider,f.environment,f.provider_account)=('fake','test',$5) AND f.provider_object_id ~ '[^[:space:]]'
        AND f.created_at>=r.created_at AND f.dispatched_at BETWEEN f.created_at AND f.settled_at
      JOIN journals j ON j.economic_event_key='refund:'||r.id AND j.kind='refund_settled' AND j.currency=d.currency
        AND j.seller_order_id=d.id AND j.provider_ref=f.provider_object_id AND j.posted_at=f.settled_at
      WHERE ${refund}
        AND CASE WHEN d.full_refund THEN r.reason='maker_canceled' AND r.remedy_key='maker-cancel:'||d.id
          ELSE r.reason='customer_delivery_canceled_before_dispatch' AND r.remedy_key='customer-delivery-cancel:'||d.id END
    )
    SELECT d.id AS "orderId",d.base_id AS "baseId",d.full_refund AS "full",d.assigned,d.late,
      d.funds_minor AS "fundsMinor",
      (d.original_minor::bigint+CASE WHEN d.full_refund THEN 0 ELSE greatest(0,price.delta) END)::text AS "requiredMinor",
      ARRAY(SELECT c.adjustment_id FROM changes c WHERE c.id=d.id AND c.adjustment_id IS NOT NULL) AS changes,
      ARRAY(SELECT a.id FROM maker_adjustments a WHERE a.seller_order_id=d.id AND a.id<>d.base_id) AS "priceIds"
    FROM decisions d
    CROSS JOIN LATERAL (SELECT coalesce(sum(c.maker),0) AS delta FROM changes c WHERE c.id=d.id) price
    WHERE (d.full_refund OR d.base_minor+price.delta>0)
      AND (d.assigned IS NOT DISTINCT FROM $8::uuid OR
        ($8 IS NULL AND d.full_refund AND EXISTS (
          SELECT FROM payout_subscription_checks x WHERE x.batch_id=d.assigned AND x.account=$5)))
      AND d.final_minor=d.total_minor+coalesce((SELECT sum(c.amount_minor) FROM changes c WHERE c.id=d.id),0)
      AND d.refund_total_minor=coalesce((SELECT sum(r.amount_minor) FROM returned r WHERE r.id=d.id),0)
      AND NOT EXISTS (SELECT FROM refund_reservations r WHERE r.seller_order_id=d.id
        AND NOT EXISTS (SELECT FROM returned x WHERE x.refund_id=r.id)
        AND NOT EXISTS (SELECT FROM changes c WHERE c.refund_reservation_id=r.id))
      AND NOT EXISTS (SELECT FROM payment_attempts a WHERE a.seller_order_id=d.id AND a.id<>d.original
        AND a.status NOT IN ('definite_failure','suppressed') AND (a.fee_minor IS DISTINCT FROM 0 OR
          NOT EXISTS (SELECT FROM changes c WHERE c.payment_attempt_id=a.id)))
      AND NOT EXISTS (SELECT FROM journals j WHERE j.seller_order_id=d.id AND
        (j.posted_at>$6 OR j.currency<>d.currency OR (
          j.id<>d.capture_id AND j.id<>d.cancellation_id AND j.id IS DISTINCT FROM d.fee_id AND j.id<>d.cost_id
          AND NOT (d.full_refund AND j.kind='maker_cancel_changes' AND j.economic_event_key='maker-cancel-changes:'||d.id
            AND EXISTS (SELECT FROM changes c WHERE c.id=d.id))
          AND NOT EXISTS (SELECT FROM changes c WHERE j.id IN (c.journal_id,c.funding_id))
          AND NOT EXISTS (SELECT FROM returned r WHERE r.journal_id=j.id)
          AND NOT EXISTS (SELECT FROM changes c WHERE c.refund_reservation_id IS NOT NULL
            AND j.economic_event_key='refund:'||c.refund_reservation_id))))
      AND NOT EXISTS (SELECT FROM journals j JOIN postings p ON p.journal_id=j.id
        WHERE j.seller_order_id=d.id AND p.account IN ('${A.revisionUnapplied}','${A.refundObligation}')
        GROUP BY p.account,p.owner_id HAVING sum(p.amount_minor)<>0)
      AND NOT EXISTS (SELECT FROM maker_adjustments adj JOIN payout_items item ON item.adjustment_id=adj.id
        WHERE adj.seller_order_id=d.id AND item.batch_id IS DISTINCT FROM $8::uuid AND (NOT d.full_refund OR adj.id<>d.base_id))`,
  [...scopeArgs(scope), [...orders.keys()], account, now, cutoff, batchId]);

  const pairs = await cancelledChangeIds(tx, scope, rows.filter(r => r.full && r.priceIds.length).map(r => r.orderId), now);
  for (const r of rows) {
    const payable = orders.get(r.orderId)!;
    const onHold = held.has(payable.payableId);
    // For a current position use the pre-cutoff observation capped by every
    // subsequent low, even if funding later returned. A discount cannot lower
    // the original coverage requirement. A fee or sealed item cannot defer.
    const funds = r.late ? r.fundsMinor : payable.fundsMinor;
    if (funds === null || BigInt(funds) < BigInt(r.requiredMinor)) continue;
    if (r.full) {
      if (onHold || r.changes.some(id => !pairs.has(id)) || r.priceIds.some(id => !pairs.has(id))) continue;
      for (const id of r.priceIds) excluded.add(id);
    } else {
      if (r.priceIds.length !== r.changes.length || r.priceIds.some(id => !r.changes.includes(id))) continue;
      if (onHold || r.late) {
        if (batchId !== null) continue;
        deferred.set(r.baseId, onHold ? 'held' : 'after_cutoff');
        excluded.add(r.baseId);
        for (const id of r.priceIds) excluded.add(id);
        continue;
      }
      for (const id of r.priceIds) signed.add(id);
    }
    if (r.assigned === batchId) signed.add(r.baseId);
  }
  return result;
}
