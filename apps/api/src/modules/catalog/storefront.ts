import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';
import { listPublicListings, type PublicListing } from '../inventory/discovery';
import { getMarket } from '../markets/markets';
import { requireOwnMaker } from './makers';

/** P03-15: a maker's store text per language. Every save is a new private version. Only the maker's approval makes one public. */

// PostgreSQL text and jsonb hold neither a NUL nor half of a surrogate pair.
export const plainText = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000\ud800-\udfff]*$/u);

export const storeContent = z.strictObject({
  title: plainText(120), description: plainText(2000), story: plainText(8000).nullable().default(null),
});
export type StoreContent = z.infer<typeof storeContent>;

interface CopyRow { version: number; content: StoreContent; approvedAt: Date | null }

async function latestCopy(db: Queryable, makerId: string, locale: string): Promise<CopyRow | undefined> {
  return (await db.query<CopyRow>(
    `SELECT version, content, approved_at AS "approvedAt" FROM store_copy WHERE maker_id = $1 AND locale = $2
     ORDER BY version DESC LIMIT 1`, [makerId, locale])).rows[0];
}

/** The maker row serializes saves and approvals, so the version compared here is still the latest when the change is written. */
async function lockLatest(tx: Tx, actor: Actor, locale: string, expectedVersion: number) {
  const maker = await requireOwnMaker(tx, actor, 'update');
  const latest = await latestCopy(tx, maker.id, locale);
  const version = latest?.version ?? 0;
  if (version !== expectedVersion) throw err.conflict('store_version_conflict', { version });
  return { maker, version };
}

export async function saveStoreCopy(tx: Tx, actor: Actor, input: {
  locale: string; expectedVersion: number; content: StoreContent;
}, clock: () => Date) {
  const { maker, version } = await lockLatest(tx, actor, input.locale, input.expectedVersion);
  if (!(await getMarket(tx, maker.marketId)).languages.includes(input.locale)) throw err.invalid('unsupported_locale');
  const now = clock();
  await tx.query(
    `INSERT INTO store_copy (maker_id, market_id, locale, version, content, actor_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [maker.id, maker.marketId, input.locale, version + 1, JSON.stringify(input.content), actor.personId, now]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'store.copy_saved', subjectType: 'maker', subjectId: maker.id, marketId: maker.marketId,
    after: { locale: input.locale, version: version + 1 }, at: now,
  });
  return { locale: input.locale, version: version + 1, approved: false };
}

/** Publishes exactly the version the maker names, and only while it is the latest. Approving it again changes nothing. */
export async function approveStoreCopy(tx: Tx, actor: Actor, input: { locale: string; expectedVersion: number }, clock: () => Date) {
  const { maker, version } = await lockLatest(tx, actor, input.locale, input.expectedVersion);
  const { rows: [live] } = await tx.query<{ version: number }>(
    'SELECT published_version AS version FROM store_publications WHERE maker_id = $1 AND locale = $2', [maker.id, input.locale]);
  if (live?.version === version) return { published: version };
  const now = clock();
  await tx.query(
    'UPDATE store_copy SET approved_by = $4, approved_at = $5 WHERE maker_id = $1 AND locale = $2 AND version = $3',
    [maker.id, input.locale, version, actor.personId, now]);
  await tx.query(
    `INSERT INTO store_publications (maker_id, market_id, locale, published_version, actor_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     ON CONFLICT (maker_id, locale) DO UPDATE SET published_version = EXCLUDED.published_version, actor_id = EXCLUDED.actor_id,
       updated_at = EXCLUDED.updated_at`,
    [maker.id, maker.marketId, input.locale, version, actor.personId, now]);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'store.approved', subjectType: 'maker', subjectId: maker.id, marketId: maker.marketId,
    before: { locale: input.locale, version: live?.version ?? null }, after: { locale: input.locale, version }, at: now,
  });
  return { published: version };
}

export async function getOwnStore(db: Queryable, actor: Actor) {
  const maker = await requireOwnMaker(db, actor);
  const { rows: locales } = await db.query(
    `SELECT DISTINCT ON (c.locale) c.locale, p.published_version AS "publishedVersion",
       json_build_object('version', c.version, 'content', c.content) AS latest, c.approved_at AS "approvedAt"
     FROM store_copy c LEFT JOIN store_publications p ON p.maker_id = c.maker_id AND p.locale = c.locale
     WHERE c.maker_id = $1 ORDER BY c.locale, c.version DESC`, [maker.id]);
  return {
    makerId: maker.id,
    locales: locales.map(({ approvedAt, latest, ...row }) => ({ ...row, latest: { ...latest, approvedAt } })),
  };
}

export interface PublicStore {
  makerId: string;
  publicName: string;
  locality: string;
  locale: string;
  approved: boolean;
  copyVersion: number | null;
  content: StoreContent | null;
  /** Languages the maker has approved. Another language is never served in place of the one asked for. */
  availableLocales: string[];
  canonicalUrl: string;
  listings: PublicListing[];
}

/**
 * The public store, by the visibility rule discovery uses. Hidden, restricted and unknown makers get one answer, and a waiting draft
 * or translation is not mentioned. This read carries no referral token, so opening it cannot attribute a customer to the maker.
 */
export async function getPublicStore(db: Queryable, origin: string, makerId: string, locale: string): Promise<PublicStore> {
  const { rows: [maker] } = await db.query<{ publicName: string; locality: string }>(
    `SELECT m.public_name AS "publicName", m.locality FROM makers m JOIN markets mk ON mk.id = m.market_id
     WHERE m.id = $1 AND m.status = 'active' AND mk.browsing_enabled AND mk.state IN ('active', 'paused')`, [makerId]);
  if (!maker) throw err.notFound('store_not_found');
  const { rows: published } = await db.query<{ locale: string; version: number; content: StoreContent | null }>(
    `SELECT p.locale, p.published_version AS version, CASE WHEN p.locale = $2 THEN c.content END AS content
     FROM store_publications p JOIN store_copy c ON c.maker_id = p.maker_id AND c.locale = p.locale AND c.version = p.published_version
     WHERE p.maker_id = $1 AND c.approved_at IS NOT NULL ORDER BY p.locale`, [makerId, locale]);
  const copy = published.find((row) => row.locale === locale);
  return {
    makerId, ...maker, locale, approved: !!copy, copyVersion: copy?.version ?? null, content: copy?.content ?? null,
    availableLocales: published.map((row) => row.locale), canonicalUrl: `${origin}/${locale}/stores/${makerId}`,
    listings: await listPublicListings(db, makerId),
  };
}
