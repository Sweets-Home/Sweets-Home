import type { Queryable, Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { getMakerByPerson } from '../../catalog/makers';
import { uuid, type Terms } from './schema';

interface Offer {
  offerId: string;
  offerRef: string;
  version: number;
  scope: 'maker' | 'market' | 'default';
  terms: Terms;
}

export const retired = `EXISTS (SELECT 1 FROM audit_events r WHERE r.subject_type='subscription_offer'
  AND r.subject_id=o.id AND r.action='subscription_offer.retire')`;

/** Current catalog only. Historical receipts always follow their immutable offer_id, never this selection. */
export async function resolveSubscriptionOffer(db: Queryable, personId: string, at: Date): Promise<Offer | null> {
  if (!uuid.safeParse(personId).success) throw err.unauthenticated();
  if (!Number.isFinite(at.getTime())) throw err.invalid('invalid_offer_time');
  const maker = await getMakerByPerson(db, personId);
  if (!maker) throw err.notFound('maker_not_found');

  const { rows } = await db.query<Offer>(
    `SELECT o.id AS "offerId", o.offer_ref AS "offerRef", o.version, o.terms,
       CASE WHEN o.maker_id IS NOT NULL THEN 'maker'
            WHEN o.market_id IS NOT NULL THEN 'market' ELSE 'default' END AS scope
     FROM subscription_offers o JOIN subscription_publications p ON p.offer_id=o.id
     JOIN markets m ON m.id=$1 AND m.currency=o.currency
     WHERE (o.market_id IS NULL OR o.market_id=m.id) AND (o.maker_id IS NULL OR o.maker_id=$2)
       AND p.approved_at <= $3 AND p.recorded_at <= $3 AND o.opens_at <= $3 AND $3 < o.ends_at
       AND (o.terms->>'qualifiesFrom')::timestamptz <= $3 AND $3 < (o.terms->>'qualifiesUntil')::timestamptz
       AND NOT ${retired}
       AND (o.kind <> 'grant' OR NOT EXISTS (SELECT 1 FROM subscription_agreements a WHERE a.offer_id=o.id))
     ORDER BY (o.maker_id IS NOT NULL) DESC, (o.market_id IS NOT NULL) DESC LIMIT 2`,
    [maker.marketId, maker.id, at]);
  if (rows[1] && rows[0].scope === rows[1].scope) throw err.conflict('ambiguous_offer');
  return rows[0] ?? null;
}

/** Revalidate the preview under the same transaction that will insert the agreement. */
export async function requireCurrentSubscriptionOffer(tx: Tx, personId: string, clock: Clock, offerId: string) {
  await tx.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('subscription_offer_catalog', 0))");
  const selected = await resolveSubscriptionOffer(tx, personId, clock.now());
  if (!selected || selected.offerId !== offerId.toLowerCase()) throw err.conflict('refresh_offer_quote');
  return selected;
}
