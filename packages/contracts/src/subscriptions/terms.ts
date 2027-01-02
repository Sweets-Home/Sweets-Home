import { localTimeWithOffset } from '@sah/domain';
import { z } from 'zod';

export const id = z.uuid().toLowerCase();
export const instant = z.iso.datetime({ offset: true }).refine(v => !/\.\d{4}/.test(v) && Number.isFinite(Date.parse(v)));
export const zone = z.string().max(100).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
});
export const revision = z.string().min(1).max(100).regex(/^[^\u0000]*$/).refine(v => v.trim() === v);
export const version = z.int().positive();
export const minor = z.int().nonnegative();
export const currency = z.literal('USD'); // P06-02 v1
export const locale = z.enum(['en','ar']);
export const method = z.enum(['website','earnings']);
export const scope = { makerId: id, marketId: id, currency };
export const Maker = z.strictObject({ actorId: id, ...scope });
export type Maker = z.infer<typeof Maker>;
export const unique = (ids: string[]) => new Set(ids).size === ids.length;
export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b); // parsed strict records
export const graceMs = 72 * 3600_000;
/** A first payment is confirmed moments after the month starts. Anything slower needs a person to look at it. */
export const firstPaymentMs = 60_000;
export const span = { startsAt: instant, endsAt: instant };
export const ordered = (r: { startsAt: string; endsAt: string }) => Date.parse(r.startsAt) < Date.parse(r.endsAt);
export const period = z.strictObject(span).refine(ordered);

function local(ms: number, timezone: string) {
  const date = new Date(ms);
  const value = localTimeWithOffset(date, timezone);
  return value.slice(0, 16) + date.toISOString().slice(16, -1) + value.slice(-6);
}
export function matchesLocal(utc: string, display: string, timezone: string) {
  try { return local(Date.parse(utc), timezone) === display; } catch { return false; }
}
const anchor = z.strictObject({ timezone: zone, anchorLocal: z.iso.datetime({ local: true, precision: 3 }), startsAt: instant })
  .refine(a => {
    try { return local(Date.parse(a.startsAt), a.timezone).slice(0, -6) === a.anchorLocal; } catch { return false; }
  });

// Check server calendar projections against the original wall clock. Try both offsets
// around a transition, taking the earlier occurrence or the first minute after a gap.
export function billingMatches(a: z.infer<typeof anchor>, month: number, due: string) {
  if (!month) return due === a.startsAt;
  try {
    const date = new Date(a.anchorLocal + 'Z');
    const day = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + month + 1, 0);
    date.setUTCDate(Math.min(day, date.getUTCDate()));
    const wall = date.getTime();
    const at = (time: number) => Date.parse(local(time, a.timezone).slice(0, -6) + 'Z');
    const offsets = [...new Set([-1, 0, 1].map(d => {
      const t = wall + d * 86400000;
      return at(t) - t;
    }))];
    const matches = offsets.map(o => wall - o).filter(t => at(t) === wall);
    const actual = Date.parse(due);
    return matches.length ? Math.min(...matches) === actual
      : actual % 60000 === 0 && at(actual - 1) < wall && at(actual) > wall;
  } catch { return false; }
}

export const price = { amountMinor: minor, taxMinor: minor, totalMinor: minor };
export const validPrice = (p: { amountMinor: number; taxMinor: number; totalMinor: number }) =>
  p.amountMinor + p.taxMinor === p.totalMinor;
const bill = z.strictObject({ ...price, dueAt: instant, dueLocal: instant,
  deadlineAt: instant.nullable(), deadlineLocal: instant.nullable() }).refine(validPrice);
export const Terms = z.strictObject({
  kind: z.enum(['grant','paid']), offerId: id, offerRef: id, offerVersion: version,
  scope: z.enum(['maker','market','default']), offerClosesAt: instant, qualifiesUntil: instant, currency, anchor,
  coverage: period, dueNow: z.strictObject(price).refine(validPrice), introEndsAt: instant.nullable(),
  nextRenewal: bill.nullable(), firstFullPriceRenewal: bill.nullable(), schedule: z.array(bill).max(4),
  frequency: z.literal('monthly').nullable(), initialFunding: z.literal('website').nullable(),
  renewalOptions: z.array(z.enum(['website','earnings','cancel'])), automaticRenewal: z.literal(false),
  withoutOptIn: z.literal('basic'), cancellation: z.literal('stop_future_renewal_keep_paid_term'),
  routineProration: z.literal(false),
}).refine(p => {
  if (p.coverage.startsAt !== p.anchor.startsAt) return false;
  if (p.kind === 'grant') return p.scope === 'maker' && Date.parse(p.offerClosesAt) <= Date.parse(p.coverage.startsAt)
    && p.dueNow.totalMinor === 0 && !p.schedule.length && !p.introEndsAt && !p.initialFunding && !p.frequency
    && !p.nextRenewal && !p.firstFullPriceRenewal && !p.renewalOptions.length;
  const first = p.schedule[0];
  const full = p.schedule.at(-1);
  return !!first && !!full && p.schedule.length === (p.introEndsAt ? 4 : 2)
    && !!p.frequency && !!p.initialFunding && same(p.renewalOptions, ['website','earnings','cancel'])
    && p.dueNow.amountMinor === first.amountMinor && p.dueNow.totalMinor === first.totalMinor
    && p.coverage.endsAt === p.schedule[1].dueAt && same(p.nextRenewal, p.schedule[1])
    && same(p.firstFullPriceRenewal, full) && (!p.introEndsAt || p.introEndsAt === full.dueAt)
    && p.schedule.every((b, i) => b.amountMinor === (p.introEndsAt && i < 3 ? 1999 : 2999)
      && billingMatches(p.anchor, i, b.dueAt) && matchesLocal(b.dueAt, b.dueLocal, p.anchor.timezone)
      && (!i ? !b.deadlineAt && !b.deadlineLocal : !!b.deadlineAt && !!b.deadlineLocal
        && Date.parse(b.deadlineAt) === Date.parse(b.dueAt) + graceMs
        && matchesLocal(b.deadlineAt, b.deadlineLocal, p.anchor.timezone)));
});
export type Terms = z.infer<typeof Terms>;
export const Selection = z.strictObject({ locale, offerId: id.optional() });
export type Selection = z.infer<typeof Selection>;
export const Quote = z.strictObject({
  ...scope, timezone: zone, quoteId: id, version: z.literal(1), locale, issuedAt: instant, expiresAt: instant,
  policy: z.strictObject({ version: revision, ttlMs: version, taxBps: minor.max(10000) }),
  basic: z.strictObject({ amountMinor: z.literal(0), taxMinor: z.literal(0), totalMinor: z.literal(0), selectable: z.literal(true) }),
  premium: Terms.nullable(),
}).refine(q => {
  const p = q.premium;
  const expiry = Date.parse(q.issuedAt) + q.policy.ttlMs;
  return Date.parse(q.expiresAt) > Date.parse(q.issuedAt) && (!p ? Date.parse(q.expiresAt) === expiry :
    p.anchor.timezone === q.timezone && p.currency === q.currency && (p.kind === 'grant' || p.anchor.startsAt === q.issuedAt)
    && Date.parse(q.expiresAt) === Math.min(expiry, Date.parse(p.offerClosesAt), Date.parse(p.qualifiesUntil), Date.parse(p.coverage.endsAt))
    && p.schedule.every(b => b.taxMinor === Math.floor((b.amountMinor * q.policy.taxBps + 5000) / 10000)));
});
export type Quote = z.infer<typeof Quote>;
const belongs = (m: Maker, q: Quote) => q.makerId === m.makerId && q.marketId === m.marketId && q.currency === m.currency;
const current = (q: Quote, at: string) => Date.parse(q.issuedAt) <= Date.parse(at) && Date.parse(at) < Date.parse(q.expiresAt);
/**
 * The first month starts when the maker pays, a little after the offer was shown. The accepted copy is
 * therefore a new quote with later times. Everything the maker agreed to must be the same: offer, prices,
 * tax and every local calendar date. The Terms rules already derive the remaining times from the start.
 */
export function startedFrom(shown: Quote, started: Quote) {
  if (same(shown, started)) return true;
  const at = Date.parse(started.issuedAt);
  if (shown.premium?.kind !== 'paid' || started.premium?.kind !== 'paid' || shown.quoteId === started.quoteId
    || at < Date.parse(shown.issuedAt) || at >= Date.parse(shown.expiresAt)) return false;
  const agreed = ({ quoteId: _q, issuedAt: _i, expiresAt: _e, premium, ...quote }: Quote) => {
    const { anchor, coverage: _c, introEndsAt, nextRenewal: _n, firstFullPriceRenewal: _f, schedule, ...terms } = premium!;
    return { ...quote, ...terms, timezone: anchor.timezone, intro: !!introEndsAt, bills: schedule.map(b =>
      [b.dueLocal.slice(0, 10), b.deadlineLocal?.slice(0, 10) ?? null, b.amountMinor, b.taxMinor, b.totalMinor]) };
  };
  return same(agreed(shown), agreed(started));
}
export const QuoteView = z.strictObject({ owner: Maker, asOf: instant, quote: Quote, agreementVersion: revision })
  .refine(v => belongs(v.owner, v.quote) && current(v.quote, v.asOf));
export type QuoteView = z.infer<typeof QuoteView>;
export const Accept = z.strictObject({ accepted: z.literal(true), route: z.enum(['website','grant']) });
export type Accept = z.infer<typeof Accept>;
export const Agreement = z.strictObject({ agreementId: id, id, actorId: id, quote: Quote,
  agreementVersion: revision, route: Accept.shape.route, acceptedAt: instant })
  .refine(a => !!a.quote.premium && a.route === (a.quote.premium.kind === 'paid' ? 'website' : 'grant')
    && current(a.quote, a.acceptedAt));
export type Agreement = z.infer<typeof Agreement>;
export function ownsAgreement(owner: Maker, a: Agreement, asOf: string) {
  return owner.actorId === a.actorId && belongs(owner, a.quote) && Date.parse(a.acceptedAt) <= Date.parse(asOf);
}

export const timelineStatus = z.enum(['invoiced','paid','pending','granted','failed','period_ended','grant_scheduled',
  'renewal_stopped','preference_changed','fallback','correction']);
export const periodKind = z.enum(['paid','grant','grace']);
export const Unavailable = z.strictObject({ outcome: z.enum(['unknown','expired','disabled','reconcile']) });
export type Unavailable = z.infer<typeof Unavailable>;
