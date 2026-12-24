import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { accepted } from '../../../http/command';
import { recordAudit } from '../../../platform/audit';
import { DomainError, err } from '../../../platform/errors';
import { appendOutbox } from '../../../platform/outbox';
import type { AppDeps } from '../../../worker-deps';
import { loadActor, lockActorAuthority, type Actor } from '../../identity/actor';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { staffCommand } from '../../operations/scoped-command';
import { uuid } from '../../orders/validation';
import { requireCommissionFixture } from '../../payments/commission-snapshot';
import { investigation, type Scope } from './trace';

const cases = ['ambiguous_source', 'disputed_allocation', 'unreconciled_totals'];
const replay = z.strictObject({
  expectedVersion: z.int().positive().max(2147483646),
  reason: z.string().trim().min(3).max(500).refine(s => !s.includes('\0')),
});

interface Target extends Scope { customerId: string; makerPersonId: string }
interface Review {
  id: string; issue: string; reference: string; version: number; status: string; action: string | null;
  reason: string; evidenceRef: string | null; recordedAt: Date; actorId: string | null;
}
const columns = `r.id,r.issue,r.reference,r.version,r.status,r.action,r.reason,r.evidence_ref AS "evidenceRef",
  r.recorded_at AS "recordedAt",r.actor_id AS "actorId"`;

function requireFinance(actor: Actor) {
  if (!actor.grants.some(g => g.role === 'FIN')) throw err.forbidden('finance_required');
}

function authorize(actor: Actor, scope: Target, grantId?: string) {
  const grants = actor.grants.filter(g => g.role === 'FIN' && (!grantId || g.id === grantId));
  if (!grants.length) throw err.forbidden('finance_authority_expired');
  if (!grants.some(g => !g.marketId || g.marketId === scope.marketId)) throw err.notFound('economics_not_found');
  if (scope.customerId === actor.personId || scope.makerPersonId === actor.personId) throw err.forbidden('self_review');
  return selectSigningGrant({ ...actor, grants }, ['FIN'], scope.marketId).id;
}

async function target(tx: Tx, id: string, review: boolean, lock: boolean) {
  const { rows } = await tx.query<Target>(`
    SELECT o.id AS "orderId",o.maker_id AS "makerId",o.market_id AS "marketId",o.currency,
      o.customer_id AS "customerId",m.person_id AS "makerPersonId"
    FROM seller_orders o JOIN makers m ON m.id=o.maker_id
    WHERE (EXISTS (SELECT 1 FROM commission_snapshots s WHERE s.seller_order_id=o.id)
      OR EXISTS (SELECT 1 FROM audit_events a WHERE a.subject_id=o.id AND a.subject_type='seller_order'
        AND a.actor_kind='service' AND a.action='fixture.commission_enabled'))
    AND ${review ? `EXISTS (SELECT 1 FROM economics_reviews r WHERE r.id=$1 AND r.maker_id=o.maker_id
      AND r.market_id=o.market_id AND ((r.issue=ANY($2::text[]) AND r.reference=o.id::text) OR
        (r.issue='tier_posting' AND EXISTS (SELECT 1 FROM correction_lines l WHERE l.id::text=r.reference
          AND l.seller_order_id=o.id AND l.maker_id=o.maker_id AND l.currency=o.currency))))` : 'o.id=$1'}
    ${lock ? 'FOR UPDATE OF o FOR SHARE OF m' : ''}`, review ? [id, cases] : [id]);
  if (rows.length !== 1) throw err.notFound('economics_not_found');
  return rows[0];
}

// Use the same order and maker locks, market scope and self-review checks
// as the HTTP producer. The recheck must retain its original signing grant.
export async function lockRecheckTarget(tx: Tx, reviewId: string) {
  const scope = await target(tx, reviewId, true, true);
  return {
    scope,
    async verify(actorId: string, grantId: string, clock: () => Date) {
      const { actor, now } = await lockActorAuthority(tx, actorId, clock);
      authorize(actor, scope, grantId);
      return now;
    },
  };
}

// Called only under the same order lock used by qualification, correction
// generation and posting. A read can append evidence, never a journal.
async function openIssues(tx: Tx, scope: Scope, issues: string[], now: Date) {
  for (const issue of new Set(issues)) {
    const { rows: [prior] } = await tx.query<{ version: number; status: string }>(
      'SELECT version,status FROM economics_reviews WHERE issue=$1 AND reference=$2 ORDER BY version DESC LIMIT 1',
      [issue, scope.orderId]);
    if (prior && prior.status !== 'resolved') continue;
    const version = (prior?.version ?? 0) + 1;
    const { rows: [created] } = await tx.query<{ id: string }>(`
      INSERT INTO economics_reviews(issue,reference,version,maker_id,market_id,status,reason,evidence_ref,action,recorded_at)
      VALUES($1,$2,$3,$4,$5,'open',$1,$2,'investigate',$6) RETURNING id`,
    [issue, scope.orderId, version, scope.makerId, scope.marketId, now]);
    await recordAudit(tx, { actorId: null, action: 'economics.review_opened', subjectType: 'economics_review',
      subjectId: created.id, marketId: scope.marketId, after: { issue, version, orderId: scope.orderId }, at: now });
  }
}

export async function readTrace(tx: Tx, actor: Actor, orderId: string, deps: AppDeps) {
  requireFinance(actor);
  const clock = () => deps.clock.now();
  const initial = await target(tx, orderId, false, false);
  const grantId = authorize(actor, initial);
  const scope = await target(tx, orderId, false, true);
  const verify = async () => authorize((await lockActorAuthority(tx, actor.personId, clock)).actor, scope, grantId);
  await verify();
  try {
    const { issues, finance, weeks } = await investigation(tx, scope, deps.payments.account);
    await openIssues(tx, scope, issues, clock());
    const { rows: reviews } = await tx.query<Review>(`SELECT ${columns} FROM economics_reviews r
      WHERE r.maker_id=$1 AND r.market_id=$2 AND ((r.issue=ANY($3::text[]) AND r.reference=$4) OR
        (r.issue='tier_posting' AND r.reference=ANY($5::text[]))) ORDER BY r.issue,r.reference,r.version`,
    [scope.makerId, scope.marketId, cases, orderId, finance.corrections.map(c => c.lineId)]);
    await recordAudit(tx, { actorId: actor.personId, action: 'economics.trace_read', subjectType: 'seller_order',
      subjectId: orderId, marketId: scope.marketId, at: clock(), after: { grantId, makerId: scope.makerId,
        snapshotId: finance.snapshotId, reviews: reviews.map(r => r.id) } });
    await verify();
    return { ...finance, makerId: scope.makerId, marketId: scope.marketId, weeks, reviews,
      requiresReview: !!issues.length || reviews.some(r => r.status !== 'resolved' &&
        !reviews.some(other => other.issue === r.issue && other.reference === r.reference && other.version > r.version)) };
  } catch (error) {
    if (error instanceof DomainError) await verify();
    throw error;
  }
}

const action = 'economics.recheck_requested';
async function signed(tx: Tx, id: string, actorId: string, grantId: string) {
  const result = await tx.query(`SELECT 1 FROM audit_events WHERE action=$1 AND subject_type='economics_review'
    AND subject_id=$2 AND actor_id=$3 AND after->>'grantId'=$4`, [action, id, actorId, grantId]);
  if (result.rowCount !== 1) throw err.forbidden('review_authority_changed');
}

export function recheck(deps: AppDeps) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    z.strictObject({}).parse(req.query);
    let grantId: string;
    const clock = () => deps.clock.now();
    return staffCommand(deps, action, replay, async (tx, personId, { params }, mode, result) => {
      await requireCommissionFixture(tx, deps);
      const access = mode === 'initial'
        ? { actor: await loadActor(tx, personId, clock()), now: clock() }
        : await lockActorAuthority(tx, personId, clock);
      requireFinance(access.actor);
      const scope = await target(tx, uuid.parse(params.id), true, false);
      grantId = authorize(access.actor, scope, grantId);
      if (result) {
        await signed(tx, (result.body as { reviewId: string }).reviewId, personId, grantId);
        authorize((await lockActorAuthority(tx, personId, clock)).actor, scope, grantId);
      }
      return access;
    }, async (tx, current, { params, body }) => {
      const id = uuid.parse(params.id);
      const scope = await target(tx, id, true, true);
      const { actor, now } = await current();
      authorize(actor, scope, grantId);
      const { rows: [row] } = await tx.query<Review & { requested: number }>(`
        SELECT ${columns},original.version AS requested FROM economics_reviews original
        JOIN economics_reviews r ON r.issue=original.issue AND r.reference=original.reference
        WHERE original.id=$1 AND r.maker_id=$2 AND r.market_id=$3 ORDER BY r.version DESC LIMIT 1`,
      [id, scope.makerId, scope.marketId]);
      if (!row || row.requested !== body.expectedVersion || row.status !== 'open') throw err.conflict('stale_review');
      const receipt = (reviewId: string, version: number) => accepted({ reviewId, version, state: 'queued' });
      if (row.action === 'recheck_requested' && row.version === body.expectedVersion + 1 && row.reason === body.reason
          && row.actorId === actor.personId) {
        await signed(tx, row.id, actor.personId, grantId);
        return receipt(row.id, row.version);
      }
      if (row.version !== body.expectedVersion || row.action === 'recheck_requested') throw err.conflict('stale_review');
      const version = row.version + 1;
      // P05-11 resolves an open review after a verified posting. Keep it open
      // until authoritative evidence actually changes, including during replay.
      const { rows: [created] } = await tx.query<{ id: string }>(`
        INSERT INTO economics_reviews(issue,reference,version,maker_id,market_id,status,reason,evidence_ref,action,actor_id,recorded_at)
        VALUES ($1,$2,$3,$4,$5,'open',$6,$7,'recheck_requested',$8,$9) RETURNING id`,
      [row.issue, row.reference, version, scope.makerId, scope.marketId, body.reason, row.evidenceRef ?? row.reference,
        actor.personId, now]);
      const payload = { reviewId: created.id, previousReviewId: id, orderId: scope.orderId, makerId: scope.makerId,
        issue: row.issue, reference: row.reference, version };
      await appendOutbox(tx, { eventType: action, aggregateType: 'economics_review', aggregateId: created.id,
        aggregateVersion: version, marketId: scope.marketId, payload, occurredAt: now });
      await recordAudit(tx, { actorId: actor.personId, action, subjectType: 'economics_review', subjectId: created.id,
        marketId: scope.marketId, after: { ...payload, grantId }, reason: body.reason, at: now });
      return receipt(created.id, version);
    })(req, reply);
  };
}
