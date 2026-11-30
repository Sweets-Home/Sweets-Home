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
export function postCaptureJournal(tx: Tx, { order, attemptId, providerRef, now }: CaptureContext) {
  return postJournal(tx, {
    economicEventKey: `capture:${attemptId}`, kind: 'capture', sellerOrderId: order.id,
    currency: order.currency, providerRef, now,
    postings: [
      { account: ACCOUNTS.processorClearing, amountMinor: order.totalMinor },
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
