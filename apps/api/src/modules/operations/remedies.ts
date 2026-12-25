import type { Config } from '../../config';
import type { Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { requireMakerOrderAccess } from '../orders/maker-actions';
import { lockOrder, revisionsReady, withoutDropped, type OrderRow } from '../orders/repo';
import { refreshRelatedApprovals, relatedRemediesMinor } from './approval-terms';
import { allocateMissing, type Allocation, type Claim } from './partial-refunds/allocation';
import { allocateRemedyCash, lockRemedyCapture } from './remedy-cash';

/**
 * Does an agreed change affect this order's prices? A missing item is refunded at the line's original price, so an order whose price
 * changed, may still change, or was refunded for less food needs a person first (P03-FIX-6). It ends here with nothing written, and the
 * customer's case stays open. A change that ended without moving money, or whose money was all returned, does not count. The caller holds
 * the order. A refund that already exists never asks.
 */
export async function assertOriginalPrices(tx: Tx, orderId: string): Promise<void> {
  if (!await revisionsReady(tx)) return;
  // Which food, how many and at what price, in any order. Another line layout counts as a difference: the refund works line by line.
  const prices = (side: string) => `ROW(${side}->'totals', (SELECT jsonb_agg(f.food ORDER BY f.food) FROM jsonb_array_elements(${side}->'lines') l
    CROSS JOIN LATERAL jsonb_build_array(l->>'listingId', l->>'optionKey', l->'quantity', l->'unitPriceMinor') f(food)))`;
  const { rowCount } = await tx.query(
    `SELECT 1 FROM order_revisions v WHERE v.seller_order_id = $1 AND ((v.state IN ('settling', 'activated')
         AND (v.delta_minor <> 0 OR ${prices('v.base_agreement')} IS DISTINCT FROM ${prices('v.proposed_snapshot')}))
       -- The original price stayed because the refund for less food failed, and then the bank reported that refund as paid.
       OR (v.state = 'failed' AND EXISTS (SELECT 1 FROM revision_settlements s JOIN revision_settlement_links l ON l.settlement_id = s.id
         WHERE s.revision_id = v.id AND l.refund_reservation_id IS NOT NULL ${await withoutDropped(tx, 'l.refund_reservation_id')})))`, [orderId]);
  if (rowCount) throw err.conflict('order_change_refund_review_required');
}

function responseAllocation(allocation: Allocation) {
  const { quantity, productMinor, discountMinor, serviceFeeMinor, commissionMinor, productTaxMinor, feeTaxMinor } = allocation;
  return { quantity, productMinor, discountMinor, serviceFeeMinor, commissionMinor, taxMinor: productTaxMinor + feeTaxMinor };
}

export async function confirmMissingItem(tx: Tx, personId: string, clock: () => Date, input: Claim, config?: Config) {
  const order = await lockOrder(tx, input.orderId);
  await requireMakerOrderAccess(tx, personId, order, 'share');
  if (order.status !== 'completed') throw err.conflict('missing_item_requires_completed_order', { status: order.status });
  // Legacy recovery callers can only confirm an entire untaxed line, including on receipt replay.
  if (!config && (order.taxMinor !== 0 || input.eventId !== undefined || input.quantity !== undefined)) {
    throw err.forbidden('missing_refund_configuration');
  }
  if (!!input.eventId !== (input.quantity !== undefined)) throw err.invalid('quantity_event_required');
  if (input.eventId) {
    // A new HTTP key must never reinterpret an existing economic event, even across orders.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('missing-event:' || $1, 0))", [input.eventId]);
  }
  const { rows: [existing] } = await tx.query<Allocation & {
    owedRemedyId: string; remedyKey: string; amountMinor: number; refundId: string; orderId: string; lineId: string; confirmedBy: string;
  }>(
    `SELECT id AS "owedRemedyId", remedy_key AS "remedyKey", amount_minor AS "amountMinor", refund_id AS "refundId",
       seller_order_id AS "orderId", line_id AS "lineId", confirmed_by AS "confirmedBy", quantity,
       product_minor AS "productMinor", discount_minor AS "discountMinor", service_fee_minor AS "serviceFeeMinor",
       commission_minor AS "commissionMinor", product_tax_minor AS "productTaxMinor", fee_tax_minor AS "feeTaxMinor"
     FROM owed_remedies WHERE event_id=$3 OR ($3::uuid IS NULL AND event_id IS NULL AND seller_order_id=$1 AND line_id=$2)`,
    [order.id, input.lineId, input.eventId]);
  if (existing) {
    const { owedRemedyId, amountMinor, refundId } = existing;
    if (input.eventId && (existing.quantity !== input.quantity || existing.orderId !== order.id
      || existing.lineId !== input.lineId || existing.confirmedBy !== personId)) throw err.conflict('missing_event_changed');
    // A case decision alone is never maker confirmation. Only the locked
    // maker's whole-line command may attach this independent evidence.
    if (!input.eventId && existing.remedyKey.startsWith('case-debit:')) {
      const now = clock();
      const receipt = await tx.query(
        `INSERT INTO case_maker_confirmations (owed_remedy_id,confirmed_by,confirmed_at)
         VALUES ($1,$2,$3) ON CONFLICT (owed_remedy_id) DO NOTHING`, [owedRemedyId, personId, now]);
      if (receipt.rowCount) {
        await recordAudit(tx, { actorId: personId, action: 'remedy.case_line_confirmed', subjectType: 'seller_order',
          subjectId: order.id, marketId: order.marketId, at: now, after: { owedRemedyId, lineId: input.lineId, amountMinor } });
      }
    }
    return { owedRemedyId, amountMinor, refundId, alreadyConfirmed: true,
      ...(input.eventId ? { allocation: responseAllocation(existing) } : {}) };
  }

  await assertOriginalPrices(tx, order.id);
  const line = await allocateMissing(tx, config, order, input);
  const capture = await lockRemedyCapture(tx, order);
  if ((input.eventId || order.taxMinor) && (config?.PAYMENT_PROVIDER !== 'fake' || !(await tx.query(
    "SELECT 1 FROM payment_attempts WHERE id=$1 AND provider='fake' AND environment='test'", [capture.id],
  )).rowCount)) throw err.conflict('partial_refund_fake_only');
  const now = clock();
  const result = await postMissingObligation(tx, order, capture, input, personId, line, now);
  const { owedRemedyId, amountMinor, refundId, remedyKey } = result;
  await refreshRelatedApprovals(tx, order, await relatedRemediesMinor(tx, order.id), personId, now);
  await recordAudit(tx, { actorId: personId, action: 'remedy.missing_item_confirmed', subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId,
    after: { lineId: input.lineId, eventId: input.eventId, owedRemedyId, amountMinor, allocation: line }, at: now });
  await notify(tx, { recipientId: order.customerId, eventKey: `refund.missing_item:${remedyKey}`, kind: 'refund.missing_item',
    payload: { orderId: order.id, amountMinor }, now });
  return { owedRemedyId, amountMinor, refundId, alreadyConfirmed: false,
    ...(input.eventId ? { allocation: responseAllocation(line) } : {}) };
}

/** Call after authorization, order/capture locks and allocateMissing. Both sources use the
 * same line balance, commission calculation and maker adjustment. Only CASE is discretionary. */
export async function postMissingObligation(tx: Tx, order: OrderRow, capture: Awaited<ReturnType<typeof lockRemedyCapture>>,
  input: Claim, personId: string, line: Allocation, now: Date, caseId?: string) {
  const taxMinor = line.productTaxMinor + line.feeTaxMinor;
  const amountMinor = line.productMinor + line.serviceFeeMinor + taxMinor;
  const makerShare = line.productMinor - line.commissionMinor;
  const remedyKey = caseId ? `case-debit:${caseId}` :
    input.eventId ? `missing-unit:${input.eventId}` : `missing-item:${order.id}:${input.lineId}`;
  const reason = caseId ? 'manual_refund' : 'missing_item';
  const { refundId, created } = await allocateRemedyCash(tx, order, capture, { remedyKey, reason, amountMinor, now });
  if (caseId && !created) throw err.conflict('case_remedy_already_pending');
  const { rows: [{ reservationId }] } = await tx.query<{ reservationId: string }>(
    'SELECT reservation_id AS "reservationId" FROM refunds WHERE id = $1', [refundId],
  );
  const { journalId } = await postJournal(tx, {
    economicEventKey: remedyKey, kind: 'missing_item_refund', sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: makerShare },
      { account: ACCOUNTS.commissionRevenue, amountMinor: line.commissionMinor },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: line.serviceFeeMinor },
      { account: ACCOUNTS.taxPayable, amountMinor: taxMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: -amountMinor },
    ],
  });
  await tx.query(
    `INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, journal_id, created_at)
     VALUES ($1, $2, $3, $4, $5, 'missing_item', $6, $7)`,
    [remedyKey, order.makerId, order.id, order.currency, -makerShare, journalId, now],
  );
  const { rows: [{ id: owedRemedyId }] } = await tx.query<{ id: string }>(
    `INSERT INTO owed_remedies (remedy_key, seller_order_id, line_id, kind, amount_minor, confirmed_by, reservation_id,
       refund_id, created_at, event_id, quantity, product_minor, discount_minor, service_fee_minor, product_tax_minor,
       fee_tax_minor, commission_minor)
     VALUES ($1,$2,$3,'missing_item',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [remedyKey, order.id, input.lineId, amountMinor, personId, reservationId, refundId, now, input.eventId, line.quantity,
      line.productMinor, line.discountMinor, line.serviceFeeMinor, line.productTaxMinor, line.feeTaxMinor, line.commissionMinor],
  );
  return { owedRemedyId, amountMinor, refundId, remedyKey, journalId };
}
