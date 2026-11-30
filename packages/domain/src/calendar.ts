interface WallParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

function formatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, calendar: 'iso8601', numberingSystem: 'latn', era: 'short', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

function wallParts(instant: Date, format: Intl.DateTimeFormat): WallParts {
  const parts = Object.fromEntries(format.formatToParts(instant).map((part) => [part.type, part.value]));
  const year = Number(parts.year);
  return {
    year: parts.era === 'BC' ? 1 - year : year,
    month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute), second: Number(parts.second),
  };
}

function utcWallMillis(parts: Pick<WallParts, 'year' | 'month' | 'day'>, includeTime?: WallParts): number {
  // setUTCFullYear avoids Date.UTC's special treatment of years00–99 as1900–1999.
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(includeTime?.hour ?? 0, includeTime?.minute ?? 0, includeTime?.second ?? 0, 0);
  return date.getTime();
}

function checkedDate(date: Date): number {
  const value = date.getTime();
  if (!Number.isFinite(value)) throw new RangeError('an instant must be a valid Date');
  return value;
}

function parseDay(localDate: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) throw new RangeError(`invalid local date ${localDate}`);
  const date = new Date(`${localDate}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== localDate) throw new RangeError(`invalid local date ${localDate}`);
  return date.getTime();
}

/** Locate the first instant at this local date boundary, including skipped midnights. */
function dayBoundary(day: number, format: Intl.DateTimeFormat): number {
  const localDayAt = (time: number): number => utcWallMillis(wallParts(new Date(time), format));
  let low = day - 2 * 86400000;
  let high = day + 2 * 86400000;
  if (localDayAt(low) >= day || localDayAt(high) < day) throw new RangeError('local date boundary is outside the supported search interval');
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (localDayAt(mid) < day) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Half-open UTC interval [from,to) of a market-local day; duration follows IANA rules. */
export function localDayRange(localDate: string, timeZone: string): { from: Date; to: Date; hours: number } {
  const day = parseDay(localDate);
  const format = formatter(timeZone);
  const fromMs = dayBoundary(day, format);
  if (utcWallMillis(wallParts(new Date(fromMs), format)) !== day) throw new RangeError(`local date ${localDate} does not exist in ${timeZone}`);
  const toMs = dayBoundary(day + 86400000, format);
  return { from: new Date(fromMs), to: new Date(toMs), hours: (toMs - fromMs) / 3600000 };
}

/** Wall time and explicit offset distinguish both instants of a repeated fall-back hour. */
export function localTimeWithOffset(instant: Date, timeZone: string): string {
  const time = checkedDate(instant);
  const parts = wallParts(instant, formatter(timeZone));
  const offset = utcWallMillis(parts, parts) - Math.floor(time / 1000) * 1000;
  if (offset % 60000 !== 0) throw new RangeError('this historical offset cannot be represented with minute precision');
  const minutes = Math.abs(offset) / 60000;
  const year = parts.year >= 0 && parts.year <= 9999 ? String(parts.year).padStart(4, '0') : `${parts.year < 0 ? '-' : '+'}${String(Math.abs(parts.year)).padStart(6, '0')}`;
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${year}-${two(parts.month)}-${two(parts.day)}T${two(parts.hour)}:${two(parts.minute)}${offset < 0 ? '-' : '+'}${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}
