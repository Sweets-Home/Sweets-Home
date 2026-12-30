import { z } from 'zod';
import { billingMatches, currency, id, instant, locale, Maker, method, minor, ordered, price, revision, same,
  span, validPrice, version } from './terms';
import type { Summary } from './statement';

export const Choice = z.discriminatedUnion('action', [
  z.strictObject({ agreementId: id, action: z.literal('future'), route: method }),
  z.strictObject({ agreementId: id, action: z.literal('invoice'), invoiceId: id, route: method }),
  z.strictObject({ agreementId: id, action: z.enum(['cancel','revoke']) }),
]);
export type Choice = z.infer<typeof Choice>;
export const Confirm = z.strictObject({ accepted: z.literal(true) });
export type Confirm = z.infer<typeof Confirm>;

const when = z.union([instant, z.literal('immediate')]);
const active = z.strictObject({ invoiceId: id, kind: z.enum(['first','renewal']), amountMinor: version, currency,
  dueAt: instant, endsAt: instant, deadlineAt: instant.nullable(), status: z.enum(['pending','review','unpaid']),
  route: method.nullable(), attempt: minor });
const transition = z.strictObject({
  coverageEndsAt: instant.nullable(), activeInvoice: active.nullable(), futureRoute: method.nullable(),
  methodAfter: method.nullable(), effectiveAt: when, coverageAfter: when.nullable(),
  canStillSettle: z.enum(['earnings','website','manual','reconcile','none']),
});
const preview = z.strictObject({
  id, transition, choice: Choice, expectedVersion: version, agreementVersion: revision, acceptanceId: id,
  locale, quoteId: id, frequency: z.literal('monthly'),
  period: z.strictObject({ ...span, currency, ...price }).refine(ordered).refine(validPrice),
  grace: z.boolean(), expectedAttempt: minor.nullable(), affectedInvoiceId: id.nullable(),
  deadlineAt: instant.nullable(), validUntil: instant, effective: when, route: z.enum(['earnings','website','cancel']),
});
type Preview = z.infer<typeof preview>;
function validChoice(p: Preview) {
  const { choice: c, transition: t } = p;
  const bill = t.activeInvoice;
  const action = c.action;
  if (p.route !== ('route' in c ? c.route : 'cancel') || t.methodAfter !== ('route' in c ? c.route : null)
    || p.grace !== !!p.deadlineAt || p.effective !== (action === 'future' ? p.period.startsAt : 'immediate')
    || p.affectedInvoiceId !== (action === 'future' ? null : bill?.invoiceId ?? null)) return false;
  if (action === 'invoice') return !!bill && p.grace && c.invoiceId === bill.invoiceId && p.expectedAttempt === bill.attempt
    && bill.status === 'unpaid' && t.canStillSettle === c.route && p.period.startsAt === bill.dueAt
    && p.period.endsAt === bill.endsAt && p.period.totalMinor === bill.amountMinor;
  return p.expectedAttempt === null && (action === 'future' || t.canStillSettle === 'reconcile' ||
    (action === 'cancel' ? t.canStillSettle === 'none' : t.canStillSettle === (p.grace ? 'manual' : 'none')));
}
export const FundingPreview = z.strictObject({ owner: Maker, asOf: instant, preview })
  .refine(({ preview: p, asOf }) => validChoice(p) && Date.parse(asOf) < Date.parse(p.validUntil)
    && p.transition.effectiveAt === p.effective);
export type FundingPreview = z.infer<typeof FundingPreview>;
export const Preference = preview.extend({ consentId: id, version, effectiveAt: instant, recordedAt: instant })
  .refine(p => validChoice(p) && p.version === p.expectedVersion + 1 && Date.parse(p.recordedAt) < Date.parse(p.validUntil)
    && p.effectiveAt === (p.effective === 'immediate' ? p.recordedAt : p.effective)
    && p.transition.effectiveAt === p.effectiveAt && p.transition.coverageAfter !== 'immediate');
export const FundingReceipt = z.strictObject({ owner: Maker, receipt: Preference });
export type FundingReceipt = z.infer<typeof FundingReceipt>;

export function matchesChoice(s: Summary, c: Choice) {
  return s.actions.includes(c.action) && s.agreement?.agreementId === c.agreementId
    && (c.action !== 'invoice' || s.invoice?.invoiceId === c.invoiceId);
}
export function matchesPreview(s: Summary, v: FundingPreview) {
  const { preview: p } = v;
  const { transition: t, choice: c } = p;
  const { invoice: i, agreement: a, awaitingInvoice: wait } = s;
  const terms = a?.quote.premium;
  if (!a || !i || !terms || !matchesChoice(s, c) || p.expectedVersion !== s.version || !same(v.owner, s.owner)
    || Date.parse(v.asOf) < Date.parse(s.asOf) || p.acceptanceId !== a.id || p.quoteId !== a.quote.quoteId
    || p.agreementVersion !== a.agreementVersion || p.locale !== a.quote.locale) return false;
  const open = i.status === 'grace' || i.status === 'pending';
  const deadline = open ? i.deadlineAt : wait?.deadlineAt ?? null;
  const priorEnd = open ? i.deadlineAt : i.endsAt;
  const month = i.month + (open ? 0 : 1) + (deadline && c.action === 'future' ? 1 : 0);
  const price = terms.schedule[Math.min(month, terms.schedule.length - 1)];
  if (!price || p.period.totalMinor !== price.totalMinor || p.period.taxMinor !== price.taxMinor
    || !billingMatches(terms.anchor, month, p.period.startsAt) || !billingMatches(terms.anchor, month + 1, p.period.endsAt)
    || p.deadlineAt !== deadline || t.coverageEndsAt !== priorEnd || t.futureRoute !== (s.renewal?.route ?? null)
    || t.coverageAfter !== (c.action === 'cancel' && open && s.period ? 'immediate' : priorEnd)
    || (i.status !== 'pending' && p.validUntil !== (deadline ?? i.endsAt))) return false;
  const b = t.activeInvoice;
  if (open !== !!b || (b && (b.invoiceId !== i.invoiceId || b.kind !== i.kind || b.amountMinor !== i.dueMinor
    || b.dueAt !== i.startsAt || b.endsAt !== i.endsAt || b.deadlineAt !== i.deadlineAt
    || b.attempt !== (i.collection?.number ?? 0) || b.status !== (i.review ? 'review' : i.status === 'pending' ? 'pending' : 'unpaid')
    || b.route !== (i.status === 'pending' || i.review ? i.currentRoute : i.websiteConsent ? 'website' : i.currentRoute === 'earnings' ? 'earnings' : null)))) return false;
  if (i.status === 'pending' || i.review) return t.canStillSettle === 'reconcile';
  return c.action !== 'future' || t.canStillSettle === (wait?.canStillSettle ?? (b ? b.route ?? 'manual' : 'none'));
}

export function matchesConfirmation(v: FundingPreview, r: FundingReceipt) {
  const { consentId, version: _, recordedAt, effectiveAt, ...echo } = r.receipt;
  const { transition: t } = v.preview;
  return Date.parse(recordedAt) >= Date.parse(v.asOf) && consentId !== v.preview.id
    && same(echo, { ...v.preview, transition: { ...t, effectiveAt, coverageAfter: t.coverageAfter === 'immediate' ? effectiveAt : t.coverageAfter } });
}

export type Preference = z.infer<typeof Preference>;
