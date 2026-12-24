import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { ACCOUNTS, safeMinor } from '../../ledger/journals';
import type { OrderRow } from '../../orders/repo';
import { currentObservationSelect, type Observation } from '../observations';

export interface Item {
  orderId: string; kind: 'charge' | 'refund'; objectId: string; transactionId: string; createdAt: string;
}

interface Attempt { id: string; journalKey: string; gross: number; originalFee: number | null; credit: number }
interface Posting { account: string; amount: number; owner: string | null }
interface Journal {
  id: string; key: string; kind: string; providerRef: string | null; postings: Posting[]; reviewed: boolean;
}

async function lookupAttempt(tx: Tx, account: string, item: Item, order: OrderRow) {
  // A settled refund journal is keyed by reservation, while its balance movement is keyed by refund attempt.
  const { rows: [attempt] } = await tx.query<Attempt>(item.kind === 'charge'
    ? `SELECT a.id, 'capture:' || a.id AS "journalKey", a.amount_minor AS gross, fee_minor AS "originalFee",
         COALESCE(m.amount_minor,0) AS credit
       FROM payment_attempts a LEFT JOIN mixed_order_credit m ON m.id=a.credit_reservation_id
         AND m.seller_order_id=a.seller_order_id AND m.mixed_account=a.provider_account
       WHERE a.seller_order_id=$1 AND provider_object_id=$2 AND currency=$3
       AND provider='fake' AND provider_account=$4 AND environment='test' AND status='succeeded'`
    : `SELECT r.id, 'refund:' || rr.id AS "journalKey", rr.credit_minor-rr.amount_minor AS gross, 0 AS "originalFee", 0 AS credit
       FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id
       WHERE rr.seller_order_id=$1 AND r.provider_object_id=$2 AND rr.currency=$3 AND r.provider='fake'
       AND r.provider_account=$4 AND r.environment='test' AND r.status='settled' AND rr.settled_at IS NOT NULL`,
    [order.id, item.objectId, order.currency, account]);
  if (!attempt) throw err.notFound('bank_item_not_found');
  return attempt;
}

function exact(journal: Journal | undefined, amounts: Record<string, number>, makerId?: string, buyerId?: string) {
  const expected = Object.entries(amounts).filter(([, amount]) => amount !== 0);
  return journal?.postings.length === expected.length && expected.every(([account, amount]) =>
    journal.postings.some((p) => p.account === account && p.amount === amount
      && p.owner === (account === ACCOUNTS.makerPayable ? makerId
        : account === 'liability:platform_purchase_credit' ? buyerId : null)));
}

async function ledger(tx: Tx, item: Item, order: OrderRow, attempt: Attempt, issues: string[]) {
  const charge = item.kind === 'charge';
  const feeKey = charge ? `fee:${attempt.id}` : null;
  const { rows: journals } = await tx.query<Journal>(
    `SELECT j.id, j.economic_event_key AS key, j.kind, j.provider_ref AS "providerRef",
       e.id IS NOT NULL AND e.status='explained' AND e.kind='net_mismatch' AS reviewed,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('account',p.account,'amount',p.amount_minor,'owner',p.owner_id))
                 FROM postings p WHERE p.journal_id=j.id), '[]') AS postings
     FROM journals j LEFT JOIN reconciliation_exceptions e ON e.correction_journal_id=j.id AND e.payment_attempt_id=$5
     WHERE j.seller_order_id=$1 AND j.currency=$2 AND (j.economic_event_key IN ($3,$4) OR e.id IS NOT NULL)
     ORDER BY j.id`, [order.id, order.currency, attempt.journalKey, feeKey, charge ? attempt.id : null]);
  const principal = journals.find((j) => j.key === attempt.journalKey);
  const payableCapture = charge && principal?.kind === 'capture';
  // The extra payment of an agreed change is apart from the order's split until the change is the agreement (P03-07).
  const topup = charge && principal?.kind === 'revision_topup';
  const accounts: Record<string, number> = topup ? { [ACCOUNTS.processorClearing]: attempt.gross, [ACCOUNTS.revisionUnapplied]: -attempt.gross } : payableCapture ? {
    [ACCOUNTS.processorClearing]: attempt.gross, [ACCOUNTS.makerPayable]: -order.makerPayableMinor,
    'liability:platform_purchase_credit': attempt.credit,
    [ACCOUNTS.commissionRevenue]: -order.commissionMinor, [ACCOUNTS.serviceFeeRevenue]: -order.serviceFeeMinor,
    [ACCOUNTS.taxPayable]: -order.taxMinor,
  } : { [ACCOUNTS.processorClearing]: attempt.gross, [ACCOUNTS.refundObligation]: -attempt.gross };
  if (principal?.providerRef !== item.objectId || (payableCapture && attempt.gross + attempt.credit !== order.totalMinor)
    || (!payableCapture && !topup && principal.kind !== (charge ? 'capture_to_return' : 'refund_settled'))
    || !exact(principal, accounts, order.makerId, order.customerId)) issues.push('journal_mismatch');

  const { rows: [payable] } = await tx.query<{ id: string; amount: number }>(
    `SELECT id, amount_minor AS amount FROM payables WHERE seller_order_id=$1 AND currency=$2 AND maker_id=$3`,
    [order.id, order.currency, order.makerId]);
  if (payableCapture && payable?.amount !== order.makerPayableMinor) issues.push('payable_mismatch');

  const baseFee = journals.find((j) => j.key === feeKey);
  const feeAccounts = (fee: number) => ({ [ACCOUNTS.processingExpense]: fee, [ACCOUNTS.processorClearing]: -fee });
  if (attempt.originalFee === null || (attempt.originalFee === 0 ? !!baseFee
    : baseFee?.kind !== 'processing_fee' || !exact(baseFee, feeAccounts(attempt.originalFee)))) {
    issues.push('unverified_fee');
  }
  let recognized = BigInt(attempt.originalFee ?? 0);
  for (const correction of journals.filter((j) => j !== principal && j !== baseFee)) {
    const delta = correction.postings.find((p) => p.account === ACCOUNTS.processingExpense)?.amount;
    if (!correction.reviewed || correction.kind !== 'reconciliation_correction'
      || correction.providerRef !== item.transactionId || !delta || !exact(correction, feeAccounts(delta))) {
      issues.push('invalid_correction');
    } else recognized += BigInt(delta);
  }
  const fee = issues.length ? null : safeMinor(recognized);
  return {
    journalIds: journals.map((j) => j.id), payableId: payable?.id ?? null,
    makerPayableMinor: payableCapture ? payable?.amount ?? null : null,
    internalGrossMinor: attempt.gross, internalFeeMinor: fee,
    internalNetMinor: fee === null ? null : safeMinor(BigInt(attempt.gross) - recognized),
    platformContributionMinor: payableCapture && fee !== null
      ? safeMinor(BigInt(order.serviceFeeMinor) + BigInt(order.commissionMinor) - recognized) : null,
  };
}

async function processor(tx: Tx, account: string, item: Item, order: OrderRow, attempt: Attempt, issues: string[]) {
  const { rows } = await tx.query<Observation>(
    `${currentObservationSelect}
     WHERE m.provider='fake' AND m.provider_account=$1 AND m.environment='test' AND m.currency=$2
       AND (m.transaction_id=$3 OR (o.object_id=$4 AND o.kind=$5))`,
    [account, order.currency, item.transactionId, item.objectId, item.kind]);
  const observation = rows.find((o) => o.transactionId === item.transactionId);
  if (rows.length > 1) issues.push('ambiguous_processor');
  if (!observation) {
    issues.push('missing_processor');
    return null;
  }
  const linked = item.kind === 'charge' ? observation.paymentAttemptId : observation.refundAttemptId;
  // Never attribute an unrelated movement (or expose its financial fields) by transaction ID alone.
  if (observation.objectId !== item.objectId || observation.kind !== item.kind || (linked && linked !== attempt.id)) {
    issues.push('identity_mismatch');
    return null;
  }
  const { rows: [proof] } = await tx.query<{ missing: boolean; verified: boolean }>(
    `SELECT EXISTS (
        SELECT 1 FROM reconciliation_runs r WHERE r.provider='fake' AND r.provider_account=$1 AND r.environment='test'
          AND r.finished_at IS NOT NULL AND r.import_seq > $2 AND $3 >= r.imported_from AND $3 < r.imported_to
      ) AS missing, EXISTS (
        SELECT 1 FROM reconciliation_matches WHERE movement_id=$4 AND seller_order_id=$5 AND observation_id=$6
          AND import_seq >= $7 AND outcome IN ('matched','net_mismatch')
      ) AS verified`,
    [account, observation.importSeq, observation.createdAt, observation.movementId,
      order.id, observation.observationId, observation.revisionSeq]);
  if (proof.missing) issues.push('missing_processor');
  if (!proof.verified || !linked) issues.push('unverified_processor');
  if (observation.createdAt.toISOString() !== item.createdAt) issues.push('timestamp_mismatch');
  if (attempt.gross !== observation.amountMinor) issues.push('gross_mismatch');
  return observation;
}

// Other attempts for the order may legitimately settle in separate groups. Only exclude entries
// with a recognized economic key and a corresponding succeeded charge, settled refund or reviewed correction.
async function unallocatedJournals(tx: Tx, order: OrderRow) {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT j.id FROM journals j WHERE j.seller_order_id=$1 AND EXISTS (
       SELECT 1 FROM postings p WHERE p.journal_id=j.id AND p.account=ANY($2::text[])
     ) AND (j.currency<>$3 OR NOT EXISTS (
       SELECT 1 FROM payment_attempts a WHERE a.seller_order_id=$1 AND a.status='succeeded'
         AND j.economic_event_key IN ('capture:' || a.id, 'fee:' || a.id)
       UNION ALL
       SELECT 1 FROM refund_reservations rr WHERE rr.seller_order_id=$1 AND rr.settled_at IS NOT NULL
         AND j.economic_event_key='refund:' || rr.id
       UNION ALL
       SELECT 1 FROM reconciliation_exceptions e WHERE e.seller_order_id=$1 AND e.correction_journal_id=j.id
         AND e.status='explained' AND e.kind='net_mismatch' AND e.payment_attempt_id IS NOT NULL
     )) ORDER BY j.id`, [order.id, [ACCOUNTS.processorClearing, ACCOUNTS.processingExpense], order.currency]);
  return rows.map((r) => r.id);
}

export async function inspectItem(tx: Tx, account: string, item: Item, order: OrderRow) {
  const issues: string[] = [];
  const attempt = await lookupAttempt(tx, account, item, order);
  const internal = await ledger(tx, item, order, attempt, issues);
  const unallocatedJournalIds = await unallocatedJournals(tx, order);
  if (unallocatedJournalIds.length) issues.push('unallocated_journal');
  const observed = await processor(tx, account, item, order, attempt, issues);
  if (observed && internal.internalFeeMinor !== null && internal.internalFeeMinor !== observed.feeMinor) issues.push('fee_mismatch');
  const { rows: exceptions } = await tx.query<{ id: string }>(
    `SELECT id FROM reconciliation_exceptions WHERE status='open' AND seller_order_id=$1
     UNION ALL SELECT id FROM payment_reconciliation_exceptions WHERE status='open' AND (seller_order_id=$1
       OR (provider='fake' AND provider_account=$2 AND environment='test' AND provider_object_id=$3))
     ORDER BY id`, [order.id, account, item.objectId]);
  if (exceptions.length) issues.push('open_exception');
  return {
    ...item, ...internal, unallocatedJournalIds, attemptId: attempt.id, movementId: observed?.movementId ?? null,
    observationId: observed?.observationId ?? null, observationRevision: observed?.revisionSeq ?? null,
    processorCreatedAt: observed?.createdAt.toISOString() ?? null,
    processorGrossMinor: observed?.amountMinor ?? null, processorFeeMinor: observed?.feeMinor ?? null,
    processorNetMinor: observed?.netMinor ?? null, exceptionIds: exceptions.map((e) => e.id), issues,
  };
}
