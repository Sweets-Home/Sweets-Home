import type { Locale } from './translate';

const FSI = '\u2068';
const PDI = '\u2069';
const instantPattern = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** Keeps codes, prices and references readable inside right-to-left text. */
export function isolate(text: string): string {
  return `${FSI}${text}${PDI}`;
}

export function formatMoney(locale: Locale, minor: number, currency: string, exponent: number): string {
  if (!Number.isSafeInteger(minor)) throw new RangeError('Money must be a safe integer of minor units');
  if (!Number.isInteger(exponent) || exponent < 0) throw new RangeError('Currency exponent must be a nonnegative integer');

  const formatter = new Intl.NumberFormat([locale, 'en'], {
    style: 'currency', currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent,
  });
  if (exponent === 0 || minor === 0) return formatter.format(minor);

  // Split the integer's decimal digits so even the largest safe amount keeps its exact minor units.
  const amount = String(Math.abs(minor)).padStart(exponent + 1, '0');
  const whole = Number(amount.slice(0, -exponent));
  const { locale: resolvedLocale, numberingSystem } = formatter.resolvedOptions();
  const digits = new Intl.NumberFormat(resolvedLocale, { numberingSystem, useGrouping: false });
  const fraction = amount.slice(-exponent).replace(/[0-9]/g, (digit) => digits.format(Number(digit)));
  return formatter.formatToParts(minor < 0 ? -whole : whole)
    .map((part) => part.type === 'fraction' ? fraction : part.value)
    .join('');
}

/** Absolute time shown beside a countdown in the supplied market timezone. */
export function formatInstant(locale: Locale, iso: string, timeZone: string): string {
  if (!timeZone) throw new RangeError('A market timezone is required');
  const date = instantPattern.exec(iso)?.[1];
  if (!date) throw new RangeError('An ISO instant with an explicit offset is required');

  // Date parsing can roll invalid day numbers into the following month.
  const midnight = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().split('T')[0] !== date) {
    throw new RangeError('The ISO instant must contain a valid calendar date');
  }

  return new Intl.DateTimeFormat([locale, 'en'], { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso));
}

/** Arabic-Indic and Eastern Arabic-Indic digits become ASCII digits, preserving leading zeros. */
export function normalizeDigits(text: string): string {
  return text.replace(/[\u0660-\u0669]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
}

/** ISO calendar date of the instant in the market's zone, as YYYY-MM-DD. */
export function localDateOf(instant: Date, timeZone: string): string {
  if (!timeZone) throw new RangeError('A market timezone is required');

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone, calendar: 'gregory', numberingSystem: 'latn', era: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  const year = parts.era === 'BC' ? 1 - Number(parts.year) : Number(parts.year);
  if (!Number.isInteger(year) || year < 0 || year > 9999) throw new RangeError('Market date is outside the four-digit year range');

  return `${String(year).padStart(4, '0')}-${parts.month}-${parts.day}`;
}
