import type { Queryable, Tx } from '../../db/pool';
import { PREORDER_POLICY, ORDER_POLICY } from '../../policy';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { isOrderableOption, listVersionOptions, type ListingOption } from '../catalog/options';
import {
  addDays, expandDate, feasibleUnits, getCalendar, getSlot, isSlotOrderable, latestPreparationStart, localDateOf, remainingWork, slotCutoffAt,
  type Calendar, type Slot,
} from '../inventory/slots';
import type { OrderStatus } from './repo';

/** P03-03: admission and timers for orders on a dated slot. Hours, lead time and cutoff are the maker's calendar data. */

/** The label a customer sees while capacity is held for them. Clients show the server deadline and do not count ticks. */
export const RESERVED = { code: 'reserved', en: 'Reserved', ar: 'محجوز' } as const;

/** Upper bound on how many calendar days a deadline search walks. A technical bound, not policy. */
const MAX_SEARCH_DAYS = 400;

export interface OrderableSlot {
  slot: Slot & { marketId: string };
  calendar: Calendar;
  cutoffAt: Date | null;
  latestStart: Date;
}

/** A version of everything about a slot a buyer agrees to. The slot's own counter moves on every hold, so it is not used. */
export function slotTermsOf(calendar: Calendar, slot: Pick<Slot, 'startsAt' | 'endsAt'>): string {
  return digest({
    startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
    cutoffAt: slotCutoffAt(calendar, slot)?.toISOString() ?? null, policyVersion: PREORDER_POLICY.policyVersion,
  });
}

/**
 * The slot an order wants, if this maker still offers it: it exists, belongs to the maker, is past neither lead time nor cutoff,
 * and a request routed after the buffer still leaves time to answer before preparation must start.
 */
export async function loadOrderableSlot(tx: Tx, makerId: string, slotId: string, now: Date, opts: { lock?: boolean } = {}): Promise<OrderableSlot> {
  const slot = await getSlot(tx, slotId, opts.lock ? 'update' : undefined);
  const calendar = slot ? await getCalendar(tx, makerId) : null;
  if (!slot || slot.makerId !== makerId || !calendar) throw err.conflict('slot_unavailable', { slotId });
  if (!isSlotOrderable(calendar, slot, now)) throw err.conflict('slot_closed', { slotId });
  const latestStart = latestPreparationStart(calendar, slot);
  if (latestStart.getTime() <= now.getTime() + ORDER_POLICY.bufferMs) throw err.conflict('preparation_window_closed', { slotId });
  return { slot, calendar, cutoffAt: slotCutoffAt(calendar, slot), latestStart };
}

/**
 * When the maker's answer is due for a request released at `releaseAt`: two receiving hours, counted only inside the maker's
 * calendar windows, and never later than the latest preparation start. Null when preparation must start before the release.
 */
export function responseDeadline(calendar: Calendar, releaseAt: Date, latestStart: Date): Date | null {
  if (latestStart.getTime() <= releaseAt.getTime()) return null;
  let remaining = PREORDER_POLICY.manualResponseReceivingMs;
  const last = localDateOf(calendar.zone, latestStart);
  let date = localDateOf(calendar.zone, releaseAt);
  for (let day = 0; day < MAX_SEARCH_DAYS && date <= last; day += 1, date = addDays(date, 1)) {
    for (const window of expandDate(calendar, date).windows) {
      const from = Math.max(window.startsAt.getTime(), releaseAt.getTime());
      const to = Math.min(window.endsAt.getTime(), latestStart.getTime());
      if (to <= from) continue;
      if (to - from >= remaining) return new Date(from + remaining);
      remaining -= to - from;
    }
  }
  return latestStart; // fewer receiving hours than the target before preparation must start
}

/** The variant a dated line asks for, if it can be ordered by this method. */
export async function pickOption(db: Queryable, versionId: string, optionKey: string | undefined, method: 'pickup' | 'delivery'): Promise<ListingOption> {
  if (!optionKey) throw err.invalid('option_required', { listingVersionId: versionId });
  const option = (await listVersionOptions(db, versionId)).find((candidate) => candidate.optionKey === optionKey);
  if (!option || !isOrderableOption(option) || !option.orderTypes.includes('preorder') || !option.methods.includes(method)) {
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
    [input.orderId, input.makerId, input.marketId, dated.slotId, PREORDER_POLICY.policyVersion, dated.cutoffAt, dated.startsAt, dated.endsAt,
      JSON.stringify({
        slotTerms: dated.slotTerms, zone: dated.zone, leadMinutes: dated.leadMinutes, latestPreparationStart: dated.latestStart.toISOString(),
        manualResponseReceivingMs: PREORDER_POLICY.manualResponseReceivingMs, workUnits: dated.workUnits,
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
 * The capacity side of a payment decision. A dated order is held when every slot hold it has is still held; an order with no hold
 * needs no capacity. The caller holds the order lock. Slot rows are locked in id order before their holds.
 */
export async function lockSlotCapture(tx: Tx, orderId: string): Promise<{ total: number; held: number }> {
  const { rows: slotIds } = await tx.query<{ slotId: string }>(
    'SELECT DISTINCT slot_id AS "slotId" FROM slot_holds WHERE seller_order_id = $1 ORDER BY 1', [orderId],
  );
  if (!slotIds.length) return { total: 0, held: 0 };
  await tx.query('SELECT id FROM capacity_slots WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [slotIds.map((row) => row.slotId)]);
  const { rows } = await tx.query<{ state: string }>('SELECT state FROM slot_holds WHERE seller_order_id = $1 ORDER BY slot_id, id FOR UPDATE', [orderId]);
  return { total: rows.length, held: rows.filter((row) => row.state === 'held').length };
}
