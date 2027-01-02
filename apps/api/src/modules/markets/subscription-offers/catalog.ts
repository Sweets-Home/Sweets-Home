import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { loadActor, lockActorAuthority, requireAnyRole, type Actor } from '../../identity/actor';
import { retired } from './read';
import { cutoff, uuid, type Command, type Terms } from './schema';

const target = z.strictObject({
  role: z.enum(['ADM', 'OWN']), marketId: uuid.nullable(), makerId: uuid.nullable(),
}).refine(t => !t.makerId || !!t.marketId);
type Target = z.infer<typeof target>;
type Decision = Exclude<Command['action'], 'draft'>;
interface Revision {
  offerId: string; offerRef: string; version: number; terms: Terms;
  authorId: string; approvedBy: string | null; approvedAt: Date | null;
  stage: 'draft' | 'approved' | 'rejected' | 'published' | 'retired';
  latest: boolean; validScope: boolean; overlaps: boolean;
}

function authorize(actor: Actor, { role, marketId }: Target) {
  requireAnyRole(actor, [role], role === 'OWN' ? null : marketId);
}

// Project the command terms explicitly. Stored schedules also contain internal renewal policy.
function publicTerms(t: Terms): Terms {
  const { currency, regularMinor, opensAt, endsAt, qualifiesFrom, qualifiesUntil } = t;
  const window = { currency, regularMinor, opensAt, endsAt, qualifiesFrom, qualifiesUntil };
  return t.kind === 'paid'
    ? { ...window, kind: t.kind, introMinor: t.introMinor, introMonths: t.introMonths }
    : { ...window, kind: t.kind, freeMonths: t.freeMonths, grantStartsAt: t.grantStartsAt, grantEndsAt: t.grantEndsAt };
}

async function revisions(tx: Tx, { marketId, makerId }: Target) {
  if (marketId && !(await tx.query('SELECT 1 FROM markets WHERE id=$1 FOR SHARE', [marketId])).rowCount) return null;
  if (makerId && !(await tx.query(
    'SELECT 1 FROM makers WHERE id=$1 AND market_id=$2 FOR SHARE', [makerId, marketId])).rowCount) return null;

  // Scope is exact, including nulls. Only an unretired publication in the same
  // currency with an intersecting effective window blocks a new publication.
  const { rows } = await tx.query<Revision>(
    `WITH scoped AS (
       SELECT o.id AS "offerId", o.offer_ref AS "offerRef", o.version, o.terms, o.currency,
         o.author_id AS "authorId", COALESCE(p.approver_id,a.actor_id) AS "approvedBy", a.at AS "approvedAt",
         greatest(o.opens_at,(o.terms->>'qualifiesFrom')::timestamptz) AS starts,
         least(o.ends_at,(o.terms->>'qualifiesUntil')::timestamptz) AS ends,
         NOT EXISTS (SELECT FROM subscription_offers n WHERE n.offer_ref=o.offer_ref AND n.version>o.version) AS latest,
         (o.market_id IS NULL OR m.currency=o.currency) AND (o.kind <> 'grant' OR
           ((o.terms->>'grantStartsAt')::timestamptz AT TIME ZONE m.timezone) + make_interval(months => o.free_months)
             = ((o.terms->>'grantEndsAt')::timestamptz AT TIME ZONE m.timezone)) AS "validScope",
         CASE WHEN ${retired} THEN 'retired'
              WHEN p.offer_id IS NOT NULL THEN 'published'
              WHEN EXISTS (SELECT FROM audit_events r WHERE r.subject_type='subscription_offer'
                AND r.subject_id=o.id AND r.action='subscription_offer.reject') THEN 'rejected'
              WHEN a.id IS NOT NULL THEN 'approved'
              ELSE 'draft' END AS stage
       FROM subscription_offers o
       LEFT JOIN markets m ON m.id=o.market_id
       LEFT JOIN subscription_publications p ON p.offer_id=o.id
       LEFT JOIN audit_events a ON a.subject_type='subscription_offer' AND a.subject_id=o.id
         AND a.action='subscription_offer.approve'
       WHERE o.market_id IS NOT DISTINCT FROM $1 AND o.maker_id IS NOT DISTINCT FROM $2
     )
     SELECT s.*, s.stage='approved' AND EXISTS (
       SELECT FROM scoped p WHERE p.stage='published' AND p.currency=s.currency
         AND p.starts<s.ends AND s.starts<p.ends
     ) AS overlaps
     FROM scoped s ORDER BY s."offerRef", s.version DESC`, [marketId, makerId]);
  return rows;
}

function decisions(r: Revision, actorId: string, role: Target['role'], admins: Set<string>, now: Date): Decision[] {
  if (role !== 'OWN' || actorId === r.authorId || !r.latest) return [];
  // Retirement is still allowed after the author's grant or the offer expires.
  if (r.stage === 'published') return ['retire'];
  if (!admins.has(r.authorId) || !r.validScope || now >= cutoff(r.terms)) return [];
  if (r.stage === 'draft') return ['approve', 'reject'];
  if (r.stage === 'approved' && r.approvedBy === actorId && r.approvedAt && r.approvedAt <= now && !r.overlaps) {
    return ['publish'];
  }
  return [];
}

/** Use one withTx transaction and the authenticated person. The requested role is never evidence of authority. */
export async function readSubscriptionOfferCatalog(tx: Tx, personId: string, clock: Clock, input: unknown) {
  const actor = uuid.safeParse(personId);
  if (!actor.success) throw err.unauthenticated();
  const parsed = target.safeParse(input);
  if (!parsed.success) throw err.invalid('invalid_offer_target');
  const actorId = actor.data;
  const { role, marketId, makerId } = parsed.data;
  authorize(await loadActor(tx, actorId, clock.now()), parsed.data);

  const { rows: [catalog] } = await tx.query<{ fresh: boolean }>(
    `SELECT pg_advisory_xact_lock_shared(hashtextextended('subscription_offer_catalog', 0)),
       current_setting('transaction_isolation') IN ('read committed','read uncommitted') AS fresh`);
  if (!catalog.fresh) throw err.conflict('offer_stage_changed');
  const history = await revisions(tx, parsed.data);

  // Lock current authors in one query before the reader, then evaluate both
  // against the same instant after the last wait, as the decision command does.
  const authors = role === 'OWN' && history ? history.filter(r =>
    r.latest && r.authorId !== actorId && (r.stage === 'draft' || r.stage === 'approved')).map(r => r.authorId) : [];
  const grants = authors.length ? (await tx.query<{ personId: string; grantedAt: Date; expiresAt: Date | null }>(
    `SELECT person_id AS "personId", granted_at AS "grantedAt", expires_at AS "expiresAt"
     FROM role_grants WHERE person_id=ANY($1::uuid[]) AND revoked_at IS NULL AND role='ADM'
       AND (market_id IS NULL OR market_id=$2) ORDER BY id FOR SHARE`, [authors, marketId])).rows : [];
  const { actor: reader, now } = await lockActorAuthority(tx, actorId, () => clock.now());
  authorize(reader, parsed.data);
  if (!history) throw err.notFound();
  const admins = new Set(grants.filter(g => g.grantedAt <= now && (!g.expiresAt || now < g.expiresAt)).map(g => g.personId));
  return {
    owner: { actorId, role, marketId, makerId }, asOf: now.toISOString(),
    items: history.map(r => ({
      offerId: r.offerId, offerRef: r.offerRef, version: r.version, marketId, makerId,
      terms: publicTerms(r.terms), authorId: r.authorId, approvedBy: r.approvedBy, stage: r.stage,
      actions: decisions(r, actorId, role, admins, now),
    })),
  };
}
