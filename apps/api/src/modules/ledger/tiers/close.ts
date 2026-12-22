import { z } from 'zod';
import { MAKER_RATE_SCHEDULE_VERSION } from '@sah/domain';
import { isSandboxEnvironment } from '../../../config';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { digest } from '../../../platform/idempotency';
import { enqueueJob, LeaseLost, RetryLater, type JobHandler } from '../../../platform/jobs';
import { appendOutbox } from '../../../platform/outbox';
import { uuid } from '../../orders/validation';
import { keyAt, summarize, weekScope, type WeekKey } from './weeks';

const weekKey = z.strictObject({ makerId: uuid, localStart: z.iso.date() });
const jobInput = weekKey.extend({ eventId: uuid.optional() });
const operation = (key: WeekKey, eventId?: string) => eventId
  ? 'tier.change:' + eventId : 'tier.close:' + key.makerId + ':' + key.localStart;

/** Serialize a maker's local Monday, including a correction made after a move.
 * No order locks. Every calculation reads the committed projection after the wait. */
export async function calculateWeek(tx: Tx, raw: WeekKey, clock: Clock) {
  const key = weekKey.parse(raw);
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-week:' + key.makerId + ':' + key.localStart]);
  const now = clock.now();
  const { prior, members, ...summary } = await summarize(tx, key, now);
  const state = now >= summary.endsAt ? 'closed' : 'provisional';
  // A redelivery or a fresh proof for identical membership is not a new calculation.
  // Retained-product-only differences travel directly to P05-10 via qualification.changed.
  const fingerprint = digest({ state, schedule: MAKER_RATE_SCHEDULE_VERSION, ...summary,
    startsAt: summary.startsAt.toISOString(), endsAt: summary.endsAt.toISOString(),
    members: members.map(({ orderId, source, policyId }) => ({ orderId, source, policyId })) });
  if (prior?.fingerprint === fingerprint) {
    return { ...summary, state, id: prior.id, version: prior.version, watermarkAt: prior.watermarkAt };
  }
  const version = (prior?.version ?? 0) + 1;
  const { rows: [{ id }] } = await tx.query<{ id: string }>(`
    INSERT INTO maker_weeks(maker_id,market_id,currency,local_start,version,timezone,starts_at,ends_at,
      marketplace_count,acquired_count,qualifying_count,state,watermark_at,calculated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
  [key.makerId, summary.marketId, summary.currency, key.localStart, version, summary.timezone, summary.startsAt,
    summary.endsAt, summary.marketplace, summary.acquired, summary.count, state, now, clock.now()]);
  await tx.query(`INSERT INTO week_members(week_id,maker_id,currency,seller_order_id,qualification_event_id,source)
    SELECT $1,$2,$3,m."orderId",m."eventId",m.source FROM jsonb_to_recordset($4)
      AS m("orderId" uuid,"eventId" uuid,source text)`, [id, key.makerId, summary.currency, JSON.stringify(members)]);
  await tx.query(`INSERT INTO week_rates(week_id,maker_id,currency,policy_id,plan,bps)
    SELECT $1,$2,$3,r."policyId",v.plan,v.bps FROM jsonb_to_recordset($4)
      AS r("policyId" uuid,"basicBps" int,"premiumBps" int)
    CROSS JOIN LATERAL (VALUES ('basic',r."basicBps"),('premium',r."premiumBps")) AS v(plan,bps)`,
  [id, key.makerId, summary.currency, JSON.stringify(summary.rates)]);
  const after = { ...summary, state, version, fingerprint, schedule: MAKER_RATE_SCHEDULE_VERSION, previousId: prior?.id };
  await recordAudit(tx, { actorId: null, action: 'tier.week_calculated', subjectType: 'maker_week', subjectId: id,
    marketId: summary.marketId, after, at: now });
  if (state === 'closed') {
    await appendOutbox(tx, { eventType: 'tier.week_closed', aggregateType: 'maker_week', aggregateId: id,
      aggregateVersion: version, marketId: summary.marketId, payload: after, occurredAt: now });
  }
  return { ...summary, id, state, version, watermarkAt: now };
}

// Opt-in only. The shared registry must include the handler before either producer runs.
export async function queueWeekClose(tx: Tx, raw: WeekKey, now: Date) {
  const key = weekKey.parse(raw);
  const { endsAt } = await weekScope(tx, key);
  return enqueueJob(tx, { kind: 'tier.close', operationKey: operation(key), payload: key, now, dueAt: endsAt });
}

async function changeKey(tx: Tx, eventId: string, now: Date) {
  const { rows: [row] } = await tx.query<{ makerId: string; completedAt: Date }>(`
    SELECT q.maker_id AS "makerId",q.completed_at AS "completedAt" FROM outbox e JOIN qualification_events q
      ON q.seller_order_id=e.aggregate_id AND q.id::text=e.payload#>>'{after,id}' AND q.market_id=e.market_id
      AND q.maker_id::text=e.payload->>'makerId' AND q.currency=e.payload->>'currency'
    WHERE e.id=$1 AND e.event_type='qualification.changed' AND e.aggregate_type='qualification'
      AND e.occurred_at<=$2 AND q.recorded_at<=$2 AND q.completed_at<=$2`, [eventId, now]);
  if (!row) throw new RetryLater('missing scoped week change');
  return keyAt(tx, row.makerId, row.completedAt);
}

/** Late and out-of-order events are wake-ups. Never trust deltas as the current count. */
export async function queueWeekChange(tx: Tx, eventId: string, now: Date) {
  const key = await changeKey(tx, uuid.parse(eventId), now);
  return enqueueJob(tx, { kind: 'tier.close', operationKey: operation(key, eventId),
    payload: { ...key, eventId }, now, dueAt: now });
}

export const handleWeekClose: JobHandler = async (job, deps, lease) => {
  if (!isSandboxEnvironment(deps.config.APP_ENV) || deps.config.PAYMENT_PROVIDER !== 'fake'
    || deps.config.RESTORE_FENCE === '1') throw new Error('week close requires an unfenced fake sandbox');
  const { eventId, ...key } = jobInput.parse(job.payload);
  if (job.kind !== 'tier.close' || job.operationKey !== operation(key, eventId)) throw new Error('week job mismatch');
  await lease.withLease(async tx => {
    if (eventId) {
      const actual = await changeKey(tx, eventId, deps.clock.now());
      if (actual.makerId !== key.makerId || actual.localStart !== key.localStart) throw new RetryLater('week scope changed');
    }
    const saved = await calculateWeek(tx, key, deps.clock);
    if (saved.state === 'provisional') {
      if (!eventId) throw new RetryLater('week has not ended');
      await queueWeekClose(tx, key, deps.clock.now());
    }
    const owned = await tx.query(`SELECT 1 FROM jobs WHERE id=$1 AND status='leased' AND lease_token=$2
      AND lease_expires_at>$3 AND operation_key=$4 AND payload=$5::jsonb`,
    [job.id, job.leaseToken, deps.clock.now(), job.operationKey, JSON.stringify(job.payload)]);
    if (!owned.rowCount) throw new LeaseLost();
  });
};
