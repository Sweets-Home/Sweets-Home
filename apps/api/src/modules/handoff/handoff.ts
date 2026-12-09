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
import { lockActorAuthority, requireAnyRole } from '../identity/actor';
import { markPayableEarned } from '../ledger/payables';
import { requireMakerOrderAccess } from '../orders/maker-actions';
import { lockOrder, makerPersonId, updateOrder, type OrderRow } from '../orders/repo';
import { codesMatch, handoffCodeFor } from './code';

type Method = 'code' | 'dual_confirmation' | 'support_review';
type Party = 'customer' | 'maker';
export type HandoffAccess = 'maker' | 'party' | 'reviewer';

export interface AuthorizedHandoff {
  tx: Tx;
  order: OrderRow;
  personId: string;
  party: Party | null;
  now: Date;
  completedMethod: Method | null;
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
  if (access === 'reviewer') {
    const maker = await makerPersonId(tx, order.makerId);
    const { actor, now } = await lockActorAuthority(tx, personId, () => deps.clock.now());
    requireAnyRole(actor, ['OPS', 'SUP', 'LEAD'], order.marketId);
    if (personId === order.customerId || personId === maker) {
      throw err.forbidden('reviewer_is_party');
    }
    reviewedAt = now;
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
  return { tx, order, personId, party, now: reviewedAt ?? deps.clock.now(), completedMethod };
}

async function completeHandoff(ctx: AuthorizedHandoff, method: Method, evidenceNote?: string): Promise<void> {
  const { tx, order, personId, now } = ctx;
  await tx.query(
    `INSERT INTO handoffs (seller_order_id, method, actor_id, evidence_note, completed_at) VALUES ($1, $2, $3, $4, $5)`,
    [order.id, method, personId, evidenceNote ?? null, now],
  );
  const updated = await updateOrder(tx, order.id, { status: 'completed', completed_at: now, terminal_at: now });
  if (!await markPayableEarned(tx, { sellerOrderId: order.id, now })) throw err.conflict('handoff_payable_not_pending');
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
