import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { appendOutbox } from '../../platform/outbox';
import type { Actor } from '../identity/actor';
import { getMarket } from '../markets/markets';
import { lockGuidanceMaterial } from './guidance';
import { requireOwnMaker } from './makers';
import { assessMakerReadiness } from './readiness';

export interface ListingFields {
  title?: string | null;
  description?: string | null;
  priceMinor?: number | null;
  portion?: string | null;
  ingredients?: string[];
  allergensDeclared?: string[] | null;
  crossContact?: string[] | null;
  allergenInfoComplete?: boolean;
  storage?: string | null;
}

type ListingStatus = 'draft' | 'incomplete' | 'active' | 'paused' | 'archived' | 'restricted';
interface Listing {
  id: string;
  status: ListingStatus;
  currentVersion: number;
  publishedVersion: number | null;
  marketId: string;
}

interface ListingMethods { methods: string[]; orderTypes: string[] }
interface ListingVersion extends ListingFields, ListingMethods { id: string; version: number; currency: string }

export function listingMissingFields(fields: ListingFields): string[] {
  const missing: string[] = [];
  if (!fields.title?.trim()) missing.push('title');
  if (!fields.description?.trim()) missing.push('description');
  if (!fields.priceMinor || fields.priceMinor <= 0) missing.push('priceMinor');
  if (!fields.portion?.trim()) missing.push('portion');
  if (!fields.ingredients?.length) missing.push('ingredients');
  if (!fields.allergenInfoComplete) missing.push('allergenInfoComplete');
  if (fields.allergensDeclared == null) missing.push('allergensDeclared');
  if (fields.crossContact == null) missing.push('crossContact');
  if (!fields.storage?.trim()) missing.push('storage');
  return missing;
}

const FIELD_COLUMNS = `v.title, v.description, v.price_minor AS "priceMinor", v.currency, v.portion, v.ingredients,
  v.allergens_declared AS "allergensDeclared", v.cross_contact AS "crossContact",
  v.allergen_info_complete AS "allergenInfoComplete", v.storage, v.methods, v.order_types AS "orderTypes"`;

async function insertVersion(tx: Tx, listingId: string, version: number, currency: string,
  fields: ListingFields & Partial<ListingMethods>, actorId: string, now: Date,
): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO listing_versions (listing_id, version, title, description, price_minor, currency, portion, ingredients,
       allergens_declared, cross_contact, allergen_info_complete, storage, methods, order_types, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
       COALESCE($13::text[], '{pickup}'), COALESCE($14::text[], '{ready}'), $15, $16) RETURNING id`,
    [listingId, version, fields.title ?? null, fields.description ?? null, fields.priceMinor ?? null, currency, fields.portion ?? null,
      fields.ingredients ?? [], fields.allergensDeclared ?? null, fields.crossContact ?? null, fields.allergenInfoComplete ?? false,
      fields.storage ?? null, fields.methods ?? null, fields.orderTypes ?? null, actorId, now],
  );
  return rows[0].id;
}

export async function createListing(tx: Tx, actor: Actor, fields: ListingFields, now: Date) {
  const maker = await requireOwnMaker(tx, actor, 'share');
  const market = await getMarket(tx, maker.marketId);
  const missing = listingMissingFields(fields);
  const status = missing.length ? 'incomplete' : 'draft';
  const { rows } = await tx.query<{ id: string }>(
    'INSERT INTO listings (maker_id, market_id, status, current_version, created_at) VALUES ($1, $2, $3, 1, $4) RETURNING id',
    [maker.id, maker.marketId, status, now],
  );
  const listingId = rows[0].id;
  const versionId = await insertVersion(tx, listingId, 1, market.currency, fields, actor.personId, now);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'listing.created', subjectType: 'listing', subjectId: listingId,
    marketId: maker.marketId, after: { version: 1 }, at: now,
  });
  return { listingId, versionId, version: 1, status, missing };
}

async function lockOwnListing(tx: Tx, makerId: string, listingId: string): Promise<Listing> {
  const { rows } = await tx.query<Listing>(
    `SELECT id, status, current_version AS "currentVersion", published_version AS "publishedVersion", market_id AS "marketId"
     FROM listings WHERE id = $1 AND maker_id = $2 FOR UPDATE`,
    [listingId, makerId],
  );
  if (!rows[0]) throw err.notFound('listing_not_found');
  return rows[0];
}

async function getVersion(db: Queryable, listingId: string, version: number): Promise<ListingVersion> {
  const { rows } = await db.query<ListingVersion>(
    `SELECT v.id, v.version, ${FIELD_COLUMNS} FROM listing_versions v WHERE v.listing_id = $1 AND v.version = $2`,
    [listingId, version],
  );
  return rows[0];
}

export async function reviseListing(tx: Tx, actor: Actor, listingId: string, patch: ListingFields, now: Date) {
  const maker = await requireOwnMaker(tx, actor, 'share');
  const listing = await lockOwnListing(tx, maker.id, listingId);
  const previous = await getVersion(tx, listingId, listing.currentVersion);
  const changes = Object.entries(patch).filter(([, value]) => value !== undefined);
  const fields = { ...previous, ...Object.fromEntries(changes) };
  const version = listing.currentVersion + 1;
  const versionId = await insertVersion(tx, listingId, version, previous.currency, fields, actor.personId, now);
  const missing = listingMissingFields(fields);
  let status = listing.status;
  if (status === 'draft' || status === 'incomplete') status = missing.length ? 'incomplete' : 'draft';

  await tx.query('UPDATE listings SET current_version = $2, status = $3 WHERE id = $1', [listingId, version, status]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'listing.revised', subjectType: 'listing', subjectId: listingId,
    marketId: listing.marketId, after: { version, changed: changes.map(([key]) => key) }, at: now,
  });
  return { listingId, versionId, version, status, missing };
}

export async function publishListing(tx: Tx, actor: Actor, listingId: string, now: Date) {
  const maker = await requireOwnMaker(tx, actor, 'share');
  const listing = await lockOwnListing(tx, maker.id, listingId);
  if (maker.status !== 'active') throw err.conflict('maker_not_active');
  await lockGuidanceMaterial(tx, maker.marketId);
  const readiness = await assessMakerReadiness(tx, maker);
  if (!readiness.ready) throw err.conflict('maker_not_ready', { blockers: readiness.blockers });
  if (listing.status === 'paused' || listing.status === 'archived' || listing.status === 'restricted') {
    throw err.conflict('listing_not_publishable');
  }

  const current = await getVersion(tx, listingId, listing.currentVersion);
  const missing = listingMissingFields(current);
  if (missing.length) throw err.invalid('listing_incomplete', { missing });
  const result = { listingId, status: 'active', publishedVersion: listing.currentVersion, versionId: current.id };
  if (listing.status === 'active' && listing.publishedVersion === listing.currentVersion) return result;

  await tx.query("UPDATE listings SET status = 'active', published_version = current_version WHERE id = $1", [listingId]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'listing.published', subjectType: 'listing', subjectId: listingId,
    marketId: listing.marketId, after: { version: listing.currentVersion }, at: now,
  });
  await appendOutbox(tx, {
    eventType: 'listing.published', aggregateType: 'listing', aggregateId: listingId, aggregateVersion: listing.currentVersion,
    marketId: listing.marketId, payload: { versionId: current.id }, occurredAt: now,
  });
  return result;
}

export async function listMakerListings(db: Queryable, makerId: string) {
  const { rows } = await db.query(
    `SELECT l.id AS "listingId", l.status, l.current_version AS "currentVersion", l.published_version AS "publishedVersion",
       v.id AS "versionId", ${FIELD_COLUMNS}
     FROM listings l JOIN listing_versions v ON v.listing_id = l.id AND v.version = l.current_version
     WHERE l.maker_id = $1 ORDER BY l.created_at DESC, l.id`,
    [makerId],
  );
  return rows;
}
