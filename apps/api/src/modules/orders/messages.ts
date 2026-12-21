import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Queryable, Tx } from '../../db/pool';
import { command, created, ok, query, type TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { CommandResult } from '../../platform/idempotency';
import { notify } from '../../platform/notifications';
import type { AppDeps } from '../../worker-deps';
import type { Actor } from '../identity/actor';
import { viewRoles } from '../operations/cases/records';
import { getOrder, lockOrder, resolveViewer, type OrderRow } from './repo';
import { uuid } from './validation';

/** Shown in place of every hidden contact detail, and to the sender as the warning. */
export const CONTACT_HIDDEN = 'Contact hidden / تم إخفاء بيانات التواصل';
const MARKER = `[${CONTACT_HIDDEN}]`;
const WARNING = {
  code: 'contact_hidden', messageKey: 'messages.contact_hidden', text: { en: 'Contact hidden', ar: 'تم إخفاء بيانات التواصل' },
} as const;
export const MESSAGE_MAX_CHARS = 2000;

// ---------------------------------------------------------------------------------------------------------------------
// Screening. Founder decision 11 (confirmed by one founder; the second is pending): dates and order references are allowed,
// external links are restricted. Decision 10 (also one founder): only the masked text is kept anywhere.
//
// The text is folded into a detection string with one UTF-16 unit per character and a map back to the original, so a span
// found in the folded text is hidden in the original, whatever invisible or styled characters sat between its digits.
// Order of work: emails, then safe numbers (dates, times, prices, ZIPs, references), then phone numbers. Safe numbers are
// kept only in shapes that cannot carry a phone number; where a shape is ambiguous, hiding the number wins over keeping
// the text (a bare ZIP+4, a long run of bare quantities, a time range followed by more digits).
// ---------------------------------------------------------------------------------------------------------------------

/** Removed from what is stored: control codes, soft hyphen, zero-width space, word joiners, BOM and the bidi overrides and isolates. */
const STRIP = /[\u0000-\u0008\u000B-\u001F\u007F\u00AD\u200B\u2060-\u2064\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const ILL_FORMED = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
export const isWellFormed = (text: string) => !ILL_FORMED.test(text);
const BLANK = '\uE000';

// First code point of each run of ten decimal digits outside ASCII. A script missing here still counts as a digit (as 0).
const DIGIT_ZEROS = [0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xe50, 0xed0, 0xf20, 0x1040, 0x17e0, 0x1810];
const NOT_TEXT = /^[\p{Cf}\p{M}]$/u;

function foldCodePoint(c: string): string {
  if (/^\p{Nd}$/u.test(c)) {
    const cp = c.codePointAt(0)!;
    if (cp < 0x80) return c;
    const zero = DIGIT_ZEROS.find((z) => cp >= z && cp < z + 10);
    return String(zero === undefined ? 0 : cp - zero);
  }
  if (NOT_TEXT.test(c)) return '';
  if (c === '\u066b') return '.';
  if (c === '\u066c') return ',';
  if (c === '\u3002') return '.';
  if (/^[\p{Z}\s]$/u.test(c)) return ' ';
  if (/^\p{Pd}$/u.test(c) || c === '\u2212') return '-';
  // Anything beyond one UTF-16 unit (emoji, rare scripts) becomes one stand-in unit.
  if (c.length > 1) return /^\p{L}$/u.test(c) ? 'x' : '¤';
  return c;
}

/** Compatibility forms can turn a symbol into letters or digits it does not stand for: ﷼ into a word, № into "No", ½ into "1/2". */
function foldSymbol(ch: string): string | null {
  if (/^\p{Sc}$/u.test(ch)) return '$';
  const plain = ch.normalize('NFKC');
  return (/^\p{S}$/u.test(ch) && /\p{L}/u.test(plain)) || plain.includes('\u2044') ? '¤' : null;
}

interface Folded { s: string; from: number[]; to: number[] }

function fold(clean: string): Folded {
  const out: Folded = { s: '', from: [], to: [] };
  for (let i = 0; i < clean.length;) {
    const ch = String.fromCodePoint(clean.codePointAt(i)!);
    const next = i + ch.length;
    if (NOT_TEXT.test(ch)) { i = next; continue; }
    for (const c of foldSymbol(ch) ?? ch.normalize('NFKC')) {
      for (const unit of foldCodePoint(c)) {
        // A run of spaces, tabs and line breaks counts as one space, so padding cannot push digits apart.
        if (unit === ' ' && out.s.endsWith(' ')) { out.to[out.to.length - 1] = next; continue; }
        out.s += unit; out.from.push(i); out.to.push(next);
      }
    }
    i = next;
  }
  return out;
}

type Span = [start: number, end: number];

function find(re: RegExp, text: string, keep: (m: RegExpExecArray) => boolean = () => true): Span[] {
  const out: Span[] = [];
  for (const m of text.matchAll(re)) if (keep(m as RegExpExecArray)) out.push([m.index!, m.index! + m[0].length]);
  return out;
}

function blank(text: string, spans: Span[]): string {
  let out = text;
  for (const [a, b] of spans) out = out.slice(0, a) + BLANK.repeat(b - a) + out.slice(b);
  return out;
}

function merge(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]); else out.push([s[0], s[1]]);
  }
  return out;
}

// ---- email addresses ----
const LC = String.raw`[\p{L}\p{N}._%+'!#$&*/=?^\x60{|}~¤-]`; // what an address may hold before the @ (RFC 5322 atext)
const LB = String.raw`[\p{L}\p{N}._%+'-]`;
const LABEL = String.raw`[\p{L}\p{N}_-]+`;
const OPEN = String.raw`[\[({<]`;
const CLOSE = String.raw`[\])}>]`;
const DOTWORD = String.raw`(?:dot|نقطة|دوت)`;
const SEP_WORD = String.raw`(?: ?${OPEN} ?(?:${DOTWORD}|\.) ?${CLOSE} ?| +${DOTWORD} +)`; // [dot] (dot) [.] and " dot "
const SEP_PLAIN = String.raw`(?:\.| \. | \.)`; // "x.y", "x . y", "x .y"; never "x. y", which is a full stop
const SEP_ANY = `(?:${SEP_WORD}|${SEP_PLAIN})`;
const AT_WORD = String.raw`(?:at|آت|ات)`;
const SPELLED_TLD = 'com|net|org|edu|gov|io|co|me|info|biz|us|uk|ca|de|fr|sa|ae|eg|kw|qa|bh|om|jo|lb|ly|sy|iq|ps|ye|sd|ma|dz|tn|tr|ir|in|app|dev';
const WORD_END = String.raw`(?![\p{L}\p{N}_])`;
const DOMAIN_LETTER = String.raw`(?=[\p{N}_-]*\p{L})`; // a domain's first label holds a letter, so "5.50" and "2 @ 5.50" are prices
const EMAIL_AT = new RegExp(
  `(?:"[^"]{1,64}"|${LC}+) *[,;:"']? *(?:@|${OPEN} ?@ ?${CLOSE}) *${DOMAIN_LETTER}${LABEL}(?:${SEP_ANY}${LABEL})*?${SEP_ANY}(\\p{L}{2,24})${WORD_END}`, 'gu');
const EMAIL_BRACKET_AT = new RegExp(
  `${LB}+ *${OPEN} ?${AT_WORD} ?${CLOSE} *${DOMAIN_LETTER}${LABEL}(?:${SEP_ANY}${LABEL})*?${SEP_ANY}\\p{L}{2,24}${WORD_END}`, 'giu');
const EMAIL_WORD_AT = new RegExp(
  `${LB}+ +${AT_WORD} +${DOMAIN_LETTER}${LABEL}(?:${SEP_ANY}${LABEL})*?${SEP_WORD}(?:${SPELLED_TLD})${WORD_END}`, 'giu');
const EMAIL_WORD_AT_TIGHT = new RegExp(
  `${LB}+ +(?:at|AT|At|آت|ات) +${DOMAIN_LETTER}[\\p{L}\\p{N}_-]+(?:\\.[\\p{L}\\p{N}_-]+)*\\.(?:${SPELLED_TLD})${WORD_END}`, 'gu');

/** "@ noon.Thanks" is a missing space after a full stop; only a spaced @ and a Capitalised ending are read that way. */
function notASentence(m: RegExpExecArray): boolean {
  const ending = m[1];
  return !(/@ /.test(m[0]) && /^\p{Lu}\p{Ll}+$/u.test(ending) && /[^.]\.\p{L}+$/u.test(m[0]));
}

// ---- shapes a number may have without being a phone number ----
const YEAR = String.raw`(?:19|20|21)\d\d`;
const MON = String.raw`(?:0?[1-9]|1[0-2])`;
const DAY = String.raw`(?:0?[1-9]|[12]\d|3[01])`;
const DS = String.raw`(?: ?[-/.] ?| )`;
const YMD = `${YEAR}${DS}${MON}${DS}${DAY}`;
// A two-digit year is read only with tight separators; "10 12 14 16" is not a date.
const DMY = `(?:${DAY}${DS}${MON}${DS}${YEAR}|${DAY}[-/.]${MON}[-/.]\\d\\d(?![-/.]?\\d))`;
const MDY = `${MON}${DS}${DAY}${DS}${YEAR}`;
const FULL_DATE = `(?:${YMD}|${DMY}|${MDY})`;
const DM_SLASH = `${DAY}[/.]${MON}`;
const RSEP = String.raw`(?: ?[-–/] ?| to | الى | إلى )`;
const AND = String.raw`(?:,? | و )`; // two dates, or two times, side by side
const TIME_HM = String.raw`(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?: ?(?:am|pm|a\.m\.|p\.m\.|ص|م)(?![\p{L}]))?`;
const TIME_AMPM = String.raw`(?:1[0-2]|0?[1-9]) ?(?:am|pm|a\.m\.|p\.m\.|ص|م|صباحا|مساء)(?![\p{L}])`;
const TIME_DOT = String.raw`(?:[01]?\d|2[0-3])\.[0-5]\d`;
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر|كانون الثاني|شباط|آذار|نيسان|أيار|حزيران|تموز|آب|أيلول|تشرين الأول|تشرين الثاني|كانون الأول)`;
const CLOCK = `(?:${TIME_HM}|${TIME_AMPM})`;
const AT_TIME = String.raw`(?:,? (?:at )?${CLOCK}(?: ?[-–] ?${CLOCK})?)?`;
const ISO_TIME = String.raw`(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d):?[0-5]\d)?)?`;
const ISO_PART = `(?:${YMD})${ISO_TIME}${AT_TIME}`;
const DATE_PART = `${FULL_DATE}(?:${RSEP}(?:${FULL_DATE}|${DM_SLASH}))?${AT_TIME}`;
const FRACTION = String.raw`(?:\d{1,2} )?(?:1/2|1/3|2/3|1/4|3/4|1/6|5/6|1/8|3/8|5/8|7/8)`;

const CURRENCY = 'USD|EUR|GBP|SAR|AED|EGP|KWD|QAR|BHD|OMR|JOD|SR'; // every currency symbol is folded to "$"
const CUR = String.raw`(?:US\$|\$|${CURRENCY})`;
const CURW = String.raw`(?:\$|(?:${CURRENCY}|ريال|درهم|دينار|جنيه|دولار|يورو|dollars?|riyals?|dirhams?|pounds?|euros?)(?![\p{L}]))`;
// A figure in a price: at most four digits, or grouped thousands, and never a leading zero.
const FIGURE = String.raw`(?:[1-9]\d{0,2}(?:[ ,]\d{3})+|[1-9]\d{0,3}|0)`;
const CENTS = String.raw`\.\d\d`;
const NOT_IN_NUMBER = String.raw`(?<!\d|\d[.,])`;
const NUMBER_ENDS = String.raw`(?!\d|[.,]\d)`;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const re = (source: string, flags = 'giu') => new RegExp(source, flags);
const digitCount = (text: string) => (text.match(/\d/g) ?? []).length;

/**
 * date: has a four-digit year or a month name. ref: an order reference, or a ZIP after a state code or the word ZIP.
 * small: a time, a day and month, a two-digit-year date or a fraction, which is worth eight digits at most.
 * price: one or two plausible price figures, whose cents are kept to compare them.
 */
type Shape = { kind: 'date' | 'ref' | 'small'; from: number; to: number } | { kind: 'price'; from: number; to: number; cents: string[] };
type Reading = { kind: 'date' | 'ref' | 'small' } | { kind: 'price'; cents: string[] } | null;

const HAS_YEAR = re(`(?<!\\d)${YEAR}(?!\\d)|${MONTH}`, 'iu');
const readRef = (): Reading => ({ kind: 'ref' });
function readDate(text: string): Reading {
  if (HAS_YEAR.test(text)) return { kind: 'date' };
  // Without a year in full it is only eight digits' worth, or ten when a clock time follows ("04/01/27 14:30").
  return digitCount(text) <= (/\d[-/.]\d\d,? /.test(text) && text.includes(':') ? 10 : 8) ? { kind: 'small' } : null;
}
/** People arrange to meet at 14:30 or 14:35, not at 14:37, so other minutes are not taken as a time next to more digits. */
const readTime = (text: string): Reading =>
  digitCount(text) <= 8 && [...text.matchAll(/[:.](\d\d)/g)].every((m) => Number(m[1]) % 5 === 0) ? { kind: 'small' } : null;
const readFraction = (text: string): Reading => (digitCount(text) <= 8 ? { kind: 'small' } : null);

const PRICE_CENTS = new Set(['00', '25', '50', '75', '95', '99']);
/** A figure is a price only if it looks like one: usual cents, round thousands, or a marked amount ending in zero. A range must rise. */
function readPrice(text: string): Reading {
  const marked = re(`${CUR}|${CURW}`, 'iu').test(text);
  const figures = text.match(/\d{1,3}(?:[ ,]\d{3})+(?:\.\d\d)?|\d+(?:\.\d\d)?/g) ?? [];
  const cents: string[] = [];
  for (const figure of figures) {
    const [written, part = ''] = figure.split('.');
    const whole = written.replace(/[ ,]/g, '');
    const plausible = part ? PRICE_CENTS.has(part) && whole.length <= 5
      : written !== whole && whole.endsWith('000') ? whole.length <= 8
        : marked && whole.endsWith('0') && whole.length <= 5;
    if (!plausible) return null;
    cents.push(part);
  }
  const value = (figure: string) => Number(figure.replace(/[ ,]/g, ''));
  if (figures.length === 2 && value(figures[0]) > value(figures[1])) return null;
  return figures.length ? { kind: 'price', cents } : null;
}

// Most specific first. A stretch one pattern has read is not offered to the next.
const SHAPES: [(text: string) => Reading, RegExp][] = [
  // ORD-2027-0042, #ORD-2027-0042, INV-2027-000123, ORD-20270042. A bare "#1042" is short enough to stay without a rule.
  [readRef, re(String.raw`(?<![\p{L}\d])#?[A-Z]{2,5}-(?:${YEAR}-\d{3,6}|${YEAR}\d{4})(?!\d)`, 'gu')],
  [readRef, re(String.raw`(?<=(?<![\p{L}])[A-Z]{2}\.?[ :]{1,2})\d{5}(?:-\d{4})?(?!\d)`, 'gu')],
  [readRef, re(String.raw`(?<=(?<![\p{L}])(?:zip(?: ?code)?|postal(?: ?code)?|post ?code|الرمز البريدي)[ :]{1,2})\d{5}(?:-\d{4})?(?!\d)`)],
  [readDate, re(`(?<!\\d|\\d ?[-/.] ?)${ISO_PART}(?:(?:${RSEP}|${AND})${ISO_PART}){0,3}(?!\\d)`)],
  [readDate, re(`(?<!\\d|\\d[-/.])${DM_SLASH}${RSEP}(?:${FULL_DATE}|${DM_SLASH})(?![-/.]?\\d)`)],
  [readDate, re(`(?<!\\d)${DATE_PART}(?:${AND}${DATE_PART}){0,3}(?!\\d)`)],
  [readDate, re(`(?<![\\p{L}\\d])${MONTH}\\.? ${DAY}(?:st|nd|rd|th)?(?: ?[-/] ?${DAY})?,? ${YEAR}${AT_TIME}(?![\\p{L}\\d])`)],
  [readDate, re(`(?<!\\d)${DAY}(?:st|nd|rd|th)? (?:of )?${MONTH}\\.?,? ${YEAR}${AT_TIME}(?![\\p{L}\\d])`)],
  [readTime, re(`(?<!\\d)${TIME_HM}(?:(?: ?[-–] ?|${AND})${TIME_HM})?(?!\\d)`)],
  [readTime, re(`(?<![\\d.])${TIME_DOT} ?[-–] ?${TIME_DOT}(?![\\d.])`)],
  [readFraction, re(`(?<![\\d/])${FRACTION}(?:(?: ?[-–] ?|[ ,]+)${FRACTION})*(?![\\d/])`)],
  [readPrice, re(`(?<![\\p{L}\\d])${CUR} ?${FIGURE}(?:${CENTS})?(?: ?[-–] ?(?:${CUR} ?)?${FIGURE}(?:${CENTS})?)?(?: ?${CURW})?${NUMBER_ENDS}`)],
  [readPrice, re(`${NOT_IN_NUMBER}${FIGURE}(?:${CENTS})?(?: ?[-–] ?${FIGURE}(?:${CENTS})?)? ?${CURW}`)],
  [readPrice, re(`${NOT_IN_NUMBER}${FIGURE}${CENTS}(?: ?[-–] ?${FIGURE}${CENTS})?${NUMBER_ENDS}`)],
  [readPrice, re(`${NOT_IN_NUMBER}[1-9]\\d?[ ,]\\d{3}[ ,]000${NUMBER_ENDS}`)],
];

function readShapes(folded: string, refs: ReadonlySet<string> | undefined): Shape[] {
  const shapes: Shape[] = [];
  let work = folded;
  const read = (pattern: RegExp, reader: (text: string) => Reading) => {
    const spans = find(pattern, work, (m) => {
      const reading = reader(m[0]);
      if (reading) shapes.push({ ...reading, from: m.index, to: m.index + m[0].length });
      return reading !== null;
    });
    work = blank(work, spans);
  };
  read(UUID_RE, (text) => (refs?.has(text.toLowerCase()) ? { kind: 'ref' } : null));
  for (const [reader, pattern] of SHAPES) read(pattern, reader);
  return shapes;
}

/**
 * The one rule for a run of seven digits or more: it is a phone number unless its shapes account for all of it.
 * - A date, a reference or a single price leaves room for two more digits ("2027-01-04 12 portions"); nothing else does.
 * - One small shape at most, with nothing loose beside it, and two price figures at most, written alike.
 * Known not to be airtight: two price figures, or a time read as part of the date before it, can still hold a phone number
 * in rare layouts. The seeded fuzz test shows one; see the handoff before changing this rule.
 * A "#" tag is never a shape: next to other digits its own digits count like any others.
 */
function accountedFor(s: string, [a, b]: Span, shapes: Shape[]): boolean {
  if (s[a - 1] === '+') return false; // an international number, however it reads
  const inside = shapes.filter((x) => x.from < b && x.to > a);
  let loose = 0;
  for (let i = a; i < b; i++) if (/\d/.test(s[i]) && !inside.some((x) => i >= x.from && i < x.to)) loose += 1;

  const small = inside.filter((x) => x.kind === 'small').length;
  const cents = inside.flatMap((x) => (x.kind === 'price' ? x.cents : []));
  const anchored = inside.some((x) => x.kind === 'date' || x.kind === 'ref');
  if (small > 1 || cents.length > 2) return false;
  if (cents.length === 2 && (small > 0 || (cents[0] !== cents[1] && !cents.every((c) => ['', '00', '50'].includes(c))))) return false;
  const room = small === 0 && cents.length < 2 && (anchored || cents.length === 1) ? 2 : 0;
  if (loose > room) return false;
  const priced = inside.reduce((n, x) => n + (x.kind === 'price' ? digitCount(s.slice(x.from, x.to)) : 0), 0);
  return loose === 0 || priced + loose <= 8;
}

// ---- links ----
const LINK_TLDS = 'com|net|org|edu|gov|io|co|uk|us|ca|de|fr|me|ly|sa|ae|eg|kw|qa|bh|om|jo|lb|sy|iq|ps|ye|sd|ma|dz|tn|tr|ir|app|dev|xyz|tv|info|biz|online|site|store|shop|link|page|cc|gg|gl|ru|cn';
// An ending counts only in lower case or all capitals, so a missing space after a full stop ("cake.Info") is not a link.
const LINK_TLD_CASES = `${LINK_TLDS}|${LINK_TLDS.toUpperCase()}`;
const LINK = new RegExp([
  String.raw`(?<![\p{L}\p{N}])\p{L}[\p{L}\p{N}+.-]{1,15}://`,
  String.raw`\b(?:javascript|vbscript|data):(?=\S)`,
  String.raw`(?<![\p{L}\p{N}])www\d?\.`,
  String.raw`(?<![:/\p{L}\p{N}])//[\p{L}\p{N}_-]+\.\p{L}`,
  String.raw`(?<![\p{L}\p{N}@._-])(?:youtu\.be|linktr\.ee|instagr\.am)(?![\p{L}\p{N}_-])`,
  String.raw`(?<![\p{L}\p{N}_])(?:[\p{L}\p{N}_](?:[\p{L}\p{N}_-]*[\p{L}\p{N}_])?\.)+(?:${LINK_TLD_CASES})(?![\p{L}\p{N}_-])`,
].join('|'), 'u');

export interface ScreenOptions {
  /** Order and inquiry ids that belong to this conversation. Only these UUIDs are kept as order references. */
  refs?: ReadonlySet<string>;
}
export interface Screened { text: string; masked: boolean; rejected: 'link_not_allowed' | 'invalid_text' | null }

export function screenMessage(input: string, options: ScreenOptions = {}): Screened {
  if (!isWellFormed(input)) return { text: '', masked: false, rejected: 'invalid_text' };
  const clean = input.replace(STRIP, '');
  const { s, from, to } = fold(clean);

  const emails = [
    ...find(EMAIL_AT, s, notASentence), ...find(EMAIL_BRACKET_AT, s), ...find(EMAIL_WORD_AT, s), ...find(EMAIL_WORD_AT_TIGHT, s),
  ];
  const withoutEmails = blank(s, emails);
  const shapes = readShapes(withoutEmails, options.refs);

  // A run is digits joined by up to four characters that are neither letters nor digits: spaces, dots, dashes, brackets,
  // slashes, commas, underscores, bullets, currency signs, "#", emoji. Seven digits make a phone number unless accounted for.
  const phones = find(/\d(?:[^\p{L}\p{N}]{0,4}\d)+/gu, withoutEmails, (m) =>
    digitCount(m[0]) >= 7 && !accountedFor(withoutEmails, [m.index, m.index + m[0].length], shapes))
    .map(([a, b]): Span => {
      let start = a;
      let end = b;
      while (start > 0 && (s[start - 1] === '+' || s[start - 1] === '(') && a - start < 2) start -= 1;
      if (s[end] === ')') end += 1;
      return [start, end];
    });

  let text = '';
  let at = 0;
  const hidden = merge([...emails, ...phones]);
  for (const [a, b] of hidden) { text += clean.slice(at, from[a]) + MARKER; at = to[b - 1]; }
  text = (text + clean.slice(at)).trim();
  return { text, masked: hidden.length > 0, rejected: LINK.test(withoutEmails) ? 'link_not_allowed' : null };
}

/** Free text from a person, ready to store: contact details hidden, external links and broken text refused. */
export function screenOrRefuse(input: string, options: ScreenOptions = {}): Screened {
  const screened = screenMessage(input, options);
  if (screened.rejected) throw err.invalid(screened.rejected);
  return screened;
}

// ---------------------------------------------------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------------------------------------------------

type Role = 'customer' | 'maker';
interface ThreadRow { id: string; inquiryId: string | null; sellerOrderId: string | null }
interface Party { role: Role; customerId: string; makerId: string; marketId: string; makerPersonId: string }

const wellFormed = (text: string) => isWellFormed(text);
export const sendBody = z.strictObject({
  clientMessageId: uuid,
  text: z.string().max(MESSAGE_MAX_CHARS).refine(wellFormed, { message: 'invalid_text' }),
  mediaIds: z.array(uuid).max(10).optional(),
});
const readQuery = z.strictObject({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  supportCaseId: uuid.optional(),
  purpose: z.string().trim().min(1).max(200).optional(),
});

/** What the idempotency receipt digests for a message: the masked text, never the original, so the table cannot be used to guess a number. */
export const messageDigest = (body: z.infer<typeof sendBody>) => ({
  clientMessageId: body.clientMessageId, text: screenMessage(body.text).text, mediaIds: body.mediaIds ?? [],
});

const threadColumns = `id, inquiry_id AS "inquiryId", seller_order_id AS "sellerOrderId"`;

/** Who may use a thread. Everyone else, and a maker before the order is released to them, sees "not found". */
async function inquiryParty(db: Queryable, personId: string, inquiryId: string): Promise<Party & { sellerOrderId: string | null }> {
  // Parties never change after creation, so this check needs no lock.
  const { rows: [row] } = await db.query<{ customerId: string; makerId: string; marketId: string; makerPersonId: string; sellerOrderId: string | null }>(
    `SELECT i.customer_id AS "customerId", i.maker_id AS "makerId", i.market_id AS "marketId", m.person_id AS "makerPersonId",
            i.seller_order_id AS "sellerOrderId"
     FROM inquiries i JOIN makers m ON m.id = i.maker_id WHERE i.id = $1`, [inquiryId]);
  if (!row) throw err.notFound('inquiry_not_found');
  const role = row.customerId === personId ? 'customer' : row.makerPersonId === personId ? 'maker' : null;
  if (!role) throw err.notFound('inquiry_not_found');
  return { ...row, role };
}

async function partyOf(db: Queryable, order: OrderRow, role: Role): Promise<Party> {
  const { rows: [m] } = await db.query<{ personId: string }>('SELECT person_id AS "personId" FROM makers WHERE id = $1', [order.makerId]);
  return { role, customerId: order.customerId, makerId: order.makerId, marketId: order.marketId, makerPersonId: m.personId };
}

async function orderParty(db: Queryable, order: OrderRow, actor: Actor): Promise<Party> {
  return partyOf(db, order, await resolveViewer(db, order, actor));
}

/** Reading opens when the order is released to the maker. Before that the customer's thread does not exist yet. */
function assertReadable(order: OrderRow) {
  if (order.status === 'held' || !order.responseDeadlineAt) throw err.conflict('thread_not_open');
}

/** Writing opens only when the order is confirmed, and closes when it ends. */
function assertWritable(order: OrderRow) {
  assertReadable(order);
  if (['maker_pending', 'accepted'].includes(order.status)) throw err.conflict('thread_not_open');
  if (order.status !== 'confirmed') throw err.conflict('thread_closed', { status: order.status });
}

async function convertedInquiry(db: Queryable, orderId: string): Promise<string | null> {
  const { rows: [i] } = await db.query<{ id: string }>('SELECT id FROM inquiries WHERE seller_order_id = $1', [orderId]);
  return i?.id ?? null;
}

type Link = { inquiryId: string | null; orderId: string | null };

/** The one thread of a conversation, found by either parent. */
async function findThread(db: Queryable, link: Link): Promise<ThreadRow | null> {
  const { rows } = await db.query<ThreadRow>(
    `SELECT ${threadColumns} FROM order_threads
     WHERE ($1::uuid IS NOT NULL AND inquiry_id = $1) OR ($2::uuid IS NOT NULL AND seller_order_id = $2)
     ORDER BY created_at, id`, [link.inquiryId, link.orderId]);
  // An inquiry thread and an order thread that were opened separately cannot be merged. Say so, rather than fail on a unique key.
  if (rows.length > 1) throw err.conflict('thread_split');
  return rows[0] ?? null;
}

async function orderThread(db: Queryable, orderId: string): Promise<ThreadRow | null> {
  return findThread(db, { inquiryId: await convertedInquiry(db, orderId), orderId });
}

/** Call only while holding the lock on the parent row, so two first senders cannot each create a thread. */
async function ensureThread(tx: Tx, p: Party, link: Link, actorId: string, now: Date): Promise<ThreadRow> {
  const found = await findThread(tx, link);
  if (!found) {
    const { rows } = await tx.query<ThreadRow>(
      `INSERT INTO order_threads (maker_id, market_id, customer_id, inquiry_id, seller_order_id, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${threadColumns}`,
      [p.makerId, p.marketId, p.customerId, link.inquiryId, link.orderId, actorId, now]);
    return rows[0];
  }
  // A thread reached through one parent gains the other's link, once.
  const inquiryId = found.inquiryId ?? link.inquiryId;
  const sellerOrderId = found.sellerOrderId ?? link.orderId;
  if (inquiryId !== found.inquiryId || sellerOrderId !== found.sellerOrderId) {
    await tx.query('UPDATE order_threads SET inquiry_id = $2, seller_order_id = $3 WHERE id = $1', [found.id, inquiryId, sellerOrderId]);
  }
  return { id: found.id, inquiryId, sellerOrderId };
}

interface MessageRow { id: string; senderId: string; body: string; mediaIds: string[]; masked: boolean; createdAt: Date; clientMessageId: string }
const messageColumns = `id, sender_id AS "senderId", body, media_ids AS "mediaIds", masked, created_at AS "createdAt", client_message_id AS "clientMessageId"`;

const receipt = (threadId: string, m: MessageRow) => ({
  messageId: m.id, threadId, masked: m.masked, warning: m.masked ? WARNING : null, createdAt: m.createdAt,
});

const preview = (text: string) => { const chars = [...text]; return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : text; };

/** Ids of this customer's orders with this maker, and of the conversation itself: the only UUIDs a message may cite unchanged. */
async function knownRefs(db: Queryable, p: Party, extra: (string | null)[]): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM seller_orders WHERE customer_id = $1 AND maker_id = $2 ORDER BY created_at DESC LIMIT 25', [p.customerId, p.makerId]);
  return new Set([...rows.map((r) => r.id), ...extra.filter((x): x is string => !!x)].map((x) => x.toLowerCase()));
}

interface Sending {
  ctx: TxContext;
  party: Party;
  body: z.infer<typeof sendBody>;
  subject: { orderId?: string; inquiryId?: string };
  refs: (string | null)[];
  /** The thread if it exists. The parent row is already locked. */
  existing: () => Promise<ThreadRow | null>;
  /** Raises the error that keeps a closed or unopened conversation from taking new messages. */
  gate: () => void;
  create: (now: Date) => Promise<ThreadRow>;
}

/** Appends one message under the lock the caller holds on the parent row. A retry by clientMessageId returns the first message, even after the gate closed. */
async function send(s: Sending): Promise<CommandResult> {
  const { ctx, party, body } = s;
  const { tx, actor } = ctx;
  const media = body.mediaIds ?? [];
  // Plan 07 owns private media storage. Until it publishes a check the sender can pass, nothing attached can be shown to be theirs.
  if (media.length) throw err.invalid('media_not_accessible');
  const screened = screenOrRefuse(body.text, { refs: await knownRefs(tx, party, s.refs) });
  if (!screened.text) throw err.invalid('message_empty');

  const found = await s.existing();
  if (found) {
    const { rows: [prior] } = await tx.query<MessageRow>(
      `SELECT ${messageColumns} FROM thread_messages WHERE sender_id = $1 AND thread_id = $2 AND client_message_id = $3`,
      [actor.personId, found.id, body.clientMessageId]);
    if (prior) {
      // The stored text is already masked, so a retry is the same message when it screens to the same text.
      if (prior.body !== screened.text || prior.mediaIds.length) throw err.conflict('client_message_id_reused');
      return ok(receipt(found.id, prior));
    }
  }
  s.gate();

  // The clock is read after the locks are held, so a reply that waited for the deadline job is stamped when it was recorded.
  const now = ctx.deps.clock.now();
  const thread = await s.create(now);
  const { rows: [m] } = await tx.query<MessageRow>(
    `INSERT INTO thread_messages (thread_id, market_id, sender_id, client_message_id, body, media_ids, masked, created_at)
     VALUES ($1, $2, $3, $4, $5, '{}', $6, $7) RETURNING ${messageColumns}`,
    [thread.id, party.marketId, actor.personId, body.clientMessageId, screened.text, screened.masked, now]);

  if (party.role === 'maker' && thread.inquiryId) {
    // The first maker message ends the wait. Later ones, and a reply that came after the deadline, change nothing.
    await tx.query('UPDATE inquiries SET first_reply_at = $2 WHERE id = $1 AND first_reply_at IS NULL', [thread.inquiryId, now]);
  }
  await notify(tx, {
    recipientId: party.role === 'customer' ? party.makerPersonId : party.customerId, eventKey: `message.received:${m.id}`, kind: 'message.received',
    payload: { threadId: thread.id, messageId: m.id, ...s.subject, preview: preview(screened.text) }, now,
  });
  return created(receipt(thread.id, m));
}

function view(rows: MessageRow[], party: Party, viewerId: string | null) {
  return rows.map((m) => {
    const fromCustomer = m.senderId === party.customerId;
    return {
      id: m.id, sender: fromCustomer ? 'customer' : 'maker', mine: viewerId !== null && m.senderId === viewerId,
      text: m.body, masked: m.masked, mediaIds: m.mediaIds, createdAt: m.createdAt,
    };
  });
}

async function readHistory(
  db: Queryable, thread: ThreadRow | null, party: Party, viewerId: string | null, q: z.infer<typeof readQuery>, now: Date,
) {
  if (!thread) return { threadId: null, messages: [], nextCursor: null, serverNow: now };
  const limit = q.limit ?? 50;
  let after: [string, string] | null = null;
  if (q.cursor) {
    const [at, id] = Buffer.from(q.cursor, 'base64url').toString('utf8').split('|');
    if (!at || !uuid.safeParse(id).success || Number.isNaN(Date.parse(at))) throw err.invalid('invalid_cursor');
    after = [at, id];
  }
  const { rows } = await db.query<MessageRow>(
    `SELECT ${messageColumns} FROM thread_messages WHERE thread_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) > ($2, $3::uuid))
     ORDER BY created_at, id LIMIT $4`, [thread.id, after?.[0] ?? null, after?.[1] ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > limit && last ? Buffer.from(`${last.createdAt.toISOString()}|${last.id}`).toString('base64url') : null;
  return { threadId: thread.id, messages: view(page, party, viewerId), nextCursor, serverNow: now };
}

/** A support person reads a thread only through a case on this same order, and every read is logged. */
async function supportRead(ctx: TxContext, order: OrderRow, q: z.infer<typeof readQuery>) {
  const { tx, actor, now } = ctx;
  const gone = () => err.notFound('order_not_found');
  if (!q.supportCaseId) throw gone();
  const { rows: [row] } = await tx.query<{ issue: Parameters<typeof viewRoles>[0] }>(
    'SELECT issue FROM support_cases WHERE id = $1 AND seller_order_id = $2', [q.supportCaseId, order.id]);
  if (!row) throw gone();
  const roles: readonly string[] = viewRoles(row.issue).filter((r) => r !== 'FIN');
  const grant = actor.grants.find((g) => roles.includes(g.role) && (!g.marketId || g.marketId === order.marketId));
  if (!grant) throw gone();
  if (!q.purpose) throw err.invalid('purpose_required');

  const thread = await orderThread(tx, order.id);
  const party = await partyOf(tx, order, 'customer');
  if (thread) {
    await tx.query(
      `INSERT INTO thread_support_reads (thread_id, market_id, actor_id, grant_id, support_case_id, purpose, read_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7)`, [thread.id, order.marketId, actor.personId, grant.id, q.supportCaseId, q.purpose, now]);
    await recordAudit(tx, {
      actorId: actor.personId, action: 'thread.support_read', subjectType: 'order_thread', subjectId: thread.id, marketId: order.marketId,
      after: { supportCaseId: q.supportCaseId, role: grant.role }, reason: q.purpose, at: now,
    });
  }
  return readHistory(tx, thread, party, null, q, now);
}

export function registerMessageRoutes(app: FastifyInstance, deps: AppDeps) {
  // ---- inquiry threads -----------------------------------------------------------------------------------------------
  app.get('/v1/inquiries/:inquiryId/messages', query(deps, async ({ tx, actor, now }, { params, query: raw }) => {
    const inquiryId = uuid.parse(params.inquiryId);
    const party = await inquiryParty(tx, actor.personId, inquiryId);
    return readHistory(tx, await findThread(tx, { inquiryId, orderId: party.sellerOrderId }), party, actor.personId, readQuery.parse(raw), now);
  }));

  app.post('/v1/inquiries/:inquiryId/messages', command(deps, 'inquiry.message', sendBody, async (ctx, { params, body }) => {
    const { tx, actor } = ctx;
    const inquiryId = uuid.parse(params.inquiryId);
    const party = await inquiryParty(tx, actor.personId, inquiryId);
    // Same order as the order route: the order first when the inquiry has become one, then the inquiry row.
    const order = party.sellerOrderId ? await lockOrder(tx, party.sellerOrderId) : null;
    const { rows: [locked] } = await tx.query<{ sellerOrderId: string | null }>(
      'SELECT seller_order_id AS "sellerOrderId" FROM inquiries WHERE id = $1 FOR UPDATE', [inquiryId]);
    // Converted between the read and the lock: the order lock was not taken, so ask the client to retry rather than risk a deadlock.
    if (locked.sellerOrderId !== party.sellerOrderId) throw err.conflict('inquiry_converted');
    const link = { inquiryId, orderId: locked.sellerOrderId };
    return send({
      ctx, party, body, subject: { inquiryId }, refs: [inquiryId, locked.sellerOrderId],
      // Once it has become an order, the order decides whether anyone can still write, on this route as on the other.
      existing: () => findThread(tx, link), gate: () => { if (order) assertWritable(order); },
      create: (now) => ensureThread(tx, party, link, actor.personId, now),
    });
  }, { digestBody: messageDigest }));

  // ---- order threads: confirmed ready and preorder purchases, with or without an inquiry --------------------------------
  app.get('/v1/orders/:orderId/messages', query(deps, async (ctx, { params, query: raw }) => {
    const { tx, actor, now } = ctx;
    const order = await getOrder(tx, uuid.parse(params.orderId));
    const q = readQuery.parse(raw);
    const isParty = order.customerId === actor.personId
      || await resolveViewer(tx, order, actor).then(() => true, () => false);
    if (!isParty) return supportRead(ctx, order, q);
    const party = await orderParty(tx, order, actor);
    assertReadable(order);
    return readHistory(tx, await orderThread(tx, order.id), party, actor.personId, q, now);
  }));

  app.post('/v1/orders/:orderId/messages', command(deps, 'order.message', sendBody, async (ctx, { params, body }) => {
    const { tx, actor } = ctx;
    const orderId = uuid.parse(params.orderId);
    const party = await orderParty(tx, await getOrder(tx, orderId), actor); // 404 for anyone but its customer and, once released, its maker
    // Lock order first, then the converted inquiry if any, then the thread: one thread per order whoever sends first.
    const order = await lockOrder(tx, orderId);
    const { rows: [inquiry] } = await tx.query<{ id: string }>('SELECT id FROM inquiries WHERE seller_order_id = $1 FOR UPDATE', [orderId]);
    const link = { inquiryId: inquiry?.id ?? null, orderId };
    return send({
      ctx, party, body, subject: { orderId }, refs: [orderId, inquiry?.id ?? null],
      existing: () => findThread(tx, link), gate: () => assertWritable(order),
      create: (now) => ensureThread(tx, party, link, actor.personId, now),
    });
  }, { digestBody: messageDigest }));
}
