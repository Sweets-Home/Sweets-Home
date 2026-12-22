import { isSandboxEnvironment } from '../../../config';
import type { Tx, Queryable } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { digest } from '../../../platform/idempotency';
import { LeaseLost, RetryLater, type JobHandler } from '../../../platform/jobs';
import { appendOutbox } from '../../../platform/outbox';
import { classify, lockOrder, lockPair, reconcileMilestone } from './qualification';

const kinds = new Map([
  ['order.confirmed', 'seller_order'], ['order.completed', 'seller_order'], ['order.canceled', 'seller_order'],
  ['refund.settled', 'refund'], ['fulfillment.score_changed', 'fulfillment'], ['case.changed', 'support_case'],
  ['qualification.adjudicated', 'qualification_case'], ['invoice.activated', 'order_invoice'],
]);

// Discover only Plan 05 orders. Legacy and preconfirmation rows have no snapshot. A late
// snapshot makes an old pending event discoverable on the very next scan.
const orderId = `CASE e.aggregate_type WHEN 'refund' THEN b.seller_order_id WHEN 'support_case' THEN c.seller_order_id
        WHEN 'order_invoice' THEN i.seller_order_id WHEN 'fulfillment' THEN f.seller_order_id
        ELSE e.aggregate_id END`;
const sources = `FROM outbox e
    LEFT JOIN refunds r ON e.aggregate_type='refund' AND r.id=e.aggregate_id AND r.status='settled'
    LEFT JOIN refund_reservations b ON b.id=r.reservation_id AND b.settled_at>=r.settled_at
    LEFT JOIN support_case_events ce ON e.aggregate_type='support_case' AND ce.case_id=e.aggregate_id AND ce.version=e.aggregate_version
    LEFT JOIN support_cases c ON c.id=ce.case_id
    LEFT JOIN order_invoices i ON e.aggregate_type='order_invoice' AND i.id=e.aggregate_id AND i.version=e.aggregate_version
    LEFT JOIN fulfillment_decisions f ON e.aggregate_type='fulfillment' AND f.seller_order_id=e.aggregate_id AND f.version=e.aggregate_version`;

// Opt-in relay for a registered worker only. Never advance another outbox consumer's cursor.
// Anti-join durable job identities instead of a timestamp watermark: producers can commit out of order.
export async function enqueueQualifications(db: Queryable, now: Date, limit = 100) {
  const result = await db.query(`
    INSERT INTO jobs(kind,operation_key,payload,status,due_at,max_attempts,created_at,updated_at)
    SELECT 'tier.qualify','tier.qualify:'||e.id,jsonb_build_object('eventId',e.id),'ready',$1,8,$1,$1
    ${sources}
    JOIN commission_snapshots s ON s.seller_order_id=${orderId}
    WHERE e.event_type=ANY($2) AND e.occurred_at<=$1
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.operation_key='tier.qualify:'||e.id)
    ORDER BY e.occurred_at,e.id LIMIT $3 ON CONFLICT (operation_key) DO NOTHING`,
  [now, [...kinds.keys()], limit]);
  return result.rowCount;
}

async function source(tx: Tx, key: string) {
  const { rows: [event] } = await tx.query(`
    SELECT e.id,e.event_type AS kind,e.aggregate_type AS entity,e.aggregate_id AS subject,
      e.aggregate_version AS version,e.market_id AS market,e.payload,e.occurred_at AS at,
      EXTRACT(epoch FROM e.occurred_at) AS instant,
      ${orderId} AS "orderId"
    ${sources}
    WHERE e.id=$1 FOR SHARE OF e`, [key]);
  if (!event || !event.orderId || kinds.get(event.kind) !== event.entity || event.version < 1) {
    throw new RetryLater('missing qualification source');
  }
  return event;
}

type Order = Awaited<ReturnType<typeof lockOrder>>;
type Result = Awaited<ReturnType<typeof classify>>;

async function appendEvent(tx: Tx, order: Order, result: Result, now: Date,
  source: { id: string; at: Date; version: number }, hash: string, proof = false) {
  const { rows: [row] } = await tx.query(`
    INSERT INTO qualification_events(producer,producer_event_id,payload_digest,source_revision,
      seller_order_id,maker_id,market_id,currency,counts,retained_product_minor,reason,completed_at,occurred_at,recorded_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (producer,producer_event_id) DO NOTHING RETURNING id`,
  [proof ? 'verified_completion' : 'outbox', source.id, hash, source.version, order.id, order.makerId,
    order.marketId, order.currency, proof || result.counts, proof ? result.originalProductMinor : result.retainedProductMinor,
    proof ? 'paid_handoff' : result.reason, result.completedAt, source.at, now]);
  return row?.id as string | undefined;
}

async function recordCompletion(tx: Tx, order: Order, result: Result, now: Date) {
  if (!result.anchorEligible || !result.completedAt || result.source !== 'acquired') return;
  const evidence = { sellerOrderId: order.id, at: result.completedAt.toISOString(), basis: result.originalProductMinor };
  const hash = digest(evidence);
  const id = await appendEvent(tx, order, result, now, { id: order.id, version: order.version, at: result.completedAt }, hash, true);
  if (!id) {
    const prior = await tx.query(`SELECT 1 FROM qualification_events
      WHERE producer='verified_completion' AND producer_event_id=$1 AND payload_digest=$2`, [order.id, hash]);
    if (!prior.rowCount) throw new RetryLater('completion evidence conflict');
    return;
  }
  await recordAudit(tx, { action: 'qualification.verified', actorId: null, subjectType: 'qualification_event',
    subjectId: id, marketId: order.marketId, after: { ...evidence, timezone: result.timezone }, at: now });
}

/** Transaction entry for the worker and an authorized rebuild. Only the outbox ID crosses the boundary. */
export async function projectQualification(tx: Tx, clock: Clock, key: string) {
  const event = await source(tx, key);
  const hash = digest({ ...event, at: event.at.toISOString() });
  const order = await lockOrder(tx, event.orderId);
  const { rows: [seen] } = await tx.query(`SELECT payload_digest FROM qualification_events
    WHERE producer='outbox' AND producer_event_id=$1`, [event.id]);
  if (seen) {
    if (seen.payload_digest !== hash) throw new Error('qualification event conflict');
    return;
  }
  if (event.market !== order.marketId || (event.payload.orderId && event.payload.orderId !== order.id)
    || (event.payload.makerId && event.payload.makerId !== order.makerId)) throw new Error('qualification source scope conflict');
  if (event.entity === 'seller_order' && event.version > order.version) throw new RetryLater('order version gap');
  const pair = await lockPair(tx, order);
  const now = clock.now();
  if (event.at > now) throw new RetryLater('future qualification event');
  const result = await classify(tx, order, now);
  const { rows: [before] } = await tx.query(`SELECT q.id,q.counts,q.retained_product_minor AS "retainedProductMinor"
    FROM qualification_current c JOIN qualification_events q ON q.id=c.event_id WHERE c.seller_order_id=$1`, [order.id]);
  const id = await appendEvent(tx, order, result, now, event, hash);
  if (!id) throw new Error('qualification event conflict');
  await recordCompletion(tx, order, result, now);
  await tx.query(`INSERT INTO qualification_current(seller_order_id,event_id,counts,updated_at)
    VALUES($1,$2,$3,$4) ON CONFLICT (seller_order_id) DO UPDATE SET event_id=$2,counts=$3,updated_at=$4`,
  [order.id, id, result.counts, now]);
  if (pair) await reconcileMilestone(tx, pair, result.decisionRef ?? event.id, now);
  const delta = Number(result.counts) - Number(before?.counts ?? false);
  const after = { id, counts: result.counts, retainedProductMinor: result.retainedProductMinor };
  await recordAudit(tx, { actorId: null, action: 'qualification.projected', subjectType: 'qualification_event',
    subjectId: id, marketId: order.marketId, before, after: { ...result, orderId: order.id, sourceEventId: event.id },
    reason: result.reason, at: now });
  if (delta || (before && result.retainedProductMinor !== before.retainedProductMinor && result.completedAt)) {
    const { rows: [next] } = await tx.query(`SELECT COALESCE(MAX(aggregate_version),0)+1 AS version FROM outbox
      WHERE aggregate_type='qualification' AND aggregate_id=$1`, [order.id]);
    await appendOutbox(tx, { eventType: 'qualification.changed', aggregateType: 'qualification', aggregateId: order.id,
      aggregateVersion: next.version, marketId: order.marketId, occurredAt: now,
      payload: { delta, before: before ?? null, after, completedAt: result.completedAt?.toISOString(),
        makerId: order.makerId, currency: order.currency, source: result.source, reason: result.reason } });
  }
}

export const handleQualification: JobHandler = async (job, deps, lease) => {
  if (!isSandboxEnvironment(deps.config.APP_ENV) || deps.config.PAYMENT_PROVIDER !== 'fake'
    || deps.config.RESTORE_FENCE === '1') throw new Error('qualification requires an unfenced fake sandbox');
  const { eventId } = job.payload;
  if (job.kind !== 'tier.qualify' || typeof eventId !== 'string' || job.operationKey !== 'tier.qualify:' + eventId) {
    throw new Error('qualification job identity mismatch');
  }
  await lease.withLease(async tx => {
    await projectQualification(tx, deps.clock, eventId);
    // A wait on an order or pair can outlast the lease. Roll back all local writes in that case.
    const owned = await tx.query(`SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND status='leased'
      AND lease_expires_at>$3 AND operation_key=$4 AND payload->>'eventId'=$5`,
    [job.id, job.leaseToken, deps.clock.now(), job.operationKey, eventId]);
    if (!owned.rowCount) throw new LeaseLost();
  });
};
