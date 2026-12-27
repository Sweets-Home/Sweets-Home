import type { MakerPlan } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { digest } from '../../../platform/idempotency';
import type { Segment } from './history';

const source = 'subscription';
const action = 'subscription.entitlement_recorded';

export interface Maker {
  makerId: string;
  marketId: string;
  created: Date;
  draft: string;
}

interface Basis {
  kind: Segment['kind'] | 'fallback' | 'provision';
  evidence: Segment['evidence'] | { draft:string };
}

export interface Interval {
  from: number;
  to: number | null;
  basis: Basis;
}

export async function appendFact(tx: Tx, maker: Maker, interval: Interval, revision: number, at: Date) {
  const { makerId,marketId } = maker;
  const { from,to,basis } = interval;
  const reference = new Date(from).toISOString();
  const plan: MakerPlan = basis.kind === 'provision' || basis.kind === 'fallback' ? 'basic' : 'premium';
  const event = basis.kind + ':' + digest({ makerId,reference,revision,to,basis });
  const { rows:[fact] } = await tx.query<{id:string}>(`
    INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,
      effective_from,effective_to,recorded_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [source,event,reference,revision,makerId,plan,reference,to===null ? null : new Date(to),at]);
  await recordAudit(tx,{ actorId:null, action, subjectType:'entitlement', subjectId:fact.id, marketId,
    after:{ makerId,revision,plan,event,basis }, at });
  return fact.id;
}

// Only the creating transaction may opt in. There is no automatic historical backfill.
export async function provisionBasic(tx: Tx, makerId: string, marketId: string, at: Date) {
  const { rows:[draft] } = await tx.query<{ id:string }>(`
    SELECT a.id FROM audit_events a JOIN makers m ON m.id=a.subject_id
    WHERE m.id=$1 AND m.market_id=$2 AND m.created_at=$3 AND a.at=m.created_at
      AND a.actor_id=m.person_id AND a.market_id=m.market_id AND a.subject_type='maker'
      AND a.action='maker.draft_created' AND m.xmin=pg_current_xact_id()::text::xid
      AND NOT EXISTS(SELECT FROM entitlement_facts WHERE maker_id=m.id)`,[makerId,marketId,at]);
  if (!draft) throw new Error('new maker evidence required');
  await appendFact(tx,{makerId,marketId,created:at,draft:draft.id},
    {from:at.getTime(),to:null,basis:{kind:'provision',evidence:{draft:draft.id}}},1,at);
}

export interface Current extends Interval { revision:number; recorded:Date }

export async function history(tx: Tx, maker: Maker, now: Date) {
  const { rows } = await tx.query<{ recorded:Date; starts:Date; ends:Date|null; revision:number; basis:Basis; intact:boolean }>(`
    WITH revisions AS (
      SELECT f.*, a.after->'basis' AS basis,
        lag(f.recorded_at,1,f.recorded_at) OVER (PARTITION BY f.source,f.entitlement_ref ORDER BY revision) AS prior,
        a.after->>'event'=f.source_event_id AND a.after->>'plan'=f.plan AND a.after->>'makerId'=f.maker_id::text
          AND a.at=f.recorded_at AND a.after->>'revision'=f.revision::text AS verified
      FROM entitlement_facts f LEFT JOIN audit_events a ON a.subject_id=f.id AND a.action=$2
        AND a.subject_type='entitlement' AND a.market_id=$3
      WHERE f.maker_id=$1
    )
    SELECT DISTINCT ON (source,entitlement_ref) recorded_at AS recorded,effective_from AS starts,effective_to AS ends,revision,basis,
      bool_and(coalesce(verified,false) AND prior<=recorded_at AND recorded_at<=$4 AND source=$5
        AND date_trunc('milliseconds',effective_from)=effective_from
        AND (effective_to IS NULL OR date_trunc('milliseconds',effective_to)=effective_to))
        OVER (PARTITION BY source,entitlement_ref) AS intact
    FROM revisions ORDER BY source,entitlement_ref,revision DESC`,
    [maker.makerId,action,maker.marketId,now,source]);
  if (!rows.length) return null;
  const latest = new Map<number,Current>();
  let next: number|null = maker.created.getTime();
  for (const row of rows) {
    const from = row.starts.getTime();
    if (!row.intact || from!==next || !row.basis) return null;
    next = row.ends?.getTime() ?? null;
    latest.set(from,{ recorded:row.recorded,revision:row.revision,from,to:next,basis:row.basis });
  }
  return next===null ? latest : null;
}
