import type { Queryable } from '../../db/pool';
import { requireAnyRole, type Actor } from '../identity/actor';
import { getOrder } from '../orders/repo';
import { cancellationView, shownReason } from '../payments/cancellation-effects';

export const timelineRoles = ['OWN', 'OPS', 'SUP', 'LEAD', 'FIN', 'COMP'] as const;

export async function orderTimeline(db: Queryable, actor: Actor, orderId: string) {
  const order = await getOrder(db, orderId);
  requireAnyRole(actor, timelineRoles, order.marketId);
  const { rows } = await db.query<{ source: string; type: string; actorId: string | null; reason: string | null; at: Date }>(
    `SELECT 'audit' AS source, action AS type, actor_id AS "actorId", reason, at
     FROM audit_events WHERE subject_type = 'seller_order' AND subject_id = $1
     UNION ALL SELECT 'outbox', event_type, NULL, NULL, occurred_at
     FROM outbox WHERE aggregate_type = 'seller_order' AND aggregate_id = $1
     UNION ALL SELECT 'journal', kind, NULL, provider_ref, posted_at FROM journals WHERE seller_order_id = $1
     UNION ALL SELECT 'payment_attempt', 'attempt_' || attempt_no || '_' || status, NULL, provider_object_id, updated_at
     FROM payment_attempts WHERE seller_order_id = $1
     UNION ALL SELECT 'refund', 'refund_' || r.status, NULL, rr.reason, r.updated_at FROM refunds r
       JOIN refund_reservations rr ON rr.id = r.reservation_id WHERE rr.seller_order_id = $1
     ORDER BY at, source, type`, [order.id],
  );
  // A free cancellation is stored as the maker's. Staff see who really cancelled, as both sides do on the order.
  const cancellation = await cancellationView(db, order);
  const entries = rows.map((entry) => (entry.source === 'refund' ? { ...entry, reason: shownReason(cancellation, entry.reason) } : entry));
  return { orderId: order.id, marketId: order.marketId, status: order.status, paymentStatus: order.paymentStatus, entries };
}
