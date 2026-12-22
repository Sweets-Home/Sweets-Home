import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { requireOwnMaker } from '../catalog/makers';
import type { Actor } from './actor';

const KEY_VERSION = 1;
const WINDOW_MS = 30 * 86_400_000; // D1
const CONTEXT = /^sah_ref_[a-f0-9]{64}$/;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** The token is derived, so a maker can show the same QR code again while the database holds only its digest. */
export function linkToken(secret: string, linkId: string, keyVersion = KEY_VERSION): string {
  return createHmac('sha256', secret).update(`maker-link:${keyVersion}:${linkId}`).digest('base64url');
}

interface LinkRow {
  id: string; makerId: string; purpose: string; status: 'active' | 'revoked'; tokenDigest: string; keyVersion: number;
  issuedAt: Date; revokedAt: Date | null;
}
const LINK = `id, maker_id AS "makerId", purpose, status, token_digest AS "tokenDigest", key_version AS "keyVersion",
  issued_at AS "issuedAt", revoked_at AS "revokedAt"`;

async function activeLink(db: Queryable, makerId: string): Promise<LinkRow | undefined> {
  return (await db.query<LinkRow>(
    `SELECT ${LINK} FROM maker_links WHERE maker_id = $1 AND status = 'active' ORDER BY issued_at DESC, id DESC LIMIT 1`, [makerId])).rows[0];
}

async function createLink(tx: Tx, secret: string, makerId: string, marketId: string, actor: Actor, now: Date): Promise<string> {
  const { rows: [{ id }] } = await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id');
  await tx.query(
    `INSERT INTO maker_links (id, maker_id, purpose, token_digest, key_version, status, issued_by, issued_at)
     VALUES ($1, $2, 'storefront', $3, $4, 'active', $5, $6)`,
    [id, makerId, sha256(linkToken(secret, id)), KEY_VERSION, actor.personId, now]);
  await recordLinkEvent(tx, id, 'issued', marketId, actor, null, now);
  return id;
}

async function recordLinkEvent(tx: Tx, linkId: string, kind: 'issued' | 'revoked' | 'replaced', marketId: string, actor: Actor, reason: string | null, now: Date) {
  await tx.query('INSERT INTO maker_link_events (link_id, kind, actor_id, reason, at) VALUES ($1, $2, $3, $4, $5)', [linkId, kind, actor.personId, reason, now]);
  await recordAudit(tx, { actorId: actor.personId, action: `referral_link.${kind}`, subjectType: 'maker_link', subjectId: linkId, marketId, reason, at: now });
}

/** One link per maker, so every poster and message carries the same address. The maker row serializes its changes. */
export async function issueLink(tx: Tx, secret: string, actor: Actor, now: Date): Promise<{ linkId: string; created: boolean }> {
  const maker = await requireOwnMaker(tx, actor, 'update');
  if (maker.status !== 'active') throw err.conflict('maker_not_active');
  const existing = await activeLink(tx, maker.id);
  if (existing) return { linkId: existing.id, created: false };
  return { linkId: await createLink(tx, secret, maker.id, maker.marketId, actor, now), created: true };
}

/** Turns a link off. A signup that already passed its check finishes first; later ones find the link revoked. */
export async function endLink(tx: Tx, secret: string, actor: Actor, input: { linkId: string; reason: string; replace: boolean; now: Date }): Promise<string> {
  const maker = await requireOwnMaker(tx, actor, 'update');
  if (input.replace && maker.status !== 'active') throw err.conflict('maker_not_active');
  const { rows: [link] } = await tx.query<LinkRow>(`SELECT ${LINK} FROM maker_links WHERE id = $1 AND maker_id = $2 FOR UPDATE`, [input.linkId, maker.id]);
  if (!link) throw err.notFound('referral_link_not_found');
  if (link.status === 'revoked') {
    if (input.replace) throw err.conflict('referral_link_revoked');
    return link.id;
  }
  await tx.query(`UPDATE maker_links SET status = 'revoked', revoked_at = $2 WHERE id = $1`, [link.id, input.now]);
  await recordLinkEvent(tx, link.id, input.replace ? 'replaced' : 'revoked', maker.marketId, actor, input.reason, input.now);
  return input.replace ? createLink(tx, secret, maker.id, maker.marketId, actor, input.now) : link.id;
}

/** The address a QR code carries. Null when the signing secret has changed since the link was issued: it must be replaced. */
export async function shareUrl(db: Queryable, config: { secret: string; origin: string }, link: Pick<LinkRow, 'id' | 'tokenDigest' | 'keyVersion' | 'makerId'>): Promise<string | null> {
  const token = linkToken(config.secret, link.id, link.keyVersion);
  if (sha256(token) !== link.tokenDigest) return null;
  const { rows: [{ language }] } = await db.query<{ language: string }>(
    'SELECT p.preferred_language AS language FROM makers m JOIN persons p ON p.id = m.person_id WHERE m.id = $1', [link.makerId]);
  return `${config.origin}/${language}/r/${token}`;
}

export async function getLink(db: Queryable, linkId: string): Promise<LinkRow> {
  return (await db.query<LinkRow>(`SELECT ${LINK} FROM maker_links WHERE id = $1`, [linkId])).rows[0];
}

export async function listLinks(db: Queryable, actor: Actor): Promise<LinkRow[]> {
  const maker = await requireOwnMaker(db, actor);
  return (await db.query<LinkRow>(`SELECT ${LINK} FROM maker_links WHERE maker_id = $1 ORDER BY issued_at DESC, id DESC LIMIT 50`, [maker.id])).rows;
}

interface ContextRow { id: string; linkId: string; makerId: string; tokenDigest: string; sessionDigest: string; state: string; expiresAt: Date }
const CONTEXT_COLUMNS = `id, link_id AS "linkId", maker_id AS "makerId", token_digest AS "tokenDigest", session_digest AS "sessionDigest", state, expires_at AS "expiresAt"`;

async function findContext(db: Queryable, by: 'token_digest' | 'session_digest' | 'id', value: string, opts: { open?: boolean; lock?: boolean } = {}): Promise<ContextRow | undefined> {
  return (await db.query<ContextRow>(
    `SELECT ${CONTEXT_COLUMNS} FROM referral_contexts WHERE ${by} = $1 ${opts.open ? `AND state = 'open'` : ''} ${opts.lock ? 'FOR UPDATE' : ''}`, [value])).rows[0];
}

/** Derived like the link token, so every tab of one browser can be handed the same window while only a digest is stored. */
const contextToken = (secret: string, id: string) => `sah_ref_${createHmac('sha256', secret).update(`referral-context:${id}`).digest('hex')}`;

/** Links that may still bring a customer. Locked before any context row, in ID order. A revocation waits for these locks. */
async function liveLinks(tx: Tx, ids: (string | undefined)[], now: Date): Promise<Set<string>> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM maker_links WHERE id = ANY($1::uuid[]) AND status = 'active' AND issued_at <= $2 ORDER BY id FOR SHARE`,
    [ids.filter((id) => id !== undefined), now]);
  // A separate statement after the wait, so a maker restricted meanwhile is seen.
  const usable = await tx.query<{ id: string }>(
    `SELECT l.id FROM maker_links l JOIN makers m ON m.id = l.maker_id WHERE l.id = ANY($1::uuid[]) AND m.status = 'active'`, [rows.map((r) => r.id)]);
  return new Set(usable.rows.map((r) => r.id));
}

async function closeContext(tx: Tx, id: string, state: 'consumed' | 'discarded' | 'expired', now: Date): Promise<void> {
  await tx.query(`UPDATE referral_contexts SET state = $2, closed_at = $3 WHERE id = $1 AND state = 'open'`, [id, state, now]);
}

export interface ResolvedReferral { contextId: string | null; makerId: string; expiresAt: Date | null }

/**
 * Opens a verified link. A guest browser keeps its first valid maker for 30 days; sending its current context back is what
 * stops a later link from displacing it. Nothing here acquires a customer or affects a rate. Null means the link is not valid.
 */
export async function resolveReferral(tx: Tx, secret: string, input: {
  linkToken: string; contextId?: string; signedIn: boolean; now: Date;
}): Promise<ResolvedReferral | null> {
  const { now } = input;
  const { rows: [scanned] } = await tx.query<{ id: string; makerId: string }>(
    'SELECT id, maker_id AS "makerId" FROM maker_links WHERE token_digest = $1', [sha256(input.linkToken)]);
  const sent = input.contextId ? await findContext(tx, 'token_digest', sha256(input.contextId)) : undefined;

  if (input.signedIn) { // D1: an existing account earns no attribution, whoever used this browser before
    const valid = scanned && (await liveLinks(tx, [scanned.id], now)).has(scanned.id);
    if (sent) await closeContext(tx, sent.id, 'discarded', now); // also when the link itself is dead
    return valid ? { contextId: null, makerId: scanned.makerId, expiresAt: null } : null;
  }
  if (!scanned) return null;

  // A context that ran out continues its browser session, so tabs that open links together share one new window. A used or
  // discarded one belongs to an earlier person, and the next guest starts from nothing.
  let session = sent?.state === 'open' || sent?.state === 'expired' ? sent.sessionDigest : undefined;
  if (session) await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`referral-session:${session}`]);
  const found = session ? await findContext(tx, 'session_digest', session, { open: true }) : undefined;
  const live = await liveLinks(tx, [scanned.id, found?.linkId], now);
  if (!live.has(scanned.id)) return null;

  const held = found && await findContext(tx, 'id', found.id, { lock: true });
  if (held?.state === 'open') {
    const token = held.tokenDigest === sent!.tokenDigest ? input.contextId! : contextToken(secret, held.id);
    if (now < held.expiresAt && live.has(held.linkId) && sha256(token) === held.tokenDigest) {
      return { contextId: token, makerId: held.makerId, expiresAt: held.expiresAt };
    }
    await closeContext(tx, held.id, 'expired', now); // past 30 days, or its link was revoked
  } else if (held) {
    session = undefined; // a signup or sign-in finished while this request waited
  }

  const { rows: [{ id }] } = await tx.query<{ id: string }>('SELECT gen_random_uuid() AS id');
  const token = contextToken(secret, id);
  const expiresAt = new Date(now.getTime() + WINDOW_MS);
  await tx.query(
    `INSERT INTO referral_contexts (id, link_id, maker_id, token_digest, session_digest, state, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, 'open', $6, $7)`,
    [id, scanned.id, scanned.makerId, sha256(token), session ?? sha256(randomBytes(32).toString('hex')), now, expiresAt]);
  return { contextId: token, makerId: scanned.makerId, expiresAt };
}

export interface ConsumedReferral { contextId: string; linkId: string; makerId: string }

/**
 * Uses a context once, inside the signup transaction. Null means no attribution: signup continues as an ordinary account.
 * The link, its maker and the 30 days are checked again here, and a revocation that comes later waits for this signup.
 */
export async function consumeReferral(tx: Tx, token: string, now: Date): Promise<ConsumedReferral | null> {
  const claim = await consumeSignupReferral(tx, token, [token], () => now, false);
  return claim?.referral ?? null;
}

/**
 * Only consider contexts independently bound to this signup by the server. A later
 * device may finish first. Lock in maker/link/context order, breaking ties by ID,
 * then evaluate the 30-day window with the clock sampled after the last wait.
 */
export async function consumeSignupReferral(tx: Tx, token: string, verifiedTokens: readonly string[],
  now: () => Date, finishSignup = true): Promise<{ referral: ConsumedReferral; at: Date } | null> {
  if (!CONTEXT.test(token) || !verifiedTokens.includes(token)) return null;
  const digests = verifiedTokens.filter(t => CONTEXT.test(t)).map(sha256);
  const { rows: candidates } = await tx.query<ContextRow>(
    `SELECT ${CONTEXT_COLUMNS} FROM referral_contexts WHERE token_digest=ANY($1) AND state='open'`, [digests]);
  if (!candidates.length) return null;

  await tx.query('SELECT id FROM makers WHERE id=ANY($1) ORDER BY id FOR SHARE', [candidates.map(c => c.makerId)]);
  const { rows: links } = await tx.query<{ id: string; issuedAt: Date }>(
    `SELECT l.id, l.issued_at AS "issuedAt" FROM maker_links l JOIN makers m ON m.id=l.maker_id
     WHERE l.id=ANY($1) AND l.status='active' AND m.status='active' ORDER BY l.id FOR SHARE OF l`,
    [candidates.map(c => c.linkId)]);
  const { rows: held } = await tx.query<ContextRow & { createdAt: Date }>(
    `SELECT ${CONTEXT_COLUMNS}, created_at AS "createdAt" FROM referral_contexts
     WHERE id=ANY($1) AND state='open' ORDER BY created_at,id FOR UPDATE`, [candidates.map(c => c.id)]);
  const at = now();
  // The submitted token binds this request to the attested set above. A later
  // revoked link cannot displace the first eligible claim in that set.
  const winner = held.find(c => c.createdAt <= at && at < c.expiresAt
    && links.some(l => l.id === c.linkId && l.issuedAt <= c.createdAt));
  for (const c of held) {
    if (winner?.id === c.id) await closeContext(tx, c.id, 'consumed', at);
    else if (finishSignup) await closeContext(tx, c.id, at < c.expiresAt ? 'discarded' : 'expired', at);
  }
  return winner ? { referral: { contextId: winner.id, linkId: winner.linkId, makerId: winner.makerId }, at } : null;
}

/** Drops whatever a browser was holding, for example when an existing account signs in on it. */
export async function discardReferral(tx: Tx, token: string, now: Date): Promise<void> {
  const found = CONTEXT.test(token) ? await findContext(tx, 'token_digest', sha256(token)) : undefined;
  if (found) await closeContext(tx, found.id, 'discarded', now);
}

const ATTEMPTS = 120;
/** A shared, database-backed budget for anonymous link checks, per address and quarter hour. */
export async function limitResolves(db: Queryable, secret: string, ip: string, now: Date): Promise<void> {
  const bucket = createHmac('sha256', secret).update(`referral-ip:${ip}`).digest('hex');
  const { rows: [{ attempts }] } = await db.query<{ attempts: number }>(
    `INSERT INTO account_rate_limits AS l (bucket, attempts, window_start) VALUES ($1, 1, $2)
     ON CONFLICT (bucket) DO UPDATE SET
       attempts = CASE WHEN l.window_start <= $2::timestamptz - interval '15 minutes' THEN 1 ELSE l.attempts + 1 END,
       window_start = CASE WHEN l.window_start <= $2::timestamptz - interval '15 minutes' THEN $2 ELSE l.window_start END
     RETURNING attempts`, [bucket, now]);
  if (attempts > ATTEMPTS) throw err.tooMany('referral_rate_limited');
}
