import { applyBps, assertMinor } from '@sah/domain';
import type { Tx } from '../../db/pool';
import type { AgreementTerms } from '../orders/amendments';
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

/**
 * The settled difference of a change becomes the maker's, the commission's, the fee's and the tax's, each by the difference of its own two
 * amounts, at the order's own rate (the contract in docs/delivery/handoffs/P03-FIX-6.md). False when no amount differs: nothing is posted.
 */
export async function postRevisionApplied(tx: Tx, { order, revisionId, base, proposed, now }: {
  order: OrderRow; revisionId: string; base: AgreementTerms['totals']; proposed: AgreementTerms['totals']; now: Date;
}): Promise<boolean> {
  const by = (key: keyof AgreementTerms['totals']) => proposed[key] - base[key];
  const commissionMinor = applyBps(proposed.productMinor, order.commissionBps) - applyBps(base.productMinor, order.commissionBps);
  const makerMinor = by('productMinor') - commissionMinor + by('deliveryMinor');
  const lines = [
    { account: ACCOUNTS.revisionUnapplied, amountMinor: by('totalMinor') },
    { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: -makerMinor },
    { account: ACCOUNTS.commissionRevenue, amountMinor: -commissionMinor },
    { account: ACCOUNTS.serviceFeeRevenue, amountMinor: -by('serviceFeeMinor') },
    { account: ACCOUNTS.taxPayable, amountMinor: -by('taxMinor') },
  ].filter((line) => line.amountMinor !== 0);
  if (!lines.length) return false;
  await postWithAdjustment(tx, order, `revision-applied:${revisionId}`, 'revision_applied', lines, makerMinor, 'order_change', now);
  return true;
}
async function postWithAdjustment(tx: Tx, order: OrderRow, key: string, kind: string, postings: Parameters<typeof postJournal>[1]['postings'], makerMinor: number, reason: string, now: Date) {
  const { journalId, created } = await postJournal(tx, { economicEventKey: key, kind, sellerOrderId: order.id, currency: order.currency, now, postings });
  if (!created) throw new Error(`${kind} is already posted`);
  if (makerMinor === 0) return;
  await tx.query(`INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, journal_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [key, order.makerId, order.id, order.currency, makerMinor, reason, journalId, now]);
}

/** What the changes that took effect added to the order's total. The caller holds the order. */
export async function appliedDelta(tx: Tx, orderId: string): Promise<number> {
  return (await appliedLines(tx, orderId)).filter((line) => line.account === ACCOUNTS.revisionUnapplied).reduce((sum, line) => sum + line.amountMinor, 0);
}
async function appliedLines(tx: Tx, orderId: string) {
  return (await tx.query<{ account: string; ownerId: string | null; amountMinor: number }>(
    `SELECT p.account, p.owner_id AS "ownerId", sum(p.amount_minor)::int AS "amountMinor" FROM journals j JOIN postings p ON p.journal_id = j.id
     WHERE j.seller_order_id = $1 AND j.kind = 'revision_applied' GROUP BY 1, 2 HAVING sum(p.amount_minor) <> 0`, [orderId])).rows;
}
/** The maker cancels an order that was changed: every share of the changes is taken back, and what they added is owed to the customer. */
export async function postMakerCancelChanges(tx: Tx, { order, now }: { order: OrderRow; now: Date }) {
  const lines = await appliedLines(tx, order.id);
  if (!lines.length) return;
  const makerMinor = lines.filter((line) => line.account === ACCOUNTS.makerPayable).reduce((sum, line) => sum + line.amountMinor, 0);
  await postWithAdjustment(tx, order, `maker-cancel-changes:${order.id}`, 'maker_cancel_changes', lines.map((line) => ({
    ...line, account: line.account === ACCOUNTS.revisionUnapplied ? ACCOUNTS.refundObligation : line.account, amountMinor: -line.amountMinor })), makerMinor, 'order_change_reversed', now);
}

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

/**
 * The customer cancels a confirmed order and pays for the food. The original split stays. Only what is owed back leaves the maker's part and
 * the tax: the delivery fee and its tax before departure, otherwise nothing. The maker's part is kept in a journal and a record of its own,
 * which asserts no handoff and makes nothing payable.
 */
export async function postCustomerCancel(tx: Tx, { order, now, deliveryMinor, taxMinor, coveredMinor }: {
  order: OrderRow; now: Date; deliveryMinor: number; taxMinor: number; coveredMinor: number;
}): Promise<{ journalId: string; retainedMakerMinor: number }> {
  const key = `customer-delivery-cancel:${order.id}`; // also for a pickup: the money trail and the payouts know this key
  const retainedMakerMinor = order.makerPayableMinor - deliveryMinor;
  const { journalId, created } = await postJournal(tx, {
    economicEventKey: key, kind: 'customer_delivery_cancel', sellerOrderId: order.id, currency: order.currency, now,
    postings: [
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: order.makerPayableMinor },
      { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: -retainedMakerMinor },
      { account: ACCOUNTS.taxPayable, amountMinor: taxMinor },
      { account: ACCOUNTS.revisionUnapplied, amountMinor: -coveredMinor },
      { account: ACCOUNTS.refundObligation, amountMinor: coveredMinor - deliveryMinor - taxMinor },
    ],
  });
  if (!created) throw new Error('customer cancellation is already posted');
  if (retainedMakerMinor) {
    await tx.query(`INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, journal_id, created_at)
      VALUES ($1, $2, $3, $4, $5, 'customer_late_cancel_retained', $6, $7)`, [key, order.makerId, order.id, order.currency, retainedMakerMinor, journalId, now]);
  }
  return { journalId, retainedMakerMinor };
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
