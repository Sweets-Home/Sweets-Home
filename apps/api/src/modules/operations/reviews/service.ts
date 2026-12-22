import { addMs, isOpen } from '@sah/domain';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { appendOutbox } from '../../../platform/outbox';
import { getOrder, lockOrder } from '../../orders/repo';

const hour = 3_600_000;
const submissionWindow = 14 * 24 * hour;
const editWindow = 48 * hour;
const privacyScreen = 'review-comments-v1';

// Validate compatibility forms too (full-width markup, digits and separators).
// Return plain text in JSON. Consumers render it as a text node, never as HTML.
const street = /\p{Nd}{1,6}[\p{L}]?\s+(?:[\p{L}\p{N}'’-]+\s+){1,5}(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|court|ct|way|boulevard|blvd|place|pl|circle|terrace|parkway|pkwy)\b/iu;
const arabicStreet = /(?:شارع|طريق|مبنى|منزل|شقة)\s+(?:[\p{L}\p{M}]+\s+){0,5}\p{Nd}|\p{Nd}+\s+(?:شارع|طريق)\s+/u;
function plainText(text: string) {
  const value = text.normalize('NFKC');
  return !/[<>@\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
    && !/(?:https?:|www\.|javascript:|data:|[\p{L}\p{N}-]\.[a-z]{2,}\b)/iu.test(value)
    && !/\p{Nd}{6}/u.test(value.replace(/[\s()+.\-/]/gu, ''))
    && !street.test(value) && !arabicStreet.test(value)
    && !/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i.test(value);
}
const comment = z.string().trim().min(1).max(2000).refine(plainText, 'Use plain text without private details or links').optional();

type Comments = { taste?: string | null; packaging?: string | null; experience?: string | null };
type PrivateDetails = { kitchen: string | null; instructions: string | null; line1: string | null; line2: string | null };
const details = `d.kitchen_address->>'line1' AS kitchen, d.pickup_instructions AS instructions,
  o.terms#>>'{fulfillment,address,line1}' AS line1, o.terms#>>'{fulfillment,address,line2}' AS line2`;

// Compare copies across all three fields, regardless of punctuation, casing or spacing.
function safeComments(input: Comments, privateDetails: PrivateDetails) {
  const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const text = [input.taste, input.packaging, input.experience].filter(Boolean).join(' ');
  if (!plainText(text)) return false;
  const compact = normalize(text);
  return !Object.values(privateDetails).some(detail => {
    const value = normalize(detail ?? '');
    if (!value) return false;
    return value.length < 4 ? text.toLowerCase().split(/[^\p{L}\p{N}]+/u).includes(value) : compact.includes(value);
  });
}

export const reviewBody = z.strictObject({
  stars: z.int().min(1).max(5), taste: comment, packaging: comment, experience: comment,
});
export const expectedVersion = z.int().positive().max(2_147_483_647);
export const editBody = reviewBody.extend({ expectedVersion });

export async function purchase(tx: Tx, orderId: string, actorId: string, lock: boolean) {
  const order = await (lock ? lockOrder : getOrder)(tx, orderId);
  if (order.customerId !== actorId) throw err.notFound('order_not_found');
  const maker = await tx.query(
    `SELECT 1 FROM makers WHERE id=$1 AND person_id<>$2 ${lock ? 'FOR SHARE' : ''}`, [order.makerId, actorId]);
  if (!maker.rowCount) throw err.forbidden('self_review');
  if (order.status !== 'completed' || !order.completedAt) throw err.conflict('review_requires_completion');
  return { makerId: order.makerId, marketId: order.marketId, completedAt: order.completedAt };
}

type State = 'published' | 'hidden' | 'removed';
export interface Review {
  id: string; makerId: string; marketId: string; version: number; state: State; submittedAt: Date;
}
const columns = 'id, maker_id AS "makerId", market_id AS "marketId", version, state, submitted_at AS "submittedAt"';

// Copy the committed projection into the restricted chain. External consumers only
// get the maker and revision to refresh, never text, stars or participant IDs.
export async function appendVersion(tx: Tx, row: Review, actorId: string, now: Date) {
  await tx.query(`INSERT INTO review_versions (review_id, version, stars, taste, packaging, experience, state, actor_id, at)
    SELECT id, version, stars, taste, packaging, experience, state, $2, updated_at FROM verified_reviews WHERE id=$1`,
  [row.id, actorId]);
  await appendOutbox(tx, { eventType: 'review.rating_changed', aggregateType: 'review', aggregateId: row.id,
    aggregateVersion: row.version, marketId: row.marketId, payload: { makerId: row.makerId }, occurredAt: now });
}

export async function saveReview(tx: Tx, orderId: string, actorId: string, clock: Clock,
  input: z.infer<typeof reviewBody>, expected?: number) {
  const order = await purchase(tx, orderId, actorId, true);
  const { rows: [prior] } = await tx.query<Review>(
    `SELECT ${columns} FROM verified_reviews WHERE seller_order_id=$1 FOR UPDATE`, [orderId]);
  if (input.taste || input.packaging || input.experience) {
    const { rows: [privateDetails] } = await tx.query<PrivateDetails>(
      `SELECT ${details} FROM seller_orders o LEFT JOIN maker_private_details d ON d.maker_id=o.maker_id WHERE o.id=$1`, [orderId]);
    if (!safeComments(input, privateDetails)) throw err.invalid('invalid_request');
  }
  const now = clock.now();
  if (order.completedAt > now) throw err.conflict('review_requires_completion');
  const content = [input.stars, input.taste ?? null, input.packaging ?? null, input.experience ?? null];
  let row: Review;
  if (expected === undefined) {
    if (prior) throw err.conflict('review_exists');
    if (!isOpen(now, addMs(order.completedAt, submissionWindow))) throw err.conflict('review_submission_closed');
    const result = await tx.query<Review>(`INSERT INTO verified_reviews (stars, taste, packaging, experience, submitted_at,
        updated_at, seller_order_id, customer_id, maker_id, market_id, version, state)
      VALUES ($1,$2,$3,$4,$5,$5,$6,$7,$8,$9,1,'published') RETURNING ${columns}`,
    [...content, now, orderId, actorId, order.makerId, order.marketId]);
    row = result.rows[0];
  } else {
    if (!prior) throw err.notFound('review_not_found');
    if (prior.version !== expected) throw err.conflict('review_version_conflict');
    if (prior.state !== 'published') throw err.conflict('review_not_published');
    if (now < prior.submittedAt || !isOpen(now, addMs(prior.submittedAt, editWindow))) throw err.conflict('review_edit_closed');
    const result = await tx.query<Review>(`UPDATE verified_reviews
      SET stars=$1, taste=$2, packaging=$3, experience=$4, updated_at=$5, version=version+1 WHERE id=$6 RETURNING ${columns}`,
    [...content, now, prior.id]);
    row = result.rows[0];
  }
  await appendVersion(tx, row, actorId, now);
  await recordAudit(tx, { actorId, action: prior ? 'review.edit' : 'review.submit', subjectType: 'review', subjectId: row.id,
    marketId: row.marketId, before: prior && { version: prior.version }, after: { version: row.version, privacyScreen }, at: now });
  // Immutable command receipts must still be safe to replay after a later hide.
  return { reviewId: row.id, verified: true, version: row.version };
}

export async function purchaserReceipt(tx: Tx, actorId: string, orderId: string) {
  const { rows: [row] } = await tx.query(`SELECT id AS "reviewId", true AS verified, version, state,
    submitted_at AS "submittedAt", stars, taste, packaging, experience FROM verified_reviews
    WHERE seller_order_id=$1 AND customer_id=$2`, [orderId, actorId]);
  if (!row) throw err.notFound('review_not_found');
  const { reviewId, verified, version, state, submittedAt } = row;
  return state === 'published' ? row : { reviewId, verified, version, state, submittedAt };
}

export async function publicReviews(tx: Tx, makerId: string, limit: number, offset: number) {
  // Page and totals use the same statement snapshot, including for an empty page.
  // Moderation can change the state but cannot edit comments. Bind the screening
  // audit to the latest immutable purchaser version, even after reinstatement.
  // Maker profile changes cannot hide criticism or validate an unscreened import.
  type PageRow = Comments & { count: number; starSum: number; reviewId: string | null; screened: boolean;
    version: number; submittedAt: Date; stars: number };
  const { rows } = await tx.query<PageRow>(`
    WITH visible AS NOT MATERIALIZED (
      SELECT id AS "reviewId", customer_id, market_id, version, submitted_at AS "submittedAt", stars, taste, packaging, experience
      FROM verified_reviews WHERE maker_id=$1 AND state='published'
    )
    SELECT totals.*, page."reviewId", page.version, page."submittedAt", page.stars, page.taste, page.packaging, page.experience,
      EXISTS (SELECT 1 FROM audit_events a WHERE a.subject_type='review' AND a.subject_id=page."reviewId"
        AND a.actor_id=page.customer_id AND a.market_id=page.market_id AND a.at=submission.at
        AND a.action IN ('review.submit','review.edit') AND a.after->>'privacyScreen'=$4
        AND a.after->>'version'=submission.version::text) AS screened
    FROM makers m JOIN markets k ON k.id=m.market_id
    CROSS JOIN (SELECT count(*) AS count, coalesce(sum(stars),0) AS "starSum" FROM visible) totals
    LEFT JOIN (SELECT * FROM visible ORDER BY "submittedAt" DESC, "reviewId" LIMIT $2 OFFSET $3) page ON true
    LEFT JOIN LATERAL (
      SELECT v.version, v.at FROM review_versions v WHERE v.review_id=page."reviewId"
        AND v.actor_id=page.customer_id AND v.version<=page.version ORDER BY v.version DESC LIMIT 1
    ) submission ON true
    WHERE m.id=$1 AND m.status='active' AND k.browsing_enabled
    ORDER BY page."submittedAt" DESC, page."reviewId"`,
  [makerId, limit, offset, privacyScreen]);
  if (!rows.length) throw err.notFound('maker_not_found');
  const { count, starSum } = rows[0];
  const reviews = rows.filter(r => r.reviewId).map(row => {
    const { reviewId, version, submittedAt, stars, taste, packaging, experience } = row;
    const comments = row.screened
      ? { taste, packaging, experience } : { taste: null, packaging: null, experience: null };
    return { reviewId, version, submittedAt, verified: true, stars, ...comments };
  });
  return { count, starSum, reviews, average: count ? starSum / count : null };
}
