import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { getMarket } from '../markets/markets';
import { isGuidanceCurrent, lockGuidanceMaterial } from './guidance';
import { getMaker, requireOwnMaker, type MakerRow } from './makers';

export interface Blocker { code: string; step: 'profile' | 'guidance' | 'payments' | 'pickup_details' }
export interface Readiness {
  status: MakerRow['status'];
  ready: boolean;
  guidanceAcknowledged: boolean;
  blockers: Blocker[];
}

export async function assessMakerReadiness(db: Queryable, maker: MakerRow): Promise<Readiness> {
  const market = await getMarket(db, maker.marketId);
  const blockers: Blocker[] = [];
  if (maker.status === 'restricted') blockers.push({ code: 'maker_restricted', step: 'profile' });
  if (market.state === 'interest') blockers.push({ code: 'market_not_open_for_makers', step: 'profile' });
  if (!maker.publicName.trim() || !maker.locality.trim()) blockers.push({ code: 'profile_incomplete', step: 'profile' });

  const guidanceAcknowledged = await isGuidanceCurrent(db, maker);
  if (!guidanceAcknowledged) blockers.push({ code: 'guidance_not_acknowledged', step: 'guidance' });
  if (maker.providerStatus !== 'enabled') blockers.push({ code: 'payment_onboarding_incomplete', step: 'payments' });

  const { rows } = await db.query<{ configured: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM maker_private_details
       WHERE maker_id = $1 AND kitchen_address IS NOT NULL AND btrim(pickup_instructions) <> '') AS configured`,
    [maker.id],
  );
  if (!rows[0].configured) blockers.push({ code: 'pickup_details_missing', step: 'pickup_details' });
  return { status: maker.status, ready: blockers.length === 0, guidanceAcknowledged, blockers };
}

export async function getMakerReadiness(db: Queryable, makerId: string): Promise<Readiness> {
  return assessMakerReadiness(db, await getMaker(db, makerId));
}

/**
 * Whether the maker may raise what an order they already have costs (Abdulrahman Ibrahim, 2026-12-24, decision 8). A restriction may allow
 * it only when its reason and scope say so. The one restriction there is, a suspension by both founders, keeps its reason as free text and
 * has no scope, so none says so and all refuse it. A typed reason and scope would be decided here.
 */
export const mayRaiseOrderPrice = (status: MakerRow['status']): boolean => status === 'active';

/**
 * The listing states in which an order can get more of a product it already has (as above, decision 9). `paused` is the maker's own, voluntary
 * pause and nothing else. A stop for food safety, a recall, an administrative reason or the law must be `restricted`. `archived` is a
 * product that was withdrawn for good, not paused. Nothing in the product sets these three yet; whoever builds that must keep them apart.
 */
const MORE_ALLOWED: readonly string[] = ['active', 'paused'];

/** The first of these listings that is stopped, or null. The caller holds them. */
export async function firstStoppedListing(db: Queryable, listingIds: readonly string[]): Promise<string | null> {
  if (!listingIds.length) return null;
  const { rows } = await db.query<{ id: string; status: string }>('SELECT id, status FROM listings WHERE id = ANY($1::uuid[]) ORDER BY id', [listingIds]);
  return rows.find((listing) => !MORE_ALLOWED.includes(listing.status))?.id ?? null;
}

export async function activateMaker(tx: Tx, actor: Actor, now: Date): Promise<Readiness> {
  const maker = await requireOwnMaker(tx, actor, 'update');
  if (maker.status === 'restricted') throw err.conflict('maker_restricted');
  await lockGuidanceMaterial(tx, maker.marketId);
  const readiness = await assessMakerReadiness(tx, maker);
  if (!readiness.ready) throw err.conflict('maker_not_ready', { blockers: readiness.blockers });
  if (maker.status === 'active') return readiness;

  await tx.query("UPDATE makers SET status = 'active', activated_at = $2, version = version + 1 WHERE id = $1", [maker.id, now]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'maker.activated', subjectType: 'maker', subjectId: maker.id,
    marketId: maker.marketId, at: now,
  });
  return { ...readiness, status: 'active' };
}
