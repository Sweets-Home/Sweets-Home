import { randomUUID } from 'node:crypto';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { inspectLockedPayout, inspectPayout } from './eligibility';
import { lockPayoutScope, scopeArgs, type PayoutScope } from './inputs';

export { payoutWindow, nextPayoutWindow, type PayoutCycle } from './calendar';
export { inspectPayout };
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
): Promise<ScheduledBatch | null> {
  const market = await lockPayoutScope(tx, scope);
  const prior = await existingBatch(tx, scope, runDate);
  if (prior) return prior;

  const { cycle, now, cutoffAt, runAt, availableMinor, available, adjustments, requiresReview } =
    await inspectLockedPayout(tx, scope, runDate, clock, market, account);
  if (now < cutoffAt || now > runAt) throw err.conflict('outside_payout_window');
  if (requiresReview || !available.length || availableMinor < cycle.minimumMinor) return null;

  const batchId = randomUUID();
  const offset = await reserveOffset?.(tx, { ...scope, batchId, availableMinor });
  if (offset && (!offset.reference.trim() || !Number.isSafeInteger(offset.amountMinor) ||
    offset.amountMinor <= 0 || offset.amountMinor > availableMinor - cycle.minimumMinor)) {
    throw err.conflict('invalid_payout_offset');
  }
  const offsetMinor = offset?.amountMinor ?? 0;
  const items = [
    ...available.map(p => ({ payableId: p.payableId, availability: p.availabilityRef, adjustmentId: null, amount: p.amountMinor })),
    ...adjustments.map(a => ({ payableId: null, availability: null, adjustmentId: a.adjustmentId, amount: a.amountMinor })),
  ];
  // The offset transaction may have waited on a recovery lock. Recheck the
  // decision time before writing so failure rolls back both reservations.
  const scheduledAt = clock();
  if (scheduledAt < cutoffAt || scheduledAt > runAt) throw err.conflict('outside_payout_window');
  await tx.query(
    `INSERT INTO payout_batches (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,
       item_count,offset_ref,offset_minor,net_minor) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [batchId, ...scopeArgs(scope), cycle.version, runDate, cutoffAt, scheduledAt, runAt,
      items.length, offset?.reference ?? null, offsetMinor, availableMinor - offsetMinor],
  );
  await tx.query(
    `INSERT INTO payout_items (batch_id,position,payable_id,availability_ref,adjustment_id,amount_minor)
     SELECT $1, position, payable, availability, adjustment, amount
     FROM unnest($2::uuid[], $3::text[], $4::uuid[], $5::int[]) WITH ORDINALITY AS t(payable,availability,adjustment,amount,position)`,
    [batchId, items.map(i => i.payableId), items.map(i => i.availability), items.map(i => i.adjustmentId), items.map(i => i.amount)],
  );
  return existingBatch(tx, scope, runDate);
}
