import type { Queryable, Tx } from '../../db/pool';
import { ORDER_POLICY } from '../../policy';
import { DomainError, err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { isOrderableOption, listVersionOptions, type ListingOption } from '../catalog/options';
import { getListingSlots } from '../inventory/discovery';
import {
  addDays, ALTERNATIVE_LOOKAHEAD_DAYS, CHOOSE_ANOTHER_TIME, commitSlotHolds, expandDate, feasibleUnits, getCalendar, getSlot, isSlotOrderable,
  latestPreparationStart, localDateOf, MAX_ALTERNATIVES, remainingWork, slotCutoffAt, type Calendar, type Slot,
} from '../inventory/slots';
import type { PreorderPolicy } from './preorder-policy';
import { lockAgreedQuote, type OrderRow, type OrderStatus } from './repo';

/** P03-03: admission and timers for orders on a dated slot. Hours, lead time and cutoff are the maker's calendar data. */

/** The label a customer sees while capacity is held for them. Clients show the server deadline and do not count ticks. */
export const RESERVED = { code: 'reserved', en: 'Reserved', ar: 'محجوز' } as const;

export interface OrderableSlot {
  slot: Slot & { marketId: string };
  calendar: Calendar;
  cutoffAt: Date | null;
  latestStart: Date;
}

/**
 * A version of everything about a slot a buyer agrees to: its window, the order-by cutoff and the policy version. The slot's own
 * counter moves on every hold, so it is not used, and the maker's lead time is the maker's own and is not a term.
 */
export function slotTermsOf(calendar: Pick<Calendar, 'zone' | 'cutoffRule'>, slot: Pick<Slot, 'startsAt' | 'endsAt'>, policyVersion: string): string {
  return digest({
    startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
    cutoffAt: slotCutoffAt(calendar, slot)?.toISOString() ?? null, policyVersion,
  });
}

/** Whether a request made `now` still leaves the maker time to reply once the buffer has ended, before replies close. */
const leavesReplyTime = (latestStart: Date, replyCloseMarginMs: number, now: Date): boolean =>
  latestStart.getTime() - replyCloseMarginMs > now.getTime() + ORDER_POLICY.bufferMs;

/**
 * The slot an order wants, if this maker still offers it: it exists, belongs to the maker, is past neither lead time nor cutoff,
 * and a request routed after the buffer still leaves time to answer before replies close. `agreedStart` is the latest preparation start
 * a quote already promised: a maker who has shortened the lead time since does not move it.
 */
export async function loadOrderableSlot(
  tx: Tx, makerId: string, slotId: string, now: Date, opts: { replyCloseMarginMs: number; lock?: boolean; agreedStart?: Date },
): Promise<OrderableSlot> {
  const slot = await getSlot(tx, slotId, opts.lock ? 'update' : undefined);
  const calendar = slot ? await getCalendar(tx, makerId) : null;
  if (!slot || slot.makerId !== makerId || !calendar) throw err.conflict('slot_unavailable', { slotId });
  // A date the maker closed keeps its slot on record at limit 0 when something refers to it. Whatever work an order needs,
  // including none, the current calendar must still offer exactly this window.
  const offered = expandDate(calendar, localDateOf(calendar.zone, slot.startsAt)).windows.some((window) =>
    window.startsAt.getTime() === slot.startsAt.getTime() && window.endsAt.getTime() === slot.endsAt.getTime() && window.limitUnits > 0);
  if (!offered || slot.limitUnits === 0 || !isSlotOrderable(calendar, slot, now)) throw err.conflict('slot_closed', { slotId });
  const latest = latestPreparationStart(calendar, slot);
  const latestStart = opts.agreedStart && opts.agreedStart < latest ? opts.agreedStart : latest;
  if (!leavesReplyTime(latestStart, opts.replyCloseMarginMs, now)) throw err.conflict('preparation_window_closed', { slotId });
  return { slot, calendar, cutoffAt: slotCutoffAt(calendar, slot), latestStart };
}

/**
 * When the maker's answer is due for a request that reaches them at `releaseAt`: the policy's duration in elapsed time, and at the
 * latest the policy's margin before preparation must start, so that an accepted order still has time to be paid for. Calendar hours,
 * closures and daylight saving do not enter into it, so a request that arrives while the maker is asleep can expire unread. Null
 * when replies have already closed. (Ahmed Salah, 2026-12-21 and 2026-12-22, awaiting Abdulrahman Ibrahim's confirmation.)
 */
export function responseDeadline(releaseAt: Date, latestStart: Date, reply: Pick<PreorderPolicy, 'manualResponseMs' | 'replyCloseMarginMs'>): Date | null {
  const closesAt = latestStart.getTime() - reply.replyCloseMarginMs;
  if (closesAt <= releaseAt.getTime()) return null;
  return new Date(Math.min(releaseAt.getTime() + reply.manualResponseMs, closesAt));
}

/** The variant a dated line asks for, if it can be ordered by this method. Only a quote may also name custom work. */
export async function pickOption(
  db: Queryable, versionId: string, optionKey: string | undefined, method: 'pickup' | 'delivery', orderTypes: readonly string[] = ['preorder'],
): Promise<ListingOption> {
  if (!optionKey) throw err.invalid('option_required', { listingVersionId: versionId });
  const option = (await listVersionOptions(db, versionId)).find((candidate) => candidate.optionKey === optionKey);
  if (!option || !isOrderableOption(option) || !option.orderTypes.some((type) => orderTypes.includes(type)) || !option.methods.includes(method)) {
    throw err.conflict('option_unavailable', { listingVersionId: versionId, optionKey });
  }
  return option;
}

/** Work units a dated order needs from its slot: the sum over its lines of quantity times the variant's work units. */
export function workUnitsNeeded(lines: readonly { quantity: number; option: Pick<ListingOption, 'workUnits'> }[]): number {
  return lines.reduce((sum, line) => sum + line.quantity * line.option.workUnits, 0);
}

/** Units of one variant a slot can still take. */
export const availableOf = (slot: Pick<Slot, 'limitUnits' | 'held' | 'committed'>, option: Pick<ListingOption, 'workUnits'>): number =>
  feasibleUnits(remainingWork(slot), option.workUnits);

export interface DatedAdmission {
  policy: PreorderPolicy;
  /** Where to look for another slot if this one is full: the first line's listing and variant, and how it is received. */
  alternativesFor: { listingId: string; optionKey: string; method: 'pickup' | 'delivery' };
  slotId: string;
  slotTerms: string;
  startsAt: Date;
  endsAt: Date;
  cutoffAt: Date | null;
  latestStart: Date;
  zone: string;
  leadMinutes: number;
  workUnits: number;
}

/** Snapshot the terms a dated order was admitted under, and each line's chosen variant. Called after the order and its lines exist. */
export async function recordDatedTerms(tx: Tx, input: {
  orderId: string; makerId: string; marketId: string; customerId: string; currency: string; now: Date; dated: DatedAdmission;
  lines: { lineId: string; listingVersionId: string; quantity: number; option: ListingOption }[];
}): Promise<void> {
  const { dated } = input;
  await tx.query(
    `INSERT INTO order_schedule_terms (seller_order_id, maker_id, market_id, slot_id, policy_version, cutoff_at, receiving_starts_at, receiving_ends_at,
       snapshot, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [input.orderId, input.makerId, input.marketId, dated.slotId, dated.policy.version, dated.cutoffAt, dated.startsAt, dated.endsAt,
      JSON.stringify({
        slotTerms: dated.slotTerms, zone: dated.zone, leadMinutes: dated.leadMinutes, latestPreparationStart: dated.latestStart.toISOString(),
        // Payment must be complete before the latest preparation start (decision A). The order keeps the rule it was admitted under.
        paymentCutoff: dated.policy.paymentCutoff, paymentCutoffAt: dated.latestStart.toISOString(),
        manualResponseMs: dated.policy.manualResponseMs, replyCloseMarginMs: dated.policy.replyCloseMarginMs, workUnits: dated.workUnits,
        optionKeys: input.lines.map((line) => line.option.optionKey).sort(),
      }), input.customerId, input.now],
  );
  for (const line of input.lines) {
    const { option } = line;
    await tx.query(
      `INSERT INTO order_line_options (seller_order_id, line_id, listing_version_id, option_id, maker_id, market_id, option_key, quantity, unit_price_minor,
         currency, work_units, snapshot, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
      [input.orderId, line.lineId, line.listingVersionId, option.id, input.makerId, input.marketId, option.optionKey, line.quantity, option.priceMinor,
        input.currency, option.workUnits,
        JSON.stringify({
          label: option.label, disclosureVersion: option.disclosureVersion, ingredients: option.ingredients,
          allergensDeclared: option.allergensDeclared, crossContact: option.crossContact,
        }), input.customerId, input.now],
    );
  }
}

export interface DatedOrderInfo {
  slotId: string; startsAt: string; endsAt: string; zone: string; cutoffAt: string | null; receivingStartsAt: string; receivingEndsAt: string;
  policyVersion: string; latestPreparationStart: string; options: { lineId: string; optionKey: string; label: string; quantity: number; disclosureVersion: number }[];
}

/** The dated terms of an order, or null for a ready order. */
export async function datedInfo(db: Queryable, orderId: string): Promise<DatedOrderInfo | null> {
  const { rows: [terms] } = await db.query<{
    slotId: string | null; startsAt: Date | null; endsAt: Date | null; cutoffAt: Date | null; receivingStartsAt: Date; receivingEndsAt: Date;
    policyVersion: string; snapshot: Record<string, any>;
  }>(
    `SELECT t.slot_id AS "slotId", s.starts_at AS "startsAt", s.ends_at AS "endsAt", t.cutoff_at AS "cutoffAt",
       t.receiving_starts_at AS "receivingStartsAt", t.receiving_ends_at AS "receivingEndsAt", t.policy_version AS "policyVersion", t.snapshot
     FROM order_schedule_terms t LEFT JOIN capacity_slots s ON s.id = t.slot_id WHERE t.seller_order_id = $1`, [orderId],
  );
  if (!terms || !terms.slotId) return null;
  const { rows: options } = await db.query<{ lineId: string; optionKey: string; quantity: number; snapshot: { label: string; disclosureVersion: number } }>(
    `SELECT line_id AS "lineId", option_key AS "optionKey", quantity, snapshot FROM order_line_options WHERE seller_order_id = $1 ORDER BY option_key, line_id`, [orderId],
  );
  return {
    slotId: terms.slotId, startsAt: terms.startsAt!.toISOString(), endsAt: terms.endsAt!.toISOString(), zone: terms.snapshot.zone,
    cutoffAt: terms.cutoffAt?.toISOString() ?? null, receivingStartsAt: terms.receivingStartsAt.toISOString(), receivingEndsAt: terms.receivingEndsAt.toISOString(),
    policyVersion: terms.policyVersion, latestPreparationStart: terms.snapshot.latestPreparationStart,
    options: options.map((o) => ({ lineId: o.lineId, optionKey: o.optionKey, label: o.snapshot.label, quantity: o.quantity, disclosureVersion: o.snapshot.disclosureVersion })),
  };
}

/**
 * What a customer sees while capacity is held: the label and the next server deadline. Shown while the order is held, with the maker,
 * or awaiting payment; nothing for a ready order or a settled one. Clients display the instant and never announce each tick.
 */
export function reservationView(order: {
  orderType?: string; status: OrderStatus; bufferEndsAt: Date | string; responseDeadlineAt: Date | string | null; retryDeadlineAt: Date | string | null;
}) {
  if (order.orderType !== 'preorder') return undefined;
  const at = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());
  if (order.status === 'held') return { label: RESERVED, state: 'held', deadlineAt: at(order.bufferEndsAt) };
  if (order.status === 'maker_pending') return { label: RESERVED, state: 'with_maker', deadlineAt: at(order.responseDeadlineAt) };
  if (order.status === 'accepted') return { label: RESERVED, state: 'awaiting_payment', deadlineAt: at(order.retryDeadlineAt) };
  return undefined;
}

/**
 * The capacity side of a payment decision, with the order lock held. A dated order is ready to be paid for when its schedule record
 * exists and its live holds (those still `held`; released and committed ones do not count) cover exactly the work units its lines
 * need, all on its own slot. A missing record or too few or too many units is not held. Slot rows are locked in id order before holds.
 * An order made from a quote is ready only while that quote is still the agreed one; its inquiry is locked before the slots.
 */
export async function datedCaptureState(tx: Tx, orderId: string): Promise<{ ready: boolean; expected: number | null }> {
  const { rows: [order] } = await tx.query<Pick<OrderRow, 'terms'>>('SELECT terms FROM seller_orders WHERE id = $1', [orderId]);
  const quoteStands = order ? await lockAgreedQuote(tx, order) : true;
  const { rows: [terms] } = await tx.query<{ slotId: string | null; expected: number }>(
    `SELECT t.slot_id AS "slotId",
       COALESCE((SELECT sum(quantity * work_units) FROM order_line_options WHERE seller_order_id = t.seller_order_id), 0)::int AS expected
     FROM order_schedule_terms t WHERE t.seller_order_id = $1`, [orderId],
  );
  const { rows: slotIds } = await tx.query<{ slotId: string }>(
    `SELECT slot_id AS "slotId" FROM slot_holds WHERE seller_order_id = $1
     UNION SELECT slot_id FROM order_schedule_terms WHERE seller_order_id = $1 AND slot_id IS NOT NULL ORDER BY 1`, [orderId],
  );
  if (slotIds.length) await tx.query('SELECT id FROM capacity_slots WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [slotIds.map((row) => row.slotId)]);
  const { rows: holds } = await tx.query<{ slotId: string; units: number; state: string }>(
    'SELECT slot_id AS "slotId", units, state FROM slot_holds WHERE seller_order_id = $1 ORDER BY slot_id, id FOR UPDATE', [orderId],
  );
  if (!terms || !terms.slotId) return { ready: false, expected: null };
  const live = holds.filter((hold) => hold.state === 'held');
  const heldUnits = live.reduce((sum, hold) => sum + hold.units, 0);
  return { ready: quoteStands && heldUnits === terms.expected && live.every((hold) => hold.slotId === terms.slotId), expected: terms.expected };
}

/** Verified payment commits the order's held work once. The caller has seen `datedCaptureState` ready under the same lock. */
export async function commitDatedCapacity(tx: Tx, orderId: string, now: Date): Promise<boolean> {
  const state = await datedCaptureState(tx, orderId);
  if (!state.ready) return false;
  const moved = await commitSlotHolds(tx, { sellerOrderId: orderId, now });
  if (moved !== state.expected) throw new Error(`order ${orderId} committed ${moved} work units, its lines need ${state.expected}`);
  return true;
}

/**
 * The answer to a full slot: yes or no, and where else the order could go. The alternatives are the slots read's own for the
 * first line's variant over the next days, keeping only slots with room for the whole order and time for the maker to reply. How
 * many of a variant a slot can take is given, as in the slots read; its exact remaining work units are not.
 *
 * The slots read locks the maker's calendar and may add slot rows. A caller that holds a slot row must therefore already hold the
 * calendar, as admission does, or it could deadlock with a calendar save.
 */
export async function slotFullError(tx: Tx, input: {
  slotId: string; startsAt: Date; zone: string; leadMinutes: number; replyCloseMarginMs: number; workUnits: number; now: Date;
  listingId: string; optionKey: string; method: 'pickup' | 'delivery';
}): Promise<DomainError> {
  const first = localDateOf(input.zone, input.startsAt);
  const found: Record<string, unknown>[] = [];
  for (let day = first; day <= addDays(first, ALTERNATIVE_LOOKAHEAD_DAYS) && found.length < MAX_ALTERNATIVES; day = addDays(day, 1)) {
    let read: Awaited<ReturnType<typeof getListingSlots>>;
    try {
      read = await getListingSlots(tx, input.listingId, { date: day, option: input.optionKey, method: input.method }, input.now);
    } catch (error) {
      if (error instanceof DomainError) continue; // a date the read refuses has nothing to offer
      throw error;
    }
    for (const { remainingUnits, ...slot } of read.slots) {
      if (slot.id !== input.slotId && remainingUnits >= input.workUnits
          && leavesReplyTime(latestPreparationStart(input, slot), input.replyCloseMarginMs, input.now)) found.push({ ...slot, date: day });
    }
  }
  return err.conflict('slot_full', { slotId: input.slotId, prompt: CHOOSE_ANOTHER_TIME, alternatives: found.slice(0, MAX_ALTERNATIVES) });
}

/** Serialise one customer's dated submits, so two at once cannot both take the last place. Taken first, before slot locks. */
export async function lockCustomerPreorders(tx: Tx, customerId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`preorder:unpaid:${customerId}`]);
}

/**
 * A customer may hold a limited number of preorders that are not yet paid, and fewer with any one maker (decision B, from the
 * market's policy). An order stops counting once it is confirmed, completed, declined, cancelled or expired. Call under
 * `lockCustomerPreorders`.
 */
export async function assertWithinUnpaidLimits(tx: Tx, input: { customerId: string; makerId: string; policy: PreorderPolicy }): Promise<void> {
  const { rows: [counts] } = await tx.query<{ total: number; withMaker: number }>(
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE maker_id = $2))::int AS "withMaker" FROM seller_orders
     WHERE customer_id = $1 AND order_type = 'preorder' AND status IN ('held', 'maker_pending', 'accepted')`,
    [input.customerId, input.makerId],
  );
  if (counts.total >= input.policy.maxUnpaidTotal) throw err.conflict('unpaid_limit_reached', { scope: 'total', limit: input.policy.maxUnpaidTotal });
  if (counts.withMaker >= input.policy.maxUnpaidPerMaker) throw err.conflict('unpaid_limit_reached', { scope: 'maker', limit: input.policy.maxUnpaidPerMaker });
}
