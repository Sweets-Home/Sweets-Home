import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { withTx } from '../../src/db/pool';
import { handleInquiryReplyDeadline, INQUIRY_REPLY_WINDOW_MS } from '../../src/modules/orders/inquiries';
import { CONTACT_HIDDEN, screenMessage as screenAt, type ScreenOptions } from '../../src/modules/orders/messages';
import { digest } from '../../src/platform/idempotency';
import type { Job } from '../../src/platform/jobs';
import { jobHandlers } from '../../src/jobs/registry';
import { accept, api, checkoutOne, drain, getOrderAs, releaseToMaker, setupPayment, type ApiResponse, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;
const NOW = '2027-01-04T15:00:00.000Z';
// Which years count as a date depends on the clock, so every pure case runs at the same fixed moment.
const screenMessage = (text: string, options: Partial<ScreenOptions> = {}) => screenAt(text, { now: new Date(NOW), ...options });
const MARK = `[${CONTACT_HIDDEN}]`;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const inquiryBody = {
  makerId: C.makers.a, portions: 12, occasion: 'birthday', handoff: 'pickup', neededAt: '2027-01-20T15:00:00.000Z', notes: 'Chocolate, no nuts',
};

// ---------------------------------------------------------------------------------------------------------------------
// One table for every screening rule, so the "must hide" and "must keep" sides cannot drift apart. Each text runs in
// Western digits and again with every digit swapped for its Arabic-Indic and Persian form. Hiding a phone number wins over
// keeping text: where the two cannot be told apart by shape, the case is in HIDE and the handoff says so.
// ---------------------------------------------------------------------------------------------------------------------
const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN = '۰۱۲۳۴۵۶۷۸۹';
const swapDigits = (text: string, set: string) => text.replace(/[0-9]/g, (d) => set[Number(d)]);
const variants = (text: string, same = false) => (same ? [text] : [text, swapDigits(text, ARABIC_INDIC), swapDigits(text, PERSIAN)]);
const DIGITS_ANY = /[\p{Nd}]/gu;
const ORDER_ID = '8f14e45f-ceea-467f-a0e6-123456789012';

/** A phone number or email address that must not survive in any form. `rest` is what may remain besides the marker. */
const MUST_HIDE_PHONE = [
  // ordinary formats
  'call me 410-555-0123 tonight', '(410) 555-0123', '+1 (410) 555 0123', '410.555.0123', '4105550123', '+1 410 555 0123',
  '+966 55 123 4567', '055 123 4567', '+20 10 1234 5678', '(055)1234567', '555-0123', '2211 3344', 'call 14105550123.', '00966551234567',
  'WhatsApp: 0551234567', 'Tel: 410-555-0123', 'tel:+14105550123', 'phone:4105550123', 'مكالمة 0551234567', 'رقمي 055 123 4567 شكرا',
  // every separator the review listed, and more
  '410\n555\n0123', '410\t555\t0123', '410_555_0123', '410,555,0123', '410،555،0123', '410*555*0123', '410|555|0123', '410:555:0123',
  '410•555•0123', '410·555·0123', '410~555~0123', '410\\555\\0123', '410/555/0123', '410 - 555 - 0123', '410 – 555 – 0123', '410‑555‑0123',
  '410   555   0123', '[410] 555 0123', '（410）555 0123', '410／555／0123', '410＿555＿0123', '410\u2003555\u20030123', '410\u205f555\u205f0123',
  '410\u2028555\u20280123', '4 1 0 5 5 5 0 1 2 3', '4.1.0.5.5.5.0.1.2.3', '410😀555😀0123', '4️⃣1️⃣0️⃣5️⃣5️⃣5️⃣0️⃣1️⃣2️⃣3️⃣',
  // invisible and format characters between digits
  '41\u200b05\u200d55\u200e01\u200f23', '41\u061c05\u061c55\u061c01\u061c23', '41\u034f05\u034f55\u034f01\u034f23', '41\u180e055501\u180e23',
  '41\ufe0f055\ufe0f50\ufe0f123', '4\u03011\u03010\u03015\u03015\u03015\u03010\u03011\u03012\u03013',
  // other digit forms
  '０５５１２３４５６７', '𝟒𝟏𝟎𝟓𝟓𝟓𝟎𝟏𝟐𝟑', '④①⓪⑤⑤⑤⓪①②③', '४१०५५५०१२३', '⁴¹⁰⁵⁵⁵⁰¹²³', '05٥1۲34٥67',
  // dressed up to look safe
  '#4105550123', 'call #410-555-0123', '#0551234567', '# 4105550123', '#a4105550123', 'ORD-4105550123', 'ORD-410-555-0123',
  '05-05-2012 3456', '05-05-12 34567', '2005-05-05 1234', '2005-05-05 1234567', '0551-23-45 67', '4105-55-01 23',
  '$4105550123', '4105550123 SAR', '$4105550123.00', '41055501-0123-4567-8901-234567890123', '10-10-1000 555',
  'order 12345678', 'order #12345678', 'ZIP 4105550123', '20910-1234', '10 12 14 16 cupcakes', '350 000 / 12',
  'ref 1 410 555 0123', '555 1234 and also 555 4321',
  // pinned choices: these look exactly like a number, so they are hidden (see the handoff)
  '20-01-2027 1430', '10:30-11:30 2027', '12345 100 St', '20910 - 12 portions', '6 (12) 24 (48) 100', '1000 / 1500', '#410555 #0123',
  // two-digit groups behind the shape of a date, a time, a price, a tag or a ZIP
  '06.12.24.56.78', '06-12-24-56-78', '06/12/24 56 78', '06-12-05-10-11', '12.05.24.55.01', '4105.55 01 23', '05:55 01 23', '#410555 01 23',
  '2027-01-04 41 05 55', '$4105 55 01 23', '410.55 50 12 3', '05 05 2005 55 12', 'MD 41055 50 12 3', 'ORD-2027-0042 41 05', '55 512 345', '55,512,345', '2027-01-04 - 05-06-07-08', '01.02.03.04.05',
  // the second review: numbers written as a price, a decimal or a # tag
  'call $4105-550123', 'or 4 $105-5550123', '٠١، ٠١٢٣-٤٥٦٧ ريال', 'mine 12 #345678', 'local 123.45-67', '$4105-5501 $23', '12 3456.78',
  '1234.56 78', '#345678 12', '05.51-23.45 67', '12:34:56 78', '$5550123', 'SAR 5550123', '٥٥٥٫٠١ ٢٣', '#410555 12', '$4105.55 - 5012.34',
  '05:55 01:23', '12 500 000 45', '4105﷼550123', '4105 ₹550123', '410555 № 0123',
  // a # tag is not safe beside another digit group, even a real price (see the handoff)
  '#1042 1,250.00',
  // the third review: a ZIP and an order-like code each carried a whole number, and so did a date in a far-off year
  'AB 41055-5012 3', 'MD 41055-5012 23', 'zip 41055-5012 3', 'postal code 41055-5012 3', 'الرمز البريدي 41055-5012 3', 'AB 41055-5012\n3',
  'AB 41055\u200b-5012 3', 'AB 41055-5012 #3', 'KW 06512-3456', 'MD 20910-1234', 'ZIP 20910-1234', 'MD 20910 12 portions',
  'ORD-2027-651234 56', 'ORD-2105-550123', 'ORD-2027-651234', 'ORD-2027-0042', 'ORD-20270042', '#ORD-2027-0042', 'INV-2027-000123',
  'SAR 15 2 1991 750 €', '$2038/2/01/3310 SAR', '2105-55-01 23', '1985 5 5 12', '20/01/2025', '20/01/2030', '11/11/1446', 'ORD-2027-1-4/2745.95',
  // left hidden on purpose, for the founders
  '04-01-27, 14:30', '20/01 14:30', '#1042 #1043', '14:30, 15:30',
  // the strict count (chosen 22 December 2026): more than six digits besides a full date or a reference, whatever they look like
  '20/01 - 22/01', '20/01-22/01', '14:30-16:30', '14.30-16.30',
  '14.30 - 16.30', '$250.00 - 300.00', '250.00-300.00 USD', '$250.00-$300.00', '1200-1500 SAR', '1 250 000',
  '1,250,000', '٢٥٠٫٠٠ - ٣٠٠٫٠٠ ريال', '250.00, 12 portions', '1/2 1/3 1/4 1/8', '14:30, 16:00', '12 500 000',
  '14.30-16.30, 2027-01-04', '$25.50 12:00-14:00', '10 1/2 - 12 1/2 inch', '20/01/2027 14:30 - 16:30', '2027-01-20 14:30-16:30',
] as const;

const MUST_HIDE_EMAIL = [
  'mail a@example.com please', 'Jane.Doe+cakes@Example.co.uk', 'a @ example . com', 'a at example dot com', 'a [at] example [dot] com',
  'a(at)example(dot)com', 'أحمد@example.com', 'jane @example.com', 'jane@ example.com', 'jane  @example.com', 'jane\n@example.com',
  'jane\t@example.com', 'jane, @example.com', 'jane @\nexample.com', 'jane＠example．com', 'jane at example.com', 'jane AT example DOT com',
  'jane [at] example.com', 'jane(at) example (dot) com', 'jane {at} example {dot} com', 'jane <at> example <dot> com',
  'jane@example dot com', 'jane@example(dot)com', 'jane@example [.] com', 'jane[@]example.com', 'jane (@) example.com',
  'jane at  example dot  com', 'jane\u200b@example.com', 'jane\u061c@example.com', 'jane آت example نقطة com', 'jane ات example دوت com',
  'jane at example dot net', 'jane at example dot ly', 'jane at example dot sy', 'jane @ example . ly', 'jane@example。com',
  '"jane doe"@example.com', 'jane!@example.com', "o'neil@example.com", 'jane/@example.com', 'jane:@example.com', 'jane…@example.com',
  'jane@example.com.', 'jane@exаmple.com', 'jаne@example.com', 'mailto:jane@example.com', 'write to jane  @example.com',
] as const;

/** Safe text that must come back unchanged: dates, times, prices, quantities, ZIPs and references. */
const MUST_KEEP = [
  // dates and times
  'Pickup on 2027-01-04 at 14:30', 'Event 04/01/2027 or 4.1.2027', 'Dates 04-01-2027 - 06-01-2027', '2027-01-20', '20/01/2027', '1/20/2027',
  '20.1.27', '2027/1/20', '2027-01-20 14:30', '20 Jan 2027 2pm', 'Jan 20 2027 2pm',
  'Jan 20 2027 2:30 pm', 'Jan 20, 2027 14:30', 'January 20 2027 10 am', 'يناير 20 2027 5 مساء', '20 01 2027', '20 / 01 / 2027', '20 - 01 - 2027',
  '2027 - 01 - 20', '20/1-22/1', '20/01-22/01/2027', '20-22/01/2027', 'Dec 24/25 2026',
  '10-12 or 14-16', '2027-01-20/2027-01-22', '20/01/2027-22/01/2027', '5:30 pm',
  'Ready by 5:30 pm, 2027-01-04T14:30:00Z', '٤ فبراير ٢٠٢٧ و ١٢ قطعة', 'Pickup 2027-01-04 12 portions', '2027-01-20, 12 portions',
  // prices and quantities
  '$25.50 for 12 portions', '$1200', '$1,250.00', 'Price 1,250.00 SAR for x24 cupcakes',
  '100 - 150 people',
  'We need 2 3 4 boxes', '2 @ 5.50', '12 @ 4.99 each', '8 x 10 / 9 x 13',
  // ZIPs and addresses (addresses are not chat policy, but their numbers must not be mistaken)
  '20910', 'MD 20910', '10 Test Avenue, Example MD 20910', '1234 5th Street Apt 12',
  // two safe things side by side stay readable
  '20/01/2027 22/01/2027', '2027-01-20, 2027-01-22', '2027-01-20, 5:30 pm', '20/01/2027 14:30',
  'Total for 20/01/2027: $250.00', '2027-01-20, $250.00', '250 SAR, 20/01/2027',
  '$250 - $300', '2 1/2 1 1/2',
  'Jan 20 2027 2pm - 4pm',
  // references
  '#1042', 'order 1042', 'order 123456', 'See order #1042 and ORD-0042', 'ORD-0042', 'ZIP 20910', 'الرمز البريدي 20910',
  // full dates in the calendars Gulf users write
  '1448/07/15', '1448/07/15 هـ', '15/07/1448', '1405/10/30', 'Pickup 15/07/1448 at 14:30',
  // ordinary sentences that happen to contain "at", "dot", "info" or a full stop
  'arrive at noon. Me and mom', 'I am at home. info below', 'see you at 5. Info later', 'We are at the park dot', 'meet at the dot shop',
  'I will be at home . Me too', 'We met at Jane . us two', 'look at cake . Shop later', 'see at front . co-owner', 'at the kitchen.Online',
  'Ready at 5.Site is fine', 'cake.Info', 'I.e. at noon', 'Mr.Smith said ok', 'about 12.5kg of dough', 'version 2.0', 'e.g. nuts.',
  '@ 5pm', 'I am @ home. Info below', 'data: 12 portions', 'Event data: see above', 'file: none', 'profile: vanilla',
  // a word between the two halves keeps a range readable under the strict count
  '$250.00 to 300.00', '1200 to 1500 SAR', 'from 14:30 to 16:30', '٢٥٠٫٠٠ إلى ٣٠٠٫٠٠ ريال', '20/01 to 22/01', '2027-01-20 from 14:30 to 16:30',
] as const;

/** Safe text containing a real order id: kept only because the id is one of the conversation's own. */
const MUST_KEEP_WITH_ID = [`Order ${ORDER_ID} please`, `order #${ORDER_ID}`, `ref ${ORDER_ID.toUpperCase()}`] as const;

const MUST_REFUSE_LINK = [
  'https://example.com/menu', 'http://x.y/z', 'hxxp://example.org.sa', 'www.example.com', 'example.com/menu', 'example.com', 'example.sa', 'example.ae',
  'example.me', 'example.co', 'example.ly', 'example.co.uk', 'jane-cakes.shop', 'bit.ly/abc', 'wa.me/966551234567', 't.me/cake', 'telegram.me/jane',
  'm.me/jane', 'discord.gg/abc', 'instagram.com/jane', 'ｅｘａｍｐｌｅ.com', 'example。com', 'my_example.com', '//example.sa/x', 'متجر.com',
  'maps.app.goo.gl/x', 'thanks.me too', 'javascript:alert(1)', 'data:text/html;base64,AAAA', 'file:///etc/passwd',
] as const;

/** What the screening does not catch. They are listed so the limit is visible; changing one is a policy choice, not a bug fix. */
const KNOWN_LIMITS = [
  'four one zero five five five zero one two three', 'صفر خمسة خمسة واحد اثنين ثلاثة أربعة خمسة ستة سبعة', '410 five five five 0123',
  '41O-555-O123', '4l0-555-0l23', '410x555x0123', '410 and 555 and 0123', '410 - - 555 - - 0123',
  'jane at gmail', 'jane @ gmail', 'jane@gmail', 'jane_at_example_dot_com', 'jane at example com', 'jane (at) example · com',
  // a phone number part of which reads as a full date: the one exception the strict count leaves
  'SAR 15 2 2027 750 €', '$2027/2/01/3310 SAR', '2027-01-04 55', '1448/07/15 55',
  // a number written as a chain of full dates, to be read without the years. Accepted by Ahmed Salah on 22 December 2026,
  // awaiting Abdulrahman: do not change this without a founder
  '4/10/2027 5/5/2027 5/01/2027 23', '٤/١٠/٢٠٢٧ ٥/٥/٢٠٢٧ ٥/٠١/٢٠٢٧ ٢٣', '4/10/1448 5/5/1448 5/01/1448 23',
  '@jane_cakes', 'insta: jane_cakes', 'instagram dot com slash jane', 'instagram . com/jane', 'example.museum', 'موقع.السعودية',
] as const;

const MARKERS = new RegExp(MARK.replace(/[[\]/]/g, '\\$&'), 'g');
const noDigits = (text: string) => text.replace(MARKERS, '').replace(DIGITS_ANY, '');

/** How many characters marked "1" in `mine` survive in `out`, found by walking the visible parts of `out` through `text` in order. */
function visibleDigits(text: string, mine: string, out: string): number {
  // The screen drops zero-width spaces from what it stores, so drop them here too.
  const kept = text.split('').map((ch, i) => [ch, mine[i]] as const).filter(([ch]) => ch !== '\u200b');
  const source = kept.map(([ch]) => ch).join('');
  let count = 0;
  let from = 0;
  for (const part of out.split(MARK)) {
    const at = source.indexOf(part, from);
    if (at < 0) throw new Error(`cannot place ${JSON.stringify(part)} in ${JSON.stringify(text)}`);
    for (let i = at; i < at + part.length; i++) if (kept[i][1] === '1') count += 1;
    from = at + part.length;
  }
  return count;
}

describe('screening message text (pure)', () => {
  it.each(MUST_HIDE_PHONE.flatMap((t) => variants(t)))('hides the phone number in %j', (text) => {
    const out = screenMessage(text);
    expect(out.rejected).toBeNull();
    expect(out.masked).toBe(true);
    expect(out.text).toContain(MARK);
    // Nothing numeric is left, in any digit system, whatever the separators were.
    expect(out.text.replace(MARKERS, '').match(DIGITS_ANY) ?? []).toEqual([]);
  });

  it.each(MUST_HIDE_EMAIL)('hides the email address in %j', (text) => {
    const out = screenMessage(text);
    expect(out.rejected).toBeNull();
    expect(out.masked).toBe(true);
    expect(out.text).toContain(MARK);
    expect(out.text.replace(MARKERS, '')).not.toMatch(/@|example|jane|\bdot\b|نقطة|دوت/i);
  });

  it.each(MUST_KEEP.flatMap((t) => variants(t)))('keeps safe text %j', (text) => {
    const out = screenMessage(text);
    expect(out.rejected).toBeNull();
    expect(out.masked).toBe(false);
    expect(out.text).toBe(text);
  });

  it.each(MUST_KEEP_WITH_ID)('keeps the conversation\'s own order id in %j', (text) => {
    const out = screenMessage(text, { refs: new Set([ORDER_ID]) });
    expect([out.masked, out.text]).toEqual([false, text]);
  });

  it('hides a UUID-shaped string that is not one of the conversation\'s ids, so a number cannot hide inside one', () => {
    const out = screenMessage('order 41055501-0123-4567-8901-234567890123', { refs: new Set([ORDER_ID]) });
    expect(out.masked).toBe(true);
    expect(noDigits(out.text)).not.toMatch(/\d/);
  });

  it.each(MUST_REFUSE_LINK)('refuses the external link %j', (text) => {
    expect(screenMessage(`see ${text} now`).rejected).toBe('link_not_allowed');
  });

  it.each(KNOWN_LIMITS)('does not catch %j (a documented limit)', (text) => {
    const out = screenMessage(text);
    expect([out.masked, out.rejected]).toEqual([false, null]);
  });

  it('hides only the contact when a safe date sits next to it, in both orders', () => {
    const a = screenMessage('Pickup 2027-01-04, call 410-555-0123 or a@example.com');
    expect(a.text).toBe(`Pickup 2027-01-04, call ${MARK} or ${MARK}`);
    const b = screenMessage('Call ٠٥٥ ١٢٣ ٤٥٦٧ on ٢٠٢٧-٠١-٠٤ or ٠٤/٠١/٢٠٢٧');
    expect(b.text).toBe(`Call ${MARK} on ٢٠٢٧-٠١-٠٤ or ٠٤/٠١/٢٠٢٧`);
  });

  it('keeps the date of a machine timestamp and hides its milliseconds, which are more than six digits', () => {
    expect(screenMessage('2027-01-20T14:30:00Z').text).toBe('2027-01-20T14:30:00Z');
    expect(screenMessage('2027-01-20T14:30:00.000Z').text).toBe(`2027-01-20T${MARK}Z`);
  });

  it('takes the years it accepts from the clock', () => {
    const at = (iso: string, text: string) => screenAt(text, { now: new Date(iso) }).masked;
    expect(['2025-12-31', '2026-01-01', '2029-12-31', '2030-01-01'].map((d) => at('2027-06-01T00:00:00Z', d))).toEqual([true, false, false, true]);
    expect(at('2030-06-01T00:00:00Z', '2032-01-01')).toBe(false);
    expect(at('2030-06-01T00:00:00Z', '2027-01-04')).toBe(true);
  });

  it('leaves surrounding brackets with the contact, not stray', () => {
    expect(screenMessage('(410) 555-0123').text).toBe(MARK);
    expect(screenMessage('+1 410 555 0123').text).toBe(MARK);
  });

  it('removes control codes and bidi overrides before anything is stored, and keeps joiners that Persian and emoji need', () => {
    expect(screenMessage('hel\u200blo\u0000 wor\u202eld').text).toBe('hello world');
    expect(screenMessage('می\u200cخواهم').text).toBe('می\u200cخواهم');
  });

  it('treats an ill-formed string as invalid rather than failing later in the database', () => {
    expect(screenMessage('bad \ud800 x').rejected).toBe('invalid_text');
  });

  // Seeded, so a failure is reproducible. Every digit in a generated text belongs to one synthetic phone number, so whatever
  // is left outside the marker is that number showing through. Fewer than seven digits may remain, whatever the separators.
  it.each([1, 2, 3, 4, 5])('leaves fewer than seven digits of a 10 or 11 digit number visible (fuzz, seed %i)', (seed) => {
    let state = seed * 0x9e3779b9;
    const random = () => { // mulberry32
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
    const separators = ['', ' ', '  ', '-', ' - ', '.', ' . ', '/', ':', ', ', '،', '#', ' #', '$', ' $', '-$', '€', '£', '﷼', ' ﷼', '(', ') ', ' (', '\n', '_', '*', '|',
      '\u200b', '\u061c', '٫', '.00 ', '.50-', ' 😀 '];
    const prefixes = ['', '', '', '#', '$', '€', '+', 'SAR ', '﷼ '];
    const suffixes = ['', '', '', ' SAR', ' ريال', '.00', '$', ' €'];
    const numeralSets = ['', ARABIC_INDIC, PERSIAN];
    const leaks: string[] = [];
    for (let i = 0; i < 6000; i++) {
      const length = random() < 0.5 ? 10 : 11;
      let number = '';
      for (let d = 0; d < length; d++) number += pick([...'0123456789', '0', '5']);
      // `mine` marks the characters that belong to the number, so digits the generator adds (".00") are never counted.
      let text = '';
      let mine = '';
      const add = (part: string, fromNumber = false) => { text += part; mine += (fromNumber ? '1' : '0').repeat(part.length); };
      add(pick(prefixes));
      const set = pick(numeralSets);
      // Half the time one separator throughout, the way people type; otherwise a new one at every break.
      const fixed = random() < 0.5 ? pick(separators) : null;
      for (let at = 0; at < number.length;) {
        const size = pick([1, 2, 2, 3, 3, 4, 4, 5, 6, 7]);
        const piece = number.slice(at, at + size);
        at += size;
        add(set && random() < 0.8 ? swapDigits(piece, set) : piece, true);
        if (at < number.length) add(fixed ?? pick(separators));
      }
      add(pick(suffixes));
      const out = screenMessage(text);
      if (out.rejected) continue; // refused outright: nothing reaches anyone
      if (visibleDigits(text, mine, out.text) >= 7 && leaks.length < 15) leaks.push(`${JSON.stringify(text)} => ${JSON.stringify(out.text)}`);
    }
    expect(leaks).toEqual([]);
  });

  // The same promise for numbers dressed as something exempt: a ZIP, an order code or a date around, or instead of, part of them.
  // Numbers that contain a year near the clock are left out: reading as a full date is the documented exception.
  it.each([1, 2, 3, 4, 5])('hides 8, 10 and 11 digit numbers dressed as a ZIP, an order code or a date (fuzz, seed %i)', (seed) => {
    let state = seed * 0x9e3779b9;
    const random = () => { // mulberry32
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)];
    const labels = ['', 'MD ', 'AB ', 'KW ', 'KW: ', 'zip ', 'ZIP: ', 'postal code ', 'الرمز البريدي ', 'ORD-', '#ORD-', 'INV-', 'ORD-2027-', 'INV-2028-', 'ORD-2027'];
    const dates = ['', '', '2027-01-04 ', '04/01/2027, ', 'Jan 4 2027 ', '1448/07/15 ', '2027-01-04T14:30 ', '14:30 ', '$25.50 '];
    const tails = ['', '', ' 2027-01-04', ', 04/01/2027', ' 4 Jan 2027', ' هـ', ' 14:30', ' MD 20910', ' ORD-0042', ' SAR', '.00'];
    // How a ZIP+4, a code with a serial, and a date are cut, with whatever is left at the end.
    const cuts = [[5, 4], [5, 3, 1], [4, 6], [4, 4], [4, 2, 2], [2, 2, 4], [1, 1, 4], [4, 1, 1], [5, 2, 2], [6, 2], [3, 3, 4]];
    const joins = ['-', ' ', '/', '.', ' - ', '-\u200b', '\n', ' #', '', ', '];
    const nearYear = /202[6-9]|14(?:4[7-9]|50)|140[4-7]/;
    const leaks: string[] = [];
    for (let i = 0; i < 6000; i++) {
      const length = pick([8, 10, 11]);
      let number = '';
      do {
        number = pick(['', '', '20', '21', '19', '14', '05', '6', '3']);
        while (number.length < length) number += Math.floor(random() * 10);
      } while (nearYear.test(number));
      let text = '';
      let mine = '';
      const add = (part: string, fromNumber = false) => { text += part; mine += (fromNumber ? '1' : '0').repeat(part.length); };
      const set = pick(['', '', ARABIC_INDIC, PERSIAN]);
      add(pick(dates));
      add(pick(labels));
      const sizes = [...pick(cuts)];
      for (let at = 0; at < number.length;) {
        const piece = number.slice(at, at + (sizes.shift() ?? pick([1, 2, 3])));
        at += piece.length;
        add(set ? swapDigits(piece, set) : piece, true);
        if (at < number.length) add(pick(joins));
      }
      add(pick(tails));
      const out = screenMessage(text);
      if (out.rejected) continue;
      if (visibleDigits(text, mine, out.text) >= 7 && leaks.length < 15) leaks.push(`${JSON.stringify(text)} => ${JSON.stringify(out.text)}`);
    }
    expect(leaks).toEqual([]);
  });

  it('stays fast on adversarial input', () => {
    const inputs = ['a at '.repeat(400), 'a.'.repeat(1000), '1 '.repeat(1000), ' ('.repeat(1000), 'a@'.repeat(1000), `a at ${'b dot '.repeat(330)}`,
      'a'.repeat(2000), 'a-'.repeat(1000), '1-'.repeat(1000), '12/'.repeat(660), '$1,'.repeat(600), 'a [at] '.repeat(280), '١٢ '.repeat(660)];
    for (const input of inputs) {
      const started = performance.now();
      screenMessage(input);
      expect(performance.now() - started, `slow on ${input.slice(0, 12)}…`).toBeLessThan(1500);
    }
  });
});

// Only remove a top-level ID after matching it to the corresponding database row.
// An identical string in message text, previews or an unexpected field must still be scanned.
function withoutKnownIds(body: Record<string, unknown>, ids: Record<string, string>) {
  const rest = { ...body };
  for (const [field, id] of Object.entries(ids)) {
    expect(rest[field]).toBe(id);
    delete rest[field];
  }
  return rest;
}

it('distinguishes 410 and 555 in verified metadata from contact text anywhere else', () => {
  const ids = {
    inquiryId: '41000000-0000-4000-8000-000000000001',
    threadId: '00000000-0555-4000-8000-000000000002',
    messageId: '00000000-0000-4000-8000-000000000555',
  };
  const payload = { ...ids, preview: MARK };
  expect(JSON.stringify(withoutKnownIds(payload, ids))).not.toMatch(/410|555/);
  const lookalike = '41055501-0123-4567-8901-234567890123';
  expect(() => withoutKnownIds({ ...payload, messageId: lookalike }, ids)).toThrow();
  const extra = { preview: lookalike, text: ids.messageId, nested: { messageId: ids.messageId }, otherId: lookalike };
  expect(withoutKnownIds({ ...payload, ...extra }, ids)).toStrictEqual(extra);
});

describe('P03-04 inquiries and masked conversation', () => {
  let sb: Sandbox;
  const rows = async <T = any>(sql: string, params: unknown[] = []) => (await sb.deps.pool.query(sql, params)).rows as T[];
  const count = async (table: string, where = 'true', params: unknown[] = []) =>
    Number((await rows(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params))[0].n);

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: NOW }));
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
  });
  afterEach(async () => { await sb?.app.close(); });


  /** The order id from a checkout. Under load the checkout may still be processing; finish it with the worker and look the order up. */
  async function orderIdOf(placed: ApiResponse, buyer: string): Promise<string> {
    let id: string | undefined = placed.body?.orders?.[0]?.sellerOrderId;
    if (!id) {
      await drain(sb);
      id = (await rows(`SELECT id FROM seller_orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1`, [buyer]))[0]?.id;
    }
    if (!id) throw new Error('the fixture checkout did not create an order');
    return id;
  }
  const confirmedOrder = async (buyer: string, item: { makerId: string; makerPersonId: string; listingVersionId: string; expectedTotalMinor: number }): Promise<string> => {
    const orderId = await orderIdOf(await checkoutOne(sb, buyer, item), buyer);
    await releaseToMaker(sb);
    if ((await accept(sb, item.makerPersonId, orderId)).status !== 202) throw new Error('the fixture order was not accepted');
    await drain(sb);
    if ((await getOrderAs(sb, buyer, orderId)).body?.status !== 'confirmed') throw new Error('the fixture order was not confirmed');
    return orderId;
  };

  const inquire = (who: string | null = P.buyer1, over: Record<string, unknown> = {}, key?: string) =>
    api(sb, who, 'POST', '/v1/inquiries', { ...inquiryBody, ...over }, { idempotencyKey: key });
  // Each send happens one fake second after the last, so history order never depends on a tie in created_at.
  const say = (path: string, who: string | null, text: string, clientMessageId: string = randomUUID(), over: Record<string, unknown> = {}, key?: string) => {
    sb.clock.advance(1000);
    return api(sb, who, 'POST', `${path}/messages`, { clientMessageId, text, ...over }, { idempotencyKey: key });
  };
  const history = (path: string, who: string | null, query = '') => api(sb, who, 'GET', `${path}/messages${query}`);
  const newInquiry = async () => (await inquire()).body.id as string;
  const messageIds = (inquiryId: string) => rows<{ inquiryId: string; threadId: string; messageId: string }>(
    `SELECT t.inquiry_id AS "inquiryId", t.id AS "threadId", m.id AS "messageId"
     FROM order_threads t JOIN thread_messages m ON m.thread_id = t.id
     WHERE t.inquiry_id = $1 ORDER BY m.created_at, m.id`, [inquiryId]);
  const inquiryPath = (id: string) => `/v1/inquiries/${id}`;
  const orderPath = (id: string) => `/v1/orders/${id}`;

  /** Row-lock waiters queue behind each other, so count every backend waiting on a lock rather than those blocked by the holder. */
  async function waitForBlocked(waiting: number) {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const [r] = await rows(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (r.n >= waiting) return;
      await delay(10);
    }
    throw new Error(`expected ${waiting} transaction(s) waiting on the inquiry row`);
  }

  /** Holds one row on a third connection, starts each action in turn once the one before is waiting on it, then lets them go. */
  async function raceBehindLock(lockSql: string, params: unknown[], actions: (() => Promise<unknown>)[]): Promise<any[]> {
    const holder = await sb.deps.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(lockSql, params);
      const running: Promise<unknown>[] = [];
      for (const [i, action] of actions.entries()) {
        running.push(action());
        await waitForBlocked(i + 1);
      }
      await holder.query('COMMIT');
      return await Promise.all(running);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined); // a failed wait must not leave the row locked for the next test
      holder.release();
    }
  }
  const raceBehindInquiryLock = (id: string, actions: (() => Promise<unknown>)[]) =>
    raceBehindLock('SELECT 1 FROM inquiries WHERE id = $1 FOR UPDATE', [id], actions);
  const raceBehindOrderLock = (id: string, actions: (() => Promise<unknown>)[]) =>
    raceBehindLock('SELECT 1 FROM seller_orders WHERE id = $1 FOR UPDATE', [id], actions);

  const deadlineJob = (inquiryId: string): Job => ({
    id: randomUUID(), kind: 'inquiry.reply_deadline', operationKey: `inquiry.reply_deadline:${inquiryId}`,
    payload: { inquiryId }, attempts: 1, maxAttempts: 8, dueAt: new Date(sb.clock.now()),
  });
  const runDeadline = (inquiryId: string) => handleInquiryReplyDeadline(deadlineJob(inquiryId), sb.deps as never, {
    assertLease: async () => undefined, withLease: (write) => withTx(sb.deps.pool, write),
  });

  describe('an inquiry', () => {
    it('holds no stock and no slot capacity, and queues the 12-hour reply check', async () => {
      await withTx(sb.deps.pool, (tx) => tx.query(
        `INSERT INTO capacity_slots (maker_id, market_id, resource, starts_at, ends_at, limit_units, created_at, updated_at)
         VALUES ($1, $2, 'oven', $3, $4, 5, $5, $5)`,
        [C.makers.a, M.pilot, '2027-01-20T10:00:00Z', '2027-01-20T18:00:00Z', NOW],
      ));
      const before = {
        stock: await rows('SELECT listing_id, on_hand, held FROM stock_items ORDER BY listing_id'),
        slots: await rows('SELECT id, held, committed, version FROM capacity_slots'),
        reservations: await count('reservations'), slotHolds: await count('slot_holds'), orders: await count('seller_orders'),
      };

      const res = await inquire();
      expect(res.status).toBe(201);
      expect(res.body.held).toBe(0);
      expect(res.body).toMatchObject({ makerId: C.makers.a, portions: 12, occasion: 'birthday', handoff: 'pickup', firstReplyAt: null, orderId: null });

      expect({
        stock: await rows('SELECT listing_id, on_hand, held FROM stock_items ORDER BY listing_id'),
        slots: await rows('SELECT id, held, committed, version FROM capacity_slots'),
        reservations: await count('reservations'), slotHolds: await count('slot_holds'), orders: await count('seller_orders'),
      }).toEqual(before);

      const [stored] = await rows('SELECT * FROM inquiries WHERE id = $1', [res.body.id]);
      expect(stored.customer_id).toBe(P.buyer1);
      expect(stored.reply_due_at.toISOString()).toBe(new Date(Date.parse(NOW) + INQUIRY_REPLY_WINDOW_MS).toISOString());
      expect(INQUIRY_REPLY_WINDOW_MS).toBe(12 * 3_600_000);
      expect(stored.first_reply_at).toBeNull();
      const jobs = await rows(`SELECT kind, due_at, payload FROM jobs WHERE operation_key = $1`, [`inquiry.reply_deadline:${res.body.id}`]);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].due_at.toISOString()).toBe(stored.reply_due_at.toISOString());
      expect(jobs[0].payload).toEqual({ inquiryId: res.body.id });
    });

    it('is created once for one idempotency key, and the maker is told by id only', async () => {
      const key = randomUUID();
      const first = await inquire(P.buyer1, {}, key);
      const again = await inquire(P.buyer1, {}, key);
      expect(again.body.id).toBe(first.body.id);
      expect(await count('inquiries')).toBe(1);
      const note = await rows(`SELECT kind, payload FROM notifications WHERE recipient_id = $1`, [P.makerA]);
      expect(note).toEqual([{ kind: 'inquiry.received', payload: { inquiryId: first.body.id } }]);
    });

    it('refuses what it should', async () => {
      expect((await inquire(null)).status).toBe(401);
      expect((await inquire(P.buyer1, { makerId: randomUUID() })).status).toBe(404);
      expect((await inquire(P.makerA)).status).toBe(422); // a maker cannot inquire with their own kitchen
      expect((await inquire(P.buyer1, { portions: 0 })).status).toBe(422);
      expect((await inquire(P.buyer1, { neededAt: '2027-01-01T00:00:00.000Z' })).status).toBe(422); // already past
      // Addresses live in fulfillment fields, never in an inquiry.
      expect((await inquire(P.buyer1, { deliveryAddress: { line1: '10 Test Avenue', postalCode: '20910' } })).status).toBe(422);
      expect((await inquire(P.buyer1, { address: '10 Test Avenue' })).status).toBe(422);
      // Plan 07 owns private media. Until a media boundary exists no attachment can be proven accessible.
      const media = await inquire(P.buyer1, { referenceMedia: [randomUUID()] });
      expect(media.status).toBe(422);
      expect(media.body.error.code).toBe('media_not_accessible');
      expect((await inquire(P.buyer1, { notes: 'see https://example.com/cake' })).body.error.code).toBe('link_not_allowed');
      expect(await count('inquiries')).toBe(0);
    });

    it('hides contact details typed into its free-text fields before storing them', async () => {
      const res = await inquire(P.buyer1, { notes: 'ring 410-555-0123', design: 'a@example.com', occasion: 'wedding' });
      expect(res.status).toBe(201);
      const [stored] = await rows('SELECT id, notes, design, occasion FROM inquiries WHERE id = $1', [res.body.id]);
      expect(stored.notes).toBe(`ring ${MARK}`);
      expect(stored.design).toBe(MARK);
      expect(stored.occasion).toBe('wedding');
      expect(JSON.stringify(withoutKnownIds(res.body, { id: stored.id }))).not.toMatch(/410|example/);
    });

    it('is visible only to its customer and its maker', async () => {
      const id = await newInquiry();
      expect((await api(sb, P.buyer1, 'GET', inquiryPath(id))).body).toMatchObject({ id, role: 'customer', held: 0 });
      expect((await api(sb, P.makerA, 'GET', inquiryPath(id))).body).toMatchObject({ id, role: 'maker' });
      const unknown = await api(sb, P.buyer2, 'GET', inquiryPath(randomUUID()));
      for (const stranger of [P.buyer2, P.makerB, P.support]) {
        const res = await api(sb, stranger, 'GET', inquiryPath(id));
        expect(res.status).toBe(404);
        expect(res.body).toEqual(unknown.body); // no difference between "not yours" and "not there"
      }
    });
  });

  describe('messages', () => {
    it('are exchanged by the two parties only, and a stranger gets a non-disclosing 404', async () => {
      const id = await newInquiry();
      const path = inquiryPath(id);
      const sent = await say(path, P.buyer1, 'Can you do a chocolate cake for 12?');
      expect(sent.status).toBe(201);
      expect(sent.body).toMatchObject({ masked: false, warning: null });
      expect(sent.body.messageId).toEqual(expect.any(String));
      expect((await say(path, P.makerA, 'Yes, 2027-01-20 works.')).status).toBe(201);

      const customerView = (await history(path, P.buyer1)).body;
      expect(customerView.messages.map((m: any) => [m.sender, m.mine, m.text])).toEqual([
        ['customer', true, 'Can you do a chocolate cake for 12?'], ['maker', false, 'Yes, 2027-01-20 works.'],
      ]);
      const makerView = (await history(path, P.makerA)).body;
      expect(makerView.messages.map((m: any) => m.mine)).toEqual([false, true]);
      expect(JSON.stringify(makerView)).not.toContain(P.buyer1); // no person ids on the wire

      const missing = await history(inquiryPath(randomUUID()), P.buyer2);
      for (const stranger of [P.buyer2, P.makerB, P.support]) {
        const read = await history(path, stranger);
        expect([read.status, read.body]).toEqual([404, missing.body]);
        const write = await say(path, stranger, 'hello');
        expect(write.status).toBe(404);
      }
      expect(await count('thread_messages')).toBe(2);
      expect(await count('order_threads')).toBe(1);
    });

    it('replay after a lost response returns the original; a changed body under the same id conflicts', async () => {
      const path = inquiryPath(await newInquiry());
      const clientMessageId = randomUUID();
      const first = await say(path, P.buyer1, 'Is Thursday fine?', clientMessageId);
      expect(first.status).toBe(201);

      // The response was lost and the client retries with a new transport key.
      const replay = await say(path, P.buyer1, 'Is Thursday fine?', clientMessageId);
      expect(replay.status).toBe(200);
      expect(replay.body.messageId).toBe(first.body.messageId);
      // Same transport key and payload replays the saved receipt.
      const key = randomUUID();
      const a = await say(path, P.buyer1, 'Second', randomUUID(), {}, key);
      const clientId = (await rows(`SELECT client_message_id FROM thread_messages WHERE id = $1`, [a.body.messageId]))[0].client_message_id;
      const b = await say(path, P.buyer1, 'Second', clientId, {}, randomUUID());
      expect(b.body.messageId).toBe(a.body.messageId);

      const changed = await say(path, P.buyer1, 'Is Friday fine?', clientMessageId);
      expect(changed.status).toBe(409);
      expect(changed.body.error.code).toBe('client_message_id_reused');
      expect(await count('thread_messages')).toBe(2);

      // The same id from the other party is a different message.
      expect((await say(path, P.makerA, 'Thursday is fine', clientMessageId)).status).toBe(201);
      expect(await count('thread_messages')).toBe(3);
    });

    it('stores one message when the same send arrives twice at once', async () => {
      const path = inquiryPath(await newInquiry());
      const clientMessageId = randomUUID();
      const results = await Promise.all([1, 2, 3].map(() => say(path, P.buyer1, 'Same message', clientMessageId)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 201]);
      expect(new Set(results.map((r) => r.body.messageId)).size).toBe(1);
      expect(await count('thread_messages')).toBe(1);
      expect(await count('order_threads')).toBe(1);
    });

    it('hide contact details before storage, previews and notifications, and warn only the sender', async () => {
      const inquiryId = await newInquiry();
      const path = inquiryPath(inquiryId);
      const sent = await say(path, P.buyer1, 'Pickup 2027-01-20 14:30, order #1042. Call ٠٥٥ ١٢٣ ٤٥٦٧ or a at example dot com');
      expect(sent.status).toBe(201);
      expect(sent.body.masked).toBe(true);
      expect(sent.body.warning).toEqual({
        code: 'contact_hidden', messageKey: 'messages.contact_hidden', text: { en: 'Contact hidden', ar: 'تم إخفاء بيانات التواصل' },
      });

      const expected = `Pickup 2027-01-20 14:30, order #1042. Call ${MARK} or ${MARK}`;
      const [stored] = await rows('SELECT body, masked FROM thread_messages WHERE id = $1', [sent.body.messageId]);
      expect(stored).toEqual({ body: expected, masked: true });
      for (const who of [P.buyer1, P.makerA]) {
        const [m] = (await history(path, who)).body.messages;
        expect([m.text, m.masked]).toEqual([expected, true]);
        expect(m.warning).toBeUndefined(); // the recipient is not warned about the sender's mistake
      }
      const [note] = await rows(`SELECT kind, payload FROM notifications WHERE recipient_id = $1 AND kind = 'message.received'`, [P.makerA]);
      expect(note.payload.preview).toContain('Contact hidden');
      const [ids] = await messageIds(inquiryId);
      expect(JSON.stringify(withoutKnownIds(note.payload, ids))).not.toMatch(/555|٠٥٥|example/);

      // Nowhere in the database is the original kept.
      const everywhere = JSON.stringify([
        await rows('SELECT * FROM thread_messages'), await rows('SELECT * FROM notifications'),
        await rows('SELECT response FROM commands'), await rows('SELECT * FROM audit_events'), await rows('SELECT * FROM outbox'),
      ]);
      expect(everywhere).not.toMatch(/٠٥٥ ١٢٣|a at example|example dot com/);
    });

    it('refuses external links and attachments it cannot prove accessible, storing nothing', async () => {
      const path = inquiryPath(await newInquiry());
      const link = await say(path, P.buyer1, 'order here https://example.com/shop');
      expect([link.status, link.body.error.code]).toEqual([422, 'link_not_allowed']);
      const media = await say(path, P.buyer1, 'photo attached', randomUUID(), { mediaIds: [randomUUID()] });
      expect([media.status, media.body.error.code]).toEqual([422, 'media_not_accessible']);
      expect((await say(path, P.buyer1, '   ')).status).toBe(422);
      expect((await say(path, P.buyer1, 'x'.repeat(2001))).status).toBe(422);
      expect((await say(path, P.buyer1, 'hi', randomUUID(), { sender: P.makerA })).status).toBe(422);
      expect(await count('thread_messages')).toBe(0);
      expect(await count('notifications', `kind = 'message.received'`)).toBe(0);
    });

    it('keep addresses in fulfillment fields, never in a thread or its views', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'Please leave it at the door');
      const body = JSON.stringify([(await history(orderPath(orderId), P.makerA)).body, await rows('SELECT payload FROM notifications')]);
      expect(body).not.toMatch(/address|postal|line1/i);
    });
  });

  describe('conversion, locks, clock and text edge cases', () => {
    it('keeps one thread from the inquiry to the order, on both routes, with nothing written in between', async () => {
      const inquiryId = await newInquiry();
      await say(inquiryPath(inquiryId), P.buyer1, 'Quote talk');
      await say(inquiryPath(inquiryId), P.makerA, 'Yes, brownies');

      const orderId = await orderIdOf(await checkoutOne(sb, P.buyer1, brownies), P.buyer1);
      await releaseToMaker(sb);
      // While the maker has not accepted, neither route may open a second thread for this order.
      const early = await say(orderPath(orderId), P.buyer1, 'Before accept');
      expect([early.status, early.body.error.code]).toEqual([409, 'thread_not_open']);
      expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
      await drain(sb);
      // The confirming transaction of the quote ticket sets this link; this fixture does what it will do.
      await withTx(sb.deps.pool, (tx) => tx.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]));

      for (const [path, who, text] of [[orderPath(orderId), P.buyer1, 'Order route'], [inquiryPath(inquiryId), P.makerA, 'Inquiry route'],
        [orderPath(orderId), P.makerA, 'Order route again'], [inquiryPath(inquiryId), P.buyer1, 'Inquiry route again']] as const) {
        expect((await say(path, who, text)).status).toBe(201);
      }
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads')).toEqual([{ inquiry_id: inquiryId, seller_order_id: orderId }]);
      const texts = ['Quote talk', 'Yes, brownies', 'Order route', 'Inquiry route', 'Order route again', 'Inquiry route again'];
      expect((await history(orderPath(orderId), P.buyer1)).body.messages.map((m: any) => m.text)).toEqual(texts);
      expect((await history(inquiryPath(inquiryId), P.makerA)).body.messages.map((m: any) => m.text)).toEqual(texts);
    });

    it('answers a thread that was opened twice with a clear conflict, not a server error', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const inquiryId = await newInquiry();
      await say(inquiryPath(inquiryId), P.buyer1, 'Inquiry side');
      await say(orderPath(orderId), P.buyer1, 'Order side');
      // The quote ticket must link before the order's first message. If it did not, the two threads cannot be merged.
      await withTx(sb.deps.pool, (tx) => tx.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]));
      for (const path of [orderPath(orderId), inquiryPath(inquiryId)]) {
        const res = await say(path, P.buyer1, 'Which thread?');
        expect([res.status, res.body.error.code]).toEqual([409, 'thread_split']);
      }
      expect(await count('thread_messages')).toBe(2);
    });

    it('opens for writing only at confirmed, and closes when the order ends', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const path = orderPath(orderId);
      expect((await say(path, P.buyer1, 'While confirmed')).status).toBe(201);
      for (const [status, code] of [['canceled', 'thread_closed'], ['completed', 'thread_closed'], ['declined', 'thread_closed'], ['expired', 'thread_closed']] as const) {
        await withTx(sb.deps.pool, (tx) => tx.query('UPDATE seller_orders SET status = $2 WHERE id = $1', [orderId, status]));
        const res = await say(path, P.buyer1, 'Too late');
        expect([res.status, res.body.error?.code]).toEqual([409, code]);
        expect((await history(path, P.makerA)).body.messages).toHaveLength(1); // still readable
      }
    });

    it('answers a retry with the original message even after the order has closed', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const path = orderPath(orderId);
      const clientMessageId = randomUUID();
      const first = await say(path, P.buyer1, 'Please add a card', clientMessageId);
      expect(first.status).toBe(201);
      await withTx(sb.deps.pool, (tx) => tx.query(`UPDATE seller_orders SET status = 'canceled' WHERE id = $1`, [orderId]));
      const retry = await say(path, P.buyer1, 'Please add a card', clientMessageId); // the response was lost; a new transport key
      expect([retry.status, retry.body.messageId]).toEqual([200, first.body.messageId]);
      const other = await say(path, P.buyer1, 'A new message');
      expect([other.status, other.body.error.code]).toEqual([409, 'thread_closed']);
      const changed = await say(path, P.buyer1, 'Different words', clientMessageId);
      expect([changed.status, changed.body.error.code]).toEqual([409, 'client_message_id_reused']);
    });

    it('serializes the first sends on an order behind the order lock, and on an inquiry behind the inquiry lock', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const first = await raceBehindOrderLock(orderId, [() => say(orderPath(orderId), P.buyer1, 'Customer first'), () => say(orderPath(orderId), P.makerA, 'Maker first')]);
      expect(first.map((r) => r.status)).toEqual([201, 201]);
      expect(await count('order_threads', 'seller_order_id = $1', [orderId])).toBe(1);

      const inquiryId = await newInquiry();
      const second = await raceBehindInquiryLock(inquiryId, [() => say(inquiryPath(inquiryId), P.buyer1, 'Customer first'), () => say(inquiryPath(inquiryId), P.makerA, 'Maker first')]);
      expect(second.map((r) => r.status)).toEqual([201, 201]);
      expect(await count('order_threads', 'inquiry_id = $1', [inquiryId])).toBe(1);
      expect(await count('thread_messages')).toBe(4);
    });

    it('takes the order lock before the inquiry lock on both routes, so the first sends after conversion cannot deadlock', async () => {
      const inquiryId = await newInquiry();
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await withTx(sb.deps.pool, (tx) => tx.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]));
      // The order route queues first and takes the order row when it is freed. The inquiry route must queue behind it on the
      // same row; were it to take the inquiry row first, it would hold that row while waiting for the order and the two would deadlock.
      const results = await raceBehindOrderLock(orderId, [() => say(orderPath(orderId), P.makerA, 'Via the order'), () => say(inquiryPath(inquiryId), P.buyer1, 'Via the inquiry')]);
      expect(results.map((r) => r.status)).toEqual([201, 201]);
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads')).toEqual([{ inquiry_id: inquiryId, seller_order_id: orderId }]);
    });

    it('closes the inquiry route too once its order has ended, and tells nobody', async () => {
      const inquiryId = await newInquiry();
      const path = inquiryPath(inquiryId);
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await withTx(sb.deps.pool, (tx) => tx.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]));
      const clientMessageId = randomUUID();
      const first = await say(path, P.buyer1, 'While confirmed', clientMessageId);
      expect(first.status).toBe(201);
      const notices = await count('notifications', `kind = 'message.received'`);

      for (const status of ['canceled', 'completed']) {
        await withTx(sb.deps.pool, (tx) => tx.query('UPDATE seller_orders SET status = $2 WHERE id = $1', [orderId, status]));
        for (const who of [P.buyer1, P.makerA]) {
          const late = await say(path, who, 'Too late');
          expect([status, late.status, late.body.error?.code]).toEqual([status, 409, 'thread_closed']);
        }
        expect((await history(path, P.makerA)).body.messages).toHaveLength(1); // still readable
        const retry = await say(path, P.buyer1, 'While confirmed', clientMessageId);
        expect([retry.status, retry.body.messageId]).toEqual([200, first.body.messageId]);
      }
      expect(await count('thread_messages')).toBe(1);
      expect(await count('notifications', `kind = 'message.received'`)).toBe(notices);
    });

    it('asks for a retry when the inquiry becomes an order between being read and being locked', async () => {
      const inquiryId = await newInquiry();
      const path = inquiryPath(inquiryId);
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const clientMessageId = randomUUID();
      const holder = await sb.deps.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM inquiries WHERE id = $1 FOR UPDATE', [inquiryId]);
        const pending = say(path, P.buyer1, 'Just as it converts', clientMessageId); // has read "no order" and now waits for the row
        await waitForBlocked(1);
        await holder.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]);
        await holder.query('COMMIT');
        const res = await pending;
        expect([res.status, res.body.error?.code]).toEqual([409, 'inquiry_converted']);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }
      expect([await count('order_threads'), await count('thread_messages')]).toEqual([0, 0]);
      expect((await say(path, P.buyer1, 'Just as it converts', clientMessageId)).status).toBe(201); // the retry takes both locks
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads')).toEqual([{ inquiry_id: inquiryId, seller_order_id: orderId }]);
    });

    it('stamps a reply with the time it was recorded, not the time it was received', async () => {
      const id = await newInquiry();
      sb.clock.advance(INQUIRY_REPLY_WINDOW_MS - 5_000); // inside the window when the request arrives
      const holder = await sb.deps.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM inquiries WHERE id = $1 FOR UPDATE', [id]);
        const pending = say(inquiryPath(id), P.makerA, 'Sorry for the wait');
        await waitForBlocked(1);
        sb.clock.advance(10_000); // the deadline passes while the reply waits for the lock
        await holder.query('COMMIT');
        expect((await pending).status).toBe(201);
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
      }
      const [row] = await rows(`SELECT first_reply_at, (SELECT created_at FROM thread_messages ORDER BY created_at DESC LIMIT 1) AS sent
        FROM inquiries WHERE id = $1`, [id]);
      expect(row.first_reply_at.toISOString()).toBe(sb.clock.now().toISOString());
      expect(row.sent.toISOString()).toBe(sb.clock.now().toISOString());
    });

    it('hides what the review tried, end to end, and tells only the sender', async () => {
      const inquiryId = await newInquiry();
      const path = inquiryPath(inquiryId);
      const attempts = ['call me #4105550123', 'رقمي #٠٥٥١٢٣٤٥٦٧', '410\n555\n0123', '410_555_0123', '410,555,0123', '٠٥٥؜١٢٣؜٤٥٦٧',
        'write to jane  @example.com', 'write to jane\n@example.com', 'jane@example(dot)com', 'jane at  example dot  com', 'Tel: 410-555-0123'];
      for (const text of attempts) {
        const sent = await say(path, P.buyer1, text);
        expect([text, sent.status, sent.body.masked]).toEqual([text, 201, true]);
      }
      // The inquiry notification comes first. Each say() advances the clock by one second.
      const ids = await messageIds(inquiryId);
      const { messages, ...page } = (await history(path, P.makerA)).body;
      const notes = await rows('SELECT payload FROM notifications ORDER BY created_at, id');
      expect(ids).toHaveLength(attempts.length);
      expect(messages).toHaveLength(ids.length);
      expect(notes).toHaveLength(ids.length + 1);
      const seen = JSON.stringify([
        withoutKnownIds(page, { threadId: ids[0].threadId }),
        withoutKnownIds(notes[0].payload, { inquiryId }),
        ...ids.map((row, i) => withoutKnownIds(messages[i], { id: row.messageId })),
        ...ids.map((row, i) => withoutKnownIds(notes[i + 1].payload, row)),
      ]);
      expect(seen).not.toMatch(/555|٥٥٥|٠٥٥|example|jane|4105550123/);
    });

    it('keeps safe text, dates and the order\'s own id, and hides a number written inside a look-alike id', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const path = orderPath(orderId);
      const safe = `Pickup Jan 20 2027 2pm, 12 portions, $250.00 to 300.00, order ${orderId} and #1042, MD 20910, ORD-0042`;
      await say(path, P.buyer1, safe);
      await say(path, P.buyer1, 'and 41055501-0123-4567-8901-234567890123 as well');
      const texts = (await history(path, P.makerA)).body.messages.map((m: any) => [m.text, m.masked]);
      expect(texts[0]).toEqual([safe, false]);
      expect(texts[1][1]).toBe(true);
      expect(texts[1][0]).not.toMatch(/\d{4}/);
    });

    it('refuses text that is not valid, with 422 and nothing stored', async () => {
      const path = inquiryPath(await newInquiry());
      expect((await say(path, P.buyer1, 'broken \ud800 text')).status).toBe(422);
      expect((await inquire(P.buyer1, { notes: 'broken \udc00' })).status).toBe(422);
      expect(await count('thread_messages')).toBe(0);
    });
  });

  describe('the first maker reply', () => {
    it('is recorded once, by the maker, and a customer message is never a reply', async () => {
      const id = await newInquiry();
      const path = inquiryPath(id);
      await say(path, P.buyer1, 'Hello?');
      expect((await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]))[0].first_reply_at).toBeNull();
      sb.clock.advance(60_000);
      await say(path, P.makerA, 'Hi there');
      const [first] = await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]);
      expect(first.first_reply_at.toISOString()).toBe(sb.clock.now().toISOString());
      sb.clock.advance(60_000);
      await say(path, P.makerA, 'Anything else?');
      expect((await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]))[0].first_reply_at.toISOString()).toBe(first.first_reply_at.toISOString());
    });

    it('queues one neutral notice for the customer when 12 hours pass with no reply, and never twice', async () => {
      const id = await newInquiry();
      const makerBefore = (await rows(`SELECT status, version FROM makers WHERE id = $1`, [C.makers.a]))[0];
      sb.clock.advance(INQUIRY_REPLY_WINDOW_MS - 1);
      await runDeadline(id).catch(() => undefined);
      expect(await count('notifications', `kind = 'inquiry.reply_overdue'`)).toBe(0); // one millisecond early

      sb.clock.advance(1);
      await runDeadline(id);
      await runDeadline(id); // a duplicate delivery of the same job
      const notes = await rows(`SELECT recipient_id, payload FROM notifications WHERE kind = 'inquiry.reply_overdue'`);
      expect(notes).toEqual([{ recipient_id: P.buyer1, payload: { inquiryId: id } }]);
      // No blame: nothing about the maker changed and nothing was sent to them.
      expect(await count('notifications', `recipient_id = $1 AND kind <> 'inquiry.received'`, [P.makerA])).toBe(0);
      expect((await rows(`SELECT status, version FROM makers WHERE id = $1`, [C.makers.a]))[0]).toEqual(makerBefore);
    });

    it('records the reply once and queues at most one notice when it races the deadline on two connections', async () => {
      for (const replyFirst of [true, false]) {
        const id = await newInquiry();
        sb.clock.advance(INQUIRY_REPLY_WINDOW_MS);
        const reply = () => say(inquiryPath(id), P.makerA, 'Sorry for the wait');
        const deadline = () => runDeadline(id);
        const results = await raceBehindInquiryLock(id, replyFirst ? [reply, deadline] : [deadline, reply]);
        expect(results[replyFirst ? 0 : 1].status).toBe(201);

        expect(await count('thread_messages', `thread_id = (SELECT id FROM order_threads WHERE inquiry_id = $1)`, [id])).toBe(1);
        const [row] = await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]);
        expect(row.first_reply_at).not.toBeNull();
        // Reply first: the customer is not waiting any more, so no notice. Deadline first: exactly one.
        expect(await count('notifications', `kind = 'inquiry.reply_overdue' AND payload->>'inquiryId' = $1`, [id])).toBe(replyFirst ? 0 : 1);
        // A late reply is still the first reply, and is never held against the maker.
        await runDeadline(id);
        expect(await count('notifications', `kind = 'inquiry.reply_overdue' AND payload->>'inquiryId' = $1`, [id])).toBe(replyFirst ? 0 : 1);
      }
    });

    it('is dispatched by the real job registry: one notice through the worker loop, none after a reply', async () => {
      expect(jobHandlers['inquiry.reply_deadline']).toBe(handleInquiryReplyDeadline);
      const waiting = await newInquiry();
      const answered = await newInquiry();
      await say(inquiryPath(answered), P.makerA, 'On it');

      sb.clock.advance(INQUIRY_REPLY_WINDOW_MS - 2000); // one second before the 12 hours run out
      expect(await drain(sb)).toBe(0);
      sb.clock.advance(5_000);
      expect(await drain(sb)).toBe(2); // both jobs run through the registry
      expect(await drain(sb)).toBe(0); // and nothing is left to run twice

      expect(await rows(`SELECT payload->>'inquiryId' AS id, recipient_id FROM notifications WHERE kind = 'inquiry.reply_overdue'`))
        .toEqual([{ id: waiting, recipient_id: P.buyer1 }]);
      expect(await rows(`SELECT status, attempts, last_error FROM jobs WHERE kind = 'inquiry.reply_deadline' ORDER BY operation_key`))
        .toEqual([{ status: 'done', attempts: 1, last_error: null }, { status: 'done', attempts: 1, last_error: null }]);
    });

    it('stays consistent when reply and deadline are simply fired together', async () => {
      const id = await newInquiry();
      sb.clock.advance(INQUIRY_REPLY_WINDOW_MS + 5_000);
      const [reply] = await Promise.all([say(inquiryPath(id), P.makerA, 'Hello'), runDeadline(id)]);
      expect(reply.status).toBe(201);
      expect(await count('thread_messages')).toBe(1);
      expect(await count('notifications', `kind = 'inquiry.reply_overdue'`)).toBeLessThanOrEqual(1);
      expect((await rows('SELECT first_reply_at FROM inquiries WHERE id = $1', [id]))[0].first_reply_at).not.toBeNull();
    });
  });

  describe('an order thread without an inquiry', () => {
    it('works for a confirmed purchase and is shared by customer and maker', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const path = orderPath(orderId);
      expect((await history(path, P.buyer1)).body).toMatchObject({ threadId: null, messages: [] });
      expect((await say(path, P.buyer1, 'Is it nut-free?')).status).toBe(201);
      expect((await say(path, P.makerA, 'Yes')).status).toBe(201);
      const view = (await history(path, P.buyer1)).body;
      expect(view.messages.map((m: any) => m.text)).toEqual(['Is it nut-free?', 'Yes']);
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads')).toEqual([{ inquiry_id: null, seller_order_id: orderId }]);
      // An order has no inquiry deadline to satisfy.
      expect(await count('notifications', `kind = 'inquiry.reply_overdue'`)).toBe(0);
    });

    it('serves a preorder in the same way', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await withTx(sb.deps.pool, (tx) => tx.query(`UPDATE seller_orders SET order_type = 'preorder' WHERE id = $1`, [orderId]));
      expect((await say(orderPath(orderId), P.makerA, 'Preorder noted')).status).toBe(201);
      expect((await history(orderPath(orderId), P.buyer1)).body.messages).toHaveLength(1);
    });

    it('creates one thread even when both sides send first at the same moment', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      const results = await Promise.all([
        say(orderPath(orderId), P.buyer1, 'From the customer'), say(orderPath(orderId), P.makerA, 'From the maker'),
        say(orderPath(orderId), P.buyer1, 'Another'), say(orderPath(orderId), P.makerA, 'Another maker line'),
      ]);
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201]);
      expect(await count('order_threads', 'seller_order_id = $1', [orderId])).toBe(1);
      expect(await count('thread_messages')).toBe(4);
    });

    it('reuses the thread of an inquiry that became this order', async () => {
      const inquiryId = await newInquiry();
      await say(inquiryPath(inquiryId), P.buyer1, 'About the brownies');
      const orderId = await confirmedOrder(P.buyer1, brownies);
      // The quote ticket sets this link at confirmation; this fixture does what it will do.
      await withTx(sb.deps.pool, (tx) => tx.query('UPDATE inquiries SET seller_order_id = $2 WHERE id = $1', [inquiryId, orderId]));

      await say(orderPath(orderId), P.makerA, 'Yes, confirmed');
      expect(await count('order_threads')).toBe(1);
      expect(await rows('SELECT inquiry_id, seller_order_id FROM order_threads')).toEqual([{ inquiry_id: inquiryId, seller_order_id: orderId }]);
      const viaOrder = (await history(orderPath(orderId), P.buyer1)).body.messages.map((m: any) => m.text);
      const viaInquiry = (await history(inquiryPath(inquiryId), P.buyer1)).body.messages.map((m: any) => m.text);
      expect(viaOrder).toEqual(['About the brownies', 'Yes, confirmed']);
      expect(viaInquiry).toEqual(viaOrder);
    });

    it('gives other makers and unrelated customers a non-disclosing 404', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'Hello');
      const missing = await history(orderPath(randomUUID()), P.buyer2);
      for (const stranger of [P.buyer2, P.makerB]) {
        const read = await history(orderPath(orderId), stranger);
        expect([read.status, read.body]).toEqual([404, missing.body]);
        expect((await say(orderPath(orderId), stranger, 'Let me in')).status).toBe(404);
      }
      expect(await count('thread_messages')).toBe(1);
    });

    it('shows the maker nothing before the five-minute release', async () => {
      const orderId = await orderIdOf(await checkoutOne(sb, P.buyer1, brownies), P.buyer1);
      const path = orderPath(orderId);
      const missing = await history(orderPath(randomUUID()), P.makerA);

      sb.clock.advance(5 * 60_000 - 1); // 4:59.999
      expect((await history(path, P.makerA)).body).toEqual(missing.body);
      expect((await say(path, P.makerA, 'I can see this?')).status).toBe(404);
      const early = await say(path, P.buyer1, 'Early question');
      expect([early.status, early.body.error.code]).toEqual([409, 'thread_not_open']);
      expect(await count('thread_messages')).toBe(0);
      expect(await count('notifications', `recipient_id = $1`, [P.makerA])).toBe(0);

      await releaseToMaker(sb);
      expect((await history(path, P.makerA)).status).toBe(200);
      // Released is not confirmed: the order is still waiting for the maker, so nobody can write yet.
      for (const who of [P.buyer1, P.makerA]) {
        const waiting = await say(path, who, 'Still waiting');
        expect([waiting.status, waiting.body.error.code]).toEqual([409, 'thread_not_open']);
      }
      expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
      const accepted = await say(path, P.buyer1, 'Paying now');
      expect([accepted.status, accepted.body.error.code]).toEqual([409, 'thread_not_open']); // accepted, payment not yet verified
      await drain(sb);
      expect((await say(path, P.buyer1, 'Now it is open')).status).toBe(201);
      expect((await history(path, P.makerA)).body.messages).toHaveLength(1);
      expect(await count('order_threads')).toBe(1);
    });
  });


  describe('idempotency receipts', () => {
    const rawDigest = (params: Record<string, string>, body: Record<string, unknown>) => digest({ params, body });
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');

    it('digest the masked text of a message, so a hidden number cannot be recovered from the receipt', async () => {
      const id = await newInquiry();
      const clientMessageId = randomUUID();
      const raw = 'Call 410-555-7391 tonight';
      expect((await say(inquiryPath(id), P.buyer1, raw, clientMessageId)).status).toBe(201);

      const [{ body_digest: stored }] = await rows(`SELECT body_digest FROM commands WHERE verb = 'inquiry.message'`);
      const masked = `Call ${MARK} tonight`;
      expect(stored).toBe(digest({ params: { inquiryId: id }, body: { clientMessageId, text: masked, mediaIds: [] } }));
      expect(stored).not.toBe(rawDigest({ inquiryId: id }, { clientMessageId, text: raw }));
      // The attack from the review: try every number in the block against the stored digest. None may match.
      let hit: string | null = null;
      for (let n = 0; n < 10_000 && !hit; n++) {
        const guess = `410-555-${String(n).padStart(4, '0')}`;
        if (rawDigest({ inquiryId: id }, { clientMessageId, text: `Call ${guess} tonight` }) === stored) hit = guess;
      }
      expect(hit).toBeNull();
    });

    it('count two messages that differ only inside the hidden number as the same retry', async () => {
      const path = inquiryPath(await newInquiry());
      const clientMessageId = randomUUID();
      const key = randomUUID();
      const first = await say(path, P.buyer1, 'Call 410-555-7391', clientMessageId, {}, key);
      const second = await say(path, P.buyer1, 'Call 410-555-1111', clientMessageId, {}, key);
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(second.body.messageId).toBe(first.body.messageId);
      expect(await count('thread_messages')).toBe(1);
      // A different visible word is a different request under the same key.
      expect((await say(path, P.buyer1, 'Ring 410-555-7391', clientMessageId, {}, key)).status).toBe(409);
    });

    it('digest the masked free text of an inquiry', async () => {
      const key = randomUUID();
      const body = { ...inquiryBody, notes: 'Ring 410-555-7391' };
      const res = await api(sb, P.buyer1, 'POST', '/v1/inquiries', body, { idempotencyKey: key });
      expect(res.status).toBe(201);
      const [{ body_digest: stored }] = await rows(`SELECT body_digest FROM commands WHERE verb = 'inquiry.create'`);
      expect(stored).toBe(digest({ params: {}, body: { ...body, notes: `Ring ${MARK}` } }));
      expect(stored).not.toBe(digest({ params: {}, body }));
    });

    it('leave every other route digesting the raw body, byte for byte', async () => {
      // Pinned: if the default ever changes, every stored receipt of every other route would stop matching its retries.
      expect(digest({ params: { orderId: '00000000-0000-4000-8000-000000000001' }, body: { expectedVersion: 1 } }))
        .toBe('85e4c0accf0e20f1dd5c75ad9dba1faa9586e2f990744476c3548e84f949518c');
      const orderId = await orderIdOf(await checkoutOne(sb, P.buyer1, brownies), P.buyer1);
      const { body: view } = await api(sb, P.buyer1, 'GET', `/v1/orders/${orderId}`);
      const cancel = await api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: view.version });
      expect(cancel.status).toBe(200);
      const [{ body_digest: stored }] = await rows(`SELECT body_digest FROM commands WHERE verb = 'order.cancel'`);
      expect(stored).toBe(rawDigest({ orderId }, { expectedVersion: view.version }));
    });

    it('leave no raw text, and no hash of it, in any column, log line or job payload', async () => {
      const id = await newInquiry();
      const clientMessageId = randomUUID();
      const raw = 'Call 410-555-7391 or jane at example dot com';
      await say(inquiryPath(id), P.buyer1, raw, clientMessageId);
      const hashes = [sha(raw), rawDigest({ inquiryId: id }, { clientMessageId, text: raw })];
      const everything = JSON.stringify(await Promise.all(
        (await rows(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map(async ({ tablename }) => rows(`SELECT * FROM "${tablename}"`)),
      ));
      for (const needle of ['410-555-7391', '4105557391', 'jane at example', 'example dot com', ...hashes]) expect(everything).not.toContain(needle);
    });
  });

  describe('support reads', () => {
    const openCase = async (orderId: string, issue = 'taste') => {
      const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id = $1', [orderId]);
      const [row] = await rows(
        `INSERT INTO support_cases (seller_order_id, issue, line_ids, policy_version, opened_at, handoff_at, support_due_at)
         VALUES ($1, $2, $3, 'sandbox-fixture-v1', $4, $4, $5) RETURNING id`,
        [orderId, issue, [line.id], NOW, '2027-01-05T15:00:00.000Z'],
      );
      return row.id as string;
    };
    const supportRead = (orderId: string, who: string, caseId: string | null, purpose = 'checking a reported safety issue') =>
      history(orderPath(orderId), who, `?${new URLSearchParams({ ...(caseId ? { supportCaseId: caseId } : {}), purpose })}`);

    it('write an audit row, and only for a case on that same order', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'My number is 410-555-0123');
      const caseId = await openCase(orderId);

      // Staff without a case, or with a case on another order, see nothing and leave no trace.
      const other = await confirmedOrder(P.buyer2, { ...brownies, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 });
      const otherCase = await openCase(other);
      const missing = await history(orderPath(randomUUID()), P.support);
      for (const attempt of [await supportRead(orderId, P.support, null), await supportRead(orderId, P.support, otherCase),
        await supportRead(orderId, P.support, randomUUID())]) {
        expect([attempt.status, attempt.body]).toEqual([404, missing.body]);
      }
      expect((await supportRead(orderId, P.buyer2, caseId)).status).toBe(404); // a stranger cannot borrow a case id
      expect((await supportRead(orderId, P.makerB, caseId)).status).toBe(404);
      expect(await count('thread_support_reads')).toBe(0);

      const read = await supportRead(orderId, P.support, caseId);
      expect(read.status).toBe(200);
      expect(read.body.messages.map((m: any) => m.text)).toEqual([`My number is ${MARK}`]);
      const [audit] = await rows('SELECT * FROM thread_support_reads');
      expect(audit).toMatchObject({ actor_id: P.support, support_case_id: caseId, purpose: 'checking a reported safety issue' });
      expect(audit.read_at.toISOString()).toBe(sb.clock.now().toISOString());
      expect(await count('audit_events', `action = 'thread.support_read' AND actor_id = $1`, [P.support])).toBe(1);

      // The purpose is required.
      expect((await history(orderPath(orderId), P.support, `?supportCaseId=${caseId}`)).status).toBe(422);
      expect(await count('thread_support_reads')).toBe(1);
    });

    it('follow the case rules: a safety case is read by compliance, not by ordinary support', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'It smelled strange');
      const safety = await openCase(orderId, 'safety');
      expect((await supportRead(orderId, P.support, safety)).status).toBe(404);
      expect(await count('thread_support_reads')).toBe(0);
      expect((await supportRead(orderId, P.founderB, safety)).status).toBe(200); // holds COMP
      expect(await rows('SELECT actor_id, support_case_id FROM thread_support_reads')).toEqual([{ actor_id: P.founderB, support_case_id: safety }]);
    });

    it('do not apply to a customer or maker, who read their own thread without any audit row', async () => {
      const orderId = await confirmedOrder(P.buyer1, brownies);
      await say(orderPath(orderId), P.buyer1, 'Hello');
      await history(orderPath(orderId), P.buyer1);
      await history(orderPath(orderId), P.makerA);
      expect(await count('thread_support_reads')).toBe(0);
    });
  });
});
