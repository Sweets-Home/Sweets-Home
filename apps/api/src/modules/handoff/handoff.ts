import { addMs, isOpen } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { ok } from '../../http/command';
import { HANDOFF_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { CommandResult } from '../../platform/idempotency';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import type { AppDeps } from '../../worker-deps';
import { lockActorAuthority, requireAnyRole, type Actor } from '../identity/actor';
import { markPayableEarned } from '../ledger/payables';
import { requireMakerOrderAccess } from '../orders/maker-actions';
import { lockOrder, makerPersonId, updateOrder, type OrderRow } from '../orders/repo';
import { windowInForce } from '../orders/reschedule';
import { foodExpired, isOver, latestAttempt } from './attempts';
import { codesMatch, handoffCodeFor } from './code';

export type Method = 'code' | 'dual_confirmation' | 'support_review' | 'door_photo';
type Party = 'customer' | 'maker';
/** `support` decides who was at fault, so it is narrower than `reviewer`: the roles that may see a photo and its location. */
export type HandoffAccess = 'maker' | 'party' | 'reviewer' | 'support';

export interface AuthorizedHandoff {
  tx: Tx;
  order: OrderRow;
  personId: string;
  party: Party | null;
  now: Date;
  completedMethod: Method | null;
  /** The staff member, with grants read under the lock. Null for the two parties. */
  reviewer: Actor | null;
}

/**
 * How many photos the maker has sent for the latest delivery of an order, in SQL. A photo of an earlier one says nothing about this one, so it
 * is not counted. A number only: it says nothing about what a photo shows.
 */
export const photoCount = (orderId: string) => `(SELECT count(*)::int FROM handoff_proofs p WHERE p.attempt_id =
  (SELECT a.id FROM handoff_attempts a WHERE a.seller_order_id = ${orderId} ORDER BY a.sequence DESC LIMIT 1))`;

/**
 * After support has decided about a delivery, there is nothing to hand over until the next one begins. An order without any attempt has not begun
 * one. With `now` it also refuses food that has expired. A reviewer who finds that it was handed over in time leaves `now` out: they may put a
 * decision right until the order has ended.
 */
export async function requireOpenAttempt(tx: Tx, orderId: string, now?: Date): Promise<void> {
  const latest = await latestAttempt(tx, orderId);
  if (latest && (now ? isOver(latest) : latest.result)) throw err.conflict('no_open_attempt');
  if (latest && now && foodExpired(latest, now)) throw err.conflict('food_expired');
}

export function canHandoff(order: OrderRow): boolean {
  return order.status === 'confirmed' && hasPaidOrder(order) && (order.method !== 'delivery' || !!order.dispatchedAt);
}

export function requireDistinctCodeParties(customerId: string, makerPersonId: string): void {
  if (customerId === makerPersonId) throw err.forbidden('handoff_requires_distinct_parties');
}

function hasPaidOrder(order: OrderRow): boolean {
  return order.paymentStatus === 'succeeded' && order.cancelRequestedAt === null;
}

/** All changes use the order row as the serialization point for the three proof methods and cancellation. */
export async function authorizeHandoff(
  tx: Tx, deps: AppDeps, personId: string, orderId: string, access: HandoffAccess,
): Promise<AuthorizedHandoff> {
  const order = await lockOrder(tx, orderId);
  let party: Party | null = null;
  let reviewedAt: Date | undefined;
  let reviewer: Actor | null = null;
  if (access === 'reviewer' || access === 'support') {
    const maker = await makerPersonId(tx, order.makerId);
    const { actor, now } = await lockActorAuthority(tx, personId, () => deps.clock.now());
    requireAnyRole(actor, access === 'support' ? ['SUP', 'LEAD'] : ['OPS', 'SUP', 'LEAD'], order.marketId);
    if (personId === order.customerId || personId === maker) {
      throw err.forbidden('reviewer_is_party');
    }
    reviewedAt = now;
    reviewer = actor;
  } else if (access === 'party' && personId === order.customerId) {
    party = 'customer';
  } else {
    await requireMakerOrderAccess(tx, personId, order, 'share');
    party = 'maker';
  }

  let completedMethod: Method | null = null;
  if (order.status === 'completed' && hasPaidOrder(order)) {
    const { rows: [completed] } = await tx.query<{ method: Method }>(
      'SELECT method FROM handoffs WHERE seller_order_id = $1', [order.id],
    );
    completedMethod = completed?.method ?? null;
  }
  if (!completedMethod && !canHandoff(order)) throw err.conflict('handoff_not_available', { status: order.status });
  // Maker access above proves personId is the assigned maker's person, including on replays.
  if (access === 'maker') requireDistinctCodeParties(order.customerId, personId);
  return { tx, order, personId, party, now: reviewedAt ?? deps.clock.now(), completedMethod, reviewer };
}

/** When the window now in force opens, or null without one. A later attempt has its own window, until the customer accepts another. */
export async function windowOpensAt(tx: Tx, order: OrderRow): Promise<Date | null> {
  const agreed = await windowInForce(tx, order);
  const { rows: [later] } = await tx.query<{ startsAt: Date; createdAt: Date }>(
    `SELECT agreed_starts_at AS "startsAt", created_at AS "createdAt" FROM handoff_attempts
     WHERE seller_order_id = $1 AND sequence > 1 AND result IS NULL AND agreed_starts_at IS NOT NULL`, [order.id]);
  if (later && !(agreed?.acceptedAt && agreed.acceptedAt >= later.createdAt)) return later.startsAt;
  return agreed?.startsAt ?? null;
}

export interface FirstAttempt { id: string; sequence: number; result: string | null }

/**
 * Attempt 1 of a confirmed order, pickup included, created if it is missing. The caller holds the order lock. Calling it again returns
 * the same row; only ticket 14 creates later attempts. While it is open, each call links the departure once there is one (an order that
 * left before departures were recorded keeps NULL) and copies the agreed window: the original terms, or the last reschedule the customer
 * accepted. Plan 05 compares that window with the agreement and discards an attempt that differs.
 */
export async function ensureFirstAttempt(tx: Tx, order: OrderRow, by: { actorId: string | null; now: Date }): Promise<FirstAttempt> {
  const find = async () => (await tx.query<FirstAttempt>(
    'SELECT id, sequence, result FROM handoff_attempts WHERE seller_order_id = $1 AND sequence = 1', [order.id])).rows[0];
  const existing = await find();
  if (existing?.result) return existing;
  if (order.status !== 'confirmed') throw err.conflict('handoff_not_available', { status: order.status });
  await tx.query(`INSERT INTO handoff_attempts (seller_order_id, maker_id, market_id, sequence, actor_id, created_at, updated_at)
    VALUES ($1, $2, $3, 1, $4, $5, $5) ON CONFLICT ON CONSTRAINT handoff_attempts_sequence DO NOTHING`,
  [order.id, order.makerId, order.marketId, by.actorId, by.now]);
  const agreed = await windowInForce(tx, order);
  await tx.query(`UPDATE handoff_attempts SET window_proposal_id = $2, agreed_starts_at = $3, agreed_ends_at = $4, updated_at = $5,
      departure_id = coalesce(departure_id, (SELECT id FROM delivery_departures WHERE seller_order_id = $1 AND attempt = 1))
    WHERE seller_order_id = $1 AND sequence = 1 AND result IS NULL`,
  [order.id, agreed?.proposalId ?? null, agreed?.startsAt ?? null, agreed?.endsAt ?? null, by.now]);
  return (await find())!;
}

/** The one place an order becomes handed over. `doorPermissionId` is the permission a door photo relied on. */
export async function completeHandoff(ctx: AuthorizedHandoff, method: Method, evidenceNote?: string, doorPermissionId?: string): Promise<void> {
  const { tx, order, personId, now } = ctx;
  await requireOpenAttempt(tx, order.id);
  await ensureFirstAttempt(tx, order, { actorId: personId, now });
  await tx.query(
    `INSERT INTO handoffs (seller_order_id, method, actor_id, evidence_note, completed_at) VALUES ($1, $2, $3, $4, $5)`,
    [order.id, method, personId, evidenceNote ?? null, now],
  );
  const updated = await updateOrder(tx, order.id, { status: 'completed', completed_at: now, terminal_at: now });
  if (!await markPayableEarned(tx, { sellerOrderId: order.id, now })) throw err.conflict('handoff_payable_not_pending');
  await tx.query(`UPDATE handoff_attempts SET result = 'completed', resolved_at = $2, door_permission_id = $3, updated_at = $2
    WHERE seller_order_id = $1 AND result IS NULL`, [order.id, now, doorPermissionId ?? null]);
  await tx.query(`UPDATE handoff_review_requests SET resolved_at = $2, resolved_by = $3
    WHERE seller_order_id = $1 AND resolved_at IS NULL`, [order.id, now, personId]);
  await recordAudit(tx, {
    actorId: personId, action: 'handoff.completed', subjectType: 'seller_order', subjectId: order.id,
    marketId: order.marketId, after: { method }, at: now,
  });
  await appendOutbox(tx, {
    eventType: 'order.completed', aggregateType: 'seller_order', aggregateId: order.id, aggregateVersion: updated.version,
    marketId: order.marketId, payload: { method }, occurredAt: now,
  });
  const recipients = new Set([order.customerId, await makerPersonId(tx, order.makerId)]);
  for (const recipientId of recipients) {
    await notify(tx, { recipientId, eventKey: `order.completed:${order.id}`, kind: 'order.completed', payload: { orderId: order.id }, now });
  }
}

export async function submitHandoffCode(ctx: AuthorizedHandoff, code: string, secret: string): Promise<CommandResult> {
  const { tx, order, personId, now, completedMethod } = ctx;
  if (completedMethod) return ok({ status: 'completed', method: completedMethod, alreadyCompleted: true });
  await requireOpenAttempt(tx, order.id, now);
  const { rows: [attempts] } = await tx.query<{ failed: number; lockedUntil: Date | null }>(
    `SELECT failed_attempts AS failed, locked_until AS "lockedUntil" FROM handoff_code_attempts WHERE seller_order_id = $1`, [order.id],
  );
  if (attempts?.lockedUntil && isOpen(now, attempts.lockedUntil)) {
    return { statusCode: 429, body: { error: { code: 'code_locked', messageKey: 'errors.code_locked', retryAt: attempts.lockedUntil.toISOString() } } };
  }
  if (codesMatch(handoffCodeFor(secret, order.id), code)) {
    await completeHandoff(ctx, 'code');
    return ok({ status: 'completed', method: 'code', alreadyCompleted: false });
  }

  const failed = (attempts?.lockedUntil ? 0 : attempts?.failed ?? 0) + 1;
  const remainingAttempts = HANDOFF_POLICY.codeMaxFailures - failed;
  const lockedUntil = remainingAttempts === 0 ? addMs(now, HANDOFF_POLICY.codeLockMs) : null;
  await tx.query(`INSERT INTO handoff_code_attempts (seller_order_id, failed_attempts, locked_until) VALUES ($1, $2, $3)
    ON CONFLICT (seller_order_id) DO UPDATE SET failed_attempts = EXCLUDED.failed_attempts, locked_until = EXCLUDED.locked_until`,
  [order.id, failed, lockedUntil]);
  await recordAudit(tx, {
    actorId: personId, action: 'handoff.code_rejected', subjectType: 'seller_order', subjectId: order.id,
    marketId: order.marketId, at: now,
  });
  // Return the error response so the attempt and audit commit with its idempotency record.
  return { statusCode: 422, body: { error: { code: 'invalid_code', messageKey: 'errors.invalid_code', remainingAttempts } } };
}

export async function confirmHandoff(ctx: AuthorizedHandoff) {
  const { tx, order, personId, party, now, completedMethod } = ctx;
  if (!party) throw new Error('Handoff confirmation requires party authority');
  if (!completedMethod) {
    await requireOpenAttempt(tx, order.id, now);
    await tx.query(`INSERT INTO handoff_confirmations (seller_order_id, party, actor_id, confirmed_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT DO NOTHING`, [order.id, party, personId, now]);
  }
  const { rows } = await tx.query<{ party: Party }>(
    'SELECT party FROM handoff_confirmations WHERE seller_order_id = $1 ORDER BY party', [order.id],
  );
  const confirmedBy = rows.map(({ party }) => party);
  if (completedMethod) return { status: 'completed', confirmedBy };
  if (confirmedBy.length < 2) return { status: 'pending_other_party', confirmedBy };
  await completeHandoff(ctx, 'dual_confirmation');
  return { status: 'completed', confirmedBy };
}

export async function requestHandoffReview(ctx: AuthorizedHandoff, reason: string) {
  const { tx, order, personId, now } = ctx;
  if (order.status !== 'confirmed') throw err.conflict('handoff_not_available', { status: order.status });
  const inserted = await tx.query(`INSERT INTO handoff_review_requests (seller_order_id, requested_by, reason, requested_at)
    VALUES ($1, $2, $3, $4) ON CONFLICT (seller_order_id) DO NOTHING`, [order.id, personId, reason, now]);
  if (inserted.rowCount) {
    await recordAudit(tx, {
      actorId: personId, action: 'handoff.review_requested', subjectType: 'seller_order', subjectId: order.id,
      marketId: order.marketId, reason, at: now,
    });
  }
  return { status: 'review_requested' };
}

export async function completeHandoffByReview(ctx: AuthorizedHandoff, evidenceNote: string) {
  const { tx, order, completedMethod } = ctx;
  if (completedMethod === 'support_review') return { status: 'completed', method: completedMethod };
  const open = await tx.query('SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', [order.id]);
  if (completedMethod || !open.rowCount) throw err.conflict('no_open_review_request');
  await completeHandoff(ctx, 'support_review', evidenceNote);
  return { status: 'completed', method: 'support_review' };
}
