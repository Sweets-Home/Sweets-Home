import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { appendOutbox } from '../../../platform/outbox';
import { lockPayoutScope } from '../../ledger/payouts/inputs';
import { appendFact, history, type Interval, type Maker } from './facts';
import { coverage, type Segment } from './history';

const review = { status:'review' } as const;

/** Every prior interval start remains addressable. A late replacement can split an interval or
 * revise it to Basic, never delete the earlier reference or modify an order's recorded decision. */
function timeline(maker: Maker, previous: Map<number,Interval>, spans: Segment[]) {
  const starts = new Set(previous.keys());
  let end = maker.created.getTime();
  for (const span of spans) {
    if (span.from < end || !(span.to > span.from)) return null;
    starts.add(span.from);
    starts.add(span.to);
    end = span.to;
  }
  const ordered = [...starts].sort((a,b)=>a-b);
  let index = 0;
  return ordered.map((from,i):Interval => {
    while (index<spans.length && spans[index].to<=from) index++;
    const span = spans[index];
    const basis:Interval['basis'] = span && span.from<=from
      ? { kind:span.kind, evidence:span.evidence }
      : index ? { kind:'fallback', evidence:spans[index-1].evidence }
        : { kind:'provision', evidence:{ draft:maker.draft } };
    return { from, to:ordered[i+1] ?? null, basis };
  });
}

/** Internal, opt-in projection. Caller owns the transaction. No plan or effective instant comes
 * from a request. The shared payout lock serializes all subscription writers for one maker. */
export async function projectSubscriptionEntitlements(tx: Tx, makerId: string, clock: Clock, enabled=false) {
  if (enabled!==true) return {status:'disabled'} as const;
  const {rows:[scope]} = await tx.query<{makerId:string; marketId:string; currency:string}>(`
    SELECT m.id AS "makerId",m.market_id AS "marketId",k.currency
    FROM makers m JOIN markets k ON k.id=m.market_id WHERE m.id=$1`,[makerId]);
  if (!scope) return review;
  await lockPayoutScope(tx,scope);
  const {rows:drafts} = await tx.query<{draft:string; created:Date}>(`
    SELECT a.id AS draft,m.created_at AS created FROM makers m
    JOIN audit_events a ON a.subject_id=m.id AND a.subject_type='maker' AND a.action='maker.draft_created'
      AND a.actor_id=m.person_id AND a.at=m.created_at AND a.market_id=m.market_id WHERE m.id=$1`,[makerId]);
  if (drafts.length!==1) return review;
  const maker = {...scope,...drafts[0]};
  // Plan 05 holds a SHARE lock on this table through its decision. Sample the clock after that wait.
  await tx.query('LOCK TABLE entitlement_facts IN ROW EXCLUSIVE MODE');
  const now = clock.now();
  const previous = await history(tx,maker,now);
  if (!previous) return review;
  const spans = await coverage(tx,maker.makerId,now);
  if (!spans) return review;
  const intervals = timeline(maker,previous,spans);
  if (!intervals) return review;

  const changes: {interval:Interval; revision:number; affected:number}[] = [];
  for (const interval of intervals) {
    const prior = previous.get(interval.from);
    const sameBasis = prior && isDeepStrictEqual(prior.basis,interval.basis);
    if (sameBasis && prior.to===interval.to) continue;
    // Shortening a predecessor affects decisions only from the new boundary onwards.
    const affected = sameBasis ? Math.min(prior.to ?? Infinity,interval.to ?? Infinity) : interval.from;
    changes.push({interval, revision:(prior?.revision ?? 0)+1, affected});
  }

  // knownAt is inclusive. A projection tied with a prior correction or order confirmation
  // would rewrite its as-known decision. Wait for a fresh tick rather than inventing a timestamp.
  const time = now.getTime();
  if (changes.some(c=>c.affected<=time)) {
    if (changes.some(c=>c.affected<time) && [...previous.values()].some(f=>f.recorded.getTime()===time)) return review;
    if ((await tx.query('SELECT FROM commission_snapshots WHERE maker_id=$1 AND decided_at>=$2 LIMIT 1',
      [maker.makerId,now])).rowCount) return review;
  }

  const corrections:string[] = [];
  for (const {interval,revision,affected} of changes) {
    const id = await appendFact(tx,maker,interval,revision,now);
    if (affected<time) corrections.push(id);
  }
  if (corrections.length) await appendOutbox(tx,{
    eventType:'subscription.entitlement_recheck_requested', aggregateType:'entitlement',
    aggregateId:corrections[0], aggregateVersion:1, marketId:maker.marketId,
    payload:{makerId:maker.makerId,factIds:corrections}, occurredAt:now,
  });
  return { status:'projected', written:changes.length, recheck:corrections.length>0 } as const;
}
