import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import type { AppDeps } from '../../../worker-deps';
import { ACCOUNTS, postJournal } from '../../ledger/journals';
import { requireSandbox } from '../../operations/credit/scope';
import { withoutDropped, type OrderRow } from '../../orders/repo';
import type { AttemptRow } from '../attempts';

interface Contribution {
  id: string;
  account: string;
  credit: number;
  card: number;
  applied: boolean;
  verified: boolean;
}

/** Caller holds the order. Read after the lock, including after waiting for
 * a competing release or application. Never silently fall back to gross. */
async function contribution(tx: Tx, order: OrderRow) {
  const { rows } = await tx.query<Contribution>(
    `SELECT c.id,r.mixed_account AS account,c.amount_minor AS credit,c.cash_due_minor AS card,
        c.applied,m.id IS NOT NULL AS verified
     FROM committed_order_credit c JOIN credit_movements r ON r.id=c.id
     LEFT JOIN mixed_order_credit m ON m.id=c.id
     WHERE c.seller_order_id=$1`, [order.id]);
  const record = rows[0];
  if (rows.length > 1 || (record?.account && (record.credit + record.card !== order.totalMinor
    || order.currency !== 'USD' || (record.applied && !record.verified)))) throw err.conflict('credit_order_mismatch');
  return record;
}

export async function checkoutTender(tx: Tx, order: OrderRow, deps: Pick<AppDeps, 'config' | 'payments'>,
  input: { attemptNo: number; operationId: string; resolutionId?: string }) {
  const claim = await contribution(tx, order);
  if (input.attemptNo === 1) {
    const { rows: [resolution] } = await tx.query<{ id: string; account: string }>(
      `SELECT a.id,r.mixed_account AS account FROM credit_movements a
       JOIN credit_movements r ON r.id=a.reservation_id WHERE a.seller_order_id=$1 AND a.resume_operation_id=$2`,
      [order.id, input.operationId]);
    if (resolution?.id !== input.resolutionId) return null;
    if (resolution) {
      requireSandbox(deps);
      if (deps.payments.account !== resolution.account) throw err.conflict('credit_account_mismatch');
    }
  } else if (input.resolutionId) throw err.conflict('credit_order_mismatch');
  if (!claim) return { card: order.totalMinor, reservationId: null };
  if (!claim.account) throw err.conflict('credit_tender_unavailable');
  if (!claim.applied) return null;
  requireSandbox(deps);
  if (deps.payments.account !== claim.account) throw err.conflict('credit_account_mismatch');
  return { card: claim.card, reservationId: claim.id };
}

/** Validate immutable scope on every dispatch, action read, provider event
 * and remedy. Late attempts keep their original contribution after unwind. */
export async function matchesTender(tx: Tx, order: OrderRow, attempt: AttemptRow) {
  if (attempt.sellerOrderId !== order.id || attempt.currency !== order.currency) return false;
  if (!attempt.creditReservationId) return attempt.amountMinor === order.totalMinor;
  if (attempt.provider !== 'fake' || attempt.environment !== 'test') return false;
  const claim = await contribution(tx, order);
  return !!claim?.verified && claim.id === attempt.creditReservationId && claim.card === attempt.amountMinor
    && claim.account === attempt.account;
}

async function restore(tx: Tx, order: OrderRow, claim: Contribution, amount: number, now: Date, refundId?: string) {
  // Serialize the balance with competing purchases. Refunds never mint a
  // customer_credits grant. They reduce the spent portion of this election.
  await tx.query('SELECT 1 FROM persons WHERE id=$1 FOR NO KEY UPDATE', [order.customerId]);
  const { rows: [prior] } = await tx.query<{ total: number }>(
    'SELECT COALESCE(sum(amount_minor),0) AS total FROM credit_tender_returns WHERE reservation_id=$1', [claim.id]);
  if (amount <= 0 || prior.total + amount > claim.credit) throw err.conflict('credit_return_exceeded');
  const kind = refundId ? 'refund' : claim.applied ? 'cancel' : 'release';
  let journalId: string | null = null;
  if (kind !== 'release') {
    const result = await postJournal(tx, {
      economicEventKey: 'credit-return:' + (refundId ?? claim.id), kind: 'credit_tender_return',
      sellerOrderId: order.id, currency: order.currency, now,
      postings: [
        refundId ? { account: ACCOUNTS.refundObligation, amountMinor: amount }
          : { account: 'liability:platform_purchase_credit', amountMinor: amount, ownerId: order.customerId },
        { account: ACCOUNTS.customerCredit, amountMinor: -amount, ownerId: order.customerId },
      ],
    });
    if (!result.created) throw err.conflict('credit_journal_conflict');
    journalId = result.journalId;
  }
  await tx.query(
    `INSERT INTO credit_tender_returns (reservation_id,refund_reservation_id,kind,amount_minor,journal_id,recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6)`, [claim.id, refundId, kind, amount, journalId, now]);
  await recordAudit(tx, { actorId: null, action: 'credit.tender_' + kind, subjectType: 'seller_order',
    subjectId: order.id, marketId: order.marketId, after: { reservationId: claim.id, refundId, amount, journalId }, at: now });
}

/** Only for non-fulfillment. Cancel, decline and expiry all pass through
 * releaseAndClose. A later charge has its own cash-only return obligation. */
export async function unwindOrderCredit(tx: Tx, order: OrderRow, now: Date) {
  const claim = await contribution(tx, order);
  if (!claim?.account) return;
  await restore(tx, order, claim, claim.credit, now);
}

export async function restoreSettledCredit(tx: Tx, order: OrderRow, capture: AttemptRow, now: Date) {
  if (!capture.creditReservationId) return;
  // One or more earlier card sends might still be unknown or failed.
  // A credit-only tail must also wait for the whole card contribution.
  const { rows } = await tx.query<{ id: string; amount: number; local: boolean; refundId: string }>(
    `SELECT rr.id,rr.credit_minor AS amount,rr.amount_minor=rr.credit_minor AS local,r.id AS "refundId"
     FROM refund_reservations rr JOIN refunds r ON r.reservation_id=rr.id
     WHERE rr.payment_attempt_id=$1 AND rr.credit_minor>0 AND rr.settled_at IS NULL
       AND (r.status='settled' OR (r.provider='credit' AND r.status='due'))
       AND NOT EXISTS (SELECT 1 FROM refund_reservations other WHERE other.payment_attempt_id=$1
         AND other.amount_minor>other.credit_minor ${await withoutDropped(tx, 'other.id')} AND NOT EXISTS
           (SELECT 1 FROM refunds x WHERE x.reservation_id=other.id AND x.status='settled'))
     ORDER BY rr.id FOR UPDATE OF rr,r`, [capture.id]);
  if (!rows.length) return;
  const claim = await contribution(tx, order);
  if (!claim?.verified || claim.id !== capture.creditReservationId || claim.account !== capture.account) {
    throw err.conflict('credit_order_mismatch');
  }
  for (const row of rows) {
    await restore(tx, order, claim, row.amount, now, row.id);
    if (row.local) await tx.query("UPDATE refunds SET status='settled',settled_at=$2,updated_at=$2 WHERE id=$1", [row.refundId, now]);
    await tx.query('UPDATE refund_reservations SET settled_at=$2 WHERE id=$1', [row.id, now]);
  }
}
