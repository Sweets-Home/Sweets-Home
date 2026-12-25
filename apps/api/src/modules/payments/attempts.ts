import { addMs, isOpen } from '@sah/domain';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import { PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { DomainError, err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { enqueueJob, RetryLater, type JobLease } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { settleOperation } from '../../platform/operations';
import { appendOutbox } from '../../platform/outbox';
import type { AppDeps } from '../../worker-deps';
import { commitReservations } from '../inventory/stock';
import { createPendingPayable } from '../ledger/payables';
import { postCaptureJournal, postReturnableCaptureJournal } from '../ledger/postings';
import { requireSandbox } from '../operations/credit/scope';
import { recoverUnsentCancellation, releaseAndClose } from '../orders/lifecycle';
import { commitDatedCapacity, datedCaptureState } from '../orders/preorder';
import { getOrder, lockOrder, makerPersonId, updateOrder, writeConfirmationSplit, type OrderRow } from '../orders/repo';
import { checkCaptureAgreement, checkUncaptured, commissionFlags, lockCommissionFacts, requireCommissionFixture,
  resolveConfirmedSplit } from './commission-snapshot';
import { expirePaymentWindow, onActionRequired, onDefiniteFailure, paymentWindowEnded } from './failure';
import { recordActualFee } from './fees';
import { ProviderUnavailableError, type ChargeRequest, type ChargeSnapshot, type PaymentProvider, type ProviderScope } from './provider';
import { requestRefund } from './refunds';
import { applyTopupSnapshot, decideTopup, topupFailed, topupUnknown } from './revision-settlement';
import { checkoutTender, matchesTender } from './tender';

export type AttemptStatus = 'processing' | 'succeeded' | 'definite_failure' | 'unknown' | 'action_required' | 'suppressed';

export interface AttemptRow {
  id: string;
  sellerOrderId: string;
  attemptNo: number;
  predecessorId: string | null;
  operationKey: string;
  operationId: string | null;
  provider: ProviderScope['provider'];
  account: string;
  environment: ProviderScope['environment'];
  providerObjectId: string | null;
  customerRef: string;
  paymentMethodRef: string;
  amountMinor: number;
  currency: string;
  status: AttemptStatus;
  failureCode: string | null;
  feeMinor: number | null;
  dispatchedAt: Date | null;
  replayWindowMs: number | null;
  creditReservationId?: string | null;
  /** Set on the extra payment of an agreed change (P03-07); null on a payment for the order itself. */
  revisionSettlementId?: string | null;
}

// The settlement is read through the row because the upgrade suite runs this code on a database from before migration 037.
const attemptColumns = `id, seller_order_id AS "sellerOrderId", attempt_no AS "attemptNo", predecessor_id AS "predecessorId",
  operation_key AS "operationKey", operation_id AS "operationId", provider, provider_account AS account, environment,
  provider_object_id AS "providerObjectId", customer_ref AS "customerRef", payment_method_ref AS "paymentMethodRef",
  amount_minor AS "amountMinor", currency, status, failure_code AS "failureCode", fee_minor AS "feeMinor",
  dispatched_at AS "dispatchedAt", replay_window_ms AS "replayWindowMs", credit_reservation_id AS "creditReservationId",
  (to_jsonb(payment_attempts)->>'revision_settlement_id') AS "revisionSettlementId"`;

export async function getAttempt(db: Queryable, id: string, lock = false): Promise<AttemptRow> {
  const { rows: [attempt] } = await db.query<AttemptRow>(
    `SELECT ${attemptColumns} FROM payment_attempts WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id],
  );
  if (!attempt) throw err.notFound('payment_attempt_not_found');
  return attempt;
}

type LockedCharge = AttemptRow & { commissionEnabled: boolean; commissionReview: boolean };

/** The order lock serializes enrollment and review. Keep these internal flags off ordinary attempt reads. */
async function lockCharge(tx: Tx, id: string) {
  const { rows: [attempt] } = await tx.query<LockedCharge>(
    `WITH locked AS (SELECT * FROM payment_attempts WHERE id = $1 FOR UPDATE)
     SELECT ${attemptColumns}, ${commissionFlags} FROM locked payment_attempts`, [id],
  );
  if (!attempt) throw err.notFound('payment_attempt_not_found');
  return attempt;
}

/** Caller is holding the order lock. */
export async function getActionAttempt(tx: Tx, orderId: string, operationId: string): Promise<AttemptRow | undefined> {
  const { rows: [attempt] } = await tx.query<AttemptRow>(
    `SELECT ${attemptColumns} FROM payment_attempts WHERE seller_order_id = $1 AND operation_id = $2
     AND status = 'action_required' AND dispatched_at IS NOT NULL`, [orderId, operationId],
  );
  return attempt;
}

export function providerMatches(scope: ProviderScope, provider: PaymentProvider): boolean {
  return scope.provider === provider.name && scope.account === provider.account && scope.environment === provider.environment;
}

const replayWindowKnown = (ms: number | null): ms is number => typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0;

export function chargeRecoveryMode(
  attempt: Pick<AttemptRow, 'providerObjectId' | 'dispatchedAt' | 'replayWindowMs'>, providerWindowMs: number, now: Date,
): 'retrieve' | 'replay' | 'reconcile' {
  if (attempt.providerObjectId) return 'retrieve';
  if (!attempt.dispatchedAt || !replayWindowKnown(attempt.replayWindowMs) || !replayWindowKnown(providerWindowMs)) return 'reconcile';
  const age = now.getTime() - attempt.dispatchedAt.getTime();
  return age >= 0 && age < Math.min(attempt.replayWindowMs, providerWindowMs) ? 'replay' : 'reconcile';
}

/** Time kept free before the provider may forget a key, so that a slow request cannot arrive after that. */
const BLOCK_MARGIN_MS = 10 * 60_000;
/**
 * Whether the key of a sent payment may still be blocked. Only for the extra payment of an agreed change, and only without a known
 * payment. Counted from the first moment it could have been sent, never from a later try.
 */
export function mayBlockKey(
  attempt: Pick<AttemptRow, 'revisionSettlementId' | 'providerObjectId' | 'dispatchedAt' | 'replayWindowMs'>, providerWindowMs: number, now: Date,
): boolean {
  if (!attempt.revisionSettlementId || attempt.providerObjectId || !attempt.dispatchedAt
    || !replayWindowKnown(attempt.replayWindowMs) || !replayWindowKnown(providerWindowMs)) return false;
  const age = now.getTime() - attempt.dispatchedAt.getTime();
  return age >= 0 && age < Math.min(attempt.replayWindowMs, providerWindowMs) - BLOCK_MARGIN_MS;
}

export async function ownedPaymentMethod(tx: Tx, order: OrderRow, provider: PaymentProvider['name'], reference?: string | null) {
  const { rows: [method] } = await tx.query<{ customerRef: string; paymentMethodRef: string }>(
    `SELECT p.customer_ref AS "customerRef", pm.payment_method_ref AS "paymentMethodRef"
     FROM checkout_sessions s JOIN payment_customers p ON p.person_id = s.customer_id AND p.provider = $3
     JOIN payment_methods pm ON pm.person_id = p.person_id
       AND pm.payment_method_ref = COALESCE($4::text, s.payment_method_ref)
     WHERE s.id = $1 AND s.customer_id = $2 AND s.market_id = $5`,
    [order.sessionId, order.customerId, provider, reference ?? null, order.marketId],
  );
  return method;
}

export async function prepareAttempt(tx: Tx, input: {
  orderId: string; attemptNo: number; operationId: string; predecessorId: string | null; paymentMethodRef?: string | null; now: Date;
  resolutionId?: string;
}, deps: Pick<AppDeps, 'payments' | 'clock' | 'config'>): Promise<AttemptRow | null> {
  const order = await lockOrder(tx, input.orderId);
  const operationKey = `payment.start:${order.id}:${input.attemptNo}` + (input.resolutionId ? ':' + input.resolutionId : '');
  const { rows: [prior] } = await tx.query<AttemptRow>(
    `SELECT ${attemptColumns} FROM payment_attempts WHERE seller_order_id = $1 AND attempt_no = $2`, [order.id, input.attemptNo],
  );
  if (prior) {
    if (prior.operationKey !== operationKey) return null;
    if (prior.operationId !== input.operationId || prior.predecessorId !== input.predecessorId
      || (input.paymentMethodRef && prior.paymentMethodRef !== input.paymentMethodRef)) {
      throw err.conflict('payment_attempt_identity_changed');
    }
    return prior;
  }
  if (order.status !== 'accepted' || order.paymentOperationId !== input.operationId) return null;
  if (order.cancelRequestedAt) {
    if (input.attemptNo === 1 && input.predecessorId === null) {
      await recoverUnsentCancellation(tx, order, () => deps.clock.now());
    }
    return null;
  }

  const now = deps.clock.now();
  if (paymentWindowEnded(order, now)) {
    await expirePaymentWindow(tx, order, now);
    return null;
  }
  if (input.attemptNo === 1) {
    if (input.predecessorId) throw err.conflict('payment_predecessor_invalid');
  } else {
    if (!input.predecessorId) throw err.conflict('payment_predecessor_invalid');
    const predecessor = await getAttempt(tx, input.predecessorId, true);
    if (predecessor.sellerOrderId !== order.id || predecessor.attemptNo !== input.attemptNo - 1 || predecessor.status !== 'definite_failure') {
      throw err.conflict('payment_predecessor_invalid');
    }
  }
  const tender = await checkoutTender(tx, order, deps, input);
  if (!tender) return null;
  const method = await ownedPaymentMethod(tx, order, deps.payments.name, input.attemptNo === 1 ? null : input.paymentMethodRef);
  if (!method || (input.attemptNo === 1 && input.paymentMethodRef && input.paymentMethodRef !== method.paymentMethodRef)) {
    throw err.conflict('consented_payment_method_not_found');
  }
  const { rows: [prepared] } = await tx.query<AttemptRow>(
    `INSERT INTO payment_attempts (
      seller_order_id, attempt_no, predecessor_id, operation_key, operation_id, provider, provider_account, environment,
      customer_ref, payment_method_ref, amount_minor, currency, status, replay_window_ms, created_at, updated_at, credit_reservation_id
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'processing', $13, $14, $14, $15)
    RETURNING ${attemptColumns}`,
    [order.id, input.attemptNo, input.predecessorId, operationKey, input.operationId,
      deps.payments.name, deps.payments.account, deps.payments.environment, method.customerRef, method.paymentMethodRef,
      tender.card, order.currency, replayWindowKnown(deps.payments.createReplayWindowMs) ? deps.payments.createReplayWindowMs : null,
      now, tender.reservationId],
  );
  return prepared;
}

export function chargeRequestFor(attempt: AttemptRow): ChargeRequest {
  return { operationKey: attempt.operationKey, amountMinor: attempt.amountMinor, currency: attempt.currency,
    customerRef: attempt.customerRef, paymentMethodRef: attempt.paymentMethodRef,
    metadata: { attempt_id: attempt.id, seller_order_id: attempt.sellerOrderId, ...(attempt.operationId ? { operation_id: attempt.operationId } : {}) } };
}

const terminalAttempt = (attempt: AttemptRow) => ['succeeded', 'definite_failure', 'suppressed'].includes(attempt.status);

async function hasReviewRead(tx: Tx, attemptId: string) {
  const matched = await tx.query(`SELECT 1 FROM audit_events WHERE subject_type='payment_attempt'
    AND subject_id=$1 AND action='commission.capture_reconciled' AND actor_kind='service'`, [attemptId]);
  return matched.rowCount === 1;
}

async function decideDispatch(tx: Tx, attemptId: string, clock: () => Date, deps?: AppDeps, reviewRead = false) {
  const prior = await getAttempt(tx, attemptId);
  const order = await lockOrder(tx, prior.sellerOrderId);
  const attempt = await lockCharge(tx, attemptId);
  if (terminalAttempt(attempt)) return null;
  if (attempt.revisionSettlementId) return decideTopup(tx, order, attempt, clock);
  if (attempt.commissionEnabled) await requireCommissionFixture(tx, deps, attempt);
  // A held success gets one dedicated lookup. Never let another pending job submit, cancel or
  // replay it. The review key cannot be used to dispatch an unrelated or unsent attempt.
  if (reviewRead) {
    if (!attempt.commissionEnabled || !attempt.commissionReview || !attempt.providerObjectId || !attempt.dispatchedAt
      || attempt.status !== 'unknown') throw err.conflict('commission_review_identity_mismatch');
    if (await hasReviewRead(tx, attempt.id)) return null;
    return { attempt, canceled: false, maySend: false, deadline: null, first: false };
  }
  if (attempt.commissionReview) return null;
  const validTender = await matchesTender(tx, order, attempt);
  const firstCommission = attempt.commissionEnabled && !attempt.dispatchedAt && !attempt.providerObjectId
    && attempt.status === 'processing' && validTender && !order.cancelRequestedAt
    && order.status === 'accepted' && order.paymentOperationId === attempt.operationId;
  if (firstCommission) await lockCommissionFacts(tx, order);
  const now = clock();
  if (!validTender) {
    await recordPaymentException(tx, { ...attempt, objectId: attempt.providerObjectId ?? attempt.id,
      sellerOrderId: order.id, reason: 'charge_order_mismatch', now });
    return null;
  }
  const current = order.status === 'accepted' && order.paymentOperationId === attempt.operationId;
  const canceled = current && order.cancelRequestedAt !== null;
  const expired = paymentWindowEnded(order, now);
  if (current && !canceled && expired) await expirePaymentWindow(tx, order, now);
  const maySend = current && !canceled && !expired;
  const deadline = order.retryDeadlineAt;
  if (attempt.dispatchedAt || attempt.providerObjectId || attempt.status === 'unknown' || attempt.status === 'action_required') {
    return { attempt, canceled, maySend, deadline, first: false };
  }
  if (!maySend) {
    if (current && !canceled && expired) return null; // expiry suppressed the unsent attempt with the operation
    await tx.query("UPDATE payment_attempts SET status = 'suppressed', updated_at = $2, resolved_at = $2 WHERE id = $1", [attempt.id, now]);
    return null;
  }
  if (!replayWindowKnown(attempt.replayWindowMs)) return { attempt, canceled, maySend, deadline, first: false };
  if (firstCommission) {
    await checkUncaptured(tx, order.id);
    await resolveConfirmedSplit(tx, order, attempt.id, now);
  }
  await tx.query('UPDATE payment_attempts SET dispatched_at = $2, updated_at = $2 WHERE id = $1', [attempt.id, now]);
  return { attempt: { ...attempt, dispatchedAt: now }, canceled, maySend, deadline, first: true };
}

export async function claimDispatch(tx: Tx, attemptId: string, now: Date | (() => Date)): Promise<boolean> {
  const decision = await decideDispatch(tx, attemptId, typeof now === 'function' ? now : () => now);
  return decision?.maySend === true && decision.attempt.dispatchedAt != null;
}

export async function queuePaymentReconciliation(
  tx: Tx, attemptId: string, now: Date, cancel = false,
): Promise<void> {
  await enqueueJob(tx, {
    kind: 'payment.reconcile', operationKey: `payment.${cancel ? 'cancel' : 'reconcile'}:${attemptId}`, payload: { attemptId },
    dueAt: cancel ? now : addMs(now, PAYMENT_POLICY.reconcileFirstDelayMs), now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts,
  });
}

export async function markAttemptUnknown(tx: Tx, input: {
  attemptId: string; error: string; now: Date | (() => Date); preserveActionFor?: PaymentProvider;
}): Promise<void> {
  const prior = await getAttempt(tx, input.attemptId);
  const order = await lockOrder(tx, prior.sellerOrderId);
  const attempt = await lockCharge(tx, input.attemptId);
  if (terminalAttempt(attempt) || attempt.commissionReview) return;
  const now = typeof input.now === 'function' ? input.now() : input.now;
  if (attempt.revisionSettlementId) return topupUnknown(tx, order, attempt, input.error, now);
  const current = order.status === 'accepted' && order.paymentOperationId === attempt.operationId;
  const preserveAction = input.preserveActionFor?.name === 'stripe' && providerMatches(attempt, input.preserveActionFor)
    && attempt.status === 'action_required' && attempt.failureCode === 'authentication_required'
    && !!attempt.providerObjectId && !!attempt.dispatchedAt && !!attempt.operationId
    && attempt.amountMinor === order.totalMinor && attempt.currency === order.currency
    && current && order.paymentStatus === 'action_required' && !order.cancelRequestedAt
    && !!order.retryDeadlineAt && isOpen(now, order.retryDeadlineAt);
  if (preserveAction) {
    await tx.query('UPDATE payment_attempts SET last_error = $2, updated_at = $3 WHERE id = $1', [attempt.id, input.error, now]);
  } else {
    await tx.query("UPDATE payment_attempts SET status = 'unknown', last_error = $2, updated_at = $3 WHERE id = $1",
      [attempt.id, input.error, now]);
    if (current && order.paymentStatus !== 'unknown') await updateOrder(tx, order.id, { payment_status: 'unknown' });
  }
  if (input.error === 'commission_review_required' && attempt.commissionEnabled) {
    // The ordinary payment.reconcile job may itself have discovered this conflict.
    // Reusing its operation key would silently deduplicate the required follow-up.
    await enqueueJob(tx, { kind: 'payment.reconcile', operationKey: `payment.commission_review:${attempt.id}`,
      payload: { attemptId: attempt.id }, dueAt: addMs(now, PAYMENT_POLICY.reconcileFirstDelayMs),
      now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
  } else {
    await queuePaymentReconciliation(tx, attempt.id, now);
  }
}

async function reconcile(provider: PaymentProvider, attempt: AttemptRow): Promise<ChargeSnapshot | null> {
  const result = await provider.reconcilePayment({ provider: attempt.provider, account: attempt.account,
    environment: attempt.environment, attemptId: attempt.id });
  return result.status === 'found' ? result.payment : null;
}

async function recover(provider: PaymentProvider, attempt: AttemptRow, mode: ReturnType<typeof chargeRecoveryMode>): Promise<ChargeSnapshot | null> {
  if (mode === 'reconcile') return reconcile(provider, attempt);
  if (mode === 'retrieve') {
    try { return await provider.retrievePayment(attempt.providerObjectId!); }
    catch { return reconcile(provider, attempt); }
  }
  try { return await provider.replayCreate(chargeRequestFor(attempt), attempt.operationKey); }
  catch (error) {
    if (!(error instanceof ProviderUnavailableError)) throw error;
    return reconcile(provider, attempt);
  }
}

async function applyNotDispatched(tx: Tx, deps: AppDeps, attempt: AttemptRow): Promise<string> {
  const order = await lockOrder(tx, attempt.sellerOrderId);
  const current = await getAttempt(tx, attempt.id, true);
  if (terminalAttempt(current) || current.providerObjectId || current.status === 'action_required') return 'duplicate';
  if (current.revisionSettlementId) return topupFailed(tx, order, current, { status: 'failed', failureCode: 'payment_not_dispatched' }, deps.clock.now());
  if (order.status === 'accepted' && order.paymentOperationId === current.operationId
      && (order.cancelRequestedAt || current.attemptNo > PAYMENT_POLICY.maxRetries || order.retryDeadlineAt)) {
    await lockCaptureHold(tx, order.id);
  }
  const now = deps.clock.now();
  return onDefiniteFailure(tx, withPaymentWindow(order, now), current, { status: 'failed', failureCode: 'payment_not_dispatched' }, now);
}

/**
 * A dated order's stored deadline is its payment cutoff (decision A) until a payment step opens the ordinary retry or bank-step
 * window. That window keeps its usual length and never runs past the cutoff; once open it can only stay the same.
 */
function withPaymentWindow(order: OrderRow, now: Date): OrderRow {
  if (order.orderType !== 'preorder' || !order.retryDeadlineAt) return order;
  const until = Math.min(order.retryDeadlineAt.getTime(), now.getTime() + PAYMENT_POLICY.retryWindowMs);
  return { ...order, retryDeadlineAt: new Date(until) };
}

/** Local effects use the current lease transaction. The provider call never holds those locks. */
export async function transmitAndApply(deps: AppDeps, prior: AttemptRow, lease?: JobLease, reviewRead = false): Promise<string> {
  if (prior.creditReservationId) {
    requireSandbox(deps);
    if (!providerMatches(prior, deps.payments)) throw err.conflict('credit_account_mismatch');
  }
  const local = <T>(work: (tx: Tx) => Promise<T>): Promise<T> => lease ? lease.withLease(work) : withTx(deps.pool, work);
  const decision = await local(tx => decideDispatch(tx, prior.id, () => deps.clock.now(), deps, reviewRead));
  if (!decision) return 'suppressed';
  const { attempt } = decision;
  const provider = deps.payments;
  let snapshot: ChargeSnapshot | null = null;
  await lease?.assertLease();
  const scoped = providerMatches(attempt, provider);
  const sendAt = deps.clock.now();
  const cutoffPassed = !!decision.deadline && !isOpen(sendAt, decision.deadline);
  if (decision.first && cutoffPassed) {
    return local(tx => applyNotDispatched(tx, deps, attempt));
  }
  const mode = chargeRecoveryMode(attempt, provider.createReplayWindowMs, sendAt);
  const canReplay = decision.maySend && !cutoffPassed;
  const firstCreate = scoped && decision.first && canReplay && mode === 'replay';
  try {
    if (firstCreate) {
      snapshot = await provider.createCharge(chargeRequestFor(attempt));
    } else if (scoped) {
      // An enrolled attempt that might have left this worker must be found, never recreated.
      snapshot = await recover(provider, attempt, (!canReplay || attempt.commissionEnabled) && mode === 'replay' ? 'reconcile' : mode);
      const timeOver = 'stepEnded' in decision && decision.stepEnded === true;
      if (!snapshot && (decision.canceled || timeOver)) {
        // It may never be sent again and was not found. That alone proves nothing, so its key is used up by a payment that cannot charge.
        await lease?.assertLease();
        if (mayBlockKey(attempt, provider.createReplayWindowMs, deps.clock.now())) {
          snapshot = await provider.blockCharge(chargeRequestFor(attempt)) ?? await reconcile(provider, attempt);
        }
      }
      // The bank step of an extra payment also ends with its time limit; a payment the bank is already processing does not.
      const stepEnded = timeOver && snapshot?.status === 'requires_action';
      const openBlock = snapshot?.block && snapshot.status === 'processing'; // also one that an earlier try left behind
      if (snapshot && ((decision.canceled && (snapshot.status === 'processing' || snapshot.status === 'requires_action')) || stepEnded || openBlock)) {
        if (chargeMismatch(attempt, snapshot)) {
          return local(tx => applyChargeSnapshot(tx, deps, { attemptId: attempt.id, snapshot: snapshot! }));
        }
        await lease?.assertLease();
        const cancellation = await provider.cancelPayment(snapshot.objectId);
        if (cancellation !== 'uncertain') {
          snapshot = await provider.retrievePayment(snapshot.objectId);
          // A captured intent needs verified capture evidence before we reserve cash or close it.
          if (cancellation === 'already_captured' && snapshot.status !== 'succeeded') snapshot = null;
        }
      }
    }
  } catch (error) {
    if (!(error instanceof ProviderUnavailableError)) throw error;
    // A replay or read failing before dispatch says nothing about the original create.
    if (firstCreate && error.dispatch === 'not_dispatched') {
      return local(tx => applyNotDispatched(tx, deps, attempt));
    }
    snapshot = null;
  }
  if (!snapshot) {
    await local(tx => markAttemptUnknown(tx, {
      attemptId: attempt.id, error: 'provider_outcome_unknown',
      now: provider.name === 'stripe' ? () => deps.clock.now() : deps.clock.now(), preserveActionFor: provider,
    }));
    return 'unknown';
  }
  return local(tx => applyChargeSnapshot(tx, deps, { attemptId: attempt.id, snapshot }));
}

export async function recordPaymentException(tx: Tx, input: ProviderScope & {
  objectId: string; sellerOrderId?: string; reason: string; now: Date;
}): Promise<void> {
  const { provider, account, environment, objectId, sellerOrderId, reason, now } = input;
  await tx.query(
    `INSERT INTO payment_reconciliation_exceptions (exception_key, provider, provider_account, environment, provider_object_id, seller_order_id, reason, opened_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (exception_key) DO NOTHING`,
    [digest({ provider, account, environment, objectId, reason }), provider, account, environment, objectId, sellerOrderId ?? null, reason, now],
  );
}

export function chargeMismatch(attempt: AttemptRow, snapshot: ChargeSnapshot): string | null {
  if (snapshot.account !== attempt.account || snapshot.environment !== attempt.environment) return 'charge_scope_mismatch';
  if (!snapshot.objectId || (attempt.providerObjectId && attempt.providerObjectId !== snapshot.objectId)) return 'charge_object_mismatch';
  if (snapshot.operationKey !== attempt.operationKey) return 'charge_key_mismatch';
  if (snapshot.currency.toUpperCase() !== attempt.currency) return 'charge_currency_mismatch';
  if (snapshot.amountMinor !== attempt.amountMinor) return 'charge_amount_mismatch';
  return null;
}

/** Match O3's order of locks before judging business time. No stock is locked until held rows are known. */
async function lockCaptureHold(tx: Tx, orderId: string): Promise<boolean> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`inventory:order:${orderId}`]);
  const { rows } = await tx.query<{ stockItemId: string; status: string }>(
    'SELECT stock_item_id AS "stockItemId", status FROM reservations WHERE seller_order_id = $1 ORDER BY stock_item_id FOR UPDATE', [orderId],
  );
  const held = rows.filter(row => row.status === 'held');
  if (held.length) await tx.query('SELECT id FROM stock_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [held.map(row => row.stockItemId)]);
  // A dated order holds work on a slot instead of stock (P03-03). It is held when its schedule record exists and its live holds
  // cover exactly the work its lines need. A ready order has no slot holds, so its answer is exactly what it was.
  const { rows: [kind] } = await tx.query<{ orderType: string }>('SELECT order_type AS "orderType" FROM seller_orders WHERE id = $1', [orderId]);
  if (kind?.orderType !== 'ready' && rows.length === 0) return (await datedCaptureState(tx, orderId)).ready;
  return rows.length > 0 && held.length === rows.length;
}

export async function applyChargeSnapshot(tx: Tx, deps: Pick<AppDeps, 'clock' | 'payments' | 'config'>, input: {
  attemptId: string; snapshot: ChargeSnapshot;
}): Promise<string> {
  const original = await getAttempt(tx, input.attemptId);
  const order = await lockOrder(tx, original.sellerOrderId);
  const attempt = await lockCharge(tx, input.attemptId);
  const { snapshot } = input;
  if (attempt.revisionSettlementId) return applyTopupSnapshot(tx, deps, order, attempt, snapshot);
  if (attempt.creditReservationId) requireSandbox(deps);
  if (attempt.commissionEnabled) await requireCommissionFixture(tx, deps, attempt);
  const wrongOrderAmount = !await matchesTender(tx, order, attempt);
  const invalid = wrongOrderAmount ? 'charge_order_mismatch'
    : !providerMatches(attempt, deps.payments) ? 'charge_scope_mismatch' : chargeMismatch(attempt, snapshot);
  if (invalid || !attempt.dispatchedAt) {
    await recordPaymentException(tx, { provider: attempt.provider, account: snapshot.account, environment: snapshot.environment,
      objectId: snapshot.objectId, sellerOrderId: order.id, reason: invalid ?? 'charge_without_dispatch', now: deps.clock.now() });
    return 'mismatch';
  }

  if (attempt.commissionReview) {
    // A stale failure must never make the original verified success retryable. Record a matching
    // reread, but leave disposition of the financial exception to the authorized reviewer.
    if (snapshot.status !== 'succeeded') return 'unknown';
    if (!await hasReviewRead(tx, attempt.id)) {
      await recordAudit(tx, { actorId: null, action: 'commission.capture_reconciled', subjectType: 'payment_attempt',
        subjectId: attempt.id, marketId: order.marketId, after: { objectId: snapshot.objectId, status: snapshot.status }, at: deps.clock.now() });
    }
    return 'commission_review';
  }
  const current = order.status === 'accepted' && order.paymentOperationId === attempt.operationId;
  const writesStock = current && !terminalAttempt(attempt) &&
    (snapshot.status === 'succeeded' || snapshot.status === 'canceled' ||
      (snapshot.status === 'failed' && (!!order.cancelRequestedAt || attempt.attemptNo > PAYMENT_POLICY.maxRetries || !!order.retryDeadlineAt)) ||
      (snapshot.status === 'requires_action' && !order.cancelRequestedAt && !!order.retryDeadlineAt));
  const held = writesStock && await lockCaptureHold(tx, order.id);
  const now = deps.clock.now();
  if (!attempt.providerObjectId) {
    await tx.query('UPDATE payment_attempts SET provider_object_id = $2, updated_at = $3 WHERE id = $1', [attempt.id, snapshot.objectId, now]);
  }
  if (attempt.status === 'succeeded') {
    if (snapshot.status === 'succeeded' && snapshot.feeMinor !== null && attempt.feeMinor === null) {
      await recordActualFee(tx, { order, attemptId: attempt.id, feeMinor: snapshot.feeMinor, now });
    }
    return 'duplicate';
  }
  if (snapshot.status === 'succeeded') {
    const fulfill = current && held && !order.cancelRequestedAt && (!order.retryDeadlineAt || isOpen(now, order.retryDeadlineAt));
    if (!attempt.commissionEnabled || !fulfill) return onChargeSucceeded(tx, order, attempt, snapshot, now, fulfill);
    // The original provider identity is outside this savepoint. Roll the entire local confirmation back
    // together on an evidence or ledger conflict, including capacity, fees, outbox and notifications.
    await tx.query('SAVEPOINT commission_capture');
    try {
      await lockCommissionFacts(tx, order);
      const at = deps.clock.now();
      const result = await onChargeSucceeded(tx, order, attempt, snapshot, at, !order.retryDeadlineAt || isOpen(at, order.retryDeadlineAt));
      await tx.query('RELEASE SAVEPOINT commission_capture');
      return result;
    } catch (error) {
      if (!(error instanceof DomainError || error instanceof RetryLater ||
        (error instanceof Error && 'code' in error && /^(23...|P0001)$/.test(String(error.code))))) throw error;
      await tx.query('ROLLBACK TO SAVEPOINT commission_capture');
      await tx.query('RELEASE SAVEPOINT commission_capture');
      const at = deps.clock.now();
      const reason = 'commission_review_required';
      await markAttemptUnknown(tx, { attemptId: attempt.id, error: reason, now: at });
      await recordPaymentException(tx, { ...attempt, objectId: snapshot.objectId, sellerOrderId: order.id, reason, now: at });
      await recordAudit(tx, { actorId: null, action: 'commission.capture_review', subjectType: 'payment_attempt',
        subjectId: attempt.id, marketId: order.marketId, reason: error instanceof DomainError ? error.code : reason,
        after: { orderId: order.id, objectId: snapshot.objectId, status: snapshot.status, operationKey: attempt.operationKey,
          amountMinor: snapshot.amountMinor, currency: attempt.currency, feeMinor: snapshot.feeMinor, observedAt: now }, at });
      return 'commission_review';
    }
  }
  if (terminalAttempt(attempt)) return 'duplicate';
  if (snapshot.status === 'requires_action') {
    const windowed = withPaymentWindow(order, now);
    const result = await onActionRequired(tx, windowed, attempt, now);
    // The shared step schedules an expiry only for an order with no deadline yet; a dated order already carries its cutoff.
    if (windowed !== order && current && !order.cancelRequestedAt && order.paymentStatus !== 'action_required'
        && windowed.retryDeadlineAt!.getTime() < order.retryDeadlineAt!.getTime() && isOpen(now, windowed.retryDeadlineAt!)) {
      await enqueueJob(tx, { kind: 'order.retry_expiry', operationKey: `order.action_expiry:${order.id}:${attempt.attemptNo}`,
        payload: { orderId: order.id }, dueAt: windowed.retryDeadlineAt!, now });
    }
    await queuePaymentReconciliation(tx, attempt.id, now, current && order.cancelRequestedAt !== null);
    return result;
  }
  if (snapshot.status === 'processing') {
    await queuePaymentReconciliation(tx, attempt.id, now);
    return 'pending';
  }
  return onDefiniteFailure(tx, withPaymentWindow(order, now), attempt, snapshot, now);
}

/** Verified payment turns the order's held capacity into committed capacity, once: stock for a ready order, slot work for a dated one. */
async function commitOrderCapacity(tx: Tx, order: OrderRow, now: Date): Promise<boolean> {
  if (order.orderType === 'ready') return await commitReservations(tx, { sellerOrderId: order.id, now }) === 'committed';
  return commitDatedCapacity(tx, order.id, now);
}

async function onChargeSucceeded(tx: Tx, order: OrderRow, attempt: LockedCharge, snapshot: ChargeSnapshot, now: Date, fulfill: boolean) {
  await tx.query("UPDATE payment_attempts SET status = 'succeeded', failure_code = NULL, last_error = NULL, resolved_at = $2, updated_at = $2 WHERE id = $1",
    [attempt.id, now]);
  if (fulfill && await commitOrderCapacity(tx, order, now)) {
    const split = attempt.commissionEnabled ? await resolveConfirmedSplit(tx, order, attempt.id, now) : null;
    const written = split ? await writeConfirmationSplit(tx, order, split) : null;
    const confirmed = written?.order ?? await updateOrder(tx, order.id, {
      status: 'confirmed', payment_status: 'succeeded', confirmed_at: now, retry_deadline_at: null,
    });
    const journal = await postCaptureJournal(tx, { order: confirmed, attemptId: attempt.id, providerRef: snapshot.objectId,
      cardMinor: attempt.amountMinor, now });
    const payable = await createPendingPayable(tx, { order: confirmed, now });
    if (split && written) {
      if (!journal.created || !payable) throw err.conflict('commission_capture_conflict');
      await checkCaptureAgreement(tx, split, written, attempt, journal.journalId);
    }
    if (snapshot.feeMinor !== null) await recordActualFee(tx, { order, attemptId: attempt.id, feeMinor: snapshot.feeMinor, now });
    if (attempt.operationId) await settleOperation(tx, { operationId: attempt.operationId, status: 'succeeded',
      result: { orderId: order.id, status: 'confirmed' }, now });
    await appendOutbox(tx, { eventType: 'order.confirmed', aggregateType: 'seller_order', aggregateId: order.id,
      aggregateVersion: confirmed.version, marketId: order.marketId, payload: { orderId: order.id }, occurredAt: now });
    await recordAudit(tx, { actorId: null, action: 'order.confirmed', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, at: now });
    const recipients = new Set([order.customerId, await makerPersonId(tx, order.makerId)]);
    for (const recipientId of recipients) await notify(tx, { recipientId, eventKey: `order.confirmed:${order.id}`,
      kind: 'order.confirmed', payload: { orderId: order.id }, now });
    return 'confirmed';
  }

  await postReturnableCaptureJournal(tx, { order, attemptId: attempt.id, amountMinor: attempt.amountMinor, providerRef: snapshot.objectId, now });
  if (snapshot.feeMinor !== null) await recordActualFee(tx, { order, attemptId: attempt.id, feeMinor: snapshot.feeMinor, now });
  const canceled = order.cancelRequestedAt !== null || order.cancelReason === 'customer_free_cancel';
  const expired = order.cancelReason === 'payment_retry_expired' ||
    (order.paymentOperationId === attempt.operationId && paymentWindowEnded(order, now));
  if (order.status === 'accepted' && order.paymentOperationId === attempt.operationId) {
    const paying = await updateOrder(tx, order.id, { payment_status: 'succeeded' });
    if (expired && !canceled) await expirePaymentWindow(tx, paying, now);
    else await releaseAndClose({ tx, now }, paying, { status: 'canceled',
      reason: canceled ? 'customer_free_cancel' : 'payment_return_required', actorId: null });
  } else if (order.status === 'canceled' && order.paymentOperationId === attempt.operationId && expired) {
    await updateOrder(tx, order.id, { payment_status: 'succeeded' });
  }
  await requestRefund(tx, { remedyKey: `return-capture:${attempt.id}`, sellerOrderId: order.id, attemptId: attempt.id,
    amountMinor: attempt.amountMinor, currency: attempt.currency,
    reason: canceled ? 'canceled_during_payment' : expired ? 'retry_window_ended' : 'late_or_canceled_capture', now });
  await recordAudit(tx, { actorId: null, action: 'payment.return_queued', subjectType: 'payment_attempt',
    subjectId: attempt.id, marketId: order.marketId, at: now });
  await appendOutbox(tx, { eventType: 'payment.return_queued', aggregateType: 'payment_attempt', aggregateId: attempt.id,
    aggregateVersion: 1, marketId: order.marketId, payload: { orderId: order.id }, occurredAt: now });
  if (attempt.operationId) await settleOperation(tx, { operationId: attempt.operationId, status: 'failed',
    result: { orderId: order.id, status: 'refund_queued' }, now });
  await notify(tx, { recipientId: order.customerId, eventKey: `payment.returning:${attempt.id}`,
    kind: 'payment.returning', payload: { orderId: order.id, amountMinor: attempt.amountMinor }, now });
  return 'refund_queued';
}
