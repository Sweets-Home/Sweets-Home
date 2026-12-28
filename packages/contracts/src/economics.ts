import { localDayRange, localTimeWithOffset, MAKER_RATE_SCHEDULE_VERSION, marketplaceBps } from '@sah/domain';
import { z } from 'zod';

const id = z.uuid().toLowerCase();
const text = z.string().min(1);
const instant = z.iso.datetime({ offset: true });
const version = z.int().positive();
const count = z.int().nonnegative();
const signed = z.int();
const bps = count.max(10000);
const currency = z.string().regex(/^[A-Z]{3}$/);
const plan = z.enum(['premium', 'basic']);
const source = z.enum(['marketplace', 'acquired']);
const min = version.max(1_000_000);
const thresholds = z.tuple([min, min]).refine(([first, second]) => first < second);
const monday = z.iso.date().refine(day => new Date(day + 'T00:00Z').getUTCDay() === 1);
const reason = z.string().trim().min(1).max(500).regex(/^[^\u0000]*$/);
const unique = (values: string[]) => new Set(values).size === values.length;
const sum = (values: number[]) => values.reduce((n, v) => n + BigInt(v), 0n);
const nextMonday = (start: string) => new Date(Date.parse(start) + 7 * 86400000).toISOString().slice(0, 10);

// Link exchange is a POST. These fields belong only in the signup flow or the maker's private view.
export const ReferralContextId = z.string().regex(/^sah_ref_[a-f0-9]{64}$/);
const linkToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const shareUrl = z.string().refine(value => {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      && !url.username && !url.password && !url.search && !url.hash && /^\/(en|ar)\/r\/[A-Za-z0-9_-]{43}$/.test(url.pathname);
  } catch { return false; }
});
export const ResolveReferral = z.strictObject({ linkToken, contextId: ReferralContextId.optional() });
export type ResolveReferral = z.infer<typeof ResolveReferral>;
export const ResolvedReferral = z.union([
  z.strictObject({ makerId: id, contextId: ReferralContextId, expiresAt: instant }),
  z.strictObject({ makerId: id, contextId: z.null(), expiresAt: z.null() }),
]);
export type ResolvedReferral = z.infer<typeof ResolvedReferral>;
export const ReferralLink = z.strictObject({ linkId: id, shareUrl: shareUrl.nullable() });
export type ReferralLink = z.infer<typeof ReferralLink>;
export const LinkReason = z.strictObject({ reason });
export type LinkReason = z.infer<typeof LinkReason>;
export const RevokedLink = z.strictObject({ linkId: id, status: z.literal('revoked') });
const listedLink = ReferralLink.extend({ purpose: z.literal('storefront'), issuedAt: instant });
export const ReferralLinks = z.strictObject({ links: z.array(z.discriminatedUnion('status', [
  listedLink.extend({ status: z.literal('active'), revokedAt: z.null() }),
  listedLink.extend({ status: z.literal('revoked'), revokedAt: instant, shareUrl: z.null() }),
])).max(50) }).refine(({ links }) => unique(links.map(l => l.linkId)) && links.filter(l => l.status === 'active').length <= 1);
export type ReferralLinks = z.infer<typeof ReferralLinks>;

const scope = z.enum(['local_area', 'region', 'country', 'global']);
const scopeFields = { scope, scopeId: text.max(100) };
function validScope(v: { scope: string; scopeId: string }) {
  if (v.scope === 'global') return v.scopeId === 'global';
  if (v.scope === 'local_area') return id.safeParse(v.scopeId).success;
  return (v.scope === 'country' ? /^[A-Z]{2}$/ : /^[A-Z]{2}-[A-Z0-9-]+$/).test(v.scopeId);
}
export const TierScope = z.strictObject(scopeFields).refine(validScope);
export type TierScope = z.infer<typeof TierScope>;
export const PublishTierPolicy = z.strictObject({
  ...scopeFields, thresholds, effectiveAt: instant.optional(), immediateException: z.boolean().optional(), expectedVersion: count, reason,
}).refine(validScope);
export type PublishTierPolicy = z.infer<typeof PublishTierPolicy>;
const terms = { policyId: id, effectiveAt: instant, timezone: text };
const local = { effectiveAt: instant, timezone: text, effectiveLocal: z.iso.datetime({ offset: true, precision: -1 }) };
function localMatches(v: { effectiveAt: string; effectiveLocal: string; timezone: string }) {
  try { return localTimeWithOffset(new Date(v.effectiveAt), v.timezone) === v.effectiveLocal; }
  catch { return false; }
}
const region = { marketId: id, name: text, timezone: text };
const makerPolicy = z.strictObject({ ...terms, ...local, thresholds, version, scope, noticeAt: instant.nullable() }).refine(localMatches);
export const MakerTierPolicy = z.strictObject({
  current: makerPolicy.nullable(), scheduled: z.array(makerPolicy), noticeAt: instant.nullable(),
}).refine(row => row.noticeAt === ((row.scheduled[0] ?? row.current)?.noticeAt ?? null)
  && unique([...(row.current ? [row.current] : []), ...row.scheduled].map(p => p.policyId)));
export type MakerTierPolicy = z.infer<typeof MakerTierPolicy>;
export const TierPolicyHistory = z.strictObject({
  ...scopeFields, currentVersion: count, markets: z.array(z.strictObject(region)).min(1),
  policies: z.array(z.strictObject({ ...terms, thresholds, version, immediateException: z.boolean(), authorId: id,
    reason: text, createdAt: instant })).max(100),
}).refine(row => validScope(row) && row.policies.length === Math.min(row.currentVersion, 100)
  && row.policies.every((p, i) => p.version === row.currentVersion - i)
  && unique(row.policies.map(p => p.policyId)) && unique(row.markets.map(m => m.marketId))
  && (row.scope !== 'local_area' || row.markets.every(m => m.marketId === row.scopeId.toLowerCase())));
export type TierPolicyHistory = z.infer<typeof TierPolicyHistory>;
export const TierPolicyReceipt = z.strictObject({
  ...terms, version, markets: z.array(z.strictObject({ ...region, ...local, previous: thresholds.nullable() }).refine(localMatches)),
}).refine(row => unique(row.markets.map(m => m.marketId)));
export type TierPolicyReceipt = z.infer<typeof TierPolicyReceipt>;
export const TierPolicyNotice = z.strictObject({
  policyId: id, scope, previousThresholds: thresholds.nullable(), thresholds, ...local, agreementVersion: text.nullable(),
}).refine(localMatches);
export type TierPolicyNotice = z.infer<typeof TierPolicyNotice>;

export const EconomicsScope = z.strictObject({ makerId: id, marketId: id, currency });
export type EconomicsScope = z.infer<typeof EconomicsScope>;
const pagination = { version: version.max(999999999).optional(), limit: version.max(50).optional(), cursor: id.optional() };
export const EconomicsQuery = z.union([
  z.strictObject({ week: monday, ...pagination, ...EconomicsScope.shape }), z.strictObject({ week: monday, ...pagination }),
]);
export type EconomicsOptions = { version?: number; limit?: number; cursor?: string } & Partial<EconomicsScope>;
const weekPolicy = z.strictObject({ policyId: id, effectiveAt: instant, thresholds, version, noticeAt: instant.nullable(),
  basicBps: bps, premiumBps: bps });
const week = {
  ...EconomicsScope.shape, timezone: text, week: monday, localStart: monday, startsAt: instant, endsAt: instant, asOf: instant,
  marketplace: count, acquired: count, qualified: count, plan: plan.nullable(), policyId: id,
  schedule: z.literal(MAKER_RATE_SCHEDULE_VERSION), thresholds, highestTierReached: z.boolean(), unitsToNextTier: count,
  earnedBps: bps.nullable(), benefitWeek: monday.nullable(), benefitStartsAt: instant.nullable(), benefitEndsAt: instant.nullable(),
};
const closed = { state: z.literal('closed'), weekId: id, version };
const provisional = { state: z.literal('provisional'), weekId: z.null(), version: z.literal(0) };
const weekShape = z.strictObject({ ...week, state: z.enum(['closed', 'provisional']), policies: z.array(weekPolicy) });
function coherentWeek(w: z.infer<typeof weekShape>) {
  const opening = w.policies.find(p => p.policyId === w.policyId);
  if (!opening || w.localStart !== w.week || w.marketplace + w.acquired !== w.qualified
    || !unique(w.policies.map(p => p.policyId)) || opening.thresholds.join() !== w.thresholds.join()) return false;
  const next = w.thresholds.find(n => n > w.qualified);
  if ((next === undefined) !== w.highestTierReached || (next ? next - w.qualified : 0) !== w.unitsToNextTier) return false;
  try {
    // Check the reported rate against the versioned domain schedule, never price or post a sale here.
    if (!w.policies.every(p => p.basicBps === marketplaceBps('basic', w.qualified, p.thresholds)
      && p.premiumBps === marketplaceBps('premium', w.qualified, p.thresholds))) return false;
    const boundary = (day: string) => +localDayRange(day, w.timezone).from;
    if (Date.parse(w.startsAt) !== boundary(w.week) || Date.parse(w.endsAt) !== boundary(nextMonday(w.week))
      || (w.state === 'closed') !== (Date.parse(w.asOf) >= Date.parse(w.endsAt))) return false;
    if (!w.plan) return [w.benefitWeek, w.benefitStartsAt, w.benefitEndsAt, w.earnedBps].every(v => v === null);
    const label = w.plan === 'basic' ? nextMonday(w.week) : w.week;
    return w.benefitWeek === label && !!w.benefitStartsAt && !!w.benefitEndsAt
      && Date.parse(w.benefitStartsAt) === boundary(label) && Date.parse(w.benefitEndsAt) === boundary(nextMonday(label))
      && w.earnedBps === (w.plan === 'basic' ? opening.basicBps : opening.premiumBps);
  } catch { return false; }
}

const correction = z.strictObject({
  lineId: id, version, plan: plan.nullable(), qualifyingWeekId: id, benefitWeekId: id,
  policyId: id.nullable(), retainedBasisMinor: count, targetBps: bps, targetCommissionMinor: count,
  makerDeltaMinor: signed, state: z.enum(['disputed', 'paid', 'allocated', 'awaiting_next_payout', 'finance_review', 'planned', 'zero']),
  batchId: id.nullable(), scheduledAt: instant.nullable(), runAt: instant.nullable(), actualBankArrivalAt: z.null(),
});
type Correction = z.infer<typeof correction>;
function posted(c: Correction) {
  return c.state === 'paid' || c.state === 'allocated' || c.state === 'awaiting_next_payout';
}
function coherentCorrection(c: Correction) {
  if (c.state === 'disputed') return true;
  const assigned = c.state === 'paid' || c.state === 'allocated';
  return (c.plan === null) === (c.policyId === null)
    && [c.batchId, c.scheduledAt, c.runAt].every(v => (v !== null) === assigned)
    && (c.state === 'zero') === (c.makerDeltaMinor === 0)
    && c.targetCommissionMinor <= c.retainedBasisMinor;
}
// An agreed price change that is settled and posted. `price_only` is an agreed discount that is owed although the new terms never applied.
const priceChange = z.strictObject({
  revisionId: id, version: version.min(2), outcome: z.enum(['activated', 'price_only']), appliedAt: instant,
  basisDeltaMinor: signed, commissionDeltaMinor: signed, deliveryDeltaMinor: signed, makerDeltaMinor: signed,
});
// Null when the sale has no commission record to add the difference to.
const revisedFigures = { revisedBasisMinor: count.nullable(), revisedCommissionMinor: count.nullable() };
const sale = z.strictObject({
  orderId: id, source: source.nullable(), currency, snapshotId: id.nullable(), confirmedAt: instant.nullable(),
  originalBps: bps.nullable(), originalCommissionMinor: count.nullable(), estimateBps: bps.nullable(),
  estimateCommissionMinor: count.nullable(), basisMinor: count.nullable(), retainedBasisMinor: count.nullable(),
  policyId: id.nullable(), confirmationPlan: plan.nullable(), qualified: z.boolean().nullable(),
  correctedCommissionMinor: signed.nullable(), postedAdjustmentMinor: signed, plannedCommissionMinor: count.nullable(),
  requiresReview: z.boolean(), corrections: z.array(correction),
  priceChange: z.strictObject({ changes: z.array(priceChange).min(1), ...revisedFigures }).optional(),
});
type Sale = z.infer<typeof sale>;
function coherentChange(s: Sale) {
  if (!s.priceChange) return true;
  const { changes, revisedBasisMinor, revisedCommissionMinor } = s.priceChange;
  if (s.basisMinor === null || s.originalCommissionMinor === null) {
    if (revisedBasisMinor !== null || revisedCommissionMinor !== null) return false;
  } else if (revisedBasisMinor === null || revisedCommissionMinor === null || revisedCommissionMinor > revisedBasisMinor
    || sum([s.basisMinor, ...changes.map(c => c.basisDeltaMinor)]) !== BigInt(revisedBasisMinor)
    || sum([s.originalCommissionMinor, ...changes.map(c => c.commissionDeltaMinor)]) !== BigInt(revisedCommissionMinor)) return false;
  return unique(changes.map(c => c.revisionId))
    && changes.every((c, i) => (!i || changes[i - 1].version < c.version)
      && sum([c.basisDeltaMinor, -c.commissionDeltaMinor, c.deliveryDeltaMinor]) === BigInt(c.makerDeltaMinor)
      && (c.outcome === 'activated' || c.basisDeltaMinor < 0 || c.deliveryDeltaMinor < 0));
}
function coherentSale(s: Sale) {
  const original = [s.source, s.confirmedAt, s.originalBps, s.originalCommissionMinor, s.estimateBps, s.estimateCommissionMinor, s.basisMinor];
  if (original.some(v => (v === null) !== (s.snapshotId === null))) return false;
  if (!s.requiresReview && (!s.snapshotId || !s.policyId || !s.confirmationPlan || s.correctedCommissionMinor === null)) return false;
  // Amendments can increase the product component without changing the original price snapshot.
  if (s.basisMinor !== null && s.originalCommissionMinor! > s.basisMinor) return false;
  if (s.source === 'acquired' && (s.corrections.length || ![800, 1000].includes(s.originalBps!))) return false;
  if (!unique(s.corrections.map(c => c.lineId)) || !s.corrections.every((c, i) => coherentCorrection(c)
    && (!i || s.corrections[i - 1].version < c.version)
    && (s.requiresReview || (c.state !== 'disputed' && c.state !== 'finance_review')))) return false;
  if ((s.corrections.at(-1)?.targetCommissionMinor ?? null) !== s.plannedCommissionMinor) return false;
  if (sum(s.corrections.filter(posted).map(c => c.makerDeltaMinor)) !== BigInt(s.postedAdjustmentMinor)) return false;
  if (!coherentChange(s)) return false;
  // A settled missing-item remedy can reduce the original commission independently of a tier posting.
  // Only a recorded price change can raise it.
  // Only Finance receives the journals needed to check the exact reduction.
  if (s.correctedCommissionMinor !== null) {
    const retained = BigInt(s.correctedCommissionMinor) + BigInt(s.postedAdjustmentMinor);
    if (s.originalCommissionMinor === null || retained < 0n || retained > BigInt(s.priceChange?.revisedCommissionMinor ?? s.originalCommissionMinor)) return false;
  }
  return true;
}
const makerPage = {
  ...week, policies: z.array(weekPolicy), orders: z.array(sale.refine(coherentSale)).max(50),
  adjustments: z.array(signed), nextCursor: id.nullable(),
};
export const MakerEconomics = z.discriminatedUnion('state', [
  z.strictObject({ ...makerPage, ...closed }), z.strictObject({ ...makerPage, ...provisional }),
]).refine(w => {
  if (!coherentWeek(w) || !unique(w.orders.map(s => s.orderId)) || w.orders.some(s => s.currency !== w.currency)) return false;
  if (!unique(w.orders.flatMap(s => s.snapshotId ? [s.snapshotId] : []))) return false;
  const counted = w.orders.filter(s => s.qualified);
  if (counted.length > w.qualified || counted.filter(s => s.source === 'marketplace').length > w.marketplace
    || counted.filter(s => s.source === 'acquired').length > w.acquired) return false;
  const lines = w.orders.flatMap(s => s.corrections);
  const deltas = lines.filter(posted).map(c => c.makerDeltaMinor);
  return unique(lines.map(c => c.lineId)) && deltas.length === w.adjustments.length
    && deltas.every((n, i) => n === w.adjustments[i]) && (!w.nextCursor || w.orders.length > 0);
});
export type MakerEconomics = z.infer<typeof MakerEconomics>;

const financeWeek = z.strictObject({
  ...week, ...closed, policies: z.array(weekPolicy.extend({ authorId: id })),
  members: z.array(z.strictObject({ orderId: id, source, qualificationId: id, policyId: id })),
}).refine(w => coherentWeek(w) && w.members.length === w.qualified && unique(w.members.map(m => m.orderId))
  && unique(w.members.map(m => m.qualificationId))
  && w.members.filter(m => m.source === 'marketplace').length === w.marketplace);
const financeCorrection = correction.extend({
  recalculationId: id, triggerEvent: id, inputVersion: version, applicationId: id, originalApplicationId: id.nullable(),
  recognizedCommissionMinor: count, priorAdjustmentMinor: signed, commissionDeltaMinor: signed,
  journalId: id.nullable(), adjustmentId: id.nullable(), position: version.nullable(), cutoffAt: instant.nullable(),
  payoutRef: text.nullable(), settlementAt: instant.nullable(), valid: z.boolean(), producerVerified: z.boolean(),
}).refine(c => {
  if (c.originalApplicationId === c.applicationId || c.valid !== (c.state !== 'disputed') || c.makerDeltaMinor !== -c.commissionDeltaMinor
    || sum([c.recognizedCommissionMinor, c.priorAdjustmentMinor, c.commissionDeltaMinor]) !== BigInt(c.targetCommissionMinor)) return false;
  return !c.valid || ([c.journalId, c.adjustmentId].every(v => (v !== null) === posted(c))
    && [c.position, c.cutoffAt].every(v => (v === null) === (c.batchId === null))
    && [c.payoutRef, c.settlementAt].every(v => (v !== null) === (c.state === 'paid')));
});
const review = z.strictObject({
  id, issue: z.enum(['tier_posting', 'ambiguous_source', 'unreconciled_totals', 'disputed_allocation']),
  reference: id, version, status: z.enum(['open', 'rechecking', 'resolved']),
  action: z.enum(['recheck_requested', 'investigate']).nullable(), reason: text, evidenceRef: text.nullable(),
  recordedAt: instant, actorId: id.nullable(),
});
const journal = z.strictObject({
  journalId: id, kind: text, providerRef: text.nullable(), commissionMinor: signed, makerMinor: signed, verified: z.boolean(),
});
const trace = sale.extend({
  makerId: id, marketId: id, entitlementId: id.nullable(), qualificationId: id.nullable(), qualificationReason: text.nullable(),
  priceChange: z.strictObject({ changes: z.array(priceChange.extend({ journalId: id })).min(1), ...revisedFigures }).optional(),
  corrections: z.array(financeCorrection), weeks: z.array(financeWeek), reviews: z.array(review), journals: z.array(journal),
  adjustmentEvidence: z.array(z.strictObject({ adjustmentId: id, journalId: id.nullable(), verified: z.boolean() })
    .refine(a => !a.verified || a.journalId !== null)),
  providerReferences: z.array(text),
  confirmationPolicy: z.strictObject({ ...terms, ...scopeFields, authorId: id, version, thresholds, noticeAt: instant.nullable() }).nullable(),
  snapshotLines: z.array(z.strictObject({ lineId: id, basisMinor: count, commissionMinor: count })),
  invoices: z.array(z.strictObject({ invoiceId: id, version, basisMinor: count, totalMinor: count, issuedAt: instant })),
  refunds: z.array(z.strictObject({ refundId: id, providerRef: text.nullable(),
    status: z.enum(['due', 'processing', 'settled', 'failed', 'superseded']), obligationMinor: count })),
});
export const EconomicsTrace = trace.refine(s => {
  if (!coherentSale(s) || !unique(s.journals.map(j => j.journalId)) || !unique(s.snapshotLines.map(l => l.lineId))
    || !unique(s.weeks.map(w => w.weekId)) || !unique(s.adjustmentEvidence.map(a => a.adjustmentId))
    || !unique(s.reviews.map(r => r.id)) || !unique(s.corrections.map(c => c.applicationId))
    || s.weeks.some(w => w.makerId !== s.makerId || w.marketId !== s.marketId || w.currency !== s.currency)
    || (s.confirmationPolicy?.policyId ?? null) !== s.policyId) return false;
  // Refunds are attempts ordered by reservation time and then ID. A superseded
  // attempt and its settled replacement can arrive in either order.
  if (!unique(s.refunds.map(r => r.refundId)) || !unique(s.invoices.map(i => i.invoiceId))
    || s.invoices.some((invoice, index) => invoice.version !== index + 1 || invoice.totalMinor < invoice.basisMinor)) return false;
  if (s.invoices.length && s.basisMinor !== null && s.invoices[0].basisMinor !== s.basisMinor) return false;
  const invoiced = s.invoices.at(-1)?.basisMinor ?? s.basisMinor;
  const activated = s.priceChange?.changes.filter(c => c.outcome === 'activated') ?? [];
  // Each explained change is one step from an invoice to the next, in order. A price step that no change explains needs a review.
  const steps = s.invoices.slice(1).map((next, i) => ({ basis: next.basisMinor - s.invoices[i].basisMinor, total: next.totalMinor - s.invoices[i].totalMinor }))
    .filter(step => step.basis || step.total);
  let step = 0;
  for (const c of activated) {
    while (step < steps.length && steps[step].basis !== c.basisDeltaMinor) step++;
    if (step++ >= steps.length) return false;
  }
  if (steps.length !== activated.length && !s.requiresReview) return false;
  // A discount without new terms has no invoice, and moving a price from delivery to product can raise the product.
  const activeBasis = invoiced === null ? null : Math.max(invoiced, s.priceChange?.revisedBasisMinor ?? 0);
  if (activeBasis !== null && s.retainedBasisMinor !== null && s.retainedBasisMinor > activeBasis) return false;
  // Historical weeks can retain earlier qualifications or omit the target sale.
  // When the same evidence ID recurs, it must still identify the same sale.
  const owners = new Map<string, string>();
  for (const w of s.weeks) {
    for (const m of w.members) {
      const owner = owners.get(m.qualificationId);
      if (owner && owner !== m.orderId) return false;
      if (m.qualificationId === s.qualificationId && (m.orderId !== s.orderId || !s.qualified
        || m.source !== s.source || m.policyId !== s.policyId)) return false;
      owners.set(m.qualificationId, m.orderId);
    }
  }
  const refs = s.journals.flatMap(j => j.providerRef ? [j.providerRef] : []);
  if (refs.length !== s.providerReferences.length || refs.some((ref, i) => ref !== s.providerReferences[i])) return false;
  const cases = new Map<string, z.infer<typeof review>>();
  for (const r of s.reviews) {
    if (r.issue === 'tier_posting' ? !s.corrections.some(c => c.lineId === r.reference) : r.reference !== s.orderId) return false;
    const key = r.issue + r.reference;
    if (r.version !== (cases.get(key)?.version ?? 0) + 1) return false;
    cases.set(key, r);
  }
  if (s.requiresReview !== [...cases.values()].some(r => r.status !== 'resolved')) return false;
  const captures = s.journals.filter(j => j.kind === 'capture');
  const reconciled = captures.length === 1 && s.journals.every(j => j.verified) && s.adjustmentEvidence.every(a => a.verified);
  if (reconciled !== (s.correctedCommissionMinor !== null)) return false;
  if (reconciled && (captures[0].commissionMinor !== s.originalCommissionMinor
    || sum(s.journals.map(j => j.commissionMinor)) !== BigInt(s.correctedCommissionMinor!))) return false;
  if (!s.requiresReview && (!s.snapshotLines.length
    || sum(s.snapshotLines.map(l => l.basisMinor)) !== BigInt(s.basisMinor!)
    || sum(s.snapshotLines.map(l => l.commissionMinor)) !== BigInt(s.originalCommissionMinor!))) return false;
  const linked = new Set<string>();
  for (const c of s.priceChange?.changes ?? []) {
    const j = s.journals.find(j => j.journalId === c.journalId);
    if (!j?.verified || j.kind !== 'revision_applied' || j.makerMinor !== c.makerDeltaMinor || j.commissionMinor !== c.commissionDeltaMinor
      || linked.has(j.journalId) || (c.makerDeltaMinor !== 0 && !s.adjustmentEvidence.some(a => a.verified && a.journalId === j.journalId))) return false;
    linked.add(j.journalId);
  }
  if (s.journals.some(j => j.kind === 'revision_applied' && j.verified && !linked.has(j.journalId))) return false;
  for (const c of s.corrections) {
    if (!s.requiresReview && (!c.producerVerified || ![c.qualifyingWeekId, c.benefitWeekId].every(k => s.weeks.some(w => w.weekId === k)))) return false;
    if (!posted(c)) continue;
    const j = s.journals.find(j => j.journalId === c.journalId);
    if (!j?.verified || j.kind !== 'tier_correction' || j.makerMinor !== c.makerDeltaMinor
      || j.commissionMinor !== c.commissionDeltaMinor || linked.has(j.journalId)
      || !s.adjustmentEvidence.some(a => a.verified && a.adjustmentId === c.adjustmentId && a.journalId === j.journalId)) return false;
    linked.add(j.journalId);
  }
  return s.requiresReview || s.journals.every(j => j.kind !== 'tier_correction' || linked.has(j.journalId));
});
export type EconomicsTrace = z.infer<typeof EconomicsTrace>;
export const RecheckEconomics = z.strictObject({ expectedVersion: version.max(2147483646), reason: reason.min(3) });
export type RecheckEconomics = z.infer<typeof RecheckEconomics>;
export const RecheckReceipt = z.strictObject({ reviewId: id, version, state: z.literal('queued') });
export type RecheckReceipt = z.infer<typeof RecheckReceipt>;
