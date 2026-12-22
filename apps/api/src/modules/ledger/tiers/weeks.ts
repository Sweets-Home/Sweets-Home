import { localDayRange, localTimeWithOffset, MAKER_RATE_SCHEDULE_VERSION, marketplaceBps } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { RetryLater } from '../../../platform/jobs';
import { governingPolicy, TIER_SCOPES, type Thresholds } from '../../markets/tier-policy';

export interface WeekKey { makerId: string; localStart: string }
interface Market { marketId: string; currency: string; timezone: string }
interface Move { old: Market; next: Market; at: Date }
interface Member {
  orderId: string; eventId: string; source: 'marketplace' | 'acquired'; policyId: string;
}
interface Prior extends Market {
  id: string; version: number; watermarkAt: Date; startsAt: Date; endsAt: Date;
  policyId: string | null; fingerprint: string | null; policies: string[];
}

// Arithmetic on calendar labels only. Resolve each midnight separately in its IANA zone.
function shift(label: string, days: number) {
  const date = new Date(label + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function weekBounds(localStart: string, timezone: string) {
  const startsAt = localDayRange(localStart, timezone).from;
  if (new Date(localStart + 'T00:00:00Z').getUTCDay() !== 1) throw new RangeError('expected a Monday');
  const endsAt = localDayRange(shift(localStart, 7), timezone).from;
  return { localStart, timezone, startsAt, endsAt };
}

export function weekAt(at: Date, timezone: string) {
  const date = localTimeWithOffset(at, timezone).slice(0, 10);
  const weekday = new Date(date + 'T00:00:00Z').getUTCDay();
  return weekBounds(shift(date, -((weekday + 6) % 7)), timezone);
}

async function currentMarket(tx: Tx, makerId: string) {
  const { rows: [market] } = await tx.query<Market>(`
    SELECT m.id AS "marketId",m.currency,m.timezone FROM makers k JOIN markets m ON m.id=k.market_id WHERE k.id=$1`,
  [makerId]);
  if (!market) throw new RetryLater('missing maker market');
  return market;
}

// No production move feed exists. The sandbox adapter only reads dated, scoped
// fixture records. Every established week uses its frozen location instead.
async function location(tx: Tx, makerId: string, target: string | Date) {
  const { rows } = await tx.query<Move>(`
    SELECT a.at,json_build_object('marketId',b.id,'currency',b.currency,'timezone',b.timezone) AS old,
      json_build_object('marketId',n.id,'currency',n.currency,'timezone',n.timezone) AS next
    FROM audit_events a LEFT JOIN markets b ON b.id::text=a.before->>'marketId'
    LEFT JOIN markets n ON n.id=a.market_id AND n.id::text=a.after->>'marketId' AND a.actor_id IS NOT NULL
    WHERE a.action='fixture.maker_market_changed' AND a.subject_type='maker' AND a.subject_id=$1
    ORDER BY a.at,a.id`, [makerId]);
  if (!rows.length) return currentMarket(tx, makerId);
  let market = rows[0].old;
  let last: Date | undefined;
  for (const move of rows) {
    if (!move.old.marketId || !move.next.marketId || market.marketId !== move.old.marketId || (last && move.at <= last)) {
      throw new RetryLater('inconsistent market history');
    }
    const old = weekAt(move.at, market.timezone);
    const monday = shift(old.localStart, 7);
    const next = weekBounds(monday, move.next.timezone);
    // A cross-zone move may leave uncovered time or assign a sale twice.
    // A separate transition policy is needed before either side can close.
    if (+old.endsAt !== +next.startsAt && (typeof target === 'string'
      ? target >= old.localStart : target >= old.startsAt)) throw new RetryLater('ambiguous market move boundary');
    if (typeof target === 'string' ? target < monday : target < old.endsAt) break;
    market = move.next;
    last = move.at;
  }
  return market;
}

export async function keyAt(tx: Tx, makerId: string, completedAt: Date): Promise<WeekKey> {
  const { rows } = await tx.query<{ label: string }>(`SELECT DISTINCT local_start::text AS label FROM maker_weeks
    WHERE maker_id=$1 AND starts_at<=$2 AND ends_at>$2`, [makerId, completedAt]);
  if (rows.length > 1) throw new RetryLater('overlapping week boundary');
  if (rows.length) return { makerId, localStart: rows[0].label };
  const market = await location(tx, makerId, completedAt);
  return { makerId, localStart: weekAt(completedAt, market.timezone).localStart };
}

export async function weekScope(tx: Tx, key: WeekKey) {
  const { rows: [prior] } = await tx.query<Prior>(`
    SELECT w.id,w.version,w.market_id AS "marketId",w.currency,w.timezone,w.starts_at AS "startsAt",
      w.ends_at AS "endsAt",w.watermark_at AS "watermarkAt",a.after->>'policyId' AS "policyId",
      a.after->>'fingerprint' AS fingerprint,
      ARRAY(SELECT DISTINCT policy_id FROM week_rates WHERE week_id=w.id) AS policies
    FROM maker_weeks w LEFT JOIN audit_events a ON a.subject_type='maker_week' AND a.subject_id=w.id
      AND a.actor_kind='service' AND a.action='tier.week_calculated' AND a.market_id=w.market_id
    WHERE w.maker_id=$1 AND w.local_start=$2 ORDER BY w.version DESC LIMIT 1`, [key.makerId, key.localStart]);
  if (prior && (!prior.policyId || !prior.fingerprint)) throw new RetryLater('missing historical policy evidence');
  const { marketId, currency, timezone } = prior ?? await location(tx, key.makerId, key.localStart);
  const bounds = weekBounds(key.localStart, timezone);
  if (prior && (+prior.startsAt !== +bounds.startsAt || +prior.endsAt !== +bounds.endsAt)) {
    throw new RetryLater('historical boundary changed');
  }
  const conflicts = await tx.query(`SELECT 1 FROM maker_weeks WHERE maker_id=$1 AND
    ((local_start=$2::date-7 AND ends_at<>$3) OR (local_start=$2::date+7 AND starts_at<>$4)) LIMIT 1`,
  [key.makerId, key.localStart, bounds.startsAt, bounds.endsAt]);
  if (conflicts.rowCount) throw new RetryLater('noncontiguous week boundary');
  return { ...bounds, makerId: key.makerId, marketId, currency, prior: prior as Prior | undefined };
}

type Week = Awaited<ReturnType<typeof weekScope>>;
interface Confirmation { orderId: string; marketId: string; timezone: string }

// Check newly admitted snapshots against P05-02 precedence at the decision instant.
// Compare IDs only. A discrepancy holds the calculation and never replaces an order's policy.
async function verifyPolicies(tx: Tx, confirmations: Confirmation[]) {
  if (!confirmations.length) return;
  const mismatch = await tx.query(`
    SELECT 1 FROM jsonb_to_recordset($1) AS x("orderId" uuid,"marketId" uuid,timezone text)
    JOIN commission_snapshots s ON s.seller_order_id=x."orderId"
    LEFT JOIN LATERAL (
      SELECT p.id FROM markets m JOIN tier_policies p ON p.scope_id=CASE p.scope_type
        WHEN 'local_area' THEN m.id::text WHEN 'region' THEN m.country||'-'||m.region
        WHEN 'country' THEN m.country WHEN 'global' THEN 'global' END
      CROSS JOIN LATERAL (SELECT CASE WHEN p.immediate_exception THEN p.effective_at
        ELSE (p.effective_at AT TIME ZONE p.timezone) AT TIME ZONE x.timezone END AS starts) t
      WHERE m.id=x."marketId" AND p.created_at<=s.decided_at AND t.starts<=s.decided_at
      ORDER BY array_position($2::text[],p.scope_type),t.starts DESC,p.version DESC LIMIT 1
    ) applicable ON true
    WHERE applicable.id IS DISTINCT FROM s.policy_id LIMIT 1`, [JSON.stringify(confirmations), TIER_SCOPES]);
  if (mismatch.rowCount) throw new RetryLater('unverified confirmation policy');
}

async function membersAt(tx: Tx, week: Week, now: Date) {
  const { rows } = await tx.query<Member & {
    confirmedAt: Date; admitted: boolean; counts: boolean; inTime: boolean; locationKnown: boolean; currency: string; schedule: string;
  }>(`
    SELECT c.seller_order_id AS "orderId",c.event_id AS "eventId",c.counts,q.currency,s.source,
      s.policy_id AS "policyId",s.decided_at AS "confirmedAt",s.rate_schedule_version AS schedule,
      EXISTS (SELECT 1 FROM week_members wm JOIN maker_weeks w ON w.id=wm.week_id
        JOIN week_rates wr ON wr.week_id=w.id AND wr.policy_id=s.policy_id
        WHERE wm.seller_order_id=c.seller_order_id AND w.maker_id=$1 AND w.starts_at=$2 AND w.ends_at=$3
      ) AS admitted,
      (q.market_id=$5 OR EXISTS (SELECT 1 FROM audit_events a
        WHERE a.subject_type='maker' AND a.subject_id=q.maker_id AND a.action='fixture.maker_market_changed'
          AND a.actor_id IS NOT NULL AND a.market_id::text=a.after->>'marketId' AND a.at<=q.completed_at
          AND ((a.before->>'marketId'=$5::uuid::text AND a.market_id=q.market_id AND a.at>=$2)
            OR (a.before->>'marketId'=q.market_id::text AND a.market_id=$5 AND a.at>=s.decided_at))
      )) AS "locationKnown",
      q.recorded_at<=$4 AND q.occurred_at<=$4 AND c.updated_at<=$4 AND q.completed_at<=$4 AS "inTime"
    FROM qualification_current c JOIN qualification_events q ON q.id=c.event_id
    LEFT JOIN commission_snapshots s ON s.seller_order_id=q.seller_order_id AND s.maker_id=q.maker_id
      AND s.market_id=q.market_id AND s.currency=q.currency AND s.decided_at<=q.completed_at AND s.recorded_at<=$4
    WHERE q.maker_id=$1 AND q.completed_at>=$2 AND q.completed_at<$3 ORDER BY c.seller_order_id`,
  [week.makerId, week.startsAt, week.endsAt, now, week.marketId]);
  const members: Member[] = [];
  const scopes = [week];
  const confirmations: Confirmation[] = [];
  for (const row of rows) {
    if (!row.inTime) throw new RetryLater('qualification beyond week watermark');
    if (!row.counts) continue;
    if (!row.locationKnown) throw new RetryLater('missing market move evidence');
    if (row.currency !== week.currency) throw new RetryLater('ambiguous week currency');
    if (!row.source || !row.policyId || row.schedule !== MAKER_RATE_SCHEDULE_VERSION) {
      throw new RetryLater('missing confirmation policy or unsupported schedule');
    }
    // A late publication cannot invalidate an already admitted immutable snapshot.
    // For a new member, resolve the maker's location at confirmation, even if
    // completion falls after a Monday move. Cache by interval, not by order.
    if (!row.admitted) {
      let scope = scopes.find(w => w.startsAt <= row.confirmedAt && row.confirmedAt < w.endsAt);
      if (!scope) {
        scope = await weekScope(tx, await keyAt(tx, week.makerId, row.confirmedAt));
        if (row.confirmedAt < scope.startsAt || row.confirmedAt >= scope.endsAt) {
          throw new RetryLater('ambiguous confirmation boundary');
        }
        scopes.push(scope);
      }
      confirmations.push({ orderId: row.orderId, marketId: scope.marketId, timezone: scope.timezone });
    }
    members.push({ orderId: row.orderId, eventId: row.eventId, source: row.source, policyId: row.policyId });
  }
  await verifyPolicies(tx, confirmations);
  return members;
}

/** Read only. The opening policy describes the week. Each purchase keeps
 * the immutable threshold ID it was confirmed under, including immediate changes. */
export async function summarize(tx: Tx, key: WeekKey, now: Date) {
  const week = await weekScope(tx, key);
  if (now < week.startsAt || (week.prior && now < week.prior.watermarkAt)) throw new RetryLater('invalid week watermark');
  const policyId = week.prior?.policyId ?? (await governingPolicy(tx, week.marketId, week.startsAt))?.policyId;
  if (!policyId) throw new RetryLater('missing opening policy');
  const members = await membersAt(tx, week, now);
  const count = members.length;
  const acquired = members.filter(m => m.source === 'acquired').length;
  const ids = [...new Set([policyId, ...(week.prior?.policies ?? []), ...members.map(m => m.policyId)])];
  const { rows } = await tx.query<{ policyId: string; thresholds: Thresholds }>(`
    SELECT id AS "policyId",ARRAY[first_threshold,second_threshold] AS thresholds
    FROM tier_policies WHERE id=ANY($1) ORDER BY id`, [ids]);
  if (rows.length !== ids.length) throw new RetryLater('incomplete historical policy');
  const rates = rows.map(({ policyId, thresholds }) => ({ policyId,
    basicBps: marketplaceBps('basic', count, thresholds), premiumBps: marketplaceBps('premium', count, thresholds) }));
  const opening = rates.find(r => r.policyId === policyId)!;
  return { ...week, ...opening, rates, members, marketplace: count - acquired, acquired, count };
}
