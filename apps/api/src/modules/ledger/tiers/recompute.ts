import { allocateLargestRemainder, applyBps, type MakerPlan } from '@sah/domain';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { RetryLater } from '../../../platform/jobs';
import { uuid } from '../../orders/validation';
import { ACCOUNTS, safeMinor } from '../journals';
import { beneficiaries, type WeekEvidence } from './beneficiaries';
import { allocate } from './benefits';
import { calculateWeek } from './close';
import { classify, lockOrder } from './qualification';
import type { WeekKey } from './weeks';

const keySchema = z.strictObject({ makerId: uuid, localStart: z.iso.date() });
type Application = Awaited<ReturnType<typeof allocate>>['applications'][number];

interface Closed {
  id: string; count: number; version: number; currency: string; start: Date; end: Date;
}

async function closed(tx: Tx, key: WeekKey, now: Date) {
  const { rows: [week] } = await tx.query<Closed>(`
    SELECT id,qualifying_count AS count,version,currency,starts_at AS start,ends_at AS "end"
    FROM maker_weeks WHERE maker_id=$1 AND local_start=$2 AND state='closed'
      AND calculated_at<=$3 AND ends_at<=$3 ORDER BY version DESC LIMIT 1`, [key.makerId, key.localStart, now]);
  return week as Closed | undefined;
}

// Events identify immutable input, never the amounts or membership to use now.
async function trigger(tx: Tx, key: WeekKey, week: Closed, eventId: string, now: Date) {
  const { rows: [event] } = await tx.query<{ version: number; basisOnly: boolean }>(`
    SELECT e.aggregate_version AS version, e.event_type='qualification.changed' AND e.payload->>'delta'='0' AS "basisOnly"
    FROM outbox e WHERE e.id=$1 AND e.occurred_at<=$2 AND e.aggregate_version>0 AND (
      (e.event_type='tier.week_closed' AND e.aggregate_type='maker_week' AND EXISTS (
        SELECT 1 FROM maker_weeks w JOIN audit_events a ON a.subject_id=w.id AND a.subject_type='maker_week'
          AND a.action='tier.week_calculated' AND a.actor_kind='service' AND a.after=e.payload AND a.market_id=w.market_id
        WHERE w.id=e.aggregate_id AND w.version=e.aggregate_version AND w.market_id=e.market_id AND w.state='closed'
          AND w.calculated_at<=$2 AND w.maker_id=$3 AND w.local_start=$4 AND w.currency=$5))
      OR (e.event_type='qualification.changed' AND e.aggregate_type='qualification' AND EXISTS (
        SELECT 1 FROM qualification_events q JOIN audit_events a ON a.subject_id=q.id AND a.subject_type='qualification_event'
          AND a.action='qualification.projected' AND a.actor_kind='service' AND a.market_id=q.market_id
        WHERE q.id::text=e.payload#>>'{after,id}' AND q.seller_order_id=e.aggregate_id AND q.market_id=e.market_id
          AND q.recorded_at=e.occurred_at AND q.recorded_at<=$2 AND q.maker_id=$3 AND q.currency=$5
          AND (q.counts::int-CASE WHEN a.before->>'counts'='true' THEN 1 ELSE 0 END)::text=e.payload->>'delta'
          AND q.maker_id::text=e.payload->>'makerId' AND q.currency=e.payload->>'currency'
          AND q.counts::text=e.payload#>>'{after,counts}' AND q.retained_product_minor::text=e.payload#>>'{after,retainedProductMinor}'
          AND q.completed_at>=$6 AND q.completed_at<$7))
    ) FOR SHARE`, [eventId, now, key.makerId, key.localStart, week.currency, week.start, week.end]);
  if (!event) throw new RetryLater('missing scoped tier trigger');
  return event;
}

// Replay identity survives subsequent closes, including partial returns which keep a week ID.
async function receipt(tx: Tx, key: WeekKey, eventId: string) {
  const { rows: [row] } = await tx.query<{ id: string; count: number; plan: MakerPlan | null }>(`
    SELECT r.id,w.qualifying_count AS count,a.after->>'plan' AS plan
    FROM tier_recalculations r JOIN maker_weeks w ON w.id=r.qualifying_week_id
    LEFT JOIN audit_events a ON a.subject_id=r.id AND a.subject_type='tier_recalculation' AND a.action='tier.recalculated'
    WHERE w.maker_id=$1 AND w.local_start=$2 AND r.trigger_event=$3`, [key.makerId, key.localStart, eventId]);
  if (row) return { recalculationId: row.id, replay: true, plan: row.plan, beforeCount: row.count, afterCount: row.count,
    retainedMarketplaceMinor: 0, deltaCommissionMinor: 0, makerDeltaMinor: 0 };
}

// Only the immutable capture and executed product obligations explain non-tier commission.
// A missing-item obligation is booked before settlement. Never combine that early ledger
// change with a still-unreduced projection, even when processing a different event.
async function ledger(tx: Tx, orderId: string, currency: string, now: Date) {
  const { rows } = await tx.query<{ id: string; amount: string; verified: boolean; kind: string }>(`
    WITH expected AS (
      SELECT 'capture:'||p.id AS ref,'capture' AS kind,-s.commission_minor AS amount,
        p.status='succeeded' AND p.resolved_at<=$3 AND p.currency=$2 AND p.provider_object_id=j.provider_ref AS valid
      FROM commission_snapshots s JOIN payment_attempts p ON p.seller_order_id=s.seller_order_id
      JOIN journals j ON j.economic_event_key='capture:'||p.id
      WHERE s.seller_order_id=$1 AND s.currency=$2 AND s.source='marketplace'
        AND NOT EXISTS (SELECT 1 FROM revision_settlement_links l WHERE l.payment_attempt_id=p.id)
      UNION ALL
      SELECT m.remedy_key,'missing_item_refund',COALESCE(m.commission_minor,i.commission_minor),
        b.amount_minor=m.amount_minor AND b.currency=$2 AND b.settled_at<=$3 AND r.id IS NOT NULL AND j.id IS NOT NULL
      FROM owed_remedies m JOIN item_snapshots i ON i.id=m.line_id AND i.seller_order_id=$1
      LEFT JOIN refund_reservations b ON b.id=m.reservation_id AND b.seller_order_id=$1 AND b.remedy_key=m.remedy_key
      LEFT JOIN refunds r ON r.reservation_id=b.id AND r.status='settled' AND r.settled_at<=b.settled_at
      LEFT JOIN journals j ON j.economic_event_key='refund:'||b.id AND j.kind='refund_settled'
        AND j.seller_order_id=$1 AND j.currency=$2 AND j.provider_ref=r.provider_object_id AND j.posted_at<=$3
      WHERE m.seller_order_id=$1
    ), actual AS (
      SELECT j.id,j.economic_event_key AS ref,j.kind,coalesce(sum(p.amount_minor),0) AS amount,
        j.posted_at<=$3 AND j.currency=$2 AND bool_and(p.owner_id IS NULL) AS valid
      FROM journals j LEFT JOIN postings p ON p.journal_id=j.id AND p.account=$4
      WHERE j.seller_order_id=$1 AND (p.account IS NOT NULL OR j.kind IN ('capture','missing_item_refund'))
        AND NOT EXISTS (SELECT 1 FROM correction_postings posted JOIN correction_lines l ON l.id=posted.correction_line_id
          WHERE posted.journal_id=j.id AND l.seller_order_id=$1 AND l.currency=$2)
      GROUP BY j.id
    ) SELECT a.id,a.kind,a.amount::text,e.valid AND a.valid AND e.amount=a.amount AS verified
      FROM actual a FULL JOIN expected e ON a.ref=e.ref AND a.kind=e.kind ORDER BY a.id`,
  [orderId, currency, now, ACCOUNTS.commissionRevenue]);
  if (rows.filter(r => r.kind === 'capture').length !== 1 || rows.some(r => !r.verified)) {
    throw new RetryLater('unsettled remedy or commission ledger mismatch');
  }
  return { recognized: safeMinor(rows.reduce((sum, row) => sum - BigInt(row.amount), 0n)), journalIds: rows.map(r => r.id) };
}

// Repeat the order rounding and largest remainder calculation independently in PostgreSQL.
// As at confirmation, the immutable listing ID breaks ties. Keep item IDs in the evidence.
async function cents(tx: Tx, app: Application) {
  const { rows } = await tx.query<{
    id: string; line: string; weight: number; basis: number; target: number; allocated: number;
  }>(`
    WITH weights AS (
      SELECT i.listing_id AS id,i.id AS line,l.basis_minor-coalesce(sum(
        CASE WHEN m.id IS NOT NULL THEN coalesce(m.product_minor,i.net_minor) END),0)::int AS weight
      FROM benefit_applications a JOIN commission_snapshot_lines l ON l.snapshot_id=a.snapshot_id
      JOIN item_snapshots i ON i.id=l.line_id AND i.seller_order_id=a.seller_order_id
      LEFT JOIN owed_remedies m ON m.line_id=i.id AND m.seller_order_id=i.seller_order_id
      WHERE a.id=$1 GROUP BY i.id,l.basis_minor
    ), totals AS (
      SELECT *,sum(weight) OVER () AS basis,(sum(weight) OVER ()*$2::int+5000)/10000 AS target FROM weights
    ), portions AS (
      SELECT *,coalesce(weight*target/nullif(basis,0),0) AS units,
        row_number() OVER (ORDER BY (weight*target%nullif(basis,0)) DESC,id) AS rank FROM totals
    ) SELECT *,units+(rank<=target-sum(units) OVER ())::int AS allocated FROM portions ORDER BY id`,
  [app.applicationId, app.bps]);
  const target = applyBps(app.retainedBasisMinor, app.bps);
  if (!rows.length || rows.some(r => r.weight < 0 || r.basis !== app.retainedBasisMinor || r.target !== target)) {
    throw new RetryLater('unverified retained product or target commission');
  }
  const shares = allocateLargestRemainder(target, rows);
  const allocations = rows.map(r => {
    if (shares.get(r.id) !== r.allocated) throw new RetryLater('tier allocation mismatch');
    return { lineId: r.line, retainedMinor: r.weight, targetMinor: r.allocated };
  });
  return { target, allocations };
}

type Batch = { id: string; makerId: string; currency: string; now: Date };

async function planLine(tx: Tx, batch: Batch, app: Application) {
  const { rows: [prior] } = await tx.query<{
    id: string; version: number; bps: number; total: number; timely: boolean; candidates: unknown;
  }>(`SELECT a.id,a.version,a.applied_bps AS bps,a.candidates,sum(l.commission_delta_minor) OVER () AS total,
      bool_and(l.created_at<=$2 AND (p.journal_id IS NULL OR (p.posted_at<=$2 AND j.posted_at<=$2
        AND j.currency=l.currency AND j.seller_order_id IS NOT DISTINCT FROM l.seller_order_id))) OVER () AS timely
    FROM correction_lines l JOIN benefit_applications a ON a.id=l.replacement_application_id
    LEFT JOIN correction_postings p ON p.correction_line_id=l.id LEFT JOIN journals j ON j.id=p.journal_id
    WHERE l.seller_order_id=$1 ORDER BY a.version DESC LIMIT 1`, [app.orderId, batch.now]);
  if (!app.applicationId || !app.version || (prior && (!prior.timely || prior.version > app.version))) {
    throw new RetryLater('stale tier correction history');
  }
  if (!app.source && !prior) return;
  // An amendment may preserve the exact captured line set and totals. A changed
  // product breakdown needs its own settlement-to-line mapping before we can price it.
  const amended = await tx.query(`SELECT 1 FROM order_agreements g
    JOIN order_invoices i ON i.seller_order_id=g.seller_order_id AND i.version=g.active_invoice_version
    JOIN order_invoices original ON original.id=i.original_invoice_id
    WHERE g.seller_order_id=$1 AND i.version>1 AND (i.delta_minor<>0 OR i.lines='[]' OR i.lines<>original.lines
      OR (i.net_product_minor,i.service_fee_minor,i.delivery_minor,i.tax_minor,i.total_minor)
      <> (original.net_product_minor,original.service_fee_minor,original.delivery_minor,original.tax_minor,original.total_minor))`,
  [app.orderId]);
  if (amended.rowCount) throw new RetryLater('amended beneficiary needs verified invoice line allocations');
  const { recognized, journalIds } = await ledger(tx, app.orderId, batch.currency, batch.now);
  const { target, allocations } = await cents(tx, app);
  const previous = prior?.total ?? 0;
  const delta = target - recognized - previous;
  if (prior?.id === app.applicationId) {
    if (delta) throw new RetryLater('ledger changed without replacement application');
    return;
  }
  const { rows: [sale] } = await tx.query<{ original: number; market: string; event: string; reason: string }>(`
    SELECT a.original_bps AS original,q.market_id AS market,q.id AS event,q.reason
    FROM benefit_applications a JOIN qualification_current c ON c.seller_order_id=a.seller_order_id
    JOIN qualification_events q ON q.id=c.event_id WHERE a.id=$1`, [app.applicationId]);
  const reason = !prior ? 'initial_benefit' : !app.source ? 'beneficiary_ineligible' : 'historical_recalculation';
  const { rows: [line] } = await tx.query<{ id: string }>(`
    INSERT INTO correction_lines(recalculation_id,seller_order_id,maker_id,currency,original_application_id,
      replacement_application_id,retained_basis_minor,previous_bps,target_bps,recognized_commission_minor,
      prior_adjustment_minor,target_commission_minor,commission_delta_minor,maker_delta_minor,reason,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
  [batch.id, app.orderId, batch.makerId, batch.currency, prior?.id ?? null, app.applicationId, app.retainedBasisMinor,
    prior?.bps ?? sale.original, app.bps, recognized, previous, target, delta, -delta, reason, batch.now]);
  await recordAudit(tx, { actorId: null, action: 'tier.correction_planned', subjectType: 'correction_line',
    subjectId: line.id, marketId: sale.market, reason, at: batch.now,
    after: { recalculationId: batch.id, orderId: app.orderId, qualificationEventId: sale.event, qualificationReason: sale.reason,
      originalApplicationId: prior?.id ?? null, replacementApplicationId: app.applicationId, previousRules: prior?.candidates,
      replacementRules: app.candidates, journalIds, recognized, previous, target, delta, allocations } });
  return { delta, retained: app.retainedBasisMinor };
}

// Refuse stale projections even if their week fingerprint is still current. A settled
// refund, dispute resolution or other correction can precede delivery of its outbox job.
async function verifyOrders(tx: Tx, week: WeekEvidence, locked: Set<string>, now: Date) {
  for (const sale of week.orders) {
    if (!locked.has(sale.orderId)) throw new RetryLater('concurrent tier completion');
    const facts = await classify(tx, await lockOrder(tx, sale.orderId), now);
    if (facts.counts !== sale.counts || facts.retainedProductMinor !== sale.retainedBasisMinor
      || facts.source !== sale.source || facts.reason !== sale.reason) {
      throw new RetryLater('stale tier qualification projection');
    }
  }
}

/** Internal entry point for a trusted transaction. No journal, payout or posting request writes. */
export async function reprice(tx: Tx, raw: WeekKey, triggerEventId: string, clock: Clock) {
  const key = keySchema.parse(raw);
  const eventId = uuid.parse(triggerEventId);
  await tx.query('SAVEPOINT tier_recompute');
  try {
    return await calculate(tx, key, eventId, clock);
  } catch (error) {
    // A worker can catch a retryable hold and persist its own status in the outer transaction.
    await tx.query('ROLLBACK TO SAVEPOINT tier_recompute');
    throw error;
  } finally {
    await tx.query('RELEASE SAVEPOINT tier_recompute');
  }
}

async function calculate(tx: Tx, key: WeekKey, eventId: string, clock: Clock) {
  const { makerId } = key;
  const { rows: [dates] } = await tx.query<{ prior: string; next: string }>(
    'SELECT ($1::date-7)::text AS prior,($1::date+7)::text AS next', [key.localStart]);
  const nextKey = { makerId, localStart: dates.next };
  // allocate(W) also needs W-1. Always take the shared week locks in ascending
  // calendar order, including when two adjacent corrections arrive together.
  for (const label of [dates.prior, key.localStart, dates.next]) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-week:' + makerId + ':' + label]);
  }
  const replay = await receipt(tx, key, eventId);
  if (replay) return replay;
  const old = await closed(tx, key, clock.now());
  if (!old) throw new RetryLater('closed tier week required');
  const input = await trigger(tx, key, old, eventId, clock.now());
  const priorWeek = await closed(tx, { makerId, localStart: dates.prior }, clock.now());
  const next = await closed(tx, nextKey, clock.now());
  // P05-07 takes order locks before updating qualification_current. Follow that
  // order, then stabilize the same three historical inputs as P05-09.
  const { rows } = await tx.query<{ id: string }>(`
    SELECT o.id FROM seller_orders o JOIN commission_snapshots s ON s.seller_order_id=o.id
    WHERE s.maker_id=$1 AND o.completed_at>=$2 AND o.completed_at<$3 ORDER BY o.id FOR UPDATE OF o`,
  [makerId, priorWeek?.start ?? old.start, next?.end ?? old.end]);
  const locked = new Set(rows.map(r => r.id));
  await tx.query('LOCK TABLE entitlement_facts, order_agreements, qualification_current IN SHARE MODE');
  const now = clock.now();
  const week = await calculateWeek(tx, key, clock);
  if (week.state !== 'closed' || week.currency !== old.currency) throw new RetryLater('tier week scope changed');
  const { current, carry } = await beneficiaries(tx, key, clock, false);
  await verifyOrders(tx, current, locked, now);
  const plan = current.facts?.plan ?? null;
  const applications = [];
  if (current.orders.some(o => o.source === 'marketplace')) {
    if (carry?.facts?.plan === 'basic') await verifyOrders(tx, carry, locked, now);
    applications.push(...(await allocate(tx, key, clock)).applications);
  }
  const { rows: [previous] } = await tx.query<{ id: string; count: number }>(`
    SELECT w.id,w.qualifying_count AS count FROM maker_weeks w JOIN tier_recalculations r ON r.qualifying_week_id=w.id
    WHERE w.maker_id=$1 AND w.local_start=$2 ORDER BY w.version DESC LIMIT 1`, [makerId, key.localStart]);
  // A partial refund normally only reprices its own beneficiary week. A delayed
  // count change, however, can already have invalidated a linked Basic carry.
  const linked = next && (await tx.query<{ id: string }>(`
      SELECT DISTINCT a.candidates->0->>'qualifyingWeekId' AS id
      FROM benefit_applications a JOIN seller_orders o ON o.id=a.seller_order_id
      WHERE a.maker_id=$1 AND o.completed_at>=$2 AND o.completed_at<$3
        AND a.candidates->0->>'qualifyingWeek'=$4 AND a.candidates->0->>'benefitId' IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM benefit_applications newer
          WHERE newer.seller_order_id=a.seller_order_id AND newer.version>a.version)`,
    [makerId, next.start, next.end, key.localStart])).rows;
  const carryChanged = old.id !== week.id || (previous && previous.id !== week.id) || linked?.some(r => r.id !== week.id);
  if (next && (plan === 'basic' || linked?.length) && (!input.basisOnly || carryChanged)) {
    const successor = await beneficiaries(tx, nextKey, clock, false);
    if (successor.orders.length) {
      await verifyOrders(tx, successor.current, locked, now);
      applications.push(...(await allocate(tx, nextKey, clock)).applications);
    }
  }
  const { rows: [prior] } = await tx.query<{ count: number }>(`
    SELECT qualifying_count AS count FROM maker_weeks WHERE maker_id=$1 AND local_start=$2
      AND state='closed' AND version<$3 ORDER BY version DESC LIMIT 1`, [makerId, key.localStart, week.version]);
  const beforeCount = previous?.count ?? (old.id !== week.id ? old.count
    : input.basisOnly && !carryChanged ? week.count : prior?.count ?? 0);
  const { rows: [batch] } = await tx.query<{ id: string }>(`
    INSERT INTO tier_recalculations(qualifying_week_id,maker_id,currency,trigger_event,input_version,created_at)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id`, [week.id, makerId, week.currency, eventId, input.version, now]);
  let retained = 0n, commission = 0n;
  for (const sale of applications) {
    const line = await planLine(tx, { id: batch.id, makerId, currency: week.currency, now }, sale);
    if (!line) continue;
    retained += BigInt(line.retained);
    commission += BigInt(line.delta);
  }
  const result = { recalculationId: batch.id, replay: false, plan, beforeCount, afterCount: week.count,
    retainedMarketplaceMinor: safeMinor(retained), deltaCommissionMinor: safeMinor(commission), makerDeltaMinor: safeMinor(-commission) };
  await recordAudit(tx, { actorId: null, action: 'tier.recalculated', subjectType: 'tier_recalculation', subjectId: batch.id,
    marketId: week.marketId, after: { ...result, weekId: week.id, version: week.version, eventId, inputVersion: input.version }, at: now });
  return result;
}
