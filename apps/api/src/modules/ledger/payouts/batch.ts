import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { digest } from '../../../platform/idempotency';
import { lockActorAuthority } from '../../identity/actor';
import { orderChangeReason } from '../../reconciliation/money-trail';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { safeMinor } from '../journals';
import { residualClock, type ResidualCommand } from '../execution/store';
import { readRecovery, type RecoveryScope } from '../recovery';
import { frozenPayables } from '../recovery/evidence';
import { check } from '../recovery/replay';
import { currentTier } from '../tiers/current';
import { payableStage, postedTier, tierReason, tierReceipts } from '../tiers/post';
import { cancellationPositions } from './cancellation-positions';
import { changeMinor, classify, isSaleAdjustment, payoutCaptures, sources } from './eligibility';
import { lockPayoutScope, scopeArgs, type PayoutScope } from './inputs';
import { verifyDispatchEvidence, verifyResidualReservation } from './subscription-cycle';
import { allocationEvidence, fence } from './subscription-earnings/evidence';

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
  subscriptionAllocationIds?: string[];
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

export async function lockSources(tx: Tx, batchId: string, account: string, clock: () => Date, sending: boolean) {
  return readSources(tx, batchId, account, clock, sending ? 'dispatch' : 'reconcile');
}

/** Preserve the scheduler lock namespace. Read dependent evidence after all
 * order, capture and payable waits. Do not infer eligibility from scheduling. */
async function readSources(tx: Tx, batchId: string, account: string, clock: () => Date,
  mode: 'dispatch' | 'reconcile' | 'checkResidual', pending?: ResidualCommand) {
  const sending = mode === 'dispatch';
  const live = mode !== 'reconcile';
  const checking = mode === 'checkResidual';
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
  const current = new Set(payableItems.map(i => i.orderId));
  const orderIds = [...new Set(items.map(i => i.orderId))];
  check(items.length === b.itemCount && items.every(i => i.orderId) && current.size > 0, 'Unsupported payout adjustment');
  const receipts = live ? await tierReceipts(tx, b, batchId, clock) : null;
  const offset = await offsetSource(tx, b, account);
  const orders = [...orderIds, ...(receipts?.cohort ?? [])];
  if (offset) orders.push(offset.scope.sellerOrderId);
  await tx.query('SELECT id FROM seller_orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orders]);
  await tx.query('SELECT id FROM payment_attempts WHERE seller_order_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orders]);
  await tx.query('SELECT id FROM payables WHERE seller_order_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [orders]);

  // Read immutable allocation evidence after the sale/capture/payable waits.
  // Omit the optional field entirely on full items to preserve old instructions.
  const { rows: frozen } = await tx.query<{ payableId: string; originalMinor: number; ids: string[] | null }>(
    `SELECT payable_id AS "payableId",original_minor AS "originalMinor",subscription_allocation_ids AS ids
     FROM ${frozenPayables} f WHERE f.batch_id=$1`, [batchId]);
  check(frozen.length === payableItems.length, 'Invalid payout subscription allocation');
  const originals = new Map(frozen.map(f => [f.payableId, f]));
  const residual = frozen.some(f => f.ids);
  if (checking) {
    check(residual && !offset, 'Expected partial payout reservation');
    await verifyResidualReservation(tx, batchId, account, false, pending);
  } else if (residual) {
    check(!sending, 'Subscription remainder dispatch disabled');
    const { rows: [seal] } = await tx.query<{ valid: boolean }>(
      `SELECT subscription_adjustments_match(b,$2) AS valid
       FROM payout_batches b JOIN payout_subscription_checks k ON k.batch_id=b.id
       WHERE b.id=$1 AND k.account=$2`, [batchId, account]);
    check(seal, 'Unverified subscription payout account');
    check(seal.valid, 'Unverified subscription payout correction');
  }

  // A correction can land after a legitimate freeze. Require a current plan
  // before new dispatch, but never change sealed amounts or impede reconciliation.
  if (receipts) check(await currentTier(tx, b.makerId, receipts.targets, receipts.cohort, clock), 'Stale tier evidence');
  const captures = await payoutCaptures(tx, b, orderIds, account);
  const now = clock();
  const { payables, holds, adjustments } = await sources(tx, b, orderIds, now, b.cutoffAt, batchId, checking);
  // A matching prefix or reason does not identify the collection. Require
  // the verified journal and hold on this exact frozen payable and slice.
  const proof = checking ? await allocationEvidence(tx, b, now) : null;
  check(!checking || proof, 'Unverified subscription allocation');
  function held(id: string) {
    return holds.some(h => !h.payableId || (h.payableId === id && (
      proof?.fences.get(h.reference) !== id || !originals.get(id)?.ids?.some(slice => fence(slice) === h.reference)
    )));
  }
  const corrections = items.filter(i => i.adjustmentId);
  const allocated = new Set(corrections.map(i => i.adjustmentId));
  const reversed = new Set(payables.filter(p => p.status === 'reversed').map(p => p.orderId));
  const canceled = corrections.filter(i => reversed.has(i.orderId));
  if (canceled.length) {
    // An old standalone simulation has no account seal. A partial batch
    // must continue to satisfy the exact same-sale checks in 043 and 045.
    check(!residual && (await tx.query('SELECT FROM payout_subscription_checks WHERE batch_id=$1 AND account=$2',
      [batchId, account])).rowCount, 'Unbound cancellation payout');
    if (live) {
      const proof = await cancellationPositions(tx, b, { payables, captures, holds, adjustments }, account, now, b.cutoffAt, batchId);
      check(proof.signed.size === canceled.length && canceled.every(i => proof.signed.has(i.adjustmentId!)),
        'Cancellation payout held or unavailable');
    }
  }
  // The cancellation proof above checks the whole group, including the
  // neutral price pair. Include only sealed positions in the transfer.
  // Old missing-item debits remain under refund recovery. Only a tier correction or a price change
  // travels from a previously paid sale into this allocation. A price change that was posted after
  // the money left belongs to the next run and does not impede this reconciliation.
  // Only reconciliation may disregard corrections after the residual freeze.
  const relevant = residual && !live ? adjustments.filter(a => allocated.has(a.adjustmentId))
    : adjustments.filter(a => a.orderId && reversed.has(a.orderId) ? allocated.has(a.adjustmentId)
    : a.reason === orderChangeReason ? live || allocated.has(a.adjustmentId)
    : !a.orderId || current.has(a.orderId) || a.reason === tierReason);
  check(corrections.length === relevant.length, 'Payout adjustments changed');
  let schedulerExpiresAt: Date | null = null;
  let carried = 0n;
  let retained = 0n;
  const carriedOrders = new Set<string>();
  for (const item of corrections) {
    const a = relevant.find(a => a.adjustmentId === item.adjustmentId);
    check(a && a.orderId === item.orderId && a.amountMinor === item.amountMinor, 'Payout adjustment mismatch');
    if (reversed.has(item.orderId)) {
      // Reconciliation uses only the signed positions in the exact paid
      // instruction. A later hold cannot resize a verified transfer.
      check(!current.has(item.orderId) && a.backed &&
        ['customer_late_cancel_retained', 'unrecovered_processor_cost', orderChangeReason].includes(a.reason),
        'Unsupported cancellation payout');
      carried += BigInt(item.amountMinor);
      if (a.reason !== 'unrecovered_processor_cost') retained += BigInt(item.amountMinor);
      carriedOrders.add(item.orderId);
      continue;
    }
    const old = !current.has(item.orderId);
    if (a.reason !== tierReason) {
      check(isSaleAdjustment(a, now) && (a.settledOrderChange || (!old && a.settledMissingItem)),
        'Unsupported or unsettled payout adjustment');
      if (!old) continue;
      check(a.createdAt < b.cutoffAt, 'Price change not sealed in this batch');
    } else {
      const evidence = await postedTier(tx, b, a.adjustmentId, account, clock(), receipts?.verified ?? null);
      check(evidence.batch === b.batchId && evidence.amount === item.amountMinor && evidence.orderId === item.orderId
        && evidence.posted < b.cutoffAt, 'Tier allocation not sealed in this batch');
      if (live && (!schedulerExpiresAt || evidence.deadline < schedulerExpiresAt)) schedulerExpiresAt = evidence.deadline;
    }
    const p = payables.find(p => p.orderId === item.orderId);
    const capture = captures.filter(c => c.orderId === item.orderId);
    check(p && p.captured && p.handoff && p.status === 'earned' && capture.length === 1 &&
      await payableStage(tx, b, p.payableId, account, batchId) === (old ? 'paid' : 'open'), 'Unverified original sale');
    if (live) {
      check(!capture[0].blocked && classify(p, held(p.payableId), market.enabled, b.cutoffAt, clock(),
        old ? 0 : changeMinor(item.orderId, adjustments, now)).state === 'available', 'Corrected sale held or unavailable');
    }
    if (old) carried += BigInt(item.amountMinor);
    carriedOrders.add(item.orderId);
  }
  const lines = payableItems.map(item => {
    const matches = captures.filter(c => c.orderId === item.orderId);
    const capture = matches[0];
    const p = payables.find(p => p.payableId === item.payableId);
    const original = originals.get(item.payableId!);
    if (original?.ids) item.subscriptionAllocationIds = original.ids;
    check(matches.length === 1 && p && p.orderId === item.orderId && p.amountMinor === original?.originalMinor &&
      p.captured && p.handoff && p.status === 'earned' && p.eligibleAt && p.eligibleAt < b.cutoffAt,
    'Invalid payout capture');
    if (live) {
      check(!capture.blocked && p.availabilityRef === item.availabilityRef &&
        classify(p, held(p.payableId), market.enabled, b.cutoffAt, now,
          changeMinor(item.orderId, adjustments, now)).state === 'available', 'Payout source held or unavailable');
    }
    const proceedsMinor = safeMinor(corrections.filter(c => c.orderId === item.orderId)
      .reduce((sum, c) => sum + BigInt(c.amountMinor), BigInt(item.amountMinor)));
    check(proceedsMinor > 0, 'No positive payable after adjustments');
    const scope: RecoveryScope = { makerId: b.makerId, marketId: b.marketId, currency: b.currency, account,
      sellerOrderId: capture.orderId, paymentAttemptId: capture.paymentAttemptId, chargeRef: capture.chargeRef };
    return { scope, payableId: p.payableId, proceedsMinor };
  });
  // An old, settled payable stays in its original batch. The bridge settles
  // only the newly funded payables. Distribute the signed difference in
  // sealed position order, preserving at least one cent per settlement line.
  if (carriedOrders.size) {
    if (live) {
      const coverage = payables.filter(p => current.has(p.orderId)).reduce((n, p) => n + BigInt(p.fundsMinor ?? 0), 0n);
      check(coverage + retained >= BigInt(b.netMinor) + BigInt(b.offsetMinor), 'Tier funding coverage reduced');
    }
    for (const line of lines) {
      if (!carried) break;
      const minimum = 1n - BigInt(line.proceedsMinor);
      const share = carried < minimum ? minimum : carried;
      line.proceedsMinor = safeMinor(BigInt(line.proceedsMinor) + share);
      carried -= share;
    }
    check(!carried, 'Tier debit exceeds permitted proceeds');
  }
  check(lines.reduce((sum, l) => sum + BigInt(l.proceedsMinor), 0n) === BigInt(b.netMinor + b.offsetMinor),
    'Payout items do not match reserved total');
  // Before sending, retain the original reservation authority and hold checks.
  // Once paid, the current reconciler closes the exact immutable claim through
  // applyRecovery, which checks that actor and replays the still-pending debt.
  if (offset && sending) {
    // Pin one grant before any further evidence reads. Its row lock protects
    // against revocation, while the deadline must survive later lock waits.
    const { actor } = await lockActorAuthority(tx, offset.actor, clock);
    const expiresAt = selectSigningGrant(actor, ['FIN'], b.marketId).expiresAt;
    if (expiresAt && (!schedulerExpiresAt || expiresAt < schedulerExpiresAt)) schedulerExpiresAt = expiresAt;
    const preview = await readRecovery(tx, offset.scope, offset.actor, clock);
    const debt = preview.debts.find(d => d.refundId === offset.refundId);
    check(preview.pendingClaims.some(c => c.id === b.offsetRef && c.kind === 'offset') && debt &&
      !debt.holds.length && !preview.disputes.some(d => d.outcome !== 'won' || d.unreconciledMinor),
    'Offset is held or resolved');
  }
  const itemsDigest = digest({ items, lines, version: b.version, cutoff: b.cutoffAt.toISOString(),
    offsetRef: b.offsetRef, offsetMinor: b.offsetMinor });
  return { b, lines, itemsDigest, offset, schedulerExpiresAt };
}

export async function bindBatch(tx: Tx, batchId: string) {
  await tx.query('INSERT INTO payout_batch_bindings(batch_id) VALUES ($1) ON CONFLICT DO NOTHING', [batchId]);
}

async function verifiedDestination(tx: Tx, b: Batch, lines: { payableId: string }[], account: string, clock: () => Date) {
  const { rows: [dest] } = await tx.query<{ destination: string; verified: boolean; account: string; at: Date }>(
    `SELECT destination,verified,account,observed_at AS at FROM payout_destinations
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3 ORDER BY observed_at DESC LIMIT 1`, scopeArgs(b));
  check(dest && dest.verified && dest.at <= clock() && dest.account === account, 'No verified payout destination');
  check(!(await tx.query(
    `SELECT 1 FROM payables p JOIN journals j ON j.economic_event_key='payout-paid:' || p.id::text
     WHERE p.id=ANY($1::uuid[])`, [lines.map(l => l.payableId)])).rowCount, 'Payable already settled');
  return dest.destination;
}

/** Internal evidence only, under the normal READ COMMITTED locks. No grant,
 * binding, execution or provider instruction is created by this read. */
export async function recheckResidualReservation(tx: Tx, batchId: string, account: string, clock: () => Date) {
  const { amountMinor, itemsDigest } = await dispatchResidualBatch(tx, batchId, account, residualClock(clock));
  return { batchId, netMinor: amountMinor, itemsDigest };
}

/** The Finance start command must first prove an unexecuted reservation. A
 * worker or replacement can only recheck its own verified command and digest. */
export async function dispatchResidualBatch(tx: Tx, batchId: string, account: string, current: () => Date,
  pending?: ResidualCommand) {
  // As in 042, a transaction-wide snapshot could hide a refund committed
  // during a capture wait. Only consider immutable partial batches here.
  const { rows: [context] } = await tx.query<{ fresh: boolean; partial: boolean }>(`
    SELECT current_setting('transaction_isolation') IN ('read committed','read uncommitted') AS fresh,
      EXISTS (SELECT FROM payout_batches b JOIN payout_items i ON i.batch_id=b.id
        WHERE b.id=$1 AND b.offset_ref IS NULL AND i.subscription_allocation_ids IS NOT NULL) AS partial`, [batchId]);
  check(context.fresh, 'Payout evidence needs a fresh snapshot');
  check(context.partial, 'Expected partial payout reservation');
  // Lock the maker and tier weeks before the wider subscription sale set.
  await verifyDispatchEvidence(tx, batchId, account, { now: current }, pending);
  const { b, lines, itemsDigest, schedulerExpiresAt } =
    await readSources(tx, batchId, account, current, 'checkResidual', pending);
  check(!pending || pending.itemsDigest === itemsDigest, 'Changed residual payout items');
  const destination = await verifiedDestination(tx, b, lines, account, current);

  // The reservation has no general refund snapshot. Even a settled or
  // backdated refund on a whole companion needs its own sealed correction.
  // verifyResidualReservation already verifies the adjustment and its money.
  // Also catch adjustments that sources excludes as assigned to another run.
  const ready = await tx.query(`
    WITH sales AS (
      SELECT p.seller_order_id AS id FROM payout_items i JOIN payables p ON p.id=i.payable_id WHERE i.batch_id=$1
    ), sealed AS (
      SELECT a.seller_order_id,a.reason,a.adjustment_key FROM payout_items i
      JOIN maker_adjustments a ON a.id=i.adjustment_id WHERE i.batch_id=$1
    )
    SELECT FROM payout_batches b WHERE b.id=$1 AND b.run_at<=$2
      AND NOT EXISTS (SELECT FROM payout_settlements s WHERE s.batch_id=b.id)
      AND NOT EXISTS (SELECT FROM payout_executions x WHERE x.allocation_id=b.id
        AND (x.allocation_id,x.items_digest) IS DISTINCT FROM ($3::uuid,$4::text))
      -- PostgreSQL observations can be more precise than a JavaScript Date.
      AND NOT EXISTS (SELECT FROM payout_destinations d
        WHERE (d.maker_id,d.market_id,d.currency)=(b.maker_id,b.market_id,b.currency) AND d.observed_at>$2)
      AND NOT EXISTS (SELECT FROM sales s JOIN maker_adjustments a ON a.seller_order_id=s.id
        JOIN payout_items other ON other.adjustment_id=a.id WHERE other.batch_id<>b.id)
      AND NOT EXISTS (
        SELECT FROM sales s JOIN refund_reservations r ON r.seller_order_id=s.id
        WHERE NOT EXISTS (SELECT FROM sealed a JOIN owed_remedies m ON m.remedy_key=a.adjustment_key
          WHERE a.seller_order_id=s.id AND a.reason='missing_item' AND m.reservation_id=r.id)
        AND NOT EXISTS (SELECT FROM sealed a JOIN revision_settlements v ON a.adjustment_key='revision-applied:'||v.revision_id
          JOIN revision_settlement_links l ON l.settlement_id=v.id
          WHERE a.seller_order_id=s.id AND a.reason='order_change' AND l.refund_reservation_id=r.id)
      )`, [batchId, current(), pending?.batchId, pending?.itemsDigest]);
  check(ready.rowCount, 'Partial payout evidence changed or not due');
  const at = current();
  check(!schedulerExpiresAt || at < schedulerExpiresAt, 'Payout authority expired');
  return { allocationId: b.batchId, makerId: b.makerId, marketId: b.marketId, currency: b.currency,
    amountMinor: b.netMinor, runAt: b.runAt, itemsDigest, destination, destinationVerified: true,
    eligible: true, held: false, schedulerExpiresAt };
}

export async function dispatchBatch(tx: Tx, batchId: string, account: string, clock: () => Date) {
  const { b, lines, itemsDigest, schedulerExpiresAt } = await lockSources(tx, batchId, account, clock, true);
  const destination = await verifiedDestination(tx, b, lines, account, clock);
  await bindBatch(tx, batchId);
  check(!schedulerExpiresAt || clock() < schedulerExpiresAt, 'Payout authority expired');
  return { allocationId: b.batchId, makerId: b.makerId, marketId: b.marketId, currency: b.currency,
    amountMinor: b.netMinor, runAt: b.runAt, itemsDigest, destination, destinationVerified: true,
    eligible: true, held: false, schedulerExpiresAt };
}
