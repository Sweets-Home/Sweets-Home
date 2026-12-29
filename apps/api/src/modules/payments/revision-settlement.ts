import { addMs, isOpen } from '@sah/domain';
import type { Queryable, Tx } from '../../db/pool';
import { accepted, type TxContext } from '../../http/command';
import { minimumChargeMinor, PAYMENT_POLICY, REVISION_PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import type { Clock } from '../../platform/clock';
import { err } from '../../platform/errors';
import { digest, type CommandResult } from '../../platform/idempotency';
import { enqueueJob } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { createOperation, settleOperation } from '../../platform/operations';
import { appendOutbox } from '../../platform/outbox';
import type { AppDeps } from '../../worker-deps';
import { lockRevisionResources, releaseRevisionHolds } from '../inventory/slots';
import { postReturnableCaptureJournal, postRevisionReduction, postRevisionReductionDropped, postRevisionReturn, postRevisionTopup } from '../ledger/postings';
import { remainingCash } from '../operations/remedy-cash';
import { extraPaymentRefusal, handoffBegun, MAKER_ONLY, type AgreementTerms } from '../orders/amendments';
import { activateChange, activationResources, applyPriceOnly } from '../orders/invoices';
import { getOrder, lockOrder, makerPersonId, resolveViewer, revisionsReady, type OrderRow } from '../orders/repo';
import { chargeMismatch, getAttempt, ownedPaymentMethod, providerMatches, queuePaymentReconciliation, recordPaymentException, type AttemptRow } from './attempts';
import { recordActualFee } from './fees';
import type { ChargeSnapshot, PaymentProvider } from './provider';
import { requestRefund } from './refunds';
import { restoreSettledCredit } from './tender';

// P03-07 · The price difference of an agreed change (R11.02, R11.03).
//
// Both sides have approved a version and the order still runs on its original terms. This moves exactly the signed difference: an extra
// payment of its own, a refund from the original payment, or nothing. The original payment, its journal, the maker's payable, the
// commission snapshot and the invoice are never written. The difference waits in `liability:revision_unapplied` until P03-08 makes the
// change the agreement and splits it.
//
// A charge is sent only while the change can still take effect. Once sent, its result is always applied: a success the order can no
// longer use is returned in full, once. An unknown result keeps the extra food reserved and is never charged again.
//
// P03-FIX-5: the questions of the last approval (`extraPaymentRefusal`) are asked again when an extra payment is made and when it is first
// sent. A no ends the change and charges nothing. Money that arrives while the maker is restricted goes back (awaiting Abdulrahman Ibrahim).
//
// P03-08: once the money has moved, a job of its own makes the change the agreement (orders/invoices.ts). It asks about the maker once more.
// So a stop between the two leaves work that any later wake-up of the change finishes, once.

type SettlementState = 'pending' | 'processing' | 'action_required' | 'succeeded' | 'failed' | 'unknown';
export interface Settlement {
  id: string; revisionId: string; orderId: string; version: number; baseVersion: number; currency: string; amountMinor: number; operationId: string;
  state: SettlementState; until: Date | null; reason: string | null; revisionState: string; base: AgreementTerms; proposed: AgreementTerms;
}

const SELECT = `SELECT s.id, s.revision_id AS "revisionId", s.seller_order_id AS "orderId", r.version, r.base_version AS "baseVersion", s.currency, s.amount_minor AS "amountMinor",
    s.operation_id AS "operationId", s.state, s.retry_deadline_at AS until, s.evidence->>'reason' AS reason, r.state AS "revisionState",
    r.base_agreement AS base, r.proposed_snapshot AS proposed
  FROM revision_settlements s JOIN order_revisions r ON r.id = s.revision_id`;
async function getSettlement(db: Queryable, id: string): Promise<Settlement> {
  const { rows: [found] } = await db.query<Settlement>(`${SELECT} WHERE s.id = $1`, [id]);
  if (!found) throw err.notFound('settlement_not_found');
  return found;
}
/** The order first, then what the settlement says now. */
async function lockSettlement(tx: Tx, id: string): Promise<{ order: OrderRow; settlement: Settlement }> {
  const order = await lockOrder(tx, (await getSettlement(tx, id)).orderId);
  return { order, settlement: await getSettlement(tx, id) };
}
const settlementOf = (tx: Tx, attempt: AttemptRow) => getSettlement(tx, attempt.revisionSettlementId!);

async function save(tx: Tx, settlement: Settlement, now: Date, fields: Record<string, unknown>, evidence: Record<string, unknown> = {}) {
  const keys = Object.keys(fields);
  await tx.query(`UPDATE revision_settlements SET evidence = evidence || $2::jsonb, updated_at = $3${keys.map((key, i) => `, ${key} = $${i + 4}`).join('')} WHERE id = $1`,
    [settlement.id, JSON.stringify(evidence), now, ...keys.map((key) => fields[key])]);
}

/** `step` is part of the key: one start, one time limit, one per payment, one per moment the order moves on. */
export async function queueSettlement(tx: Tx, settlement: Pick<Settlement, 'id' | 'orderId'>, step: string, dueAt: Date, now: Date) {
  await enqueueJob(tx, { kind: 'revision.settle', operationKey: `revision.settle:${settlement.id}:${step}`,
    payload: { orderId: settlement.orderId, settlementId: settlement.id }, dueAt, now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
}
type Watched = { attemptId: string } | { reservationId: string };
/** Money that has left must have a verified result by then, or Finance is told. */
async function queueReview(tx: Tx, settlement: Settlement, watched: Watched, now: Date) {
  await enqueueJob(tx, { kind: 'revision.review', operationKey: `revision.review:${Object.values(watched)[0]}`,
    payload: { orderId: settlement.orderId, settlementId: settlement.id, ...watched },
    dueAt: addMs(now, REVISION_PAYMENT_POLICY.reviewAfterMs), now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
}

const pointer = (settlement: Settlement) => ({ orderId: settlement.orderId, revisionId: settlement.revisionId, version: settlement.version });
async function tellBoth(tx: Tx, order: OrderRow, settlement: Settlement, kind: string, now: Date) {
  for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) {
    await notify(tx, { recipientId, eventKey: `${kind}:${settlement.revisionId}`, kind, payload: pointer(settlement), now });
  }
}

/** Who works for Finance in the order's market now, without the two sides of the order. */
export async function financeStaff(tx: Tx, order: OrderRow, now: Date): Promise<string[]> {
  return (await tx.query<{ id: string }>(
    `SELECT DISTINCT person_id AS id FROM role_grants WHERE role = 'FIN' AND revoked_at IS NULL AND (market_id IS NULL OR market_id = $1)
       AND granted_at <= $2 AND (expires_at IS NULL OR expires_at > $2) AND NOT (person_id = ANY($3::uuid[]))`,
    [order.marketId, now, [order.customerId, await makerPersonId(tx, order.makerId)]])).rows.map(({ id }) => id);
}

/** Tells the market's Finance staff once for each reason. The audit record remains even where nobody holds the role. */
async function alertFinance(tx: Tx, order: OrderRow, settlement: Settlement, reason: string, now: Date, detail: Record<string, unknown> = {}) {
  const action = 'order.change_settlement_review';
  const told = await tx.query('SELECT 1 FROM audit_events WHERE action = $1 AND subject_id = $2 AND reason = $3', [action, settlement.revisionId, reason]);
  if (told.rowCount) return;
  await recordAudit(tx, { actorId: null, action, subjectType: 'order_revision', subjectId: settlement.revisionId, marketId: order.marketId, reason,
    after: { orderId: order.id, amountMinor: settlement.amountMinor, state: settlement.state, ...detail }, at: now });
  for (const id of await financeStaff(tx, order, now)) {
    await notify(tx, { recipientId: id, eventKey: `finance.change_settlement_review:${settlement.revisionId}:${reason}`, kind: 'finance.change_settlement_review',
      payload: { orderId: order.id, revisionId: settlement.revisionId, reason }, now });
  }
}

// ---- whether the change can still take effect ----------------------------------------------------------------------------

/** Everything about the food and where it goes. What is left out is only what it costs. */
const food = ({ portions, description, address, lines }: AgreementTerms) => digest({ portions, description, address,
  // The order of these names means nothing, and the two sides of a comparison are not always read in the same one.
  lines: lines.map(({ unitPriceMinor: _price, ...line }) => ({ ...line, ingredients: [...line.ingredients].sort(), allergensDeclared: [...line.allergensDeclared].sort(),
    crossContact: [...line.crossContact].sort() })) });
const priceOnly = (settlement: Settlement) => food(settlement.base) === food(settlement.proposed);

const windowEnded = ({ until }: Settlement, now: Date) => until !== null && !isOpen(now, until);

/** Why this change can no longer take effect, or null. An agreed discount is still owed after the handover; less food is not. */
function stopReason(order: OrderRow, settlement: Settlement): string | null {
  if (settlement.revisionState !== 'settling') return settlement.reason ?? 'change_closed';
  if (order.status === 'completed') return settlement.amountMinor < 0 && priceOnly(settlement) ? null : 'order_ended';
  if (order.status !== 'confirmed' || order.cancelRequestedAt) return 'order_ended';
  return order.dispatchedAt && !priceOnly(settlement) ? 'order_left' : null;
}

/** A cancellation that returns nothing of the price: after departure, and of a confirmed pickup (P03-12). */
const leftFirst = (order: OrderRow) => order.cancelReason === 'customer_delivery_cancel_after_dispatch' || order.cancelReason === 'customer_pickup_cancel';
/** The customer cancelled like that and so pays for the food, at the price that was agreed. Sent or not makes no difference. */
const discountStillOwed = (order: OrderRow, settlement: Settlement) => leftFirst(order) && settlement.revisionState === 'settling' && settlement.amountMinor < 0 && priceOnly(settlement);

/** The payment this order was confirmed with, what can still be returned from it, and why nothing may move against it, if so. */
async function originalPayment(tx: Tx, order: OrderRow) {
  const { rows } = await tx.query<{ id: string; paymentMethodRef: string; review: boolean }>(
    `SELECT a.id, a.payment_method_ref AS "paymentMethodRef", manual_refund_disputed(a.id) OR EXISTS (
         SELECT 1 FROM payment_reconciliation_exceptions e WHERE e.seller_order_id = a.seller_order_id AND e.status = 'open') AS review
     FROM payment_attempts a JOIN journals j ON j.economic_event_key = 'capture:' || a.id AND j.kind = 'capture' AND j.provider_ref = a.provider_object_id
     WHERE a.seller_order_id = $1 AND a.status = 'succeeded'`, [order.id]);
  if (rows.length !== 1 || rows[0].review) return { problem: 'original_payment_under_review' } as const;
  const refundableMinor = await remainingCash(tx, order, { id: rows[0].id, amountMinor: order.totalMinor }, 'approved');
  return { problem: refundableMinor > 0 ? null : 'original_payment_returned', attemptId: rows[0].id, paymentMethodRef: rows[0].paymentMethodRef, refundableMinor };
}

/** Why money did not move is the customer's own business, and what stopped the maker is the maker's. The other side gets a neutral reason. */
const PRIVATE_REASONS = new Set(['payment_failed', 'payment_window_ended', 'original_payment_under_review', 'original_payment_returned', 'refund_exceeds_payment']);
const reasonForMaker = (reason: string | null) => reason && PRIVATE_REASONS.has(reason) ? 'payment_not_completed' : reason;
const reasonForCustomer = (reason: string | null) => reason && MAKER_ONLY.includes(reason) ? 'change_not_available' : reason;
/** For the operation, which both sides can read. */
const sharedReason = (reason: string | null) => reasonForMaker(reasonForCustomer(reason));

// ---- outcomes ------------------------------------------------------------------------------------------------------------

/** Ends the change. The order keeps its original terms and the extra food goes back. */
async function closeChange(tx: Tx, order: OrderRow, settlement: Settlement, reason: string, now: Date) {
  const closed = await tx.query(`UPDATE order_revisions SET state = 'failed', resolved_at = $2 WHERE id = $1 AND state = 'settling'`, [settlement.revisionId, now]);
  if (!closed.rowCount) return;
  await save(tx, settlement, now, {}, { reason });
  await releaseRevisionHolds(tx, { revisionId: settlement.revisionId, now });
  await recordAudit(tx, { actorId: null, action: 'order.change_failed', subjectType: 'order_revision', subjectId: settlement.revisionId, marketId: order.marketId, reason,
    after: { orderId: order.id, version: settlement.version, deltaMinor: settlement.amountMinor }, at: now });
  await tellBoth(tx, order, settlement, 'order.change_failed', now);
}
/** Nothing moved, or what moved is on its way back. */
async function fail(tx: Tx, order: OrderRow, settlement: Settlement, reason: string, now: Date) {
  if (settlement.state === 'succeeded' || settlement.state === 'failed') return;
  await save(tx, settlement, now, { state: 'failed' }, { reason });
  await settleOperation(tx, { operationId: settlement.operationId, status: 'failed', result: { ...pointer(settlement), code: sharedReason(reason) }, now });
  await closeChange(tx, order, settlement, reason, now);
}
async function succeed(tx: Tx, order: OrderRow, settlement: Settlement, now: Date, proof: Record<string, unknown>, evidence: Record<string, unknown>) {
  await save(tx, settlement, now, { state: 'succeeded', settled_at: now, ...proof }, evidence);
  await settleOperation(tx, { operationId: settlement.operationId, status: 'succeeded', result: pointer(settlement), now });
  await recordAudit(tx, { actorId: null, action: 'order.change_settled', subjectType: 'order_revision', subjectId: settlement.revisionId, marketId: order.marketId,
    after: { orderId: order.id, deltaMinor: settlement.amountMinor, ...evidence }, at: now });
  await appendOutbox(tx, { eventType: 'order.change_settled', aggregateType: 'order_revision', aggregateId: settlement.revisionId, aggregateVersion: settlement.version,
    marketId: order.marketId, payload: { orderId: order.id }, occurredAt: now });
  if (settlement.revisionState !== 'settling') return;
  await tellBoth(tx, order, settlement, 'order.change_settled', now);
  await queueSettlement(tx, settlement, 'activate', now, now);
}

/** The settlement and its jobs, in the transaction that records the last approval. The caller holds the order. */
export async function startSettlement(tx: Tx, order: OrderRow, revision: { id: string; deltaMinor: number }, by: { actorId: string; now: Date }) {
  const { actorId, now } = by;
  const operationId = await createOperation(tx, { kind: 'order.change_settlement', subjectId: order.id,
    visibleTo: [order.customerId, await makerPersonId(tx, order.makerId)], now });
  const until = revision.deltaMinor > 0 ? addMs(now, REVISION_PAYMENT_POLICY.windowMs) : null; // the customer's time to pay, from this approval
  const { rows: [{ id }] } = await tx.query<{ id: string }>(
    `INSERT INTO revision_settlements (revision_id, seller_order_id, market_id, currency, amount_minor, operation_key, operation_id, state, actor_id, created_at, updated_at, retry_deadline_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $9, $10) RETURNING id`,
    [revision.id, order.id, order.marketId, order.currency, revision.deltaMinor, `revision:${revision.id}`, operationId, actorId, now, until]);
  await queueSettlement(tx, { id, orderId: order.id }, 'start', now, now);
  if (until) await queueSettlement(tx, { id, orderId: order.id }, 'window', until, now);
}

/**
 * Does the next step that is due and safe, whatever woke it. It returns the extra payment to send or look up, which happens after this
 * transaction, or null when there is nothing to ask the bank.
 */
export async function advanceSettlement(tx: Tx, deps: AppDeps, settlementId: string): Promise<AttemptRow | null> {
  const { order, settlement } = await lockSettlement(tx, settlementId);
  const attempt = settlement.amountMinor > 0 ? await latestTopup(tx, settlement.id) : null;
  const now = deps.clock.now(); // after the locks
  await judgeSettled(tx, order, settlement.id, now); // first: another payment that is still open must not use up this wake-up
  await activateSettled(tx, deps, order, settlement.id);
  if (attempt && isLive(attempt)) return attempt; // judged again when it is sent
  if (settlement.revisionState !== 'settling' || settlement.state === 'succeeded') return null;
  const stop = stopReason(order, settlement);
  const sent = settlement.amountMinor < 0 ? await reductionOf(tx, order.id, settlement.id) : null;
  if (sent) { // its result decides
    if (stop) await dropFailedReduction(tx, order, settlement, sent, stop, now);
    return null;
  }
  if (stop && !discountStillOwed(order, settlement)) return fail(tx, order, settlement, stop, now).then(() => null);
  // Only an increase has a time limit, and a change agreed before migration 037, whose terms are too old to act on.
  if (windowEnded(settlement, now)) return fail(tx, order, settlement, settlement.amountMinor > 0 ? 'payment_window_ended' : 'change_expired', now).then(() => null);
  if (settlement.amountMinor === 0) {
    await succeed(tx, order, settlement, now, {}, { receipt: 'no_charge' });
    return null;
  }
  if (attempt || settlement.state === 'action_required') return null; // declined, or no card: the customer's turn
  // Refused when it is proposed. One agreed before that rule ends here, because the bank would refuse it without a clear answer.
  if (settlement.amountMinor > 0 && settlement.amountMinor < minimumChargeMinor(settlement.currency)) return fail(tx, order, settlement, 'increase_below_minimum', now).then(() => null);
  const original = await originalPayment(tx, order);
  if (original.problem) return fail(tx, order, settlement, original.problem, now).then(() => null);
  if (settlement.amountMinor < 0) {
    if (-settlement.amountMinor > original.refundableMinor!) await fail(tx, order, settlement, 'refund_exceeds_payment', now);
    else await reduce(tx, order, settlement, original.attemptId!, now);
    return null;
  }
  const refusal = await extraPaymentRefusal(tx, order, settlement, 'everything');
  const asked = deps.clock.now(); // it may have waited for the maker
  const problem = windowEnded(settlement, asked) ? 'payment_window_ended' : refusal;
  if (problem) return fail(tx, order, settlement, problem, asked).then(() => null);
  const card = await ownedPaymentMethod(tx, order, deps.payments.name, original.paymentMethodRef);
  if (card) return createTopup(tx, deps, order, settlement, card, null, asked);
  await askCustomer(tx, order, settlement, 'pay', asked);
  return null;
}

/** A settled change is judged whenever its order ends or leaves, and whenever another payment of it ends. */
async function judgeSettled(tx: Tx, order: OrderRow, settlementId: string, now: Date) {
  const settlement = await getSettlement(tx, settlementId);
  if (settlement.state !== 'succeeded' || settlement.revisionState !== 'settling') return;
  if (stands(order, settlement)) {
    // Less food was paid back and all of it was handed over: the lower price stands, at the maker's cost, and Finance is told (DL-52).
    if (!priceOnly(settlement)) await endAfterSuccess(tx, order, settlement, 'order_ended', now);
    return void await orAlert(tx, order, settlement, now, () => applyPriceOnly(tx, order, settlement, now));
  }
  const stop = stopReason(order, settlement);
  if (stop) await endAfterSuccess(tx, order, settlement, stop, now);
}

/** A lower price that was paid back for food that was handed over, or that the customer pays for after cancelling (`leftFirst`). Its money is split, and no new terms are made. */
const stands = (order: OrderRow, settlement: Settlement) => settlement.amountMinor < 0 && (order.status === 'completed' || (order.status === 'canceled' && leftFirst(order)));

/** Makes a settled change the agreement, if it still can be. The caller holds the order and the last extra payment, and has judged it. */
async function activateSettled(tx: Tx, deps: Pick<AppDeps, 'clock'>, order: OrderRow, settlementId: string) {
  const settlement = await getSettlement(tx, settlementId);
  if (settlement.state !== 'succeeded' || settlement.revisionState !== 'settling' || order.status !== 'confirmed' || stopReason(order, settlement)) return;
  await lockRevisionResources(tx, await activationResources(tx, order, settlement)); // everything this can touch, before the maker
  // Food that is being handed over is the food that was made. Only its price can still change.
  const stop = !priceOnly(settlement) && await handoffBegun(tx, order.id) ? 'order_left'
    // A discount that has gone back is kept: refusing it would take money from the customer again.
    : settlement.amountMinor < 0 ? null : await extraPaymentRefusal(tx, order, settlement, 'restriction');
  const now = deps.clock.now(); // it may have waited for the maker
  if (stop) return endAfterSuccess(tx, order, settlement, stop, now);
  if (await orAlert(tx, order, settlement, now, () => activateChange(tx, order, settlement, now))) await tellBoth(tx, order, settlement, 'order.change_activated', now);
}

/** All of a step or none of it. What fails is left as it was for Finance, holds the payout, and is tried again at the next wake-up. */
async function orAlert(tx: Tx, order: OrderRow, settlement: Settlement, now: Date, step: () => Promise<string | null>): Promise<boolean> {
  await tx.query('SAVEPOINT change_activation');
  const problem = await step(); // a database error is thrown, and the job runs again
  if (problem) await tx.query('ROLLBACK TO SAVEPOINT change_activation');
  await tx.query('RELEASE SAVEPOINT change_activation');
  if (problem) await alertFinance(tx, order, settlement, 'activation_failed', now, { problem });
  return !problem;
}

/** The order ended, or left with its original food, before the settled change became the agreement. */
async function endAfterSuccess(tx: Tx, order: OrderRow, settlement: Settlement, reason: string, now: Date) {
  if (settlement.amountMinor < 0) {
    // A cancellation has already counted what it could (`openReduction`). What is left is a business decision, not an automatic one.
    return alertFinance(tx, order, settlement, order.status === 'canceled' ? 'refunded_before_cancellation' : 'refunded_before_handover', now);
  }
  if (settlement.amountMinor > 0) {
    const { rows: [paid] } = await tx.query<{ id: string }>(`SELECT payment_attempt_id AS id FROM revision_settlement_links l JOIN payment_attempts a ON a.id = l.payment_attempt_id
      WHERE l.settlement_id = $1 AND a.status = 'succeeded' AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c WHERE c.payment_attempt_id = a.id)`, [settlement.id]);
    const attempt = await getAttempt(tx, paid.id, true);
    await postRevisionReturn(tx, { order, attemptId: attempt.id, amountMinor: attempt.amountMinor, now });
    await returnTopup(tx, order, settlement, attempt, now);
  }
  await closeChange(tx, order, settlement, reason, now);
}

// ---- the customer owes more ----------------------------------------------------------------------------------------------

const LIVE = ['processing', 'unknown', 'action_required'];
const isLive = (attempt: AttemptRow) => LIVE.includes(attempt.status);
async function latestTopup(tx: Tx, settlementId: string): Promise<AttemptRow | null> {
  const { rows: [last] } = await tx.query<{ id: string }>('SELECT id FROM payment_attempts WHERE revision_settlement_id = $1 ORDER BY attempt_no DESC LIMIT 1', [settlementId]);
  return last ? getAttempt(tx, last.id, true) : null;
}

/** The extra payments of changes that took effect. They are part of the price, and go back only with it. A cancellation has locked them. */
export async function keptExtraPayments(tx: Queryable, orderId: string): Promise<{ id: string; amountMinor: number }[]> {
  // Asked first, because a database from before migration 037 has no column that names the settlement of a payment.
  if (!await revisionsReady(tx) || !(await tx.query("SELECT 1 FROM order_revisions WHERE seller_order_id = $1 AND state = 'activated' LIMIT 1", [orderId])).rowCount) return [];
  return (await tx.query<{ id: string; amountMinor: number }>(
    `SELECT a.id, a.amount_minor AS "amountMinor" FROM payment_attempts a JOIN revision_settlements s ON s.id = a.revision_settlement_id JOIN order_revisions r ON r.id = s.revision_id
     WHERE a.seller_order_id = $1 AND a.status = 'succeeded' AND r.state = 'activated'
       AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c WHERE c.payment_attempt_id = a.id) ORDER BY a.id`, [orderId])).rows;
}

async function createTopup(tx: Tx, deps: Pick<AppDeps, 'payments'>, order: OrderRow, settlement: Settlement,
  card: { customerRef: string; paymentMethodRef: string }, predecessorId: string | null, now: Date): Promise<AttemptRow> {
  const window = deps.payments.createReplayWindowMs;
  const { rows: [attempt] } = await tx.query<{ id: string }>(
    `INSERT INTO payment_attempts (seller_order_id, attempt_no, predecessor_id, operation_key, operation_id, provider, provider_account, environment, customer_ref,
       payment_method_ref, amount_minor, currency, status, replay_window_ms, created_at, updated_at, revision_settlement_id)
     SELECT $1::uuid, n, $2, 'payment.revision:' || $3::text || ':' || n, $4, $5, $6, $7, $8, $9, $10, $11, 'processing', $12, $13, $13, $3::uuid
     FROM (SELECT coalesce(max(attempt_no), 0) + 1 AS n FROM payment_attempts WHERE seller_order_id = $1) next RETURNING id`,
    [order.id, predecessorId, settlement.id, settlement.operationId, deps.payments.name, deps.payments.account, deps.payments.environment, card.customerRef,
      card.paymentMethodRef, settlement.amountMinor, settlement.currency, Number.isSafeInteger(window) && window > 0 ? window : null, now]);
  await tx.query(`INSERT INTO revision_settlement_links (settlement_id, seller_order_id, market_id, currency, payment_attempt_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
    [settlement.id, order.id, order.marketId, settlement.currency, attempt.id, now]);
  await save(tx, settlement, now, { state: 'processing' });
  return getAttempt(tx, attempt.id);
}

/** A bank step and a new try share the same time limit, which began with the last approval. */
async function askCustomer(tx: Tx, order: OrderRow, settlement: Settlement, step: 'pay' | 'authenticate', now: Date) {
  await save(tx, settlement, now, { state: 'action_required' });
  await notify(tx, { recipientId: order.customerId, eventKey: `order.change_payment_needed:${settlement.id}:${step}`, kind: 'order.change_payment_needed',
    payload: { ...pointer(settlement), step, until: settlement.until }, now });
}

/** What may be done with an extra payment now. The caller holds the order and the attempt. Null: it was never sent and never will be. */
export async function decideTopup<A extends AttemptRow>(tx: Tx, order: OrderRow, attempt: A, clock: Date | (() => Date)) {
  const settlement = await settlementOf(tx, attempt);
  const stop = settlement.state === 'succeeded' ? 'already_settled' : stopReason(order, settlement);
  const unsent = !attempt.dispatchedAt && !attempt.providerObjectId && attempt.status === 'processing';
  const original = stop || !unsent ? null : (await originalPayment(tx, order)).problem;
  // Also for one that was sent and has no known payment: sending it again could be what makes the bank charge. It is still looked up.
  const refusal = stop || original || attempt.providerObjectId ? null : await extraPaymentRefusal(tx, order, settlement, 'everything');
  const now = typeof clock === 'function' ? clock() : clock; // after the locks
  const ended = windowEnded(settlement, now);
  const decision = { attempt, canceled: stop !== null, stepEnded: ended, maySend: !stop && !ended && !refusal, deadline: settlement.until, first: false };
  if (!unsent) return decision;
  const problem = stop ?? (ended ? 'payment_window_ended' : original ?? refusal);
  if (problem) {
    await tx.query(`UPDATE payment_attempts SET status = 'suppressed', updated_at = $2, resolved_at = $2 WHERE id = $1`, [attempt.id, now]);
    await fail(tx, order, settlement, problem, now);
    await judgeSettled(tx, order, settlement.id, now);
    return null;
  }
  if (attempt.replayWindowMs === null) return decision;
  await tx.query('UPDATE payment_attempts SET dispatched_at = $2, updated_at = $2 WHERE id = $1', [attempt.id, now]);
  await queueReview(tx, settlement, { attemptId: attempt.id }, now);
  return { ...decision, attempt: { ...attempt, dispatchedAt: now }, first: true };
}

/** The answer is missing. A known bank step stays on screen while its time lasts; everything else is unknown until it is looked up. */
export async function topupUnknown(tx: Tx, order: OrderRow, attempt: AttemptRow, error: string, now: Date) {
  const settlement = await settlementOf(tx, attempt);
  const waiting = attempt.status === 'action_required' && !stopReason(order, settlement) && !windowEnded(settlement, now);
  await tx.query('UPDATE payment_attempts SET status = $2, last_error = $3, updated_at = $4 WHERE id = $1', [attempt.id, waiting ? attempt.status : 'unknown', error, now]);
  if (!waiting && settlement.state !== 'succeeded' && settlement.state !== 'failed') await save(tx, settlement, now, { state: 'unknown' });
  await queuePaymentReconciliation(tx, attempt.id, now);
}

export async function topupFailed(tx: Tx, order: OrderRow, attempt: AttemptRow, failure: Pick<ChargeSnapshot, 'status' | 'failureCode'>, now: Date): Promise<string> {
  const settlement = await settlementOf(tx, attempt);
  const code = failure.status === 'canceled' ? 'payment_canceled' : failure.failureCode ?? 'payment_failed';
  await tx.query(`UPDATE payment_attempts SET status = 'definite_failure', failure_code = $2, resolved_at = $3, updated_at = $3 WHERE id = $1`, [attempt.id, code, now]);
  if (settlement.state === 'succeeded' || settlement.state === 'failed') { // an earlier payment already decided it
    await judgeSettled(tx, order, settlement.id, now);
    return 'failed';
  }
  await recordAudit(tx, { actorId: null, action: 'order.change_payment_failed', subjectType: 'order_revision', subjectId: settlement.revisionId, marketId: order.marketId,
    reason: code, after: { orderId: order.id, attemptNo: attempt.attemptNo }, at: now });
  const { rows: [{ tries }] } = await tx.query<{ tries: number }>('SELECT count(*)::int AS tries FROM payment_attempts WHERE revision_settlement_id = $1', [settlement.id]);
  const final = stopReason(order, settlement) ?? (windowEnded(settlement, now) ? 'payment_window_ended'
    : tries > REVISION_PAYMENT_POLICY.maxRetries ? 'payment_failed' : null);
  if (final) await fail(tx, order, settlement, final, now);
  else await askCustomer(tx, order, settlement, 'pay', now);
  return 'failed';
}

/** Every answer about an extra payment ends here, from the worker and from the bank's own messages. The caller holds the order and the attempt. */
export async function applyTopupSnapshot(tx: Tx, deps: Pick<AppDeps, 'payments' | 'clock'>, order: OrderRow, attempt: AttemptRow, snapshot: ChargeSnapshot): Promise<string> {
  let now = deps.clock.now();
  const invalid = !providerMatches(attempt, deps.payments) ? 'charge_scope_mismatch' : chargeMismatch(snapshot.block ? { ...attempt, providerObjectId: null } : attempt, snapshot) ?? (attempt.dispatchedAt ? null : 'charge_without_dispatch');
  if (invalid) {
    await recordPaymentException(tx, { provider: attempt.provider, account: snapshot.account, environment: snapshot.environment, objectId: snapshot.objectId,
      sellerOrderId: order.id, reason: invalid, now });
    return 'mismatch';
  }
  if (snapshot.block) return applyBlock(tx, order, attempt, snapshot, now);
  if (!attempt.providerObjectId) await tx.query('UPDATE payment_attempts SET provider_object_id = $2, updated_at = $3 WHERE id = $1', [attempt.id, snapshot.objectId, now]);
  const paid = { ...attempt, providerObjectId: snapshot.objectId };
  const fee = async () => { if (snapshot.feeMinor !== null) await recordActualFee(tx, { order, attemptId: attempt.id, feeMinor: snapshot.feeMinor, now }); };
  if (attempt.status === 'succeeded') {
    if (snapshot.status === 'succeeded' && attempt.feeMinor === null) await fee();
    return 'duplicate';
  }
  if (snapshot.status === 'succeeded') {
    const settlement = await settlementOf(tx, attempt);
    const stop = settlement.state === 'succeeded' ? 'already_settled'
      : stopReason(order, settlement) ?? await extraPaymentRefusal(tx, order, settlement, 'restriction');
    now = deps.clock.now(); // it may have waited for the maker
    if (settlement.state === 'failed') await alertFinance(tx, order, settlement, 'paid_after_closing', now);
    await tx.query(`UPDATE payment_attempts SET status = 'succeeded', failure_code = NULL, last_error = NULL, resolved_at = $2, updated_at = $2 WHERE id = $1`, [attempt.id, now]);
    if (!stop) {
      const { journalId } = await postRevisionTopup(tx, { order, attemptId: attempt.id, amountMinor: attempt.amountMinor, providerRef: snapshot.objectId, now });
      await fee();
      await succeed(tx, order, settlement, now, { provider: attempt.provider, provider_account: attempt.account, environment: attempt.environment,
        provider_ref: snapshot.objectId, journal_id: journalId }, { attemptId: attempt.id });
      return 'settled';
    }
    await postReturnableCaptureJournal(tx, { order, attemptId: attempt.id, amountMinor: attempt.amountMinor, providerRef: snapshot.objectId, now });
    await fee();
    await returnTopup(tx, order, settlement, paid, now);
    await fail(tx, order, settlement, stop, now);
    await judgeSettled(tx, order, settlement.id, now);
    return 'refund_queued';
  }
  if (!isLive(attempt)) return 'duplicate';
  if (snapshot.status === 'failed' || snapshot.status === 'canceled') return topupFailed(tx, order, paid, snapshot, now);
  await queuePaymentReconciliation(tx, attempt.id, now);
  if (snapshot.status === 'processing') return 'pending';
  if (attempt.status !== 'action_required') {
    await tx.query(`UPDATE payment_attempts SET status = 'action_required', failure_code = 'authentication_required', updated_at = $2 WHERE id = $1`, [attempt.id, now]);
    const settlement = await settlementOf(tx, attempt);
    if (settlement.state !== 'succeeded' && !stopReason(order, settlement)) await askCustomer(tx, order, settlement, 'authenticate', now);
  }
  return 'action_required';
}

/**
 * Our own payment that only uses up the key of one that never arrived (blockCharge). Cancelled, it proves that the original cannot charge.
 * Its number goes in the audit record and never on the attempt: a real payment that still arrives has another number, and must be returned.
 */
async function applyBlock(tx: Tx, order: OrderRow, attempt: AttemptRow, block: ChargeSnapshot, now: Date) {
  if (!isLive(attempt)) return 'duplicate';
  if (attempt.providerObjectId || block.status !== 'canceled') { // a known payment decides, or the block must still be cancelled
    await queuePaymentReconciliation(tx, attempt.id, now);
    return 'pending';
  }
  await recordAudit(tx, { actorId: null, action: 'order.change_payment_blocked', subjectType: 'payment_attempt', subjectId: attempt.id, marketId: order.marketId,
    after: { orderId: order.id, providerObjectId: block.objectId, operationKey: attempt.operationKey }, at: now });
  return topupFailed(tx, order, attempt, block, now);
}

/** One refund of the whole extra payment, on that payment, the way it was paid. */
async function returnTopup(tx: Tx, order: OrderRow, settlement: Settlement, attempt: AttemptRow, now: Date) {
  const remedyKey = `return-capture:${attempt.id}`;
  await requestRefund(tx, { remedyKey, sellerOrderId: order.id, attemptId: attempt.id, amountMinor: attempt.amountMinor, currency: attempt.currency, reason: 'order_change_not_applied', now });
  const { rows: [reservation] } = await tx.query<{ id: string }>('SELECT id FROM refund_reservations WHERE remedy_key = $1', [remedyKey]);
  await tx.query(`INSERT INTO revision_settlement_compensations (settlement_id, seller_order_id, market_id, currency, payment_attempt_id, refund_reservation_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`, [settlement.id, order.id, order.marketId, attempt.currency, attempt.id, reservation.id, now]);
  await queueReview(tx, settlement, { reservationId: reservation.id }, now);
  await recordAudit(tx, { actorId: null, action: 'order.change_payment_returned', subjectType: 'payment_attempt', subjectId: attempt.id, marketId: order.marketId,
    after: { orderId: order.id, revisionId: settlement.revisionId, amountMinor: attempt.amountMinor }, at: now });
  await notify(tx, { recipientId: order.customerId, eventKey: `payment.returning:${attempt.id}`, kind: 'payment.returning', payload: { orderId: order.id, amountMinor: attempt.amountMinor }, now });
}

// ---- the customer owes less ----------------------------------------------------------------------------------------------

interface Reduction { settlementId: string; revisionId: string; reservationId: string; attemptId: string; amountMinor: number; settled: boolean }
/** The money reserved to go back for the order's agreed reduction, if any. Reserving it is the point of no return. */
async function reductionOf(tx: Queryable, orderId: string, settlementId: string | null = null): Promise<Reduction | null> {
  const { rows: [found] } = await tx.query<Reduction>(
    `SELECT s.id AS "settlementId", s.revision_id AS "revisionId", rr.id AS "reservationId", rr.payment_attempt_id AS "attemptId", rr.amount_minor AS "amountMinor", rr.settled_at IS NOT NULL AS settled
     FROM revision_settlements s JOIN order_revisions r ON r.id = s.revision_id JOIN revision_settlement_links l ON l.settlement_id = s.id
     JOIN refund_reservations rr ON rr.id = l.refund_reservation_id
     WHERE s.seller_order_id = $1 AND CASE WHEN $2::uuid IS NULL THEN r.state = 'settling' ELSE s.id = $2 END`, [orderId, settlementId]);
  return found ?? null;
}

async function reduce(tx: Tx, order: OrderRow, settlement: Settlement, attemptId: string, now: Date) {
  const amountMinor = -settlement.amountMinor;
  const remedyKey = `revision:${settlement.revisionId}`;
  const { journalId } = await postRevisionReduction(tx, { order, revisionId: settlement.revisionId, amountMinor, now });
  await requestRefund(tx, { remedyKey, sellerOrderId: order.id, attemptId, amountMinor, currency: settlement.currency, reason: 'order_change_reduction', now });
  const { rows: [reservation] } = await tx.query<{ id: string }>('SELECT id FROM refund_reservations WHERE remedy_key = $1', [remedyKey]);
  await tx.query(`INSERT INTO revision_settlement_links (settlement_id, seller_order_id, market_id, currency, refund_reservation_id, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
    [settlement.id, order.id, order.marketId, settlement.currency, reservation.id, now]);
  await save(tx, settlement, now, { state: 'processing', journal_id: journalId });
  await queueReview(tx, settlement, { reservationId: reservation.id }, now);
  await reductionSettled(tx, order, now); // returned store credit needs no bank
}

/** Any refund of the order has settled. The caller holds the order. */
export async function reductionSettled(tx: Tx, order: OrderRow, now: Date) {
  if (!await revisionsReady(tx)) return;
  const { rows } = await tx.query<{ id: string; reservationId: string }>(
    `SELECT s.id, rr.id AS "reservationId" FROM revision_settlements s JOIN revision_settlement_links l ON l.settlement_id = s.id JOIN refund_reservations rr ON rr.id = l.refund_reservation_id
     WHERE s.seller_order_id = $1 AND s.state NOT IN ('succeeded', 'failed') AND rr.settled_at IS NOT NULL`, [order.id]);
  for (const { id, reservationId } of rows) {
    const settlement = await getSettlement(tx, id);
    const { rows: [sent] } = await tx.query<Record<string, unknown>>(`SELECT provider, provider_account, environment, provider_object_id AS provider_ref FROM refunds
      WHERE reservation_id = $1 AND status = 'settled' AND provider_object_id IS NOT NULL`, [reservationId]);
    await succeed(tx, order, settlement, now, sent ?? {}, { reservationId });
    await judgeSettled(tx, order, id, now);
  }
}

/** The bank refused a refund that a change owes. The amount stays reserved, and Finance sends it again under its usual command. */
export async function changeRefundFailed(tx: Tx, order: OrderRow, reservationId: string, now: Date) {
  if (!await revisionsReady(tx)) return;
  const { rows: [owed] } = await tx.query<{ id: string; reduction: boolean }>(
    `SELECT settlement_id AS id, true AS reduction FROM revision_settlement_links WHERE refund_reservation_id = $1
     UNION ALL SELECT settlement_id, false FROM revision_settlement_compensations WHERE refund_reservation_id = $1`, [reservationId]);
  if (!owed) return;
  const settlement = await getSettlement(tx, owed.id);
  if (owed.reduction) {
    const sent = (await reductionOf(tx, order.id, settlement.id))!;
    const stop = stopReason(order, settlement);
    if (stop && await dropFailedReduction(tx, order, settlement, sent, stop, now)) return;
    await save(tx, settlement, now, { state: 'action_required' });
  }
  await alertFinance(tx, order, settlement, 'refund_failed', now);
}

/**
 * The bank confirmed that a refund for less food was not returned, and the original food was handed over or has left (`stopReason`). The
 * original price stays, and the refund can no longer be sent. That includes a customer who cancels after departure: that cancellation
 * returns nothing, so it counted nothing. Any other cancellation counted the refund, which stays owed. So does an agreed discount.
 */
async function dropFailedReduction(tx: Tx, order: OrderRow, settlement: Settlement, sent: Reduction, reason: string, now: Date): Promise<boolean> {
  const counted = order.status === 'canceled' && !leftFirst(order);
  if (priceOnly(settlement) || counted) return false;
  const capture = await getAttempt(tx, sent.attemptId, true); // as the retry command locks them
  const { rows: [last] } = await tx.query<{ status: string }>('SELECT status FROM refunds WHERE reservation_id = $1 ORDER BY attempt_no DESC LIMIT 1 FOR UPDATE', [sent.reservationId]);
  if (last.status !== 'failed') return false;
  await postRevisionReductionDropped(tx, { order, revisionId: settlement.revisionId, amountMinor: sent.amountMinor, now });
  await fail(tx, order, settlement, reason, now);
  await restoreSettledCredit(tx, order, capture, now); // store credit that waited for this refund
  return true;
}
/** Read by the retry commands after they lock the refund. */
export async function assertReductionOwed(tx: Tx, reservationId: string) {
  if (!await revisionsReady(tx)) return;
  const { rowCount } = await tx.query(`SELECT 1 FROM revision_settlement_links l JOIN revision_settlements s ON s.id = l.settlement_id
    WHERE l.refund_reservation_id = $1 AND s.state = 'failed'`, [reservationId]);
  if (rowCount) throw err.conflict('refund_no_longer_owed');
}

export interface OpenReduction {
  /** The part of what the cancellation owes that the reduction has already sent. It is posted against `liability:revision_unapplied`. */
  coveredMinor: number;
  /** The settlement that ends with the cancellation, because all of it is covered. Otherwise it stays open for Finance, which hears of it when the order's end wakes it. */
  covered: string | null;
  /** What the customer gets of this reduction in all. */
  returnedMinor: number;
}
/** An agreed reduction that is not in force yet, for a cancellation that owes `owedMinor`. With nothing owed, an agreed discount is still paid. Writes nothing. */
export async function openReduction(db: Queryable, order: OrderRow, owedMinor: number, paysForFood: boolean): Promise<OpenReduction> {
  const none = { coveredMinor: 0, covered: null, returnedMinor: 0 };
  // Asked first, because a database from before migration 037 has no such columns, and most orders have no change.
  if (!await revisionsReady(db) || !(await db.query("SELECT 1 FROM order_revisions WHERE seller_order_id = $1 AND state = 'settling'", [order.id])).rowCount) return none;
  const sent = await reductionOf(db, order.id);
  if (sent) {
    const coveredMinor = Math.min(sent.amountMinor, owedMinor);
    return { coveredMinor, covered: coveredMinor === sent.amountMinor ? sent.settlementId : null, returnedMinor: sent.amountMinor };
  }
  if (!paysForFood) return none;
  const { rows: [agreed] } = await db.query<Settlement>(`${SELECT} WHERE s.seller_order_id = $1 AND r.state = 'settling'`, [order.id]);
  return agreed && agreed.amountMinor < 0 && priceOnly(agreed) ? { ...none, returnedMinor: -agreed.amountMinor } : none;
}
/** The caller holds the order and every slot and stock row the change holds. */
export const endCoveredReduction = async (tx: Tx, order: OrderRow, settlementId: string, now: Date) =>
  closeChange(tx, order, await getSettlement(tx, settlementId), 'order_ended', now);

// ---- unknown for too long ------------------------------------------------------------------------------------------------

const unresolved = async (tx: Tx, watched: Watched) => 'attemptId' in watched
  ? isLive(await getAttempt(tx, watched.attemptId))
  : !!(await tx.query('SELECT 1 FROM refund_reservations WHERE id = $1 AND settled_at IS NULL', [watched.reservationId])).rowCount;
export async function reviewSettlement(tx: Tx, settlementId: string, watched: Watched, clock: Clock) {
  const { order, settlement } = await lockSettlement(tx, settlementId);
  if (await unresolved(tx, watched)) await alertFinance(tx, order, settlement, 'outcome_unknown', clock.now());
}

// ---- requests ------------------------------------------------------------------------------------------------------------

async function ownSettlement(tx: Tx, order: OrderRow, revisionId: string): Promise<Settlement> {
  const { rows: [found] } = await tx.query<Settlement>(`${SELECT} WHERE s.revision_id = $1 AND s.seller_order_id = $2`, [revisionId, order.id]);
  if (found) return found;
  const known = await tx.query('SELECT 1 FROM order_revisions WHERE id = $1 AND seller_order_id = $2', [revisionId, order.id]);
  throw err.notFound(known.rowCount ? 'settlement_not_found' : 'revision_not_found');
}

/**
 * One more try, by the customer, with one of their saved cards. The amount is the agreed one; nothing about it can be sent. If the maker may
 * no longer sell the change, it ends here, and the answer is the one every closed change gives. That answer is returned, not thrown, so the
 * end of the change is kept.
 */
export async function payDifference({ tx, actor, deps }: TxContext, orderId: string, revisionId: string, input: { expectedVersion: number; paymentMethodRef: string }): Promise<CommandResult> {
  const order = await lockOrder(tx, orderId);
  if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
  const settlement = await ownSettlement(tx, order, revisionId);
  const last = await latestTopup(tx, settlement.id);
  if (input.expectedVersion !== settlement.version) throw err.conflict('revision_changed', { currentVersion: settlement.version });
  if (settlement.amountMinor <= 0) throw err.conflict('nothing_to_pay');
  if (settlement.state === 'succeeded') throw err.conflict('already_paid');
  if (settlement.state === 'failed' || stopReason(order, settlement)) throw err.conflict('change_closed');
  if (settlement.state !== 'action_required' || (last && last.status !== 'definite_failure')) throw err.conflict('attempt_in_progress');
  const inTime = () => {
    const now = deps.clock.now();
    if (windowEnded(settlement, now)) throw err.gone('payment_window_expired', { until: settlement.until });
    return now;
  };
  inTime();
  // Before the stock, products and maker are locked: a card that cannot be used ends nothing and keeps nobody waiting.
  const card = await ownedPaymentMethod(tx, order, deps.payments.name, input.paymentMethodRef);
  if (!card) throw err.invalid('payment_method_not_owned');
  const refusal = await extraPaymentRefusal(tx, order, settlement, 'everything');
  const now = inTime(); // again after the locks
  if (refusal) {
    await fail(tx, order, settlement, refusal, now);
    return { statusCode: 409, body: { error: { code: 'change_closed', messageKey: 'errors.change_closed' } } };
  }
  const attempt = await createTopup(tx, deps, order, settlement, card, last?.id ?? null, now);
  await queueSettlement(tx, settlement, `pay:${attempt.attemptNo}`, now, now);
  await recordAudit(tx, { actorId: actor.personId, action: 'order.change_payment_requested', subjectType: 'order_revision', subjectId: revisionId, marketId: order.marketId,
    after: { orderId, attemptNo: attempt.attemptNo }, at: now });
  return accepted({ operationId: settlement.operationId, state: 'processing' });
}

/** The bank step the customer can finish now. Read before and after the bank is asked, so a change in between is refused. */
export async function changePaymentAction(tx: Tx, input: { orderId: string; revisionId: string; personId: string; clock: Clock; provider: PaymentProvider }) {
  const order = await lockOrder(tx, input.orderId);
  if (order.customerId !== input.personId) throw err.notFound('order_not_found');
  const settlement = await ownSettlement(tx, order, input.revisionId);
  const attempt = await latestTopup(tx, settlement.id);
  if (attempt?.status !== 'action_required' || !attempt.providerObjectId || !providerMatches(attempt, input.provider) || settlement.state !== 'action_required'
    || !settlement.until || windowEnded(settlement, input.clock.now()) || stopReason(order, settlement)) throw err.conflict('payment_action_unavailable');
  return { attempt: { ...attempt, providerObjectId: attempt.providerObjectId }, until: settlement.until };
}

export async function completeChangePaymentAction({ tx, actor, deps }: TxContext, orderId: string, revisionId: string) {
  const { attempt } = await changePaymentAction(tx, { orderId, revisionId, personId: actor.personId, clock: deps.clock, provider: deps.payments });
  const now = deps.clock.now();
  await enqueueJob(tx, { kind: 'payment.reconcile', operationKey: `payment.action_complete:${attempt.id}`, payload: { attemptId: attempt.id }, dueAt: now, now,
    maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
  return { operationId: attempt.operationId };
}

const LABELS = {
  paying: { en: 'Payment pending', ar: 'الدفع قيد الانتظار' }, paid: { en: 'Payment received', ar: 'تم استلام الدفع' },
  returning: { en: 'Refund pending', ar: 'رد المبلغ قيد الانتظار' }, returned: { en: 'Refund sent', ar: 'تم رد المبلغ' },
  none: { en: 'Nothing to pay', ar: 'لا يوجد مبلغ مستحق' }, failed: { en: 'Change not applied', ar: 'لم يتم تطبيق التغيير' },
} as const;
function labelOf(state: SettlementState, amountMinor: number) {
  if (state === 'failed') return LABELS.failed;
  if (amountMinor === 0) return LABELS.none;
  if (amountMinor > 0) return state === 'succeeded' ? LABELS.paid : LABELS.paying;
  return state === 'succeeded' ? LABELS.returned : LABELS.returning;
}

/** For the order screen: where the difference of the agreed change stands. */
export async function readSettlementState(db: Queryable, revisionId: string) {
  const { rows: [found] } = await db.query<Pick<Settlement, 'operationId' | 'state' | 'amountMinor'>>(
    'SELECT operation_id AS "operationId", state, amount_minor AS "amountMinor" FROM revision_settlements WHERE revision_id = $1', [revisionId]);
  return found ? { operationId: found.operationId, state: found.state, label: labelOf(found.state, found.amountMinor) } : null;
}

/** What both sides may know. The customer also sees what they can do, until when, and whether an extra payment went back. */
export async function readSettlement({ tx, actor, now }: TxContext, orderId: string, revisionId: string) {
  const order = await getOrder(tx, orderId);
  const role = await resolveViewer(tx, order, actor);
  const settlement = await ownSettlement(tx, order, revisionId);
  const state = settlement.revisionState === 'failed' ? 'failed' : settlement.state;
  const step = async () => {
    if (state !== 'action_required' || settlement.amountMinor < 0) return {};
    const { rowCount } = await tx.query(`SELECT 1 FROM payment_attempts WHERE revision_settlement_id = $1 AND status = 'action_required'`, [settlement.id]);
    return { step: rowCount ? 'authenticate' : 'pay', until: settlement.until };
  };
  const returned = async () => (await tx.query('SELECT 1 FROM revision_settlement_compensations WHERE settlement_id = $1', [settlement.id])).rowCount ? { returned: true } : {};
  return {
    operationId: settlement.operationId, revisionId, version: settlement.version, state, currency: settlement.currency, deltaMinor: settlement.amountMinor,
    label: labelOf(state, settlement.amountMinor), ...(state === 'failed' ? { reason: role === 'maker' ? reasonForMaker(settlement.reason) : reasonForCustomer(settlement.reason) } : {}),
    ...(settlement.amountMinor === 0 && state === 'succeeded' ? { receipt: 'no_charge' } : {}),
    ...(role === 'customer' ? { ...await step(), ...await returned() } : {}), serverNow: now,
  };
}
