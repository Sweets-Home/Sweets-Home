import { applyBps } from '@sah/domain';
import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { query, type TxContext } from '../../http/command';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import type { RouteModule } from '../../routes';
import { addressDigest, recordDeliveryTerms } from '../fulfillment/pricing';
import { commitRevisionExtras, releaseRevisionHolds, setCommittedWork } from '../inventory/slots';
import { leftoversOf } from '../inventory/stock';
import { postRevisionApplied } from '../ledger/postings';
import { appliedChanges } from '../reconciliation/money-trail';
import { activeTerms, extrasNeeded, originalTerms, workOf, type AgreementTerms } from './amendments';
import { getOrder, getOrderItems, makerPersonId, resolveViewer, revisionsReady, type OrderRow } from './repo';
import { uuid } from './validation';

// P03-08 · The binding agreement and its invoices (R11.02, R11.03, R14).
//
// Invoice 1 is the order as it was paid. An agreed change whose money has moved adds the next one and never touches those before it. The
// invoice, the work and food reserved for it, where it goes, the split of the difference and the state of the change are written together or
// not at all. The order, its first payment, the maker's payable and the commission record keep their original figures.

export const INVOICE_LABELS = {
  original: { en: 'Original invoice', ar: 'الفاتورة الأصلية' }, revised: { en: 'Revised invoice', ar: 'الفاتورة المعدّلة' },
} as const;

type Totals = AgreementTerms['totals'];
type InvoiceLine = Omit<AgreementTerms['lines'][number], 'workUnits' | 'stockItemId'>;
interface InvoiceRow extends Omit<Totals, 'productMinor'> {
  id: string | null; version: number; netProductMinor: number; lines: InvoiceLine[]; revisionId: string | null; currency: string;
  oldTotalMinor: number | null; deltaMinor: number; operationId: string | null; issuedAt: Date;
}

/** What the kitchen counts is the maker's own business, and nobody's invoice. */
const invoiceLines = (terms: Pick<AgreementTerms, 'lines'>): InvoiceLine[] => terms.lines.map(({ workUnits: _w, stockItemId: _s, ...line }) => line);

/** Invoice 1, read from the order as it was confirmed. Nothing it reads can change afterwards, so it is the same whenever it is first written. */
async function originalInvoice(db: Queryable, order: OrderRow): Promise<InvoiceRow> {
  return {
    id: null, version: 1, revisionId: null, oldTotalMinor: null, deltaMinor: 0, operationId: null, currency: order.currency, issuedAt: order.confirmedAt!,
    lines: invoiceLines(await originalTerms(db, order)), netProductMinor: order.netProductMinor, serviceFeeMinor: order.serviceFeeMinor,
    deliveryMinor: order.deliveryMinor, taxMinor: order.taxMinor, totalMinor: order.totalMinor,
  };
}

const INVOICES = `SELECT i.id, i.version, i.revision_id AS "revisionId", i.old_total_minor AS "oldTotalMinor", i.delta_minor AS "deltaMinor", s.operation_id AS "operationId",
    i.currency, i.issued_at AS "issuedAt", i.lines, i.net_product_minor AS "netProductMinor", i.service_fee_minor AS "serviceFeeMinor",
    i.delivery_minor AS "deliveryMinor", i.tax_minor AS "taxMinor", i.total_minor AS "totalMinor"
  FROM order_invoices i LEFT JOIN revision_settlements s ON s.revision_id = i.revision_id WHERE i.seller_order_id = $1`;

async function insertInvoice(tx: Tx, order: OrderRow, row: InvoiceRow, link: { previousId: string; originalId: string; customerId: string; makerPersonId: string } | null, now: Date): Promise<string> {
  const { rows: [{ id }] } = await tx.query<{ id: string }>(
    `INSERT INTO order_invoices (seller_order_id, maker_id, market_id, customer_id, version, revision_id, previous_invoice_id, original_invoice_id, lines,
       customer_approved_by, maker_approved_by, currency, net_product_minor, service_fee_minor, delivery_minor, tax_minor, total_minor, old_total_minor, delta_minor, issued_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) RETURNING id`,
    [order.id, order.makerId, order.marketId, order.customerId, row.version, row.revisionId, link?.previousId ?? null, link?.originalId ?? null, JSON.stringify(row.lines),
      link?.customerId ?? null, link?.makerPersonId ?? null, row.currency, row.netProductMinor, row.serviceFeeMinor, row.deliveryMinor, row.taxMinor, row.totalMinor,
      row.oldTotalMinor, row.deltaMinor, row.issuedAt, now]);
  return id;
}

/** The order's agreement record, with invoice 1, made the first time something needs it. The caller holds the order. */
export async function ensureAgreement(tx: Tx, order: OrderRow, now: Date): Promise<{ activeVersion: number; windowId: string | null }> {
  const read = async () => (await tx.query<{ activeVersion: number; windowId: string | null }>(
    `SELECT active_invoice_version AS "activeVersion", current_window_id AS "windowId" FROM order_agreements WHERE seller_order_id = $1 FOR UPDATE`, [order.id])).rows[0];
  const found = await read();
  if (found) return found;
  if (!order.confirmedAt) throw err.conflict('invoice_not_available', { status: order.status });
  await insertInvoice(tx, order, await originalInvoice(tx, order), null, now);
  await tx.query(`INSERT INTO order_agreements (seller_order_id, maker_id, market_id, customer_id, active_invoice_version, created_at, updated_at) VALUES ($1, $2, $3, $4, 1, $5, $5)`,
    [order.id, order.makerId, order.marketId, order.customerId, now]);
  return read();
}

// ---- making a change the agreement ---------------------------------------------------------------------------------------

export interface PaidChange { revisionId: string; version: number; baseVersion: number; amountMinor: number; base: AgreementTerms; proposed: AgreementTerms }

const stockOf = (terms: AgreementTerms) => terms.lines.flatMap((line) => (line.stockItemId ? [line.stockItemId] : []));
/** Every stock item and slot an activation can touch, to lock in one sorted step before anything else is decided. */
export async function activationResources(db: Queryable, order: OrderRow, change: PaidChange): Promise<{ stockItemIds: string[]; slotIds: string[] }> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT slot_id AS id FROM slot_holds WHERE seller_order_id = $1 AND state <> 'released'
     UNION SELECT slot_id FROM revision_holds WHERE seller_order_id = $1 AND state <> 'released' AND slot_id IS NOT NULL`, [order.id]);
  return { stockItemIds: [...new Set([...stockOf(change.base), ...stockOf(change.proposed)])], slotIds: rows.map((row) => row.id) };
}

/**
 * Makes a paid change the agreement. Returns null, or why it could not: then nothing of it may be kept, and the caller undoes this step.
 * The caller holds the order, its payment, the resources above and the maker, and has decided that the change may still take effect.
 */
export async function activateChange(tx: Tx, order: OrderRow, change: PaidChange, now: Date): Promise<string | null> {
  const { base, proposed, revisionId } = change;
  const agreement = await ensureAgreement(tx, order, now);
  const { rows: invoices } = await tx.query<InvoiceRow & { id: string }>(`${INVOICES} AND i.version = ANY($2::int[]) ORDER BY i.version`, [order.id, [1, agreement.activeVersion]]);
  const [original, previous] = [invoices[0], invoices[invoices.length - 1]];
  const inForce: Totals = { productMinor: previous.netProductMinor, serviceFeeMinor: previous.serviceFeeMinor, deliveryMinor: previous.deliveryMinor, taxMinor: previous.taxMinor, totalMinor: previous.totalMinor };
  if (change.baseVersion !== agreement.activeVersion || (Object.keys(inForce) as (keyof Totals)[]).some((key) => inForce[key] !== base.totals[key])) return 'agreement_changed';

  const extras = extrasNeeded(base, proposed);
  if (!await commitRevisionExtras(tx, { revisionId, sellerOrderId: order.id, now, ...extras })) return 'extras_not_held';
  if (proposed.schedule && workOf(proposed) < workOf(base)) await setCommittedWork(tx, { order, units: workOf(proposed), now });

  const { rows: [approved] } = await tx.query<{ customerId: string; makerPersonId: string }>(
    `SELECT (array_agg(actor_id) FILTER (WHERE party = 'customer'))[1] AS "customerId", (array_agg(actor_id) FILTER (WHERE party = 'maker'))[1] AS "makerPersonId"
     FROM revision_votes WHERE revision_id = $1 AND decision = 'approve'`, [revisionId]);
  const { productMinor, ...rest } = proposed.totals;
  const version = agreement.activeVersion + 1;
  const invoiceId = await insertInvoice(tx, order, { id: null, version, revisionId, operationId: null, currency: order.currency, issuedAt: now, lines: invoiceLines(proposed),
    netProductMinor: productMinor, ...rest, oldTotalMinor: previous.totalMinor, deltaMinor: change.amountMinor }, { previousId: previous.id, originalId: original.id, ...approved }, now);
  await tx.query(`UPDATE order_agreements SET active_invoice_version = $2, version = version + 1, updated_at = $3 WHERE seller_order_id = $1`, [order.id, version, now]);
  // A command sent from a screen that still shows the old terms is refused: 409 stale_version.
  await tx.query('UPDATE seller_orders SET version = version + 1 WHERE id = $1', [order.id]);
  await redirect(tx, order, change, agreement.windowId, now);

  const posted = await postRevisionApplied(tx, { order, revisionId, base: base.totals, proposed: proposed.totals, now });
  await tx.query(`UPDATE order_revisions SET state = 'activated', resolved_at = $2 WHERE id = $1 AND state = 'settling'`, [revisionId, now]);
  if (posted && !await isRecognised(tx, revisionId)) return 'posting_not_recognised';

  // Ready food this change leaves out stays off sale until the maker says whether to sell it again. Nothing waits for that answer.
  if ((await leftoversOf(tx, order.id)).some((item) => item.revisionId === revisionId)) {
    await notify(tx, { recipientId: await makerPersonId(tx, order.makerId), eventKey: `order.change_leftover:${revisionId}`, kind: 'order.change_leftover', payload: { orderId: order.id, revisionId }, now });
  }
  await recordAudit(tx, { actorId: null, action: 'order.change_activated', subjectType: 'order_revision', subjectId: revisionId, marketId: order.marketId,
    after: { orderId: order.id, version: change.version, invoiceVersion: version, deltaMinor: change.amountMinor }, at: now });
  await appendOutbox(tx, { eventType: 'invoice.activated', aggregateType: 'order_invoice', aggregateId: invoiceId, aggregateVersion: version, marketId: order.marketId,
    payload: { orderId: order.id }, occurredAt: now });
  return null;
}

/** The readers of the money must agree that this posting is right, before it is kept (docs/delivery/handoffs/P03-FIX-6.md). */
async function isRecognised(tx: Tx, revisionId: string): Promise<boolean> {
  return (await tx.query(`SELECT 1 FROM ${appliedChanges} x WHERE x.revision_id = $1`, [revisionId])).rowCount === 1;
}

/**
 * A lower price for food that was handed over or sent as it was: only the money is split, and extras still held are free again. Null, or why it
 * could not be. The order has ended and makes no new terms, so its version stays: no command that reads the version can still act on its price.
 */
export async function applyPriceOnly(tx: Tx, order: OrderRow, change: PaidChange, now: Date): Promise<string | null> {
  const done = await tx.query('SELECT 1 FROM journals WHERE economic_event_key = $1', [`revision-applied:${change.revisionId}`]);
  if (done.rowCount) return null;
  await releaseRevisionHolds(tx, { revisionId: change.revisionId, now });
  await postRevisionApplied(tx, { order, revisionId: change.revisionId, base: change.base.totals, proposed: change.proposed.totals, now });
  if (!await isRecognised(tx, change.revisionId)) return 'posting_not_recognised';
  await recordAudit(tx, { actorId: null, action: 'order.change_price_applied', subjectType: 'order_revision', subjectId: change.revisionId, marketId: order.marketId,
    after: { orderId: order.id, version: change.version, deltaMinor: change.amountMinor }, at: now });
  return null;
}

/** The next delivery terms when the address or the fee changed, in the window in force. A ready order has none: its address is in the agreement. */
async function redirect(tx: Tx, order: OrderRow, { base, proposed, revisionId }: PaidChange, windowId: string | null, now: Date) {
  const { address } = proposed;
  if (!address) return;
  const moved = !base.address || addressDigest(address) !== addressDigest(base.address);
  if (moved || proposed.totals.deliveryMinor !== base.totals.deliveryMinor) {
    const { rows: [last] } = await tx.query<{ zoneVersion: number | null; policyVersion: string; startsAt: Date; endsAt: Date }>(
      `SELECT d.zone_revision AS "zoneVersion", d.policy_version AS "policyVersion", coalesce(w.starts_at, d.eta_starts_at) AS "startsAt", coalesce(w.ends_at, d.eta_ends_at) AS "endsAt"
       FROM delivery_terms d LEFT JOIN window_proposals w ON w.id = $2 AND w.seller_order_id = d.seller_order_id
       WHERE d.seller_order_id = $1 ORDER BY d.version DESC LIMIT 1`, [order.id, windowId]);
    if (last) {
      await recordDeliveryTerms(tx, { orderId: order.id, makerId: order.makerId, marketId: order.marketId, customerId: order.customerId, zoneVersion: moved ? null : last.zoneVersion,
        address, currency: order.currency, feeMinor: proposed.totals.deliveryMinor, window: last, policyVersion: last.policyVersion, now });
    }
  }
  if (!moved) return;
  // The customer allowed the food to be left at the old door, not at this one.
  const { rows: ended } = await tx.query<{ id: string; destinationVersion: number }>(
    `UPDATE door_permissions SET revoked_at = greatest(granted_at, $2) WHERE seller_order_id = $1 AND revoked_at IS NULL RETURNING id, destination_version AS "destinationVersion"`, [order.id, now]);
  for (const { id, destinationVersion } of ended) {
    await recordAudit(tx, { actorId: null, action: 'handoff.door_permission_revoked', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId, reason: 'address_changed',
      after: { permissionId: id, destinationVersion }, at: now });
    await notify(tx, { recipientId: order.customerId, eventKey: `handoff.door_permission_ended:${id}`, kind: 'handoff.door_permission_ended', payload: { orderId: order.id, revisionId }, now });
  }
}

// ---- the terms in force --------------------------------------------------------------------------------------------------

/** What the order says today: its original figures, or those of the last change that took effect. */
export async function termsInForce(db: Queryable, order: OrderRow) {
  const terms = order.confirmedAt && await revisionsReady(db) ? await activeTerms(db, order.id) : null;
  if (!terms) return null;
  const { productMinor, ...rest } = terms.totals;
  const commissionMinor = order.commissionMinor + applyBps(productMinor, order.commissionBps) - applyBps(order.netProductMinor, order.commissionBps);
  return { terms, totals: { netProductMinor: productMinor, ...rest }, commissionMinor,
    makerPayableMinor: order.makerPayableMinor + (productMinor - commissionMinor + rest.deliveryMinor) - (order.netProductMinor - order.commissionMinor + order.deliveryMinor) };
}
export type TermsInForce = NonNullable<Awaited<ReturnType<typeof termsInForce>>>;

/** The order's items under the terms in force. A product keeps the line number it was bought with; one a change added goes by its listing version. */
export async function itemsInForce(db: Queryable, order: OrderRow, inForce: TermsInForce | null) {
  const items = (await getOrderItems(db, order.id)).map(({ stockItemId: _s, ...item }) => item);
  return inForce ? invoiceLines(inForce.terms).map(({ optionKey: _o, optionLabel: _l, ...line }) => ({
    lineId: items.find((item) => item.listingId === line.listingId)?.lineId ?? line.listingVersionId, ...line, netMinor: line.quantity * line.unitPriceMinor })) : items;
}

// ---- reads ---------------------------------------------------------------------------------------------------------------

async function invoicesOf({ tx, actor }: TxContext, orderId: string) {
  const order = await getOrder(tx, orderId);
  await resolveViewer(tx, order, actor);
  if (!order.confirmedAt) throw err.notFound('invoice_not_found');
  const { rows } = await revisionsReady(tx) ? await tx.query<InvoiceRow>(`${INVOICES} ORDER BY i.version`, [orderId]) : { rows: [] };
  // Every later version becomes the one in force as it is written.
  const invoices = rows.length ? rows : [await originalInvoice(tx, order)];
  return { invoices, active: invoices[invoices.length - 1].version };
}

function invoiceView({ id: _id, oldTotalMinor, netProductMinor, serviceFeeMinor, deliveryMinor, taxMinor, totalMinor, ...row }: InvoiceRow) {
  return {
    ...row, label: row.version === 1 ? INVOICE_LABELS.original : INVOICE_LABELS.revised, previous: row.version === 1 ? null : row.version - 1, oldMinor: oldTotalMinor, totalMinor,
    totals: { netProductMinor, serviceFeeMinor, deliveryMinor, taxMinor, totalMinor },
  };
}

const params = z.object({ orderId: uuid, version: z.coerce.number().int().min(1).max(2_147_483_647).optional() });
export const invoiceRoutes: RouteModule = (app, deps) => {
  app.get('/v1/orders/:orderId/invoices', query(deps, async (ctx, input) => {
    const { orderId } = params.parse(input.params);
    const { invoices, active } = await invoicesOf(ctx, orderId);
    return { orderId, versions: invoices.map((invoice) => invoice.version), active, serverNow: ctx.now };
  }));
  app.get('/v1/orders/:orderId/invoices/:version', query(deps, async (ctx, input) => {
    const { orderId, version } = params.parse(input.params);
    const { invoices, active } = await invoicesOf(ctx, orderId);
    const invoice = invoices.find((candidate) => candidate.version === version);
    if (!invoice) throw err.notFound('invoice_not_found');
    return { orderId, ...invoiceView(invoice), active: version === active, serverNow: ctx.now };
  }));
};
