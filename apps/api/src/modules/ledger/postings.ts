import { assertMinor } from '@sah/domain';
import type { Tx } from '../../db/pool';
import type { OrderRow } from '../orders/repo';
import { ACCOUNTS, postJournal } from './journals';

interface CaptureContext {
  order: OrderRow;
  attemptId: string;
  providerRef: string;
  now: Date;
}

/** Post the split for a verified capture on an order the maker can fulfill. */
export function postCaptureJournal(tx: Tx, { order, attemptId, providerRef, now, cardMinor = order.totalMinor }:
  CaptureContext & { cardMinor?: number }) {
  assertMinor(cardMinor, 'card amount');
  if (cardMinor <= 0 || cardMinor > order.totalMinor) throw new RangeError('invalid card contribution');
  return postJournal(tx, {
    economicEventKey: `capture:${attemptId}`, kind: 'capture', sellerOrderId: order.id,
    currency: order.currency, providerRef, now,
    postings: [
      { account: ACCOUNTS.processorClearing, amountMinor: cardMinor },
      { account: 'liability:platform_purchase_credit', ownerId: order.customerId, amountMinor: order.totalMinor - cardMinor },
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: -order.makerPayableMinor },
      { account: ACCOUNTS.commissionRevenue, amountMinor: -order.commissionMinor },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: -order.serviceFeeMinor },
      { account: ACCOUNTS.taxPayable, amountMinor: -order.taxMinor },
    ],
  });
}

/** A capture to return recognizes a refund obligation without revenue or a maker payable. */
export async function postReturnableCaptureJournal(tx: Tx, { order, attemptId, amountMinor, providerRef, now }: CaptureContext & { amountMinor: number }) {
  assertMinor(amountMinor, 'returnable capture amount');
  if (amountMinor <= 0) throw new RangeError('returnable capture amount must be positive');
  return postJournal(tx, {
    economicEventKey: `capture:${attemptId}`, kind: 'capture_to_return', sellerOrderId: order.id,
    currency: order.currency, providerRef, now,
    postings: [
      { account: ACCOUNTS.processorClearing, amountMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: -amountMinor },
    ],
  });
}

export async function postProcessingFee(tx: Tx, { order, attemptId, feeMinor, now }: {
  order: OrderRow; attemptId: string; feeMinor: number; now: Date;
}) {
  assertMinor(feeMinor, 'processing fee');
  if (feeMinor < 0) throw new RangeError('processing fee must be nonnegative');
  return postJournal(tx, {
    economicEventKey: `fee:${attemptId}`, kind: 'processing_fee', sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.processingExpense, amountMinor: feeMinor },
      { account: ACCOUNTS.processorClearing, amountMinor: -feeMinor },
    ],
  });
}

export async function postRefundSettlement(tx: Tx, { refundId, sellerOrderId, currency, amountMinor, providerRef, now }: {
  refundId: string; sellerOrderId: string; currency: string; amountMinor: number; providerRef: string; now: Date;
}) {
  assertMinor(amountMinor, 'refund amount');
  if (amountMinor <= 0) throw new RangeError('refund amount must be positive');
  return postJournal(tx, {
    economicEventKey: `refund:${refundId}`, kind: 'refund_settled', sellerOrderId, currency, providerRef, now,
    postings: [
      { account: ACCOUNTS.refundObligation, amountMinor },
      { account: ACCOUNTS.processorClearing, amountMinor: -amountMinor },
    ],
  });
}

interface RevisionMoney { order: OrderRow; amountMinor: number; now: Date }
const revisionJournal = (tx: Tx, { order, now }: RevisionMoney, economicEventKey: string, kind: string, debit: string, credit: string, amountMinor: number, providerRef: string | null = null) => {
  assertMinor(amountMinor, 'change difference');
  if (amountMinor <= 0) throw new RangeError('change difference must be positive');
  return postJournal(tx, { economicEventKey, kind, sellerOrderId: order.id, currency: order.currency, providerRef, now,
    postings: [{ account: debit, amountMinor }, { account: credit, amountMinor: -amountMinor }] });
};
/** A captured extra payment is owed to nobody in particular until its change is the agreement. It is not revenue and no maker payable. */
export const postRevisionTopup = (tx: Tx, input: RevisionMoney & { attemptId: string; providerRef: string }) =>
  revisionJournal(tx, input, `capture:${input.attemptId}`, 'revision_topup', ACCOUNTS.processorClearing, ACCOUNTS.revisionUnapplied, input.amountMinor, input.providerRef);
/** The change of a captured extra payment never took effect: the whole of it is owed back. */
export const postRevisionReturn = (tx: Tx, input: RevisionMoney & { attemptId: string }) =>
  revisionJournal(tx, input, `revision-return:${input.attemptId}`, 'revision_return', ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation, input.amountMinor);
/** An agreed reduction is owed to the customer before the maker, commission and fee shares of it are worked out. */
export const postRevisionReduction = (tx: Tx, input: RevisionMoney & { revisionId: string }) =>
  revisionJournal(tx, input, `revision:${input.revisionId}`, 'revision_reduction', ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation, input.amountMinor);
/** The bank never returned an agreed reduction and it is no longer owed: the exact reverse. */
export const postRevisionReductionDropped = (tx: Tx, input: RevisionMoney & { revisionId: string }) =>
  revisionJournal(tx, input, `revision-dropped:${input.revisionId}`, 'revision_reduction_dropped', ACCOUNTS.refundObligation, ACCOUNTS.revisionUnapplied, input.amountMinor);

/** Reverse the original order split into one full refund obligation, less an agreed reduction that has already gone back. */
export function postMakerCancelReversal(tx: Tx, { order, now, coveredMinor = 0 }: { order: OrderRow; now: Date; coveredMinor?: number }) {
  return postJournal(tx, {
    economicEventKey: `maker-cancel:${order.id}`, kind: 'maker_cancel_reversal',
    sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: order.makerPayableMinor },
      { account: ACCOUNTS.commissionRevenue, amountMinor: order.commissionMinor },
      { account: ACCOUNTS.serviceFeeRevenue, amountMinor: order.serviceFeeMinor },
      { account: ACCOUNTS.taxPayable, amountMinor: order.taxMinor },
      { account: ACCOUNTS.revisionUnapplied, amountMinor: -coveredMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: coveredMinor - order.totalMinor },
    ],
  });
}

/** The caller holds the order lock. Bring the maker's cumulative processor cost to the verified fee. */
export async function chargeMakerProcessorCost(tx: Tx, { order, feeMinor, now, observationKey }: {
  order: OrderRow; feeMinor: number; now: Date; observationKey?: string;
}) {
  assertMinor(feeMinor, 'maker processor cost');
  const { rows: [{ charged }] } = await tx.query<{ charged: number }>(
    `SELECT -COALESCE(sum(amount_minor), 0) AS charged FROM maker_adjustments
     WHERE seller_order_id = $1 AND maker_id = $2 AND currency = $3
       AND reason IN ('unrecovered_processor_cost', 'processor_cost_correction')`, [order.id, order.makerId, order.currency],
  );
  const delta = feeMinor - charged;
  if (delta === 0) return;
  const key = observationKey ? `maker-processor-cost-correction:${observationKey}` : `maker-processor-cost:${order.id}`;
  const reason = observationKey ? 'processor_cost_correction' : 'unrecovered_processor_cost';
  const { journalId, created } = await postJournal(tx, {
    economicEventKey: key, kind: 'maker_processor_cost', sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: delta },
      { account: ACCOUNTS.makerCostRecovery, amountMinor: -delta },
    ],
  });
  if (!created) throw new Error('maker processor cost journal has no corresponding adjustment');
  await tx.query(
    `INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, journal_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [key, order.makerId, order.id, order.currency, -delta, reason, journalId, now],
  );
}
