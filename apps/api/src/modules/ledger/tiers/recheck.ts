import { withTx, type Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { fakeSandboxEnabled } from '../../../sandbox/offset-clock';
import type { AppDeps } from '../../../worker-deps';
import { uuid } from '../../orders/validation';
import { requireCommissionFixture } from '../../payments/commission-snapshot';
import { lockRecheckTarget } from './review';
import { investigation, type Scope } from './trace';

interface Request {
  id: string; version: number; actorId: string; grantId: string; at: Date;
  issue: string; reference: string; evidence: string;
  expiresAt: Date | null; resultId: string | null; resultAt: Date | null;
  verified: boolean | null; findingCount: number | null;
}

// Bind the original review, the requested revision and its signature to one
// committed event. Reconstruct every payload field from the locked order and
// append-only evidence. No actor, order, amount or instruction comes from input.
// Read the adjacent result in the same snapshot, including after later rechecks.
// Only three distinct issue categories can be returned by investigation().
async function signedRequest(tx: Tx, eventId: string, scope: Scope, asOf: Date) {
  const { rows } = await tx.query<Request>(`
    SELECT r.id,r.version,r.actor_id AS "actorId",g.id AS "grantId",r.recorded_at AS at,
      r.issue,r.reference,r.evidence_ref AS evidence,g.expires_at AS "expiresAt",
      s.id AS "resultId",s.recorded_at AS "resultAt",b.after->'findingCount' AS "findingCount",
      s.status='open' AND s.action='investigate' AND s.reason='authoritative_recheck'
        AND s.actor_id IS NULL AND s.maker_id=r.maker_id AND s.market_id=r.market_id
        AND s.evidence_ref=r.evidence_ref AND s.recorded_at BETWEEN r.recorded_at AND $5::timestamptz
        AND b.actor_kind='service' AND b.actor_id IS NULL AND b.market_id=s.market_id
        AND b.at=s.recorded_at AND b.before IS NULL AND b.reason IS NULL
        AND b.after->'findingCount' IN ('0'::jsonb,'1'::jsonb,'2'::jsonb,'3'::jsonb)
        AND b.after=jsonb_build_object('eventId',e.id,'requestId',r.id,'version',s.version,
          'findingCount',b.after->'findingCount') AS verified
    FROM outbox e JOIN economics_reviews r ON r.id=e.aggregate_id AND r.version=e.aggregate_version
      AND r.market_id=e.market_id AND r.recorded_at=e.occurred_at
    JOIN economics_reviews p ON p.issue=r.issue AND p.reference=r.reference AND p.version=r.previous_version
      AND p.maker_id=r.maker_id AND p.market_id=r.market_id AND p.recorded_at<=r.recorded_at
      AND p.status='open' AND (p.action='investigate' OR (p.issue='tier_posting' AND p.action IS NULL))
      AND r.evidence_ref=coalesce(p.evidence_ref,p.reference)
    JOIN audit_events a ON a.subject_type='economics_review' AND a.subject_id=r.id AND a.action=e.event_type
      AND a.actor_kind='person' AND a.actor_id=r.actor_id AND a.market_id=r.market_id
      AND a.reason=r.reason AND a.at=r.recorded_at AND a.before IS NULL
    JOIN role_grants g ON g.id::text=a.after->>'grantId' AND g.person_id=r.actor_id AND g.role='FIN'
      AND g.granted_at<=r.recorded_at
    LEFT JOIN economics_reviews s ON s.issue=r.issue AND s.reference=r.reference AND s.previous_version=r.version
    LEFT JOIN audit_events b ON b.subject_type='economics_review' AND b.subject_id=s.id AND b.action='economics.rechecked'
    WHERE e.id=$1 AND e.event_type='economics.recheck_requested' AND e.aggregate_type='economics_review'
      AND r.maker_id=$2 AND r.market_id=$3 AND r.status='open' AND r.action='recheck_requested'
      AND e.payload=jsonb_build_object('reviewId',r.id,'previousReviewId',p.id,'orderId',$4::uuid,
        'makerId',r.maker_id,'issue',r.issue,'reference',r.reference,'version',r.version)
      AND a.after=e.payload || jsonb_build_object('grantId',g.id)
      AND NOT EXISTS (SELECT 1 FROM outbox other WHERE other.aggregate_type=e.aggregate_type
        AND other.aggregate_id=e.aggregate_id AND other.id<>e.id)
      AND NOT EXISTS (SELECT 1 FROM audit_events other WHERE other.action=a.action
        AND other.subject_type=a.subject_type AND other.subject_id=a.subject_id AND other.id<>a.id)`,
  [eventId, scope.makerId, scope.marketId, scope.orderId, asOf]);
  if (rows.length !== 1) throw err.conflict('invalid_recheck_evidence');
  if (rows[0].resultId && !rows[0].verified) throw err.conflict('stale_review');
  return rows[0];
}

/** Explicit sandbox delivery only. A new investigation remains open even when
 * the current evidence shows no discrepancy. Finance owns its disposition. */
export async function consumeEconomicsRecheck(deps: AppDeps, rawEventId: string) {
  if (!fakeSandboxEnabled(deps.config)) throw err.unavailable('recheck_fenced');
  const { FakePaymentProvider } = await import('../../payments/fake-provider');
  const adapter = deps.payments;
  function assertEnabled() {
    if (!fakeSandboxEnabled(deps.config) || !(adapter instanceof FakePaymentProvider) || deps.payments !== adapter) {
      throw err.unavailable('recheck_fenced');
    }
  }
  assertEnabled();
  const eventId = uuid.parse(rawEventId);
  const clock = () => deps.clock.now();
  async function consume(tx: Tx) {
    assertEnabled();
    await requireCommissionFixture(tx, deps);
    const { rows: [event] } = await tx.query<{ id: string }>(`SELECT aggregate_id AS id FROM outbox
      WHERE id=$1 AND event_type='economics.recheck_requested' AND aggregate_type='economics_review' FOR SHARE`, [eventId]);
    if (!event) throw err.notFound('recheck_not_found');
    const target = await lockRecheckTarget(tx, event.id);
    const request = await signedRequest(tx, eventId, target.scope, clock());
    async function verify() {
      const now = await target.verify(request.actorId, request.grantId, clock);
      assertEnabled();
      if (!(now >= request.at)) throw err.conflict('future_recheck');
      return now;
    }
    await verify();
    const version = request.version + 1;
    let { resultId: reviewId, findingCount } = request;
    if (!reviewId) {
      if (version > 2147483647) throw err.conflict('review_version_exhausted');
      const { issues } = await investigation(tx, target.scope, adapter.account);
      const now = await verify();
      const { rows: [next] } = await tx.query<{ id: string }>(`
        INSERT INTO economics_reviews(issue,reference,version,maker_id,market_id,status,reason,evidence_ref,action,recorded_at)
        VALUES($1,$2,$3,$4,$5,'open','authoritative_recheck',$6,'investigate',$7) RETURNING id`,
      [request.issue, request.reference, version, target.scope.makerId, target.scope.marketId, request.evidence, now]);
      reviewId = next.id;
      findingCount = new Set(issues).size;
      await recordAudit(tx, { actorId: null, action: 'economics.rechecked', subjectType: 'economics_review',
        subjectId: reviewId, marketId: target.scope.marketId, at: now,
        after: { eventId, requestId: request.id, version, findingCount } });
    }
    // The event lock does not prevent a second event from being appended while
    // a write waits. Reconstruct both records again after the last lock wait.
    const checked = await signedRequest(tx, eventId, target.scope, await verify());
    const now = clock();
    assertEnabled();
    if (checked.id !== request.id || checked.grantId !== request.grantId || checked.actorId !== request.actorId
        || checked.resultId !== reviewId || checked.findingCount !== findingCount
        || !checked.resultAt || !(now >= checked.resultAt)) throw err.conflict('stale_review');
    if (checked.expiresAt && now >= checked.expiresAt) throw err.forbidden('finance_authority_expired');
    return { reviewId, version, state: 'open' as const };
  }
  for (let attempt = 1; ; attempt++) {
    assertEnabled();
    try {
      return await withTx(deps.pool, consume);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (attempt >= 3 || (code !== '40P01' && code !== '40001')) throw error;
    }
  }
}
