import { addMs } from '@sah/domain';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import type { CommandResult } from '../../../platform/idempotency';
import { hasRole, loadActor, lockActorAuthority, type Actor } from '../../identity/actor';
import { selectSigningGrant } from '../approval-signatures';
import type { AuthorizeStaff } from '../approvals';
import { appendVersion, expectedVersion, type Review } from './service';

const target = 48 * 3_600_000;
const violation = z.enum(['privacy', 'abuse', 'spam']);
const note = z.string().trim().min(3).max(500).regex(/^[^<>\p{Cc}\p{Cf}\p{Cs}]+$/u);
export const reportBody = z.strictObject({ expectedVersion, reasonCode: violation });
export const moderationBody = z.discriminatedUnion('action', [
  z.strictObject({ expectedVersion, action: z.literal('hide'), reasonCode: violation, note: note.optional() }),
  z.strictObject({ expectedVersion, action: z.literal('remove'), reasonCode: violation, note: note.regex(/\p{L}/u) }),
  z.strictObject({ expectedVersion, action: z.literal('reinstate'), reasonCode: z.literal('cleared'), note: note.optional() }),
]);
type Decision = z.infer<typeof moderationBody>;

type Scope = Review & { customerId: string; makerPersonId: string };
async function scope(tx: Tx, id: string, lock = false) {
  const { rows: [row] } = await tx.query<Scope>(`SELECT r.id, r.market_id AS "marketId", r.maker_id AS "makerId",
    r.customer_id AS "customerId", m.person_id AS "makerPersonId", r.version, r.state, r.submitted_at AS "submittedAt"
    FROM verified_reviews r JOIN makers m ON m.id=r.maker_id WHERE r.id=$1
    ${lock ? 'FOR UPDATE OF r FOR SHARE OF m' : ''}`, [id]);
  if (!row) throw err.notFound('review_not_found');
  return row;
}

async function event(tx: Tx, row: Review, actorId: string, now: Date, action: Decision['action'] | 'report',
  reasonCode: string, note?: string) {
  await tx.query(`INSERT INTO moderation_events (review_id, action, prior_version, version, reason_code, note, actor_id, at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
  [row.id, action, row.version, action === 'report' ? null : row.version + 1, reasonCode, note ?? null, actorId, now]);
}

export async function reportReview(tx: Tx, id: string, actorId: string, clock: Clock, input: z.infer<typeof reportBody>) {
  const row = await scope(tx, id, true);
  if (row.state !== 'published') throw err.notFound('review_not_found');
  if (row.version !== input.expectedVersion) throw err.conflict('review_version_conflict');
  const now = clock.now();
  await event(tx, row, actorId, now, 'report', input.reasonCode);
  return { reviewId: id, version: row.version, dueAt: addMs(now, target).toISOString() };
}

function moderator(row: Scope, actor: Actor) {
  // Outside the order market, even party membership and existence are private.
  if (!hasRole(actor, 'OPS', row.marketId)) throw err.notFound('review_not_found');
  if (actor.personId === row.customerId || actor.personId === row.makerPersonId) throw err.forbidden('review_party');
  return selectSigningGrant(actor, ['OPS'], row.marketId);
}

export async function moderationAuthority(tx: Tx, id: string, actorId: string, clock: Clock, initial: boolean,
  receipt?: CommandResult) {
  // A replay bypasses the write handler. Load its original grant before the final
  // authority lock so expiry or revocation during this read cannot disclose it.
  let grantId: string | undefined;
  if (receipt) {
    const { version } = receipt.body as { version: number };
    const { rows: [audit] } = await tx.query<{ grantId: string }>(`SELECT after->>'grantId' AS "grantId" FROM audit_events
      WHERE subject_type='review' AND subject_id=$1 AND actor_id=$2 AND after->>'version'=$3
        AND action IN ('review.hide','review.remove','review.reinstate')`,
    [id, actorId, String(version)]);
    grantId = audit?.grantId;
  }
  const row = await scope(tx, id);
  const now = clock.now();
  const authority = initial ? { actor: await loadActor(tx, actorId, now), now }
    : await lockActorAuthority(tx, actorId, () => clock.now());
  moderator(row, authority.actor);
  if (receipt && !authority.actor.grants.some(g => g.id === grantId && g.role === 'OPS'
    && (g.marketId === null || g.marketId === row.marketId))) throw err.forbidden('review_authority_changed');
  return authority;
}

export async function moderateReview(tx: Tx, id: string, authorize: AuthorizeStaff, input: Decision) {
  const row = await scope(tx, id, true);
  const { actor, now } = await authorize();
  const grant = moderator(row, actor);
  if (input.expectedVersion !== row.version) throw err.conflict('review_version_conflict');
  const state = input.action === 'hide' ? 'hidden' : input.action === 'remove' ? 'removed' : 'published';
  if (row.state === state || (row.state === 'removed' && state === 'hidden')) throw err.conflict('review_state_conflict');
  const next = { ...row, version: row.version + 1, state } satisfies Review;
  await tx.query('UPDATE verified_reviews SET version=$2, state=$3, updated_at=$4 WHERE id=$1', [id, next.version, state, now]);
  await appendVersion(tx, next, actor.personId, now);
  await event(tx, row, actor.personId, now, input.action, input.reasonCode, input.note);
  await recordAudit(tx, { actorId: actor.personId, action: `review.${input.action}`, subjectType: 'review', subjectId: id,
    marketId: row.marketId, reason: input.reasonCode, before: { version: row.version, state: row.state },
    after: { version: next.version, state, grantId: grant.id }, at: now });
  return { version: next.version };
}

export async function moderationHistory(tx: Tx, id: string, actor: Actor, clock: Clock) {
  const row = await scope(tx, id);
  moderator(row, actor);
  const versions = await tx.query(`SELECT version, previous_version AS "previousVersion", actor_id AS "actorId",
    at, stars, taste, packaging, experience, state FROM review_versions
    WHERE review_id=$1 AND version<=$2 ORDER BY version`, [id, row.version]);
  const events = await tx.query<{ action: string; at: Date; decidedAt: Date | null }>(`
    SELECT e.action, e.prior_version AS "priorVersion", e.version, e.actor_id AS "actorId", e.at,
      e.reason_code AS "reasonCode", e.note,
      (SELECT d.at FROM moderation_events d WHERE d.review_id=e.review_id AND d.version>e.prior_version
        AND d.version<=$2 ORDER BY d.version LIMIT 1) AS "decidedAt"
    FROM moderation_events e WHERE e.review_id=$1 AND coalesce(e.version,e.prior_version)<=$2
    ORDER BY e.prior_version, e.version NULLS FIRST, e.at, e.id`, [id, row.version]);
  const { now } = await moderationAuthority(tx, id, actor.personId, clock, false);
  return { reviewId: id, versions: versions.rows, events: events.rows.map(({ decidedAt, ...event }) => {
    if (event.action !== 'report') return event;
    const dueAt = addMs(event.at, target);
    return { ...event, dueAt, overdue: (decidedAt ?? now) > dueAt,
      turnaroundMs: decidedAt ? decidedAt.getTime() - event.at.getTime() : null };
  }) };
}
