import { localTimeWithOffset } from '@sah/domain';

const pattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** The market's wall time for an instant, in the form a datetime-local input uses. */
export const toWall = (iso: string, timeZone: string) => localTimeWithOffset(new Date(iso), timeZone).slice(0, 16);

function wallMs(wall: string) {
  const ms = pattern.test(wall) ? Date.parse(wall + 'Z') : NaN;
  // Date.parse moves an impossible date, such as 30 February, to a real one.
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 16) === wall ? ms : null;
}

/** Null when the wall time is invalid or skipped by a clock change. A repeated time uses its first occurrence. */
export function toInstant(wall: string, timeZone: string): string | null {
  const ms = wallMs(wall);
  if (ms === null) return null;
  const offsets = [-1, 0, 1].map(day => {
    const near = ms + day * 86_400_000;
    return Date.parse(toWall(new Date(near).toISOString(), timeZone) + 'Z') - near;
  });
  const matches = offsets.map(offset => new Date(ms - offset).toISOString()).filter(iso => toWall(iso, timeZone) === wall);
  return matches.sort()[0] ?? null;
}

/** Adds whole calendar months to a wall time, as the server checks a grant. */
export function addMonths(wall: string, months: number): string | null {
  const ms = wallMs(wall);
  if (ms === null) return null;
  const date = new Date(ms);
  const day = date.getUTCDate();
  date.setUTCMonth(date.getUTCMonth() + months + 1, 0);
  date.setUTCDate(Math.min(day, date.getUTCDate()));
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16) : null;
}
