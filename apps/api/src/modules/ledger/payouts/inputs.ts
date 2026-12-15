import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { payoutWindow, type PayoutCycle } from './calendar';

export interface PayoutScope { makerId: string; marketId: string; currency: string }
export type CycleVersion = PayoutCycle & { version: string; effectiveAt: Date };
export type PayoutSignal = { reference: string; observedAt: Date } & (
  | { kind: 'available' | 'unavailable'; payableId: string; amountMinor: number }
  | { kind: 'hold'; payableId: string | null; reason: string; reviewAt?: Date }
  | { kind: 'release'; holdRef: string; reason: string }
);

export function scopeArgs({ makerId, marketId, currency }: PayoutScope) {
  return [makerId, marketId, currency];
}

/** This namespace serializes config, evidence, holds and claims without changing order locks. */
export async function lockPayoutScope(tx: Tx, scope: PayoutScope) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('payout:' || $1::uuid::text, 0))", [scope.makerId]);
  const { rows: [market] } = await tx.query<{ timezone: string; enabled: boolean }>(
    `SELECT m.timezone, k.provider_status='enabled' AS enabled
     FROM makers k JOIN markets m ON m.id=k.market_id
     WHERE k.id=$1 AND m.id=$2 AND m.currency::text=$3 FOR SHARE OF k,m`,
    scopeArgs(scope),
  );
  if (!market) throw err.conflict('payout_scope_mismatch');
  return market;
}

/** Internal resolved configuration only. No plan, minimum, transition or first-run default. */
export async function recordPayoutCycle(tx: Tx, scope: PayoutScope, cycle: CycleVersion) {
  const { timezone } = await lockPayoutScope(tx, scope);
  const { cutoffAt } = payoutWindow(timezone, cycle, cycle.anchor);
  if (!Number.isFinite(cycle.effectiveAt.getTime()) || cycle.effectiveAt > cutoffAt) {
    throw err.invalid('payout_transition_after_cutoff');
  }
  const args = [...scopeArgs(scope), cycle.version, cycle.effectiveAt, timezone, cycle.plan, cycle.cadence,
    cycle.anchor, cycle.cutoffDaysBefore, cycle.cutoffTime, cycle.runTime, cycle.minimumMinor];
  const inserted = await tx.query(
    `INSERT INTO payout_cycles(maker_id,market_id,currency,version,effective_at,timezone,plan,cadence,anchor,
       cutoff_days_before,cutoff_time,run_time,minimum_minor)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING`, args,
  );
  if (!inserted.rowCount && !(await tx.query(
    `SELECT 1 FROM payout_cycles WHERE (maker_id,market_id,currency,version,effective_at,timezone,plan,cadence,
       anchor,cutoff_days_before,cutoff_time,run_time,minimum_minor)=($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`, args,
  )).rowCount) throw err.conflict('payout_cycle_conflict');
}

/** Trusted, synthetic provider/Finance observations. Never accept client balance assertions. */
export async function recordPayoutSignal(tx: Tx, scope: PayoutScope, signal: PayoutSignal) {
  await lockPayoutScope(tx, scope);
  const args = scopeArgs(scope);
  if ('amountMinor' in signal && (!Number.isSafeInteger(signal.amountMinor) || signal.amountMinor < 0)) {
    throw err.invalid('payout_invalid_balance');
  }
  const payableId = 'payableId' in signal ? signal.payableId : null;
  const values = [...args, signal.reference, signal.observedAt, signal.kind, payableId,
    'amountMinor' in signal ? signal.amountMinor : null, signal.kind === 'release' ? signal.holdRef : null,
    'reason' in signal ? signal.reason : null, signal.kind === 'hold' ? signal.reviewAt ?? null : null];
  const { rows: [prior] } = await tx.query<{ same: boolean }>(
    `SELECT (maker_id,market_id,currency,observed_at,kind,payable_id,amount_minor,hold_ref,reason,review_at)
       IS NOT DISTINCT FROM ($1,$2,$3,$5,$6,$7,$8,$9,$10,$11) AS same FROM payout_signals WHERE reference=$4`, values,
  );
  if (prior) {
    if (!prior.same) throw err.conflict('payout_signal_conflict');
    return;
  }
  if (payableId !== null && !(await tx.query(
    `SELECT 1 FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id
     WHERE p.maker_id=$1 AND o.market_id=$2 AND p.currency=$3 AND p.id=$4 AND p.created_at<=$5`, [...args, payableId, signal.observedAt],
  )).rowCount) throw err.conflict('payout_payable_scope_mismatch');
  if ('amountMinor' in signal && (await tx.query(
    `SELECT 1 FROM payout_signals WHERE payable_id=$1 AND kind IN ('available','unavailable') AND observed_at >= $2`,
    [payableId, signal.observedAt],
  )).rowCount) throw err.conflict('stale_payout_availability');
  if (signal.kind === 'release' && !(await tx.query(
    `SELECT 1 FROM payout_signals h
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND reference=$4 AND kind='hold' AND observed_at<=$5
       AND NOT EXISTS (SELECT 1 FROM payout_signals r WHERE r.hold_ref=h.reference)`,
    [...args, signal.holdRef, signal.observedAt],
  )).rowCount) throw err.conflict('payout_hold_not_active');
  await tx.query(
    `INSERT INTO payout_signals(maker_id,market_id,currency,reference,observed_at,kind,payable_id,amount_minor,hold_ref,reason,review_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, values,
  );
}
