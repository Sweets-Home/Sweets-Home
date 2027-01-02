import { z } from 'zod';
import { currency, id, instant, method, minor, ordered, periodKind, scope, span, timelineStatus, unique, version } from './terms';
import { record, timely, validRecord } from './invoice';

const validScope = (v: { marketId: string | null; makerId: string | null }) => !v.makerId || !!v.marketId;
const audience = { marketId: id.nullable(), makerId: id.nullable() };
export const CatalogTarget = z.strictObject({ actorId: id, role: z.enum(['ADM','OWN']), ...audience }).refine(validScope);
export type CatalogTarget = z.infer<typeof CatalogTarget>;
const window = { currency, regularMinor: z.literal(2999), opensAt: instant, endsAt: instant, qualifiesFrom: instant, qualifiesUntil: instant };
export const OfferTerms = z.discriminatedUnion('kind', [
  z.strictObject({ ...window, kind: z.literal('paid'), introMinor: z.literal(1999), introMonths: z.literal(3) }),
  z.strictObject({ ...window, kind: z.literal('grant'), freeMonths: version.max(120000), grantStartsAt: instant, grantEndsAt: instant }),
]).refine(t => Math.max(Date.parse(t.opensAt), Date.parse(t.qualifiesFrom)) < Math.min(Date.parse(t.endsAt), Date.parse(t.qualifiesUntil))
  && (t.kind === 'paid' || (Date.parse(t.endsAt) <= Date.parse(t.grantStartsAt) && Date.parse(t.grantStartsAt) < Date.parse(t.grantEndsAt))));
const reason = z.string().trim().min(1).max(500).regex(/^[^\u0000]*$/);
const decision = z.enum(['approve','reject','publish','retire']);
export const Draft = z.strictObject({ offerRef: id, reason, expectedVersion: minor.max(2147483646), terms: OfferTerms });
export type Draft = z.infer<typeof Draft>;
export const Decision = z.strictObject({ action: decision, reason });
export type Decision = z.infer<typeof Decision>;
const refs = { offerRef: id, offerId: id, version: version.max(2147483647) };
function allowsAction(row: { stage: string; approvedBy: string | null }, action: Decision['action']) {
  if (action === 'approve' || action === 'reject') return row.stage === 'draft' && row.approvedBy === null;
  return !!row.approvedBy && ((action === 'publish' && row.stage === 'approved') || (action === 'retire' && row.stage === 'published'));
}
export const Offer = z.strictObject({ ...audience, ...refs, terms: OfferTerms, authorId: id, approvedBy: id.nullable(),
  stage: z.enum(['draft','approved','rejected','published','retired']), actions: z.array(decision).refine(unique) })
  .refine(r => validScope(r) && (r.terms.kind !== 'grant' || !!r.makerId) && r.authorId !== r.approvedBy
    && (r.stage === 'draft' || r.stage === 'rejected') === !r.approvedBy && r.actions.every(action => allowsAction(r, action)));
export type Offer = z.infer<typeof Offer>;
export function canDecide(t: CatalogTarget, o: Offer, action: Decision['action']) {
  return t.role === 'OWN' && t.actorId !== o.authorId && t.marketId === o.marketId && t.makerId === o.makerId
    && (action !== 'publish' || o.approvedBy === t.actorId) && o.actions.includes(action) && allowsAction(o, action);
}
export const Catalog = z.strictObject({ owner: CatalogTarget, asOf: instant, items: z.array(Offer) })
  .refine(c => {
    const latest = new Map<string, number>();
    for (const i of c.items) latest.set(i.offerRef, Math.max(latest.get(i.offerRef) ?? 0, i.version));
    return unique(c.items.map(i => i.offerId)) && unique(c.items.map(i => i.offerRef + ':' + i.version))
      && c.items.every(i => i.makerId === c.owner.makerId && i.marketId === c.owner.marketId
        && i.actions.every(a => latest.get(i.offerRef) === i.version && canDecide(c.owner, i, a) && (a === 'retire'
          || Date.parse(c.asOf) < Math.min(Date.parse(i.terms.endsAt), Date.parse(i.terms.qualifiesUntil)))));
  });
export const OfferReceipt = z.strictObject({ owner: CatalogTarget,
  receipt: z.strictObject({ ...refs, action: z.enum(['draft', ...decision.options]) }) })
  .refine(r => (r.owner.role === 'ADM') === (r.receipt.action === 'draft'));

export const FinanceTarget = z.strictObject({ actorId: id, ...scope, role: z.literal('FIN') });
export type FinanceTarget = z.infer<typeof FinanceTarget>;
export const SupportTarget = z.strictObject({ actorId: id, ...scope, role: z.literal('SUP') });
export type SupportTarget = z.infer<typeof SupportTarget>;
export const SupportHistory = z.strictObject({ owner: SupportTarget, timeline: z.array(z.strictObject({ at: instant, status: timelineStatus })) });
const findingReason = z.enum([
  'duplicate_success','unmatched_success','stale_consent','expired_uncertainty','unmatched_claim',
  'coverage_mismatch','allocation_mismatch','journal_mismatch','contradictory_result','invalid_evidence',
  'claim_mismatch','review_pending','evidence_reused','invalid_time','after_deadline','after_cancellation',
  'first_anchor','coverage_conflict','anchor_changed_before_dispatch','unverified_response','review_timing',
  'post_settlement_refund','other_review',
]);
export const Explanation = z.enum(['checking_consent','checking_allocation','awaiting_provider_confirmation',
  'confirming_duplicate','referred_for_approved_remedy']);
export type Explanation = z.infer<typeof Explanation>;
const finding = { invoiceId: id, evidenceId: id, reason: findingReason, version };
export const Finding = z.strictObject({ ...finding, openedAt: instant, ageSeconds: minor, nextAction: z.literal('investigate'),
  status: z.enum(['open','investigating']) }).refine(r => (r.status === 'open') === (r.version === 1));
export type Finding = z.infer<typeof Finding>;
const cursor = z.string().regex(/^[0-9a-f]{64}$/);
export const Query = z.strictObject({ cursor: cursor.optional(), limit: version.max(50).optional() });
export type Query = z.infer<typeof Query>;
const findings = z.array(Finding).refine(items => unique(items.map(i => [i.invoiceId,i.evidenceId,i.reason].join('/'))));
const age = (f: Finding, at: string) => f.ageSeconds === Math.max(0, Math.floor((Date.parse(at) - Date.parse(f.openedAt)) / 1000));
export const Exceptions = z.strictObject({ owner: FinanceTarget, asOf: instant, items: findings, nextCursor: cursor.nullable() })
  .refine(v => v.items.length <= 50 && v.items.every(i => age(i, v.asOf)) && (!v.nextCursor || !!v.items.length));
export const Investigation = z.strictObject({ owner: FinanceTarget, receipt: z.strictObject({ ...finding, id, status: z.literal('investigating') }) });
const attempt = z.strictObject({ invoiceId: id, attemptId: id, number: version, route: method, consentId: id, consentVersion: version.nullable(),
  startedAt: instant, decidedAt: instant.nullable(), outcome: z.enum(['settled','failed']).nullable(), resultId: id.nullable(),
  evidenceId: id.nullable(), journalId: id.nullable(), verified: z.boolean() })
  .refine(a => (!a.verified || (!!a.consentVersion && !!a.outcome && !!a.evidenceId))
    && (!!a.outcome === !!a.resultId) && (!!a.outcome === !!a.decidedAt) && (a.outcome === 'settled') === !!a.journalId
    && (!a.decidedAt || Date.parse(a.startedAt) <= Date.parse(a.decidedAt)));
const allocation = z.strictObject({ invoiceId: id, allocationId: id, payableId: id, orderId: id, amountMinor: version,
  offsetMinor: minor, verified: z.boolean(), batchId: id.nullable(), payoutMinor: minor.nullable() })
  .refine(a => !a.verified || (!!a.batchId === (a.payoutMinor !== null)));
const totals = z.strictObject({ foodPayableMinor: z.int().nullable(), foodTaxMinor: z.int().nullable(),
  earningsDeductedMinor: z.int(), websiteMinor: z.int(), subscriptionRevenueMinor: z.int(), subscriptionTaxMinor: z.int() });
export const Reconciliation = z.strictObject({
  owner: FinanceTarget, asOf: instant, ...record, periodId: id.nullable(), balanced: z.boolean(), totals,
  periods: z.array(z.strictObject({ ...span, kind: periodKind, proofId: id, closureId: id.nullable() }).refine(ordered)).nullable(),
  attempts: z.array(attempt), allocations: z.array(allocation), exceptions: findings,
  investigations: z.array(z.strictObject({ ...finding, explanation: Explanation, at: instant })),
}).refine(r => {
  const t = r.totals;
  if (!validRecord(r) || !timely(r, Date.parse(r.asOf)) || (!r.review && (!r.balanced || r.exceptions.length || !r.periods))
    || (r.periods === null) !== (t.foodPayableMinor === null) || (r.periods === null) !== (t.foodTaxMinor === null)
    || !unique(r.attempts.map(a => a.attemptId)) || !unique(r.attempts.map(a => String(a.number)))
    || !unique(r.allocations.map(a => a.allocationId)) || !r.exceptions.every(f => age(f, r.asOf))
    || [...r.attempts,...r.allocations,...r.exceptions,...r.investigations].some(i => i.invoiceId !== r.invoiceId)) return false;
  if (r.attempts.some(a => a.verified && (!r.balanced || !r.periods))) return false;
  if (!r.balanced) return r.review;
  const paid = r.attempts.filter(a => a.outcome === 'settled');
  return paid.length === (r.route ? 1 : 0) && (!r.route || (paid[0].route === r.route && paid[0].decidedAt === r.paidAt))
    && t.websiteMinor === r.websiteMinor && t.earningsDeductedMinor === r.earningsDeductedMinor
    && t.subscriptionTaxMinor === (r.route ? r.taxMinor : 0) && t.subscriptionRevenueMinor === r.collectedMinor - t.subscriptionTaxMinor
    && r.allocations.every(a => a.verified && (!a.batchId || r.payoutBatchIds.includes(a.batchId)))
    && r.allocations.reduce((n, a) => n + BigInt(a.amountMinor), 0n) === BigInt(r.earningsDeductedMinor);
});

export type OfferTerms = z.infer<typeof OfferTerms>;
export type Catalog = z.infer<typeof Catalog>;
export type OfferReceipt = z.infer<typeof OfferReceipt>;
export type SupportHistory = z.infer<typeof SupportHistory>;
export type Exceptions = z.infer<typeof Exceptions>;
export type Investigation = z.infer<typeof Investigation>;
export type Reconciliation = z.infer<typeof Reconciliation>;
