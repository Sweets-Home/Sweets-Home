import type { StaffRole } from '@sah/domain';
import type { Queryable, Tx } from '../../db/pool';
import { withTx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { AppDeps } from '../../worker-deps';
import { hasRole, loadActor, type Actor } from '../identity/actor';
import { viewRoles } from '../operations/cases/records';
import { requireMakerOrderAccess } from '../orders/maker-actions';
import { getOrder, lockOrder, makerPersonId, resolveViewer, type OrderRow } from '../orders/repo';
import { decisionsOf, latestAttempt, openState, reportsOf, type Reports } from './attempts';
import {
  completeHandoff, completeHandoffByReview, ensureFirstAttempt, requestHandoffReview, requireOpenAttempt, windowOpensAt, type AuthorizedHandoff, type Method,
} from './handoff';

// P03-13 · Door-drop permission and proof (R13.01).
//
// A photo completes a delivery only with the customer's live permission for the current destination. Any other photo is evidence for a
// reviewer: it opens a review, completes nothing and earns nothing. `completeHandoff` stays the only way an order is handed over.
//
// Either kind counts only from the start of the agreed delivery window (Ahmed Salah, 2026-12-22, awaiting Abdulrahman Ibrahim). An earlier
// one is refused and leaves nothing behind. The code and the two confirmations are for a handover in person and may be early.
//
// The photo itself lives in a private store that does not exist yet (Plan 07). The database keeps its id and a private reference, and
// neither may appear in a response, receipt, audit entry, event, notification or error. Nor may the maker's location, which only
// support can read, through the logged view at the end of this file.

export const UNDER_REVIEW = { en: 'Under review', ar: 'قيد المراجعة' } as const;
export const DELIVERED = { en: 'Delivered', ar: 'تم التوصيل' } as const;
export const MEDIA_TIMEOUT_MS = 3_000;
/** 10 MiB: above an ordinary phone photo, and small enough to hold in memory while it is sent. */
export const MAX_PICTURE_BYTES = 10 * 1024 * 1024;
/** For one handoff attempt. A door photo is not counted, so the limit never stops a delivery from completing. */
export const REVIEW_PHOTO_LIMIT = 10;
/** Support is warned about a location that is rougher than this, or that does not say how rough it is. It refuses nothing. */
export const ACCURACY_LIMIT_METERS = 50;
const accuracyWarning = ({ accuracyMeters }: ProofRow) => (accuracyMeters === null ? 'missing' : accuracyMeters > ACCURACY_LIMIT_METERS ? 'poor' : null);
const reviewRoles: StaffRole[] = ['SUP', 'LEAD'];
const starts = (bytes: Uint8Array, at: number, ...expected: number[]) => expected.every((byte, i) => bytes[at + i] === byte);
/** The types that may leave here, each with the first bytes of a real one. */
const IMAGE_TYPES = new Map<string, (bytes: Uint8Array) => boolean>([
  ['image/jpeg', (bytes) => starts(bytes, 0, 0xff, 0xd8, 0xff)],
  ['image/png', (bytes) => starts(bytes, 0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)],
  ['image/webp', (bytes) => starts(bytes, 0, 0x52, 0x49, 0x46, 0x46) && starts(bytes, 8, 0x57, 0x45, 0x42, 0x50)], // RIFF, size, WEBP
]);

/** What the store knows about one upload. */
export interface MediaFacts {
  /** Private reference for `read`. Never a link that opens by itself. */
  ref: string;
  /** The person who uploaded it, and the order it was uploaded for. */
  ownerId: string;
  orderId: string;
  /** `retired`: it backed a proof that has since been deleted, so it can never back another. */
  state: 'pending' | 'ready' | 'unreadable' | 'retired';
  /** When the upload finished, by the store's clock. */
  uploadedAt: Date | null;
  /** Size of the picture `read` returns. Refuse an upload over `MAX_PICTURE_BYTES` in the store, where the maker can be told. */
  byteLength: number;
}
/** `signal` is aborted when this side stops waiting. Stop the work then; a late answer is never used. */
export interface MediaCall { signal: AbortSignal }
/**
 * The private store, attached as `deps.proofMedia`. Without one every photo route refuses. Whoever builds it must keep these promises,
 * which the database cannot check:
 * - `ready` means complete and readable as a JPEG, PNG or WebP image.
 * - An upload cannot change once it is `ready`. Its bytes, owner, order, reference and upload time are fixed, and the same id never takes
 *   another file. Otherwise the picture that support judges need not be the one that completed the order.
 * - An upload is retired BEFORE its proof row is deleted.
 * - Location data embedded in a picture is stripped before `read` returns it, because the customer sees the picture.
 * Return null for an unknown id. Throw or time out on an outage.
 */
export interface ProofMedia {
  inspect(mediaId: string, call: MediaCall): Promise<MediaFacts | null>;
  read(ref: string, call: MediaCall): Promise<{ contentType: string; bytes: Uint8Array } | null>;
}
export type ProofDeps = AppDeps & { proofMedia?: ProofMedia };

const UNAVAILABLE = 'unavailable';
const sensibleSize = (bytes: unknown) => Number.isInteger(bytes) && (bytes as number) > 0 && (bytes as number) <= MAX_PICTURE_BYTES;
async function ask<T>(work: ((call: MediaCall) => Promise<T>) | undefined): Promise<T | typeof UNAVAILABLE> {
  if (!work) return UNAVAILABLE;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<typeof UNAVAILABLE>((resolve) => {
      timer = setTimeout(() => { resolve(UNAVAILABLE); controller.abort(); }, MEDIA_TIMEOUT_MS);
    });
    return await Promise.race([work({ signal: controller.signal }), timeout]);
  } catch {
    return UNAVAILABLE; // the store's own error may name the file, so it is not passed on
  } finally {
    clearTimeout(timer);
  }
}

// ---- the customer's permission -------------------------------------------------------------------------------------------

/**
 * Which address the order is going to, as a number that grows when it is replaced. Agreed terms are versions of `delivery_terms`. A ready
 * order starts without a row, so its original address is 1 and a first row would already be a replacement. Any other order without a row
 * has no agreed address, so there is no door to leave it at: a permission given now would also fit the first address that is agreed.
 */
async function destinationVersion(db: Queryable, order: OrderRow): Promise<number | null> {
  if (order.method !== 'delivery') return null;
  const { rows: [{ latest }] } = await db.query<{ latest: number }>(
    'SELECT coalesce(max(version), 0)::int AS latest FROM delivery_terms WHERE seller_order_id = $1', [order.id]);
  return order.orderType === 'ready' ? latest + 1 : latest || null;
}

interface Permission { id: string; destinationVersion: number; grantedAt: Date; revokedAt: Date | null }
const permissionColumns = 'id, destination_version AS "destinationVersion", granted_at AS "grantedAt", revoked_at AS "revokedAt"';

async function livePermission(db: Queryable, orderId: string): Promise<Permission | undefined> {
  return (await db.query<Permission>(
    `SELECT ${permissionColumns} FROM door_permissions WHERE seller_order_id = $1 AND revoked_at IS NULL`, [orderId])).rows[0];
}

export interface PermissionInput { expectedVersion: number; allow: boolean; destinationVersion: number }

/** Permission changes, address changes, handoffs and cancellation all take the order lock, so each sees the others' result. */
export async function setDoorPermission(ctx: TxContext, orderId: string, input: PermissionInput) {
  const { tx, actor } = ctx;
  const order = await lockOrder(tx, orderId);
  if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
  if (order.method !== 'delivery') throw err.conflict('door_drop_not_available');
  if (order.status !== 'confirmed' || order.paymentStatus !== 'succeeded' || order.cancelRequestedAt) {
    throw err.conflict('handoff_not_available', { status: order.status });
  }
  const now = ctx.deps.clock.now();
  const live = await livePermission(tx, order.id);
  const audit = (action: string, permission: { id: string; destinationVersion: number }) => recordAudit(tx, {
    actorId: actor.personId, action, subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId,
    after: { permissionId: permission.id, destinationVersion: permission.destinationVersion }, at: now,
  });
  const revoke = async (permission: Permission) => {
    await tx.query('UPDATE door_permissions SET revoked_at = $2 WHERE id = $1', [permission.id, now]);
    await audit('handoff.door_permission_revoked', permission);
  };

  if (!input.allow) {
    // Taking consent back only ever removes authority, so an out-of-date screen does not stop it.
    if (live) await revoke(live);
    return { permissionId: live?.id ?? null, allowed: false };
  }
  const current = await destinationVersion(tx, order);
  if (current === null) throw err.conflict('door_drop_not_available');
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (input.destinationVersion !== current) throw err.conflict('destination_changed', { destinationVersion: current });
  if (live?.destinationVersion === current) return { permissionId: live.id, allowed: true };
  if (live) await revoke(live);
  const { rows: [permission] } = await tx.query<{ id: string }>(
    `INSERT INTO door_permissions (seller_order_id, maker_id, market_id, customer_id, destination_version, granted_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $4, $6) RETURNING id`,
    [order.id, order.makerId, order.marketId, order.customerId, current, now]);
  await audit('handoff.door_permission_granted', { id: permission.id, destinationVersion: current });
  return { permissionId: permission.id, allowed: true };
}

// ---- the maker's photo ---------------------------------------------------------------------------------------------------

export interface PhotoInput {
  expectedVersion: number; mediaId: string; permissionId?: string;
  location?: { latitude: number; longitude: number; accuracyMeters?: number };
}
export type Inspected = MediaFacts | null | typeof UNAVAILABLE;

/** Asks the store before any lock is taken, and only for the maker of this order. What it says is judged later, under the order lock. */
export async function inspectPhoto(deps: ProofDeps, personId: string, orderId: string, mediaId: string): Promise<Inspected> {
  await withTx(deps.pool, async (tx) => {
    await loadActor(tx, personId, deps.clock.now());
    await requireMakerOrderAccess(tx, personId, await getOrder(tx, orderId));
  });
  const store = deps.proofMedia;
  return ask(store && ((call) => store.inspect(mediaId, call)));
}

/** The store's facts against the locked order. Someone else's upload and one that does not exist read the same. An answer that makes no
 * sense, such as an upload in the future, is treated as an outage. */
function requireUsable(facts: Inspected, ctx: AuthorizedHandoff): MediaFacts & { uploadedAt: Date } {
  if (facts === UNAVAILABLE) throw err.unavailable('proof_media_unavailable');
  if (!facts || facts.ownerId !== ctx.personId || facts.orderId !== ctx.order.id) throw err.invalid('media_not_accessible');
  if (facts.state === 'pending') throw err.conflict('photo_not_ready');
  if (facts.state === 'unreadable') throw err.invalid('photo_unreadable');
  if (facts.state === 'retired') throw err.conflict('photo_already_used');
  const { ref, uploadedAt } = facts;
  const privateRef = typeof ref === 'string' && ref.trim() !== '' && !ref.includes('\0') && !/^([a-z][a-z0-9+.-]*:)?\/\//i.test(ref);
  if (facts.state !== 'ready' || !privateRef || !sensibleSize(facts.byteLength) || !(uploadedAt instanceof Date) || !(uploadedAt <= ctx.now)) {
    throw err.unavailable('proof_media_unavailable');
  }
  return { ...facts, uploadedAt };
}

interface OpenAttempt { id: string; sequence: number; createdAt: Date; departedAt: Date | null }
async function openAttempt(ctx: AuthorizedHandoff): Promise<OpenAttempt> {
  await requireOpenAttempt(ctx.tx, ctx.order.id, ctx.now);
  await ensureFirstAttempt(ctx.tx, ctx.order, { actorId: ctx.personId, now: ctx.now });
  const { rows: [open] } = await ctx.tx.query<OpenAttempt>(
    `SELECT a.id, a.sequence, a.created_at AS "createdAt", d.departed_at AS "departedAt" FROM handoff_attempts a
     LEFT JOIN delivery_departures d ON d.id = a.departure_id WHERE a.seller_order_id = $1 AND a.result IS NULL`, [ctx.order.id]);
  if (!open) throw err.conflict('no_open_attempt');
  return open;
}

/** The permission as it stands under the order lock. The maker is told why it no longer serves. */
async function requirePermission(ctx: AuthorizedHandoff, permissionId: string, attempt: OpenAttempt): Promise<Permission> {
  const refuse = (reason: string) => err.conflict('door_permission_not_usable', { reason });
  const { rows: [permission] } = await ctx.tx.query<Permission>(
    `SELECT ${permissionColumns} FROM door_permissions WHERE id = $1 AND seller_order_id = $2`, [permissionId, ctx.order.id]);
  if (!permission) throw refuse('not_found');
  if (permission.revokedAt) throw refuse('revoked');
  if (permission.destinationVersion !== await destinationVersion(ctx.tx, ctx.order)) throw refuse('destination_changed');
  // A permission serves one attempt. For a later one the customer is asked again.
  if (attempt.sequence > 1 && permission.grantedAt < attempt.createdAt) throw refuse('earlier_attempt');
  return permission;
}

/**
 * When the agreed window opened. A photo cannot show a delivery in a window that has not started, so before that every photo is refused,
 * whether it would complete the order or go to a reviewer. An order that must have a window and has none is refused too: nobody can say
 * that its photo is not early. A ready order may have only an estimate, and then nothing is compared (null).
 */
async function requireWindowOpen({ tx, order, now }: AuthorizedHandoff): Promise<Date | null> {
  const opens = await windowOpensAt(tx, order);
  if (!opens && order.orderType !== 'ready') throw err.conflict('delivery_window_unknown');
  if (opens && now < opens) throw err.conflict('delivery_window_not_open', { windowStartsAt: opens.toISOString() });
  return opens;
}
const beforeWindow = (opens: Date) => err.conflict('photo_too_old', { windowStartsAt: opens.toISOString() });

async function storeProof(ctx: AuthorizedHandoff, attempt: OpenAttempt, media: MediaFacts, mediaId: string,
  purpose: 'door_photo' | 'delivery_review', at?: PhotoInput['location']): Promise<void> {
  const { tx, order, personId, now } = ctx;
  if (purpose === 'delivery_review') {
    // The order lock makes the count exact. A photo that is already there may be sent again.
    const { rows: [{ others }] } = await tx.query<{ others: number }>(
      `SELECT count(*)::int AS others FROM handoff_proofs WHERE attempt_id = $1 AND purpose = 'delivery_review'
         AND NOT EXISTS (SELECT 1 FROM handoff_proofs WHERE attempt_id = $1 AND media_id = $2)`, [attempt.id, mediaId]);
    if (others >= REVIEW_PHOTO_LIMIT) throw err.conflict('review_photo_limit', { limit: REVIEW_PHOTO_LIMIT });
  }
  const { rows: [added] } = await tx.query<{ id: string }>(
    `INSERT INTO handoff_proofs (attempt_id, seller_order_id, maker_id, market_id, media_id, purpose, media_ref, latitude, longitude, accuracy_meters, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT ON CONSTRAINT handoff_proofs_media DO NOTHING RETURNING id`,
    [attempt.id, order.id, order.makerId, order.marketId, mediaId, purpose, media.ref,
      at?.latitude ?? null, at?.longitude ?? null, at?.accuracyMeters ?? null, personId, now]);
  // The same photo keeps its one row. Sent again for review it adds nothing, but the record must show when it became the door photo.
  if (!added && purpose === 'delivery_review') return;
  const proofId = added?.id ?? (await tx.query<{ id: string }>(
    'SELECT id FROM handoff_proofs WHERE attempt_id = $1 AND media_id = $2', [attempt.id, mediaId])).rows[0].id;
  await recordAudit(tx, {
    actorId: personId, action: 'handoff.proof_submitted', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId,
    after: { purpose, attempt: attempt.sequence, proofId }, at: now,
  });
}

/** One photo, under the order lock: it completes the delivery with a usable permission, and otherwise only opens a review. */
export async function submitPhoto(ctx: AuthorizedHandoff, input: PhotoInput, facts: Inspected) {
  const { order, completedMethod } = ctx;
  const completed = (method: Method, alreadyCompleted: boolean) => ({ state: 'completed', method, label: DELIVERED, alreadyCompleted });
  if (order.method !== 'delivery') throw err.conflict('photo_not_available');
  if (completedMethod) return completed(completedMethod, true);
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  const media = requireUsable(facts, ctx);
  const opens = await requireWindowOpen(ctx);
  if (opens && media.uploadedAt < opens) throw beforeWindow(opens);
  const attempt = await openAttempt(ctx);
  const permission = input.permissionId ? await requirePermission(ctx, input.permissionId, attempt) : null;
  const { rowCount: elsewhere } = await ctx.tx.query(
    'SELECT 1 FROM handoff_proofs WHERE media_id = $1 AND attempt_id <> $2', [input.mediaId, attempt.id]);
  if (elsewhere) throw err.conflict('photo_already_used');
  // A photo from before the maker left for this delivery, or before the customer agreed to this door, does not show the order at it. The order
  // keeps only the first departure.
  const left = attempt.departedAt ?? (attempt.sequence > 1 ? attempt.createdAt : order.dispatchedAt!);
  if (media.uploadedAt < left || (permission && media.uploadedAt < permission.grantedAt)) throw err.conflict('photo_too_old');

  if (permission) {
    await storeProof(ctx, attempt, media, input.mediaId, 'door_photo');
    await completeHandoff(ctx, 'door_photo', undefined, permission.id);
    return completed('door_photo', false);
  }
  await storeProof(ctx, attempt, media, input.mediaId, 'delivery_review', input.location);
  await requestHandoffReview(ctx, 'Delivery photo sent for review');
  return { state: 'under_review', label: UNDER_REVIEW };
}

// ---- who can see it ------------------------------------------------------------------------------------------------------

interface ProofRow {
  proofId: string; attemptId: string; attempt: number; purpose: string; submittedAt: Date; arrivedAt: Date | null; ref: string;
  latitude: number | null; longitude: number | null; accuracyMeters: number | null;
}
async function proofsOf(db: Queryable, orderId: string, proofId: string | null = null): Promise<ProofRow[]> {
  return (await db.query<ProofRow>(
    `SELECT p.id AS "proofId", p.attempt_id AS "attemptId", a.sequence AS attempt, p.purpose, p.created_at AS "submittedAt", a.arrived_at AS "arrivedAt", p.media_ref AS ref, p.latitude, p.longitude, p.accuracy_meters AS "accuracyMeters"
     FROM handoff_proofs p JOIN handoff_attempts a ON a.id = p.attempt_id WHERE p.seller_order_id = $1 AND ($2::uuid IS NULL OR p.id = $2) ORDER BY p.created_at, p.id`, [orderId, proofId])).rows;
}
const forParties = ({ proofId, purpose, submittedAt }: ProofRow) => ({ proofId, purpose, submittedAt });

/** "Under review" and "Delivered" are different states. A pickup has no approved wording here, so its label is null. */
async function handoffState(db: Queryable, order: OrderRow, now: Date) {
  const { rows: [row] } = await db.query<{ method: Method | null; reviewing: boolean }>(
    `SELECT (SELECT method FROM handoffs WHERE seller_order_id = $1) AS method,
       EXISTS (SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL) AS reviewing`, [order.id]);
  const method = row.method;
  if (order.status === 'completed') return { state: 'completed', label: order.method === 'delivery' ? DELIVERED : null, method };
  if (order.status !== 'confirmed') return { state: 'not_available', label: null, method };
  const state = openState(await latestAttempt(db, order.id), row.reviewing, now);
  if (state === 'under_review') return { state, label: UNDER_REVIEW, method };
  return { state: state === 'held' || state === 'expired' ? state : 'awaiting_handoff', label: null, method };
}

export async function handoffView(ctx: TxContext, orderId: string) {
  const { tx } = ctx;
  const order = await getOrder(tx, orderId);
  await resolveViewer(tx, order, ctx.actor);
  const [live, destination] = [await livePermission(tx, order.id), await destinationVersion(tx, order)];
  return {
    ...await handoffState(tx, order, ctx.deps.clock.now()), destinationVersion: destination,
    doorPermission: live ? { permissionId: live.id, grantedAt: live.grantedAt, usable: order.status === 'confirmed' && live.destinationVersion === destination } : null,
    proofs: (await proofsOf(tx, order.id)).map(forParties),
  };
}

async function oneProof(tx: Tx, orderId: string, proofId: string): Promise<string> {
  const [proof] = await proofsOf(tx, orderId, proofId);
  if (!proof) throw err.notFound('order_not_found');
  return proof.ref;
}

/** The private reference of a photo that this customer or maker may see. */
export async function partyPhoto(ctx: TxContext, orderId: string, proofId: string): Promise<string> {
  const order = await getOrder(ctx.tx, orderId);
  await resolveViewer(ctx.tx, order, ctx.actor);
  return oneProof(ctx.tx, order.id, proofId);
}

export interface SupportQuery { purpose?: string; supportCaseId?: string }

/**
 * The staff role that lets this person see an order's evidence, if any (Ahmed Salah, 2026-12-22, awaiting Abdulrahman Ibrahim).
 *
 * Through a case on this same order, the case's own roles without finance, until the case closes and again if it is reopened. Never through
 * a case that this person opened or has ever reopened, or they could let themselves in; someone else's case still serves them. Without a
 * case, support for that market, while the order is open and a review of its handoff is waiting: most cases cannot exist before the
 * handoff. A cancellation leaves the review unresolved, so the order must still be open too, as it must be for the staff inbox. The two
 * parties never pass, whatever other role they hold, because the evidence shows the maker's location.
 */
async function evidenceRole(tx: Tx, actor: Actor, order: OrderRow, caseId?: string): Promise<StaffRole | undefined> {
  if (actor.personId === order.customerId || actor.personId === await makerPersonId(tx, order.makerId)) return undefined;
  let roles: StaffRole[] = [];
  if (caseId) {
    const { rows: [open] } = await tx.query<{ issue: Parameters<typeof viewRoles>[0] }>(
      `SELECT c.issue FROM support_cases c WHERE c.id = $1 AND c.seller_order_id = $2 AND
         (SELECT e.state->>'status' FROM support_case_events e WHERE e.case_id = c.id ORDER BY e.version DESC LIMIT 1) <> 'closed'
         AND NOT EXISTS (SELECT 1 FROM support_case_events e WHERE e.case_id = c.id AND e.actor_id = $3 AND e.action IN ('open', 'reopen'))`,
      [caseId, order.id, actor.personId]);
    if (open) roles = viewRoles(open.issue).filter((role) => role !== 'FIN');
  } else if (order.status === 'confirmed') {
    const { rowCount: waiting } = await tx.query(
      'SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', [order.id]);
    if (waiting) roles = reviewRoles;
  }
  return roles.find((role) => hasRole(actor, role, order.marketId));
}

/**
 * A review with a photo is approved only by someone who may see that photo. Runs under the order lock, so a photo that arrived first
 * counts. The refusal is the ordinary one for a missing role and says nothing about a photo. The window holds here as well: a photo taken
 * for an earlier window does not show a delivery in the one agreed since. When a photo was received is what the record keeps, and it was
 * never uploaded later than that. For the same reason a photo of an earlier delivery does not count for this one.
 *
 * `seen` is how many reports of each side the reviewer had seen, and the number of the last decision. Whoever names none has seen none, so an order
 * without a report and a decision needs no numbers.
 */
export async function completeReview(ctx: AuthorizedHandoff, evidenceNote: string, seen: { reports?: Reports; decision?: number } = {}) {
  const { tx, order, reviewer } = ctx;
  const photos = ctx.completedMethod ? [] : await proofsOf(tx, order.id);
  if (photos.length) {
    if (!reviewer) throw new Error('Completing a review requires reviewer authority');
    let role = await evidenceRole(tx, reviewer, order);
    const { rows: cases } = role ? { rows: [] } : await tx.query<{ id: string }>('SELECT id FROM support_cases WHERE seller_order_id = $1', [order.id]);
    for (const { id } of cases) role ??= await evidenceRole(tx, reviewer, order, id);
    if (!role) throw err.forbidden('missing_grant', { required: reviewRoles });
    const opens = await requireWindowOpen(ctx);
    const { rows: [open] } = await tx.query<{ id: string }>('SELECT id FROM handoff_attempts WHERE seller_order_id = $1 AND result IS NULL', [order.id]);
    if (!open) throw err.conflict('no_open_attempt');
    if (!photos.some(({ attemptId, submittedAt }) => attemptId === open.id && (!opens || submittedAt >= opens))) {
      throw opens ? beforeWindow(opens) : err.conflict('photo_too_old');
    }
  }
  const attempt = ctx.completedMethod ? undefined : await latestAttempt(tx, order.id);
  if (attempt) {
    const { reports } = attempt;
    if (reports.customer !== (seen.reports?.customer ?? 0) || reports.maker !== (seen.reports?.maker ?? 0)) throw err.conflict('reports_changed', { reports });
    const decision = attempt.decided?.decision ?? 0;
    if (decision !== (seen.decision ?? 0)) throw err.conflict('decision_changed', { decision });
  }
  return completeHandoffByReview(ctx, evidenceNote);
}

/** Everyone refused sees "not found". */
async function supportAccess(ctx: TxContext, orderId: string, q: SupportQuery) {
  const { tx, actor } = ctx;
  const order = await getOrder(tx, orderId);
  const role = await evidenceRole(tx, actor, order, q.supportCaseId);
  if (!role) throw err.notFound('order_not_found');
  if (!q.purpose) throw err.invalid('purpose_required');
  const log = (action: string, detail: object) => recordAudit(tx, {
    actorId: actor.personId, action, subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId,
    after: { role, supportCaseId: q.supportCaseId ?? null, ...detail }, reason: q.purpose, at: ctx.now,
  });
  return { order, log };
}

/** The evidence with the maker's location, what both sides reported in their own words, and the reviewer's note. The log entry commits with the read, so a view that cannot be logged is not given. */
export async function supportEvidence(ctx: TxContext, orderId: string, q: SupportQuery) {
  const { order, log } = await supportAccess(ctx, orderId, q);
  const proofs = await proofsOf(ctx.tx, order.id);
  const reports = await reportsOf(ctx.tx, order);
  const reviewNote = (await latestAttempt(ctx.tx, order.id))?.siteNote ?? null;
  await log('handoff.evidence_viewed', { proofs: proofs.length, reports: reports.length, note: reviewNote !== null });
  return {
    ...await handoffState(ctx.tx, order, ctx.deps.clock.now()), dispatchedAt: order.dispatchedAt ?? null,
    reports, decisions: await decisionsOf(ctx.tx, order.id), reviewNote,
    proofs: proofs.map((proof) => ({ ...forParties(proof), attempt: proof.attempt, arrivedAt: proof.arrivedAt, accuracyWarning: proof.latitude === null ? null : accuracyWarning(proof), location: proof.latitude === null ? null
      : { latitude: proof.latitude, longitude: proof.longitude, accuracyMeters: proof.accuracyMeters } })),
  };
}

export async function supportPhoto(ctx: TxContext, orderId: string, proofId: string, q: SupportQuery): Promise<string> {
  const { order, log } = await supportAccess(ctx, orderId, q);
  const ref = await oneProof(ctx.tx, order.id, proofId);
  await log('handoff.photo_viewed', { proofId });
  return ref;
}

/** Checked again before anything is sent: a role can be revoked, a case close or a review end while the evidence is being read. */
export async function recheckSupport(ctx: TxContext, orderId: string, q: SupportQuery): Promise<void> {
  await supportAccess(ctx, orderId, q);
}

/** Fetches the picture after the access check has committed. Only an image of a sensible size, and of the type it claims, leaves here. */
export async function readPhoto(deps: ProofDeps, ref: string) {
  const store = deps.proofMedia;
  const picture = await ask(store && ((call) => store.read(ref, call)));
  if (picture === UNAVAILABLE || !picture || !(picture.bytes instanceof Uint8Array) || !sensibleSize(picture.bytes.length)
    || !IMAGE_TYPES.get(picture.contentType)?.(picture.bytes)) throw err.unavailable('proof_media_unavailable');
  return picture;
}
