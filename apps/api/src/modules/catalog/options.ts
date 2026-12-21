import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { requireOwnMaker } from './makers';

/** P03-02: variants of a listing version (size, flavour, chilled or not). A variant belongs to one immutable listing version. */

export interface OptionInput {
  optionKey: string;
  label: string;
  priceMinor: number;
  ingredients: string[];
  allergensDeclared?: string[] | null;
  crossContact?: string[] | null;
  allergenInfoComplete: boolean;
  enabled: boolean;
  methods: string[];
  orderTypes: string[];
  workUnits: number;
}

export interface ListingOption extends Required<Omit<OptionInput, 'allergensDeclared' | 'crossContact'>> {
  id: string;
  currency: string;
  disclosureVersion: number;
  allergensDeclared: string[] | null;
  crossContact: string[] | null;
}

const OPTION_COLUMNS = `o.id, o.option_key AS "optionKey", o.label, o.price_minor AS "priceMinor", o.currency,
  o.disclosure_version AS "disclosureVersion", o.ingredients, o.allergens_declared AS "allergensDeclared", o.cross_contact AS "crossContact",
  o.allergen_info_complete AS "allergenInfoComplete", o.enabled, o.methods, o.order_types AS "orderTypes", o.work_units AS "workUnits"`;

const sameSet = (a: readonly string[] | null, b: readonly string[] | null): boolean =>
  a === null || b === null ? a === b : [...a].sort().join('\u0000') === [...b].sort().join('\u0000');

/** Dated orders only use variants that are on, fully disclosed and open to preorder or custom work. */
export function isOrderableOption(option: ListingOption): boolean {
  return option.enabled && option.allergenInfoComplete && option.allergensDeclared !== null && option.crossContact !== null
    && option.orderTypes.some((type) => type === 'preorder' || type === 'custom');
}

export async function listVersionOptions(db: Queryable, versionId: string): Promise<ListingOption[]> {
  const { rows } = await db.query<ListingOption>(
    `SELECT ${OPTION_COLUMNS} FROM listing_options o WHERE o.listing_version_id = $1 ORDER BY o.option_key`, [versionId],
  );
  return rows;
}

/**
 * Give the listing's current, unpublished version its variants. Variants are history, so they are set once per version; to change
 * one, revise the listing and set them again on the new version. `expectedVersion` is the listing version being given variants. A changed disclosure raises its disclosure version.
 */
export async function setListingOptions(
  tx: Tx, actor: Actor, listingId: string, expectedVersion: number, inputs: readonly OptionInput[], now: Date,
) {
  const keys = new Set(inputs.map((input) => input.optionKey));
  if (keys.size !== inputs.length) throw err.invalid('duplicate_option_key');
  const maker = await requireOwnMaker(tx, actor, 'share');
  const { rows: [listing] } = await tx.query<{ id: string; marketId: string; currentVersion: number; publishedVersion: number | null }>(
    `SELECT id, market_id AS "marketId", current_version AS "currentVersion", published_version AS "publishedVersion"
     FROM listings WHERE id = $1 AND maker_id = $2 FOR UPDATE`, [listingId, maker.id],
  );
  if (!listing) throw err.notFound('listing_not_found');
  if (expectedVersion !== listing.currentVersion) throw err.conflict('listing_version_conflict', { version: listing.currentVersion });
  if (listing.publishedVersion === listing.currentVersion) throw err.conflict('listing_version_published');
  const { rows: [version] } = await tx.query<{ id: string; currency: string }>(
    'SELECT id, currency FROM listing_versions WHERE listing_id = $1 AND version = $2', [listingId, listing.currentVersion],
  );
  if ((await listVersionOptions(tx, version.id)).length) throw err.conflict('options_already_set');

  const { rows: before } = await tx.query<ListingOption>(
    `SELECT DISTINCT ON (o.option_key) ${OPTION_COLUMNS} FROM listing_options o JOIN listing_versions v ON v.id = o.listing_version_id
     WHERE o.listing_id = $1 AND v.version < $2 ORDER BY o.option_key, v.version DESC`, [listingId, listing.currentVersion],
  );
  const earlier = new Map(before.map((row) => [row.optionKey, row]));
  for (const input of inputs) {
    const prior = earlier.get(input.optionKey);
    const allergens = input.allergensDeclared ?? null;
    const cross = input.crossContact ?? null;
    const unchanged = prior && sameSet(prior.ingredients, input.ingredients) && sameSet(prior.allergensDeclared, allergens)
      && sameSet(prior.crossContact, cross) && prior.allergenInfoComplete === input.allergenInfoComplete;
    const disclosureVersion = prior ? prior.disclosureVersion + (unchanged ? 0 : 1) : 1;
    await tx.query(
      `INSERT INTO listing_options (listing_id, listing_version_id, maker_id, market_id, option_key, label, price_minor, currency,
         disclosure_version, ingredients, allergens_declared, cross_contact, allergen_info_complete, enabled, methods, order_types,
         work_units, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [listingId, version.id, maker.id, listing.marketId, input.optionKey, input.label, input.priceMinor, version.currency,
        disclosureVersion, input.ingredients, allergens, cross, input.allergenInfoComplete, input.enabled, input.methods,
        input.orderTypes, input.workUnits, actor.personId, now],
    );
  }
  await recordAudit(tx, {
    actorId: actor.personId, action: 'listing.options_set', subjectType: 'listing', subjectId: listingId, marketId: listing.marketId,
    after: { version: listing.currentVersion, options: [...keys].sort() }, at: now,
  });
  return { listingId, versionId: version.id, version: listing.currentVersion, options: await listVersionOptions(tx, version.id) };
}

/** The maker's own view of the current version's variants, disabled ones included. */
export async function getOwnOptions(db: Queryable, actor: Actor, listingId: string) {
  const maker = await requireOwnMaker(db, actor);
  const { rows: [version] } = await db.query<{ id: string; version: number }>(
    `SELECT v.id, v.version FROM listings l JOIN listing_versions v ON v.listing_id = l.id AND v.version = l.current_version
     WHERE l.id = $1 AND l.maker_id = $2`, [listingId, maker.id],
  );
  if (!version) throw err.notFound('listing_not_found');
  return { listingId, versionId: version.id, version: version.version, options: await listVersionOptions(db, version.id) };
}

/** Variants of the published version of a listing that is on sale. Undefined when the listing is not publicly visible. */
export async function getPublishedOptions(db: Queryable, listingId: string): Promise<{ versionId: string; options: ListingOption[] } | null> {
  const { rows: [version] } = await db.query<{ id: string }>(
    `SELECT v.id FROM listings l
     JOIN listing_versions v ON v.listing_id = l.id AND v.version = l.published_version
     JOIN makers m ON m.id = l.maker_id AND m.market_id = l.market_id
     JOIN markets mk ON mk.id = l.market_id
     WHERE l.id = $1 AND l.status = 'active' AND m.status = 'active' AND mk.browsing_enabled AND mk.state IN ('active', 'paused')`, [listingId],
  );
  return version ? { versionId: version.id, options: await listVersionOptions(db, version.id) } : null;
}

/** What buyers may see of a variant. Kitchen effort (work units) stays private. */
export function publicOption(option: ListingOption) {
  const { workUnits: _workUnits, ...visible } = option;
  return visible;
}
