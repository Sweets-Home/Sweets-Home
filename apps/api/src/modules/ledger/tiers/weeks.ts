import { localDayRange, localTimeWithOffset, MAKER_RATE_SCHEDULE_VERSION, marketplaceBps } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { RetryLater } from '../../../platform/jobs';
import { governingPolicy, type Thresholds } from '../../markets/tier-policy';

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

async function membersAt(tx: Tx, week: Awaited<ReturnType<typeof weekScope>>, now: Date) {
  const { rows } = await tx.query<Member & {
    counts: boolean; inTime: boolean; locationKnown: boolean; currency: string; schedule: string;
  }>(`
    SELECT c.seller_order_id AS "orderId",c.event_id AS "eventId",c.counts,q.currency,s.source,
      p.id AS "policyId",s.rate_schedule_version AS schedule,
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
    LEFT JOIN tier_policies p ON p.id=s.policy_id AND p.created_at<=s.decided_at
      AND (CASE WHEN p.immediate_exception THEN p.effective_at
        ELSE (p.effective_at AT TIME ZONE p.timezone) AT TIME ZONE $6 END)<=s.decided_at
      AND (p.scope_type<>'local_area' OR p.scope_id IN ($5::uuid::text,q.market_id::text))
    WHERE q.maker_id=$1 AND q.completed_at>=$2 AND q.completed_at<$3 ORDER BY c.seller_order_id`,
  [week.makerId, week.startsAt, week.endsAt, now, week.marketId, week.timezone]);
  const members: Member[] = [];
  for (const row of rows) {
    if (!row.inTime) throw new RetryLater('qualification beyond week watermark');
    if (!row.counts) continue;
    if (!row.locationKnown) throw new RetryLater('missing market move evidence');
    if (row.currency !== week.currency) throw new RetryLater('ambiguous week currency');
    if (!row.source || !row.policyId || row.schedule !== MAKER_RATE_SCHEDULE_VERSION) {
      throw new RetryLater('missing confirmation policy or unsupported schedule');
    }
    members.push({ orderId: row.orderId, eventId: row.eventId, source: row.source, policyId: row.policyId });
  }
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
