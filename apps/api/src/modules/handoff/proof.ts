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
import {
  completeHandoff, completeHandoffByReview, ensureFirstAttempt, requestHandoffReview, type AuthorizedHandoff, type Method,
} from './handoff';

// P03-13 · Door-drop permission and proof (R13.01).
//
// A photo completes a delivery only with the customer's live permission for the current destination. Any other photo is evidence for a
// reviewer: it opens a review, completes nothing and earns nothing. `completeHandoff` stays the only way an order is handed over.
//
// The photo itself lives in a private store that does not exist yet (Plan 07). The database keeps its id and a private reference, and
// neither may appear in a response, receipt, audit entry, event, notification or error. Nor may the maker's location, which only
// support can read, through the logged view at the end of this file.

export const UNDER_REVIEW = { en: 'Under review', ar: 'قيد المراجعة' } as const;
export const DELIVERED = { en: 'Delivered', ar: 'تم التوصيل' } as const;
export const MEDIA_TIMEOUT_MS = 3_000;
const reviewRoles: StaffRole[] = ['SUP', 'LEAD'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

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
}
/**
 * The private store, attached as `deps.proofMedia`. Without one every photo route refuses. Whoever builds it must keep three promises
 * the database cannot check: `ready` means complete and readable as an image; an upload is retired BEFORE its proof row is deleted; and
 * location data embedded in a picture is stripped before `read` returns it, because the customer sees the picture.
 * Return null for an unknown id. Throw or time out on an outage.
 */
export interface ProofMedia {
  inspect(mediaId: string): Promise<MediaFacts | null>;
  read(ref: string): Promise<{ contentType: string; bytes: Uint8Array } | null>;
}
export type ProofDeps = AppDeps & { proofMedia?: ProofMedia };

const UNAVAILABLE = 'unavailable';
async function ask<T>(work: (() => Promise<T>) | undefined): Promise<T | typeof UNAVAILABLE> {
  if (!work) return UNAVAILABLE;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<typeof UNAVAILABLE>((resolve) => { timer = setTimeout(() => resolve(UNAVAILABLE), MEDIA_TIMEOUT_MS); });
    return await Promise.race([work(), timeout]);
  } catch {
    return UNAVAILABLE; // the store's own error may name the file, so it is not passed on
  } finally {
    clearTimeout(timer);
  }
}

// ---- the customer's permission -------------------------------------------------------------------------------------------

/**
 * Which address the order is going to, as a number that grows when it is replaced. Agreed terms are versions of `delivery_terms`. A ready
 * order starts without a row, so its original address is 1 and a first row would already be a replacement.
 */
async function destinationVersion(db: Queryable, order: OrderRow): Promise<number | null> {
  if (order.method !== 'delivery') return null;
  const { rows: [{ latest }] } = await db.query<{ latest: number }>(
    'SELECT coalesce(max(version), 0)::int AS latest FROM delivery_terms WHERE seller_order_id = $1', [order.id]);
  return order.orderType === 'ready' ? latest + 1 : Math.max(latest, 1);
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
  const current = await destinationVersion(tx, order);
  if (current === null) throw err.conflict('door_drop_not_available');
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
  return ask(store && (() => store.inspect(mediaId)));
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
  if (facts.state !== 'ready' || !privateRef || !(uploadedAt instanceof Date) || !(uploadedAt <= ctx.now)) {
    throw err.unavailable('proof_media_unavailable');
  }
  return { ...facts, uploadedAt };
}

interface OpenAttempt { id: string; sequence: number; createdAt: Date }
async function openAttempt(ctx: AuthorizedHandoff): Promise<OpenAttempt> {
  await ensureFirstAttempt(ctx.tx, ctx.order, { actorId: ctx.personId, now: ctx.now });
  const { rows: [open] } = await ctx.tx.query<OpenAttempt>(
    'SELECT id, sequence, created_at AS "createdAt" FROM handoff_attempts WHERE seller_order_id = $1 AND result IS NULL', [ctx.order.id]);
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

async function storeProof(ctx: AuthorizedHandoff, attempt: OpenAttempt, media: MediaFacts, mediaId: string,
  purpose: 'door_photo' | 'delivery_review', at?: PhotoInput['location']): Promise<void> {
  const { tx, order, personId, now } = ctx;
  const { rowCount: elsewhere } = await tx.query(
    'SELECT 1 FROM handoff_proofs WHERE media_id = $1 AND attempt_id <> $2', [mediaId, attempt.id]);
  if (elsewhere) throw err.conflict('photo_already_used');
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
  const attempt = await openAttempt(ctx);
  const permission = input.permissionId ? await requirePermission(ctx, input.permissionId, attempt) : null;
  // A photo from before the maker left, or before the customer agreed to this door, does not show the order at it.
  if (media.uploadedAt < order.dispatchedAt! || (permission && media.uploadedAt < permission.grantedAt)) throw err.conflict('photo_too_old');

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
  proofId: string; purpose: string; submittedAt: Date; ref: string;
  latitude: number | null; longitude: number | null; accuracyMeters: number | null;
}
async function proofsOf(db: Queryable, orderId: string, proofId: string | null = null): Promise<ProofRow[]> {
  return (await db.query<ProofRow>(
    `SELECT id AS "proofId", purpose, created_at AS "submittedAt", media_ref AS ref, latitude, longitude, accuracy_meters AS "accuracyMeters"
     FROM handoff_proofs WHERE seller_order_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY created_at, id`, [orderId, proofId])).rows;
}
const forParties = ({ proofId, purpose, submittedAt }: ProofRow) => ({ proofId, purpose, submittedAt });

/** "Under review" and "Delivered" are different states. A pickup has no approved wording here, so its label is null. */
async function handoffState(db: Queryable, order: OrderRow) {
  const { rows: [row] } = await db.query<{ method: Method | null; reviewing: boolean }>(
    `SELECT (SELECT method FROM handoffs WHERE seller_order_id = $1) AS method,
       EXISTS (SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL) AS reviewing`, [order.id]);
  const method = row.method;
  if (order.status === 'completed') return { state: 'completed', label: order.method === 'delivery' ? DELIVERED : null, method };
  if (order.status !== 'confirmed') return { state: 'not_available', label: null, method };
  return row.reviewing ? { state: 'under_review', label: UNDER_REVIEW, method } : { state: 'awaiting_handoff', label: null, method };
}

export async function handoffView(ctx: TxContext, orderId: string) {
  const { tx } = ctx;
  const order = await getOrder(tx, orderId);
  await resolveViewer(tx, order, ctx.actor);
  const [live, destination] = [await livePermission(tx, order.id), await destinationVersion(tx, order)];
  return {
    ...await handoffState(tx, order), destinationVersion: destination,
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
 * Through a case on this same order, the case's own roles without finance, until the case closes and again if it is reopened. Without a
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
         (SELECT e.state->>'status' FROM support_case_events e WHERE e.case_id = c.id ORDER BY e.version DESC LIMIT 1) <> 'closed'`, [caseId, order.id]);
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
 * counts. The refusal is the ordinary one for a missing role and says nothing about a photo.
 */
export async function completeReview(ctx: AuthorizedHandoff, evidenceNote: string) {
  const { tx, order, reviewer } = ctx;
  if (!ctx.completedMethod && (await proofsOf(tx, order.id)).length) {
    if (!reviewer) throw new Error('Completing a review requires reviewer authority');
    let role = await evidenceRole(tx, reviewer, order);
    const { rows: cases } = role ? { rows: [] } : await tx.query<{ id: string }>('SELECT id FROM support_cases WHERE seller_order_id = $1', [order.id]);
    for (const { id } of cases) role ??= await evidenceRole(tx, reviewer, order, id);
    if (!role) throw err.forbidden('missing_grant', { required: reviewRoles });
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

/** The evidence with the maker's location. The log entry commits with the read, so a view that cannot be logged is not given. */
export async function supportEvidence(ctx: TxContext, orderId: string, q: SupportQuery) {
  const { order, log } = await supportAccess(ctx, orderId, q);
  const proofs = await proofsOf(ctx.tx, order.id);
  await log('handoff.evidence_viewed', { proofs: proofs.length });
  return {
    ...await handoffState(ctx.tx, order), dispatchedAt: order.dispatchedAt ?? null,
    proofs: proofs.map((proof) => ({ ...forParties(proof), location: proof.latitude === null ? null
      : { latitude: proof.latitude, longitude: proof.longitude, accuracyMeters: proof.accuracyMeters } })),
  };
}

export async function supportPhoto(ctx: TxContext, orderId: string, proofId: string, q: SupportQuery): Promise<string> {
  const { order, log } = await supportAccess(ctx, orderId, q);
  const ref = await oneProof(ctx.tx, order.id, proofId);
  await log('handoff.photo_viewed', { proofId });
  return ref;
}

/** Checked again once the store has answered: a case can close, or a review end, while the picture is being fetched. */
export async function recheckSupport(ctx: TxContext, orderId: string, q: SupportQuery): Promise<void> {
  await supportAccess(ctx, orderId, q);
}

/** Fetches the picture after the access check has committed. Only an image type leaves here. */
export async function readPhoto(deps: ProofDeps, ref: string) {
  const store = deps.proofMedia;
  const picture = await ask(store && (() => store.read(ref)));
  if (picture === UNAVAILABLE || !picture || !IMAGE_TYPES.includes(picture.contentType)
    || !(picture.bytes instanceof Uint8Array) || !picture.bytes.length) throw err.unavailable('proof_media_unavailable');
  return picture;
}
