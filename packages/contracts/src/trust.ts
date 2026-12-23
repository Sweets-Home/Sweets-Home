import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { z } from 'zod';

const id = z.uuid().toLowerCase();
const instant = z.iso.datetime({ offset: true });
const count = z.int().nonnegative();
const version = z.int().positive().max(2147483647);
const stars = z.int().min(1).max(5);
const day = 86_400_000;
const blocker = z.enum(['inactive_store', 'restricted']);
const unavailable = z.enum([...blocker.options, 'refresh_pending', 'policy_unavailable']);
const measuredReason = z.enum(['insufficient_orders', 'insufficient_reviews', 'low_success', 'low_rating', ...blocker.options]);
export const TrustReason = z.enum([...measuredReason.options, 'refresh_pending', 'policy_unavailable']);
export type TrustReason = z.infer<typeof TrustReason>;

const noProjection = z.strictObject({
  eligibleOrders: z.null(), pointUnits: z.null(), successBps: z.null(), verifiedReviews: z.null(), ratingSum: z.null(),
  recommended: z.literal(false), reasons: z.tuple([unavailable]),
});
// Validate the D5 policy at its exact integer boundaries, including samples that round up for display.
const measured = z.strictObject({
  eligibleOrders: count, pointUnits: count, successBps: count.max(10000).nullable(),
  verifiedReviews: count, ratingSum: count, recommended: z.boolean(), reasons: z.array(measuredReason),
  windowStartsAt: instant, asOf: instant, nextExpiryAt: instant.nullable(),
}).refine(row => {
  const { eligibleOrders: orders, verifiedReviews: reviews, pointUnits: points, ratingSum: sum, reasons } = row;
  const start = Date.parse(row.windowStartsAt), end = Date.parse(row.asOf);
  // Excluded decisions may expire even if neither sample contains a counted record.
  if (end - start !== 90 * day || (row.nextExpiryAt === null && (orders > 0 || reviews > 0))
    || (row.nextExpiryAt && (Date.parse(row.nextExpiryAt) <= end || Date.parse(row.nextExpiryAt) > end + 90 * day))) return false;
  if (points > orders * 10000 || sum < reviews || sum > reviews * 5
    || row.successBps !== (orders ? Math.floor(points / orders) : null)) return false;
  // The wire omits the active policy. Enforce pilot minima for approval, but a
  // stricter server policy can deny a sample that clears those minima.
  const required = [];
  const fewOrders = orders < 20 || reasons.includes('insufficient_orders');
  const fewReviews = reviews < 10 || reasons.includes('insufficient_reviews');
  if (fewOrders) required.push('insufficient_orders');
  if (fewReviews) required.push('insufficient_reviews');
  if (!fewOrders && (points < 9500 * orders || (points < 10000 * orders && reasons.includes('low_success')))) {
    required.push('low_success');
  }
  if (!fewReviews && (10n * BigInt(sum) < 48n * BigInt(reviews) || (sum < 5 * reviews && reasons.includes('low_rating')))) {
    required.push('low_rating');
  }
  const blocked = reasons.filter(r => blocker.safeParse(r).success);
  return blocked.length <= 1 && row.recommended === !reasons.length
    && [...required, ...blocked].join() === reasons.join();
});
export const MakerTrust = z.union([noProjection, measured]);
export type MakerTrust = z.infer<typeof MakerTrust>;
export const PublicTrust = z.discriminatedUnion('recommended', [
  z.strictObject({ recommended: z.literal(true), verifiedReviewCount: count.min(10) }),
  z.strictObject({ recommended: z.literal(false), verifiedReviewCount: count.nullable() }),
]);
export type PublicTrust = z.infer<typeof PublicTrust>;

const comment = z.string().trim().min(1).max(2000).refine(s => {
  const value = s.normalize('NFKC');
  return !/[<>@\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
    && !/(?:https?:|www\.|javascript:|data:|[\p{L}\p{N}-]\.[a-z]{2,}\b)/iu.test(value)
    && !/\p{Nd}{6}/u.test(value.replace(/[\s()+.\-/]/gu, ''))
    && !/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i.test(value);
});
const fields = { stars, taste: comment.optional(), packaging: comment.optional(), experience: comment.optional() };
export const SubmitReview = z.strictObject(fields);
export type SubmitReview = z.infer<typeof SubmitReview>;
export const EditReview = z.strictObject({ ...fields, expectedVersion: version });
export type EditReview = z.infer<typeof EditReview>;
export const ReviewReceipt = z.strictObject({ reviewId: id, verified: z.literal(true), version });
export type ReviewReceipt = z.infer<typeof ReviewReceipt>;
const publicFields = { stars, taste: comment.nullable(), packaging: comment.nullable(), experience: comment.nullable() };
const receipt = { ...ReviewReceipt.shape, submittedAt: instant };
const visible = z.strictObject({ ...receipt, ...publicFields });
export const OrderReview = z.discriminatedUnion('state', [
  visible.extend({ state: z.literal('published') }),
  z.strictObject({ ...receipt, state: z.enum(['hidden', 'removed']) }),
]);
export type OrderReview = z.infer<typeof OrderReview>;
export const ReviewPage = z.strictObject({ limit: version.max(50).optional(), offset: count.max(2147483647).optional() });
export type ReviewPage = z.infer<typeof ReviewPage>;
export const PublicReviews = z.strictObject({
  count, starSum: count, average: z.number().min(1).max(5).nullable(), reviews: z.array(visible).max(50),
}).refine(page => {
  const missing = page.count - page.reviews.length;
  const rest = page.starSum - page.reviews.reduce((total, r) => total + r.stars, 0);
  return missing >= 0 && rest >= missing && rest <= 5 * missing
    && page.average === (page.count ? page.starSum / page.count : null)
    && new Set(page.reviews.map(r => r.reviewId)).size === page.reviews.length;
});
export type PublicReviews = z.infer<typeof PublicReviews>;

const violation = z.enum(['privacy', 'abuse', 'spam']);
const note = z.string().trim().min(3).max(500).regex(/^[^<>\p{Cc}\p{Cf}\p{Cs}]+$/u);
export const ReportReview = z.strictObject({ expectedVersion: version, reasonCode: violation });
export type ReportReview = z.infer<typeof ReportReview>;
export const ReportReceipt = z.strictObject({ reviewId: id, version, dueAt: instant });
export const ModerateReview = z.discriminatedUnion('action', [
  ReportReview.extend({ action: z.literal('hide'), note: note.optional() }),
  ReportReview.extend({ action: z.literal('remove'), note: note.regex(/\p{L}/u) }),
  z.strictObject({ expectedVersion: version, action: z.literal('reinstate'), reasonCode: z.literal('cleared'), note: note.optional() }),
]);
export type ModerateReview = z.infer<typeof ModerateReview>;
export const ModerationReceipt = z.strictObject({ version });

const actor = { actorId: id, at: instant };
const event = { ...actor, priorVersion: version };
const historyEvent = z.discriminatedUnion('action', [
  z.strictObject({ ...event, action: z.literal('report'), reasonCode: violation, note: z.null(), version: z.null(),
    dueAt: instant, overdue: z.boolean(), turnaroundMs: count.nullable() }),
  z.strictObject({ ...event, action: z.literal('hide'), reasonCode: violation, note: note.nullable(), version }),
  z.strictObject({ ...event, action: z.literal('remove'), reasonCode: violation, note: note.regex(/\p{L}/u), version }),
  z.strictObject({ ...event, action: z.literal('reinstate'), reasonCode: z.literal('cleared'), note: note.nullable(), version }),
]);
// Restricted history can include text that was suppressed from public reviews.
const privateText = z.string().max(2000).nullable();
export const ReviewHistory = z.strictObject({
  reviewId: id,
  versions: z.array(z.strictObject({ ...actor, version, previousVersion: version.nullable(), stars,
    taste: privateText, packaging: privateText, experience: privateText, state: z.enum(['published', 'hidden', 'removed']) })).min(1),
  events: z.array(historyEvent),
}).refine(({ events, versions }) => {
  const states = { hide: 'hidden', remove: 'removed', reinstate: 'published' };
  const decisions = new Set<number>();
  for (const e of events) {
    if (!versions[e.priorVersion - 1]) return false;
    if (e.action === 'report') {
      if (Date.parse(e.dueAt) - Date.parse(e.at) !== 2 * day ||
        (e.turnaroundMs !== null && e.overdue !== (e.turnaroundMs > 2 * day))) return false;
      continue;
    }
    const prior = versions[e.priorVersion - 1];
    const row = versions[e.version - 1];
    if (!row || row.stars !== prior.stars || row.taste !== prior.taste || row.packaging !== prior.packaging
      || row.experience !== prior.experience || row.state === prior.state || (prior.state === 'removed' && row.state === 'hidden')) return false;
    if (e.version !== e.priorVersion + 1 || row?.state !== states[e.action] || row.actorId !== e.actorId
      || row.at !== e.at || decisions.has(e.version)) return false;
    decisions.add(e.version);
  }
  return versions.every((v, i) => v.version === i + 1 && v.previousVersion === (i || null)
    && (decisions.has(v.version) || (v.state === 'published' && v.actorId === versions[0].actorId)));
});
export type ReviewHistory = z.infer<typeof ReviewHistory>;

const draft = z.union([SubmitReview, EditReview]);
const digest = (v: unknown) => bytesToHex(sha256(JSON.stringify(v)));
function binding(v: { actorId: string; orderId: string; reviewId: string | null; expectedVersion: number;
  idempotencyKey: string; draftDigest: string }) {
  return digest([v.actorId, v.orderId, v.reviewId, v.expectedVersion, v.idempotencyKey, v.draftDigest]);
}
export const ReviewAttempt = z.strictObject({
  actorId: id, orderId: id, reviewId: id.nullable(), expectedVersion: count.max(2147483647),
  idempotencyKey: z.string().regex(/^[\x20-\x2b\x2d-\x7e]{8,200}$/).refine(k => k === k.trim()),
  draftDigest: z.string().regex(/^[a-f0-9]{64}$/), binding: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(v => (v.expectedVersion > 0) === (v.reviewId !== null) && binding(v) === v.binding);
export type ReviewAttempt = z.infer<typeof ReviewAttempt>;

/** Persist before submitting in the actor's private store. No comments, tokens or credentials are included.
 * Digests detect accidental changes. Authentication and ownership checks remain server-side. */
export function prepareReviewAttempt(actorId: string, orderId: string, body: SubmitReview | EditReview,
  idempotencyKey: string, reviewId: string | null = null): ReviewAttempt {
  const data = draft.parse(body);
  const row = { actorId: id.parse(actorId), orderId: id.parse(orderId), reviewId: id.nullable().parse(reviewId),
    expectedVersion: 'expectedVersion' in data ? data.expectedVersion : 0, idempotencyKey, draftDigest: digest(data) };
  return ReviewAttempt.parse({ ...row, binding: binding(row) });
}
export function matchesReviewDraft(body: SubmitReview | EditReview, review: OrderReview) {
  return review.state === 'published' && review.stars === body.stars && review.taste === (body.taste ?? null)
    && review.packaging === (body.packaging ?? null) && review.experience === (body.experience ?? null);
}
export function matchesRecoveredReview(attempt: ReviewAttempt, review: OrderReview) {
  if (review.state !== 'published' || review.version !== attempt.expectedVersion + 1 ||
    (attempt.reviewId && attempt.reviewId !== review.reviewId)) return false;
  return digest({ stars: review.stars, taste: review.taste ?? undefined, packaging: review.packaging ?? undefined,
    experience: review.experience ?? undefined, expectedVersion: attempt.expectedVersion || undefined }) === attempt.draftDigest;
}
export type ReviewRecovery =
  | { state: 'confirmed' | 'changed'; review: OrderReview }
  | { state: 'retryable'; review: OrderReview | null };

const reasons = new Set<string>([...TrustReason.options, 'review_version_conflict', 'review_exists', 'review_not_found',
  'review_party', 'review_state_conflict', 'review_submission_closed', 'review_edit_closed', 'review_requires_completion',
  'review_not_published', 'review_outcome_unknown', 'self_review',
  'privacy', 'abuse', 'spam', 'cleared', 'completed', 'unpaid', 'verified_no_show', 'expired', 'canceled', 'declined',
  'unfulfilled', 'full_product_refund', 'partial_product_retained', 'record_only', 'qualifying_reversal',
  'approval_expired', 'pending_payout_or_hold', 'posting_verified', 'week_evidence_pending', 'week_not_closed', 'week_evidence_conflict',
  'ambiguous_source', 'disputed_allocation', 'unreconciled_totals', 'tier_posting', 'stale_review',
  'finance_review', 'awaiting_next_payout', 'allocated', 'planned', 'paid', 'zero', 'disputed', 'provisional', 'closed',
  'tier_policy_changed', 'tier_policy_time_taken', 'tier_policy_not_monday', 'tier_policy_in_past', 'missing_grant',
  'referral_link_invalid', 'unauthenticated', 'invalid_response', 'response_identity_mismatch', 'network_error']);
export function plan05CopyKey(code: string) {
  return reasons.has(code) ? 'plan05.' + code : 'plan05.unavailable';
}
