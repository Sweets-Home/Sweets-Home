import { randomUUID } from 'node:crypto';
import { assertMinor } from '@sah/domain';
import type { Queryable, Tx } from '../../db/pool';
import { PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, LeaseLost, RetryLater, type Job, type JobHandler, type JobLease } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import type { AppDeps } from '../../worker-deps';
import { requireAnyRole, type Actor } from '../identity/actor';
import { postRefundSettlement } from '../ledger/postings';
import { assertCaseRefundDispatch, type CaseAuthorityCheck } from '../operations/cases/execution';
import { requireSandbox } from '../operations/credit/scope';
import { lockOrder, withoutDropped } from '../orders/repo';
import { chargeRecoveryMode, getAttempt, providerMatches, recordPaymentException, type AttemptRow } from './attempts';
import { ProviderReplayUnavailableError, ProviderUnavailableError, type ProviderScope, type RefundSnapshot } from './provider';
import { assertReductionOwed, changeRefundFailed, reductionSettled } from './revision-settlement';
import { matchesTender, restoreSettledCredit } from './tender';

interface Reservation {
  id: string;
  remedyKey: string;
  sellerOrderId: string;
  attemptId: string;
  amountMinor: number;
  currency: string;
  reason: string;
  settledAt: Date | null;
}

interface RefundRow extends ProviderScope {
  creditMinor: number;
  id: string;
  reservationId: string;
  orderId: string;
  attemptId: string;
  attemptNo: number;
  remedyKey: string;
  reason: string;
  amountMinor: number;
  currency: string;
  operationKey: string;
  providerObjectId: string | null;
  status: 'due' | 'processing' | 'settled' | 'failed' | 'superseded';
  dispatchedAt: Date | null;
  reservationSettledAt: Date | null;
}

const reservationColumns = `id, remedy_key AS "remedyKey", seller_order_id AS "sellerOrderId",
  payment_attempt_id AS "attemptId", amount_minor AS "amountMinor", currency, reason, settled_at AS "settledAt"`;
const refundSelect = `SELECT r.id, r.reservation_id AS "reservationId", rr.seller_order_id AS "orderId",
  rr.payment_attempt_id AS "attemptId", rr.remedy_key AS "remedyKey", rr.reason,
  rr.amount_minor-rr.credit_minor AS "amountMinor", rr.credit_minor AS "creditMinor", rr.currency,
  r.attempt_no AS "attemptNo", r.operation_key AS "operationKey", r.provider, r.provider_account AS account,
  r.environment, r.provider_object_id AS "providerObjectId", r.status, r.dispatched_at AS "dispatchedAt",
  rr.settled_at AS "reservationSettledAt"
  FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id`;

async function refundById(db: Queryable, id: string, lock = false) {
  const { rows: [refund] } = await db.query<RefundRow>(`${refundSelect} WHERE r.id = $1${lock ? ' FOR UPDATE OF r, rr' : ''}`, [id]);
  if (!refund) throw err.notFound('refund_not_found');
  return refund;
}

async function newRefundAttempt(tx: Tx, reservationId: string, capture: AttemptRow, attemptNo: number, retryOf: string | null, now: Date) {
  const id = randomUUID();
  const operationKey = `refund.send:${id}`;
  await tx.query(
    `INSERT INTO refunds (id, reservation_id, attempt_no, retry_of, operation_key, provider, provider_account, environment, status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'due', $9, $9)`,
    [id, reservationId, attemptNo, retryOf, operationKey, capture.provider, capture.account, capture.environment, now],
  );
  await enqueueJob(tx, { kind: 'refund.send', operationKey, payload: { refundId: id }, dueAt: now, now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
  return { refundId: id, created: true };
}

/** What refunds already take from a payment: in all, and from the card alone. The caller holds the payment. */
export async function reservedOn(tx: Queryable, attemptId: string): Promise<{ total: string; card: string }> {
  const { rows: [reserved] } = await tx.query<{ total: string; card: string }>(
    `SELECT COALESCE(sum(rr.amount_minor), 0)::text AS total, COALESCE(sum(rr.amount_minor - rr.credit_minor), 0)::text AS card
     FROM refund_reservations rr WHERE rr.payment_attempt_id = $1 ${await withoutDropped(tx, 'rr.id')}`, [attemptId]);
  return reserved;
}

export async function requestRefund(tx: Tx, input: {
  remedyKey: string; sellerOrderId: string; attemptId: string; amountMinor: number; currency: string; reason: string; now: Date;
}): Promise<{ refundId: string; created: boolean }> {
  assertMinor(input.amountMinor, 'refund amount');
  if (input.amountMinor <= 0) throw err.invalid('refund_amount_invalid');

  // Lock the captured amount before reading the separate sum. An aggregate in the lock statement
  // would retain the pre-wait Read Committed snapshot and could allocate the same cash twice.
  // A credit-only tail can settle locally and post against the order here.
  // Take the order first, as the refund worker and cancellation do.
  const candidate = await getAttempt(tx, input.attemptId);
  const sale = candidate.creditReservationId ? await lockOrder(tx, candidate.sellerOrderId) : null;
  const capture = await getAttempt(tx, input.attemptId, true);
  if (capture.sellerOrderId !== input.sellerOrderId || capture.status !== 'succeeded'
    || capture.currency !== input.currency || !capture.providerObjectId) throw err.invalid('refund_capture_mismatch');
  const { rows: [order] } = await tx.query<{ currency: string }>('SELECT currency FROM seller_orders WHERE id = $1', [capture.sellerOrderId]);
  if (order?.currency !== capture.currency) throw err.invalid('refund_capture_mismatch');

  async function existing() {
    const { rows: [reservation] } = await tx.query<Reservation>(
      `SELECT ${reservationColumns} FROM refund_reservations WHERE remedy_key = $1`, [input.remedyKey],
    );
    if (!reservation) return null;
    if (reservation.sellerOrderId !== input.sellerOrderId || reservation.attemptId !== input.attemptId
      || reservation.amountMinor !== input.amountMinor || reservation.currency !== input.currency || reservation.reason !== input.reason) {
      throw err.conflict('refund_remedy_conflict');
    }
    const { rows: [prior] } = await tx.query<{ id: string }>(
      'SELECT id FROM refunds WHERE reservation_id = $1 ORDER BY attempt_no DESC LIMIT 1', [reservation.id],
    );
    if (!prior) throw new Error('refund reservation is missing its attempt');
    return { refundId: prior.id, created: false };
  }

  const prior = await existing();
  if (prior) return prior;
  const reserved = await reservedOn(tx, capture.id);
  let limit = capture.amountMinor;
  if (sale) {
    if (!await matchesTender(tx, sale, capture)) throw err.invalid('refund_capture_mismatch');
    const { rows: [journal] } = await tx.query<{ kind: string }>(
      'SELECT kind FROM journals WHERE economic_event_key=$1 AND seller_order_id=$2 AND currency=$3 AND provider_ref=$4',
      ['capture:' + capture.id, sale.id, sale.currency, capture.providerObjectId]);
    if (journal?.kind === 'capture') {
      if (!['missing_item', 'manual_refund', 'maker_canceled', 'customer_delivery_canceled_before_dispatch',
        'order_change_reduction'].includes(input.reason)) {
        throw err.conflict('credit_refund_unsupported');
      }
      limit = sale.totalMinor;
    } else if (journal?.kind !== 'capture_to_return' || input.remedyKey !== 'return-capture:' + capture.id) {
      throw err.invalid('refund_capture_mismatch');
    }
  }
  if (BigInt(reserved.total) + BigInt(input.amountMinor) > BigInt(limit)) throw err.conflict('refund_exceeds_capture');
  // All reservations consume their original allocation, including failed
  // and uncertain sends. A replacement attempt never allocates again.
  // One that is no longer owed gives its card part back (reservedOn).
  const cardRemaining = Math.max(0, capture.amountMinor - Number(reserved.card));
  const creditMinor = Math.max(0, input.amountMinor - cardRemaining);

  const { rows: [reservation] } = await tx.query<{ id: string }>(
    `INSERT INTO refund_reservations (remedy_key, seller_order_id, payment_attempt_id, amount_minor, currency, reason, created_at, credit_minor)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (remedy_key) DO NOTHING RETURNING id`,
    [input.remedyKey, capture.sellerOrderId, capture.id, input.amountMinor, capture.currency, input.reason, input.now, creditMinor],
  );
  if (sale && reservation && creditMinor === input.amountMinor) {
    // Preserve the existing one-obligation/one-receipt contract. This local
    // receipt has no dispatch job, no processor object and no cash journal.
    const refundId = randomUUID();
    await tx.query(
      `INSERT INTO refunds (id,reservation_id,attempt_no,operation_key,provider,provider_account,environment,status,created_at,updated_at)
       VALUES ($1,$2,1,$3,'credit',$4,'test','due',$5,$5)`,
      [refundId, reservation.id, 'credit.return:' + reservation.id, capture.account, input.now]);
    await restoreSettledCredit(tx, sale, capture, input.now);
    return { refundId, created: true };
  }
  if (reservation) return newRefundAttempt(tx, reservation.id, capture, 1, null, input.now);
  const concurrent = await existing();
  if (!concurrent) throw new Error('conflicting refund reservation could not be read');
  return concurrent;
}

export async function resendRefund(tx: Tx, input: { refundId: string; now: Date }): Promise<{ refundId: string; created: boolean }> {
  const first = await refundById(tx, input.refundId);
  // This legacy entry point has no Finance actor. Only the authorized retry
  // command below may replace a case attempt, even after maker confirmation.
  if (first.remedyKey.startsWith('case-debit:')) throw err.conflict('case_execution_blocked');
  return replaceFailedRefund(tx, first, input.now);
}

async function replaceFailedRefund(tx: Tx, first: RefundRow, now: Date) {
  const capture = await getAttempt(tx, first.attemptId, true);
  const current = await refundById(tx, first.id, true);
  const { rows: [successor] } = await tx.query<{ id: string }>('SELECT id FROM refunds WHERE retry_of = $1', [current.id]);
  if (successor) return { refundId: successor.id, created: false };
  if (current.status !== 'failed' || current.reservationSettledAt || !current.amountMinor) throw err.conflict('refund_resend_not_available');
  await assertReductionOwed(tx, current.reservationId);
  await tx.query("UPDATE refunds SET status = 'superseded', updated_at = $2 WHERE id = $1", [current.id, now]);
  return newRefundAttempt(tx, current.reservationId, capture, current.attemptNo + 1, current.id, now);
}

/** Finance retries a verified failed send against the same reserved cash obligation. */
export async function retryFailedRefund(tx: Tx, deps: AppDeps, actor: Actor, input: { refundId: string; reason: string; now: Date },
  beforeCommit: (check: CaseAuthorityCheck) => void) {
  requireAnyRole(actor, ['FIN'], null);
  const existing = await refundById(tx, input.refundId);
  await assertCaseRefundDispatch(tx, deps, existing, actor.personId, beforeCommit);
  const { refundId, created } = await replaceFailedRefund(tx, existing, input.now);
  if (!created) throw err.conflict('refund_already_retried');
  const { rows: [order] } = await tx.query<{ marketId: string }>(
    'SELECT market_id AS "marketId" FROM seller_orders WHERE id = $1', [existing.orderId],
  );
  await recordAudit(tx, {
    actorId: actor.personId, action: 'refund.retried', subjectType: 'seller_order', subjectId: existing.orderId,
    marketId: order.marketId, reason: input.reason,
    after: { failedRefundId: existing.id, newRefundId: refundId, reservationId: existing.reservationId }, at: input.now,
  });
  return { refundId, status: 'due' };
}

function refundMismatch(r: RefundRow, capture: AttemptRow, snapshot: RefundSnapshot): string | null {
  if (snapshot.provider !== r.provider || snapshot.account !== r.account || snapshot.environment !== r.environment) {
    return 'refund_scope_mismatch';
  }
  if (!snapshot.objectId || (r.providerObjectId && r.providerObjectId !== snapshot.objectId)) return 'refund_object_mismatch';
  if ((snapshot.refundAttemptId !== null && snapshot.refundAttemptId !== r.id)
    || (snapshot.operationKey !== null && snapshot.operationKey !== r.operationKey)
    || (snapshot.remedyKey !== null && snapshot.remedyKey !== r.remedyKey)) return 'refund_identity_mismatch';
  if (!r.dispatchedAt) return 'refund_without_dispatch';
  if (capture.providerObjectId !== snapshot.chargeObjectId || capture.status !== 'succeeded') return 'refund_charge_mismatch';
  if (snapshot.currency.toUpperCase() !== r.currency || capture.currency !== r.currency) return 'refund_currency_mismatch';
  if (snapshot.amountMinor !== r.amountMinor) return 'refund_amount_mismatch';
  return null;
}

async function recordRefundMismatch(tx: Tx, snapshot: RefundSnapshot, now: Date, reason: string, sellerOrderId?: string) {
  await recordPaymentException(tx, { ...snapshot, reason, sellerOrderId, now });
  return 'mismatch';
}

export async function applyRefundSnapshot(tx: Tx, { snapshot, now }: { snapshot: RefundSnapshot; now: Date }): Promise<string> {
  const { rows } = await tx.query<RefundRow>(
    `${refundSelect} WHERE r.provider = $1 AND r.provider_account = $2 AND r.environment = $3
       AND (r.provider_object_id = $4 OR r.operation_key = $5 OR r.id::text = $6)`,
    [snapshot.provider, snapshot.account, snapshot.environment, snapshot.objectId, snapshot.operationKey, snapshot.refundAttemptId],
  );
  if (rows.length !== 1) {
    return recordRefundMismatch(tx, snapshot, now, rows.length ? 'refund_identity_mismatch' : 'refund_unmatched');
  }
  return applyRefundToAttempt(tx, rows[0], snapshot, now);
}

interface PreparedRefund {
  refund: RefundRow;
  capture: AttemptRow;
  chargeObjectId: string;
  firstDispatch: boolean;
}

async function assertRefundDispatch(deps: AppDeps, job: Job, lease: JobLease, prepared: PreparedRefund) {
  const { refund, capture, chargeObjectId, firstDispatch } = prepared;
  let checkCaseAuthority: CaseAuthorityCheck | undefined;
  const { active, expiry } = await lease.withLease(async (tx) => {
    // Case decisions can change during provider preflight. Lock the order
    // before its capture on both initial sends and original-key replays.
    await assertCaseRefundDispatch(tx, deps, refund, undefined, check => { checkCaseAuthority = check; });
    const currentCapture = await getAttempt(tx, capture.id, true);
    const current = await refundById(tx, refund.id, true);
    const { rows: [claim] } = await tx.query<{ expiry: Date }>(
      `SELECT lease_expires_at AS expiry FROM jobs WHERE id = $1 AND status = 'leased' AND lease_token = $2`,
      [job.id, job.leaseToken ?? null]);
    if (!claim) throw new LeaseLost();
    if (current.providerObjectId || current.status !== 'processing' || current.reservationSettledAt
      || current.operationKey !== job.operationKey || current.operationKey !== refund.operationKey
      || current.reservationId !== refund.reservationId || current.attemptId !== capture.id || current.remedyKey !== refund.remedyKey
      || current.amountMinor !== refund.amountMinor || current.currency !== refund.currency || current.orderId !== refund.orderId
      || currentCapture.status !== 'succeeded' || currentCapture.providerObjectId !== chargeObjectId
      || currentCapture.operationKey !== capture.operationKey || currentCapture.sellerOrderId !== current.orderId
      || currentCapture.currency !== current.currency || currentCapture.amountMinor !== capture.amountMinor
      || !providerMatches(current, deps.payments) || !providerMatches(currentCapture, deps.payments)) {
      // A newly recorded object ID goes through the next pass's retrieve path.
      throw new RetryLater('refund dispatch state changed', PAYMENT_POLICY.reconcileFirstDelayMs);
    }
    // dispatched_at precedes provider preflight. A dispute can arrive during
    // that lookup or before an unknown result replays its original key. Check
    // after the capture lock without changing the attempt or its first timestamp.
    if (current.reason === 'manual_refund') {
      const { rows: [risk] } = await tx.query<{ disputed: boolean }>(
        'SELECT manual_refund_disputed($1) AS disputed', [currentCapture.id]);
      if (risk.disputed) throw new RetryLater('manual refund requires dispute reconciliation', PAYMENT_POLICY.reconcileFirstDelayMs);
    }
    return { active: current, expiry: claim.expiry };
  });
  const now = deps.clock.now();
  if (!(now < expiry)) throw new LeaseLost();
  checkCaseAuthority?.(now);
  const originalTime = active.dispatchedAt instanceof Date ? active.dispatchedAt : null;
  const preparedTime = refund.dispatchedAt instanceof Date ? refund.dispatchedAt.getTime() : null;
  const advertisedWindow = deps.payments.createReplayWindowMs;
  const recordedWindow = capture.replayWindowMs ?? (firstDispatch ? advertisedWindow : null);
  if (!originalTime || originalTime.getTime() !== preparedTime || chargeRecoveryMode({
    providerObjectId: null, dispatchedAt: originalTime, replayWindowMs: recordedWindow,
  }, advertisedWindow, now) !== 'replay') {
    throw new ProviderReplayUnavailableError('Refund original dispatch retention cannot be verified', 'not_dispatched');
  }
}

async function applyRefundToAttempt(
  tx: Tx, expected: RefundRow, snapshot: RefundSnapshot, now: Date, requireExactReplyIdentity = false,
): Promise<string> {
  // A settlement posts a journal referencing the order. Hold it before the capture to match
  // charge application and cancellation, and avoid a foreign-key lock inversion.
  const order = await lockOrder(tx, expected.orderId);
  const capture = await getAttempt(tx, expected.attemptId, true);
  const refund = await refundById(tx, expected.id, true);
  if (requireExactReplyIdentity && (snapshot.refundAttemptId !== refund.id || snapshot.operationKey !== refund.operationKey)) {
    return recordRefundMismatch(tx, snapshot, now, 'refund_identity_mismatch', refund.orderId);
  }
  const mismatch = refundMismatch(refund, capture, snapshot);
  if (mismatch) return recordRefundMismatch(tx, snapshot, now, mismatch, refund.orderId);
  if (refund.status === 'settled') return 'duplicate';
  if (refund.status === 'failed' || refund.status === 'superseded') {
    return snapshot.status === 'succeeded'
      ? recordRefundMismatch(tx, snapshot, now, 'refund_success_after_failure', refund.orderId) : 'duplicate';
  }

  const status = snapshot.status === 'succeeded' ? 'settled' : snapshot.status === 'failed' ? 'failed' : 'processing';
  await tx.query(
    'UPDATE refunds SET provider_object_id = $2, status = $3, updated_at = $4, settled_at = $5 WHERE id = $1',
    [refund.id, snapshot.objectId, status, now, status === 'settled' ? now : null],
  );
  if (status === 'processing') return status;
  await recordAudit(tx, { actorId: null, action: `refund.${status}`, subjectType: 'refund',
    subjectId: refund.id, marketId: order.marketId, at: now });
  await appendOutbox(tx, { eventType: `refund.${status}`, aggregateType: 'refund', aggregateId: refund.id,
    aggregateVersion: 1, marketId: order.marketId, payload: { orderId: order.id }, occurredAt: now });
  if (status === 'failed') {
    await changeRefundFailed(tx, order, refund.reservationId, now);
    return status;
  }
  if (refund.reservationSettledAt) throw new Error('refund reservation has already settled');
  if (!refund.creditMinor) {
    await tx.query('UPDATE refund_reservations SET settled_at = $2 WHERE id = $1', [refund.reservationId, now]);
  }
  // The accounting identity belongs to the obligation, even when a later send is the one that settles it.
  await postRefundSettlement(tx, { refundId: refund.reservationId, sellerOrderId: refund.orderId,
    currency: refund.currency, amountMinor: refund.amountMinor, providerRef: snapshot.objectId, now });
  await restoreSettledCredit(tx, order, capture, now);
  await reductionSettled(tx, order, now);
  await notify(tx, { recipientId: order.customerId, eventKey: `refund.settled:${refund.reservationId}`,
    kind: 'refund.settled', payload: { orderId: order.id, amountMinor: refund.amountMinor }, now });
  return status;
}

export const handleRefundSend: JobHandler = async (job, jobDeps, lease) => {
  const deps = jobDeps as AppDeps;
  const refundId = String(job.payload.refundId);
  const prepared = await lease.withLease<PreparedRefund | null>(async tx => {
    const candidate = await refundById(tx, refundId);
    const capture = await getAttempt(tx, candidate.attemptId, true);
    const refund = await refundById(tx, refundId, true);
    if (refund.status !== 'due' && refund.status !== 'processing') return null;
    if (capture.creditReservationId) requireSandbox(deps);
    if (!refund.amountMinor) throw err.conflict('credit_return_has_no_dispatch');
    if (job.operationKey !== refund.operationKey || refund.reservationSettledAt || capture.status !== 'succeeded' || !capture.providerObjectId
      || capture.currency !== refund.currency || capture.sellerOrderId !== refund.orderId
      || !providerMatches(capture, deps.payments) || !providerMatches(refund, deps.payments)) {
      throw new RetryLater('refund capture identity unresolved', PAYMENT_POLICY.reconcileFirstDelayMs);
    }
    const now = deps.clock.now();
    const firstDispatch = refund.status === 'due' && refund.dispatchedAt === null && refund.providerObjectId === null;
    const { rows: [updated] } = await tx.query<{ dispatchedAt: Date | null }>(`UPDATE refunds SET status = 'processing',
      dispatched_at = CASE WHEN $3 THEN COALESCE(dispatched_at, $2) ELSE dispatched_at END, updated_at = $2
      WHERE id = $1 RETURNING dispatched_at AS "dispatchedAt"`, [refund.id, now, firstDispatch]);
    return { refund: { ...refund, dispatchedAt: updated.dispatchedAt }, capture, chargeObjectId: capture.providerObjectId, firstDispatch };
  });
  if (!prepared) return;

  const { refund, capture, chargeObjectId } = prepared;
  await lease.assertLease();
  let snapshot: RefundSnapshot;
  try {
    if (refund.providerObjectId) {
      snapshot = await deps.payments.retrieveRefund(refund.providerObjectId);
    } else {
      // Before sending under any key, verify that this provider object still represents the original capture.
      const verified = await deps.payments.retrievePayment(chargeObjectId);
      if (verified.objectId !== chargeObjectId || verified.operationKey !== capture.operationKey
        || verified.account !== capture.account || verified.environment !== capture.environment || verified.status !== 'succeeded'
        || verified.currency.toUpperCase() !== capture.currency || verified.amountMinor !== capture.amountMinor) {
        await lease.withLease(tx => recordPaymentException(tx, { ...refund, objectId: chargeObjectId, sellerOrderId: refund.orderId,
          reason: 'refund_charge_mismatch', now: deps.clock.now() }));
        throw new RetryLater('refund capture identity unresolved', PAYMENT_POLICY.reconcileFirstDelayMs);
      }
      snapshot = await deps.payments.createRefund({ remedyKey: refund.remedyKey, operationKey: refund.operationKey,
        refundAttemptId: refund.id, chargeObjectId, currency: refund.currency, amountMinor: refund.amountMinor }, {
        assertCanDispatch: () => assertRefundDispatch(deps, job, lease, prepared),
      });
    }
  } catch (error) {
    if (error instanceof ProviderReplayUnavailableError && error.dispatch === 'not_dispatched') {
      await lease.withLease(async (tx) => {
        // The exception references the order. Follow settlement's lock order
        // so its foreign-key check cannot wait behind a refund row we locked.
        await lockOrder(tx, refund.orderId);
        const current = await refundById(tx, refund.id, true);
        if (current.providerObjectId || current.status !== 'processing' || current.reservationSettledAt) {
          throw new RetryLater('refund dispatch state changed', PAYMENT_POLICY.reconcileFirstDelayMs);
        }
        await recordPaymentException(tx, { ...current, objectId: current.id, sellerOrderId: current.orderId,
          reason: 'refund_dispatch_retention_uncertain', now: deps.clock.now() });
      });
      return;
    }
    if (error instanceof ProviderUnavailableError) throw new RetryLater('refund outcome unresolved', PAYMENT_POLICY.reconcileFirstDelayMs);
    throw error;
  }
  // This reply belongs to the prepared send or retrieval. Only verified inbox events use the
  // cross-attempt matcher, because they arrive without a job's bound refund identity.
  const result = await lease.withLease(tx => applyRefundToAttempt(tx, refund, snapshot, deps.clock.now(), true));
  if (result === 'processing' || result === 'mismatch') {
    throw new RetryLater('refund outcome unresolved', PAYMENT_POLICY.reconcileFirstDelayMs);
  }
};
