import { z } from 'zod';
import {
  Agreement, billingMatches, firstPaymentMs, graceMs, id, instant, Maker, matchesLocal, method, minor, ordered,
  ownsAgreement, span, unique, version, zone,
} from './terms';

export const Collection = z.strictObject({
  attemptId: id, invoiceId: id, number: version, route: method, consentId: id, consentVersion: version,
  status: z.enum(['pending','settled','failed','review']), settlementId: id.nullable(),
}).refine(t => (t.status === 'settled') === !!t.settlementId);
export type Collection = z.infer<typeof Collection>;

// P06-15 invoiceView, shared with Finance. A collection result and active
// funding choice are deliberately different fields.
export const record = {
  invoiceId: id, agreementId: id, kind: z.enum(['first','grant','renewal']),
  status: z.enum(['paid','scheduled','grant','expired','pending','canceled','grace','failed']),
  route: method.nullable(), dueMinor: minor, taxMinor: minor, timezone: zone, ...span,
  closedAt: instant.nullable(), deadlineAt: instant.nullable(), deadlineLocal: instant.nullable(),
  paidAt: instant.nullable(), collectedMinor: minor, websiteMinor: minor, earningsDeductedMinor: minor,
  remainingAfterDeductionMinor: minor.nullable(), payoutBatchIds: z.array(id).refine(unique), review: z.boolean(),
};
const raw = z.strictObject(record);
type RecordView = z.infer<typeof raw>;
export function validRecord(i: RecordView) {
  const paid = i.status === 'paid';
  const grant = i.kind === 'grant';
  const earnings = i.route === 'earnings';
  if (!ordered(i) || (i.closedAt && (Date.parse(i.closedAt) < Date.parse(i.startsAt) || Date.parse(i.closedAt) > Date.parse(i.endsAt)))) return false;
  if (i.kind === 'renewal') {
    if (!i.deadlineAt || !i.deadlineLocal || Date.parse(i.deadlineAt) !== Date.parse(i.startsAt) + graceMs
      || !matchesLocal(i.deadlineAt, i.deadlineLocal, i.timezone)
      || !['grace','paid','expired','pending','canceled'].includes(i.status)) return false;
  } else if (i.deadlineAt || i.deadlineLocal || earnings ||
    !(grant ? ['scheduled','grant','expired'] : ['paid','pending','failed']).includes(i.status)) return false;
  if (paid && (!i.paidAt || Date.parse(i.paidAt) < Date.parse(i.startsAt) ||
    (i.deadlineAt ? Date.parse(i.paidAt) >= Date.parse(i.deadlineAt) : Date.parse(i.paidAt) > Date.parse(i.startsAt) + firstPaymentMs))) return false;
  return (grant ? i.dueMinor === 0 && !i.taxMinor : i.dueMinor > i.taxMinor)
    && paid === !!i.route && paid === !!i.paidAt && i.collectedMinor === (paid ? i.dueMinor : 0)
    && i.websiteMinor === (i.route === 'website' ? i.dueMinor : 0)
    && i.earningsDeductedMinor === (earnings ? i.dueMinor : 0)
    && (earnings ? i.remainingAfterDeductionMinor !== null || i.review
      : i.remainingAfterDeductionMinor === null && !i.payoutBatchIds.length);
}
export function timely(i: RecordView, now: number) {
  const start = Date.parse(i.startsAt);
  if (i.kind === 'grant') return i.status === (now < start ? 'scheduled' : now < Date.parse(i.closedAt ?? i.endsAt) ? 'grant' : 'expired');
  if (now < start || (i.paidAt && Date.parse(i.paidAt) > now)) return false;
  if (i.status === 'expired') return !!i.deadlineAt && now >= Date.parse(i.deadlineAt);
  return i.status !== 'grace' || (!!i.deadlineAt && now < Date.parse(i.deadlineAt) && !i.closedAt);
}

const consent = z.strictObject({ consentId: id, version, invoiceId: id, expectedAttempt: minor, route: z.literal('website') });
export const InvoiceLine = z.strictObject({
  ...record, version, month: minor.max(120000), currentRoute: method.nullable(), eligibleMinor: minor.nullable(),
  shortfallMinor: minor.nullable(), collection: Collection.nullable(), websiteConsent: consent.nullable(),
  actions: z.array(z.enum(['choose-invoice','web-payment'])).refine(unique),
}).refine(i => {
  const { collection: t, websiteConsent: c } = i;
  if (!validRecord(i) || (i.month > 0) !== (i.kind === 'renewal')) return false;
  if (t && (t.invoiceId !== i.invoiceId || (i.kind === 'first' && (t.route !== 'website' || t.number !== 1))
    || i.kind === 'grant' || (t.status === 'review' && !i.review))) return false;
  if ((i.status === 'paid') !== (t?.status === 'settled') || (i.route && i.route !== t?.route)
    || (i.status === 'pending') !== (t?.status === 'pending' || t?.status === 'review')
    || (i.status === 'failed' && t?.status !== 'failed')) return false;
  if (i.status !== 'grace' || i.review) return !i.actions.length && !c && i.eligibleMinor === null
    && i.shortfallMinor === (i.status === 'paid' ? 0 : null)
    && (!i.currentRoute || (i.status === 'pending' && i.currentRoute === t?.route) || (i.status === 'grace' && i.review));
  if (i.currentRoute === 'earnings' && i.eligibleMinor === null) return i.shortfallMinor === null && !i.actions.length && !c;
  if (!i.currentRoute || i.eligibleMinor === null || (i.currentRoute === 'website' && i.eligibleMinor !== 0)
    || i.shortfallMinor !== Math.max(0, i.dueMinor - i.eligibleMinor)) return false;
  if (c && (i.currentRoute !== 'website' || c.invoiceId !== i.invoiceId || c.expectedAttempt !== (t?.number ?? 0)
    || (t && (t.consentId === c.consentId || t.consentVersion >= c.version)))) return false;
  return !i.actions.includes('web-payment') || !!c;
});
export type InvoiceLine = z.infer<typeof InvoiceLine>;
export function matchesAgreement(i: InvoiceLine, a: Agreement, asOf: string) {
  const p = a.quote.premium;
  if (!p || i.agreementId !== a.agreementId || i.timezone !== a.quote.timezone || !timely(i, Date.parse(asOf))) return false;
  if (p.kind === 'grant') return i.kind === 'grant' && i.startsAt === p.coverage.startsAt && i.endsAt === p.coverage.endsAt;
  const price = p.schedule[Math.min(i.month, p.schedule.length - 1)];
  return !!price && i.kind !== 'grant' && price.totalMinor === i.dueMinor && price.taxMinor === i.taxMinor
    && billingMatches(p.anchor, i.month, i.startsAt) && billingMatches(p.anchor, i.month + 1, i.endsAt);
}
const view = { owner: Maker, asOf: instant, agreement: Agreement, invoice: InvoiceLine };
function consistent(v: { owner: Maker; asOf: string; agreement: Agreement; invoice: InvoiceLine }) {
  return ownsAgreement(v.owner, v.agreement, v.asOf) && matchesAgreement(v.invoice, v.agreement, v.asOf);
}
export const Invoice = z.strictObject(view).refine(consistent);
export type Invoice = z.infer<typeof Invoice>;
export const Enrollment = z.strictObject({ ...view,
  receipt: z.strictObject({ agreementId: id, invoiceId: id, status: z.enum(['granted','settled','failed','reconcile']) }),
}).refine(v => consistent(v) && v.invoice.kind !== 'renewal' && v.receipt.invoiceId === v.invoice.invoiceId
  && v.receipt.agreementId === v.agreement.agreementId && (v.invoice.kind === 'grant'
    ? v.receipt.status === 'granted' : v.receipt.status === (v.invoice.status === 'paid' ? 'settled' :
      v.invoice.status === 'pending' ? 'reconcile' : 'failed')));
export type Enrollment = z.infer<typeof Enrollment>;

// The receipt belongs to the command. The invoice shows the latest attempt.
// Only verified failure can have released the invoice for a later attempt.
export const Payment = z.strictObject({ ...view, expectedVersion: version,
  receipt: z.strictObject({ invoiceId: id, attemptId: id, status: z.enum(['pending','settled','failed','review']) }),
  originalAttempt: Collection.optional(),
}).refine(v => {
  const { invoice: i, receipt: r, originalAttempt: prior } = v;
  const latest = i.collection;
  if (!consistent(v) || i.kind !== 'renewal' || i.version <= v.expectedVersion || r.invoiceId !== i.invoiceId
    || !latest) return false;
  const attempt = prior ?? latest;
  if (attempt.attemptId !== r.attemptId || (r.status !== 'pending' && r.status !== attempt.status)) return false;
  if (!prior) return latest.route === 'website' || (r.status === 'settled' && i.route === 'earnings');
  return prior.invoiceId === i.invoiceId && prior.route === 'website' && prior.status === 'failed'
    && prior.attemptId !== latest.attemptId && prior.number < latest.number
    && prior.consentId !== latest.consentId && prior.consentVersion < latest.consentVersion
    && prior.consentId !== i.websiteConsent?.consentId;
});
export type Payment = z.infer<typeof Payment>;
