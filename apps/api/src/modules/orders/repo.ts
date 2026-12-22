import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';

export type OrderStatus = 'held' | 'maker_pending' | 'accepted' | 'confirmed' | 'completed' | 'canceled' | 'declined' | 'expired';
export type PaymentStatus = 'none' | 'processing' | 'succeeded' | 'definite_failure' | 'unknown' | 'action_required';
export const TERMINAL_STATUSES: OrderStatus[] = ['completed', 'canceled', 'declined', 'expired'];

export interface OrderRow {
  id: string; sessionId: string; marketId: string; makerId: string; customerId: string;
  orderType: 'ready' | 'preorder' | 'custom'; status: OrderStatus; paymentStatus: PaymentStatus; cancelRequestedAt: Date | null; cancelReason: string | null;
  method?: 'pickup' | 'delivery'; dispatchedAt?: Date | null; terms?: { fulfillment?: import('./offers').OfferTerms['fulfillment'] };
  currency: string; netProductMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number; totalMinor: number;
  commissionBps: number; commissionMinor: number; makerPayableMinor: number;
  bufferEndsAt: Date; responseDeadlineAt: Date | null; retryDeadlineAt: Date | null; paymentOperationId: string | null;
  acceptedAt: Date | null; confirmedAt: Date | null; completedAt: Date | null; version: number; createdAt: Date;
}

const COLUMNS = `id, session_id AS "sessionId", market_id AS "marketId", maker_id AS "makerId", customer_id AS "customerId",
  method, dispatched_at AS "dispatchedAt", terms, order_type AS "orderType", status, payment_status AS "paymentStatus", cancel_requested_at AS "cancelRequestedAt", cancel_reason AS "cancelReason",
  currency, net_product_minor AS "netProductMinor", service_fee_minor AS "serviceFeeMinor", delivery_minor AS "deliveryMinor",
  tax_minor AS "taxMinor", total_minor AS "totalMinor", commission_bps AS "commissionBps", commission_minor AS "commissionMinor",
  maker_payable_minor AS "makerPayableMinor", buffer_ends_at AS "bufferEndsAt", response_deadline_at AS "responseDeadlineAt",
  retry_deadline_at AS "retryDeadlineAt", payment_operation_id AS "paymentOperationId", accepted_at AS "acceptedAt",
  confirmed_at AS "confirmedAt", completed_at AS "completedAt", version, created_at AS "createdAt"`;

export async function getOrder(db: Queryable, id: string): Promise<OrderRow> {
  const r = await db.query<OrderRow>(`SELECT ${COLUMNS} FROM seller_orders WHERE id = $1`, [id]);
  if (!r.rowCount) throw err.notFound('order_not_found');
  return r.rows[0];
}

/** Established order: order → payment attempt if used → reservation identity and rows → ascending stock. */
export async function lockOrder(tx: Tx, id: string): Promise<OrderRow> {
  const r = await tx.query<OrderRow>(`SELECT ${COLUMNS} FROM seller_orders WHERE id = $1 FOR UPDATE`, [id]);
  if (!r.rowCount) throw err.notFound('order_not_found');
  return r.rows[0];
}

const UPDATABLE = new Set(['status', 'payment_status', 'cancel_requested_at', 'cancel_reason', 'response_deadline_at', 'retry_deadline_at',
  'payment_operation_id', 'accepted_at', 'confirmed_at', 'completed_at', 'terminal_at', 'dispatched_at']);

export async function updateOrder(tx: Tx, id: string, fields: Record<string, unknown>): Promise<OrderRow> {
  const keys = Object.keys(fields);
  for (const k of keys) if (!UPDATABLE.has(k)) throw new Error(`seller_orders.${k} is not updatable`);
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  await tx.query(`UPDATE seller_orders SET ${sets.join(', ')}, version = version + 1 WHERE id = $1`, [id, ...keys.map((k) => fields[k])]);
  return getOrder(tx, id);
}

export async function getOrderItems(db: Queryable, orderId: string) {
  const r = await db.query(
    `SELECT id AS "lineId", listing_id AS "listingId", listing_version_id AS "listingVersionId", stock_item_id AS "stockItemId", title, quantity,
            unit_price_minor AS "unitPriceMinor", net_minor AS "netMinor", ingredients, allergens_declared AS "allergensDeclared", cross_contact AS "crossContact"
     FROM item_snapshots WHERE seller_order_id = $1 ORDER BY id`,
    [orderId],
  );
  return r.rows;
}

export async function makerPersonId(db: Queryable, makerId: string): Promise<string> {
  return (await db.query<{ person_id: string }>(`SELECT person_id FROM makers WHERE id = $1`, [makerId])).rows[0].person_id;
}

/** Scoped access: customer of the order, or its maker once the buffer has released it. Everyone else gets 404. */
export async function resolveViewer(db: Queryable, order: OrderRow, actor: Actor): Promise<'customer' | 'maker'> {
  if (order.customerId === actor.personId) return 'customer';
  if (order.responseDeadlineAt && order.status !== 'held' && (await makerPersonId(db, order.makerId)) === actor.personId) return 'maker';
  throw err.notFound('order_not_found');
}
