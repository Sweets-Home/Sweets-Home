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
        AND j.operation_key IN ('payment.reconcile:' || a.id, 'payment.cancel:' || a.id, 'payment.action_complete:' || a.id)
      LEFT JOIN operations op ON j.kind = 'payment.start' AND op.id::text = j.payload->>'operationId'
        AND op.kind = 'order.payment' AND op.subject_id::text = j.payload->>'orderId'
        AND jsonb_typeof(j.payload->'attemptNo') = 'number'
        AND j.operation_key = 'payment.start:' || op.subject_id || ':' || (j.payload->>'attemptNo')
      LEFT JOIN payment_attempts predecessor ON predecessor.id::text = j.payload->>'predecessorId'
        AND predecessor.seller_order_id = op.subject_id
        AND (predecessor.attempt_no + 1)::text = j.payload->>'attemptNo'
      LEFT JOIN payment_attempts expiry ON j.kind = 'order.retry_expiry' AND expiry.seller_order_id::text = j.payload->>'orderId'
        AND j.operation_key IN ('order.retry_expiry:' || expiry.seller_order_id || ':' || expiry.attempt_no,
          'order.action_expiry:' || expiry.seller_order_id || ':' || expiry.attempt_no)
      LEFT JOIN refunds r ON j.kind = 'refund.send' AND r.id::text = j.payload->>'refundId'
        AND j.operation_key = r.operation_key AND r.operation_key = 'refund.send:' || r.id
      LEFT JOIN refund_reservations rr ON rr.id = r.reservation_id
      LEFT JOIN provider_events e ON j.kind = 'provider_event.process' AND e.id::text = j.payload->>'providerEventId'
        AND j.operation_key = 'provider_event:' || e.id
      LEFT JOIN payment_attempts ea ON e.type = 'charge.updated' AND e.provider = ea.provider
        AND e.provider_account = ea.provider_account AND e.environment = ea.environment AND e.object_id = ea.provider_object_id
      LEFT JOIN refunds er ON e.type = 'refund.updated' AND e.provider = er.provider
        AND e.provider_account = er.provider_account AND e.environment = er.environment AND e.object_id = er.provider_object_id
      LEFT JOIN refund_reservations event_reservation ON event_reservation.id = er.reservation_id
      LEFT JOIN seller_orders o ON o.id::text = CASE
        WHEN j.kind IN ('order.release_buffer', 'order.response_expiry')
          AND j.operation_key = j.kind || ':' || (j.payload->>'orderId') THEN j.payload->>'orderId'
        WHEN j.kind IN ('revision.settle', 'revision.review') AND EXISTS (SELECT 1 FROM revision_settlements rs
          WHERE rs.id::text = j.payload->>'settlementId' AND rs.seller_order_id::text = j.payload->>'orderId'
            AND (j.operation_key LIKE 'revision.settle:' || rs.id || ':%'
              OR j.operation_key = 'revision.review:' || COALESCE(j.payload->>'attemptId', j.payload->>'reservationId'))) THEN j.payload->>'orderId'
        WHEN op.id IS NOT NULL AND (predecessor.id IS NOT NULL OR
          (j.payload->>'attemptNo' = '1' AND jsonb_typeof(j.payload->'predecessorId') = 'null')) THEN op.subject_id::text
        ELSE COALESCE(a.seller_order_id, expiry.seller_order_id, rr.seller_order_id,
          ea.seller_order_id, event_reservation.seller_order_id)::text END
      LEFT JOIN jobs prior ON j.kind = 'checkout.admit' AND prior.kind = j.kind
        AND prior.id::text = split_part(j.operation_key, ':', 4)
        AND prior.payload->>'sessionId' = j.payload->>'sessionId'
        AND split_part(prior.operation_key, ':', 1) = 'checkout.admit'
        AND split_part(prior.operation_key, ':', 2) = j.payload->>'sessionId'
      LEFT JOIN checkout_sessions s ON j.kind = 'checkout.admit' AND s.id::text = j.payload->>'sessionId'
        AND j.operation_key IN ('checkout.admit:' || s.id, 'checkout.admit:' || s.id || ':continuation:' || prior.id)
      LEFT JOIN approval_terms_revisions v ON j.kind = 'approval.execute' AND v.request_id::text = j.payload->>'requestId'
        AND v.revision::text = j.payload->>'revision' AND jsonb_typeof(j.payload->'revision') = 'number'
        AND j.operation_key = 'approval.execute:' || v.request_id || ':' || v.revision
      LEFT JOIN approval_requests ar ON ar.id = v.request_id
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
