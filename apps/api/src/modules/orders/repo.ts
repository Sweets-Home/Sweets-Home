import { allocateLargestRemainder, applyBps, MAKER_RATE_SCHEDULE_VERSION, rateFor, type MakerPlan } from '@sah/domain';
import { isDeepStrictEqual } from 'node:util';
import type { Queryable, Tx } from '../../db/pool';
import { ORDER_POLICY, PAYMENT_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { enqueueJob } from '../../platform/jobs';
import type { Actor } from '../identity/actor';
import { releaseRevisionHolds } from '../inventory/slots';
import { lockPair } from '../ledger/tiers/qualification';
import { keyAt, weekScope } from '../ledger/tiers/weeks';
import { TIER_SCOPES } from '../markets/tier-policy';
import { acquisitionYearAt, entitlementAt } from './plan-facts';

export type OrderStatus = 'held' | 'maker_pending' | 'accepted' | 'confirmed' | 'completed' | 'canceled' | 'declined' | 'expired';
export type PaymentStatus = 'none' | 'processing' | 'succeeded' | 'definite_failure' | 'unknown' | 'action_required';
export const TERMINAL_STATUSES: OrderStatus[] = ['completed', 'canceled', 'declined', 'expired'];

export interface OrderRow {
  id: string; sessionId: string; marketId: string; makerId: string; customerId: string;
  orderType: 'ready' | 'preorder' | 'custom'; status: OrderStatus; paymentStatus: PaymentStatus; cancelRequestedAt: Date | null; cancelReason: string | null;
  method?: 'pickup' | 'delivery'; dispatchedAt?: Date | null; terms?: { fulfillment?: import('./offers').OfferTerms['fulfillment']; quote?: import('./quotes').QuoteReference };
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
  const order = await getOrder(tx, id);
  if (fields.status === 'confirmed') await linkInquiry(tx, order);
  // An order that ends, leaves or is being cancelled cannot change any more, so an open proposal ends with it (P03-06).
  const ended = fields.terminal_at ?? fields.dispatched_at ?? fields.cancel_requested_at;
  if (ended && order.confirmedAt && await revisionsReady(tx)) {
    await closeProposal(tx, order, 'canceled', { actorId: null, now: ended as Date });
    await wakeSettlement(tx, order, ended as Date);
  }
  return order;
}

/** An agreed change is judged again when its order ends, leaves or is being cancelled (P03-07). The worker decides; nothing is sent here. */
async function wakeSettlement(tx: Tx, order: OrderRow, now: Date): Promise<void> {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT s.id FROM revision_settlements s JOIN order_revisions r ON r.id = s.revision_id WHERE s.seller_order_id = $1 AND r.state = 'settling'`, [order.id]);
  for (const { id } of rows) {
    await enqueueJob(tx, { kind: 'revision.settle', operationKey: `revision.settle:${id}:order:${order.version}`,
      payload: { orderId: order.id, settlementId: id }, dueAt: now, now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
  }
}

/** False only on a database from before migration 028, on which the P03-01 upgrade suite runs today's code. */
export async function revisionsReady(db: Queryable): Promise<boolean> {
  return (await db.query<{ ready: boolean }>("SELECT to_regclass('order_revisions') IS NOT NULL AS ready")).rows[0].ready;
}

/**
 * SQL that leaves out a refund for less food that failed at the bank and is no longer owed (`refund_dropped`, migration 037). Empty on a
 * database from before that migration.
 */
export async function withoutDropped(db: Queryable, reservationId: string): Promise<string> {
  const { rows: [{ ready }] } = await db.query<{ ready: boolean }>("SELECT to_regprocedure('refund_dropped(uuid)') IS NOT NULL AS ready");
  return ready ? `AND NOT refund_dropped(${reservationId})` : '';
}

/**
 * Ends the order's open proposal, if it has one, and gives back exactly the extra work and stock it held (P03-06). One past its deadline
 * is recorded as expired. A version both sides approved is `settling` and is never touched here: its extras stay until the result of its
 * payment is known. The caller holds the order.
 */
export async function closeProposal(
  tx: Tx, order: Pick<OrderRow, 'id' | 'marketId'>, state: 'rejected' | 'expired' | 'superseded' | 'canceled', by: { actorId: string | null; now: Date },
): Promise<void> {
  const { rows: [closed] } = await tx.query<{ id: string; version: number; state: string }>(
    `UPDATE order_revisions SET state = CASE WHEN deadline_at <= $3 THEN 'expired' ELSE $2 END, resolved_at = $3
     WHERE seller_order_id = $1 AND state = 'proposed' RETURNING id, version, state`, [order.id, state, by.now]);
  if (!closed) return;
  await releaseRevisionHolds(tx, { revisionId: closed.id, now: by.now });
  await recordAudit(tx, { actorId: by.actorId, action: 'order.change_closed', subjectType: 'order_revision', subjectId: closed.id, marketId: order.marketId,
    after: { orderId: order.id, version: closed.version, state: closed.state }, at: by.now });
}

/**
 * Whether the quote an order was made from is still the agreed one (P03-05): the inquiry's current version, with the terms the customer
 * consented to, and no other order made from it. The caller holds the order. This takes the inquiry, which every new version also takes,
 * so the answer holds until the transaction ends. An order without a quote is not concerned.
 */
export async function lockAgreedQuote(tx: Tx, order: Pick<OrderRow, 'terms'>): Promise<boolean> {
  const quote = order.terms?.quote;
  if (!quote) return true;
  await tx.query('SELECT id FROM inquiries WHERE id = $1 FOR UPDATE', [quote.inquiryId]);
  const { rowCount } = await tx.query(
    `SELECT 1 FROM inquiries i JOIN quote_versions q ON q.inquiry_id = i.id AND q.version = i.current_quote_version
     WHERE i.id = $1 AND i.seller_order_id IS NULL AND q.id = $2 AND q.terms_digest = $3`, [quote.inquiryId, quote.quoteVersionId, quote.termsDigest]);
  return rowCount === 1;
}

/** The inquiry points to its order only from the transaction that confirms it, so its conversation is never locked by an order that fails. */
async function linkInquiry(tx: Tx, order: OrderRow): Promise<void> {
  const quote = order.terms?.quote;
  if (!quote) return;
  const linked = await tx.query('UPDATE inquiries SET seller_order_id = $2, version = version + 1 WHERE id = $1 AND seller_order_id IS NULL', [quote.inquiryId, order.id]);
  if (linked.rowCount !== 1) throw err.conflict('inquiry_converted');
}

/** Resolved by P05-06 for this capture. Later marketplace benefits use separate adjustments. */
export type ConfirmationDecision = {
  attemptId: string; at: Date; policyId: string; entitlementId: string; plan: MakerPlan;
} & (
  | { source: 'marketplace'; bps: 1600 }
  | { source: 'acquired'; bps: 800 | 1000; acquisitionId: string; acquisitionVersion: number; milestoneId: string | null }
);

async function checkCapture(tx: Tx, order: OrderRow, decision: ConfirmationDecision) {
  const result = await tx.query(`
    SELECT 1 FROM payment_attempts a JOIN operations op ON op.id=a.operation_id
    WHERE a.id=$1 AND a.seller_order_id=$2 AND a.operation_id=$3 AND a.currency=$4
      AND op.subject_id=$2 AND op.kind='order.payment' AND op.status='pending'
      AND a.provider='fake' AND a.environment='test' AND a.provider_object_id IS NOT NULL
      AND op.created_at<=$5 AND op.created_at<=a.created_at AND a.created_at<=a.dispatched_at
      AND a.status='succeeded' AND a.dispatched_at<=$5 AND a.resolved_at=$5
      AND ((a.credit_reservation_id IS NULL AND a.amount_minor=$6) OR EXISTS (
        SELECT 1 FROM mixed_order_credit c WHERE c.id=a.credit_reservation_id AND c.seller_order_id=$2
          AND c.cash_due_minor=a.amount_minor AND c.mixed_account=a.provider_account
          AND NOT EXISTS (SELECT 1 FROM credit_tender_returns t WHERE t.reservation_id=c.id)))
      AND NOT EXISTS (SELECT 1 FROM refund_reservations r WHERE r.payment_attempt_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM owed_remedies r WHERE r.seller_order_id=$2)
    FOR UPDATE OF a`, [decision.attemptId, order.id, order.paymentOperationId, order.currency, decision.at, order.totalMinor]);
  if (!result.rowCount) throw err.conflict('confirmation_capture_mismatch');
}

// A correction or merge can commit while payment holds only the order lock.
// Compare the locked holder to the entire history visible at confirmation.
// A merged buyer belongs to the surviving pair from its joining revision only.
async function confirmationPair(tx: Tx, order: OrderRow, at: Date) {
  const current = await lockPair(tx, order);
  const { rows } = await tx.query<{
    id: string; makerId: string | null; customerId: string; version: number; complete: boolean;
  }>(`SELECT a.acquisition_id AS id,e.maker_id AS "makerId",e.customer_id AS "customerId",e.version,
       (e.known=e.version AND c.created_at<=$2) AS complete
     FROM acquisition_accounts a JOIN customer_acquisitions c ON c.id=a.acquisition_id
     JOIN LATERAL (
       SELECT maker_id,customer_id,version,count(*) OVER () AS known
       FROM acquisition_events WHERE acquisition_id=a.acquisition_id AND at<=$2
       ORDER BY version DESC LIMIT 1
     ) e ON e.version>=a.added_version
     WHERE a.customer_id=$1`, [order.customerId, at]);
  const active = rows.filter(row => row.makerId !== null);
  const prior = active[0];
  if (rows.some(row => !row.complete) || active.length > 1 || prior?.id !== current?.id
    || prior?.version !== current?.version || prior?.customerId !== current?.customerId
    || prior?.makerId !== current?.makerId) throw err.conflict('commission_acquisition_changed');
  return prior;
}

// Match P05-08's historical admission check at PostgreSQL precision. Scheduled
// starts use the confirmation week's zone. Immediate changes use an absolute instant.
async function checkPolicy(tx: Tx, order: OrderRow, decision: ConfirmationDecision) {
  const week = await weekScope(tx, await keyAt(tx, order.makerId, decision.at));
  const { rows: [policy] } = await tx.query<{ id: string }>(`
    SELECT p.id FROM markets m JOIN tier_policies p ON p.scope_id=CASE p.scope_type
      WHEN 'local_area' THEN m.id::text WHEN 'region' THEN m.country||'-'||m.region
      WHEN 'country' THEN m.country WHEN 'global' THEN 'global' END
    CROSS JOIN LATERAL (SELECT CASE WHEN p.immediate_exception THEN p.effective_at
      ELSE (p.effective_at AT TIME ZONE p.timezone) AT TIME ZONE $2 END AS starts) t
    WHERE m.id=$1 AND p.created_at<=$3 AND t.starts<=$3
    ORDER BY array_position($4::text[],p.scope_type),t.starts DESC,p.version DESC LIMIT 1`,
  [week.marketId, week.timezone, decision.at, TIER_SCOPES]);
  if (policy?.id !== decision.policyId || week.currency !== order.currency) throw err.conflict('commission_policy_changed');
}

async function checkRate(tx: Tx, order: OrderRow, decision: ConfirmationDecision) {
  const current = await confirmationPair(tx, order, decision.at);
  const plan = await entitlementAt(tx, order.makerId, decision.at);
  if (plan.status !== 'resolved' || plan.id !== decision.entitlementId || plan.plan !== decision.plan || !decision.policyId) {
    throw err.conflict('commission_evidence_changed');
  }
  await checkPolicy(tx, order, decision);
  if (decision.source === 'acquired') {
    if (current?.makerId !== order.makerId || current.id !== decision.acquisitionId
      || current.version !== decision.acquisitionVersion) throw err.conflict('commission_acquisition_changed');
    const pair = await acquisitionYearAt(tx, { acquisitionId: decision.acquisitionId,
      makerId: order.makerId, customerId: order.customerId }, decision.at);
    if (pair.status !== 'resolved' || pair.acquisitionVersion !== decision.acquisitionVersion
      || pair.milestoneId !== decision.milestoneId || decision.bps !== rateFor({
        pair: true, year: pair.year, plan: plan.plan, productMinor: order.netProductMinor,
      }).bps) throw err.conflict('commission_acquisition_changed');
  } else if (current?.makerId === order.makerId) {
    throw err.conflict('commission_acquisition_changed');
  } else if (decision.source !== 'marketplace' || decision.bps !== ORDER_POLICY.marketplaceCommissionBps) {
    throw err.conflict('commission_rate_invalid');
  }
}

// item_snapshots stays append-only. Use the same listing-ID tie breaker as priceMaker,
// then key the final allocations by the immutable order line IDs.
async function confirmationLines(tx: Tx, order: OrderRow, commissionMinor: number) {
  const { rows } = await tx.query<{
    id: string; listing: string; net: number; fee: number; estimate: number; valid: boolean;
  }>(`SELECT i.id,i.listing_id AS listing,i.net_minor AS net,i.service_fee_minor AS fee,i.commission_minor AS estimate,
       (i.gross_minor=i.quantity::bigint*i.unit_price_minor AND i.gross_minor=i.net_minor::bigint+i.discount_minor
        AND least(i.unit_price_minor,i.net_minor,i.discount_minor,i.service_fee_minor)>=0
        AND l.maker_id=$2 AND l.market_id=$3 AND v.listing_id=i.listing_id AND v.currency=$4) AS valid
     FROM item_snapshots i JOIN listings l ON l.id=i.listing_id JOIN listing_versions v ON v.id=i.listing_version_id
     WHERE i.seller_order_id=$1 ORDER BY i.listing_id`, [order.id, order.makerId, order.marketId, order.currency]);
  if (!rows.length || rows.some(row => !row.valid) || new Set(rows.map(r => r.listing)).size !== rows.length
    || rows.reduce((sum, r) => sum + r.net, 0) !== order.netProductMinor
    || rows.reduce((sum, r) => sum + r.fee, 0) !== order.serviceFeeMinor
    || order.commissionBps !== ORDER_POLICY.marketplaceCommissionBps || order.commissionMinor !== applyBps(order.netProductMinor, order.commissionBps)) {
    throw err.conflict('commission_basis_invalid');
  }
  const weights = rows.map(r => ({ id: r.listing, weight: r.net }));
  const original = allocateLargestRemainder(order.commissionMinor, weights);
  if (rows.some(r => original.get(r.listing) !== r.estimate)) throw err.conflict('commission_estimate_invalid');
  const applied = allocateLargestRemainder(commissionMinor, weights);
  return rows.map(r => ({ lineId: r.id, basisMinor: r.net, commissionMinor: applied.get(r.listing)! }));
}

/**
 * Internal replacement for the confirmation update only, after verified fake success,
 * locked eligibility and capacity commitment. P05-06 must post and create the payable
 * with the returned order in this same transaction, rolling back on any error.
 */
export async function writeConfirmationSplit(tx: Tx, expected: OrderRow, resolved: ConfirmationDecision) {
  const decision = structuredClone(resolved);
  // A checked-out PoolClient alone does not guarantee an open transaction.
  await tx.query('SAVEPOINT confirmation_split');
  const order = await lockOrder(tx, expected.id);
  if (!isDeepStrictEqual(order, expected)) throw err.conflict('stale_version', { version: order.version });
  if (order.status !== 'accepted' || order.confirmedAt || order.completedAt || order.cancelRequestedAt || order.cancelReason
    || !order.acceptedAt || !order.paymentOperationId || !['processing', 'unknown', 'action_required'].includes(order.paymentStatus)
    || !Number.isFinite(+decision.at) || decision.at < order.acceptedAt
    || (order.retryDeadlineAt && decision.at >= order.retryDeadlineAt)) throw err.conflict('order_not_confirmable');
  await checkCapture(tx, order, decision);
  await checkRate(tx, order, decision);
  const commissionMinor = applyBps(order.netProductMinor, decision.bps);
  const lines = await confirmationLines(tx, order, commissionMinor);
  const { rows: [confirmed] } = await tx.query<OrderRow>(`
    UPDATE seller_orders SET status='confirmed',payment_status='succeeded',confirmed_at=$3,
      retry_deadline_at=NULL,commission_bps=$4,commission_minor=$5,
      maker_payable_minor=net_product_minor-$5+delivery_minor,version=version+1
    WHERE id=$1 AND version=$2 AND status='accepted' AND confirmed_at IS NULL AND terminal_at IS NULL
      AND cancel_requested_at IS NULL AND payment_operation_id=$6
      AND NOT EXISTS (SELECT 1 FROM commission_snapshots WHERE seller_order_id=$1)
    RETURNING ${COLUMNS}`, [order.id, order.version, decision.at, decision.bps, commissionMinor, order.paymentOperationId]);
  if (!confirmed) throw err.conflict('order_not_confirmable');
  await linkInquiry(tx, confirmed);
  const pair = decision.source === 'acquired' ? decision : null;
  const { rows: [snapshot] } = await tx.query<{ id: string }>(`
    INSERT INTO commission_snapshots(seller_order_id,maker_id,market_id,customer_id,currency,source,acquisition_id,
      acquisition_version,milestone_id,plan,entitlement_id,policy_id,rate_schedule_version,applied_bps,basis_minor,
      commission_minor,delivery_minor,maker_payable_minor,estimate_bps,estimate_commission_minor,decided_at,recorded_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$21) RETURNING id`,
  [order.id, order.makerId, order.marketId, order.customerId, order.currency, decision.source, pair?.acquisitionId,
    pair?.acquisitionVersion, pair?.milestoneId, decision.plan, decision.entitlementId, decision.policyId,
    MAKER_RATE_SCHEDULE_VERSION, decision.bps, order.netProductMinor, commissionMinor, order.deliveryMinor,
    confirmed.makerPayableMinor, order.commissionBps, order.commissionMinor, decision.at]);
  await tx.query(`INSERT INTO commission_snapshot_lines(snapshot_id,line_id,basis_minor,commission_minor)
    SELECT $1,x."lineId",x."basisMinor",x."commissionMinor" FROM jsonb_to_recordset($2)
      AS x("lineId" uuid,"basisMinor" int,"commissionMinor" int)`, [snapshot.id, JSON.stringify(lines)]);
  await tx.query('RELEASE SAVEPOINT confirmation_split');
  return { order: confirmed, snapshotId: snapshot.id, lines };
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
