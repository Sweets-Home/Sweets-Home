import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { enqueueJob, LeaseLost, RetryLater, type Job, type JobHandler } from '../../../platform/jobs';
import { hexDigest, uuid } from '../../orders/validation';
import { calculateBadge, day, trustState, type Scope } from './badge';

const scopeSchema = z.strictObject({ makerId: uuid, marketId: uuid });
const request = scopeSchema.extend({
  source: hexDigest, inputVersion: z.int().positive(), dailyBoundary: z.iso.datetime().optional(),
});

function needsRefresh(state: Awaited<ReturnType<typeof trustState>>, now: Date, boundary?: Date) {
  if (!state.policy || (state.prior && state.prior.asOf > now)) return false;
  // An event between sweeps must not push tomorrow's scheduled refresh back
  // by a whole day. Replaying the sweep after publication still does nothing.
  return !state.fresh || !!(boundary && boundary <= now && state.prior && state.prior.asOf < boundary);
}

// This is a wake-up, never an instruction to add points. Reconcile authoritative
// order/review history even if events arrive out of sequence or more than once.
export async function queueTrustEvent(tx: Tx, eventId: string, now: Date) {
  const { rows: [scope] } = await tx.query<Scope>(`
    SELECT o.maker_id AS "makerId",o.market_id AS "marketId" FROM outbox e
    JOIN seller_orders o ON o.id=e.aggregate_id AND o.market_id=e.market_id
    WHERE e.id=$1 AND e.occurred_at<=$2 AND (
      (e.event_type='order.completed' AND e.aggregate_type='seller_order' AND o.status='completed') OR
      (e.event_type='fulfillment.score_changed' AND e.aggregate_type='fulfillment' AND EXISTS (
        SELECT 1 FROM fulfillment_decisions d WHERE d.seller_order_id=o.id AND d.version=e.aggregate_version)))
    UNION ALL
    SELECT r.maker_id,r.market_id FROM outbox e JOIN verified_reviews r ON r.id=e.aggregate_id AND r.market_id=e.market_id
    WHERE e.id=$1 AND e.occurred_at<=$2 AND e.event_type='review.rating_changed' AND e.aggregate_type='review'
      AND e.aggregate_version BETWEEN 1 AND r.version`, [eventId, now]);
  return scope ? queueTrustRefresh(tx, scope, now) : false;
}

class RefreshConflict extends Error {
  constructor(readonly jobId: string, readonly inputVersion: number) {
    super('Store refresh requires reconciliation');
  }
}

// Also invoked on a store/restriction change. Never enqueue from a reader.
export async function queueTrustRefresh(tx: Tx, rawScope: Scope, now: Date, dailyBoundary?: Date) {
  // The scope contributes to the digest. Extra fields or UUID casing must
  // never give the same store revision a second operation key.
  const scope = scopeSchema.parse(rawScope);
  let state = await trustState(tx, scope, now);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!needsRefresh(state, now, dailyBoundary)) return false;
    const inputVersion = (state.prior?.inputVersion ?? 0) + 1;
    const operationKey = ['trust.refresh', scope.makerId, scope.marketId, inputVersion, state.source].join(':');
    const inserted = await enqueueJob(tx, {
      kind: 'trust.refresh', operationKey, now, dueAt: now,
      payload: { ...scope, inputVersion, source: state.source, dailyBoundary: dailyBoundary?.toISOString() },
    });
    if (inserted) return true;

    // Do not lock jobs after makers. A worker may already hold the job lock
    // and be waiting on the maker. Expired leases remain reclaimable.
    const { rows: [job] } = await tx.query<{ id: string; payload: unknown; pending: boolean }>(`
      SELECT id,payload,kind='trust.refresh' AND isfinite(due_at) AND (
        (status='ready' AND attempts>=0 AND attempts<max_attempts AND lease_token IS NULL AND lease_expires_at IS NULL)
        OR (status='leased' AND attempts>0 AND lease_token IS NOT NULL AND isfinite(lease_expires_at))
      ) AS pending FROM jobs WHERE operation_key=$1`, [operationKey]);
    if (!job) throw new RetryLater('Refresh receipt unavailable');
    const saved = request.safeParse(job.payload);
    if (job.pending && saved.success) {
      const payload = saved.data;
      const boundary = payload.dailyBoundary ? new Date(payload.dailyBoundary) : undefined;
      if (payload.makerId === scope.makerId && payload.marketId === scope.marketId &&
          payload.inputVersion === inputVersion && payload.source === state.source &&
          needsRefresh(state, now, boundary)) return false;
    }

    // A concurrent worker may have published between the state read and
    // the conflict. Only a genuinely new revision can need a different key.
    const current = await trustState(tx, scope, now);
    if (!needsRefresh(current, now, dailyBoundary)) return false;
    if (current.source === state.source && current.prior?.inputVersion === state.prior?.inputVersion) {
      throw new RefreshConflict(job.id, inputVersion);
    }
    state = current;
  }
  throw new RetryLater('Trust revision changed during delivery');
}

async function recordConflict(tx: Tx, scope: Scope, conflict: RefreshConflict, now: Date) {
  // Overlapping daily and policy sweeps may visit the same failed job.
  // Keep a single service record, without the payload or worker error.
  const action = 'trust.refresh_reconciliation_required';
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [action + ':' + conflict.jobId]);
  const seen = await tx.query(`SELECT 1 FROM audit_events WHERE subject_type='job'
    AND subject_id=$1 AND action=$2 AND actor_kind='service' LIMIT 1`, [conflict.jobId, action]);
  if (!seen.rowCount) await recordAudit(tx, {
    actorId: null, action, subjectType: 'job', subjectId: conflict.jobId, marketId: scope.marketId,
    after: { makerId: scope.makerId, inputVersion: conflict.inputVersion }, at: now,
  });
}

// Schedule once on activation and on each new policy's valid-from boundary.
// Only the daily chain recurs. A policy wake-up cannot create a second chain.
export function scheduleTrustSweep(tx: Tx, now: Date, dueAt: Date, daily = true) {
  return enqueueJob(tx, { kind: 'trust.sweep', operationKey: 'trust.sweep:' + (daily ? 'day:' : 'policy:') + dueAt.toISOString(),
    payload: { daily }, dueAt, now });
}

async function assertCurrent(tx: Tx, job: Job, now: Date) {
  // withLease owns the locked job row. Recheck elapsed time after other waits.
  const { rowCount } = await tx.query(`SELECT 1 FROM jobs WHERE id=$1 AND status='leased'
    AND lease_token=$2 AND lease_expires_at>$3`, [job.id, job.leaseToken, now]);
  if (!rowCount) throw new LeaseLost();
}

export const handleTrustRefresh: JobHandler = async (job, deps, lease) => {
  const { source, inputVersion, dailyBoundary, ...scope } = request.parse(job.payload);
  const boundary = dailyBoundary ? new Date(dailyBoundary) : undefined;
  await lease.withLease(async tx => {
    const locked = await tx.query('SELECT id FROM makers WHERE id=$1 AND market_id=$2 FOR UPDATE', [scope.makerId, scope.marketId]);
    const now = deps.clock.now();
    await assertCurrent(tx, job, now);
    if (!locked.rowCount) return;
    const state = await trustState(tx, scope, now);
    const { prior, policy } = state;
    if (!policy || !needsRefresh(state, now, boundary)) return;
    if (state.source !== source || inputVersion !== (prior?.inputVersion ?? 0) + 1) {
      await queueTrustRefresh(tx, scope, now, boundary);
      await assertCurrent(tx, job, deps.clock.now());
      return;
    }
    const result = await calculateBadge(tx, scope, now, policy, state.blocked);
    const computed = deps.clock.now();
    const check = await trustState(tx, scope, computed);
    if (check.source !== source || (result.nextExpiryAt && computed >= result.nextExpiryAt)) {
      await assertCurrent(tx, job, computed);
      if (check.source === source) throw new Error('trust window expired during refresh');
      await queueTrustRefresh(tx, scope, computed, boundary);
      await assertCurrent(tx, job, deps.clock.now());
      return;
    }
    const { rows: [saved] } = await tx.query<{ id: string }>(`INSERT INTO trust_snapshots(
      maker_id,market_id,policy_id,input_version,window_starts_at,as_of,eligible_orders,point_units,
      verified_reviews,star_sum,restricted,restriction_ref,recommended,reasons,computed_at,next_expiry_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [scope.makerId, scope.marketId, policy.id, inputVersion, result.windowStartsAt, now, result.eligibleOrders,
      result.pointUnits, result.verifiedReviews, result.ratingSum, state.restricted, state.restrictionRef, result.recommended,
      result.reasons, computed, result.nextExpiryAt]);
    await recordAudit(tx, { actorId: null, action: 'trust.refreshed', subjectType: 'trust_snapshot', subjectId: saved.id,
      marketId: scope.marketId, at: computed, after: { source, inputVersion, policyVersion: policy.version,
        makerId: scope.makerId, recommended: result.recommended, reasons: result.reasons } });
    if (result.nextExpiryAt && +result.nextExpiryAt < +now + day) {
      await enqueueJob(tx, { kind: 'trust.refresh', operationKey: 'trust.expiry:' + saved.id,
        payload: { ...scope, source, inputVersion: inputVersion + 1 }, dueAt: result.nextExpiryAt, now: computed });
    }
    await assertCurrent(tx, job, deps.clock.now());
  });
};

export const handleTrustSweep: JobHandler = async (job, deps, lease) => {
  const { daily } = z.strictObject({ daily: z.boolean() }).parse(job.payload);
  // Stable keyset pages keep each lease transaction short. A retry skips fresh
  // projections or hits the same operation key for still-pending revisions.
  let after: string | null = null;
  for (;;) {
    const page: Scope[] = await lease.withLease(async tx => {
      const { rows } = await tx.query<Scope>(`SELECT id AS "makerId",market_id AS "marketId" FROM makers
        WHERE $1::uuid IS NULL OR id>$1 ORDER BY id LIMIT 25`, [after]);
      const now = deps.clock.now();
      for (const scope of rows) {
        try {
          await queueTrustRefresh(tx, scope, now, daily ? job.dueAt : undefined);
        } catch (error) {
          if (!(error instanceof RefreshConflict)) throw error;
          await recordConflict(tx, scope, error, now);
        }
      }
      if (daily && rows.length < 25) {
        const elapsed = Math.floor((+now - +job.dueAt) / day);
        await scheduleTrustSweep(tx, now, new Date(+job.dueAt + (elapsed + 1) * day));
      }
      await assertCurrent(tx, job, deps.clock.now());
      return rows;
    });
    if (page.length < 25) break;
    after = page[page.length - 1].makerId;
  }
};

// Register these together before enabling any producer or initial sweep.
export const trustHandlers = { 'trust.refresh': handleTrustRefresh, 'trust.sweep': handleTrustSweep };
