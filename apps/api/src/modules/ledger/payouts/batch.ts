import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { digest } from '../../../platform/idempotency';
import { safeMinor } from '../journals';
import { readRecovery, type RecoveryScope } from '../recovery';
import { check } from '../recovery/replay';
import { classify, payoutCaptures, sources } from './eligibility';
import { lockPayoutScope, scopeArgs, type PayoutScope } from './inputs';

const ref = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,199}$/);
const destinationSchema = z.strictObject({
  provider: z.literal('fake'), environment: z.literal('test'), account: ref, destination: ref,
  reference: ref, verified: z.boolean(), observedAt: z.date(),
});

/** Trusted fake-provider observation only. Never take this evidence from a request. */
export async function recordPayoutDestination(tx: Tx, scope: PayoutScope, input: z.infer<typeof destinationSchema>) {
  const record = destinationSchema.parse(input);
  await lockPayoutScope(tx, scope);
  const values = [...scopeArgs(scope), record.reference, record.account, record.destination, record.verified, record.observedAt];
  const prior = await tx.query(
    `SELECT 1 FROM payout_destinations WHERE (maker_id,market_id,currency,reference,account,destination,verified,observed_at)
      =($1,$2,$3,$4,$5,$6,$7,$8)`, values);
  if (prior.rowCount) return;
  check((await tx.query(
    `INSERT INTO payout_destinations(maker_id,market_id,currency,reference,account,destination,verified,observed_at)
     SELECT $1::uuid,$2::uuid,$3::text,$4,$5,$6,$7,$8::timestamptz WHERE NOT EXISTS (
       SELECT FROM payout_destinations WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND observed_at>=$8)`,
    values)).rowCount, 'Stale destination evidence');
}

interface Batch extends PayoutScope {
  batchId: string; version: string; cutoffAt: Date; runAt: Date;
  netMinor: number; offsetMinor: number; offsetRef: string | null; itemCount: number;
}
interface Item {
  position: number; payableId: string | null; availabilityRef: string | null;
  adjustmentId: string | null; orderId: string; amountMinor: number;
}

export async function offsetSource(
  tx: Tx, batch: PayoutScope & Pick<Batch, 'batchId' | 'netMinor' | 'offsetMinor' | 'offsetRef'>, account: string,
) {
  if (!batch.offsetRef) return;
  const { rows: [offset] } = await tx.query<{
    scope: RecoveryScope; actor: string; refundId: string; authorizationRef: string;
  }>(
    `SELECT e.actor_id AS actor, e.event->>'refundId' AS "refundId", e.event->>'authorizationRef' AS "authorizationRef",
       jsonb_build_object('sellerOrderId',o.id,'paymentAttemptId',a.id,'chargeRef',a.provider_object_id,
         'account',a.provider_account,'makerId',o.maker_id,'marketId',o.market_id,'currency',o.currency) AS scope
     FROM payout_recovery_events e JOIN payment_attempts a ON a.id=e.payment_attempt_id
     JOIN seller_orders o ON o.id=e.seller_order_id
     WHERE e.event_id=$1 AND e.event->>'kind'='offset' AND e.event->>'batchId'=$2
       AND (e.event->>'amountMinor')::bigint=$3 AND (e.event->>'availableMinor')::bigint=$4
       AND o.maker_id=$5 AND o.market_id=$6 AND o.currency=$7 AND a.provider_account=$8`,
    [batch.offsetRef, batch.batchId, batch.offsetMinor, batch.netMinor + batch.offsetMinor, ...scopeArgs(batch), account]);
  check(offset, 'Unverified payout offset');
  return offset;
}

/** Preserve the scheduler lock namespace. Read dependent evidence after all
 * order, capture and payable waits. Do not infer eligibility from scheduling. */
export async function lockSources(tx: Tx, batchId: string, account: string, clock: () => Date, sending: boolean) {
  const { rows: [b] } = await tx.query<Batch>(
    `SELECT id AS "batchId", maker_id AS "makerId", market_id AS "marketId", currency, version,
       cutoff_at AS "cutoffAt", run_at AS "runAt", item_count AS "itemCount", net_minor AS "netMinor",
       offset_minor AS "offsetMinor", offset_ref AS "offsetRef" FROM payout_batches WHERE id=$1`, [batchId]);
  check(b, 'Unknown payout batch');
  const market = await lockPayoutScope(tx, b);
  const { rows: items } = await tx.query<Item>(
    `SELECT i.position,i.payable_id AS "payableId",i.availability_ref AS "availabilityRef",
       i.adjustment_id AS "adjustmentId",i.amount_minor AS "amountMinor",
       coalesce(p.seller_order_id,a.seller_order_id) AS "orderId"
     FROM payout_items i LEFT JOIN payables p ON p.id=i.payable_id
     LEFT JOIN maker_adjustments a ON a.id=i.adjustment_id WHERE i.batch_id=$1 ORDER BY i.position`, [batchId]);
  const payableItems = items.filter(i => i.payableId);
  const orderIds = payableItems.map(i => i.orderId);
  check(items.length === b.itemCount && items.every(i => orderIds.includes(i.orderId)), 'Unsupported payout adjustment');
  const offset = await offsetSource(tx, b, account);
  const orders = offset ? [...orderIds, offset.scope.sellerOrderId] : orderIds;
  await tx.query('SELECT id FROM seller_orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orders]);
  await tx.query('SELECT id FROM payment_attempts WHERE seller_order_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orders]);
  await tx.query('SELECT id FROM payables WHERE seller_order_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orders]);

  const captures = await payoutCaptures(tx, b, orderIds, account);
  const now = clock();
  const { payables, holds, adjustments } = await sources(tx, b, orderIds, now, b.cutoffAt, batchId);
  const corrections = items.filter(i => i.adjustmentId);
  check(corrections.length === adjustments.length, 'Payout adjustments changed');
  for (const item of corrections) {
    const a = adjustments.find(a => a.adjustmentId === item.adjustmentId);
    check(a && a.orderId === item.orderId && a.backed && a.amountMinor === item.amountMinor && a.amountMinor < 0 &&
      a.reason === 'missing_item' && a.journalKind === 'missing_item_refund' && a.createdAt <= now &&
      (await tx.query(
        `SELECT 1 FROM maker_adjustments a JOIN owed_remedies m ON m.remedy_key=a.adjustment_key
         JOIN refund_reservations r ON r.id=m.reservation_id AND r.seller_order_id=m.seller_order_id
         WHERE a.id=$1 AND a.seller_order_id=m.seller_order_id AND m.kind='missing_item'
           AND m.product_minor-m.commission_minor=-a.amount_minor AND r.amount_minor=m.amount_minor
           AND r.settled_at IS NOT NULL AND r.reason='missing_item'`, [a.adjustmentId])).rowCount,
    'Unsupported or unsettled payout adjustment');
  }
  const lines = payableItems.map(item => {
    const matches = captures.filter(c => c.orderId === item.orderId);
    const capture = matches[0];
    const p = payables.find(p => p.payableId === item.payableId);
    check(matches.length === 1 && p && p.orderId === item.orderId && p.amountMinor === item.amountMinor &&
      p.captured && p.handoff && p.status === 'earned' && p.eligibleAt && p.eligibleAt < b.cutoffAt,
    'Invalid payout capture');
    if (sending) {
      const held = holds.some(h => !h.payableId || h.payableId === item.payableId);
      check(!capture.blocked && p.availabilityRef === item.availabilityRef &&
        classify(p, held, market.enabled, b.cutoffAt, now).state === 'available', 'Payout source held or unavailable');
    }
    const proceedsMinor = safeMinor(corrections.filter(c => c.orderId === item.orderId)
      .reduce((sum, c) => sum + BigInt(c.amountMinor), BigInt(item.amountMinor)));
    check(proceedsMinor > 0, 'No positive payable after adjustments');
    const scope: RecoveryScope = { makerId: b.makerId, marketId: b.marketId, currency: b.currency, account,
      sellerOrderId: capture.orderId, paymentAttemptId: capture.paymentAttemptId, chargeRef: capture.chargeRef };
    return { scope, payableId: p.payableId, proceedsMinor };
  });
  check(lines.reduce((sum, l) => sum + BigInt(l.proceedsMinor), 0n) === BigInt(b.netMinor + b.offsetMinor),
    'Payout items do not match reserved total');
  // Before sending, retain the original reservation authority and hold checks.
  // Once paid, the current reconciler closes the exact immutable claim through
  // applyRecovery, which checks that actor and replays the still-pending debt.
  if (offset && sending) {
    const preview = await readRecovery(tx, offset.scope, offset.actor, clock);
    const debt = preview.debts.find(d => d.refundId === offset.refundId);
    check(preview.pendingClaims.some(c => c.id === b.offsetRef && c.kind === 'offset') && debt &&
      !debt.holds.length && !preview.disputes.some(d => d.outcome !== 'won' || d.unreconciledMinor),
    'Offset is held or resolved');
  }
  const itemsDigest = digest({ items, lines, version: b.version, cutoff: b.cutoffAt.toISOString(),
    offsetRef: b.offsetRef, offsetMinor: b.offsetMinor });
  return { b, lines, itemsDigest, offset };
}

export async function bindBatch(tx: Tx, batchId: string) {
  await tx.query('INSERT INTO payout_batch_bindings(batch_id) VALUES ($1) ON CONFLICT DO NOTHING', [batchId]);
}

export async function dispatchBatch(tx: Tx, batchId: string, account: string, clock: () => Date) {
  const { b, lines, itemsDigest } = await lockSources(tx, batchId, account, clock, true);
  const { rows: [dest] } = await tx.query<{ destination: string; verified: boolean; account: string; at: Date }>(
    `SELECT destination,verified,account,observed_at AS at FROM payout_destinations
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3 ORDER BY observed_at DESC LIMIT 1`, scopeArgs(b));
  check(dest && dest.verified && dest.at <= clock() && dest.account === account, 'No verified payout destination');
  check(!(await tx.query(
    `SELECT 1 FROM payables p JOIN journals j ON j.economic_event_key='payout-paid:' || p.id::text
     WHERE p.id=ANY($1::uuid[])`, [lines.map(l => l.payableId)])).rowCount, 'Payable already settled');
  await bindBatch(tx, batchId);
  return { allocationId: b.batchId, makerId: b.makerId, marketId: b.marketId, currency: b.currency,
    amountMinor: b.netMinor, runAt: b.runAt, itemsDigest, destination: dest.destination, destinationVerified: true,
    eligible: true, held: false };
}
