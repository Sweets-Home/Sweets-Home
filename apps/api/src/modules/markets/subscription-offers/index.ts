import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { DomainError, err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import { appendOutbox } from '../../../platform/outbox';
import { loadActor, lockActorAuthority, requireAnyRole, type Actor } from '../../identity/actor';
import { retired } from './read';
import { cutoff, parseCommand, schedule, uuid, type Command, type Terms } from './schema';

export { requireCurrentSubscriptionOffer, resolveSubscriptionOffer } from './read';

interface Revision {
  id: string; version: number;
  authorId: string; marketId: string | null; makerId: string | null;
  terms: Terms; approvedBy: string | null; approvedAt: Date | null;
  rejected: boolean; published: boolean; retired: boolean;
}

interface Receipt {
  offerRef: string; offerId: string; version: number; action: Command['action'];
}

const subject = 'subscription_offer';

function authorize(actor: Actor, c: Command) {
  if (c.action === 'draft') requireAnyRole(actor, ['ADM'], c.marketId);
  else requireAnyRole(actor, ['OWN'], null);
}

/** Never expose a different scope's offer, even when a reference was guessed correctly. */
async function revision(tx: Tx, c: Command) {
  const { rows: [last] } = await tx.query<Revision>(
    `SELECT o.id, o.version, o.author_id AS "authorId", o.market_id AS "marketId", o.maker_id AS "makerId",
       o.terms, a.actor_id AS "approvedBy", a.at AS "approvedAt", p.id IS NOT NULL AS published, ${retired} AS retired,
       EXISTS (SELECT 1 FROM audit_events r WHERE r.subject_type='subscription_offer'
         AND r.subject_id=o.id AND r.action='subscription_offer.reject') AS rejected
     FROM subscription_offers o
     LEFT JOIN audit_events a ON a.subject_type='subscription_offer' AND a.subject_id=o.id
       AND a.action='subscription_offer.approve'
     LEFT JOIN subscription_publications p ON p.offer_id=o.id
     WHERE o.offer_ref=$1 ORDER BY o.version DESC LIMIT 1`, [c.offerRef]);
  if (last && (last.marketId !== c.marketId || last.makerId !== c.makerId)) throw err.notFound();
  if (!last && c.action !== 'draft') throw err.notFound();
  if ((last?.version ?? 0) !== c.expectedVersion) throw err.conflict('offer_version_changed');
  return last;
}

async function validateScope(tx: Tx, c: Command, terms: Terms) {
  if (!c.marketId) return;
  const { rows: [market] } = await tx.query<{ currency: string; timezone: string }>(
    'SELECT currency, timezone FROM markets WHERE id=$1 FOR SHARE', [c.marketId]);
  if (!market) throw err.notFound('market_not_found');
  if (c.makerId && !(await tx.query(
    'SELECT 1 FROM makers WHERE id=$1 AND market_id=$2 FOR SHARE', [c.makerId, c.marketId])).rowCount) {
    throw err.notFound('maker_not_found');
  }
  if (market.currency !== terms.currency) throw err.invalid('offer_currency_mismatch');
  if (terms.kind === 'grant') {
    const { rows: [result] } = await tx.query<{ matches: boolean }>(
      `SELECT ($1::timestamptz AT TIME ZONE $2) + make_interval(months => $3) =
        ($4::timestamptz AT TIME ZONE $2) AS matches`,
      [terms.grantStartsAt, market.timezone, terms.freeMonths, terms.grantEndsAt]);
    if (!result.matches) throw err.invalid('grant_period_mismatch');
  }
}

async function draft(tx: Tx, c: Extract<Command, { action: 'draft' }>, authorId: string, now: Date) {
  const t = c.terms;
  const { rows: [offer] } = await tx.query<{ id: string }>(
    `INSERT INTO subscription_offers
      (offer_ref,version,kind,maker_id,market_id,currency,regular_minor,intro_minor,intro_months,free_months,
       opens_at,ends_at,terms,author_id,reason,recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [c.offerRef, c.expectedVersion + 1, t.kind, c.makerId, c.marketId, t.currency, t.regularMinor,
      t.kind === 'paid' ? t.introMinor : 0, t.kind === 'paid' ? t.introMonths : 0,
      t.kind === 'grant' ? t.freeMonths : 0, t.opensAt, t.endsAt, schedule(t), authorId, c.reason, now]);
  return offer.id;
}

async function publish(tx: Tx, c: Command, offer: Revision, ownerId: string, now: Date) {
  if (!offer.approvedBy || !offer.approvedAt || offer.approvedAt > now) throw err.conflict('offer_not_approved');
  if (offer.approvedBy !== ownerId) throw err.forbidden('offer_approver_required');
  const t = offer.terms;
  const conflicts = await tx.query(
    `SELECT 1 FROM subscription_offers o JOIN subscription_publications p ON p.offer_id=o.id
     WHERE o.market_id IS NOT DISTINCT FROM $1 AND o.maker_id IS NOT DISTINCT FROM $2 AND o.currency=$3
       AND greatest(o.opens_at,(o.terms->>'qualifiesFrom')::timestamptz) < $5::timestamptz
       AND $4::timestamptz < least(o.ends_at,(o.terms->>'qualifiesUntil')::timestamptz)
       AND NOT ${retired} LIMIT 1`,
    [c.marketId, c.makerId, t.currency, t.opensAt > t.qualifiesFrom ? t.opensAt : t.qualifiesFrom, cutoff(t)]);
  if (conflicts.rowCount) throw err.conflict('overlapping_offer');
  await tx.query(
    `INSERT INTO subscription_publications(offer_id,approver_id,approved_at,reason,recorded_at)
     VALUES ($1,$2,$3,$4,$5)`, [offer.id, ownerId, offer.approvedAt, c.reason, now]);
}

/** One transaction per command. The caller supplies the authenticated person, never a grant or actor from the request. */
export async function subscriptionOfferCommand(tx: Tx, personId: string, clock: Clock, key: string, body: unknown) {
  const actor = uuid.safeParse(personId);
  if (!actor.success) throw err.unauthenticated();
  const actorId = actor.data;
  const c = parseCommand(body, key);
  const initial = clock.now();
  authorize(await loadActor(tx, actorId, initial), c);
  let authorId: string | undefined;
  let expiresAt: Date | undefined;

  // Recheck both signers after waits. A former administrator cannot prevent retirement.
  async function current() {
    const author = authorId ? await lockActorAuthority(tx, authorId, () => clock.now()) : undefined;
    const access = await lockActorAuthority(tx, actorId, () => clock.now());
    if (author) {
      // A grant can expire during the Owner lock wait even while its row
      // stays locked. Evaluate both signers at the same final instant.
      const grants = author.actor.grants.filter(g =>
        g.grantedAt <= access.now && (!g.expiresAt || access.now < g.expiresAt));
      requireAnyRole({ ...author.actor, grants }, ['ADM'], c.marketId);
    }
    authorize(access.actor, c);
    if (expiresAt && access.now >= expiresAt) throw err.conflict('offer_expired');
    return access.now;
  }

  const result = await runIdempotent(tx, { actorId, verb: subject, key, body: c, now: initial }, async () => {
    // Decisions share the catalog lock. The next statement must see any
    // approval or rejection committed while this transaction was waiting.
    const { rows: [catalog] } = await tx.query<{ fresh: boolean }>(
      `SELECT pg_advisory_xact_lock(hashtextextended('subscription_offer_catalog', 0)),
        current_setting('transaction_isolation') IN ('read committed','read uncommitted') AS fresh`);
    if (!catalog.fresh) throw err.conflict('offer_stage_changed');
    const previous = await revision(tx, c);
    const terms = c.action === 'draft' ? c.terms : previous.terms;
    if (c.action !== 'retire') {
      await validateScope(tx, c, terms);
      expiresAt = cutoff(terms);
      if (c.action !== 'draft') authorId = previous.authorId;
    }
    const now = await current();
    let offerId: string;
    if (c.action === 'draft') {
      // No implicit replacement. The active version remains addressable until explicitly retired.
      if (previous?.published && !previous.retired && now < cutoff(previous.terms)) throw err.conflict('retire_offer_first');
      offerId = await draft(tx, c, actorId, now);
    } else {
      if (previous.authorId === actorId) throw err.forbidden('distinct_owner_required');
      if (previous.rejected || previous.retired || previous.published !== (c.action === 'retire') ||
          ((c.action === 'approve' || c.action === 'reject') && previous.approvedBy)) throw err.conflict('offer_stage_changed');
      if (c.action === 'publish') await publish(tx, c, previous, actorId, now);
      offerId = previous.id;
    }
    const version = c.expectedVersion + (c.action === 'draft' ? 1 : 0);
    const receipt: Receipt = { offerRef: c.offerRef, offerId, version, action: c.action };
    const eventType = subject + '.' + c.action;
    await recordAudit(tx, {
      actorId, action: eventType, subjectType: subject, subjectId: offerId, marketId: c.marketId,
      before: previous ? { offerId: previous.id, version: previous.version, approvedBy: previous.approvedBy,
        rejected: previous.rejected, published: previous.published, retired: previous.retired } : null,
      after: receipt, reason: c.reason, at: now,
    });
    await appendOutbox(tx, {
      eventType, aggregateType: subject, aggregateId: c.offerRef, aggregateVersion: version,
      marketId: c.marketId, payload: { ...receipt }, occurredAt: now,
    });
    return { statusCode: c.action === 'draft' ? 201 : 200, body: receipt };
  }).catch(async (error: unknown) => {
    if (error instanceof DomainError) await current();
    throw error;
  });
  await current();
  return { ...result, body: result.body as Receipt };
}
