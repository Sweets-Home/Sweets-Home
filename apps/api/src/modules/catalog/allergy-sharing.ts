import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import type { Actor } from '../identity/actor';
import { getPublicListing } from '../inventory/discovery';
import { getMarket } from '../markets/markets';
import { getPublishedOptions } from './options';
import { plainText } from './storefront';

/**
 * P03-15: what a maker discloses about a selection, who has read it, and a customer's private allergy preferences.
 * Preference content is written to and read from `allergy_preferences` only. It must not reach an audit row, a command receipt, a list
 * or an error. Guests' filters stay on their device.
 */

// ---------------------------------------------------------------- disclosures

export const DISCLOSURE_LABELS = {
  contains: { code: 'contains', en: 'Contains', ar: 'يحتوي على' },
  crossContact: { code: 'possible_cross_contact', en: 'Possible cross-contact', ar: 'احتمال التلامس العرضي' },
  unknown: { code: 'unknown', en: 'Unknown', ar: 'غير معروف' },
} as const;
type Part = 'contains' | 'crossContact';

interface Declared { ingredients: string[]; allergensDeclared: string[] | null; crossContact: string[] | null; allergenInfoComplete: boolean }

/** `none_declared` is a maker's finished answer. A missing answer, or an empty one never finished, is `unknown` and has no list. */
function part(label: typeof DISCLOSURE_LABELS[Part], names: string[] | null, complete: boolean) {
  if (names?.length) return { label, state: 'declared' as const, allergens: [...names].sort() };
  return names && complete ? { label, state: 'none_declared' as const, allergens: [] } : { label, state: 'unknown' as const, allergens: null };
}

function describe(declared: Declared) {
  const complete = declared.allergenInfoComplete;
  const about: Part[] = [];
  if (!complete || !declared.allergensDeclared) about.push('contains');
  if (!complete || !declared.crossContact) about.push('crossContact');
  return {
    contains: part(DISCLOSURE_LABELS.contains, declared.allergensDeclared, complete),
    crossContact: part(DISCLOSURE_LABELS.crossContact, declared.crossContact, complete),
    unknown: { label: DISCLOSURE_LABELS.unknown, applies: about.length > 0, about },
  };
}

/**
 * The published disclosure for a listing, or for one of its variants, whose declaration is complete in itself (P03-02). The selection
 * digest names what was chosen and survives new versions. The terms digest covers what is disclosed about it, with a revision, so a
 * disclosure that changes and changes back is still a change.
 */
export async function getDisclosure(db: Queryable, listingId: string, optionKey: string | null) {
  const listing = await getPublicListing(db, listingId);
  let declared: Declared = { ...listing, allergenInfoComplete: true }; // the public rule admits only completed listings
  let revision: number;
  if (optionKey === null) {
    revision = (await db.query<{ revision: number }>(
      `SELECT COALESCE(max(p.version), 0) + 1 AS revision FROM listing_versions v JOIN listing_versions p ON p.listing_id = v.listing_id
         AND p.version < v.version AND (p.ingredients, p.allergens_declared, p.cross_contact, p.allergen_info_complete)
           IS DISTINCT FROM (v.ingredients, v.allergens_declared, v.cross_contact, v.allergen_info_complete)
       WHERE v.id = $1`, [listing.versionId])).rows[0].revision;
  } else {
    const option = (await getPublishedOptions(db, listingId))?.options.find((o) => o.optionKey === optionKey);
    if (!option?.enabled) throw err.invalid('option_unavailable');
    declared = option;
    revision = option.disclosureVersion;
  }
  const selection = { listingId, optionKey };
  const { allergensDeclared, crossContact, allergenInfoComplete, ingredients } = declared;
  const sorted = (names: string[] | null) => names && [...names].sort();
  return {
    ...selection, versionId: listing.versionId, ingredients, disclosure: describe(declared),
    selectionDigest: digest(selection),
    termsDigest: digest({
      selection, revision, allergenInfoComplete, ingredients: sorted(ingredients), allergensDeclared: sorted(allergensDeclared),
      crossContact: sorted(crossContact),
    }),
  };
}

/** Whether this person still has to read the disclosure before choosing it, and whether that is because it changed. */
export async function getDisclosureStatus(db: Queryable, actor: Actor, listingId: string, optionKey: string | null) {
  const current = await getDisclosure(db, listingId, optionKey);
  const { rows } = await db.query<{ termsDigest: string; readAt: Date }>(
    'SELECT terms_digest AS "termsDigest", read_at AS "readAt" FROM disclosure_reads WHERE actor_id = $1 AND selection_digest = $2',
    [actor.personId, current.selectionDigest]);
  const read = rows.find((row) => row.termsDigest === current.termsDigest);
  const reason = read ? null : rows.length ? 'disclosure_changed' : 'not_acknowledged';
  return { ...current, acknowledgement: { required: !read, reason, readAt: read?.readAt ?? null } };
}

/**
 * Records that the person read the disclosure now in force. The digest they send only says which one they were shown: the server
 * computes its own and refuses a stale one. The listing is held so that a publication cannot slip in between.
 */
export async function acknowledgeDisclosure(tx: Tx, actor: Actor, input: {
  listingId: string; optionKey: string | null; termsDigest: string;
}, clock: () => Date) {
  const { rows: [held] } = await tx.query<{ marketId: string }>(
    'SELECT market_id AS "marketId" FROM listings WHERE id = $1 FOR SHARE', [input.listingId]);
  const current = await getDisclosure(tx, input.listingId, input.optionKey);
  if (current.termsDigest !== input.termsDigest) throw err.conflict('disclosure_changed', { current });
  const { selectionDigest, termsDigest } = current;
  const inserted = await tx.query(
    `INSERT INTO disclosure_reads (actor_id, market_id, selection_digest, selection, terms_digest, read_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6) ON CONFLICT ON CONSTRAINT disclosure_reads_once DO NOTHING`,
    [actor.personId, held.marketId, selectionDigest, JSON.stringify({ listingId: input.listingId, optionKey: input.optionKey }), termsDigest, clock()]);
  const { rows: [read] } = await tx.query<{ readId: string; readAt: Date }>(
    'SELECT id AS "readId", read_at AS "readAt" FROM disclosure_reads WHERE actor_id = $1 AND selection_digest = $2 AND terms_digest = $3',
    [actor.personId, selectionDigest, termsDigest]);
  return { isNew: inserted.rowCount === 1, read: { ...read, selectionDigest, termsDigest } };
}

// ---------------------------------------------------------------- private preferences

export const allergyPreferences = z.strictObject({
  allergens: z.array(plainText(40)).max(30).transform((names) => [...new Set(names)]),
  note: plainText(500).nullable().default(null),
}).refine((p) => p.allergens.length > 0 || p.note !== null);
export type AllergyPreferences = z.infer<typeof allergyPreferences>;

/**
 * Stands in for the content in the command receipt. A receipt outlives erasure and its digest has no key, so a short list of allergens
 * could be found by trying the likely ones. This value needs the server's secret.
 */
export const sealPreferences = (secret: string, personId: string, preferences: AllergyPreferences): string =>
  createHmac('sha256', secret).update(`allergy-preferences:${personId}:${digest(preferences)}`).digest('hex');

/** One customer's preferences and shares change one at a time. Taken before any row lock. */
async function lockCustomer(tx: Tx, customerId: string): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`allergy:${customerId}`]);
}

interface PreferenceRow { version: number; preferences: AllergyPreferences | null; consentedAt: Date; erasedAt: Date | null }
async function latestPreference(db: Queryable, customerId: string): Promise<PreferenceRow | undefined> {
  return (await db.query<PreferenceRow>(
    `SELECT version, preferences, consented_at AS "consentedAt", erased_at AS "erasedAt" FROM allergy_preferences
     WHERE customer_id = $1 ORDER BY version DESC LIMIT 1`, [customerId])).rows[0];
}

/** The owner's own read. There is deliberately no way to name another customer, and no staff read. */
export async function getOwnPreferences(db: Queryable, actor: Actor) {
  const latest = await latestPreference(db, actor.personId);
  return {
    version: latest?.version ?? 0, preferences: latest?.preferences ?? null,
    consentedAt: latest && !latest.erasedAt ? latest.consentedAt : null, erasedAt: latest?.erasedAt ?? null,
  };
}

export async function savePreferences(tx: Tx, actor: Actor, input: {
  marketId: string; expectedVersion: number; preferences: AllergyPreferences;
}, clock: () => Date) {
  await lockCustomer(tx, actor.personId);
  await getMarket(tx, input.marketId);
  const current = (await latestPreference(tx, actor.personId))?.version ?? 0;
  if (current !== input.expectedVersion) throw err.conflict('allergy_preference_version_conflict', { version: current });
  const now = clock();
  const version = current + 1;
  let id: string;
  try {
    ({ rows: [{ id }] } = await tx.query<{ id: string }>(
      `INSERT INTO allergy_preferences (customer_id, market_id, version, preferences, consented_at, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $1, $5) RETURNING id`,
      [actor.personId, input.marketId, version, JSON.stringify(input.preferences), now]));
  } catch (error) {
    // A database error quotes the row it refused, and unexpected errors are logged.
    throw new Error(`allergy preference was not saved (${(error as { code?: string }).code ?? 'unknown'})`);
  }
  await recordAudit(tx, {
    actorId: actor.personId, action: 'allergy_preference.saved', subjectType: 'allergy_preference', subjectId: id,
    marketId: input.marketId, after: { version }, at: now,
  });
  return { version };
}

/**
 * Erases the content of every version and ends every share. It takes no expected version: a stale screen must not stop someone from
 * erasing their own health data.
 */
export async function erasePreferences(tx: Tx, actor: Actor, clock: () => Date) {
  await lockCustomer(tx, actor.personId);
  const now = clock();
  const { rows: live } = await tx.query<{ id: string }>(
    'SELECT id FROM allergy_shares WHERE customer_id = $1 AND revoked_at IS NULL ORDER BY id FOR UPDATE', [actor.personId]);
  for (const { id } of live) await endShare(tx, actor, id, now);
  const { rows: erased } = await tx.query<{ id: string; marketId: string; version: number }>(
    `UPDATE allergy_preferences SET preferences = NULL, erased_at = $2 WHERE customer_id = $1 AND erased_at IS NULL
     RETURNING id, market_id AS "marketId", version`, [actor.personId, now]);
  for (const { id, marketId, version } of erased) {
    await recordAudit(tx, {
      actorId: actor.personId, action: 'allergy_preference.erased', subjectType: 'allergy_preference', subjectId: id, marketId, after: { version }, at: now,
    });
  }
  return { version: (await latestPreference(tx, actor.personId))?.version ?? 0, erased: true };
}

// ---------------------------------------------------------------- shares

export type ShareTarget = { inquiryId: string } | { orderId: string };
const parentOf = (target: ShareTarget) => 'inquiryId' in target
  ? { id: target.inquiryId, table: 'inquiries', column: 'inquiry_id' } : { id: target.orderId, table: 'seller_orders', column: 'seller_order_id' };

/** Gives one maker one version for one inquiry or order. Sharing a newer version replaces the earlier share in the same step. */
export async function shareAllergies(tx: Tx, actor: Actor, input: {
  target: ShareTarget; makerId: string; preferenceVersion: number;
}, clock: () => Date) {
  await lockCustomer(tx, actor.personId);
  const parent = parentOf(input.target);
  const { rows: [scope] } = await tx.query<{ marketId: string; closed: boolean }>(
    `SELECT market_id AS "marketId", ${parent.table === 'inquiries' ? 'false' : 'terminal_at IS NOT NULL'} AS closed
     FROM ${parent.table} WHERE id = $1 AND customer_id = $2 AND maker_id = $3 FOR SHARE`, [parent.id, actor.personId, input.makerId]);
  if (!scope) throw err.notFound('share_target_not_found');
  if (scope.closed) throw err.conflict('order_closed');
  const latest = await latestPreference(tx, actor.personId);
  if (latest?.erasedAt) throw err.conflict('allergy_preference_erased', { version: latest.version });
  if (latest?.version !== input.preferenceVersion) throw err.conflict('allergy_preference_version_conflict', { version: latest?.version ?? 0 });

  const { rows: [live] } = await tx.query<{ id: string; version: number }>(
    `SELECT id, preference_version AS version FROM allergy_shares WHERE ${parent.column} = $1 AND revoked_at IS NULL FOR UPDATE`, [parent.id]);
  if (live?.version === latest.version) return { isNew: false, shareId: live.id };
  const now = clock();
  if (live) await endShare(tx, actor, live.id, now);
  const { rows: [{ id }] } = await tx.query<{ id: string }>(
    `INSERT INTO allergy_shares (customer_id, maker_id, market_id, ${parent.column}, preference_version, consented_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $1, $6) RETURNING id`,
    [actor.personId, input.makerId, scope.marketId, parent.id, latest.version, now]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'allergy_share.granted', subjectType: 'allergy_share', subjectId: id, marketId: scope.marketId,
    after: { makerId: input.makerId, ...input.target, preferenceVersion: latest.version }, at: now,
  });
  return { isNew: true, shareId: id };
}

async function endShare(tx: Tx, actor: Actor, shareId: string, now: Date): Promise<Date> {
  const { rows: [share] } = await tx.query<{ revokedAt: Date; marketId: string }>(
    `UPDATE allergy_shares SET revoked_at = GREATEST($2::timestamptz, consented_at) WHERE id = $1 RETURNING revoked_at AS "revokedAt", market_id AS "marketId"`,
    [shareId, now]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'allergy_share.revoked', subjectType: 'allergy_share', subjectId: shareId, marketId: share.marketId, at: now,
  });
  return share.revokedAt;
}

export async function revokeShare(tx: Tx, actor: Actor, shareId: string, clock: () => Date) {
  await lockCustomer(tx, actor.personId);
  const { rows: [share] } = await tx.query<{ revokedAt: Date | null }>(
    'SELECT revoked_at AS "revokedAt" FROM allergy_shares WHERE id = $1 AND customer_id = $2 FOR UPDATE', [shareId, actor.personId]);
  if (!share) throw err.notFound('allergy_share_not_found');
  return { shareId, revokedAt: share.revokedAt ?? await endShare(tx, actor, shareId, clock()) };
}

/** The customer's record of who can see, or could see, which version. It never repeats the content. */
export async function listOwnShares(db: Queryable, actor: Actor) {
  const { rows } = await db.query(
    `SELECT id AS "shareId", maker_id AS "makerId", inquiry_id AS "inquiryId", seller_order_id AS "orderId",
       preference_version AS "preferenceVersion", consented_at AS "consentedAt", revoked_at AS "revokedAt"
     FROM allergy_shares WHERE customer_id = $1 ORDER BY consented_at DESC, id LIMIT 100`, [actor.personId]);
  return rows;
}

/**
 * The only read of a customer's preferences by anyone else: the person who owns the maker, for one live share. No staff role opens it.
 * An order still in its buffer is unknown to its maker, so its share is too. Every refusal is the same 404.
 */
export async function readShareAsMaker(db: Queryable, actor: Actor, target: ShareTarget) {
  const parent = parentOf(target);
  const { rows: [share] } = await db.query<{ shareId: string; preferenceVersion: number; preferences: AllergyPreferences; consentedAt: Date }>(
    `SELECT s.id AS "shareId", s.preference_version AS "preferenceVersion", p.preferences, s.consented_at AS "consentedAt"
     FROM allergy_shares s JOIN makers m ON m.id = s.maker_id AND m.person_id = $2
     JOIN allergy_preferences p ON p.customer_id = s.customer_id AND p.version = s.preference_version AND p.preferences IS NOT NULL
     LEFT JOIN seller_orders o ON o.id = s.seller_order_id
     WHERE s.${parent.column} = $1 AND s.revoked_at IS NULL
       AND (s.seller_order_id IS NULL OR (o.status <> 'held' AND o.response_deadline_at IS NOT NULL))`, [parent.id, actor.personId]);
  if (!share) throw err.notFound('allergy_share_not_found');
  return share;
}
