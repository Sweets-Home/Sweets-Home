import type { Queryable, Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { getMakerByPerson } from '../../catalog/makers';
import { uuid, type schedule } from './schema';

interface Offer {
  offerId: string;
  offerRef: string;
  version: number;
  scope: 'maker' | 'market' | 'default';
  terms: ReturnType<typeof schedule>;
}

export const retired = `EXISTS (SELECT 1 FROM audit_events r WHERE r.subject_type='subscription_offer'
  AND r.subject_id=o.id AND r.action='subscription_offer.retire')`;

async function select(db: Queryable, personId: string, clock: Clock, lock?: 'share'): Promise<Offer | null> {
  if (!uuid.safeParse(personId).success) throw err.unauthenticated();
  const maker = await getMakerByPerson(db, personId, lock);
  if (!maker) throw err.notFound('maker_not_found');
  // Fetch future starts too. A targeted offer might open while the current quote waits on a lock.
  const { rows } = await db.query<Offer & { starts: Date; ends: Date }>(
    `SELECT o.id AS "offerId", o.offer_ref AS "offerRef", o.version, o.terms,
       greatest(p.approved_at,p.recorded_at,o.opens_at,(o.terms->>'qualifiesFrom')::timestamptz) AS starts,
       least(o.ends_at,(o.terms->>'qualifiesUntil')::timestamptz) AS ends,
       CASE WHEN o.maker_id IS NOT NULL THEN 'maker'
            WHEN o.market_id IS NOT NULL THEN 'market' ELSE 'default' END AS scope
     FROM subscription_offers o JOIN subscription_publications p ON p.offer_id=o.id
     JOIN markets m ON m.id=$1 AND m.currency=o.currency
     WHERE (o.market_id IS NULL OR o.market_id=m.id) AND (o.maker_id IS NULL OR o.maker_id=$2)
       AND $3 < o.ends_at AND o.terms ?& ARRAY['qualifiesFrom','qualifiesUntil']
       AND NOT ${retired}
       AND (o.kind <> 'grant' OR NOT EXISTS (SELECT 1 FROM subscription_agreements a WHERE a.offer_id=o.id))
     ORDER BY (o.maker_id IS NOT NULL) DESC, (o.market_id IS NOT NULL) DESC`,
    [maker.marketId, maker.id, clock.now()]);
  const now = clock.now();
  const [first, second] = rows.filter(row => row.starts <= now && now < row.ends);
  if (!first) return null;
  if (first.scope === second?.scope) throw err.conflict('ambiguous_offer');
  const { offerId, offerRef, version, scope, terms } = first;
  return { offerId, offerRef, version, scope, terms };
}

/** Current catalog only. Historical receipts always follow their immutable offer_id, never this selection. */
export async function resolveSubscriptionOffer(db: Queryable, personId: string, at: Date) {
  if (!Number.isFinite(at.getTime())) throw err.invalid('invalid_offer_time');
  return select(db, personId, { now: () => at });
}

/** Revalidate the preview under the same transaction that will insert the agreement. */
export async function requireCurrentSubscriptionOffer(tx: Tx, personId: string, clock: Clock, offerId: string) {
  await tx.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('subscription_offer_catalog', 0))");
  const selected = await select(tx, personId, clock, 'share');
  if (!selected || !uuid.safeParse(offerId).success || selected.offerId !== offerId.toLowerCase()) {
    throw err.conflict('refresh_offer_quote');
  }
  return selected;
}
