import type { Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import type { AppDeps } from '../../worker-deps';
import { lockActorAuthority, requireAnyRole } from '../identity/actor';
import { admitChild, lockChild, refreshSession, rejectChild } from '../orders/checkout';

export async function requireCurrentCheckoutOps(tx: Tx, deps: AppDeps, personId: string, marketId: string): Promise<Date> {
  const { actor, now } = await lockActorAuthority(tx, personId, () => deps.clock.now());
  requireAnyRole(actor, ['OPS'], marketId);
  return now;
}

export async function reviewCheckoutAttention(tx: Tx, marketId: string) {
  const { rows } = await tx.query(
    `SELECT c.id AS "childId", s.client_intent_id AS "clientIntentId", c.maker_id AS "makerId",
       c.decided_at AS since, s.market_id AS "marketId", c.status, 0 AS "chargedMinor"
     FROM checkout_children c JOIN checkout_sessions s ON s.id = c.session_id
     WHERE s.market_id = $1 AND c.status = 'needs_attention' ORDER BY c.decided_at, c.id LIMIT 100`,
    [marketId],
  );
  return rows;
}

export async function resolveCheckoutAttention(tx: Tx, deps: AppDeps, personId: string, input: {
  childId: string; marketId: string; action: 'admit' | 'reject'; reason?: string; customerReason?: string;
}) {
  const child = await lockChild(tx, input.childId);
  const authorize = () => requireCurrentCheckoutOps(tx, deps, personId, input.marketId);
  if (!child || child.marketId !== input.marketId || child.status !== 'needs_attention') {
    await authorize();
    if (!child || child.marketId !== input.marketId) throw err.notFound('checkout_child_not_found');
    throw err.conflict('checkout_attention_not_open');
  }
  if (input.action === 'admit') {
    await admitChild(tx, deps, child.id, { marketId: input.marketId, authorize });
  } else {
    // The child outcome is buyer-visible. The internal reason goes only to audit.
    const outcome = { code: 'ops_rejected', customerReason: input.customerReason };
    await rejectChild(tx, child.id, outcome, await authorize());
  }
  const after = await lockChild(tx, child.id);
  const now = await authorize();
  await recordAudit(tx, { actorId: personId, action: `checkout.ops_${input.action}`, subjectType: 'checkout_child',
    subjectId: child.id, marketId: input.marketId, reason: input.reason, after: { status: after!.status }, at: now });
  await refreshSession(tx, child.sessionId);
  return { childId: child.id, status: after!.status };
}
