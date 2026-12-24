import { addMs } from '@sah/domain';
import type { Queryable } from '../../db/pool';
import { ORDER_POLICY } from '../../policy';
import { err } from '../../platform/errors';
import { uuid } from './validation';
import { reservationView } from './preorder';
import type { OrderStatus } from './repo';

export interface Revision { clientIntentId: string; makerId: string; offerDigest: string }
export interface OrderSummary {
  sellerOrderId: string;
  makerId: string;
  status: 'held';
  currentStatus: OrderStatus;
  totalMinor: number;
  chargedMinor: number;
  bufferEndsAt: string;
  /** Present only for a dated order: while its capacity is held, the label and the next server deadline. */
  orderType?: 'preorder';
  reservation?: NonNullable<ReturnType<typeof reservationView>>;
}
export interface IntentView {
  clientIntentId: string;
  sessionId: string;
  marketId: string;
  createdAt: string;
  basketDigest: string;
  basketContentsDigest: string;
  paymentMethodRef: string;
  status: 'processing' | 'complete' | 'needs_attention';
  lookup: string;
  orders: OrderSummary[];
  rejected: ({ makerId: string | null; code: string } & Record<string, unknown>)[];
  pendingMakers: string[];
  needsAttention: { makerId: string; status: 'needs_attention'; chargedMinor: 0 }[];
  revises?: Revision;
  revisedBy?: Revision[];
}

export interface SessionRow {
  id: string;
  clientIntentId: string;
  customerId: string;
  marketId: string;
  bodyDigest: string;
  basketDigest: string;
  basketContentsDigest: string;
  termsDigests: string[];
  paymentMethodRef: string;
  createdAt: Date;
  processingReceipt: IntentView | null;
  revisesSessionId: string | null;
  revisesMakerId: string | null;
  revisesOfferDigest: string | null;
  repeatOfSessionId: string | null;
}

export const SESSION_COLUMNS = `s.id, s.client_intent_id AS "clientIntentId", s.market_id AS "marketId",
  s.customer_id AS "customerId", s.body_digest AS "bodyDigest", s.basket_digest AS "basketDigest",
  s.basket_contents_digest AS "basketContentsDigest", s.terms_digests AS "termsDigests",
  s.payment_method_ref AS "paymentMethodRef", s.created_at AS "createdAt", s.processing_receipt AS "processingReceipt",
  s.revises_session_id AS "revisesSessionId", s.revises_maker_id AS "revisesMakerId",
  s.revises_offer_digest AS "revisesOfferDigest", s.repeat_of_session_id AS "repeatOfSessionId"`;

export function lookupFor(clientIntentId: string): string {
  return `/v1/checkout-intents/${clientIntentId}`;
}

export async function findIntent(db: Queryable, customerId: string, clientIntentId: string): Promise<SessionRow | undefined> {
  const { rows } = await db.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM checkout_sessions s WHERE customer_id = $1 AND client_intent_id = $2`,
    [customerId, clientIntentId],
  );
  return rows[0];
}

export async function loadSession(db: Queryable, id: string): Promise<SessionRow> {
  const { rows } = await db.query<SessionRow>(`SELECT ${SESSION_COLUMNS} FROM checkout_sessions s WHERE id = $1`, [id]);
  if (!rows[0]) throw err.notFound('intent_not_found');
  return rows[0];
}

interface ChildViewRow {
  makerId: string | null;
  status: 'pending' | 'admitted' | 'rejected' | 'needs_attention';
  outcome: ({ code: string } & Record<string, unknown>) | null;
  orderId: string | null;
  currentStatus: OrderStatus | null;
  totalMinor: number | null;
  chargedMinor: number;
  bufferEndsAt: Date | null;
  orderType: 'ready' | 'preorder' | 'custom' | null;
  responseDeadlineAt: Date | null;
  retryDeadlineAt: Date | null;
}

export async function intentView(db: Queryable, session: SessionRow): Promise<IntentView> {
  // What was charged for the order itself. An extra payment of an agreed change is shown with that change (P03-07).
  const { rows } = await db.query<ChildViewRow>(
    `SELECT c.maker_id AS "makerId", c.status, c.outcome, o.id AS "orderId",
      o.status AS "currentStatus", o.total_minor AS "totalMinor", o.buffer_ends_at AS "bufferEndsAt",
      o.order_type AS "orderType", o.response_deadline_at AS "responseDeadlineAt", o.retry_deadline_at AS "retryDeadlineAt",
      COALESCE((SELECT sum(amount_minor) FROM payment_attempts
        WHERE seller_order_id = o.id AND status = 'succeeded' AND currency = o.currency
          AND to_jsonb(payment_attempts)->>'revision_settlement_id' IS NULL), 0) AS "chargedMinor"
     FROM checkout_children c LEFT JOIN seller_orders o ON o.id = c.seller_order_id
     WHERE c.session_id = $1 ORDER BY c.maker_id, c.child_key`,
    [session.id],
  );
  const view: IntentView = {
    clientIntentId: session.clientIntentId, sessionId: session.id, marketId: session.marketId,
    createdAt: session.createdAt.toISOString(), paymentMethodRef: session.paymentMethodRef, basketDigest: session.basketDigest,
    basketContentsDigest: session.basketContentsDigest, lookup: lookupFor(session.clientIntentId),
    status: 'complete', orders: [], rejected: [], pendingMakers: [], needsAttention: [],
  };
  for (const row of rows) {
    switch (row.status) {
      case 'pending':
        if (row.makerId) view.pendingMakers.push(row.makerId);
        break;
      case 'needs_attention':
        if (row.makerId) view.needsAttention.push({ makerId: row.makerId, status: 'needs_attention', chargedMinor: 0 });
        break;
      case 'rejected':
        view.rejected.push({ makerId: row.makerId, ...(row.outcome ?? { code: 'checkout_rejected' }) });
        break;
      case 'admitted':
        if (!row.makerId || !row.orderId || !row.currentStatus || row.totalMinor === null || !row.bufferEndsAt) {
          throw new Error('An admitted child is missing its order');
        }
        view.orders.push({
          sellerOrderId: row.orderId, makerId: row.makerId, status: 'held', currentStatus: row.currentStatus,
          totalMinor: row.totalMinor, chargedMinor: row.chargedMinor, bufferEndsAt: row.bufferEndsAt.toISOString(),
          ...(row.orderType === 'preorder' ? {
            orderType: 'preorder' as const,
            reservation: reservationView({ orderType: row.orderType ?? undefined, status: row.currentStatus, bufferEndsAt: row.bufferEndsAt,
              responseDeadlineAt: row.responseDeadlineAt, retryDeadlineAt: row.retryDeadlineAt }),
          } : {}),
        });
        break;
    }
  }
  if (view.pendingMakers.length) view.status = 'processing';
  else if (view.needsAttention.length) view.status = 'needs_attention';

  if (session.revisesSessionId && session.revisesMakerId && session.revisesOfferDigest) {
    const parent = await loadSession(db, session.revisesSessionId);
    view.revises = { clientIntentId: parent.clientIntentId, makerId: session.revisesMakerId, offerDigest: session.revisesOfferDigest };
  }
  const revisions = await db.query<Revision>(
    `SELECT client_intent_id AS "clientIntentId", revises_maker_id AS "makerId", revises_offer_digest AS "offerDigest"
     FROM checkout_sessions WHERE revises_session_id = $1 ORDER BY revises_maker_id`,
    [session.id],
  );
  if (revisions.rowCount) view.revisedBy = revisions.rows;
  return view;
}

export async function intentViewById(db: Queryable, sessionId: string): Promise<IntentView> {
  return intentView(db, await loadSession(db, sessionId));
}

export async function getIntent(db: Queryable, customerId: string, clientIntentId: string): Promise<IntentView> {
  const session = await findIntent(db, customerId, clientIntentId);
  if (!session) throw err.notFound('intent_not_found');
  return intentView(db, session);
}

export async function listIntents(db: Queryable, customerId: string, input: { cursor?: string; limit?: number }) {
  const limit = input.limit ?? 20;
  const pieces = input.cursor?.split('|') ?? [];
  const [at, id] = pieces;
  if (input.cursor && (pieces.length !== 2 || !at || !/^\d{4}-\d{2}-\d{2}T/.test(at)
    || !Number.isFinite(Date.parse(at)) || !uuid.safeParse(id).success)) throw err.invalid('invalid_checkout_cursor');
  const { rows } = await db.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM checkout_sessions s
     WHERE customer_id = $1 AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
     ORDER BY created_at DESC, id DESC LIMIT $4`,
    [customerId, at ?? null, id ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  const intents = [];
  for (const session of page) intents.push(await intentView(db, session));
  const last = page.at(-1);
  return { intents, nextCursor: rows.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null };
}

export async function recentIntents(db: Queryable, customerId: string, basketDigest: string, now: Date) {
  const since = addMs(now, -ORDER_POLICY.duplicateWindowMs);
  const { rows } = await db.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM checkout_sessions s
     WHERE s.customer_id = $1 AND s.basket_digest = $2 AND s.created_at > $3
       AND EXISTS (SELECT 1 FROM checkout_children c WHERE c.session_id = s.id
         AND c.status IN ('pending', 'admitted', 'needs_attention'))
     ORDER BY s.created_at DESC, s.id DESC`,
    [customerId, basketDigest, since],
  );
  const matches = [];
  for (const session of rows) matches.push(await intentView(db, session));
  return { matches, since, serverNow: now };
}
