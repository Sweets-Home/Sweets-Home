import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { payoutCandidates, payoutDecision, type PayoutMode } from './eligibility';
import { lockPayoutScope, scopeArgs, type PayoutScope } from './inputs';
import { checkWindow, sealWindow } from './subscription-cycle';

export { inspectPayout, inspectSubscriptionPayout } from './eligibility';
export { recordSubscriptionCycle } from './subscription-cycle';

export { payoutWindow, nextPayoutWindow, type PayoutCycle } from './calendar';
export { recordPayoutCycle, recordPayoutSignal, type CycleVersion, type PayoutSignal, type PayoutScope } from './inputs';

/** A local authorization reservation, never a settlement or remote call. */
export type ReserveOffset = (
  tx: Tx, input: PayoutScope & { batchId: string; availableMinor: number },
) => Promise<{ reference: string; amountMinor: number } | null>;

interface ScheduledBatch {
  batchId: string;
  state: 'scheduled';
  version: string;
  runDate: string;
  cutoffAt: Date;
  runAt: Date;
  scheduledAt: Date;
  netMinor: number;
  offsetMinor: number;
  offsetRef: string | null;
}

async function existingBatch(tx: Tx, scope: PayoutScope, runDate: string) {
  const { rows } = await tx.query<ScheduledBatch>(
    `SELECT id AS "batchId", 'scheduled' AS state, version, run_date::text AS "runDate", cutoff_at AS "cutoffAt",
       run_at AS "runAt", scheduled_at AS "scheduledAt", net_minor AS "netMinor", offset_minor AS "offsetMinor",
       offset_ref AS "offsetRef" FROM payout_batches
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND run_date=$4`, [...scopeArgs(scope), runDate],
  );
  return rows[0];
}

/**
 * Call under withTx at READ COMMITTED. One frozen result per seller, currency and local run.
 * Replay returns the historical reservation only. A future sender must independently recheck
 * current holds, balance, adjustments, provider destination and unresolved attempts.
 */
export async function schedulePayout(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, reserveOffset?: ReserveOffset,
  account: string | null = null,
  captureCheck?:(check:()=>void)=>void, mode: PayoutMode = 'whole',
): Promise<ScheduledBatch | null> {
  if (mode === 'withResiduals' && (!account?.trim() || !captureCheck)) throw err.conflict('payout_subscription_changed');
  const market = await lockPayoutScope(tx, scope);
  const prior = await existingBatch(tx, scope, runDate);
  if (prior) return prior;

  const view=await payoutCandidates(tx, scope, runDate, clock, market, account, mode);
  const { cycle, now, cutoffAt, runAt, availableMinor, available, adjustments, requiresReview } = view;
  if (now < cutoffAt || now > runAt) throw err.conflict('outside_payout_window');
  if (requiresReview || !available.length || availableMinor < cycle.minimumMinor) return null;
  const window=await payoutDecision(tx,scope,clock,account,view,'reservation');
  if (!window) return null;

  const partial = available.some(p => p.subscriptionAllocationIds);
  if (partial && reserveOffset) throw err.conflict('payout_residual_offset');
  const batchId = randomUUID();
  const offset = await reserveOffset?.(tx, { ...scope, batchId, availableMinor });
  if (reserveOffset || partial) {
    if (clock()>runAt) throw err.conflict('outside_payout_window');
    const fresh=await payoutCandidates(tx,scope,runDate,clock,market,account,mode);
    const renewed=await payoutDecision(tx,scope,clock,account,fresh,'reservation');
    if (!renewed || fresh.requiresReview || !isDeepStrictEqual(fresh.cycle,cycle)
      || !isDeepStrictEqual(fresh.available,available) || !isDeepStrictEqual(fresh.adjustments,adjustments)) {
      throw err.conflict('payout_subscription_changed');
    }
    window.until=Math.min(window.until,renewed.until);
  }
  if (offset && (!offset.reference.trim() || !Number.isSafeInteger(offset.amountMinor) ||
    offset.amountMinor <= 0 || offset.amountMinor > availableMinor - cycle.minimumMinor)) {
    throw err.conflict('invalid_payout_offset');
  }
  const offsetMinor = offset?.amountMinor ?? 0;
  const items = [
    ...available.map(p => ({ payable: p.payableId, availability: p.availabilityRef, adjustment: null,
      amount: p.amountMinor, slices: p.subscriptionAllocationIds })),
    ...adjustments.map(a => ({ payable: null, availability: null, adjustment: a.adjustmentId, amount: a.amountMinor })),
  ];
  // The offset transaction may have waited on a recovery lock. Recheck the
  // decision time before writing so failure rolls back both reservations.
  const scheduledAt = clock();
  checkWindow(window,scheduledAt);
  if (scheduledAt < cutoffAt || scheduledAt > runAt) throw err.conflict('outside_payout_window');
  await tx.query(
    `INSERT INTO payout_batches (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,
       item_count,offset_ref,offset_minor,net_minor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [batchId, ...scopeArgs(scope), cycle.version, runDate, cutoffAt, scheduledAt, runAt,
      items.length, offset?.reference ?? null, offsetMinor, availableMinor - offsetMinor],
  );
  await tx.query(
    `INSERT INTO payout_items (batch_id,position,payable_id,availability_ref,adjustment_id,amount_minor,subscription_allocation_ids)
     SELECT $1, position, payable, availability, adjustment, amount, slices
     FROM jsonb_to_recordset($2::jsonb) AS t(position int,payable uuid,availability text,adjustment uuid,amount int,slices uuid[])`,
    [batchId, JSON.stringify(items.map((item, i) => ({ ...item, position: i + 1 })))],
  );
  await sealWindow(tx,batchId,account);
  const saved=await existingBatch(tx, scope, runDate);
  const check=()=>{
    const at=clock();
    if (at>runAt || at<scheduledAt) throw err.conflict('outside_payout_window');
    checkWindow(window,at);
  };
  check();
  captureCheck?.(check);
  return saved;
}
