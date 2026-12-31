import { z } from 'zod';
import {
  Agreement, billingMatches, graceMs, id, instant, locale, Maker, matchesLocal, method, minor, ordered, ownsAgreement,
  periodKind, revision, same, span, timelineStatus, unique, version, zone, currency,
} from './terms';
import { InvoiceLine, matchesAgreement } from './invoice';

const scheduled = { amountMinor: version, dueAt: instant, route: method };
const forecast = z.strictObject({ cutoffAt: instant, runAt: instant, version: revision, batchId: id, netMinor: version })
  .refine(p => Date.parse(p.cutoffAt) < Date.parse(p.runAt));
const summary = {
  owner: Maker, asOf: instant, version, plan: z.enum(['basic','premium','review']),
  benefits: z.array(z.enum(['premium_volume','premium_referral','weekly_cycle'])).refine(unique),
  period: z.strictObject({ ...span, kind: periodKind, invoiceId: id }).refine(ordered).nullable(),
  agreement: Agreement.nullable(), invoice: InvoiceLine.nullable(),
  awaitingInvoice: z.strictObject({ ...scheduled, deadlineAt: instant, deadlineLocal: instant,
    canStillSettle: z.enum(['manual','earnings']) }).nullable(),
  renewal: z.strictObject({ ...scheduled, pendingReconciliation: z.boolean(), effectiveAt: instant }).nullable(),
  eligibleMinor: minor.nullable(), payoutCycle: z.strictObject({ cadence: z.enum(['weekly','fortnightly']), version: revision }).nullable(),
  nextPayout: forecast.nullable(), nextCutoffAt: instant.nullable(), nextRunAt: instant.nullable(),
  actions: z.array(z.enum(['quote','future','invoice','revoke','cancel'])).refine(unique),
};
const snapshot = z.strictObject(summary);
export type Summary = z.infer<typeof snapshot>;
function validSummary(s: Summary) {
  const { agreement: a, invoice: i, period: p, awaitingInvoice: wait, renewal, actions } = s;
  const now = Date.parse(s.asOf);
  if (!!s.nextCutoffAt !== !!s.nextRunAt || (s.nextCutoffAt && s.nextRunAt && Date.parse(s.nextCutoffAt) >= Date.parse(s.nextRunAt))
    || (s.nextPayout && Date.parse(s.nextPayout.runAt) < now)) return false;
  if ((s.plan === 'premium') !== !!p || (!p && s.benefits.length) || (s.plan === 'review' && actions.length)) return false;
  if (!i || !a) return !i && !a && !p && !wait && !renewal && actions.every(x => x === 'quote');
  if (!ownsAgreement(s.owner, a, s.asOf) || !matchesAgreement(i, a, s.asOf)) return false;
  if (i.status === 'grace' && !i.review && i.currentRoute === 'earnings' && s.eligibleMinor !== i.eligibleMinor) return false;
  // A disputed failure hides eligibility but leaves the maker's stop rights
  // intact. The action check below permits only cancellation or revocation.
  if (i.status === 'grace' && !i.review && i.eligibleMinor === null && actions.length) return false;
  // Cancellation cuts off unpaid grace before the website claim is resolved.
  // Revocation alone also clears renewal, but keeps the Premium grace period.
  const stopped = i.status === 'pending' && i.kind === 'renewal' && s.plan === 'basic' && !renewal && !actions.length;
  const grace = !stopped && (i.status === 'pending' || i.status === 'grace') && i.deadlineAt && now < Date.parse(i.deadlineAt);
  const active = grace || (['paid','grant'].includes(i.status) && now < Date.parse(i.closedAt ?? i.endsAt));
  if (s.plan !== 'review' && !!active !== !!p) return false;
  if (p && (p.invoiceId !== i.invoiceId || now < Date.parse(p.startsAt) || now >= Date.parse(p.endsAt)
    || p.kind !== (grace ? 'grace' : i.status) || p.endsAt !== (grace ? i.deadlineAt : i.closedAt ?? i.endsAt)
    || p.startsAt !== (i.paidAt ?? i.startsAt))) return false;
  if (actions.includes('invoice') !== i.actions.includes('choose-invoice')
    || (actions.includes('quote') && (active || wait || i.status === 'pending' || i.status === 'scheduled'))
    || (actions.some(x => x !== 'quote') && (i.kind === 'grant' || (!active && !wait && i.status !== 'pending')))
    || ((i.status === 'pending' || i.review) && actions.some(x => x !== 'cancel' && x !== 'revoke'))) return false;
  const terms = a.quote.premium;
  if (!terms || (terms.kind === 'grant' && (wait || renewal))) return false;
  const price = (month: number) => terms.schedule[Math.min(month, terms.schedule.length - 1)]?.totalMinor;
  if (wait && (i.status !== 'paid' || !!i.closedAt || i.endsAt !== wait.dueAt || price(i.month + 1) !== wait.amountMinor
    || now < Date.parse(wait.dueAt) || now >= Date.parse(wait.deadlineAt)
    || Date.parse(wait.deadlineAt) !== Date.parse(wait.dueAt) + graceMs
    || !matchesLocal(wait.deadlineAt, wait.deadlineLocal, i.timezone)
    || (wait.canStillSettle === 'earnings' && wait.route !== 'earnings'))) return false;
  const month = i.month + (wait ? 2 : 1);
  return !renewal || (!!(active || wait || i.status === 'pending') && renewal.amountMinor === price(month)
    && billingMatches(terms.anchor, month, renewal.dueAt) && Date.parse(renewal.effectiveAt) <= Date.parse(renewal.dueAt)
    && (renewal.pendingReconciliation || (i.status !== 'pending' && !(i.status === 'grace' && i.review)))
    && (!renewal.pendingReconciliation || i.status === 'pending' || i.review));
}
export const Summary = snapshot.refine(validSummary);
const deduction = z.strictObject({ invoiceId: id, at: instant, amountMinor: z.int().negative(),
  remainingMinor: minor.nullable(), payoutBatchIds: z.array(id).refine(unique) });
export const Statement = snapshot.extend({
  agreements: z.array(Agreement), invoices: z.array(InvoiceLine), deductions: z.array(deduction),
  timeline: z.array(z.strictObject({ invoiceId: id.nullable(), at: instant, status: timelineStatus })),
}).refine(s => {
  if (!validSummary(s) || !unique(s.invoices.map(i => i.invoiceId)) || !unique(s.agreements.map(a => a.agreementId))
    || !unique(s.deductions.map(d => d.invoiceId)) || !!s.invoices.length !== !!s.invoice) return false;
  const agreements = new Map(s.agreements.map(a => [a.agreementId, a]));
  const invoices = new Map(s.invoices.map(i => [i.invoiceId, i]));
  if (s.invoice && !same(s.invoice, invoices.get(s.invoice.invoiceId))) return false;
  if (s.agreement && !same(s.agreement, agreements.get(s.agreement.agreementId))) return false;
  if (s.agreements.some(a => !ownsAgreement(s.owner, a, s.asOf)) || agreements.size !== new Set(s.invoices.map(i => i.agreementId)).size) return false;
  const debits = new Map(s.deductions.map(d => [d.invoiceId, d]));
  return unique(s.invoices.map(i => String(Date.parse(i.startsAt)))) && s.invoices.every(i => {
    const a = agreements.get(i.agreementId);
    if (!a || !matchesAgreement(i, a, s.asOf) || (i.invoiceId !== s.invoice?.invoiceId && (i.actions.length || i.websiteConsent || i.status === 'grace'))) return false;
    const d = debits.get(i.invoiceId);
    return i.route !== 'earnings' ? !d : !!d && d.at === i.paidAt && d.amountMinor === -i.earningsDeductedMinor
      && d.remainingMinor === i.remainingAfterDeductionMinor && same(d.payoutBatchIds, i.payoutBatchIds);
  }) && s.deductions.every(d => invoices.has(d.invoiceId))
    && s.timeline.every(t => (!t.invoiceId || invoices.has(t.invoiceId)) && Date.parse(t.at) <= Date.parse(s.asOf));
});
export type Statement = z.infer<typeof Statement>;

// P06-14 structured details. Text is localized by the consumer. A notice never
// carries a payment capability, link, or authority to mutate the named invoice.
const reminder = { currency, shortfallMinor: version, dueMinor: version, deadlineLocal: instant };
const detail = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('subscription.payment'), amountMinor: version, currency }),
  z.strictObject({ kind: z.literal('subscription.activation'), endsLocal: instant }),
  z.strictObject({ kind: z.literal('subscription.next_amount'), amountMinor: version, currency, dueLocal: instant }),
  z.strictObject({ kind: z.literal('subscription.route'), effectiveLocal: instant, route: z.enum(['earnings','website','cancel']) }),
  z.strictObject({ kind: z.literal('subscription.cancellation'), effectiveLocal: instant }),
  z.strictObject({ kind: z.literal('subscription.expiry'), endedLocal: instant }),
  z.strictObject({ kind: z.enum(['subscription.shortfall','subscription.website']), ...reminder }),
]);
export const Notice = z.strictObject({ id, invoiceId: id.nullable(), locale, at: instant, timezone: zone, detail }).refine(n => {
  const d = n.detail;
  if (!n.invoiceId && d.kind !== 'subscription.cancellation' && d.kind !== 'subscription.route') return false;
  if ('shortfallMinor' in d && (d.shortfallMinor > d.dueMinor || (d.kind === 'subscription.website' && d.shortfallMinor !== d.dueMinor)
    || Date.parse(d.deadlineLocal) <= Date.parse(n.at))) return false;
  return Object.entries(d).every(([key, value]) => !key.endsWith('Local')
    || (typeof value === 'string' && matchesLocal(value, value, n.timezone)));
});
export const Notices = z.strictObject({ owner: Maker, asOf: instant, notices: z.array(Notice) })
  .refine(v => unique(v.notices.map(n => n.id)) && v.notices.every(n => Date.parse(n.at) <= Date.parse(v.asOf)));

export type Notice = z.infer<typeof Notice>;
export type Notices = z.infer<typeof Notices>;
