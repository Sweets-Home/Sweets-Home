import type { Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { ACCOUNTS, postJournal } from '../ledger/journals';
import { requireMakerOrderAccess } from '../orders/maker-actions';
import { lockOrder } from '../orders/repo';
import { refreshRelatedApprovals, relatedRemediesMinor } from './approval-terms';
import { allocateRemedyCash, lockRemedyCapture } from './remedy-cash';

export async function confirmMissingItem(tx: Tx, personId: string, clock: () => Date, input: { orderId: string; lineId: string }) {
  const order = await lockOrder(tx, input.orderId);
  await requireMakerOrderAccess(tx, personId, order, 'share');
  if (order.status !== 'completed') throw err.conflict('missing_item_requires_completed_order', { status: order.status });
  if (order.taxMinor !== 0) throw err.invalid('missing_item_tax_share_not_supported');
  const { rows: [line] } = await tx.query<{ netMinor: number; serviceFeeMinor: number; commissionMinor: number }>(
    `SELECT net_minor AS "netMinor", service_fee_minor AS "serviceFeeMinor", commission_minor AS "commissionMinor"
     FROM item_snapshots WHERE id = $1 AND seller_order_id = $2`, [input.lineId, order.id],
  );
  if (!line) throw err.notFound('line_not_found');
  const { rows: [existing] } = await tx.query<{ owedRemedyId: string; amountMinor: number; refundId: string }>(
    `SELECT id AS "owedRemedyId", amount_minor AS "amountMinor", refund_id AS "refundId"
     FROM owed_remedies WHERE seller_order_id = $1 AND line_id = $2`, [order.id, input.lineId],
  );
  if (existing) return { ...existing, alreadyConfirmed: true };

  const capture = await lockRemedyCapture(tx, order);
  const now = clock();
  const amountMinor = line.netMinor + line.serviceFeeMinor;
  const makerShare = line.netMinor - line.commissionMinor;
  const remedyKey = `missing-item:${order.id}:${input.lineId}`;
  const { refundId } = await allocateRemedyCash(tx, order, capture, { remedyKey, reason: 'missing_item', amountMinor, now });
  const { rows: [{ reservationId }] } = await tx.query<{ reservationId: string }>(
    'SELECT reservation_id AS "reservationId" FROM refunds WHERE id = $1', [refundId],
  );
  const { journalId } = await postJournal(tx, {
    economicEventKey: remedyKey, kind: 'missing_item_refund', sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: makerShare },
      { account: ACCOUNTS.commissionRevenue, amountMinor: line.commissionMinor },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: line.serviceFeeMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: -amountMinor },
    ],
  });
  await tx.query(
    `INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, journal_id, created_at)
     VALUES ($1, $2, $3, $4, $5, 'missing_item', $6, $7)`,
    [remedyKey, order.makerId, order.id, order.currency, -makerShare, journalId, now],
  );
  const { rows: [{ id: owedRemedyId }] } = await tx.query<{ id: string }>(
    `INSERT INTO owed_remedies (remedy_key, seller_order_id, line_id, kind, amount_minor, confirmed_by, reservation_id, refund_id, created_at)
     VALUES ($1, $2, $3, 'missing_item', $4, $5, $6, $7, $8) RETURNING id`,
    [remedyKey, order.id, input.lineId, amountMinor, personId, reservationId, refundId, now],
  );
  await refreshRelatedApprovals(tx, order, await relatedRemediesMinor(tx, order.id), personId, now);
  await recordAudit(tx, { actorId: personId, action: 'remedy.missing_item_confirmed', subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId, after: { lineId: input.lineId, amountMinor }, at: now });
  await notify(tx, { recipientId: order.customerId, eventKey: `refund.missing_item:${remedyKey}`, kind: 'refund.missing_item',
    payload: { orderId: order.id, amountMinor }, now });
  return { owedRemedyId, amountMinor, refundId, alreadyConfirmed: false };
}
