import { addMs } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import type { Queryable, Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { hasRole } from '../identity/actor';
import { addDays, expandDate, getCalendar, localDateOf, resolveLocalInstant } from '../inventory/slots';
import type { OutcomeEvent } from '../operations/trust/outcomes';
import { getOrder, makerPersonId, resolveViewer, type OrderRow } from '../orders/repo';
import { windowInForce } from '../orders/reschedule';
import { canHandoff, ensureFirstAttempt, requestHandoffReview, type AuthorizedHandoff } from './handoff';

// P03-14, part A · Wait clocks, refusal and held food.
//
// The maker says what happened and the server stamps the time. A timer opens a review when the wait is over. One support person decides. Only
// their decision can lead to an ending, and only food that has expired ends an order. No amount and no time of an event comes from a client.
//
// An attempt is open while `result` is null. The steps in between are read from its columns and events. The review request of an order stays
// open until the order ends, whatever was decided: support sees every such order, no time is moved while food is held, and a customer cannot
// use a free cancellation after a no-show. What support decided stays in the `reviewed` events, and `result` is written when the order ends: it can
// be written only once, and support may have to decide again after the customer disagreed. After the decision a delivery is over all the same.
// A pickup is not: the customer can still come, until the food has expired.

const MINUTE = 60_000;
export const DELIVERY_WAIT_MS = 10 * MINUTE;
export const PICKUP_WAIT_MS = 30 * MINUTE;
/** A box that is ready has no agreed time. The customer gets at least this long before the 30 minutes start (Ahmed Salah, 2026-12-30). */
export const READY_BOX_MIN_MS = 120 * MINUTE;
/** Closing time on a day for which the maker saved no hours (Ahmed Salah, 2026-12-30). */
export const DEFAULT_CLOSING = '20:00';
/**
 * How long the customer always has after a message that may cost them the order (Ahmed Salah, 2026-12-31): that support has decided, or that the
 * maker gives the food up sooner.
 */
export const NOTICE_MS = 60 * MINUTE;
/** How often one attempt can be shortened, each time by at least a whole minute. */
export const HOLD_LIMIT = 3;
/** Reports by one person on one attempt. */
export const REPORT_LIMIT = 10;
const WAITING = { en: 'Waiting for confirmation', ar: 'بانتظار التأكيد' } as const;

export type Result = 'no_show' | 'refused' | 'failed';
export type Fault = 'customer' | 'maker' | 'unclear';
export type Basis = 'photo' | 'customer_confirmed' | 'pickup_place';
type Missing = 'in_time' | 'notice' | 'contact' | 'photo' | 'site' | 'report' | 'agreed_start' | 'customer_word';

/**
 * `failed` is never the customer's fault: that would keep the maker's money without the proof that a no-show needs.
 */
const FAULTS: Record<Result, readonly Fault[]> = { no_show: ['customer'], refused: ['customer', 'maker', 'unclear'], failed: ['maker', 'unclear'] };

type Verdict = { endsWhenFoodExpires: boolean; score: Pick<OutcomeEvent, 'responsibility' | 'finding'> };
/**
 * NOT PROVEN, the one place that says what happens then. No photo or location of the door, the wrong place, or nobody can tell. The order waits
 * for support, who cancel it for the maker: the customer gets everything back and nothing counts in the maker's score. This is how the
 * coordinator applied Ahmed Salah's answer of 2026-12-30 (photo and location as with Uber Eats). He may change it.
 */
const NOT_PROVEN: Verdict = { endsWhenFoodExpires: false, score: { responsibility: 'unresolved', finding: { kind: 'undetermined' } } };
/** What a decision means for the end of the order and for the maker's score, whoever ends it. */
export function verdictOf({ result, fault }: Pick<Decided, 'result' | 'fault'>): Verdict {
  if (fault === 'unclear') return NOT_PROVEN;
  if (fault === 'maker') return { endsWhenFoodExpires: false, score: { responsibility: 'maker', finding: { kind: 'failure' } } };
  return { endsWhenFoodExpires: true, score: { responsibility: 'customer', finding: { kind: result === 'no_show' ? 'no_show' : 'customer_canceled' } } };
}

// ---- what is known about an attempt ----------------------------------------------------------------------------------------

/** A decision and its time. `reports` are the numbers that its reviewer had seen. */
export interface Decided { result: Result; fault: Fault; reviewerId: string; decision: number; reports: Reports; at: string }
export interface Attempt {
  id: string; orderId: string; sequence: number; method: string | null; dispatchedAt: Date | null;
  agreedStartsAt: Date | null; agreedEndsAt: Date | null;
  /** When the customer accepted the time in force, if it was ever moved. */
  acceptedAt: Date | null;
  /** `notifiedAt` and `contactedAt` are the first taps for the time in force. What the maker did for an earlier time says nothing about this one. */
  arrivedAt: Date | null; notifiedAt: Date | null; contactedAt: Date | null; eligibleAt: Date | null;
  result: Result | 'completed' | null; disposition: string | null; siteNote: string | null;
  /** Every decision, the last one last. `decided` is that one. */
  decisions: Decided[]; decided: Decided | null;
  /** The end of the hold, once a decision has set it. The shortest one counts. */
  holdUntil: Date | null;
  /** How often the maker has shortened it. */
  holds: number;
  /** Sides that confirmed the handoff. */
  confirmedBy: string[];
  /** How many refusals and problems each side reported, and how many of them were refusals. */
  reports: Reports; refusals: number;
  /** The customer reported in the app that they had changed their mind, after the first tap for the time in force and before anyone had decided. */
  admitted: boolean;
}
export interface Reports { customer: number; maker: number }

/** The columns are written once, with the first tap. A tap after a later agreement is only an event, so then the events answer. */
const firstTap = (column: string, kinds: string) => `CASE WHEN w.at IS NULL OR a.${column} > w.at THEN a.${column}
         ELSE (SELECT min(e.occurred_at) FROM attempt_events e WHERE e.attempt_id = a.id AND e.kind IN (${kinds}) AND e.occurred_at > w.at) END`;

const NOTIFIED_AT = firstTap('notified_at', "'ready', 'arrival'");

/** Every attempt of these orders, the latest last. A database from before migration 029 has none. */
export async function attemptsOf(db: Queryable, orderIds: readonly string[]): Promise<Attempt[]> {
  if (!(await db.query<{ ready: boolean }>("SELECT to_regclass('handoff_attempts') IS NOT NULL AS ready")).rows[0].ready) return [];
  const { rows } = await db.query<Omit<Attempt, 'decided'>>(
    `SELECT a.id, a.seller_order_id AS "orderId", a.sequence, o.method, o.dispatched_at AS "dispatchedAt", a.agreed_starts_at AS "agreedStartsAt", a.agreed_ends_at AS "agreedEndsAt",
       w.at AS "acceptedAt", a.arrived_at AS "arrivedAt", ${NOTIFIED_AT} AS "notifiedAt", ${firstTap('contacted_at', "'contact'")} AS "contactedAt", a.eligible_at AS "eligibleAt", a.result, a.disposition, a.site_note AS "siteNote",
       d.decisions,
       (SELECT min((e.details->>'holdUntil')::timestamptz) FROM attempt_events e WHERE e.attempt_id = a.id AND e.kind IN ('reviewed', 'hold')) AS "holdUntil",
       (SELECT count(*)::int FROM attempt_events e WHERE e.attempt_id = a.id AND e.kind = 'hold') AS holds,
       ARRAY(SELECT c.party FROM handoff_confirmations c WHERE c.seller_order_id = a.seller_order_id ORDER BY 1) AS "confirmedBy",
       r.refusals, r.admitted, jsonb_build_object('customer', r.customer, 'maker', r.maker) AS reports
     FROM handoff_attempts a JOIN seller_orders o ON o.id = a.seller_order_id
     LEFT JOIN LATERAL (SELECT r.decided_at AS at FROM order_agreements g JOIN window_responses r ON r.proposal_id = g.current_window_id AND r.decision = 'accept' WHERE g.seller_order_id = a.seller_order_id) w ON true
     CROSS JOIN LATERAL (SELECT coalesce(jsonb_agg(jsonb_build_object('result', e.details->'result', 'fault', e.details->'fault', 'reviewerId', e.actor_id, 'decision', e.details->'decision', 'reports', e.details->'reports', 'at', e.occurred_at)
       ORDER BY (e.details->>'decision')::int), '[]') AS decisions, min(e.occurred_at) AS first_at FROM attempt_events e WHERE e.attempt_id = a.id AND e.kind = 'reviewed') d
     CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE e.kind = 'refusal')::int AS refusals,
       coalesce(bool_or(e.kind = 'refusal' AND e.actor_id = o.customer_id AND e.details->>'reason' = 'change_of_mind' AND e.occurred_at >= ${NOTIFIED_AT} AND (d.first_at IS NULL OR e.occurred_at < d.first_at)), false) AS admitted, count(*) FILTER (WHERE e.actor_id = o.customer_id)::int AS customer,
       count(*) FILTER (WHERE e.actor_id <> o.customer_id)::int AS maker FROM attempt_events e WHERE e.attempt_id = a.id AND e.kind IN ('refusal', 'problem')) r
     WHERE a.seller_order_id = ANY($1::uuid[]) ORDER BY a.seller_order_id, a.sequence`, [orderIds]);
  return rows.map((row) => ({ ...row, decided: row.decisions.at(-1) ?? null }));
}
/** Which of these attempts have a photo that says where it was taken. Read on its own: a handover or a cancellation has no business with photos. */
export const locatedAttempts = async (db: Queryable, attempts: readonly Attempt[]): Promise<ReadonlySet<string>> => new Set((await db.query<{ id: string }>(
  'SELECT DISTINCT attempt_id AS id FROM handoff_proofs WHERE attempt_id = ANY($1::uuid[]) AND latitude IS NOT NULL', [attempts.map(({ id }) => id)])).rows.map(({ id }) => id));
export const latestAttempt = async (db: Queryable, orderId: string): Promise<Attempt | undefined> => (await attemptsOf(db, [orderId])).at(-1);

/**
 * The customer can object to the first decision, and to the first one that puts the fault on them. The decision after that stands. So there are
 * two at most, or three if the first did not blame the customer and the second does.
 */
function isFinal(decisions: readonly Pick<Decided, 'fault'>[]): boolean {
  const earlier = decisions.slice(0, -1);
  return earlier.length > 0 && (decisions.at(-1)!.fault !== 'customer' || earlier.some(({ fault }) => fault === 'customer'));
}
/** The customer can object, and has not done it yet. */
const awaitsObjection = ({ decisions, decided, reports }: Attempt) => !!decided && !isFinal(decisions) && reports.customer <= decided.reports.customer;
/**
 * The customer reported something that a decision had not seen, while it was not final. The order then does not end by itself, and support decides
 * again. Numbers are compared and not times, so a report in the same moment as the decision is not lost.
 */
const contested = (attempt: Attempt) => !!attempt.decided && !isFinal(attempt.decisions) && !awaitsObjection(attempt);
/** Whether the order ends without support when the food expires. */
export const endsByItself = (attempt: Attempt): boolean => !!attempt.decided && verdictOf(attempt.decided).endsWhenFoodExpires && !contested(attempt);
/** Nothing of this attempt is handed over any more. The maker has taken a delivery back; a pickup waits at the maker's place. */
export const isOver = (attempt: Attempt): boolean => !!attempt.result || (attempt.method === 'delivery' && !!attempt.decided);

/**
 * The clock decides, not the job that follows it. If a side said during the hold that the food was handed over, it may really be gone: then it
 * does not expire, and support decides.
 */
export const foodExpired = (attempt: Attempt, now: Date): boolean =>
  attempt.disposition === 'expired' || (attempt.holdUntil !== null && attempt.holdUntil <= now && !attempt.confirmedBy.length);

/** Nobody has to do anything: the order ends by itself, and no side says that the food was handed over after all. */
const isSettled = (attempt: Attempt): boolean => endsByItself(attempt) && !attempt.confirmedBy.length;

export type OpenState = 'open' | 'waiting' | 'under_review' | 'held' | 'expired';
/** Where the last attempt of a confirmed order stands. Both pages of a side say this. While support has something to look at, that comes first. */
export function openState(attempt: Attempt | undefined, reviewing: boolean, now: Date): OpenState {
  if (attempt && isSettled(attempt)) return foodExpired(attempt, now) ? 'expired' : 'held';
  return reviewing ? 'under_review' : attempt?.notifiedAt ? 'waiting' : 'open';
}

const later = (...times: (Date | null)[]) => new Date(Math.max(...times.map((time) => time?.getTime() ?? 0)));

type Deciding = Pick<Attempt, 'holdUntil'> & { decisions: readonly Pick<Decided, 'fault' | 'at'>[] };
const noticeEnds = ({ at }: Pick<Decided, 'at'>) => addMs(new Date(at), NOTICE_MS);
/**
 * Until when the customer can object to the last decision: while the food is held, and never less than the notice after the message. A final
 * decision has no such time.
 */
const objectUntil = ({ decisions, holdUntil }: Deciding): Date | null => (decisions.length && holdUntil && !isFinal(decisions) ? later(holdUntil, noticeEnds(decisions.at(-1)!)) : null);
/** When an order that needs nobody ends. The food may have expired before. A notice that was once given stays, also when a later decision is final. */
export const orderEndsAt = ({ decisions, holdUntil }: Deciding): Date | null =>
  holdUntil && later(holdUntil, ...decisions.filter((_, n) => !isFinal(decisions.slice(0, n + 1))).map(noticeEnds));
/** Whether a report by the customer is still taken. */
const hears = (attempt: Attempt, now: Date) => !foodExpired(attempt, now) || now < (objectUntil(attempt) ?? now);
/** A try to reach the customer before the agreed time says nothing about whether they came (Ahmed Salah, 2026-12-31). */
const contactTooEarly = ({ agreedStartsAt }: Attempt, at: Date) => !!agreedStartsAt && at < agreedStartsAt;

/** What a no-show still needs. The same facts that the maker's score checks (`attemptsAt` in trust/outcomes.ts), so the two cannot disagree. `located`: see `locatedAttempts`. */
function missingFacts(attempt: Attempt, located: ReadonlySet<string>): Missing[] {
  const delivery = attempt.method === 'delivery';
  const said = delivery ? attempt.arrivedAt : attempt.notifiedAt;
  const missing: Missing[] = [];
  if (said && attempt.agreedEndsAt && said > attempt.agreedEndsAt) missing.push('in_time');
  if (!attempt.notifiedAt) missing.push('notice');
  if (!attempt.contactedAt || contactTooEarly(attempt, attempt.contactedAt) || (attempt.eligibleAt && attempt.contactedAt > attempt.eligibleAt)) missing.push('contact');
  if (delivery && !located.has(attempt.id)) missing.push('photo');
  return missing;
}

// ---- the clock -------------------------------------------------------------------------------------------------------------

/** When the maker closes on the local day of this moment. */
async function closingTime(db: Queryable, order: OrderRow, moment: Date): Promise<Date> {
  const calendar = await getCalendar(db, order.makerId);
  const zone = calendar?.zone ?? (await db.query<{ zone: string }>('SELECT timezone AS zone FROM markets WHERE id = $1', [order.marketId])).rows[0].zone;
  const date = localDateOf(zone, moment);
  const ends = calendar ? expandDate(calendar, date).windows.map(({ endsAt }) => endsAt) : [];
  if (ends.length) return later(...ends);
  const evening = resolveLocalInstant(zone, `${date}T${DEFAULT_CLOSING}`);
  // No zone moves its clocks at that hour. If one ever does, the next midnight is late enough for the customer.
  if (evening.kind === 'ok') return evening.instant;
  const midnight = resolveLocalInstant(zone, `${addDays(date, 1)}T00:00`);
  if (midnight.kind !== 'ok') throw new Error('closing time cannot be placed on the clock');
  return midnight.instant;
}

/** The first moment at which support may record a no-show, or null before the maker's first tap. A clock that has started moves with the agreed time. */
async function waitEnds(db: Queryable, order: OrderRow, attempt: Attempt): Promise<Date | null> {
  if (order.method === 'delivery') return attempt.arrivedAt && addMs(later(attempt.arrivedAt, attempt.agreedStartsAt), DELIVERY_WAIT_MS);
  if (attempt.agreedEndsAt) return attempt.notifiedAt || attempt.eligibleAt ? addMs(attempt.agreedEndsAt, PICKUP_WAIT_MS) : null;
  if (!attempt.notifiedAt) return null;
  // Fixed when the box was ready. The maker may change their hours later.
  return attempt.eligibleAt ?? addMs(later(await closingTime(db, order, attempt.notifiedAt), addMs(attempt.notifiedAt, READY_BOX_MIN_MS)), PICKUP_WAIT_MS);
}

/** How long the food is kept: until the maker closes that day, and a pickup never less than until its own review time. */
async function holdEnds(db: Queryable, order: OrderRow, attempt: Attempt, now: Date): Promise<Date> {
  if (order.method === 'delivery') return closingTime(db, order, attempt.arrivedAt ?? attempt.agreedStartsAt ?? order.dispatchedAt ?? now);
  return later(await closingTime(db, order, attempt.agreedEndsAt ?? attempt.notifiedAt ?? now), attempt.eligibleAt);
}

const queueWait = (tx: Tx, attempt: Attempt, dueAt: Date, now: Date) => enqueueJob(tx, {
  kind: 'handoff.wait', operationKey: `handoff.wait:${attempt.id}:${dueAt.toISOString()}`, payload: { orderId: attempt.orderId, attemptId: attempt.id }, dueAt, now });
/** A second decision may come after the first timer has run, so it gets one of its own. */
export const queueExpiry = (tx: Tx, attempt: Pick<Attempt, 'id' | 'orderId'>, dueAt: Date, now: Date, decision = 1) => enqueueJob(tx, {
  kind: 'handoff.food_expiry', operationKey: `handoff.food_expiry:${attempt.id}:${dueAt.toISOString()}${decision > 1 ? `:${decision}` : ''}`, payload: { orderId: attempt.orderId, attemptId: attempt.id }, dueAt, now });

/**
 * The latest attempt as it stands under the order lock, created if the order has none. While it is open it follows the time both sides agreed to
 * last, and a time that moved gets a timer of its own.
 */
export async function currentAttempt(tx: Tx, order: OrderRow, by: { actorId: string | null; now: Date }): Promise<Attempt> {
  const known = await latestAttempt(tx, order.id);
  if (known?.result) return known;
  if (!known || known.sequence === 1) await ensureFirstAttempt(tx, order, by);
  const attempt = (await latestAttempt(tx, order.id))!;
  const eligibleAt = await waitEnds(tx, order, attempt);
  if (!eligibleAt || eligibleAt.getTime() === attempt.eligibleAt?.getTime()) return attempt;
  await tx.query('UPDATE handoff_attempts SET eligible_at = $2, updated_at = $3 WHERE id = $1', [attempt.id, eligibleAt, by.now]);
  await queueWait(tx, attempt, eligibleAt, by.now);
  return { ...attempt, eligibleAt };
}

/** The attempt that a request names. `current` is the latest: before the first event an order has none, so there is no id to send. */
async function namedAttempt(ctx: AuthorizedHandoff, id: string): Promise<Attempt> {
  if (ctx.completedMethod) throw err.conflict('attempt_closed', { result: 'completed' });
  const attempt = await currentAttempt(ctx.tx, ctx.order, { actorId: ctx.personId, now: ctx.now });
  if (id === 'current' || id === attempt.id) return attempt;
  const earlier = (await attemptsOf(ctx.tx, [ctx.order.id])).find((other) => other.id === id);
  if (!earlier) throw err.notFound('attempt_not_found');
  return earlier;
}

export async function addEvent(tx: Tx, attempt: Attempt, order: OrderRow, event: { kind: string; actorId: string | null; details?: object; evidenceId?: string; now: Date }) {
  await tx.query(`INSERT INTO attempt_events (attempt_id, seller_order_id, market_id, kind, evidence_id, occurred_at, details, actor_id, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $6)`,
  [attempt.id, order.id, order.marketId, event.kind, event.evidenceId ?? randomUUID(), event.now, JSON.stringify(event.details ?? {}), event.actorId]);
}

// ---- what the two sides report ---------------------------------------------------------------------------------------------

export type AttemptEvent = { kind: 'ready' } | { kind: 'arrival'; proofId?: string } | { kind: 'contact' }
  | { kind: 'refusal' | 'problem'; reason: string; note?: string } | { kind: 'hold'; until: string };

export async function recordAttemptEvent(ctx: AuthorizedHandoff, id: string, event: AttemptEvent, atStake: AtStake) {
  const { tx, order, personId, party, now } = ctx;
  const report = event.kind === 'refusal' || event.kind === 'problem';
  if (!report && party !== 'maker') throw err.forbidden();
  const attempt = await namedAttempt(ctx, id);
  if (event.kind === 'hold') return shortenHold(ctx, attempt, new Date(event.until), atStake);
  if (attempt.result) throw err.conflict('attempt_closed', { result: attempt.result });
  if (attempt.decided) { // the customer may still object
    if (!report || party !== 'customer') throw err.conflict('already_reviewed', { result: attempt.decided.result });
    if (!hears(attempt, now)) throw err.conflict('food_expired');
  }

  if (event.kind === 'refusal' || event.kind === 'problem') {
    const { rows: [{ sent }] } = await tx.query<{ sent: number }>(
      "SELECT count(*)::int AS sent FROM attempt_events WHERE attempt_id = $1 AND actor_id = $2 AND kind IN ('refusal', 'problem')", [attempt.id, personId]);
    // One objection is always possible, however many reports came before the decision.
    if (sent >= REPORT_LIMIT && !(party === 'customer' && awaitsObjection(attempt))) throw err.conflict('report_limit', { limit: REPORT_LIMIT });
    await addEvent(tx, attempt, order, { kind: event.kind, actorId: personId, details: { reason: event.reason, ...(event.note ? { note: event.note } : {}) }, now });
    // The words stay in the event. The request is read by people who may not see them.
    await requestHandoffReview(ctx, event.kind === 'refusal' ? 'Refusal reported' : 'Problem reported');
    return { state: 'under_review' };
  }
  const waiting = async (state: string) => {
    const current = (await latestAttempt(tx, order.id))!;
    return { state, eligibleAt: current.eligibleAt, missing: missingFacts(current, await locatedAttempts(tx, [current])) };
  };
  if (event.kind === 'contact') {
    if (!attempt.notifiedAt || (!attempt.contactedAt && attempt.eligibleAt! <= now)) throw err.conflict('event_not_available');
    if (!attempt.contactedAt) {
      if (contactTooEarly(attempt, now)) throw err.conflict('contact_too_early', { availableAt: attempt.agreedStartsAt!.toISOString() });
      await addEvent(tx, attempt, order, { kind: 'contact', actorId: personId, now });
      await tx.query('UPDATE handoff_attempts SET contacted_at = coalesce(contacted_at, $2), updated_at = $2 WHERE id = $1', [attempt.id, now]);
    }
    return waiting('waiting');
  }

  const arrival = event.kind === 'arrival';
  if (arrival !== (order.method === 'delivery')) throw err.conflict('event_not_available');
  const state = arrival ? 'awaiting_verification' : 'waiting';
  if (attempt.notifiedAt) return waiting(state); // the first tap for this time counts
  const proofId = event.kind === 'arrival' ? event.proofId : undefined;
  if (proofId) await requireProof(tx, attempt, proofId);
  await addEvent(tx, attempt, order, { kind: event.kind, actorId: personId, details: proofId ? { proofId } : {}, now });
  await tx.query('UPDATE handoff_attempts SET arrived_at = $2, notified_at = coalesce(notified_at, $3), updated_at = $3 WHERE id = $1', [attempt.id, arrival ? now : null, now]);
  const { eligibleAt } = await currentAttempt(tx, order, { actorId: personId, now }); // starts the clock and its timer
  const name = arrival ? 'handoff.arrived' : 'handoff.ready';
  await notify(tx, { recipientId: order.customerId, eventKey: [name, attempt.id, attempt.acceptedAt?.toISOString()].filter(Boolean).join(':'), kind: name, payload: { orderId: order.id, eligibleAt }, now });
  return waiting(state);
}

/** There is no foreign key from an event to a photo, so this is checked under the order lock. */
async function requireProof(tx: Tx, attempt: Attempt, proofId: string): Promise<{ located: boolean }> {
  const { rows: [proof] } = await tx.query<{ located: boolean }>('SELECT latitude IS NOT NULL AS located FROM handoff_proofs WHERE id = $1 AND attempt_id = $2', [proofId, attempt.id]);
  if (!proof) throw err.conflict('proof_not_of_attempt');
  return proof;
}

/** The earliest end that the maker may name. A pickup is never given up before its own review time. */
const earliestHold = (attempt: Attempt, now: Date) => later(addMs(now, NOTICE_MS), attempt.method === 'delivery' ? null : attempt.eligibleAt);
const canShorten = (attempt: Attempt, now: Date) => endsByItself(attempt) && !!attempt.holdUntil && attempt.holds < HOLD_LIMIT && earliestHold(attempt, now) <= addMs(attempt.holdUntil, -MINUTE);

/** The maker cannot keep the food until closing. Only for food that the customer left: after any other decision the customer may still want it. */
async function shortenHold({ tx, order, personId, now }: AuthorizedHandoff, attempt: Attempt, until: Date, atStake: AtStake) {
  const { holdUntil, decided } = attempt;
  if (!decided || !endsByItself(attempt) || !holdUntil || foodExpired(attempt, now)) throw err.conflict('event_not_available');
  if (attempt.holds >= HOLD_LIMIT) throw err.conflict('hold_limit', { limit: HOLD_LIMIT });
  if (until > addMs(holdUntil, -MINUTE)) throw err.invalid('hold_too_late', { holdUntil: holdUntil.toISOString() });
  const earliest = earliestHold(attempt, now);
  if (until < earliest) throw err.invalid('hold_too_early', { earliest: earliest.toISOString() });
  await addEvent(tx, attempt, order, { kind: 'hold', actorId: personId, details: { holdUntil: until.toISOString() }, now });
  await queueExpiry(tx, attempt, until, now);
  await notify(tx, { recipientId: order.customerId, eventKey: `handoff.hold_shortened:${attempt.id}:${until.toISOString()}`, kind: 'handoff.hold_shortened',
    payload: { orderId: order.id, holdUntil: until, ...await customerNotice({ ...attempt, holdUntil: until }, decided, atStake, now) }, now });
  return { state: 'held', holdUntil: until };
}

// ---- support decides -------------------------------------------------------------------------------------------------------

/** How and when the customer told a reviewer that they had said no or had not been there. */
export interface Confirmed { channel: 'phone' | 'chat' | 'email'; at: string }
export interface ReviewInput {
  result: Result; fault: Fault; note: string;
  /** How many reports of each side the reviewer had seen. */
  reports: Reports;
  site?: { basis: 'photo'; proofId: string } | { basis: 'customer_confirmed'; confirmed?: Confirmed } | { basis: 'pickup_place' };
}
const NOT_SHOWN: Record<Result, string> = { no_show: 'no_show_not_proven', refused: 'refusal_not_proven', failed: 'confirmation_missing' };

/** What a refusal by the customer still needs, apart from the place: the maker was there with the food, someone reported a refusal, and it was time. */
const refusalFacts = (attempt: Attempt, now: Date): Missing[] => [...(attempt.notifiedAt ? [] : ['notice' as const]), ...(attempt.refusals ? [] : ['report' as const]),
  ...(attempt.agreedStartsAt && now < attempt.agreedStartsAt ? ['agreed_start' as const] : [])];

/** What the customer loses if nothing more happens. Known only to the module that ends orders. */
export type AtStake = (result: Result) => Promise<{ returnMinor: number; keptMinor: number } | null>;

/**
 * What only the customer is told: until when they can object and, if the order will end on them, when that is and what it costs. Amounts that cannot
 * be worked out now stop nothing. The message then says that they are unknown, so the app can still say that money is at stake.
 */
async function customerNotice(deciding: Deciding, decision: Pick<Decided, 'result' | 'fault'>, atStake: AtStake, now: Date) {
  const heardUntil = objectUntil(deciding);
  return {
    ...(heardUntil ? { objectUntil: heardUntil } : {}),
    ...(verdictOf(decision).endsWhenFoodExpires ? { endsAt: later(orderEndsAt(deciding), now), ...(await atStake(decision.result) ?? { amountsUnknown: true }) } : {}),
  };
}

/**
 * One support person records what happened, and again if the customer objects. The place is their judgement: the server only checks that what they name is there. It never decides
 * from a location.
 */
export async function reviewAttempt(ctx: AuthorizedHandoff, id: string, input: ReviewInput, atStake: AtStake) {
  const { tx, order, personId, now } = ctx;
  const { result, fault, site } = input;
  const attempt = await namedAttempt(ctx, id);
  if (attempt.result) throw err.conflict('attempt_closed', { result: attempt.result });
  if (attempt.decided && !contested(attempt)) throw err.conflict('already_reviewed', { result: attempt.decided.result });
  if (!(await tx.query('SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', [order.id])).rowCount) throw err.conflict('review_not_open');
  const { reports } = attempt;
  if (reports.customer !== input.reports.customer || reports.maker !== input.reports.maker) throw err.conflict('reports_changed', { reports });
  if (!FAULTS[result].includes(fault)) throw err.invalid('invalid_result', { faults: FAULTS[result] });
  const delivery = order.method === 'delivery';
  if (site && site.basis !== 'customer_confirmed' && (site.basis === 'photo') !== delivery) throw err.invalid('invalid_site');
  const { confirmedBy } = attempt;
  if (confirmedBy.includes('customer') || (confirmedBy.includes('maker') && result !== 'failed')) throw err.conflict('handoff_confirmed');

  const proof = site?.basis === 'photo' ? await requireProof(tx, attempt, site.proofId) : null;
  const placeShown = !!site && (!proof || proof.located);
  // The customer's word counts only if it can be traced: how and when they told the reviewer, or their own report in the app. Against themselves
  // a report counts only if it says so: that they changed their mind, before any decision. An objection is never an admission.
  const confirmed = site?.basis === 'customer_confirmed' ? site.confirmed : undefined;
  if (confirmed && (new Date(confirmed.at) > now || (attempt.notifiedAt && new Date(confirmed.at) < attempt.notifiedAt))) throw err.invalid('invalid_confirmation');
  const reported = fault === 'customer' ? result === 'refused' && attempt.admitted : attempt.reports.customer > 0;
  // At a pickup the place is the maker's own address, so for a refusal it shows nothing.
  const restsOnWord = site?.basis === 'customer_confirmed' || (site?.basis === 'pickup_place' && result === 'refused' && fault === 'customer');
  const untraced = restsOnWord && !confirmed && !reported;
  if (result === 'no_show' && attempt.eligibleAt && now < attempt.eligibleAt) throw err.conflict('too_early', { eligibleAt: attempt.eligibleAt.toISOString() });
  const missing: Missing[] = untraced ? ['customer_word'] : [];
  if (fault === 'customer') { // the place is asked for apart from the other facts, because the customer may admit it without a photo
    missing.unshift(...(result === 'no_show' ? missingFacts(attempt, new Set([attempt.id])) : refusalFacts(attempt, now)), ...(placeShown ? [] : [delivery ? 'photo' as const : 'site' as const]));
  }
  if (missing.length) throw err.conflict(NOT_SHOWN[result], { missing });

  const decision = (attempt.decided?.decision ?? 0) + 1;
  const holdUntil = attempt.holdUntil ?? await holdEnds(tx, order, attempt, now); // a second decision does not move it
  // The column keeps the first note, where it can be blanked. An attempt takes a photo as evidence once, so a second decision only names it.
  await addEvent(tx, attempt, order, { kind: 'reviewed', actorId: personId, evidenceId: site?.basis === 'photo' && decision === 1 ? site.proofId : undefined,
    details: { decision, result, fault, basis: site?.basis ?? null, ...(site?.basis === 'photo' ? { proofId: site.proofId } : {}), ...(confirmed ? { confirmed } : {}), reports,
      ...(decision > 1 ? { note: input.note } : {}), holdUntil: holdUntil.toISOString() }, now });
  await tx.query('UPDATE handoff_attempts SET site_verified = $2, site_note = CASE WHEN $5 THEN $3 ELSE site_note END, updated_at = $4 WHERE id = $1', [attempt.id, placeShown ? true : null, input.note, now, decision === 1]);
  const decided = { holdUntil, decisions: [...attempt.decisions, { fault, at: now.toISOString() }] };
  await queueExpiry(tx, attempt, holdUntil, now, decision); // at once when it is after closing
  await recordAudit(tx, { actorId: personId, action: 'handoff.attempt_reviewed', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId,
    after: { attempt: attempt.sequence, decision, result, fault, basis: site?.basis ?? null, reports }, at: now });
  const forCustomer = await customerNotice(decided, input, atStake, now);
  for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) {
    await notify(tx, { recipientId, eventKey: `handoff.not_delivered:${attempt.id}:${decision}`, kind: 'handoff.not_delivered',
      payload: { orderId: order.id, holdUntil, ...(recipientId === order.customerId ? forCustomer : {}) }, now });
  }
  return { result, fault, decision, reports, holdUntil, objectUntil: objectUntil(decided), orderStatus: order.status };
}

/** The result of an open attempt: what support decided, or that the order was cancelled before anyone did. */
export const closeAttempt = (tx: Tx, attemptId: string, decided: Pick<Decided, 'result' | 'fault'> | null, now: Date) => tx.query(
  'UPDATE handoff_attempts SET result = $2, reason = $3, resolved_at = $4, updated_at = $4 WHERE id = $1 AND result IS NULL',
  [attemptId, decided?.result ?? 'failed', decided?.fault ?? 'order_canceled', now]);

// ---- who sees what ---------------------------------------------------------------------------------------------------------

/**
 * For support's list. An order that only waits for its end needs nothing from them, unless a side disagrees or the time has passed and the order
 * is still there. No free text, name or address.
 */
export function attemptForSupport(attempt: Attempt, located: ReadonlySet<string>, now: Date) {
  const { id, sequence, eligibleAt, decided, holdUntil, reports } = attempt;
  const settled = isSettled(attempt) && now < orderEndsAt(attempt)!;
  return { id, sequence, state: settled ? 'held' : 'needs_decision', eligibleAt, result: attempt.result ?? decided?.result ?? null, fault: decided?.fault ?? null, decision: decided?.decision ?? 0, holdUntil, objectUntil: objectUntil(attempt), reports, missing: missingFacts(attempt, located) };
}

/** Whether there is still something to hand over. An order without an attempt has not begun one. */
export async function canStillHandOver(db: Queryable, order: OrderRow, now: Date): Promise<boolean> {
  const attempt = await latestAttempt(db, order.id);
  return !attempt || (!isOver(attempt) && !foodExpired(attempt, now));
}

/** The attempts of an order for its two sides and for staff. Fault and what is missing are not for the customer, and notes are for nobody here. */
export async function attemptsView(ctx: TxContext, orderId: string) {
  const { tx, actor } = ctx;
  const order = await getOrder(tx, orderId);
  const staff = actor.personId !== order.customerId && actor.personId !== await makerPersonId(tx, order.makerId);
  if (staff && !(['OPS', 'SUP', 'LEAD'] as const).some((role) => hasRole(actor, role, order.marketId))) throw err.notFound('order_not_found');
  const viewer = staff ? 'staff' : await resolveViewer(tx, order, actor);
  const now = ctx.deps.clock.now();
  const reviewing = !!(await tx.query('SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', [order.id])).rowCount;
  const attempts = await attemptsOf(tx, [order.id]);
  const last = attempts.at(-1);
  const located = await locatedAttempts(tx, attempts);
  if (last?.sequence === 1 && !last.result) { // follows the agreed time before the next event writes it
    const agreed = await windowInForce(tx, order);
    Object.assign(last, { agreedStartsAt: agreed?.startsAt ?? null, agreedEndsAt: agreed?.endsAt ?? null });
    last.eligibleAt = await waitEnds(tx, order, last);
  }
  const stateOf = (attempt: Attempt) => {
    if (attempt.result === 'completed') return 'completed';
    if (order.status !== 'confirmed' || attempt !== last) return 'closed';
    return openState(attempt, reviewing, now);
  };
  const state = last && stateOf(last);
  return {
    attempts: attempts.map((attempt) => ({
      id: attempt.id, sequence: attempt.sequence, state: stateOf(attempt),
      agreedWindow: attempt.agreedStartsAt && { startsAt: attempt.agreedStartsAt, endsAt: attempt.agreedEndsAt },
      arrivedAt: attempt.arrivedAt, notifiedAt: attempt.notifiedAt, contactedAt: attempt.contactedAt, eligibleAt: attempt.eligibleAt,
      result: attempt.result ?? attempt.decided?.result ?? null, holdUntil: attempt.holdUntil, objectUntil: objectUntil(attempt),
      ...(viewer === 'customer' ? {} : { missing: missingFacts(attempt, located) }), ...(staff ? { fault: attempt.decided?.fault ?? null } : {}),
    })),
    nextActions: staff || !canHandoff(order) ? [] : nextActions(order, last, viewer === 'maker', !!last && located.has(last.id), now),
    label: state === 'waiting' || state === 'under_review' ? WAITING : null, serverNow: now,
  };
}

function nextActions(order: OrderRow, attempt: Attempt | undefined, maker: boolean, photoSent: boolean, now: Date): string[] {
  if (attempt?.result) return [];
  if (attempt?.decided && !maker) return hears(attempt, now) ? ['report_refusal', 'report_problem'] : [];
  if (attempt?.decided) return !foodExpired(attempt, now) && canShorten(attempt, now) ? ['shorten_hold'] : [];
  const actions: string[] = [];
  if (maker && !attempt?.notifiedAt) actions.push(order.method === 'delivery' ? 'report_arrival' : 'report_ready');
  if (maker && attempt?.notifiedAt && !attempt.contactedAt && !contactTooEarly(attempt, now) && now < attempt.eligibleAt!) actions.push('contact');
  if (maker && attempt?.arrivedAt && !photoSent) actions.push('send_photo'); // the photo route of P03-13
  return [...actions, 'report_refusal', 'report_problem'];
}

/** Every decision with its reviewer and on what it rests, for the logged evidence view of support. */
export async function decisionsOf(db: Queryable, orderId: string) {
  return (await db.query<{ attempt: number; decision: number; reports: Reports; result: Result; fault: Fault; basis: Basis | null; confirmed: Confirmed | null; reviewerId: string; note: string | null; at: Date }>(
    `SELECT a.sequence AS attempt, (e.details->>'decision')::int AS decision, e.details->'reports' AS reports, e.details->>'result' AS result, e.details->>'fault' AS fault, e.details->>'basis' AS basis, e.details->'confirmed' AS confirmed,
       e.actor_id AS "reviewerId", CASE WHEN e.details->>'decision' = '1' THEN a.site_note ELSE e.details->>'note' END AS note, e.occurred_at AS at
     FROM attempt_events e JOIN handoff_attempts a ON a.id = e.attempt_id WHERE e.seller_order_id = $1 AND e.kind = 'reviewed' ORDER BY a.sequence, (e.details->>'decision')::int`, [orderId])).rows;
}

/** What both sides reported, with their words, for the logged evidence view of support. */
export async function reportsOf(db: Queryable, order: OrderRow) {
  return (await db.query<{ attempt: number; by: 'customer' | 'maker'; kind: string; reason: string; note: string | null; at: Date }>(
    `SELECT a.sequence AS attempt, CASE WHEN e.actor_id = $2 THEN 'customer' ELSE 'maker' END AS by, e.kind, e.details->>'reason' AS reason, e.details->>'note' AS note, e.occurred_at AS at
     FROM attempt_events e JOIN handoff_attempts a ON a.id = e.attempt_id WHERE e.seller_order_id = $1 AND e.kind IN ('refusal', 'problem') ORDER BY e.occurred_at, e.id`, [order.id, order.customerId])).rows;
}
