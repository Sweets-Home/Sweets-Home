import { randomUUID } from 'node:crypto';
import type { Queryable, Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { DomainError, err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { closeAttempt, foodExpired, latestAttempt, verdictOf, type Attempt } from '../handoff/attempts';
import { ensureFirstAttempt, photoCount } from '../handoff/handoff';
import { lockRevisionResources, releaseCommittedWork } from '../inventory/slots';
import { recordDisposition } from '../inventory/stock';
import { reversePayable } from '../ledger/payables';
import { appliedDelta, chargeMakerProcessorCost, postCustomerCancel, postMakerCancelChanges, postMakerCancelReversal } from '../ledger/postings';
import { remainingCash, remedyCapture } from '../operations/remedy-cash';
import { recordOutcome } from '../operations/trust/outcomes';
import { handoffClaims } from '../orders/amendments';
import { termsInForce } from '../orders/invoices';
import { makerPersonId, revisionsReady, updateOrder, type OrderRow } from '../orders/repo';
import { cancellationSnapshot, freeCancelRight, windowIsFinal } from '../orders/reschedule';
import { getAttempt, recordPaymentException } from './attempts';
import { effectiveProcessingFee } from './fees';
import { requestRefund, reservedOn } from './refunds';
import { endCoveredReduction, financeStaff, keptExtraPayments, openReduction, type OpenReduction } from './revision-settlement';

// P03-12 · What the cancellation of a confirmed, paid order does (R14, R12).
//
// Who cancels and when decides what is owed, and nothing else does: no amount and no departure time comes from a client.
//
//   before departure   the delivery fee and its tax          the maker keeps the rest of their part
//   after departure    nothing                               the maker keeps their part
//   a pickup           nothing                               the maker keeps their part
//   the free right     everything, commission included       the maker owes only the bank's fee for the first payment
//   the maker          everything, commission included       the maker owes only the bank's fee for the first payment
//   support for them   the same as the maker
//   food expired       nothing, as after departure or for a pickup      after a proven no-show, or a refusal by the customer (P03-14)
//
// Lock order: the order, its payments by id, stock by id, slots by id. The clock is read last. No provider is called here.

/** Food that the customer did not come for, or refused. No request ends such an order: the food expires. */
type ExpiredKind = 'customer_no_show' | 'customer_undelivered';
export type CancelKind = 'customer_before_departure' | 'customer_after_departure' | 'customer_pickup' | 'customer_free' | 'maker' | 'support_for_maker' | ExpiredKind;
export type CancelledBy = { role: 'customer' } | { role: 'maker'; reason: string; disposition: 'return_to_stock' | 'waste' }
  | { role: 'support'; staffRole: string; reason: string } | { role: 'expiry'; kind: ExpiredKind };

const POLICY = 'cancellation-v1';
const inFull = (kind: CancelKind) => kind === 'customer_free' || kind === 'maker' || kind === 'support_for_maker';
/** Nothing goes back: the customer pays for the food at the price that was agreed. */
const paysForFood = (kind: CancelKind) => !inFull(kind) && kind !== 'customer_before_departure';
/**
 * The stored reason. A free cancellation is stored as `maker_canceled`, because the late bank fee, the payouts and the reconciliation know a
 * full refund only by it. Expired food is stored as the late cancellation whose money it has, because a discount that is still open and the money
 * trail know it only by that. What really happened is in `cancel_decisions.trigger_kind`, and `cancellationView` shows that instead.
 */
const REASON: Record<Exclude<CancelKind, ExpiredKind>, string> = {
  customer_before_departure: 'customer_delivery_cancel_before_dispatch', customer_after_departure: 'customer_delivery_cancel_after_dispatch',
  customer_pickup: 'customer_pickup_cancel', customer_free: 'maker_canceled', maker: 'maker_canceled', support_for_maker: 'maker_canceled',
};
const reasonOf = (order: OrderRow, kind: CancelKind) =>
  REASON[kind === 'customer_no_show' || kind === 'customer_undelivered' ? (order.method === 'delivery' ? 'customer_after_departure' : 'customer_pickup') : kind];
/** The stock reason when support cancels. Their own words may name a person, and makers read stock movements. */
const SUPPORT_STOCK_REASON = 'support_canceled_for_maker';
const EXPIRED_STOCK_REASON = 'food_expired';
/** The reason that people and other parts of the system are told for a free cancellation. */
const FREE_REASON = 'customer_free_right';

/**
 * Why this side cannot cancel alone, or null. The customer cannot take money back once either side has confirmed the handoff or asked for help
 * with it. The maker, whose cancellation returns everything, is stopped only by the customer's own confirmation that they have the food. A
 * customer who asks for help ("nobody is here") must not lose that refund. The bank stops both. The maker is never told which one it is.
 * Support, who cancels for the maker, is stopped by the same two (Ahmed Salah, 2026-12-30) and is told which. Expired food ends no order that
 * either side says was handed over.
 */
export async function cancelBlocked(db: Queryable, order: OrderRow, by: CancelledBy['role']): Promise<'handoff_started' | 'payment_disputed' | null> {
  const claims = await handoffClaims(db, order.id);
  if (by === 'customer' ? claims.customer || claims.maker : by === 'expiry' ? claims.confirmedBy.length : claims.confirmedBy.includes('customer')) return 'handoff_started';
  const { rows: [bank] } = await db.query<{ disputed: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded' AND manual_refund_disputed(id)) AS disputed`, [order.id]);
  return bank.disputed ? 'payment_disputed' : null;
}

const cancellable = (order: OrderRow) => order.status === 'confirmed' && order.paymentStatus === 'succeeded' && !order.cancelRequestedAt;

async function customerKind(db: Queryable, order: OrderRow): Promise<CancelKind> {
  if (await freeCancelRight(db, order)) return 'customer_free';
  if (order.method !== 'delivery') return 'customer_pickup';
  return order.dispatchedAt ? 'customer_after_departure' : 'customer_before_departure';
}

interface Owed { productMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number }
interface Plan {
  /** Owed in all, before a reduction that has already been sent is counted. */
  owed: Owed; owedMinor: number;
  reduction: OpenReduction;
  captureId: string;
  refunds: { attemptId: string; amountMinor: number }[]; refundMinor: number;
  /** Owed, but no longer on any payment. Only a full refund may have this, and Finance is told. */
  missingMinor: number;
  /** What stays paid when all of this is done. */
  keptMinor: number;
}

/** The tax of the delivery fee. Only a recorded one is returned: a share of the total is never guessed. */
async function deliveryTax(db: Queryable, order: OrderRow, deliveryMinor: number): Promise<number> {
  if (order.taxMinor === 0) return 0;
  const { rows: [recorded] } = await db.query<{ minor: number }>('SELECT delivery_tax_minor AS minor FROM synthetic_order_taxes WHERE seller_order_id = $1', [order.id]);
  if (!recorded || deliveryMinor !== order.deliveryMinor) throw err.conflict('delivery_cancel_tax_review_required');
  return recorded.minor;
}

/** What is owed, what of it an agreed reduction has sent, and which payments the rest goes back to. Writes nothing. */
async function planOf(db: Queryable, order: OrderRow, kind: CancelKind): Promise<Plan> {
  const inForce = (await termsInForce(db, order))?.totals ?? order;
  const owed: Owed = { productMinor: 0, serviceFeeMinor: 0, deliveryMinor: 0, taxMinor: 0 };
  if (inFull(kind)) Object.assign(owed, { productMinor: inForce.netProductMinor, serviceFeeMinor: inForce.serviceFeeMinor, deliveryMinor: inForce.deliveryMinor, taxMinor: inForce.taxMinor });
  else if (kind === 'customer_before_departure') Object.assign(owed, { deliveryMinor: inForce.deliveryMinor, taxMinor: await deliveryTax(db, order, inForce.deliveryMinor) });
  const owedMinor = owed.productMinor + owed.serviceFeeMinor + owed.deliveryMinor + owed.taxMinor;
  const reduction = await openReduction(db, order, owedMinor, paysForFood(kind));

  const capture = await remedyCapture(db, order);
  if (!capture) throw err.conflict(kind === 'maker' || kind === 'support_for_maker' ? 'maker_cancel_capture_unavailable' : 'remedy_capture_unavailable');
  // The first payment while it lasts, then the extra payments of changes that took effect. A refund that Finance has approved comes before a delivery fee.
  const sources = [{ id: capture.id, leftMinor: await remainingCash(db, order, capture, inFull(kind) ? 'none' : 'approved') }];
  for (const extra of await keptExtraPayments(db, order.id)) sources.push({ id: extra.id, leftMinor: extra.amountMinor - Number((await reservedOn(db, extra.id)).total) });
  let missingMinor = owedMinor - reduction.coveredMinor;
  const refunds = sources.flatMap(({ id, leftMinor }) => {
    const amountMinor = Math.min(missingMinor, Math.max(0, leftMinor));
    missingMinor -= amountMinor;
    return amountMinor ? [{ attemptId: id, amountMinor }] : [];
  });
  if (missingMinor && !inFull(kind)) throw err.conflict('delivery_cancel_refund_review_required');
  return { owed, owedMinor, reduction, captureId: capture.id, refunds, refundMinor: refunds.reduce((sum, refund) => sum + refund.amountMinor, 0), missingMinor,
    keptMinor: inForce.totalMinor - Math.max(owedMinor, reduction.returnedMinor) };
}

/** What the customer gets back and what stays paid if they cancel now, or null when they cannot do it alone. The app shows it before it asks. */
export async function cancelPreview(db: Queryable, order: OrderRow): Promise<{ refundDueMinor: number; keptMinor: number } | null> {
  if (!cancellable(order) || await cancelBlocked(db, order, 'customer')) return null;
  try {
    const { refundMinor, keptMinor } = await planOf(db, order, await customerKind(db, order));
    return { refundDueMinor: refundMinor, keptMinor };
  } catch (error) {
    if (error instanceof DomainError) return null; // the command would refuse it for the same reason
    throw error;
  }
}

/** How an order ends that the customer did not collect or refused. */
export const uncollectedKind = (result: string) => (result === 'no_show' ? 'customer_no_show' as const : 'customer_undelivered' as const);
/** What the customer gets back and what stays paid if the order ends that way, or null when it cannot be worked out now. The message before it says so. */
export async function uncollectedPreview(db: Queryable, order: OrderRow, result: string): Promise<{ returnMinor: number; keptMinor: number } | null> {
  try {
    const { refundMinor, keptMinor } = await planOf(db, order, uncollectedKind(result));
    return { returnMinor: refundMinor, keptMinor };
  } catch (error) {
    if (error instanceof DomainError) return null; // the ending would stop for the same reason
    throw error;
  }
}

/** Whether the maker can cancel this order alone. */
export const makerMayCancel = async (db: Queryable, order: OrderRow) =>
  cancellable(order) && !await windowIsFinal(db, order) && !await cancelBlocked(db, order, 'maker');

/** What support is told when they cannot cancel for the maker. */
const forSupport = (blocked: 'handoff_started' | 'payment_disputed') => (blocked === 'handoff_started' ? 'customer_confirmed_receipt' : blocked);

const photosSent = async (db: Queryable, orderId: string) => (await db.query<{ photos: number }>(`SELECT ${photoCount('$1')} AS photos`, [orderId])).rows[0].photos;

/** What support sees before they cancel for the maker: whether they can, what goes back, what each side has said about the handoff, and the number of photos. */
export async function supportCancelPreview(db: Queryable, order: OrderRow) {
  const { confirmedBy, reviewRequestedBy } = await handoffClaims(db, order.id);
  const facts = { timeFinal: await windowIsFinal(db, order), confirmedBy, reviewRequestedBy, photos: await photosSent(db, order.id) };
  const no = (blockedBy: string) => ({ allowed: false, blockedBy, refundDueMinor: null, ...facts });
  if (!cancellable(order)) return no('order_not_open');
  const blocked = await cancelBlocked(db, order, 'support');
  if (blocked) return no(forSupport(blocked));
  try {
    return { allowed: true, blockedBy: null, refundDueMinor: (await planOf(db, order, 'support_for_maker')).refundMinor, ...facts };
  } catch (error) {
    if (error instanceof DomainError) return no(error.code); // the command would refuse it for the same reason
    throw error;
  }
}

/** Everything the order holds in stock and in the kitchen, in one sorted step. Two steps could wait for another order in a circle. */
async function lockEverythingHeld(tx: Tx, orderId: string) {
  if (!await revisionsReady(tx)) return;
  const { rows } = await tx.query<{ stockItemId: string | null; slotId: string | null }>(
    `SELECT stock_item_id AS "stockItemId", NULL::uuid AS "slotId" FROM reservations WHERE seller_order_id = $1
     UNION SELECT NULL, slot_id FROM slot_holds WHERE seller_order_id = $1 AND state <> 'released'
     UNION SELECT stock_item_id, slot_id FROM revision_holds WHERE seller_order_id = $1 AND state <> 'released'`, [orderId]);
  await lockRevisionResources(tx, { stockItemIds: rows.flatMap((row) => row.stockItemId ?? []), slotIds: rows.flatMap((row) => row.slotId ?? []) });
}

/**
 * The open try to hand the food over, whichever it is, ends with the order. The first one gets the agreed time before that: Plan 05 scores no try
 * that is open or has another time. A later one keeps the time of its own terms.
 */
async function openAttempt(tx: Tx, order: OrderRow, now: Date): Promise<string | null> {
  const { rows: [open] } = await tx.query<{ id: string; sequence: number }>('SELECT id, sequence FROM handoff_attempts WHERE seller_order_id = $1 AND result IS NULL', [order.id]);
  if (open?.sequence === 1) await ensureFirstAttempt(tx, order, { actorId: null, now });
  return open?.id ?? null;
}

/**
 * Finance hears of money that is owed on the books and that no payment has left. The difference stays on the refund obligation until they close
 * it. The bank may have paid it already: a refund it first refused and then paid has an exception of its own, and the audit row names it.
 */
async function reportMissing(tx: Tx, order: OrderRow, plan: Plan, now: Date) {
  const { provider, account, environment, providerObjectId } = await getAttempt(tx, plan.captureId);
  const reason = 'cancel_refund_limited';
  const { rows: paid } = await tx.query<{ id: string }>(
    `SELECT id FROM payment_reconciliation_exceptions WHERE seller_order_id = $1 AND status = 'open' AND reason = 'refund_success_after_failure' ORDER BY opened_at, id`, [order.id]);
  await recordPaymentException(tx, { provider, account, environment, objectId: providerObjectId!, sellerOrderId: order.id, reason, now });
  await recordAudit(tx, { actorId: null, action: `order.${reason}`, subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, reason,
    after: { missingMinor: plan.missingMinor, owedMinor: plan.owedMinor, refundMinor: plan.refundMinor,
      ...(paid.length ? { paidAfterFailureExceptionIds: paid.map(({ id }) => id) } : {}) }, at: now });
  for (const recipientId of await financeStaff(tx, order, now)) {
    await notify(tx, { recipientId, eventKey: `finance.${reason}:${order.id}`, kind: `finance.${reason}`, payload: { orderId: order.id, reason }, now });
  }
}

/** The one cancellation of a confirmed order. The caller has locked it and has checked who asks and the version they saw. */
export async function cancelConfirmed(ctx: Pick<TxContext, 'tx' | 'actor'> & { deps: Pick<TxContext['deps'], 'clock'> }, order: OrderRow, by: CancelledBy): Promise<OrderRow> {
  const { tx } = ctx;
  /** Nobody ends an order whose food expired. What needs a person then names the reviewer who decided before. */
  const actorId = by.role === 'expiry' ? null : ctx.actor.personId;
  const personId = ctx.actor.personId;
  if (!cancellable(order) && by.role === 'support') throw err.conflict('support_cancel_not_available', { reason: 'order_not_open', status: order.status });
  if (!cancellable(order)) throw err.conflict(by.role === 'maker' ? 'maker_cancel_not_available' : 'cancel_not_available', { status: order.status });
  if (by.role === 'maker' && await windowIsFinal(tx, order)) throw err.conflict('maker_cancel_needs_support', { supportAction: 'contact_support' });
  const { rows: payments } = await tx.query<{ id: string; feeMinor: number | null }>(
    `SELECT id, fee_minor AS "feeMinor" FROM payment_attempts WHERE seller_order_id = $1 AND status = 'succeeded' ORDER BY id FOR UPDATE`, [order.id]);
  const blocked = await cancelBlocked(tx, order, by.role);
  if (blocked && by.role === 'support') throw err.conflict('support_cancel_not_available', { reason: forSupport(blocked), status: order.status });
  if (blocked) throw err.conflict('cancel_needs_support', { status: order.status, reason: by.role === 'maker' ? 'needs_review' : blocked, supportAction: 'contact_support' });
  const kind = by.role === 'expiry' ? by.kind : by.role === 'maker' ? 'maker' : by.role === 'support' ? 'support_for_maker' : await customerKind(tx, order);
  const plan = await planOf(tx, order, kind);
  if (inFull(kind) && plan.owedMinor !== order.totalMinor + await appliedDelta(tx, order.id)) throw new Error('the price in force is not the price on the books');
  await lockEverythingHeld(tx, order.id);
  const now = ctx.deps.clock.now(); // after every lock

  const facts = await cancellationSnapshot(tx, order, now);
  const claims = await handoffClaims(tx, order.id); // as they were: the cancellation closes an open request
  const attemptId = await openAttempt(tx, order, now);
  const attempt = await latestAttempt(tx, order.id);
  // Support has not seen the food, so for them it never goes back on sale. Expired food never does, whatever the maker says.
  const disposition = by.role === 'maker' && !(attempt && foodExpired(attempt, now)) ? by.disposition : 'waste';
  if (by.role === 'expiry') {
    await recordDisposition(tx, { sellerOrderId: order.id, disposition, actorId: personId, makerId: order.makerId, reason: EXPIRED_STOCK_REASON, now });
  } else if (by.role !== 'customer') {
    const recorded = await recordDisposition(tx, { sellerOrderId: order.id, disposition, actorId: personId, makerId: order.makerId, reason: by.role === 'maker' ? by.reason : SUPPORT_STOCK_REASON, now });
    if (!recorded && order.orderType === 'ready') throw err.conflict('maker_cancel_stock_unavailable'); // an order for a time has work, not stock
  }
  if (!await reversePayable(tx, { sellerOrderId: order.id, now })) throw err.conflict(by.role !== 'customer' ? 'maker_cancel_payable_unavailable' : 'cancel_payable_unavailable');
  if (plan.reduction.covered) await endCoveredReduction(tx, order, plan.reduction.covered, now);

  const { coveredMinor } = plan.reduction;
  let journalId: string;
  let retainedMakerMinor = 0;
  if (inFull(kind)) {
    ({ journalId } = await postMakerCancelReversal(tx, { order, now, coveredMinor }));
    await postMakerCancelChanges(tx, { order, now });
    const feeMinor = await effectiveProcessingFee(tx, payments.find((payment) => payment.id === plan.captureId)!);
    if (feeMinor !== null) await chargeMakerProcessorCost(tx, { order, feeMinor, now }); // a fee the bank reports later is charged by payments/fees.ts
  } else {
    ({ journalId, retainedMakerMinor } = await postCustomerCancel(tx, { order, now, coveredMinor, deliveryMinor: plan.owed.deliveryMinor, taxMinor: plan.owed.taxMinor }));
  }
  const event = inFull(kind) ? `maker-cancel:${order.id}` : `customer-delivery-cancel:${order.id}`;
  for (const { attemptId: payment, amountMinor } of plan.refunds) {
    await requestRefund(tx, { remedyKey: payment === plan.captureId ? event : `${event}:${payment}`, sellerOrderId: order.id, attemptId: payment, amountMinor, currency: order.currency,
      reason: inFull(kind) ? 'maker_canceled' : 'customer_delivery_canceled_before_dispatch', now });
  }

  const updated = await updateOrder(tx, order.id, { status: 'canceled', cancel_reason: reasonOf(order, kind), terminal_at: now }); // also ends a proposed change and frees what it held
  await releaseCommittedWork(tx, { sellerOrderId: order.id, now });
  if (attemptId) await closeAttempt(tx, attemptId, attempt?.decided ?? null, now); // a pickup gets the result that support decided
  await tx.query('UPDATE handoff_review_requests SET resolved_at = $2, resolved_by = $3 WHERE seller_order_id = $1 AND resolved_at IS NULL', [order.id, now, personId]);
  const decisionId = await recordDecision(tx, order, { kind, plan, facts, journalId, actorId, event, now });
  if (facts.window) await recordForScore(ctx, order, { byCustomer: by.role === 'customer', decided: attempt?.decided ?? null, decisionId, missedAgreementRef: facts.lastRefusalId ?? undefined, now });
  if (plan.missingMinor) await reportMissing(tx, order, plan, now);

  const maker = await makerPersonId(tx, order.makerId);
  const { refundMinor } = plan;
  const say = (recipientId: string, name: string, eventKey: string, payload: Record<string, unknown>) =>
    notify(tx, { recipientId, eventKey, kind: name, payload: { orderId: order.id, ...payload }, now });
  const audit = { actorId, subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, at: now } as const;
  const seen = { disposition, handoffConfirmedBy: claims.confirmedBy, reviewRequestedBy: claims.reviewRequestedBy, dispatchedAt: order.dispatchedAt ?? null };
  if (by.role === 'maker') {
    await say(order.customerId, 'order.canceled_by_maker', `order.canceled_by_maker:${order.id}`, { refundMinor });
    await recordAudit(tx, { ...audit, action: 'order.canceled_by_maker', reason: by.reason, after: seen });
  } else if (by.role === 'support') {
    await say(order.customerId, 'order.canceled_for_maker', `order.canceled_for_maker:${order.id}:${order.customerId}`, { refundMinor });
    await say(maker, 'order.canceled_for_maker', `order.canceled_for_maker:${order.id}:${maker}`, {});
    await recordAudit(tx, { ...audit, action: 'order.canceled_for_maker', reason: by.reason, after: { role: by.staffRole, ...seen, photos: await photosSent(tx, order.id) } });
  } else if (by.role === 'expiry') {
    for (const person of [order.customerId, maker]) await say(person, 'order.ended_not_collected', `order.ended_not_collected:${order.id}:${person}`, { returnMinor: refundMinor });
    await recordAudit(tx, { ...audit, action: 'order.ended_not_collected', reason: kind, after: { returnMinor: refundMinor, keptMinor: plan.keptMinor, retainedMakerMinor, dispatchedAt: order.dispatchedAt ?? null } });
  } else if (kind === 'customer_free') {
    for (const person of [order.customerId, maker]) await say(person, 'order.canceled_free', `order.canceled_free:${order.id}:${person}`, { refundMinor });
    await recordAudit(tx, { ...audit, action: 'order.canceled_free', reason: FREE_REASON, after: { refundMinor, refusalResponseId: facts.refusalResponseId } });
  } else {
    for (const person of [order.customerId, maker]) await say(person, 'order.customer_late_cancel', `${event}:${person}`, { returnMinor: refundMinor });
    await recordAudit(tx, { ...audit, action: 'order.customer_late_cancel', reason: reasonOf(order, kind), after: { returnMinor: refundMinor, retainedMakerMinor, dispatchedAt: order.dispatchedAt ?? null } });
  }
  await appendOutbox(tx, { eventType: 'order.canceled', aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version, marketId: order.marketId,
    payload: { reason: kind === 'customer_free' ? FREE_REASON : reasonOf(order, kind) }, occurredAt: now });
  return updated;
}

/**
 * The maker's reliability score (Plan 05). A cancellation by the maker, or for them, counts with 0 points. One by the customer counts for nobody.
 * Only for an order with an agreed time: a completed ready order can never count, so a cancelled one must not either. After a refusal the
 * maker still owed the time that stood, so the refusal is named. If support has decided whose fault a failed handoff was, that counts, whoever
 * ends the order. The decision is the event, so one cancellation is recorded once.
 */
async function recordForScore({ tx, deps }: Parameters<typeof cancelConfirmed>[0], order: OrderRow, { byCustomer, decided, decisionId, missedAgreementRef, now }: {
  byCustomer: boolean; decided: Attempt['decided']; decisionId: string; missedAgreementRef?: string; now: Date;
}) {
  const { responsibility, finding } = decided ? verdictOf(decided).score
    : byCustomer ? { responsibility: 'customer' as const, finding: { kind: 'customer_canceled' as const } } : { responsibility: 'maker' as const, finding: { kind: 'failure' as const } };
  await recordOutcome(tx, deps.clock, { schemaVersion: 1, sellerOrderId: order.id, eventId: decisionId, version: 1, decidedAt: now.toISOString(), evidenceRefs: [decisionId],
    responsibility, finding: finding.kind === 'failure' ? { ...finding, missedAgreementRef } : finding });
}

/** What was decided, on which facts and rules, and the refunds that carry it out. A reduction belongs to its change and is not linked here. */
async function recordDecision(tx: Tx, order: OrderRow, { kind, plan, facts, journalId, actorId, event, now }: {
  kind: CancelKind; plan: Plan; facts: Awaited<ReturnType<typeof cancellationSnapshot>>; journalId: string; actorId: string | null; event: string; now: Date;
}): Promise<string> {
  const { owed } = plan;
  const id = randomUUID();
  await tx.query(
    `INSERT INTO cancel_decisions (id, seller_order_id, maker_id, market_id, customer_id, trigger_event_id, trigger_kind, invoice_id, departure_id, refusal_response_id, decided_at, policy_version,
       currency, product_minor, service_fee_minor, delivery_minor, tax_minor, refund_total_minor, journal_id, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $11)`,
    [id, order.id, order.makerId, order.marketId, order.customerId, randomUUID(), kind, facts.invoice.id, facts.departure?.id ?? null, facts.refusalResponseId, now,
      facts.rule ? `${POLICY}+${facts.rule}` : POLICY, order.currency, owed.productMinor, owed.serviceFeeMinor, owed.deliveryMinor, owed.taxMinor, plan.owedMinor, journalId, actorId]);
  await tx.query(
    `INSERT INTO cancel_decision_refunds (decision_id, seller_order_id, market_id, currency, refund_reservation_id, actor_id, created_at)
     SELECT $1, seller_order_id, $3, currency, id, $4, $5 FROM refund_reservations WHERE seller_order_id = $2 AND remedy_key = ANY($6) ORDER BY id`,
    [id, order.id, order.marketId, actorId, now, plan.refunds.map((refund) => (refund.attemptId === plan.captureId ? event : `${event}:${refund.attemptId}`))]);
  return id;
}

export type RefundStatus = 'due' | 'queued' | 'processing' | 'failed' | 'settled';
export interface CancellationView { kind: CancelKind; refundDueMinor: number; refunds: { amountMinor: number; status: RefundStatus }[] }

/**
 * Who cancelled, and what goes back because of it. `due`: owed, and nothing is sending it. `queued`: waiting to be sent. `processing`: the bank has
 * it. `failed`: the bank refused, and it is still owed. `settled`: the bank has proved it. A payment by card and credit is one amount here.
 */
export async function cancellationView(db: Queryable, order: OrderRow): Promise<CancellationView | null> {
  if (order.status !== 'canceled' || !order.confirmedAt || !await revisionsReady(db)) return null;
  const { rows: [decision] } = await db.query<{ id: string; kind: CancelKind }>(
    'SELECT id, trigger_kind AS kind FROM cancel_decisions WHERE seller_order_id = $1 ORDER BY decided_at DESC LIMIT 1', [order.id]);
  if (!decision) return null; // cancelled before decisions were recorded
  const { rows: refunds } = await db.query<{ amountMinor: number; status: RefundStatus }>(
    `SELECT rr.amount_minor AS "amountMinor", CASE WHEN rr.settled_at IS NOT NULL THEN 'settled' WHEN last.status = 'settled' THEN 'processing'
         WHEN last.status = 'due' AND EXISTS (SELECT 1 FROM jobs j WHERE j.operation_key = last.operation_key AND j.status IN ('ready', 'leased')) THEN 'queued' ELSE last.status END AS status
     FROM cancel_decision_refunds l JOIN refund_reservations rr ON rr.id = l.refund_reservation_id
     JOIN LATERAL (SELECT status, operation_key FROM refunds WHERE reservation_id = rr.id ORDER BY attempt_no DESC LIMIT 1) last ON true
     WHERE l.decision_id = $1 ORDER BY rr.amount_minor DESC, rr.id`, [decision.id]);
  return { kind: decision.kind, refundDueMinor: refunds.reduce((sum, refund) => sum + refund.amountMinor, 0), refunds };
}

/** The stored reason of a full refund, as people may read it: a free cancellation is never the maker's own. */
export const shownReason = (cancellation: CancellationView | null, reason: string | null) =>
  (cancellation?.kind === 'customer_free' && reason === 'maker_canceled' ? FREE_REASON : reason);
