import { z } from 'zod';
import type { Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import type { Deps } from '../../platform/deps';
import { RetryLater, type JobHandler } from '../../platform/jobs';
import { lockOrder, makerPersonId, type OrderRow } from '../orders/repo';
import { uuid } from '../orders/validation';
import { cancelBlocked, cancelConfirmed, uncollectedKind } from '../payments/cancellation-effects';
import { addEvent, attemptForSupport, currentAttempt, endsByItself, foodExpired, latestAttempt, locatedAttempts, orderEndsAt, queueExpiry } from './attempts';
import { canHandoff } from './handoff';

// P03-14 · The two timers. Both check everything again under the order lock, so a late, early or repeated one is harmless.

const DAY_MS = 86_400_000;
const payload = z.object({ orderId: uuid, attemptId: uuid });

/** The locked order while it can still be handed over, with the clock read after the lock. */
async function openOrder(tx: Tx, deps: Deps, orderId: string): Promise<{ order: OrderRow; now: Date } | null> {
  const order = await lockOrder(tx, orderId);
  return canHandoff(order) ? { order, now: deps.clock.now() } : null;
}

/** The wait is over: a review is opened. This decides nothing, blames nobody and moves no money. */
export const handleWait: JobHandler = async (job, deps, lease) => {
  const { orderId, attemptId } = payload.parse(job.payload);
  await lease.withLease(async (tx) => {
    const open = await openOrder(tx, deps, orderId);
    if (!open) return;
    const { order, now } = open;
    const attempt = await currentAttempt(tx, order, { actorId: null, now }); // a time that moved has queued its own timer
    if (attempt.id !== attemptId || attempt.result || attempt.decided || !attempt.eligibleAt || now < attempt.eligibleAt) return;
    if ((await tx.query("SELECT 1 FROM attempt_events WHERE attempt_id = $1 AND kind = 'review_opened'", [attempt.id])).rowCount) return;
    const { missing } = attemptForSupport(attempt, await locatedAttempts(tx, [attempt]), now);
    await addEvent(tx, attempt, order, { kind: 'review_opened', actorId: null, details: { missing }, now });
    // The request needs a person. It is the maker, whose tap started the clock. The event and the audit entry say that a timer did it.
    await tx.query(`INSERT INTO handoff_review_requests (seller_order_id, requested_by, reason, requested_at) VALUES ($1, $2, 'The wait is over', $3)
      ON CONFLICT (seller_order_id) DO NOTHING`, [order.id, await makerPersonId(tx, order.makerId), now]);
    await recordAudit(tx, { actorId: null, action: 'handoff.wait_over', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId,
      after: { attempt: attempt.sequence, missing }, at: now });
  });
};

/**
 * The hold is over: the food has expired. After the customer's own fault the order ends too, as a late cancellation does, but not before the
 * customer has had their time to object.
 */
export const handleFoodExpiry: JobHandler = async (job, deps, lease) => {
  const { orderId, attemptId } = payload.parse(job.payload);
  try {
    await endHold(orderId, attemptId, deps, lease);
  } catch (error) {
    // The worker gives up after this try. Without another one a proven no-show could only be refunded in full. The failed job stays visible.
    if (job.attempts >= job.maxAttempts) {
      const now = deps.clock.now();
      await lease.withLease((tx) => queueExpiry(tx, { id: attemptId, orderId }, new Date(now.getTime() + DAY_MS), now)).catch(() => undefined);
    }
    throw error;
  }
};

async function endHold(orderId: string, attemptId: string, deps: Deps, lease: Parameters<JobHandler>[2]): Promise<void> {
  await lease.withLease(async (tx) => {
    const open = await openOrder(tx, deps, orderId);
    if (!open) return;
    const { order, now } = open;
    const attempt = await latestAttempt(tx, order.id);
    if (attempt?.id !== attemptId || !attempt.decided || !attempt.holdUntil) return;
    if (now < attempt.holdUntil) throw new RetryLater('food is still held', attempt.holdUntil.getTime() - now.getTime());
    if (!foodExpired(attempt, now)) return; // one side says that it was handed over: the review is open and support decides
    if (!attempt.disposition) await tx.query("UPDATE handoff_attempts SET disposition = 'expired', updated_at = $2 WHERE id = $1", [attempt.id, now]);
    if (!endsByItself(attempt)) return; // support ends it, or decides again because the customer disagrees
    const endsAt = orderEndsAt(attempt)!;
    if (now < endsAt) {
      await queueExpiry(tx, attempt, endsAt, now, attempt.decided.decision); // never the key of a timer that an earlier decision has used
      return;
    }
    if (await cancelBlocked(tx, order, 'expiry')) { // the bank disputes a payment. Support sees the order, and this tries again
      await queueExpiry(tx, attempt, new Date(now.getTime() + DAY_MS), now);
      return;
    }
    await cancelConfirmed({ tx, deps, actor: { personId: attempt.decided.reviewerId, grants: [] } }, order,
      { role: 'expiry', kind: uncollectedKind(attempt.decided.result) });
  });
}
