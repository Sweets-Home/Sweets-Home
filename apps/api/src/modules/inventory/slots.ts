import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { requireOwnMaker } from '../catalog/makers';
import { sellRevisionStock } from './stock';
import type { Actor } from '../identity/actor';

/** P03-02: the maker calendar, dated shared capacity slots and the hold primitives that P03-03 and P03-06 call. */

/** Every product of a maker draws on this one resource, so cookies, boxes and cakes share a slot. */
export const SHARED_RESOURCE = 'work';
/** Technical bounds on what an anonymous read may materialize. They are not business policy. */
export const MAX_ADVANCE_DAYS = 366;
export const ALTERNATIVE_LOOKAHEAD_DAYS = 14;
export const MAX_ALTERNATIVES = 5;
/** Reporting cap for a variant that needs no work units. Not a sales limit. */
export const MAX_REPORTED_UNITS = 999;
export const CHOOSE_ANOTHER_TIME = { code: 'choose_another_time', en: 'Choose another time', ar: 'اختر وقتًا آخر' } as const;

const DAY_MS = 86_400_000;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = typeof WEEKDAYS[number];

export interface CalendarWindow { start: string; end: string; limitUnits: number }
export interface DateOverride { date: string; windows: CalendarWindow[] }
/** Order by `localTime` on the local date that is `daysBefore` days before the slot's date. An empty rule means no cutoff. */
export type CutoffRule = Record<string, never> | { daysBefore: number; localTime: string };
export interface Calendar {
  id: string;
  marketId: string;
  version: number;
  zone: string;
  weeklyHours: Partial<Record<Weekday, CalendarWindow[]>>;
  dateOverrides: DateOverride[];
  blackouts: string[];
  leadMinutes: number;
  cutoffRule: CutoffRule;
}
export interface CalendarInput {
  zone?: string;
  weeklyHours?: Calendar['weeklyHours'];
  dateOverrides?: DateOverride[];
  blackouts?: string[];
  leadMinutes?: number;
  cutoffRule?: CutoffRule;
}
export interface Slot {
  id: string;
  makerId: string;
  startsAt: Date;
  endsAt: Date;
  limitUnits: number;
  held: number;
  committed: number;
  version: number;
}
export type SkipReason = 'nonexistent_local_time' | 'ambiguous_local_time' | 'offset_mismatch' | 'invalid_window' | 'conflicts_with_existing_slot';
export interface SkippedWindow { start: string; end: string; reason: SkipReason }

// ---------------------------------------------------------------------------------------------------------------------
// Local time. A wall-clock time can be missing (spring forward) or repeated (fall back) in a zone.

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let known = formatters.get(zone);
  if (!known) {
    known = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(zone, known);
  }
  return known;
}

function wall(zone: string, ms: number) {
  const parts: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return parts;
}

/** Minutes the zone is ahead of UTC at one instant. */
function offsetMinutesAt(zone: string, ms: number): number {
  const w = wall(zone, ms);
  return Math.round((Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - Math.floor(ms / 1000) * 1000) / 60_000);
}

export function isValidZone(zone: string): boolean {
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

export function parseOffset(value: string): number {
  if (value === 'Z') return 0;
  const m = /^([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!m || Number(m[2]) > 18 || Number(m[3]) > 59) throw err.invalid('invalid_offset');
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

export type LocalResolution =
  | { kind: 'ok'; instant: Date }
  | { kind: 'nonexistent' }
  | { kind: 'ambiguous'; candidates: { offset: string; instant: Date }[] }
  | { kind: 'offset_mismatch' };

function localMillis(local: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) throw err.invalid('invalid_local_time');
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  const check = new Date(ms);
  if (check.getUTCMonth() !== Number(m[2]) - 1 || check.getUTCDate() !== Number(m[3]) || Number(m[4]) > 23 || Number(m[5]) > 59) {
    throw err.invalid('invalid_local_time');
  }
  return ms;
}

function offsetsAround(zone: string, ms: number): number[] {
  return [...new Set([offsetMinutesAt(zone, ms - DAY_MS), offsetMinutesAt(zone, ms + DAY_MS)])];
}

/**
 * The instant a local wall time (`YYYY-MM-DDTHH:mm`) means in a zone. A time inside a spring-forward gap does not exist.
 * A time in a fall-back hour happens twice, so it needs the UTC offset the caller means.
 */
export function resolveLocalInstant(zone: string, local: string, offset?: string): LocalResolution {
  const ms = localMillis(local);
  const valid = offsetsAround(zone, ms)
    .map((minutes) => ({ minutes, at: ms - minutes * 60_000 }))
    .filter((candidate) => offsetMinutesAt(zone, candidate.at) === candidate.minutes)
    .sort((a, b) => a.at - b.at);
  if (!valid.length) return { kind: 'nonexistent' };
  if (offset !== undefined) {
    const wanted = parseOffset(offset);
    const match = valid.find((candidate) => candidate.minutes === wanted);
    return match ? { kind: 'ok', instant: new Date(match.at) } : { kind: 'offset_mismatch' };
  }
  if (valid.length > 1) {
    return { kind: 'ambiguous', candidates: valid.map((c) => ({ offset: formatOffset(c.minutes), instant: new Date(c.at) })) };
  }
  return { kind: 'ok', instant: new Date(valid[0].at) };
}

/** The earlier reading of a time that is missing or repeated. Used for cutoffs, so a doubtful cutoff never extends sales. */
function earliestInstant(zone: string, local: string): Date {
  const resolved = resolveLocalInstant(zone, local);
  if (resolved.kind === 'ok') return resolved.instant;
  if (resolved.kind === 'ambiguous') return resolved.candidates[0].instant;
  const ms = localMillis(local);
  return new Date(ms - Math.max(...offsetsAround(zone, ms)) * 60_000);
}

export function localDateOf(zone: string, instant: Date): string {
  const w = wall(zone, instant.getTime());
  return `${String(w.year).padStart(4, '0')}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

export function isRealDate(date: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
}

const weekdayOf = (date: string): Weekday => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
const WINDOW_TIME = /^([01]\d|2[0-3]):([0-5]\d)(Z|[+-](0\d|1[0-8]):[0-5]\d)?$/;

function splitTime(value: string): { hhmm: string; offset?: string } {
  const m = WINDOW_TIME.exec(value);
  if (!m) throw err.invalid('invalid_calendar', { reason: 'invalid_time', value });
  return { hhmm: `${m[1]}:${m[2]}`, offset: m[3] };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rules to dated intervals.

/** Closures first: a blackout date has no hours whatever an override says. Then a dated override replaces the weekly hours. */
export function windowsFor(calendar: Pick<Calendar, 'weeklyHours' | 'dateOverrides' | 'blackouts'>, date: string): CalendarWindow[] {
  if (calendar.blackouts.includes(date)) return [];
  const override = calendar.dateOverrides.find((entry) => entry.date === date);
  const windows = override ? override.windows : calendar.weeklyHours[weekdayOf(date)] ?? [];
  return [...windows].sort((a, b) => splitTime(a.start).hhmm.localeCompare(splitTime(b.start).hhmm));
}

export interface DatedWindow { start: string; end: string; startsAt: Date; endsAt: Date; limitUnits: number }

/** Expand one local date. A window whose start or end cannot be placed unambiguously on the clock is reported, never guessed. */
export function expandDate(calendar: Pick<Calendar, 'zone' | 'weeklyHours' | 'dateOverrides' | 'blackouts'>, date: string): {
  windows: DatedWindow[]; skipped: SkippedWindow[];
} {
  const windows: DatedWindow[] = [];
  const skipped: SkippedWindow[] = [];
  for (const entry of windowsFor(calendar, date)) {
    const edges = [entry.start, entry.end].map((value) => {
      const { hhmm, offset } = splitTime(value);
      return resolveLocalInstant(calendar.zone, `${date}T${hhmm}`, offset);
    });
    const bad = edges.find((edge) => edge.kind !== 'ok');
    if (bad) {
      const reason: SkipReason = bad.kind === 'nonexistent' ? 'nonexistent_local_time' : bad.kind === 'ambiguous' ? 'ambiguous_local_time' : 'offset_mismatch';
      skipped.push({ start: entry.start, end: entry.end, reason });
      continue;
    }
    const [startsAt, endsAt] = edges.map((edge) => (edge as { instant: Date }).instant);
    if (endsAt <= startsAt) {
      skipped.push({ start: entry.start, end: entry.end, reason: 'invalid_window' });
      continue;
    }
    windows.push({ start: entry.start, end: entry.end, startsAt, endsAt, limitUnits: entry.limitUnits });
  }
  return { windows, skipped };
}

/** The last instant an order for this slot is accepted, from the calendar's cutoff rule, or null when the rule is empty. */
export function slotCutoffAt(calendar: Pick<Calendar, 'zone' | 'cutoffRule'>, slot: Pick<Slot, 'startsAt'>): Date | null {
  const rule = calendar.cutoffRule as { daysBefore?: number; localTime?: string };
  if (rule.daysBefore === undefined || rule.localTime === undefined) return null;
  return earliestInstant(calendar.zone, `${addDays(localDateOf(calendar.zone, slot.startsAt), -rule.daysBefore)}T${rule.localTime}`);
}

/** The last moment preparation can start: lead time before the slot opens. Calendar data, never a constant. */
export function latestPreparationStart(calendar: Pick<Calendar, 'leadMinutes'>, slot: Pick<Slot, 'startsAt'>): Date {
  return new Date(slot.startsAt.getTime() - calendar.leadMinutes * 60_000);
}

/** Whether a slot can still be ordered from: far enough ahead (lead time) and not past its cutoff. Both are calendar data. */
export function isSlotOrderable(calendar: Pick<Calendar, 'zone' | 'leadMinutes' | 'cutoffRule'>, slot: Pick<Slot, 'startsAt'>, now: Date): boolean {
  if (slot.startsAt.getTime() - now.getTime() < calendar.leadMinutes * 60_000) return false;
  const cutoff = slotCutoffAt(calendar, slot);
  return !(cutoff && now.getTime() > cutoff.getTime());
}

/**
 * Units of a variant that remaining work allows. Dated slots are limited by work time only; ready-sale stock does not apply
 * (founder decision, Ahmed Salah, 2026-12-21, awaiting Abdulrahman Ibrahim's confirmation).
 */
export function feasibleUnits(remainingWork: number, workUnits: number): number {
  const byWork = workUnits === 0 ? MAX_REPORTED_UNITS : Math.floor(remainingWork / workUnits);
  return Math.max(Math.min(byWork, MAX_REPORTED_UNITS), 0);
}

export const remainingWork = (slot: Pick<Slot, 'limitUnits' | 'held' | 'committed'>): number =>
  Math.max(slot.limitUnits - slot.held - slot.committed, 0);

// ---------------------------------------------------------------------------------------------------------------------
// Calendar storage.

const CALENDAR_COLUMNS = `id, market_id AS "marketId", version, zone, weekly_hours AS "weeklyHours", date_overrides AS "dateOverrides",
  blackout_dates::text[] AS blackouts, lead_minutes AS "leadMinutes", cutoff_rule AS "cutoffRule"`;

export async function getCalendar(db: Queryable, makerId: string, lock?: 'share' | 'update'): Promise<Calendar | null> {
  const { rows } = await db.query<Calendar>(
    `SELECT ${CALENDAR_COLUMNS} FROM maker_calendars WHERE maker_id = $1 ${lock === 'update' ? 'FOR UPDATE' : lock === 'share' ? 'FOR SHARE' : ''}`,
    [makerId],
  );
  return rows[0] ?? null;
}

function invalidCalendar(reason: string, details: Record<string, unknown> = {}): never {
  throw err.invalid('invalid_calendar', { reason, ...details });
}

function validateWindows(windows: CalendarWindow[], where: string, placed?: { zone: string; date: string }): void {
  const seen: { start: string; end: string }[] = [];
  const spans: { start: number; end: number }[] = [];
  for (const entry of windows) {
    const start = splitTime(entry.start).hhmm;
    const end = splitTime(entry.end).hhmm;
    if (end <= start) invalidCalendar('window_end_before_start', { where, start: entry.start, end: entry.end });
    if (placed) {
      // On a dated override compare the instants, so the two readings of a repeated hour are different windows. A window that
      // cannot be placed is reported when it is read, and cannot collide with anything.
      const edges = [entry.start, entry.end].map((value) => {
        const part = splitTime(value);
        return resolveLocalInstant(placed.zone, `${placed.date}T${part.hhmm}`, part.offset);
      });
      if (edges.every((edge) => edge.kind === 'ok')) {
        const [from, to] = edges.map((edge) => (edge as { instant: Date }).instant.getTime());
        if (spans.some((other) => from < other.end && other.start < to)) invalidCalendar('windows_overlap', { where });
        spans.push({ start: from, end: to });
      }
    } else {
      if (seen.some((other) => start < other.end && other.start < end)) invalidCalendar('windows_overlap', { where });
      seen.push({ start, end });
    }
  }
}

function validateCalendar(calendar: Omit<Calendar, 'id' | 'marketId' | 'version'>): void {
  if (!isValidZone(calendar.zone)) throw err.invalid('invalid_zone');
  for (const day of WEEKDAYS) validateWindows(calendar.weeklyHours[day] ?? [], day);
  const dates = new Set<string>();
  for (const entry of calendar.dateOverrides) {
    if (!isRealDate(entry.date)) invalidCalendar('invalid_date', { date: entry.date });
    if (dates.has(entry.date)) invalidCalendar('duplicate_override', { date: entry.date });
    dates.add(entry.date);
    validateWindows(entry.windows, entry.date, { zone: calendar.zone, date: entry.date });
  }
  for (const date of calendar.blackouts) if (!isRealDate(date)) invalidCalendar('invalid_date', { date });
  if (!Number.isInteger(calendar.leadMinutes) || calendar.leadMinutes < 0) invalidCalendar('invalid_lead');
  const rule = calendar.cutoffRule as { daysBefore?: number; localTime?: string };
  if (Object.keys(rule).length) {
    if (!Number.isInteger(rule.daysBefore) || rule.daysBefore! < 0 || rule.daysBefore! > 60 || !/^([01]\d|2[0-3]):[0-5]\d$/.test(rule.localTime ?? '')) {
      invalidCalendar('invalid_cutoff');
    }
  }
}

const SLOT_COLUMNS = `id, maker_id AS "makerId", starts_at AS "startsAt", ends_at AS "endsAt", limit_units AS "limitUnits", held, committed, version`;

/** The limit a slot should have under a calendar: its window's limit, or 0 when no window matches it any more. */
function targetLimit(calendar: Calendar, slot: Slot): number {
  const date = localDateOf(calendar.zone, slot.startsAt);
  const match = expandDate(calendar, date).windows.find((w) => w.startsAt.getTime() === slot.startsAt.getTime() && w.endsAt.getTime() === slot.endsAt.getTime());
  return match ? match.limitUnits : 0;
}

/** Whether the calendar still offers exactly this slot. A window that was closed keeps its slot on record when something refers to it. */
export const isOffered = (calendar: Calendar, slot: Slot): boolean => slot.limitUnits > 0 && targetLimit(calendar, slot) > 0;

/** Anything here that names a slot keeps it. A quote does so only while it is live. Migration 036 enforces the same list. */
const REFERENCES = ['slot_holds', 'revision_holds', 'order_schedule_terms', 'window_proposals', 'redelivery_terms'];

export async function saveCalendar(tx: Tx, actor: Actor, input: CalendarInput & { expectedVersion: number }, now: Date): Promise<{ version: number }> {
  const maker = await requireOwnMaker(tx, actor, 'share');
  const existing = await getCalendar(tx, maker.id, 'update');
  const have = existing?.version ?? 0;
  if (input.expectedVersion !== have) throw err.conflict('calendar_version_conflict', { version: have });

  if (!existing && (input.zone === undefined || input.weeklyHours === undefined || input.leadMinutes === undefined)) {
    throw err.invalid('calendar_incomplete', { required: ['zone', 'weeklyHours', 'leadMinutes'] });
  }
  const next: Omit<Calendar, 'id' | 'marketId' | 'version'> = {
    zone: input.zone ?? existing!.zone,
    weeklyHours: input.weeklyHours ?? existing?.weeklyHours ?? {},
    dateOverrides: input.dateOverrides ?? existing?.dateOverrides ?? [],
    blackouts: [...new Set(input.blackouts ?? existing?.blackouts ?? [])].sort(),
    leadMinutes: input.leadMinutes ?? existing!.leadMinutes,
    cutoffRule: input.cutoffRule ?? existing?.cutoffRule ?? {},
  };
  validateCalendar(next);

  if (existing) await syncSlots(tx, maker.id, { ...existing, ...next }, now);
  const values = [JSON.stringify(next.weeklyHours), JSON.stringify(next.dateOverrides), next.blackouts, next.leadMinutes,
    JSON.stringify(next.cutoffRule), next.zone, actor.personId, now];
  if (existing) {
    await tx.query(
      `UPDATE maker_calendars SET weekly_hours = $2, date_overrides = $3, blackout_dates = $4::date[], lead_minutes = $5, cutoff_rule = $6,
         zone = $7, actor_id = $8, updated_at = $9, version = version + 1 WHERE id = $1`,
      [existing.id, ...values],
    );
  } else {
    const created = await tx.query(
      `INSERT INTO maker_calendars (maker_id, market_id, weekly_hours, date_overrides, blackout_dates, lead_minutes, cutoff_rule, zone,
         actor_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::date[], $6, $7, $8, $9, $10, $10) ON CONFLICT DO NOTHING`,
      [maker.id, maker.marketId, ...values],
    );
    if (!created.rowCount) throw err.conflict('calendar_version_conflict', { version: 1 });
  }
  await recordAudit(tx, {
    actorId: actor.personId, action: 'maker.calendar_updated', subjectType: 'maker', subjectId: maker.id, marketId: maker.marketId,
    after: { version: have + 1 }, at: now,
  });
  return { version: have + 1 };
}

/**
 * Bring the maker's future slots in line with the new rules. An edit that would leave a slot with less capacity than it has
 * already held or committed is refused whole. Slots that nobody references and the rules no longer offer are removed, because
 * they are only a cache of the rules. One that only expired or replaced quotes name is retired: it stays for those quotes to point at,
 * takes up no time and never comes back. The caller holds the calendar, which every new quote and dated order also takes.
 */
async function syncSlots(tx: Tx, makerId: string, calendar: Calendar, now: Date): Promise<void> {
  const { rows: slots } = await tx.query<Slot>(
    `SELECT ${SLOT_COLUMNS} FROM capacity_slots WHERE maker_id = $1 AND resource = $2 AND ends_at > $3 AND retired_at IS NULL ORDER BY id FOR UPDATE`,
    [makerId, SHARED_RESOURCE, now],
  );
  const plan = slots.map((slot) => ({ slot, target: targetLimit(calendar, slot) }));
  const short = plan.filter(({ slot, target }) => target < slot.held + slot.committed);
  if (short.length) {
    throw err.conflict('below_commitments', {
      slots: short.map(({ slot, target }) => ({
        id: slot.id, startsAt: slot.startsAt, endsAt: slot.endsAt, held: slot.held, committed: slot.committed, requestedLimit: target,
      })),
    });
  }
  // A slot the rules no longer offer is removed when nothing refers to it, and otherwise stays at limit 0 so history keeps its slot.
  const removed = new Set<string>();
  const retired = new Set<string>();
  for (const { slot, target } of plan) {
    if (target !== 0 || slot.held || slot.committed) continue;
    const { rows: [use] } = await tx.query<{ kept: boolean; quoted: boolean }>(
      `SELECT ${REFERENCES.map((table) => `EXISTS (SELECT 1 FROM ${table} WHERE slot_id = $1)`).join(' OR ')}
         OR EXISTS (SELECT 1 FROM quote_versions q JOIN inquiries i ON i.id = q.inquiry_id
           WHERE q.slot_id = $1 AND q.version >= COALESCE(i.current_quote_version, 0) AND q.expires_at > $2) AS kept,
         EXISTS (SELECT 1 FROM quote_versions WHERE slot_id = $1) AS quoted`, [slot.id, now],
    );
    if (!use.kept) (use.quoted ? retired : removed).add(slot.id);
  }
  // A kept slot with other bounds blocks any window that overlaps it, and the database would drop that window without a word.
  // Refuse the edit and name both, instead.
  const conflicts: Record<string, unknown>[] = [];
  for (const { slot, target } of plan) {
    if (target !== 0 || removed.has(slot.id) || retired.has(slot.id)) continue;
    const first = addDays(localDateOf(calendar.zone, slot.startsAt), -1);
    const last = addDays(localDateOf(calendar.zone, new Date(slot.endsAt.getTime() - 1)), 1);
    for (let date = first; date <= last; date = addDays(date, 1)) {
      for (const w of expandDate(calendar, date).windows) {
        const same = w.startsAt.getTime() === slot.startsAt.getTime() && w.endsAt.getTime() === slot.endsAt.getTime();
        if (!same && w.startsAt < slot.endsAt && slot.startsAt < w.endsAt) {
          conflicts.push({ id: slot.id, startsAt: slot.startsAt, endsAt: slot.endsAt, window: { start: w.start, end: w.end }, date });
        }
      }
    }
  }
  if (conflicts.length) throw err.conflict('calendar_conflicts_slot', { slots: conflicts });
  for (const { slot, target } of plan) {
    if (removed.has(slot.id)) await tx.query('DELETE FROM capacity_slots WHERE id = $1', [slot.id]);
    else if (retired.has(slot.id)) {
      await tx.query('UPDATE capacity_slots SET retired_at = $2, limit_units = 0, version = version + 1, updated_at = $2 WHERE id = $1', [slot.id, now]);
    } else if (target !== slot.limitUnits) {
      await tx.query('UPDATE capacity_slots SET limit_units = $2, version = version + 1, updated_at = $3 WHERE id = $1', [slot.id, target, now]);
    }
  }
}

/**
 * The slots of one local date, creating those the rules call for. System-created slots have no actor. A window that overlaps a
 * differently bounded slot already on record is not offered, so capacity is never counted twice.
 */
export async function slotsForDate(tx: Tx, makerId: string, calendar: Calendar, date: string, now: Date): Promise<{
  slots: Slot[]; skipped: SkippedWindow[];
}> {
  const { windows, skipped } = expandDate(calendar, date);
  for (const w of windows) {
    await tx.query(
      `INSERT INTO capacity_slots (maker_id, market_id, resource, starts_at, ends_at, limit_units, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7) ON CONFLICT DO NOTHING`,
      [makerId, calendar.marketId, SHARED_RESOURCE, w.startsAt, w.endsAt, w.limitUnits, now],
    );
  }
  if (!windows.length) return { slots: [], skipped };
  const { rows } = await tx.query<Slot>(
    `SELECT ${SLOT_COLUMNS} FROM capacity_slots WHERE maker_id = $1 AND resource = $2 AND starts_at = ANY($3::timestamptz[]) AND retired_at IS NULL ORDER BY starts_at`,
    [makerId, SHARED_RESOURCE, windows.map((w) => w.startsAt)],
  );
  const placed = rows.filter((row) => windows.some((w) => w.startsAt.getTime() === row.startsAt.getTime() && w.endsAt.getTime() === row.endsAt.getTime()));
  // The insert above gives way to a slot with other bounds that already overlaps the window. Say so rather than lose the window.
  for (const w of windows) {
    if (!placed.some((row) => row.startsAt.getTime() === w.startsAt.getTime() && row.endsAt.getTime() === w.endsAt.getTime())) {
      skipped.push({ start: w.start, end: w.end, reason: 'conflicts_with_existing_slot' });
    }
  }
  return { slots: placed, skipped };
}

/** The slot of exactly this window, or null when the calendar does not offer it. The caller holds the calendar, so the answer stands. */
export async function offeredSlot(tx: Tx, makerId: string, calendar: Calendar, window: Pick<Slot, 'startsAt' | 'endsAt'>, now: Date): Promise<Slot | null> {
  const { slots } = await slotsForDate(tx, makerId, calendar, localDateOf(calendar.zone, window.startsAt), now);
  return slots.find((slot) => +slot.startsAt === +window.startsAt && +slot.endsAt === +window.endsAt && isOffered(calendar, slot)) ?? null;
}

/** One slot of the shared resource, or null when it is gone or retired. `lock` takes the row for update, so a decision that reads its counters can not race a hold. */
export async function getSlot(db: Queryable, slotId: string, lock?: 'update'): Promise<(Slot & { marketId: string }) | null> {
  const { rows } = await db.query<Slot & { marketId: string }>(
    `SELECT ${SLOT_COLUMNS}, market_id AS "marketId" FROM capacity_slots WHERE id = $1 AND resource = $2 AND retired_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
    [slotId, SHARED_RESOURCE],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Holds. Lock the slot rows in id order, check the counters under the lock, then move the hold and the counter together.

interface HoldRow { id: string; slotId: string; units: number; state: 'held' | 'committed' | 'released'; expiresAt: Date | null }
export interface HoldResult { holdId: string; slotId: string; units: number; state: 'held'; expiresAt: Date | null; replayed: boolean }
export interface HoldInput {
  slotId: string;
  sellerOrderId: string;
  units: number;
  actorId: string;
  /** NULL while a payment result keeps the hold open. The length of a hold is policy and is decided by the caller. */
  expiresAt: Date | null;
  /** Links item stock only where it applies. */
  reservationId?: string | null;
  now: Date;
}

export async function holdSlotUnits(tx: Tx, input: HoldInput): Promise<HoldResult> {
  if (!Number.isInteger(input.units) || input.units < 1) throw err.invalid('invalid_slot_units');
  const { rows: [slot] } = await tx.query<Slot & { marketId: string }>(
    `SELECT ${SLOT_COLUMNS}, market_id AS "marketId" FROM capacity_slots WHERE id = $1 AND retired_at IS NULL FOR UPDATE`, [input.slotId],
  );
  if (!slot) throw err.notFound('slot_not_found');
  const reservationId = input.reservationId ?? null;
  const { rows: [live] } = await tx.query<HoldRow>(
    `SELECT id, slot_id AS "slotId", units, state, expires_at AS "expiresAt" FROM slot_holds
     WHERE slot_id = $1 AND seller_order_id = $2 AND reservation_id IS NOT DISTINCT FROM $3 AND state <> 'released' FOR UPDATE`,
    [input.slotId, input.sellerOrderId, reservationId],
  );
  if (live) {
    if (live.units !== input.units) throw err.conflict('slot_hold_changed', { slotId: input.slotId });
    if (live.state !== 'held') throw err.conflict('slot_hold_resolved', { slotId: input.slotId });
    return { holdId: live.id, slotId: live.slotId, units: live.units, state: 'held', expiresAt: live.expiresAt, replayed: true };
  }
  const remaining = remainingWork(slot);
  if (remaining < input.units) throw err.conflict('slot_full', { slotId: input.slotId, remaining });

  const { rows: [hold] } = await tx.query<{ id: string }>(
    `INSERT INTO slot_holds (slot_id, seller_order_id, maker_id, market_id, reservation_id, units, state, expires_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'held', $7, $8, $9) RETURNING id`,
    [input.slotId, input.sellerOrderId, slot.makerId, slot.marketId, reservationId, input.units, input.expiresAt, input.actorId, input.now],
  );
  await tx.query('UPDATE capacity_slots SET held = held + $2, version = version + 1, updated_at = $3 WHERE id = $1', [input.slotId, input.units, input.now]);
  return { holdId: hold.id, slotId: input.slotId, units: input.units, state: 'held', expiresAt: input.expiresAt, replayed: false };
}

/** Several slots for one order, locked in id order so concurrent orders cannot wait on each other in a circle. */
export async function holdSlots(tx: Tx, inputs: HoldInput[]): Promise<HoldResult[]> {
  const results: HoldResult[] = [];
  for (const input of [...inputs].sort((a, b) => (a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0))) {
    results.push(await holdSlotUnits(tx, input));
  }
  return results;
}

async function resolveHolds(tx: Tx, sellerOrderId: string, to: 'released' | 'committed', now: Date): Promise<number> {
  const { rows: slotIds } = await tx.query<{ slotId: string }>(
    `SELECT DISTINCT slot_id AS "slotId" FROM slot_holds WHERE seller_order_id = $1 AND state = 'held' ORDER BY 1`, [sellerOrderId],
  );
  if (!slotIds.length) return 0;
  await tx.query('SELECT id FROM capacity_slots WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [slotIds.map((row) => row.slotId)]);
  const { rows: holds } = await tx.query<HoldRow>(
    `SELECT id, slot_id AS "slotId", units, state, expires_at AS "expiresAt" FROM slot_holds
     WHERE seller_order_id = $1 AND state = 'held' ORDER BY slot_id, id FOR UPDATE`, [sellerOrderId],
  );
  let units = 0;
  for (const hold of holds) {
    await tx.query('UPDATE slot_holds SET state = $2, resolved_at = $3 WHERE id = $1', [hold.id, to, now]);
    await tx.query(
      `UPDATE capacity_slots SET held = held - $2, committed = committed + $3, version = version + 1, updated_at = $4 WHERE id = $1`,
      [hold.slotId, hold.units, to === 'committed' ? hold.units : 0, now],
    );
    units += hold.units;
  }
  return units;
}

/** Give back every unresolved hold of an order. Returns the work units released; releasing twice releases nothing. */
export const releaseSlotHolds = (tx: Tx, input: { sellerOrderId: string; now: Date }): Promise<number> =>
  resolveHolds(tx, input.sellerOrderId, 'released', input.now);

/** Turn every unresolved hold of an order into committed work. Committing twice commits nothing. */
export const commitSlotHolds = (tx: Tx, input: { sellerOrderId: string; now: Date }): Promise<number> =>
  resolveHolds(tx, input.sellerOrderId, 'committed', input.now);

// ---------------------------------------------------------------------------------------------------------------------
// Extra work and stock for a proposed change to a paid order (P03-06). These rows are beside the order's own holds, never part of them.
// Lock stock in id order, then slots in id order, as checkout and confirmation do. The caller holds the order.

interface RevisionHoldRow { id: string; slotId: string | null; stockItemId: string | null; units: number }

export async function lockRevisionResources(tx: Tx, ids: { stockItemIds: readonly string[]; slotIds: readonly string[] }): Promise<void> {
  if (ids.stockItemIds.length) await tx.query('SELECT id FROM stock_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids.stockItemIds]);
  if (ids.slotIds.length) await tx.query('SELECT id FROM capacity_slots WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids.slotIds]);
}

/** What a proposal holds now, for locking it together with what another needs. */
export async function liveRevisionHolds(db: Queryable, revisionId: string): Promise<RevisionHoldRow[]> {
  const { rows } = await db.query<RevisionHoldRow>(
    `SELECT id, slot_id AS "slotId", stock_item_id AS "stockItemId", units FROM revision_holds WHERE revision_id = $1 AND state = 'held' ORDER BY stock_item_id, slot_id`, [revisionId]);
  return rows;
}

const slotIdsOf = (rows: readonly { slotId: string | null }[]) => rows.flatMap((row) => (row.slotId ? [row.slotId] : []));
const stockIdsOf = (rows: readonly { stockItemId: string | null }[]) => rows.flatMap((row) => (row.stockItemId ? [row.stockItemId] : []));

/** Holds every extra unit a proposal needs, or throws and holds none of them (the caller's transaction ends). One row per resource. */
export async function holdRevisionExtras(tx: Tx, input: {
  revisionId: string; sellerOrderId: string; makerId: string; marketId: string; actorId: string; expiresAt: Date; now: Date;
  slots: readonly { slotId: string; units: number }[]; stock: readonly { stockItemId: string; units: number }[];
}): Promise<void> {
  if ([...input.slots, ...input.stock].some(({ units }) => !Number.isInteger(units) || units < 1)) throw err.invalid('invalid_slot_units');
  await lockRevisionResources(tx, { stockItemIds: stockIdsOf(input.stock), slotIds: slotIdsOf(input.slots) });
  for (const { stockItemId, units } of input.stock) {
    const { rows: [item] } = await tx.query<{ available: number }>('SELECT on_hand - held AS available FROM stock_items WHERE id = $1', [stockItemId]);
    if (!item || item.available < units) throw err.conflict('insufficient_stock', { stockItemId, available: item?.available ?? 0 });
  }
  for (const { slotId, units } of input.slots) {
    const slot = await getSlot(tx, slotId);
    if (!slot) throw err.notFound('slot_not_found');
    const remaining = remainingWork(slot);
    if (remaining < units) throw err.conflict('slot_full', { slotId, remaining });
  }
  const hold = (resource: string, slotId: string | null, stockItemId: string | null, units: number) => tx.query(
    `INSERT INTO revision_holds (revision_id, seller_order_id, maker_id, market_id, resource, slot_id, stock_item_id, units, state, expires_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'held', $9, $10, $11)`,
    [input.revisionId, input.sellerOrderId, input.makerId, input.marketId, resource, slotId, stockItemId, units, input.expiresAt, input.actorId, input.now]);
  for (const { stockItemId, units } of input.stock) {
    await hold(`stock:${stockItemId}`, null, stockItemId, units);
    await tx.query('UPDATE stock_items SET held = held + $2, updated_at = GREATEST(updated_at, $3) WHERE id = $1', [stockItemId, units, input.now]);
  }
  for (const { slotId, units } of input.slots) {
    await hold(`slot:${slotId}`, slotId, null, units);
    await tx.query('UPDATE capacity_slots SET held = held + $2, version = version + 1, updated_at = $3 WHERE id = $1', [slotId, units, input.now]);
  }
}

/** Everything a proposal needed, whether it is held now or its time limit has passed. */
export async function revisionResources(db: Queryable, revisionId: string): Promise<{ stockItemIds: string[]; slotIds: string[] }> {
  const { rows } = await db.query<{ slotId: string | null; stockItemId: string | null }>(
    'SELECT slot_id AS "slotId", stock_item_id AS "stockItemId" FROM revision_holds WHERE revision_id = $1', [revisionId]);
  return { stockItemIds: stockIdsOf(rows), slotIds: slotIdsOf(rows) };
}

/**
 * At the last approval: every extra is held, and from here without a time limit, until the payment result is known (founder decision 4).
 * Those already given back are taken again, all of them or none. The error names no amount, because a customer can receive it.
 */
export async function secureRevisionHolds(tx: Tx, input: { revisionId: string; now: Date }): Promise<void> {
  await lockRevisionResources(tx, await revisionResources(tx, input.revisionId));
  const { rows: gone } = await tx.query<RevisionHoldRow>(
    `SELECT id, slot_id AS "slotId", stock_item_id AS "stockItemId", units FROM revision_holds WHERE revision_id = $1 AND state = 'released'`, [input.revisionId]);
  for (const { slotId, stockItemId, units } of gone) {
    const taken = slotId
      ? await tx.query('UPDATE capacity_slots SET held = held + $2, version = version + 1, updated_at = $3 WHERE id = $1 AND limit_units - held - committed >= $2', [slotId, units, input.now])
      : await tx.query('UPDATE stock_items SET held = held + $2, updated_at = GREATEST(updated_at, $3) WHERE id = $1 AND on_hand - held >= $2', [stockItemId, units, input.now]);
    if (taken.rowCount !== 1) throw err.conflict('extras_unavailable');
  }
  await tx.query(`UPDATE revision_holds SET state = 'held', resolved_at = NULL, expires_at = NULL WHERE revision_id = $1 AND state IN ('held', 'released')`, [input.revisionId]);
}

/**
 * The change takes effect: exactly the extras it needs, all still held, become the order's. False when any is missing or differs, and then
 * nothing is changed. The caller has locked them, together with everything else the order holds.
 */
export async function commitRevisionExtras(tx: Tx, input: {
  revisionId: string; sellerOrderId: string; now: Date; slots: readonly { slotId: string; units: number }[]; stock: readonly { stockItemId: string; units: number }[];
}): Promise<boolean> {
  const held = await liveRevisionHolds(tx, input.revisionId);
  const needed = [...input.slots.map(({ slotId, units }) => `${slotId}:${units}`), ...input.stock.map(({ stockItemId, units }) => `${stockItemId}:${units}`)].sort();
  if (JSON.stringify(held.map((hold) => `${hold.slotId ?? hold.stockItemId}:${hold.units}`).sort()) !== JSON.stringify(needed)) return false;
  await tx.query(`UPDATE revision_holds SET state = 'committed', expires_at = NULL, resolved_at = $2 WHERE revision_id = $1 AND state = 'held'`, [input.revisionId, input.now]);
  for (const { slotId, units } of input.slots) {
    await tx.query('UPDATE capacity_slots SET held = held - $2, committed = committed + $2, version = version + 1, updated_at = $3 WHERE id = $1', [slotId, units, input.now]);
  }
  await sellRevisionStock(tx, { ...input, items: input.stock });
  return true;
}

/** Less work than was agreed before: the order keeps `units` in its slot and the rest is free again. The caller has locked the slot. */
export async function setCommittedWork(tx: Tx, { order, units, now }: { order: { id: string; makerId: string; marketId: string; customerId: string }; units: number; now: Date }): Promise<void> {
  const release = async (table: 'slot_holds' | 'revision_holds') => (await tx.query<{ slotId: string; units: number }>(
    `UPDATE ${table} SET state = 'released', resolved_at = $2 WHERE seller_order_id = $1 AND state = 'committed' AND slot_id IS NOT NULL RETURNING slot_id AS "slotId", units`, [order.id, now])).rows;
  const freed = [...await release('slot_holds'), ...await release('revision_holds')];
  if (new Set(freed.map((hold) => hold.slotId)).size !== 1) throw new Error('a dated order must have its work in one slot');
  const [{ slotId }] = freed;
  if (units > 0) {
    await tx.query(`INSERT INTO slot_holds (slot_id, seller_order_id, maker_id, market_id, units, state, actor_id, created_at, resolved_at) VALUES ($1, $2, $3, $4, $5, 'committed', $6, $7, $7)`,
      [slotId, order.id, order.makerId, order.marketId, units, order.customerId, now]);
  }
  await tx.query('UPDATE capacity_slots SET committed = committed - $2, version = version + 1, updated_at = $3 WHERE id = $1',
    [slotId, freed.reduce((sum, hold) => sum + hold.units, 0) - units, now]);
}

/**
 * An accepted new time: all of the order's agreed work, whatever changes added or took away, leaves its slot and becomes one hold in the
 * new one. False when the new slot has no room, and then nothing is changed. The caller has locked both slots.
 */
export async function moveCommittedWork(tx: Tx, { order, toSlotId, now }: {
  order: { id: string; makerId: string; marketId: string; customerId: string }; toSlotId: string; now: Date;
}): Promise<boolean> {
  const { rows: held } = await tx.query<{ slotId: string; units: number }>(
    `SELECT slot_id AS "slotId", units FROM slot_holds WHERE seller_order_id = $1 AND state = 'committed'
     UNION ALL SELECT slot_id, units FROM revision_holds WHERE seller_order_id = $1 AND state = 'committed' AND slot_id IS NOT NULL`, [order.id]);
  const units = held.reduce((sum, hold) => sum + hold.units, 0);
  if (!units) return true;
  const target = await getSlot(tx, toSlotId);
  if (!target || remainingWork(target) < units) return false;
  for (const table of ['slot_holds', 'revision_holds']) {
    await tx.query(`UPDATE ${table} SET state = 'released', resolved_at = $2 WHERE seller_order_id = $1 AND state = 'committed' AND slot_id IS NOT NULL`, [order.id, now]);
  }
  for (const hold of held) {
    await tx.query('UPDATE capacity_slots SET committed = committed - $2, version = version + 1, updated_at = $3 WHERE id = $1', [hold.slotId, hold.units, now]);
  }
  await tx.query(`INSERT INTO slot_holds (slot_id, seller_order_id, maker_id, market_id, units, state, actor_id, created_at, resolved_at) VALUES ($1, $2, $3, $4, $5, 'committed', $6, $7, $7)`,
    [toSlotId, order.id, order.makerId, order.marketId, units, order.customerId, now]);
  await tx.query('UPDATE capacity_slots SET committed = committed + $2, version = version + 1, updated_at = $3 WHERE id = $1', [toSlotId, units, now]);
  return true;
}

/**
 * The order ends: all of its agreed work is free again, whatever changes added or took away. An order that took none has nothing to give
 * back, and a second call finds nothing. What a change still holds is `releaseRevisionHolds`. The caller has locked the slots.
 */
export async function releaseCommittedWork(tx: Tx, input: { sellerOrderId: string; now: Date }): Promise<void> {
  for (const table of ['slot_holds', 'revision_holds']) {
    const { rows: freed } = await tx.query<{ slotId: string; units: number }>(
      `UPDATE ${table} SET state = 'released', resolved_at = $2 WHERE seller_order_id = $1 AND state = 'committed' AND slot_id IS NOT NULL RETURNING slot_id AS "slotId", units`,
      [input.sellerOrderId, input.now]);
    for (const { slotId, units } of freed) {
      await tx.query('UPDATE capacity_slots SET committed = committed - $2, version = version + 1, updated_at = $3 WHERE id = $1', [slotId, units, input.now]);
    }
  }
}

/** Gives back what a proposal still holds. Returns the number of holds released; releasing twice releases nothing. */
export async function releaseRevisionHolds(tx: Tx, input: { revisionId: string; now: Date }): Promise<number> {
  const seen = await liveRevisionHolds(tx, input.revisionId);
  await lockRevisionResources(tx, { stockItemIds: stockIdsOf(seen), slotIds: slotIdsOf(seen) });
  const { rows: released } = await tx.query<RevisionHoldRow>(
    `UPDATE revision_holds SET state = 'released', resolved_at = $2 WHERE revision_id = $1 AND state = 'held'
     RETURNING id, slot_id AS "slotId", stock_item_id AS "stockItemId", units`, [input.revisionId, input.now]);
  for (const { slotId, stockItemId, units } of released) {
    if (slotId) await tx.query('UPDATE capacity_slots SET held = held - $2, version = version + 1, updated_at = $3 WHERE id = $1', [slotId, units, input.now]);
    else await tx.query('UPDATE stock_items SET held = held - $2, updated_at = GREATEST(updated_at, $3) WHERE id = $1', [stockItemId, units, input.now]);
  }
  return released.length;
}
