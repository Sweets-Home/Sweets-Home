import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { hasRole, requireAnyRole, type Actor } from '../identity/actor';
import type { AuthorizeStaff } from './approvals';

export const jobAdminRoles = ['OWN', 'FIN'] as const;

export async function deadJobs(db: Queryable, actor: Actor, marketId: string) {
  const platformWide = jobAdminRoles.some((role) => hasRole(actor, role, null));
  const { rows } = await db.query<{ id: string; kind: string; marketId: string | null }>(
    `WITH scoped AS (
      SELECT j.id, j.kind, j.operation_key AS "operationKey", j.last_error AS "lastError", j.updated_at AS since,
        COALESCE(o.market_id, s.market_id, ar.market_id) AS "marketId"
      FROM jobs j
      LEFT JOIN payment_attempts a ON j.kind = 'payment.reconcile' AND a.id::text = j.payload->>'attemptId'
      LEFT JOIN refunds r ON j.kind = 'refund.send' AND r.id::text = j.payload->>'refundId'
      LEFT JOIN refund_reservations rr ON rr.id = r.reservation_id
      LEFT JOIN provider_events e ON j.kind = 'provider_event.process' AND e.id::text = j.payload->>'providerEventId'
      LEFT JOIN payment_attempts ea ON e.type = 'charge.updated' AND e.provider = ea.provider
        AND e.provider_account = ea.provider_account AND e.environment = ea.environment AND e.object_id = ea.provider_object_id
      LEFT JOIN refunds er ON e.type = 'refund.updated' AND e.provider = er.provider
        AND e.provider_account = er.provider_account AND e.environment = er.environment AND e.object_id = er.provider_object_id
      LEFT JOIN refund_reservations err ON err.id = er.reservation_id
      LEFT JOIN seller_orders o ON o.id::text = CASE
        WHEN j.kind IN ('order.release_buffer', 'order.response_expiry', 'order.retry_expiry', 'payment.start') THEN j.payload->>'orderId'
        ELSE COALESCE(a.seller_order_id, rr.seller_order_id, ea.seller_order_id, err.seller_order_id)::text END
      LEFT JOIN checkout_sessions s ON j.kind = 'checkout.admit' AND s.id::text = j.payload->>'sessionId'
      LEFT JOIN approval_requests ar ON j.kind = 'approval.execute' AND ar.id::text = j.payload->>'requestId'
      WHERE j.status = 'dead'
    )
    SELECT * FROM scoped WHERE "marketId" = $1 OR ("marketId" IS NULL AND $2) ORDER BY since, id LIMIT 100`,
    [marketId, platformWide],
  );
  return rows;
}

export async function requeueDeadJob(tx: Tx, authorize: AuthorizeStaff, input: { jobId: string; reason: string }) {
  const { rows: [job] } = await tx.query<{ id: string; kind: string; status: string }>(
    'SELECT id, kind, status FROM jobs WHERE id = $1 FOR UPDATE', [input.jobId],
  );
  const { actor, now } = await authorize();
  requireAnyRole(actor, jobAdminRoles, null);
  if (!job) throw err.notFound('job_not_found');
  if (job.status !== 'dead') throw err.conflict('job_not_dead', { status: job.status });
  await tx.query(
    `UPDATE jobs SET status = 'ready', attempts = 0, lease_token = NULL, lease_expires_at = NULL, due_at = $2, updated_at = $2
     WHERE id = $1`, [job.id, now],
  );
  await recordAudit(tx, { actorId: actor.personId, action: 'job.requeued', subjectType: 'job', subjectId: job.id,
    reason: input.reason, after: { kind: job.kind }, at: now });
  return { id: job.id, kind: job.kind, status: 'ready' };
}
