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

/** A character a person can see. Joiners, direction marks, fillers and blanks are not. */
export const VISIBLE = /(?![\p{Default_Ignorable_Code_Point}\u2800])[\p{L}\p{N}\p{P}\p{S}]/u;

/** One spelling for a name: composed letters, and one plain space wherever there is any kind or number of spaces. */
export const plainName = (name: string) => name.normalize('NFC').replace(/\s+/gu, ' ').trim();

/**
 * An allergen's name in its one spelling. `max` applies to that spelling, which can be longer or shorter than what was typed, so a stored
 * name is always accepted again. One that is too long is refused, never cut. So is one nobody could see, because it would warn of nothing.
 */
export const allergenName = (max: number) =>
  z.string().transform(plainName).pipe(plainText(max).refine((name) => VISIBLE.test(name), { message: 'invalid_text' }));

/** One list from several, without repeats that differ only in letter case or in {@link plainName}. The first spelling wins. */
export function combined(...lists: (readonly string[])[]): string[] {
  const names = new Map<string, string>();
  for (const name of lists.flat()) {
    const key = plainName(name.toLowerCase());
    if (!names.has(key)) names.set(key, plainName(name));
  }
  return [...names.values()].sort();
}

/**
 * What is disclosed about a selection. A variant's allergens add to its listing's and never replace them (founder decision, Ahmed Salah,
 * 2026-12-22, awaiting Abdulrahman Ibrahim's confirmation). `none_declared` needs a finished answer from every source, all empty. A
 * missing answer, or an empty one never finished, is `unknown` and has no list. Names that are declared show even when a source is
 * unfinished, and `unknown.about` says which part may be missing more.
 */
function describe(sources: Declared[]) {
  const about: Part[] = [];
  const part = (name: Part, lists: (string[] | null)[]) => {
    const finished = sources.every((source) => source.allergenInfoComplete) && lists.every((list) => list !== null);
    if (!finished) about.push(name);
    const label = DISCLOSURE_LABELS[name];
    const allergens = combined(...lists.map((list) => list ?? []));
    if (allergens.length) return { label, state: 'declared' as const, allergens };
    return finished ? { label, state: 'none_declared' as const, allergens } : { label, state: 'unknown' as const, allergens: null };
  };
  const contains = part('contains', sources.map((source) => source.allergensDeclared));
  const crossContact = part('crossContact', sources.map((source) => source.crossContact));
  return { contains, crossContact, unknown: { label: DISCLOSURE_LABELS.unknown, applies: about.length > 0, about } };
}

/**
 * The published disclosure for a listing, or for one of its variants together with what its listing declares. The selection digest names
 * what was chosen and survives new versions. The terms digest covers everything disclosed about it, with revisions, so a disclosure that
 * changes and changes back is still a change, and a change to the listing is a change for each of its variants.
 */
export async function getDisclosure(db: Queryable, listingId: string, optionKey: string | null) {
  const listing = await getPublicListing(db, listingId);
  const whole: Declared = { ...listing, allergenInfoComplete: true }; // the public rule admits only completed listings
  const { rows: [{ revision: listingRevision }] } = await db.query<{ revision: number }>(
    `SELECT COALESCE(max(p.version), 0) + 1 AS revision FROM listing_versions v JOIN listing_versions p ON p.listing_id = v.listing_id
       AND p.version < v.version AND (p.ingredients, p.allergens_declared, p.cross_contact, p.allergen_info_complete)
         IS DISTINCT FROM (v.ingredients, v.allergens_declared, v.cross_contact, v.allergen_info_complete)
     WHERE v.id = $1`, [listing.versionId]);
  let declared = whole;
  let revision = listingRevision;
  if (optionKey !== null) {
    const option = (await getPublishedOptions(db, listingId))?.options.find((o) => o.optionKey === optionKey);
    if (!option?.enabled) throw err.invalid('option_unavailable');
    declared = option;
    revision = option.disclosureVersion;
  }
  const selection = { listingId, optionKey };
  const sorted = (names: string[] | null) => names && [...names].sort();
  const terms = (d: Declared, version: number) => ({
    revision: version, allergenInfoComplete: d.allergenInfoComplete, ingredients: sorted(d.ingredients),
    allergensDeclared: sorted(d.allergensDeclared), crossContact: sorted(d.crossContact),
  });
  const variant = optionKey !== null;
  return {
    ...selection, versionId: listing.versionId, ingredients: declared.ingredients, listingIngredients: variant ? whole.ingredients : null,
    disclosure: describe(variant ? [whole, declared] : [whole]),
    selectionDigest: digest(selection),
    termsDigest: digest({ selection, ...terms(declared, revision), ...(variant ? { listing: terms(whole, listingRevision) } : {}) }),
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
  allergens: z.array(allergenName(40)).max(30).transform((names) => [...new Set(names)]),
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

/**
 * How long a maker can still open a share after its order closes, or after the customer's last message on an inquiry that never
 * became an order (founder decision, Ahmed Salah, 2026-12-22, awaiting Abdulrahman Ibrahim's confirmation). The maker's own messages never
 * count, or a maker could keep access for ever by writing. Elapsed time: at exactly 30 days it has ended.
 */
export const SHARE_ACCESS_AFTER_END_MS = 30 * 86_400_000;

/** Each instant at which the customer was active on inquiry `i`: when they opened it, and each message they sent. */
const CUSTOMER_ACTIVITY = `SELECT i.created_at AS at WHERE i.id IS NOT NULL
           UNION ALL SELECT tm.created_at FROM order_threads t JOIN thread_messages tm ON tm.thread_id = t.id
             WHERE t.inquiry_id = i.id AND tm.sender_id = i.customer_id`;

/**
 * When access to share `s` ends or ended; null while it is open without an end. `$1` is SHARE_ACCESS_AFTER_END_MS. One rule for a whole
 * conversation, whichever side the share was made on:
 * - On its own, a share on an order ends 30 days after that order (`shared`) closes. A share on an inquiry ends when the customer has been
 *   silent for 30 days, measured between their messages and starting from the inquiry itself, so their message extends access that is still
 *   open and cannot bring back access that has ended.
 * - If that end had not come when an order of the conversation was confirmed (`agreed`), the share follows that order instead: open while
 *   the order is, then for 30 days. If it had come, it stands.
 */
const WINDOW = `$1::bigint * interval '1 millisecond'`;
/** When each 30-day silence of the customer on inquiry `i` ran out. The last one has not been broken, so it may still be ahead. */
const SILENCES = `SELECT a.at + ${WINDOW} AS ends_at FROM (
         SELECT x.at, lead(x.at) OVER (ORDER BY x.at) AS next FROM (
           ${CUSTOMER_ACTIVITY}) x) a
       WHERE a.next IS NULL OR a.next >= a.at + ${WINDOW}`;
/** `silences` is where a share on an inquiry finds that inquiry's {@link SILENCES}: worked out on the spot, or already at hand. */
const shareParents = (silences: string) => `LEFT JOIN seller_orders shared ON shared.id = s.seller_order_id
     LEFT JOIN inquiries i ON i.id = COALESCE(s.inquiry_id, (SELECT linked.id FROM inquiries linked WHERE linked.seller_order_id = shared.id),
       (shared.terms->'quote'->>'inquiryId')::uuid)
     LEFT JOIN seller_orders agreed ON agreed.id = i.seller_order_id
     CROSS JOIN LATERAL (SELECT CASE WHEN s.seller_order_id IS NOT NULL THEN shared.terminal_at + ${WINDOW} ELSE (
       SELECT min(silence.ends_at) FROM (${silences}) silence WHERE silence.ends_at > s.consented_at) END AS ends_at) alone`;
const SHARE_PARENTS = shareParents(SILENCES);
const ACCESS_ENDS_AT = `LEAST(s.revoked_at, CASE WHEN alone.ends_at <= COALESCE(agreed.confirmed_at, agreed.created_at) OR agreed.id IS NULL
       THEN alone.ends_at ELSE agreed.terminal_at + ${WINDOW} END)`;

export type ShareTarget = { inquiryId: string } | { orderId: string };
const parentOf = (target: ShareTarget) => 'inquiryId' in target
  ? { id: target.inquiryId, column: 'inquiry_id' } : { id: target.orderId, column: 'seller_order_id' };

/**
 * One conversation is one sharing scope (P03-05): an inquiry, the order it became and every order made from one of its quotes. A share made
 * on any of them is the share of all of them, so a maker never reads a list the customer has replaced or revoked elsewhere. An order names
 * its quote from the moment it is created, so the scope does not move when a confirmation links the two.
 */
async function scopeOf(db: Queryable, target: ShareTarget): Promise<{ inquiryId: string | null; orderIds: string[] }> {
  const inquiryId = 'inquiryId' in target ? target.inquiryId : (await db.query<{ inquiryId: string | null }>(
    `SELECT COALESCE(i.id, (o.terms->'quote'->>'inquiryId')::uuid) AS "inquiryId"
     FROM seller_orders o LEFT JOIN inquiries i ON i.seller_order_id = o.id WHERE o.id = $1`, [target.orderId])).rows[0]?.inquiryId ?? null;
  const { rows } = await db.query<{ id: string }>(
    `SELECT o.id FROM inquiries i JOIN seller_orders o ON o.customer_id = i.customer_id AND o.maker_id = i.maker_id
       AND (o.id = i.seller_order_id OR o.terms->'quote'->>'inquiryId' = i.id::text) WHERE i.id = $1`, [inquiryId]);
  const orderIds = new Set(rows.map((row) => row.id));
  if ('orderId' in target) orderIds.add(target.orderId);
  return { inquiryId, orderIds: [...orderIds] };
}
const inScope = (inquiry: number, orders: number) => `(s.inquiry_id = $${inquiry} OR s.seller_order_id = ANY($${orders}::uuid[]))`;

/**
 * Holds what is shared about, so it cannot close or change hands meanwhile. An inquiry that became an order follows that order, whose row
 * is locked first, as the message routes do.
 */
async function lockScope(tx: Tx, customerId: string, makerId: string, target: ShareTarget) {
  const lockOrderRow = async (id: string) => (await tx.query<{ marketId: string; closed: boolean }>(
    `SELECT market_id AS "marketId", terminal_at IS NOT NULL AS closed FROM seller_orders
     WHERE id = $1 AND customer_id = $2 AND maker_id = $3 FOR SHARE`, [id, customerId, makerId])).rows[0];
  if ('orderId' in target) {
    const order = await lockOrderRow(target.orderId);
    if (!order) throw err.notFound('share_target_not_found');
    if (order.closed) throw err.conflict('order_closed');
    return { marketId: order.marketId, converted: true };
  }
  const inquiry = async (lock: string) => (await tx.query<{ marketId: string; orderId: string | null }>(
    `SELECT market_id AS "marketId", seller_order_id AS "orderId" FROM inquiries
     WHERE id = $1 AND customer_id = $2 AND maker_id = $3 ${lock}`, [target.inquiryId, customerId, makerId])).rows[0];
  const seen = await inquiry('');
  if (!seen) throw err.notFound('share_target_not_found');
  const order = seen.orderId ? await lockOrderRow(seen.orderId) : null;
  // Converted between the read and the lock: its order was not locked, so ask for a retry rather than risk a deadlock.
  if ((await inquiry('FOR SHARE')).orderId !== seen.orderId) throw err.conflict('inquiry_converted');
  if (seen.orderId && (!order || order.closed)) throw err.conflict('order_closed');
  return { marketId: seen.marketId, converted: seen.orderId !== null };
}

/**
 * Gives one maker one version for one inquiry or order. Sharing a newer version, on the other side of the same conversation, or again after
 * access ended, replaces the earlier share.
 */
export async function shareAllergies(tx: Tx, actor: Actor, input: {
  target: ShareTarget; makerId: string; preferenceVersion: number;
}, clock: () => Date) {
  await lockCustomer(tx, actor.personId);
  const parent = parentOf(input.target);
  const scope = await lockScope(tx, actor.personId, input.makerId, input.target);
  const latest = await latestPreference(tx, actor.personId);
  if (latest?.erasedAt) throw err.conflict('allergy_preference_erased', { version: latest.version });
  if (latest?.version !== input.preferenceVersion) throw err.conflict('allergy_preference_version_conflict', { version: latest?.version ?? 0 });

  const { inquiryId, orderIds } = await scopeOf(tx, input.target);
  const { rows: live } = await tx.query<{ id: string; version: number; same: boolean; endsAt: Date | null }>(
    `SELECT s.id, s.preference_version AS version, s.${parent.column} IS NOT DISTINCT FROM $2 AS same, ${ACCESS_ENDS_AT} AS "endsAt"
     FROM allergy_shares s ${SHARE_PARENTS}
     WHERE ${inScope(3, 4)} AND s.revoked_at IS NULL ORDER BY s.id FOR UPDATE OF s`, [SHARE_ACCESS_AFTER_END_MS, parent.id, inquiryId, orderIds]);
  const now = clock();
  if (!scope.converted) {
    const { rows: [{ last }] } = await tx.query<{ last: Date }>(
      `SELECT (SELECT max(x.at) FROM (${CUSTOMER_ACTIVITY}) x) AS last FROM inquiries i WHERE i.id = $1`, [parent.id]);
    // The share would have ended before it began. The customer sends a message first, then shares again.
    if (+now >= +last + SHARE_ACCESS_AFTER_END_MS) throw err.conflict('inquiry_inactive', { nextStep: 'send_message' });
  }
  const [only] = live;
  if (live.length === 1 && only.same && only.version === latest.version && (!only.endsAt || now < only.endsAt)) return { isNew: false, shareId: only.id };
  for (const { id: earlier } of live) await endShare(tx, actor, earlier, now);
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

/** Ends the share and any other that is live in the same conversation. Revoking one that had already ended changes nothing. */
export async function revokeShare(tx: Tx, actor: Actor, shareId: string, clock: () => Date) {
  await lockCustomer(tx, actor.personId);
  const { rows: [share] } = await tx.query<{ revokedAt: Date | null; inquiryId: string | null; orderId: string }>(
    `SELECT revoked_at AS "revokedAt", inquiry_id AS "inquiryId", seller_order_id AS "orderId" FROM allergy_shares WHERE id = $1 AND customer_id = $2 FOR UPDATE`,
    [shareId, actor.personId]);
  if (!share) throw err.notFound('allergy_share_not_found');
  if (share.revokedAt) return { shareId, revokedAt: share.revokedAt };
  const { inquiryId, orderIds } = await scopeOf(tx, share.inquiryId ? { inquiryId: share.inquiryId } : { orderId: share.orderId });
  const { rows: others } = await tx.query<{ id: string }>(
    `SELECT s.id FROM allergy_shares s WHERE ${inScope(1, 2)} AND s.revoked_at IS NULL AND s.id <> $3 ORDER BY s.id FOR UPDATE`, [inquiryId, orderIds, shareId]);
  const now = clock();
  for (const { id } of others) await endShare(tx, actor, id, now);
  return { shareId, revokedAt: await endShare(tx, actor, shareId, now) };
}

/**
 * The customer's record of who can see, or could see, which version. It never repeats the content. Shares a maker can still read come
 * first and are all listed; ended ones follow, newest first, while the list is under 100. Shares are gathered by conversation, each
 * conversation is read once, and its silences travel with its shares. No conversation is looked up per share, so the time follows the number of
 * conversations and messages, whatever the planner expects. OFFSET 0 keeps the reading before the unpacking.
 */
export async function listOwnShares(db: Queryable, actor: Actor, now: Date) {
  const { rows } = await db.query(
    `WITH conversations AS (
       SELECT c.shares, (SELECT array_agg(ended.ends_at) FROM inquiries i CROSS JOIN LATERAL (${SILENCES}) ended WHERE i.id = c.inquiry_id) AS silences
       FROM (SELECT inquiry_id, array_agg(a) AS shares FROM allergy_shares a WHERE customer_id = $2 GROUP BY inquiry_id) c OFFSET 0
     ), own AS (
       SELECT s.*, ${ACCESS_ENDS_AT} AS access_ends_at
       FROM conversations c CROSS JOIN LATERAL unnest(c.shares) s ${shareParents('SELECT unnest(c.silences) AS ends_at')}
     ), ranked AS (
       SELECT *, row_number() OVER (ORDER BY live DESC, consented_at DESC, id) AS place
       FROM (SELECT *, COALESCE(access_ends_at > $3, true) AS live FROM own) o
     )
     SELECT id AS "shareId", maker_id AS "makerId", inquiry_id AS "inquiryId", seller_order_id AS "orderId",
       preference_version AS "preferenceVersion", consented_at AS "consentedAt", revoked_at AS "revokedAt", access_ends_at AS "accessEndsAt"
     FROM ranked WHERE live OR place <= 100 ORDER BY place`, [SHARE_ACCESS_AFTER_END_MS, actor.personId, now]);
  return rows;
}

/**
 * The only read of a customer's preferences by anyone else: the person who owns the maker, for one live share. No staff role opens it.
 * An order still in its buffer is unknown to its maker, so nothing is read through it. Through its inquiry the maker reads the share the
 * customer made last, wherever it was made, and the answer names no order. Access that has run out is refused here, by the server's clock,
 * with no job involved. Every refusal is the same 404. Each read is logged in the same transaction, so what cannot be logged is not read.
 */
export async function readShareAsMaker(db: Queryable, actor: Actor, target: ShareTarget, now: Date) {
  const { inquiryId, orderIds } = await scopeOf(db, target);
  const { rows: [found] } = await db.query<{ shareId: string; preferenceVersion: number; preferences: AllergyPreferences; consentedAt: Date; marketId: string; open: boolean }>(
    `SELECT s.id AS "shareId", s.preference_version AS "preferenceVersion", p.preferences, s.consented_at AS "consentedAt", s.market_id AS "marketId",
       COALESCE(${ACCESS_ENDS_AT} > $5, true) AS open
     FROM allergy_shares s JOIN makers m ON m.id = s.maker_id AND m.person_id = $4
     JOIN allergy_preferences p ON p.customer_id = s.customer_id AND p.version = s.preference_version AND p.preferences IS NOT NULL
     ${SHARE_PARENTS}
     WHERE ${inScope(2, 3)} AND s.revoked_at IS NULL
       AND ($6::uuid IS NULL OR EXISTS (SELECT 1 FROM seller_orders t WHERE t.id = $6 AND t.status <> 'held' AND t.response_deadline_at IS NOT NULL))
     ORDER BY s.consented_at DESC, s.preference_version DESC, s.id LIMIT 1`,
    [SHARE_ACCESS_AFTER_END_MS, inquiryId, orderIds, actor.personId, now, 'orderId' in target ? target.orderId : null]);
  if (!found?.open) throw err.notFound('allergy_share_not_found');
  const { open: _open, marketId, ...share } = found;
  await recordAudit(db, {
    actorId: actor.personId, action: 'allergy_share.read', subjectType: 'allergy_share', subjectId: share.shareId, marketId,
    after: { preferenceVersion: share.preferenceVersion }, at: now,
  });
  return share;
}
