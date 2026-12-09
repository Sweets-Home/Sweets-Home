import { addMs, priceSellerOrder } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { ORDER_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { DomainError, err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { enqueueJob } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { getAvailability, reserveStock } from '../inventory/stock';
import { assertCheckoutOpen, getMarket, type Market } from '../markets/markets';
import { uuid } from './validation';
import { DELIVERY_SELECT, Fulfillment, validateDelivery, type FulfillmentInput, type DeliveryPolicy } from '../fulfillment/fulfillment';

const Line = z.strictObject({
  listingVersionId: uuid,
  quantity: z.number().int().min(1).max(ORDER_POLICY.maxQuantityPerLine),
});

/** A07: pricing a basket holds no stock and starts no five-minute clock. */
export const PreviewBody = z.strictObject({
  marketId: uuid,
  sellers: z.array(z.strictObject({ makerId: uuid, fulfillment: Fulfillment.optional(), lines: z.array(Line).min(1).max(20) })).min(1).max(10),
});
export type PreviewInput = z.infer<typeof PreviewBody>;

interface VersionRow {
  versionId: string; listingId: string; version: number; title: string; priceMinor: number; currency: string; methods: string[]; orderTypes: string[];
  ingredients: string[]; allergenInfoComplete: boolean; allergensDeclared: string[]; crossContact: string[]; listingStatus: string; publishedVersion: number | null; makerId: string; stockItemId: string | null;
}

const VERSION_SELECT = `SELECT v.id AS "versionId", v.listing_id AS "listingId", v.version, v.title, v.price_minor AS "priceMinor", v.currency, v.methods,
            v.order_types AS "orderTypes", v.ingredients, v.allergen_info_complete AS "allergenInfoComplete", v.allergens_declared AS "allergensDeclared", v.cross_contact AS "crossContact",
            l.status AS "listingStatus", l.published_version AS "publishedVersion", l.maker_id AS "makerId", s.id AS "stockItemId"
     FROM listing_versions v JOIN listings l ON l.id = v.listing_id LEFT JOIN stock_items s ON s.listing_id = l.id`;

async function loadVersion(tx: Tx, versionId: string): Promise<VersionRow | undefined> {
  return (await tx.query<VersionRow>(`${VERSION_SELECT} WHERE v.id = $1`, [versionId])).rows[0];
}
async function loadPublished(tx: Tx, listingId: string): Promise<VersionRow | undefined> {
  return (await tx.query<VersionRow>(`${VERSION_SELECT} WHERE l.id = $1 AND v.version = l.published_version`, [listingId])).rows[0];
}

type PricedOrder = ReturnType<typeof priceSellerOrder>;
/** The pricing line ID is the listing ID: stable across quotes, so a tied rounding cent always lands on the same line (A07). */
interface PricedLine { lineId: string; v: VersionRow; quantity: number }

/** The exact terms a buyer accepts for one maker: prices, quantities, disclosures and pickup. Deterministic, so the digest changes only when a term does. */
export interface OfferTerms {
  marketId: string; makerId: string; currency: string; pricingPolicyVersion: string;
  pickupContextRevision: number;
  pickup: { method: 'pickup' | 'delivery'; locality: string };
  fulfillment?: { method: 'delivery'; address: Extract<FulfillmentInput, { method: 'delivery' }>['address']; feeMinor: number; etaMinutes: number; revision: number };
  lines: {
    listingId: string; listingVersionId: string; title: string; quantity: number; unitPriceMinor: number; netMinor: number; serviceFeeMinor: number;
    allergensDeclared: string[]; crossContact: string[];
  }[];
  netProductMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number; totalMinor: number;
}

/**
 * R2: a change carries its actual values, so both clients can say exactly what changed ("Brownie tray now lists peanut")
 * before the buyer accepts, in the preview, in a mixed 201 and in the all-rejected 409.
 */
export type TermChange =
  | { kind: 'price'; listingId: string; title: string; beforeMinor: number; afterMinor: number }
  | { kind: 'allergens'; listingId: string; title: string; added: string[]; removed: string[]; crossContactAdded: string[]; crossContactRemoved: string[] }
  | { kind: 'pickup'; before: OfferTerms['pickup'] & { deliveryMinor?: number; etaMinutes?: number | null }; after: OfferTerms['pickup'] & { deliveryMinor?: number; etaMinutes?: number | null } }
  | { kind: 'item_details'; listingId: string; title: string; beforeTitle: string; beforeVersionId: string; afterVersionId: string };

type ComparableLine = Pick<OfferTerms['lines'][number], 'listingId' | 'listingVersionId' | 'title' | 'unitPriceMinor' | 'allergensDeclared' | 'crossContact'>;
const diff = (a: string[], b: string[]) => ({ added: b.filter((x) => !a.includes(x)).sort(), removed: a.filter((x) => !b.includes(x)).sort() });

export function lineChanges(before: ComparableLine, after: ComparableLine): TermChange[] {
  const out: TermChange[] = [];
  const at = { listingId: after.listingId, title: after.title };
  if (before.unitPriceMinor !== after.unitPriceMinor) out.push({ kind: 'price', ...at, beforeMinor: before.unitPriceMinor, afterMinor: after.unitPriceMinor });
  const al = diff(before.allergensDeclared, after.allergensDeclared);
  const cc = diff(before.crossContact, after.crossContact);
  if (al.added.length || al.removed.length || cc.added.length || cc.removed.length) {
    out.push({ kind: 'allergens', ...at, added: al.added, removed: al.removed, crossContactAdded: cc.added, crossContactRemoved: cc.removed });
  }
  if (out.length === 0 && before.listingVersionId !== after.listingVersionId) {
    out.push({ kind: 'item_details', ...at, beforeTitle: before.title, beforeVersionId: before.listingVersionId, afterVersionId: after.listingVersionId });
  }
  return out;
}

/** Every material difference between two offers for the same maker, with values (A07, DL-38). */
export function termChanges(before: OfferTerms, after: OfferTerms): TermChange[] {
  const out: TermChange[] = [];
  for (const a of after.lines) {
    const b = before.lines.find((l) => l.listingId === a.listingId);
    if (b) out.push(...lineChanges(b, a));
  }
  if (before.pickup.method !== after.pickup.method || before.pickup.locality !== after.pickup.locality
    || before.pickupContextRevision !== after.pickupContextRevision || digest(before.fulfillment ?? null) !== digest(after.fulfillment ?? null)) {
    out.push({ kind: 'pickup', before: { ...before.pickup, ...(before.fulfillment || after.fulfillment ? { deliveryMinor: before.deliveryMinor, etaMinutes: before.fulfillment?.etaMinutes ?? null } : {}) }, after: { ...after.pickup, ...(before.fulfillment || after.fulfillment ? { deliveryMinor: after.deliveryMinor, etaMinutes: after.fulfillment?.etaMinutes ?? null } : {}) } });
  }
  return out;
}

const asComparable = (v: VersionRow): ComparableLine => ({
  listingId: v.listingId, listingVersionId: v.versionId, title: v.title, unitPriceMinor: v.priceMinor, allergensDeclared: v.allergensDeclared, crossContact: v.crossContact,
});

/**
 * Prices one maker's lines. With `followCurrent`, a line asked for at an older version is priced at the listing's
 * current published version and the change is reported with its values, so the buyer sees and accepts it (A07).
 * Throws a DomainError when the maker cannot sell these items now. Stock is checked at admission only.
 */
async function priceMaker(tx: Tx, market: Market, seller: { makerId: string; fulfillment?: FulfillmentInput; lines: z.infer<typeof Line>[] }, opts: { followCurrent?: boolean } = {}) {
  const maker = (await tx.query<{ status: string; marketId: string; locality: string; pickupContextRevision: number }>(
    `SELECT status, market_id AS "marketId", locality, guidance_context_revision AS "pickupContextRevision"
     FROM makers WHERE id = $1`, [seller.makerId],
  )).rows[0];
  if (!maker || maker.status !== 'active' || maker.marketId !== market.id) throw err.conflict('maker_unavailable');
  const deliveryPolicy = seller.fulfillment?.method === 'delivery' ? (await tx.query<DeliveryPolicy>(DELIVERY_SELECT, [seller.makerId])).rows[0] : undefined;
  if (seller.fulfillment?.method === 'delivery' && (market.country !== 'US' || seller.fulfillment.address.region.toUpperCase() !== market.region.toUpperCase() || !market.postalCodes.includes(seller.fulfillment.address.postalCode))) throw err.conflict('delivery_unavailable');
  const lines: PricedLine[] = [];
  const changes: TermChange[] = [];
  for (const line of seller.lines) {
    let v = await loadVersion(tx, line.listingVersionId);
    if (!v || v.makerId !== seller.makerId) throw err.invalid('listing_not_found', { listingVersionId: line.listingVersionId });
    if (v.listingStatus !== 'active') throw err.conflict('listing_unavailable', { listingId: v.listingId });
    if (v.version !== v.publishedVersion) {
      const current = await loadPublished(tx, v.listingId);
      if (!opts.followCurrent || !current) throw err.conflict('listing_version_changed', { listingId: v.listingId, currentVersionId: current?.versionId ?? null });
      changes.push(...lineChanges(asComparable(v), asComparable(current)));
      v = current;
    }
    if (!v.allergenInfoComplete || !v.allergensDeclared || !v.crossContact || v.priceMinor === null || !v.title)
      throw err.conflict('listing_unavailable', { listingId: v.listingId });
    if (v.currency !== market.currency) throw err.conflict('currency_mismatch');
    if ((seller.fulfillment?.method === 'delivery' ? !deliveryPolicy?.listingIds.includes(v.listingId) : !v.methods.includes('pickup')) || !v.orderTypes.includes('ready')) throw err.conflict('method_unavailable', { listingId: v.listingId });
    if (!v.stockItemId) throw err.conflict('insufficient_stock', { stockItemId: null, available: 0 });
    if (lines.some((l) => l.v.listingId === v!.listingId)) throw err.invalid('duplicate_line', { listingId: v.listingId });
    lines.push({ lineId: v.listingId, v, quantity: line.quantity });
  }
  lines.sort((a, b) => a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0);
  const delivery = seller.fulfillment?.method === 'delivery'
    ? validateDelivery(deliveryPolicy, seller.fulfillment.address) : null;
  const priced = priceSellerOrder({
    lines: lines.map((l) => ({ lineId: l.lineId, unitPriceMinor: l.v.priceMinor, quantity: l.quantity })),
    orderDiscountMinor: 0, serviceFeeBps: ORDER_POLICY.serviceFeeBps, commissionBps: ORDER_POLICY.marketplaceCommissionBps, deliveryMinor: delivery?.feeMinor ?? 0, taxMinor: 0,
  });
  return { lines, priced, delivery, locality: maker.locality, pickupContextRevision: maker.pickupContextRevision, changes };
}

function offerTerms(market: Market, makerId: string,
  { locality, pickupContextRevision, lines, priced, delivery }: Awaited<ReturnType<typeof priceMaker>>,
): OfferTerms {
  return {
    marketId: market.id, makerId, currency: market.currency, pricingPolicyVersion: ORDER_POLICY.pricingPolicyVersion,
    pickup: { method: delivery ? 'delivery' : 'pickup', locality: delivery ? [delivery.address.line1, delivery.address.line2, delivery.address.city, delivery.address.region, delivery.address.postalCode].filter(Boolean).join(', ') : locality }, pickupContextRevision,
    ...(delivery ? { fulfillment: { method: 'delivery' as const, ...delivery } } : {}),
    lines: priced.lines.map((pl) => {
      const l = lines.find((x) => x.lineId === pl.lineId)!;
      return {
        listingId: l.v.listingId, listingVersionId: l.v.versionId, title: l.v.title, quantity: l.quantity, unitPriceMinor: l.v.priceMinor,
        netMinor: pl.netMinor, serviceFeeMinor: pl.serviceFeeMinor, allergensDeclared: l.v.allergensDeclared, crossContact: l.v.crossContact,
      };
    }),
    netProductMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor, deliveryMinor: priced.deliveryMinor, taxMinor: 0, totalMinor: priced.totalMinor,
  };
}

/** Stores the offer so admission can bind the exact terms the buyer saw (DL-33: valid for 15 minutes). */
export async function createOffer(tx: Tx, input: { customerId: string; terms: OfferTerms; now: Date; changes?: TermChange[] }) {
  const offerDigest = digest(input.terms);
  const expiresAt = addMs(input.now, ORDER_POLICY.offerValidityMs);
  const r = await tx.query<{ id: string }>(
    `INSERT INTO checkout_offers (customer_id, market_id, maker_id, terms, digest, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [input.customerId, input.terms.marketId, input.terms.makerId, JSON.stringify(input.terms), offerDigest, expiresAt, input.now],
  );
  const lines = [];
  for (const l of input.terms.lines) lines.push({ ...l, available: (await getAvailability(tx, l.listingId)).available });
  const { marketId: _m, pricingPolicyVersion: _p, pickupContextRevision: _privateRevision, ...shown } = input.terms;
  return { offerId: r.rows[0].id, digest: offerDigest, expiresAt, changes: input.changes ?? [], ...shown, lines };
}

/** A07: one offer per maker with its own total. A listing that moved to a new version is priced as it is now, with what changed. */
export async function previewCheckout({ tx, actor, now }: TxContext, input: PreviewInput) {
  const market = await getMarket(tx, input.marketId);
  assertCheckoutOpen(market);
  if (new Set(input.sellers.map((seller) => seller.makerId)).size !== input.sellers.length) throw err.invalid('duplicate_maker');
  const offers = [];
  const unavailable: Record<string, unknown>[] = [];
  for (const seller of input.sellers) {
    try {
      const quote = await priceMaker(tx, market, seller, { followCurrent: true });
      offers.push(await createOffer(tx, { customerId: actor.personId, terms: offerTerms(market, seller.makerId, quote), now, changes: quote.changes }));
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      unavailable.push({ makerId: seller.makerId, code: error.code, ...error.details });
    }
  }
  // One currency per market in this slice. The basket total is shown per currency and is never charged as one amount.
  const totals = offers.length ? [{ currency: market.currency, totalMinor: offers.reduce((s, o) => s + o.totalMinor, 0) }] : [];
  return { marketId: market.id, offers, unavailable, totals };
}

export interface OfferRow { id: string; customerId: string; marketId: string; makerId: string; terms: OfferTerms; digest: string; expiresAt: Date; consumedSessionId: string | null }
export const OFFER_SELECT = `SELECT id, customer_id AS "customerId", market_id AS "marketId", maker_id AS "makerId", terms, digest, expires_at AS "expiresAt", consumed_session_id AS "consumedSessionId" FROM checkout_offers`;

/** Re-prices the offer's listings at their current published versions. Called only after the admission locks are held. */
export async function repriceOffer(tx: Tx, market: Market, row: OfferRow) {
  const lines = [];
  for (const l of row.terms.lines) {
    const cur = await loadPublished(tx, l.listingId);
    if (!cur) throw err.conflict('listing_unavailable', { listingId: l.listingId });
    lines.push({ listingVersionId: cur.versionId, quantity: l.quantity });
  }
  const quote = await priceMaker(tx, market, { makerId: row.makerId, lines, fulfillment: row.terms.fulfillment ? { method: 'delivery', address: row.terms.fulfillment.address } : { method: 'pickup' } });
  return { lines: quote.lines, priced: quote.priced, terms: offerTerms(market, row.makerId, quote) };
}

/**
 * Writes one seller order. Called only from `admitChild`, after every admission lock is held and the clock has been
 * read once. `now` is that single decision instant: this maker's five-minute buffer starts when its stock hold is made,
 * not when the buyer pressed Submit (R2, A09).
 */
export async function createSellerOrder(tx: Tx, input: {
  fulfillment?: OfferTerms['fulfillment']; sessionId: string; market: Market; customerId: string; makerId: string; offer: { id: string; digest: string }; lines: PricedLine[]; priced: PricedOrder; now: Date;
}) {
  const { market, priced, lines, now } = input;
  const orderId = randomUUID();
  await reserveStock(tx, { sellerOrderId: orderId, items: lines.map((l) => ({ stockItemId: l.v.stockItemId!, quantity: l.quantity })), now });
  const bufferEndsAt = addMs(now, ORDER_POLICY.bufferMs);
  const terms = {
    bufferMs: ORDER_POLICY.bufferMs, freeCancellation: 'until_confirmation', manualResponseMs: ORDER_POLICY.readyManualResponseMs,
    paymentTiming: 'full_payment_after_maker_acceptance', pricingPolicyVersion: ORDER_POLICY.pricingPolicyVersion,
    ...(input.fulfillment ? { fulfillment: input.fulfillment } : {}),
    acceptedOfferId: input.offer.id, acceptedOfferDigest: input.offer.digest,
  };
  await tx.query(
    `INSERT INTO seller_orders (id, session_id, market_id, maker_id, customer_id, status, currency, net_product_minor, service_fee_minor, delivery_minor, tax_minor,
       total_minor, service_fee_bps, commission_bps, commission_minor, maker_payable_minor, pricing_policy_version, terms, buffer_ends_at, created_at, method)
     VALUES ($1, $2, $3, $4, $5, 'held', $6, $7, $8, $18, 0, $9, $10, $11, $12, $13, $14, $15, $16, $17, $19)`,
    [orderId, input.sessionId, market.id, input.makerId, input.customerId, market.currency, priced.netProductMinor, priced.serviceFeeMinor,
      priced.totalMinor, ORDER_POLICY.serviceFeeBps, ORDER_POLICY.marketplaceCommissionBps, priced.commissionMinor, priced.makerPayableMinor,
      ORDER_POLICY.pricingPolicyVersion, JSON.stringify(terms), bufferEndsAt, now, priced.deliveryMinor, input.fulfillment ? 'delivery' : 'pickup'],
  );
  for (const pl of priced.lines) {
    const l = lines.find((x) => x.lineId === pl.lineId)!;
    await tx.query(
      `INSERT INTO item_snapshots (id, seller_order_id, listing_id, listing_version_id, stock_item_id, title, quantity, unit_price_minor, gross_minor, discount_minor, net_minor,
         service_fee_minor, commission_minor, ingredients, allergens_declared, cross_contact)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [randomUUID(), orderId, l.v.listingId, l.v.versionId, l.v.stockItemId, l.v.title, l.quantity, l.v.priceMinor, pl.grossMinor, pl.discountMinor, pl.netMinor,
        pl.serviceFeeMinor, pl.commissionMinor, l.v.ingredients, l.v.allergensDeclared, l.v.crossContact],
    );
  }
  await enqueueJob(tx, { kind: 'order.release_buffer', operationKey: `order.release_buffer:${orderId}`, payload: { orderId }, dueAt: bufferEndsAt, now });
  await appendOutbox(tx, { eventType: 'order.submitted', aggregateType: 'seller_order', aggregateId: orderId, aggregateVersion: 1, marketId: market.id, payload: { totalMinor: priced.totalMinor }, occurredAt: now });
  await recordAudit(tx, { actorId: input.customerId, action: 'order.submitted', subjectType: 'seller_order', subjectId: orderId, marketId: market.id, after: { totalMinor: priced.totalMinor, offerId: input.offer.id }, at: now });
  await notify(tx, { recipientId: input.customerId, eventKey: `order.submitted:${orderId}`, kind: 'order.submitted',
    payload: { orderId, bufferEndsAt: bufferEndsAt.toISOString() }, now });
  return { orderId, bufferEndsAt, totalMinor: priced.totalMinor };
}
