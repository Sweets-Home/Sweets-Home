import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { DomainError, err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import type { Actor } from '../identity/actor';
import { requireOwnMaker, type MakerRow } from './makers';

export interface GuideEntry {
  id: string;
  jurisdiction: string;
  authority: string;
  title: string;
  url: string;
  effectiveDate: string | null;
  version: string;
}
export interface GuidancePack { guides: GuideEntry[]; agreement: { id: string; version: string; body: string } }

interface LocationContext {
  marketId: string;
  locality: string;
  kitchenType: string | null;
  country: string;
  region: string;
  salesPostalCodes: string[];
  revision: number;
}

interface ShownGuidance extends GuidancePack {
  locationContext: LocationContext;
}

interface CurrentGuidance extends ShownGuidance {
  guidanceDigest: string;
}

interface Acknowledgment {
  id: string;
  guidanceDigest: string;
  acknowledgedAt: Date;
  guides: GuideEntry[];
  agreement: GuidancePack['agreement'];
  locationContext: LocationContext;
}

// Both parts of the guidance come from one database snapshot.
const PACK_COLUMNS = `
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
     'id', g.id, 'jurisdiction', g.jurisdiction, 'authority', g.authority, 'title', g.title,
     'url', g.url, 'effectiveDate', to_char(g.effective_date, 'YYYY-MM-DD'), 'version', g.version
   ) ORDER BY g.jurisdiction, g.authority, g.id), '[]'::jsonb)
   FROM guide_entries g WHERE g.market_id = m.id AND g.retired_at IS NULL) AS guides,
  (SELECT jsonb_build_object('id', a.id, 'version', a.version, 'body', a.body)
   FROM agreement_versions a WHERE a.market_id = m.id ORDER BY a.published_at DESC, a.id DESC LIMIT 1) AS agreement`;

function requirePublishedPack(row: GuidancePack | undefined, marketId: string): GuidancePack {
  if (!row?.agreement || row.guides.length === 0) throw err.conflict('guidance_not_published', { marketId });
  return { guides: row.guides, agreement: row.agreement };
}

export async function getGuidancePack(db: Queryable, marketId: string): Promise<GuidancePack> {
  const { rows } = await db.query<GuidancePack>(`SELECT ${PACK_COLUMNS} FROM markets m WHERE m.id = $1`, [marketId]);
  return requirePublishedPack(rows[0], marketId);
}

export function guidanceReceiptDigest(maker: Pick<MakerRow, 'id' | 'personId'>, shown: ShownGuidance): string {
  return digest({ makerId: maker.id, actorId: maker.personId, ...shown });
}

/** Order catalog mutations against ordinary SQL writers before taking a fresh guidance snapshot. */
export async function lockGuidanceMaterial(tx: Tx, marketId: string): Promise<void> {
  await tx.query('SELECT id FROM markets WHERE id = $1 FOR SHARE', [marketId]);
  // SHARE conflicts with DML, including a new guide or agreement that has no row to lock yet.
  await tx.query('LOCK TABLE guide_entries, agreement_versions IN SHARE MODE');
}

async function currentGuidance(db: Queryable, maker: MakerRow): Promise<CurrentGuidance> {
  // A private address change advances the revision; the address never enters the receipt or evidence.
  const { rows } = await db.query<GuidancePack & { locationContext: LocationContext }>(
    `SELECT ${PACK_COLUMNS}, jsonb_build_object(
       'marketId', m.id, 'locality', k.locality, 'kitchenType', k.kitchen_type, 'country', m.country,
       'region', m.region, 'salesPostalCodes', ARRAY(SELECT DISTINCT code FROM unnest(m.postal_codes) AS p(code) ORDER BY code),
       'revision', k.guidance_context_revision
     ) AS "locationContext"
     FROM makers k JOIN markets m ON m.id = k.market_id WHERE k.id = $1`,
    [maker.id],
  );
  const pack = requirePublishedPack(rows[0], maker.marketId);
  const shown = { ...pack, locationContext: rows[0].locationContext };
  return { ...shown, guidanceDigest: guidanceReceiptDigest(maker, shown) };
}

async function latestAcknowledgment(db: Queryable, makerId: string): Promise<Acknowledgment | null> {
  const { rows } = await db.query<Acknowledgment>(
    `SELECT id, guidance_digest AS "guidanceDigest", acknowledged_at AS "acknowledgedAt", guide_versions AS guides,
       jsonb_build_object('id', agreement_version_id, 'version', agreement_version, 'body', terms_shown) AS agreement,
       location_context AS "locationContext"
     FROM guidance_acknowledgments WHERE maker_id = $1 ORDER BY ordinal DESC LIMIT 1`,
    [makerId],
  );
  return rows[0] ?? null;
}

export async function getMakerGuidance(db: Queryable, maker: MakerRow) {
  const shown = await currentGuidance(db, maker);
  const acknowledgment = await latestAcknowledgment(db, maker.id);
  return { ...shown, acknowledgment, current: acknowledgment?.guidanceDigest === shown.guidanceDigest };
}

export async function isGuidanceCurrent(db: Queryable, maker: MakerRow): Promise<boolean> {
  try {
    return (await getMakerGuidance(db, maker)).current;
  } catch (error) {
    if (error instanceof DomainError && error.code === 'guidance_not_published') return false;
    throw error;
  }
}

export async function acknowledgeGuidance(tx: Tx, actor: Actor, input: {
  guideEntryIds: string[]; agreementVersionId: string; guidanceDigest: string; now: Date;
}): Promise<string> {
  const maker = await requireOwnMaker(tx, actor, 'update');
  await lockGuidanceMaterial(tx, maker.marketId);
  const shown = await currentGuidance(tx, maker);
  const ids = shown.guides.map((guide) => guide.id).sort();
  const sentIds = [...input.guideEntryIds].sort();
  if (input.guidanceDigest !== shown.guidanceDigest || input.agreementVersionId !== shown.agreement.id
    || ids.length !== sentIds.length || ids.some((id, index) => id !== sentIds[index])) {
    throw err.conflict('guidance_changed');
  }

  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO guidance_acknowledgments (maker_id, market_id, guide_entry_ids, guide_versions, agreement_version_id,
       agreement_version, terms_shown, location_context, guidance_digest, actor_id, acknowledged_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
    [maker.id, maker.marketId, ids, JSON.stringify(shown.guides), shown.agreement.id, shown.agreement.version, shown.agreement.body,
      JSON.stringify(shown.locationContext), shown.guidanceDigest, actor.personId, input.now],
  );
  const { id } = rows[0];
  await recordAudit(tx, {
    actorId: actor.personId, action: 'guidance.acknowledged', subjectType: 'maker', subjectId: maker.id,
    marketId: maker.marketId, after: { acknowledgmentId: id, agreementVersion: shown.agreement.version }, at: input.now,
  });
  return id;
}
