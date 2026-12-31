import { addMs, isOpen } from '@sah/domain';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { command, created, ok, query, requirePerson, type TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import type { RouteModule } from '../../routes';
import type { AppDeps } from '../../worker-deps';
import {
  getCalendar, getSlot, isOffered, latestPreparationStart, liveRevisionHolds, lockRevisionResources, MAX_ADVANCE_DAYS, moveCommittedWork, offeredSlot, remainingWork, slotCutoffAt,
} from '../inventory/slots';
import { cancelBlocked } from '../payments/cancellation-effects';
import { ANSWER_AFTER_START_MS, handoffBegun, handoffClaims } from './amendments';
import { ensureAgreement } from './invoices';
import { closeProposal, getOrder, lockOrder, makerPersonId, resolveViewer, revisionsReady, type OrderRow } from './repo';
import { uuid } from './validation';

// P03-11 · Replacement windows (R12).
//
// The maker offers another time for a paid, dated order and the customer accepts or refuses it. Until an acceptance the old time stands.
// Proposals and answers are written once. `order_agreements.current_window_id` alone says which window is in force, and `windowInForce` is
// the one place that reads it. No price changes here: that is P03-06 to P03-08.
//
// Lock order: the order, the maker's calendar, stock by id, slots by id. The clock is read last.

// ---- the window in force -------------------------------------------------------------------------------------------------

export interface WindowInForce {
  /** The accepted proposal it comes from, or null for the time the order was bought with. */
  proposalId: string | null; acceptedAt: Date | null;
  slotId: string | null; startsAt: Date; endsAt: Date; zone: string | null;
  /** When ordering for it closes, and when preparation must start. A move keeps the lead time the order was bought with. */
  cutoffAt: Date | null; latestPreparationStart: Date | null;
}

/** The agreed time in SQL, for one order or for a list of them. */
export const AGREED_WINDOW = {
  startsAt: 'coalesce(w.starts_at, d.eta_starts_at, t.receiving_starts_at)', endsAt: 'coalesce(w.ends_at, d.eta_ends_at, t.receiving_ends_at)',
  from: `FROM seller_orders o LEFT JOIN order_schedule_terms t ON t.seller_order_id = o.id LEFT JOIN order_agreements a ON a.seller_order_id = o.id
       LEFT JOIN window_proposals w ON w.id = a.current_window_id LEFT JOIN window_responses r ON r.proposal_id = w.id
       LEFT JOIN LATERAL (SELECT eta_starts_at, eta_ends_at FROM delivery_terms WHERE seller_order_id = o.id ORDER BY version DESC LIMIT 1) d ON true`,
};

/**
 * The delivery or pickup time both sides agreed to last, or null for a ready order, which has none. Before a move it is the window of the
 * delivery terms, or of the schedule record for a pickup. Plan 05 starts from the same rows (`agreementAt` in trust/outcomes.ts).
 */
export async function windowInForce(db: Queryable, order: Pick<OrderRow, 'id' | 'makerId'>): Promise<WindowInForce | null> {
  if (!await revisionsReady(db)) return null;
  const { rows: [row] } = await db.query<Omit<WindowInForce, 'startsAt' | 'latestPreparationStart'> & { startsAt: Date | null; latestStart: string | null; leadMinutes: number | null }>(
    `SELECT w.id AS "proposalId", r.decided_at AS "acceptedAt", CASE WHEN w.id IS NULL THEN t.slot_id ELSE w.slot_id END AS "slotId",
       ${AGREED_WINDOW.startsAt} AS "startsAt", ${AGREED_WINDOW.endsAt} AS "endsAt", t.cutoff_at AS "cutoffAt",
       t.snapshot->>'zone' AS zone, t.snapshot->>'latestPreparationStart' AS "latestStart", (t.snapshot->>'leadMinutes')::int AS "leadMinutes"
     ${AGREED_WINDOW.from}
     WHERE o.id = $1`, [order.id]);
  if (!row?.startsAt) return null;
  const { latestStart, leadMinutes, startsAt, ...window } = row;
  if (!window.proposalId) return { ...window, startsAt, latestPreparationStart: latestStart ? new Date(latestStart) : null };
  const calendar = await getCalendar(db, order.makerId);
  return { ...window, startsAt, cutoffAt: calendar && slotCutoffAt(calendar, { startsAt }), latestPreparationStart: leadMinutes === null ? null : latestPreparationStart({ leadMinutes }, { startsAt }) };
}

// ---- what the answers decide ---------------------------------------------------------------------------------------------

/** Ahmed Salah's decision 8 (2026-12-23, approved by Abdulrahman Ibrahim 2026-12-24): accepting a later time ends the right. */
export const FREE_CANCEL_UNTIL_ACCEPTED = 'free-cancel-until-accepted-v1';
/** The other rule a market could have: one refusal gives the right until delivery. Used only by tests. */
export const FREE_CANCEL_UNTIL_DELIVERY = 'free-cancel-until-delivery-v1';
export type RescheduleRule = typeof FREE_CANCEL_UNTIL_ACCEPTED | typeof FREE_CANCEL_UNTIL_DELIVERY;

type Decision = 'accept' | 'reject';
interface Answer { id: string; proposalId: string; decision: Decision; decidedAt: Date }

/** The refusal that gives the right now, or null. An order keeps the rule of its first proposal. */
function rightOf(rule: string | null, answers: readonly Answer[]): Answer | null {
  const isRefusal = (answer: Answer) => answer.decision === 'reject';
  if (rule !== FREE_CANCEL_UNTIL_DELIVERY && hasAccepted(answers)) return null; // for good: a later refusal makes the time final instead
  return answers.find(isRefusal) ?? null;
}

const hasAccepted = (answers: readonly Answer[]) => answers.some((answer) => answer.decision === 'accept');
/**
 * Ahmed Salah's decision of 2026-12-29: a refusal after an accepted time ends the offers. The accepted time stays, and the maker can offer no
 * other, under either rule above. An offer that ran out or was replaced has no answer, so it ends nothing.
 */
const isFinal = (answers: readonly Answer[]) => hasAccepted(answers.slice(0, answers.map((answer) => answer.decision).lastIndexOf('reject') + 1));
/** The same rule in SQL, for a list of orders. `orderId` is a column. */
export const timeIsFinal = (orderId: string) => `EXISTS (SELECT 1 FROM window_responses ya JOIN window_proposals yp ON yp.id = ya.proposal_id
  JOIN window_proposals np ON np.seller_order_id = yp.seller_order_id AND np.sequence > yp.sequence JOIN window_responses na ON na.proposal_id = np.id
  WHERE ya.seller_order_id = ${orderId} AND ya.decision = 'accept' AND na.decision = 'reject')`;
/** Whether a refusal of the next offer would do that. Both sides are told before they act. */
const refusalIsFinal = (answers: readonly Answer[]) => hasAccepted(answers) && !isFinal(answers);

async function answersOf(db: Queryable, orderId: string): Promise<Answer[]> {
  return (await db.query<Answer>(
    `SELECT r.id, r.proposal_id AS "proposalId", r.decision, r.decided_at AS "decidedAt" FROM window_responses r JOIN window_proposals p ON p.id = r.proposal_id
     WHERE r.seller_order_id = $1 ORDER BY p.sequence`, [orderId])).rows;
}

/** The right in force. It ends with the order: when the food is handed over, or the order is cancelled. */
export async function freeCancelRight(db: Queryable, order: OrderRow) {
  if (order.status !== 'confirmed' || !await revisionsReady(db)) return null;
  const { rows: [agreement] } = await db.query<{ rule: string | null }>('SELECT reschedule_rule_version AS rule FROM order_agreements WHERE seller_order_id = $1', [order.id]);
  return agreement?.rule ? rightOf(agreement.rule, await answersOf(db, order.id)) : null;
}

/**
 * `available` says whether the customer can use the right alone now. While the facts are in dispute it stays, and support decides (P03-12).
 * The maker does not get it: it would tell them that the bank disputes a payment.
 */
const rightView = async (db: Queryable, order: OrderRow, refusal: Answer | null, forMaker: boolean) => ({
  entitled: refusal !== null, ...(forMaker ? {} : { available: refusal !== null && !await cancelBlocked(db, order, 'customer') }), since: refusal?.decidedAt ?? null });

/** Whether the accepted time is final. The maker then cannot cancel alone. */
export const windowIsFinal = async (db: Queryable, order: OrderRow) => await revisionsReady(db) && isFinal(await answersOf(db, order.id));

// ---- proposals -----------------------------------------------------------------------------------------------------------

type ProposalState = 'open' | 'accepted' | 'refused' | 'replaced' | 'expired' | 'void';
interface Proposal {
  proposalId: string; sequence: number; oldStartsAt: Date; oldEndsAt: Date; startsAt: Date; endsAt: Date; slotId: string; expiresAt: Date; createdAt: Date;
  decision: Decision | null; decidedAt: Date | null; newest: boolean;
}
const PROPOSALS = `SELECT p.id AS "proposalId", p.sequence, p.old_starts_at AS "oldStartsAt", p.old_ends_at AS "oldEndsAt", p.starts_at AS "startsAt", p.ends_at AS "endsAt",
    p.slot_id AS "slotId", p.expires_at AS "expiresAt", p.created_at AS "createdAt", r.decision, r.decided_at AS "decidedAt",
    NOT EXISTS (SELECT 1 FROM window_proposals n WHERE n.seller_order_id = p.seller_order_id AND n.sequence > p.sequence) AS newest
  FROM window_proposals p LEFT JOIN window_responses r ON r.proposal_id = p.id WHERE p.seller_order_id = $1`;

/** Why an order cannot be moved, or null. It must be paid, not yet on its way, not being cancelled, and no side may have begun the handoff. */
async function notMovable(db: Queryable, order: OrderRow): Promise<Record<string, unknown> | null> {
  if (order.status !== 'confirmed' || order.paymentStatus !== 'succeeded' || order.cancelRequestedAt || order.dispatchedAt) return { status: order.status };
  return await handoffBegun(db, order.id) ? { status: order.status, reason: 'handoff_started' } : null;
}
async function assertMovable(db: Queryable, order: OrderRow): Promise<void> {
  const why = await notMovable(db, order);
  if (why) throw err.conflict('window_not_available', why);
}
/**
 * Why the customer cannot give this answer, or null. A handoff that only the maker has begun must not take away the refusal and the right that
 * comes with it: it can be given until its deadline. Accepting would move an order that is being handed over, so that stays closed.
 */
async function notAnswerable(db: Queryable, order: OrderRow, decision: Decision): Promise<Record<string, unknown> | null> {
  const why = await notMovable(db, order);
  return why?.reason === 'handoff_started' && decision === 'reject' && !(await handoffClaims(db, order.id)).customer ? null : why;
}
async function openChange(db: Queryable, orderId: string) {
  return (await db.query<{ revisionId: string; version: number; state: 'proposed' | 'settling' }>(
    `SELECT id AS "revisionId", version, state FROM order_revisions WHERE seller_order_id = $1 AND state IN ('proposed', 'settling')`, [orderId])).rows[0];
}
/** An agreed change keeps the time and the slot it was agreed for until its money is settled. */
async function assertNothingSettling(db: Queryable, orderId: string): Promise<void> {
  if ((await openChange(db, orderId))?.state === 'settling') throw err.conflict('change_settling');
}

/** Read from the records, so it is right whether or not a timer has run. */
function stateOf(proposal: Proposal, movable: boolean, now: Date): ProposalState {
  if (proposal.decision) return proposal.decision === 'accept' ? 'accepted' : 'refused';
  if (!proposal.newest) return 'replaced';
  if (!isOpen(now, proposal.expiresAt)) return 'expired';
  return movable ? 'open' : 'void';
}

/** A command sent from a screen of before this is refused: 409 stale_version. */
async function nextVersion(tx: Tx, orderId: string): Promise<OrderRow> {
  await tx.query('UPDATE seller_orders SET version = version + 1 WHERE id = $1', [orderId]);
  return getOrder(tx, orderId);
}

const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const expectedVersion = z.number().int().positive();
const ProposeBody = z.strictObject({ expectedVersion, start: instant, end: instant }).refine((body) => body.start < body.end, { message: 'invalid_window' });
const RespondBody = z.strictObject({ expectedVersion, decision: z.enum(['accept', 'reject']) });

/** The time to answer: as for a change of the order (decision 1), and never past the start of the new time, which nobody can accept once it has begun. */
function answerDeadline(agreedStart: Date, newStart: Date, now: Date): Date {
  const deadline = addMs(isOpen(now, agreedStart) ? agreedStart : now, ANSWER_AFTER_START_MS);
  return deadline < newStart ? deadline : newStart;
}

const workOf = async (db: Queryable, orderId: string) => (await db.query<{ slotId: string; units: number }>(
  `SELECT slot_id AS "slotId", sum(units)::int AS units FROM (SELECT slot_id, units FROM slot_holds WHERE seller_order_id = $1 AND state = 'committed'
     UNION ALL SELECT slot_id, units FROM revision_holds WHERE seller_order_id = $1 AND state = 'committed' AND slot_id IS NOT NULL) held GROUP BY slot_id`, [orderId])).rows;

/**
 * The maker offers another time. It sells nothing and asks for no money, so a restricted maker may do it, and neither the closing time of
 * the new window nor its preparation time stops it: those protect the maker, who is the one asking (Ahmed Salah, 2026-12-23). The
 * new time must be open in the calendar, not started, and have room. Nothing is reserved until the customer accepts.
 */
export async function proposeWindow({ tx, actor, deps }: TxContext, orderId: string, input: z.infer<typeof ProposeBody>) {
  const order = await lockOrder(tx, orderId);
  if (await resolveViewer(tx, order, actor) !== 'maker') throw err.forbidden();
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  await assertMovable(tx, order);
  const agreed = await windowInForce(tx, order);
  if (!agreed?.slotId) throw err.conflict('window_not_available', { status: order.status, reason: 'no_agreed_window' });
  if (isFinal(await answersOf(tx, orderId))) throw err.conflict('window_final', { window: { startsAt: agreed.startsAt, endsAt: agreed.endsAt } });
  await assertNothingSettling(tx, orderId);
  const { start: startsAt, end: endsAt } = input;
  if (+startsAt === +agreed.startsAt && +endsAt === +agreed.endsAt) throw err.invalid('window_unchanged');

  const calendar = await getCalendar(tx, order.makerId, 'share');
  const now = deps.clock.now(); // after the locks
  if (!isOpen(now, startsAt)) throw err.invalid('window_in_past');
  const inReach = startsAt < addMs(now, MAX_ADVANCE_DAYS * 86_400_000);
  const slot = calendar && inReach ? await offeredSlot(tx, order.makerId, calendar, { startsAt, endsAt }, now) : null;
  if (!slot) throw err.conflict('slot_unavailable');
  const units = (await workOf(tx, orderId)).reduce((sum, held) => sum + held.units, 0);
  if (remainingWork(slot) < units) throw err.conflict('slot_full', { slotId: slot.id, remaining: remainingWork(slot) });

  await ensureAgreement(tx, order, now);
  const rule = await deps.rescheduleRule?.(tx, order.marketId) ?? FREE_CANCEL_UNTIL_ACCEPTED;
  await tx.query(`UPDATE order_agreements SET reschedule_rule_version = $2, version = version + 1, updated_at = $3 WHERE seller_order_id = $1 AND reschedule_rule_version IS NULL`, [orderId, rule, now]);
  const expiresAt = answerDeadline(agreed.startsAt, startsAt, now);
  const { rows: [{ proposalId }] } = await tx.query<{ proposalId: string }>(
    `INSERT INTO window_proposals (seller_order_id, maker_id, market_id, sequence, old_starts_at, old_ends_at, starts_at, ends_at, slot_id, expires_at, actor_id, created_at)
     SELECT $1, $2, $3, coalesce(max(sequence), 0) + 1, $4, $5, $6, $7, $8, $9, $10, $11 FROM window_proposals WHERE seller_order_id = $1 RETURNING id AS "proposalId"`,
    [orderId, order.makerId, order.marketId, agreed.startsAt, agreed.endsAt, startsAt, endsAt, slot.id, expiresAt, actor.personId, now]);
  const { version } = await nextVersion(tx, orderId);
  await enqueueJob(tx, { kind: 'order.window_expiry', operationKey: `order.window_expiry:${proposalId}`, payload: { orderId, proposalId }, dueAt: expiresAt, now });
  await recordAudit(tx, { actorId: actor.personId, action: 'order.window_proposed', subjectType: 'seller_order', subjectId: orderId, marketId: order.marketId, after: { proposalId, startsAt, endsAt, expiresAt }, at: now });
  await notify(tx, { recipientId: order.customerId, eventKey: `order.window_proposed:${proposalId}`, kind: 'order.window_proposed', payload: { orderId, proposalId, startsAt, endsAt, expiresAt }, now });
  return { proposalId, version, expiresAt };
}

/** The customer accepts or refuses. An answer is given once: repeating it says what holds now and writes nothing. */
export async function respondToWindow({ tx, actor, deps }: TxContext, orderId: string, proposalId: string, input: z.infer<typeof RespondBody>) {
  const { decision } = input;
  const order = await lockOrder(tx, orderId);
  if (await resolveViewer(tx, order, actor) !== 'customer') throw err.forbidden();
  const { rows: [proposal] } = await tx.query<Proposal>(`${PROPOSALS} AND p.id = $2`, [orderId, proposalId]);
  if (!proposal) throw err.notFound('window_proposal_not_found');
  const result = async (current: OrderRow) => {
    const window = await windowInForce(tx, current);
    return { proposalId, decision, freeCancel: await freeCancelRight(tx, current) !== null, final: isFinal(await answersOf(tx, orderId)), version: current.version,
      window: window && { proposalId: window.proposalId, startsAt: window.startsAt, endsAt: window.endsAt } };
  };
  if (proposal.decision) {
    if (proposal.decision !== decision) throw err.conflict('already_answered', { decision: proposal.decision });
    return result(order);
  }
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  const why = await notAnswerable(tx, order, decision);
  if (why) throw err.conflict('window_not_available', why);
  if (!proposal.newest) throw err.conflict('window_replaced');
  const now = decision === 'accept' ? await takeNewPlace(tx, deps, order, proposal) : deps.clock.now(); // after every lock
  if (!isOpen(now, proposal.expiresAt)) throw err.conflict('window_expired');

  await tx.query(
    `INSERT INTO window_responses (proposal_id, seller_order_id, market_id, customer_id, decision, decided_at, actor_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $4, $6)`,
    [proposalId, orderId, order.marketId, order.customerId, decision, now]);
  const { startsAt, endsAt } = proposal;
  if (decision === 'accept') await moveOrder(tx, order, proposal, now);
  else await tx.query('UPDATE order_agreements SET first_refusal_at = $2, version = version + 1, updated_at = $2 WHERE seller_order_id = $1 AND first_refusal_at IS NULL', [orderId, now]);
  const updated = await nextVersion(tx, orderId);
  const kind = decision === 'accept' ? 'order.window_accepted' : 'order.window_refused';
  const outcome = await result(updated);
  const details = decision === 'accept' ? { startsAt, endsAt } : { final: outcome.final };
  await recordAudit(tx, { actorId: actor.personId, action: kind, subjectType: 'seller_order', subjectId: orderId, marketId: order.marketId, after: { proposalId, ...details }, at: now });
  await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `${kind}:${proposalId}`, kind, payload: { orderId, proposalId, ...details }, now });
  return outcome;
}

/** Locks everything a move touches in one sorted step, and checks that the new window is still offered. Returns the time after the locks. */
async function takeNewPlace(tx: Tx, deps: AppDeps, order: OrderRow, proposal: Proposal): Promise<Date> {
  await assertNothingSettling(tx, order.id);
  const change = await openChange(tx, order.id);
  const calendar = await getCalendar(tx, order.makerId, 'share');
  const extras = change ? await liveRevisionHolds(tx, change.revisionId) : [];
  await lockRevisionResources(tx, {
    stockItemIds: extras.flatMap((hold) => hold.stockItemId ?? []),
    slotIds: [proposal.slotId, ...(await workOf(tx, order.id)).map((held) => held.slotId), ...extras.flatMap((hold) => hold.slotId ?? [])],
  });
  const slot = await getSlot(tx, proposal.slotId);
  const now = deps.clock.now();
  if (isOpen(now, proposal.expiresAt) && !(calendar && slot && isOffered(calendar, slot))) throw err.conflict('slot_closed');
  return now;
}

/** The caller holds every resource and has written the acceptance. If the new window has no room, nothing of this is kept. */
async function moveOrder(tx: Tx, order: OrderRow, proposal: Proposal, now: Date): Promise<void> {
  // A change that is still being discussed compares with the old time and holds its extra work there, so it ends. The maker can send it again.
  const change = await openChange(tx, order.id);
  await closeProposal(tx, order, 'superseded', { actorId: order.customerId, now });
  if (!await moveCommittedWork(tx, { order, toSlotId: proposal.slotId, now })) throw err.conflict('slot_full'); // no numbers: the customer receives this
  await tx.query('UPDATE order_agreements SET current_window_id = $2, version = version + 1, updated_at = $3 WHERE seller_order_id = $1', [order.id, proposal.proposalId, now]);
  await moveReview(tx, order, proposal, now);
  if (!change) return;
  for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) {
    await notify(tx, { recipientId, eventKey: `order.change_ended_by_move:${change.revisionId}`, kind: 'order.change_ended_by_move', payload: { orderId: order.id, revisionId: change.revisionId, version: change.version }, now });
  }
}

/**
 * A pickup that was already marked ready has a time for its review (P03-14). It comes as long after the new end as after the old one, with its
 * timer, so an earlier day is not reviewed on the old one. This only opens a review: the maker's old tap proves nothing for the new time.
 * Written here because `handoff/attempts.ts` needs this module.
 */
async function moveReview(tx: Tx, order: OrderRow, { proposalId, startsAt, endsAt }: Proposal, now: Date): Promise<void> {
  const { rows: [open] } = await tx.query<{ id: string; eligibleAt: Date; oldEnd: Date }>(
    `SELECT id, eligible_at AS "eligibleAt", agreed_ends_at AS "oldEnd" FROM handoff_attempts
     WHERE seller_order_id = $1 AND result IS NULL AND eligible_at IS NOT NULL AND agreed_ends_at IS NOT NULL`, [order.id]);
  if (!open) return;
  const eligibleAt = addMs(endsAt, open.eligibleAt.getTime() - open.oldEnd.getTime());
  await tx.query('UPDATE handoff_attempts SET window_proposal_id = $2, agreed_starts_at = $3, agreed_ends_at = $4, eligible_at = $5, updated_at = $6 WHERE id = $1',
    [open.id, proposalId, startsAt, endsAt, eligibleAt, now]);
  await enqueueJob(tx, { kind: 'handoff.wait', operationKey: `handoff.wait:${open.id}:${eligibleAt.toISOString()}`, payload: { orderId: order.id, attemptId: open.id }, dueAt: eligibleAt, now });
}

/** Says that nobody answered in time. It decides nothing: `stateOf` already reads an unanswered proposal as expired. */
export const handleWindowExpiry: JobHandler = async (job, deps, lease) => {
  const { orderId, proposalId } = z.object({ orderId: uuid, proposalId: uuid }).parse(job.payload);
  await lease.withLease(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const now = deps.clock.now(); // after the lock
    const { rows: [proposal] } = await tx.query<Proposal>(`${PROPOSALS} AND p.id = $2`, [orderId, proposalId]);
    if (!proposal || proposal.decision || !proposal.newest || await notAnswerable(tx, order, 'reject')) return;
    if (isOpen(now, proposal.expiresAt)) throw new RetryLater('window proposal still open', proposal.expiresAt.getTime() - now.getTime());
    for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) {
      await notify(tx, { recipientId, eventKey: `order.window_expired:${proposalId}`, kind: 'order.window_expired', payload: { orderId, proposalId }, now });
    }
  });
};

// ---- reads ---------------------------------------------------------------------------------------------------------------

const openView = ({ proposalId, startsAt, endsAt, expiresAt }: Proposal, answers: readonly Answer[]) =>
  ({ proposalId, startsAt, endsAt, expiresAt, refusalIsFinal: refusalIsFinal(answers) });
/** `canAccept` is false once the maker has begun the handoff: the time can then only be refused. */
async function openProposal(db: Queryable, order: OrderRow, now: Date): Promise<(ReturnType<typeof openView> & { canAccept: boolean }) | null> {
  if (order.status !== 'confirmed' || !await revisionsReady(db)) return null;
  const { rows: [newest] } = await db.query<Proposal>(`${PROPOSALS} ORDER BY p.sequence DESC LIMIT 1`, [order.id]);
  if (!newest || stateOf(newest, true, now) !== 'open' || await notAnswerable(db, order, 'reject')) return null;
  return { ...openView(newest, await answersOf(db, order.id)), canAccept: !await notMovable(db, order) };
}

/** For the order screen: the time that waits for an answer, and the right to cancel for free. Each is there only while it holds. */
export async function rescheduleView(db: Queryable, order: OrderRow, now: Date, forMaker: boolean) {
  const [windowProposal, refusal] = [await openProposal(db, order, now), await freeCancelRight(db, order)];
  return { ...(windowProposal ? { windowProposal } : {}), ...(refusal ? { freeCancel: await rightView(db, order, refusal, forMaker) } : {}) };
}

/** One page of the history. Until a refusal makes a time final, there is no limit on how many times a maker can offer. */
const PAGE = 20;
const HistoryQuery = z.strictObject({ before: z.coerce.number().int().min(1).max(2_000_000_000).optional() });

async function listWindows({ tx, actor, now }: TxContext, orderId: string, { before }: z.infer<typeof HistoryQuery>) {
  const order = await getOrder(tx, orderId);
  const role = await resolveViewer(tx, order, actor);
  const known = await revisionsReady(tx);
  const { rows } = known ? await tx.query<Proposal>(`${PROPOSALS} AND ($2::int IS NULL OR p.sequence < $2) ORDER BY p.sequence DESC LIMIT ${PAGE + 1}`, [orderId, before ?? null]) : { rows: [] };
  const movable = known && !await notMovable(tx, order);
  const answerable = known && !await notAnswerable(tx, order, 'reject');
  const window = await windowInForce(tx, order);
  const shown = rows.slice(0, PAGE).reverse();
  const answers = known ? await answersOf(tx, orderId) : [];
  const final = isFinal(answers);
  return {
    orderId, window: window && { proposalId: window.proposalId, startsAt: window.startsAt, endsAt: window.endsAt, zone: window.zone },
    proposals: shown.map((proposal) => ({
      proposalId: proposal.proposalId, sequence: proposal.sequence, old: { startsAt: proposal.oldStartsAt, endsAt: proposal.oldEndsAt }, startsAt: proposal.startsAt, endsAt: proposal.endsAt,
      state: stateOf(proposal, answerable, now), expiresAt: proposal.expiresAt, createdAt: proposal.createdAt, decidedAt: proposal.decidedAt,
    })),
    older: rows.length > PAGE ? shown[0].sequence : null, open: await openProposal(tx, order, now), freeCancel: await rightView(tx, order, await freeCancelRight(tx, order), role === 'maker'),
    final, refusalIsFinal: refusalIsFinal(answers),
    ...(role === 'maker' ? { canPropose: movable && !final && !!window?.slotId && (await openChange(tx, orderId))?.state !== 'settling' } : {}), serverNow: now,
  };
}

// ---- for the cancellation (P03-12) ---------------------------------------------------------------------------------------

/**
 * Everything a decision about a cancellation reads, at one moment. The caller holds the order, which every writer of these records takes.
 * Internal: it is no route and moves nothing. The food price, fee and tax are those of the invoice in force.
 */
export async function cancellationSnapshot(tx: Tx, order: OrderRow, now: Date) {
  await ensureAgreement(tx, order, now);
  const { rows: [agreement] } = await tx.query<{ firstRefusalAt: Date | null; rule: string | null; invoice: {
    id: string; version: number; productMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number; totalMinor: number; lines: unknown[] } }>(
    `SELECT a.first_refusal_at AS "firstRefusalAt", a.reschedule_rule_version AS rule, jsonb_build_object('id', i.id, 'version', i.version, 'productMinor', i.net_product_minor,
       'serviceFeeMinor', i.service_fee_minor, 'deliveryMinor', i.delivery_minor, 'taxMinor', i.tax_minor, 'totalMinor', i.total_minor, 'lines', i.lines) AS invoice
     FROM order_agreements a JOIN order_invoices i ON i.seller_order_id = a.seller_order_id AND i.version = a.active_invoice_version WHERE a.seller_order_id = $1`, [order.id]);
  const { rows: [departure] } = await tx.query<{ id: string; departedAt: Date }>(
    'SELECT id, departed_at AS "departedAt" FROM delivery_departures WHERE seller_order_id = $1 ORDER BY attempt LIMIT 1', [order.id]);
  // Asked first, because a database from before migration 037 has no column that names the settlement of a payment.
  const anyChange = !!(await tx.query('SELECT 1 FROM revision_settlements WHERE seller_order_id = $1 LIMIT 1', [order.id])).rowCount;
  const { rows: settlements } = !anyChange ? { rows: [] } : await tx.query<{ settlementId: string; revisionId: string; revisionState: string; state: string; amountMinor: number; operationId: string | null; providerRef: string | null;
    payments: { attemptId: string; status: string; amountMinor: number; providerRef: string | null }[] }>(
    `SELECT s.id AS "settlementId", s.revision_id AS "revisionId", r.state AS "revisionState", s.state, s.amount_minor AS "amountMinor", s.operation_id AS "operationId", s.provider_ref AS "providerRef",
       coalesce((SELECT jsonb_agg(jsonb_build_object('attemptId', p.id, 'status', p.status, 'amountMinor', p.amount_minor, 'providerRef', p.provider_object_id) ORDER BY p.attempt_no)
         FROM payment_attempts p WHERE p.revision_settlement_id = s.id), '[]') AS payments
     FROM revision_settlements s JOIN order_revisions r ON r.id = s.revision_id WHERE s.seller_order_id = $1 ORDER BY r.version`, [order.id]);
  const refusal = await freeCancelRight(tx, order);
  const answers = await answersOf(tx, order.id);
  const last = answers.at(-1);
  return {
    orderId: order.id, version: order.version, customerId: order.customerId, makerId: order.makerId, status: order.status, confirmedAt: order.confirmedAt,
    // An order that left before departures were recorded has only the time.
    departure: departure ?? (order.dispatchedAt ? { id: null, departedAt: order.dispatchedAt } : null), window: await windowInForce(tx, order),
    ...agreement, refusalResponseId: refusal?.id ?? null, freeCancel: refusal !== null, windowFinal: isFinal(answers),
    /** The customer's newest answer, when it is a refusal: the time that stood before it still stands. */
    lastRefusalId: last?.decision === 'reject' ? last.id : null, settlements, change: await openChange(tx, order.id) ?? null,
  };
}

// ---- routes --------------------------------------------------------------------------------------------------------------

/** A new time at a new price is two things. The price goes through a change of the order, where both sides approve it. */
function refusePrice(req: FastifyRequest): void {
  requirePerson(req);
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (Object.keys(body).some((key) => /minor$|price|^lines$/i.test(key))) throw err.invalid('price_change_separate');
}

export const windowRoutes: RouteModule = (app, deps) => {
  app.post('/v1/orders/:orderId/windows', async (req, reply) => {
    refusePrice(req);
    return command(deps, 'order.window_propose', ProposeBody, async (ctx, { params, body }) => created(await proposeWindow(ctx, uuid.parse(params.orderId), body)))(req, reply);
  });
  app.post('/v1/orders/:orderId/windows/:proposalId/respond', command(deps, 'order.window_respond', RespondBody, async (ctx, { params, body }) =>
    ok(await respondToWindow(ctx, uuid.parse(params.orderId), uuid.parse(params.proposalId), body))));
  app.get('/v1/orders/:orderId/windows', query(deps, (ctx, { params, query: page }) => listWindows(ctx, uuid.parse(params.orderId), HistoryQuery.parse(page))));
};
