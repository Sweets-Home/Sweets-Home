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
import { listVersionOptions, type ListingOption } from '../catalog/options';
import { getSlot, holdSlotUnits, remainingWork } from '../inventory/slots';
import { getAvailability, reserveStock } from '../inventory/stock';
import { assertCheckoutOpen, getMarket, type Market } from '../markets/markets';
import {
  assertWithinUnpaidLimits, availableOf, loadOrderableSlot, pickOption, recordDatedTerms, slotFullError, slotTermsOf, workUnitsNeeded, type DatedAdmission,
} from './preorder';
import { getPreorderPolicy } from './preorder-policy';
import { loadAgreedQuote, QUOTED_ORDER_TYPES, type AgreedQuote, type QuoteReference } from './quotes';
import { uuid } from './validation';
import { evaluateCoverage } from '../fulfillment/coverage';
import { deliveryVersions } from '../fulfillment/pricing';
import { DELIVERY_SELECT, Fulfillment, validateDelivery, type FulfillmentInput, type DeliveryPolicy } from '../fulfillment/fulfillment';

const Line = z.strictObject({
  listingVersionId: uuid,
  quantity: z.number().int().min(1).max(ORDER_POLICY.maxQuantityPerLine),
  /** The variant of a dated order. Required with `kind: 'preorder'`, refused without it. */
  optionKey: z.string().trim().min(1).max(80).optional(),
});

/**
 * A07: pricing a basket holds no stock and starts no five-minute clock. A seller is ready by default; a seller of kind `preorder`
 * names the capacity slot it wants. `slotVersion` is what the buyer last saw; it is accepted but never binds, because the slot's
 * counter moves on every hold. What binds is the slot's terms, carried in the offer. `zoneVersion` (null: no circle seen) and
 * `settingsVersion` are what the buyer last saw of a maker's delivery area; left out, they are not checked.
 *
 * A seller with a `quoteConsentId` is bought from an accepted quote (P03-05). Slot, lines and prices then come from the quote, so naming
 * any of them is refused. Only a delivery address is the buyer's to add.
 */
export const PreviewBody = z.strictObject({
  marketId: uuid,
  sellers: z.array(z.strictObject({
    makerId: uuid, kind: z.enum(['ready', 'preorder']).optional(), slotId: uuid.optional(), slotVersion: z.number().int().positive().optional(),
    fulfillment: Fulfillment.optional(), zoneVersion: z.number().int().positive().nullable().optional(), settingsVersion: z.number().int().min(0).optional(),
    quoteConsentId: uuid.optional(), lines: z.array(Line).max(20).default([]),
  }).refine((seller) => (seller.kind === 'preorder') === (seller.slotId !== undefined)
    && (seller.kind === 'preorder' || (seller.slotVersion === undefined && seller.lines.every((line) => line.optionKey === undefined))),
    { message: 'A slot, its version and a variant belong to a preorder seller, and a preorder seller needs a slot' })
    .refine((seller) => seller.fulfillment?.method === 'delivery' || (seller.zoneVersion === undefined && seller.settingsVersion === undefined),
      { message: 'Delivery versions belong to a delivery' })
    .refine((seller) => (seller.quoteConsentId === undefined) === (seller.lines.length > 0) && (seller.quoteConsentId === undefined || seller.kind === undefined),
      { message: 'A seller has either lines or an accepted quote' })).min(1).max(10),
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

// The admission estimate stays out of signed buyer terms. The confirmation writer
// preserves this rate and amount alongside the final maker split.
const commissionEstimateBps = ORDER_POLICY.marketplaceCommissionBps;
type PricedOrder = ReturnType<typeof priceSellerOrder>;
/** The pricing line ID is the listing ID: stable across quotes, so a tied rounding cent always lands on the same line (A07). */
interface PricedLine { lineId: string; v: VersionRow; quantity: number; option?: ListingOption }

/** The exact terms a buyer accepts for one maker: prices, quantities, disclosures and pickup. Deterministic, so the digest changes only when a term does. */
export interface OfferTerms {
  marketId: string; makerId: string; currency: string; pricingPolicyVersion: string;
  pickupContextRevision: number;
  pickup: { method: 'pickup' | 'delivery'; locality: string };
  fulfillment?: { method: 'delivery'; address: Extract<FulfillmentInput, { method: 'delivery' }>['address']; feeMinor: number; etaMinutes: number; revision: number;
    /** The maker's delivery zone this address was checked against. Present only when the maker has one, so every other offer keeps its exact digest. */
    zoneVersion?: number };
  /** Present only on a dated order, so a ready offer keeps its exact digest. */
  kind?: 'preorder';
  slotId?: string;
  slotTerms?: string;
  schedule?: { slotId: string; startsAt: string; endsAt: string; zone: string; cutoffAt: string | null; policyVersion: string };
  /** Present only on an offer made from an accepted quote. `quoteVersionId` is what the basket digest binds. */
  quoteConsentId?: string;
  quoteVersionId?: string;
  quote?: QuoteReference;
  lines: {
    listingId: string; listingVersionId: string; title: string; quantity: number; unitPriceMinor: number; netMinor: number; serviceFeeMinor: number;
    allergensDeclared: string[]; crossContact: string[];
    optionKey?: string; optionLabel?: string; disclosureVersion?: number;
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
  | { kind: 'item_details'; listingId: string; title: string; beforeTitle: string; beforeVersionId: string; afterVersionId: string }
  | { kind: 'schedule'; before: OfferTerms['schedule'] | null; after: OfferTerms['schedule'] | null };

type ComparableLine = Pick<OfferTerms['lines'][number], 'listingId' | 'listingVersionId' | 'title' | 'unitPriceMinor' | 'allergensDeclared' | 'crossContact'>
  & Partial<Pick<OfferTerms['lines'][number], 'optionKey' | 'disclosureVersion'>>;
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
  if (out.length === 0 && (before.listingVersionId !== after.listingVersionId || before.disclosureVersion !== after.disclosureVersion)) {
    out.push({ kind: 'item_details', ...at, beforeTitle: before.title, beforeVersionId: before.listingVersionId, afterVersionId: after.listingVersionId });
  }
  return out;
}

/** Every material difference between two offers for the same maker, with values (A07, DL-38). */
export function termChanges(before: OfferTerms, after: OfferTerms): TermChange[] {
  const out: TermChange[] = [];
  if (before.slotId !== after.slotId || before.slotTerms !== after.slotTerms) {
    out.push({ kind: 'schedule', before: before.schedule ?? null, after: after.schedule ?? null });
  }
  for (const a of after.lines) {
    const b = before.lines.find((l) => l.listingId === a.listingId && l.optionKey === a.optionKey);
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

interface SellerRequest { makerId: string; kind?: 'ready' | 'preorder'; slotId?: string; fulfillment?: FulfillmentInput; lines: z.infer<typeof Line>[]; quote?: AgreedQuote }

/** The seller a quote describes: its own slot, lines and handoff. The buyer supplies the address, in the ZIP the maker priced. */
function quotedSeller(quote: AgreedQuote, makerId: string, fulfillment: FulfillmentInput | undefined): SellerRequest {
  if ((fulfillment?.method ?? 'pickup') !== quote.handoff) throw err.conflict('quote_handoff_mismatch', { handoff: quote.handoff });
  if (fulfillment?.method === 'delivery' && fulfillment.address.postalCode !== quote.deliveryPostalCode) {
    throw err.conflict('quote_address_mismatch', { postalCode: quote.deliveryPostalCode });
  }
  return { makerId, kind: 'preorder', slotId: quote.slotId, fulfillment, quote,
    lines: quote.lines.map(({ listingVersionId, optionKey, quantity }) => ({ listingVersionId, optionKey, quantity })) };
}

/** The comparable shape of a dated line: the listing version's title, with the variant's price and disclosure. */
const datedComparable = (v: VersionRow, option: ListingOption): ComparableLine => ({
  ...asComparable(v), unitPriceMinor: option.priceMinor, allergensDeclared: option.allergensDeclared ?? [], crossContact: option.crossContact ?? [],
  optionKey: option.optionKey, disclosureVersion: option.disclosureVersion,
});

/**
 * Prices one maker's lines. With `followCurrent`, a line asked for at an older version is priced at the listing's
 * current published version and the change is reported with its values, so the buyer sees and accepts it (A07).
 * A seller of kind `preorder` is priced from a variant of the listing and checked against its slot instead of stock.
 * A seller with a quote is sold exactly what the quote says, or refused with `quote_outdated` when the listing, the date's terms or the
 * fee it was made from have moved: the maker then sends a fresh version.
 * Throws a DomainError when the maker cannot sell these items now. Stock is checked at admission only.
 */
async function priceMaker(tx: Tx, market: Market, seller: SellerRequest, opts: { followCurrent?: boolean; now: Date; lockSlot?: boolean }) {
  const maker = (await tx.query<{ status: string; marketId: string; locality: string; pickupContextRevision: number }>(
    `SELECT status, market_id AS "marketId", locality, guidance_context_revision AS "pickupContextRevision"
     FROM makers WHERE id = $1`, [seller.makerId],
  )).rows[0];
  if (!maker || maker.status !== 'active' || maker.marketId !== market.id) throw err.conflict('maker_unavailable');
  const deliveryPolicy = seller.fulfillment?.method === 'delivery' ? (await tx.query<DeliveryPolicy>(DELIVERY_SELECT, [seller.makerId])).rows[0] : undefined;
  if (seller.fulfillment?.method === 'delivery' && (market.country !== 'US' || seller.fulfillment.address.region.toUpperCase() !== market.region.toUpperCase() || !market.postalCodes.includes(seller.fulfillment.address.postalCode))) throw err.conflict('delivery_unavailable');
  const dated = seller.kind === 'preorder';
  const { quote } = seller;
  // Preorders are sold only where a policy is in force. Without one nothing here is offered, and the public slot reads are untouched.
  const policy = dated ? await getPreorderPolicy(tx, market.id, opts.now) : null;
  if (dated && !policy) throw err.conflict('preorders_unavailable');
  const slotContext = dated ? await loadOrderableSlot(tx, seller.makerId, seller.slotId!, opts.now, { lock: opts.lockSlot, replyCloseMarginMs: policy!.replyCloseMarginMs, agreedStart: quote?.deadlineAt }) : undefined;
  const method: 'pickup' | 'delivery' = seller.fulfillment?.method === 'delivery' ? 'delivery' : 'pickup';
  const lines: PricedLine[] = [];
  const changes: TermChange[] = [];
  for (const line of seller.lines) {
    let v = await loadVersion(tx, line.listingVersionId);
    if (!v || v.makerId !== seller.makerId) throw err.invalid('listing_not_found', { listingVersionId: line.listingVersionId });
    if (v.listingStatus !== 'active') throw err.conflict('listing_unavailable', { listingId: v.listingId });
    if (v.version !== v.publishedVersion) {
      if (quote) throw err.conflict('quote_outdated', { reason: 'listing', listingId: v.listingId });
      const current = await loadPublished(tx, v.listingId);
      if (!opts.followCurrent || !current) throw err.conflict('listing_version_changed', { listingId: v.listingId, currentVersionId: current?.versionId ?? null });
      if (dated) {
        const earlier = (await listVersionOptions(tx, v.versionId)).find((o) => o.optionKey === line.optionKey);
        const later = (await listVersionOptions(tx, current.versionId)).find((o) => o.optionKey === line.optionKey);
        changes.push(...(earlier && later ? lineChanges(datedComparable(v, earlier), datedComparable(current, later)) : lineChanges(asComparable(v), asComparable(current))));
      } else changes.push(...lineChanges(asComparable(v), asComparable(current)));
      v = current;
    }
    if (dated) {
      if (v.currency !== market.currency) throw err.conflict('currency_mismatch');
      if (method === 'delivery' && !deliveryPolicy?.listingIds.includes(v.listingId)) throw err.conflict('method_unavailable', { listingId: v.listingId });
      let option = await pickOption(tx, v.versionId, line.optionKey, method, quote ? QUOTED_ORDER_TYPES : undefined);
      const agreed = quote?.lines.find((l) => l.listingVersionId === v!.versionId);
      // The quote's unit price and its full allergen list are what the customer saw, so they are what the order records.
      if (agreed) option = { ...option, priceMinor: agreed.unitPriceMinor, allergensDeclared: agreed.allergensDeclared, crossContact: agreed.crossContact };
      if (option.currency !== market.currency) throw err.conflict('currency_mismatch');
      if (lines.some((l) => l.v.listingId === v!.listingId)) throw err.invalid('duplicate_line', { listingId: v.listingId });
      // A dated line sells work from the slot, so it carries the variant's price and disclosure and no stock item.
      lines.push({
        lineId: v.listingId, quantity: line.quantity, option,
        v: { ...v, priceMinor: option.priceMinor, ingredients: option.ingredients, allergensDeclared: option.allergensDeclared!, crossContact: option.crossContact!, allergenInfoComplete: true, stockItemId: null },
      });
      continue;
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
  let datedTerms: DatedAdmission | undefined;
  if (slotContext && policy) {
    const workUnits = workUnitsNeeded(lines.map((l) => ({ quantity: l.quantity, option: l.option! })));
    if (quote && quote.slotTerms !== slotTermsOf(slotContext.calendar, slotContext.slot, policy.version)) throw err.conflict('quote_outdated', { reason: 'schedule' });
    const alternativesFor = { listingId: lines[0].v.listingId, optionKey: lines[0].option!.optionKey, method };
    if (workUnits > remainingWork(slotContext.slot)) {
      throw await slotFullError(tx, {
        slotId: slotContext.slot.id, startsAt: slotContext.slot.startsAt, zone: slotContext.calendar.zone, leadMinutes: slotContext.calendar.leadMinutes,
        replyCloseMarginMs: policy.replyCloseMarginMs, workUnits, now: opts.now, ...alternativesFor,
      });
    }
    datedTerms = {
      policy, alternativesFor, slotId: slotContext.slot.id, slotTerms: slotTermsOf(slotContext.calendar, slotContext.slot, policy.version),
      startsAt: slotContext.slot.startsAt, endsAt: slotContext.slot.endsAt, cutoffAt: slotContext.cutoffAt, latestStart: slotContext.latestStart,
      zone: slotContext.calendar.zone, leadMinutes: slotContext.calendar.leadMinutes, workUnits,
    };
  }
  const settled = seller.fulfillment?.method === 'delivery'
    ? validateDelivery(deliveryPolicy, seller.fulfillment.address) : null;
  const delivery = settled && quote ? { ...settled, feeMinor: quote.totals.deliveryMinor } : settled;
  const priced = priceSellerOrder({
    lines: lines.map((l) => ({ lineId: l.lineId, unitPriceMinor: l.v.priceMinor, quantity: l.quantity })),
    orderDiscountMinor: 0, serviceFeeBps: ORDER_POLICY.serviceFeeBps, commissionBps: commissionEstimateBps, deliveryMinor: delivery?.feeMinor ?? 0, taxMinor: 0,
  });
  if (quote && (priced.netProductMinor !== quote.totals.productMinor || priced.serviceFeeMinor !== quote.totals.serviceFeeMinor || priced.totalMinor !== quote.totals.totalMinor)) {
    throw err.conflict('quote_outdated', { reason: 'price' });
  }
  return { lines, priced, delivery, locality: maker.locality, pickupContextRevision: maker.pickupContextRevision, changes, dated: datedTerms, quote: quote?.reference };
}

function offerTerms(market: Market, makerId: string,
  { locality, pickupContextRevision, lines, priced, delivery, dated, quote }: Awaited<ReturnType<typeof priceMaker>>,
  zoneVersion: number | null = null,
): OfferTerms {
  return {
    ...(dated ? {
      kind: 'preorder' as const, slotId: dated.slotId, slotTerms: dated.slotTerms,
      schedule: { slotId: dated.slotId, startsAt: dated.startsAt.toISOString(), endsAt: dated.endsAt.toISOString(), zone: dated.zone,
        cutoffAt: dated.cutoffAt?.toISOString() ?? null, policyVersion: dated.policy.version },
    } : {}),
    ...(quote ? { quoteConsentId: quote.consentId, quoteVersionId: quote.quoteVersionId, quote } : {}),
    marketId: market.id, makerId, currency: market.currency, pricingPolicyVersion: ORDER_POLICY.pricingPolicyVersion,
    pickup: { method: delivery ? 'delivery' : 'pickup', locality: delivery ? [delivery.address.line1, delivery.address.line2, delivery.address.city, delivery.address.region, delivery.address.postalCode].filter(Boolean).join(', ') : locality }, pickupContextRevision,
    ...(delivery ? { fulfillment: { method: 'delivery' as const, ...delivery, ...(zoneVersion === null ? {} : { zoneVersion }) } } : {}),
    lines: priced.lines.map((pl) => {
      const l = lines.find((x) => x.lineId === pl.lineId)!;
      return {
        listingId: l.v.listingId, listingVersionId: l.v.versionId, title: l.v.title, quantity: l.quantity, unitPriceMinor: l.v.priceMinor,
        netMinor: pl.netMinor, serviceFeeMinor: pl.serviceFeeMinor, allergensDeclared: l.v.allergensDeclared, crossContact: l.v.crossContact,
        ...(l.option ? { optionKey: l.option.optionKey, optionLabel: l.option.label, disclosureVersion: l.option.disclosureVersion } : {}),
      };
    }),
    netProductMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor, deliveryMinor: priced.deliveryMinor, taxMinor: 0, totalMinor: priced.totalMinor,
  };
}

/** Stores the offer so admission can bind the exact terms the buyer saw (DL-33: valid for 15 minutes). */
export async function createOffer(tx: Tx, input: { customerId: string; terms: OfferTerms; now: Date; changes?: TermChange[] }) {
  const offerDigest = digest(input.terms);
  const validUntil = addMs(input.now, ORDER_POLICY.offerValidityMs);
  const quoteEnds = input.terms.quote ? new Date(input.terms.quote.expiresAt) : validUntil;
  const expiresAt = quoteEnds < validUntil ? quoteEnds : validUntil;
  const r = await tx.query<{ id: string }>(
    `INSERT INTO checkout_offers (customer_id, market_id, maker_id, terms, digest, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [input.customerId, input.terms.marketId, input.terms.makerId, JSON.stringify(input.terms), offerDigest, expiresAt, input.now],
  );
  const lines = [];
  const slot = input.terms.slotId ? await getSlot(tx, input.terms.slotId) : null;
  for (const l of input.terms.lines) {
    // A dated line is limited by the slot's remaining work, a ready line by its stock.
    if (slot && l.optionKey) {
      const option = (await listVersionOptions(tx, l.listingVersionId)).find((o) => o.optionKey === l.optionKey);
      lines.push({ ...l, available: option ? availableOf(slot, option) : 0 });
    } else lines.push({ ...l, available: (await getAvailability(tx, l.listingId)).available });
  }
  const { marketId: _m, pricingPolicyVersion: _p, pickupContextRevision: _privateRevision, ...shown } = input.terms;
  return { offerId: r.rows[0].id, digest: offerDigest, expiresAt, changes: input.changes ?? [], ...shown, lines };
}

/** Which circle this delivery is offered under, or null for none. Refuses, with pickup still on offer, when any line may not go to the address. */
async function checkCoverage(tx: Tx, deps: TxContext['deps'], seller: PreviewInput['sellers'][number], lines: PricedLine[]): Promise<number | null> {
  if (seller.fulfillment?.method !== 'delivery') return null;
  let { zoneVersion } = seller;
  // Without a circle `priceMaker` has already applied every rule there is, so the offer stays as it was.
  if (zoneVersion === undefined && seller.settingsVersion === undefined && (await deliveryVersions(tx, seller.makerId)).zoneVersion === null) return null;
  for (const { v } of lines) {
    const { delivery, message, ...coverage } = await evaluateCoverage(tx, deps, {
      makerId: seller.makerId, listingId: v.listingId, address: seller.fulfillment.address, zoneVersion, settingsVersion: seller.settingsVersion,
    });
    if (!delivery) throw err.conflict('delivery_unavailable', { ...coverage, message });
    zoneVersion = coverage.zoneVersion; // every line is judged by one circle
  }
  return zoneVersion ?? null;
}

/** A07: one offer per maker with its own total. A listing that moved to a new version is priced as it is now, with what changed. */
export async function previewCheckout({ tx, actor, now, deps }: TxContext, input: PreviewInput) {
  const market = await getMarket(tx, input.marketId);
  assertCheckoutOpen(market);
  if (new Set(input.sellers.map((seller) => seller.makerId)).size !== input.sellers.length) throw err.invalid('duplicate_maker');
  const offers = [];
  const unavailable: Record<string, unknown>[] = [];
  for (const seller of input.sellers) {
    try {
      const request = seller.quoteConsentId
        ? quotedSeller(await loadAgreedQuote(tx, { consentId: seller.quoteConsentId, customerId: actor.personId, makerId: seller.makerId, marketId: market.id, now }), seller.makerId, seller.fulfillment)
        : seller;
      const quote = await priceMaker(tx, market, request, { followCurrent: true, now });
      const zoneVersion = await checkCoverage(tx, deps, seller, quote.lines);
      offers.push(await createOffer(tx, { customerId: actor.personId, terms: offerTerms(market, seller.makerId, quote, zoneVersion), now, changes: quote.changes }));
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

/**
 * Re-prices the offer's listings at their current published versions. Called only after the admission locks are held, so it never
 * locates the address again: the circle the offer names is carried over, and `admitChild` checks that it is still the current one.
 */
export async function repriceOffer(tx: Tx, market: Market, row: OfferRow, now: Date) {
  const fulfillment: FulfillmentInput = row.terms.fulfillment ? { method: 'delivery', address: row.terms.fulfillment.address } : { method: 'pickup' };
  // An offer from a quote is judged against the quote itself: used, replaced or expired since the preview, it is refused here.
  if (row.terms.quote) {
    const agreed = await loadAgreedQuote(tx, { consentId: row.terms.quote.consentId, customerId: row.customerId, makerId: row.makerId, marketId: row.marketId, now });
    return repriced(market, row, await priceMaker(tx, market, quotedSeller(agreed, row.makerId, fulfillment), { now, lockSlot: true }));
  }
  const lines = [];
  for (const l of row.terms.lines) {
    const cur = await loadPublished(tx, l.listingId);
    if (!cur) throw err.conflict('listing_unavailable', { listingId: l.listingId });
    lines.push({ listingVersionId: cur.versionId, quantity: l.quantity, ...(l.optionKey ? { optionKey: l.optionKey } : {}) });
  }
  const quote = await priceMaker(tx, market, {
    makerId: row.makerId, lines, ...(row.terms.kind ? { kind: row.terms.kind, slotId: row.terms.slotId } : {}),
    fulfillment,
  }, { now, lockSlot: true });
  return repriced(market, row, quote);
}

const repriced = (market: Market, row: OfferRow, quote: Awaited<ReturnType<typeof priceMaker>>) =>
  ({ lines: quote.lines, priced: quote.priced, terms: offerTerms(market, row.makerId, quote, row.terms.fulfillment?.zoneVersion ?? null), dated: quote.dated });

/**
 * Writes one seller order. Called only from `admitChild`, after every admission lock is held and the clock has been
 * read once. `now` is that single decision instant: this maker's five-minute buffer starts when its stock hold is made,
 * not when the buyer pressed Submit (R2, A09).
 */
export async function createSellerOrder(tx: Tx, input: {
  fulfillment?: OfferTerms['fulfillment']; sessionId: string; market: Market; customerId: string; makerId: string; offer: { id: string; digest: string }; lines: PricedLine[]; priced: PricedOrder; now: Date;
  dated?: DatedAdmission; quote?: QuoteReference;
}) {
  const { market, priced, lines, now, dated } = input;
  const orderId = randomUUID();
  if (dated) {
    // Capacity is the slot's remaining work, held under the slot lock with the counters. No ready-sale stock moves. The caller holds
    // the customer's preorder lock, so the unpaid limits are counted against a stable set of orders.
    await assertWithinUnpaidLimits(tx, { customerId: input.customerId, makerId: input.makerId, policy: dated.policy });
    if (dated.workUnits > 0) {
      try {
        await holdSlotUnits(tx, { slotId: dated.slotId, sellerOrderId: orderId, units: dated.workUnits, actorId: input.customerId, expiresAt: null, now });
      } catch (error) {
        if (error instanceof DomainError && error.code === 'slot_full') {
          throw await slotFullError(tx, {
            slotId: dated.slotId, startsAt: dated.startsAt, zone: dated.zone, leadMinutes: dated.leadMinutes,
            replyCloseMarginMs: dated.policy.replyCloseMarginMs, workUnits: dated.workUnits, now, ...dated.alternativesFor,
          });
        }
        throw error;
      }
    }
  } else {
    await reserveStock(tx, { sellerOrderId: orderId, items: lines.map((l) => ({ stockItemId: l.v.stockItemId!, quantity: l.quantity })), now });
  }
  const bufferEndsAt = addMs(now, ORDER_POLICY.bufferMs);
  const terms = {
    bufferMs: ORDER_POLICY.bufferMs, freeCancellation: 'until_confirmation',
    ...(dated
      ? { orderType: 'preorder', slotId: dated.slotId, slotTerms: dated.slotTerms, preorderPolicyVersion: dated.policy.version,
        manualResponseMs: dated.policy.manualResponseMs, replyCloseMarginMs: dated.policy.replyCloseMarginMs, paymentCutoffAt: dated.latestStart.toISOString() }
      : { manualResponseMs: ORDER_POLICY.readyManualResponseMs }),
    paymentTiming: 'full_payment_after_maker_acceptance', pricingPolicyVersion: ORDER_POLICY.pricingPolicyVersion,
    ...(input.fulfillment ? { fulfillment: input.fulfillment } : {}),
    ...(input.quote ? { quote: input.quote } : {}),
    acceptedOfferId: input.offer.id, acceptedOfferDigest: input.offer.digest,
  };
  await tx.query(
    `INSERT INTO seller_orders (id, session_id, market_id, maker_id, customer_id, status, currency, net_product_minor, service_fee_minor, delivery_minor, tax_minor,
       total_minor, service_fee_bps, commission_bps, commission_minor, maker_payable_minor, pricing_policy_version, terms, buffer_ends_at, created_at, method, order_type)
     VALUES ($1, $2, $3, $4, $5, 'held', $6, $7, $8, $18, 0, $9, $10, $11, $12, $13, $14, $15, $16, $17, $19, $20)`,
    [orderId, input.sessionId, market.id, input.makerId, input.customerId, market.currency, priced.netProductMinor, priced.serviceFeeMinor,
      priced.totalMinor, ORDER_POLICY.serviceFeeBps, commissionEstimateBps, priced.commissionMinor, priced.makerPayableMinor,
      ORDER_POLICY.pricingPolicyVersion, JSON.stringify(terms), bufferEndsAt, now, priced.deliveryMinor, input.fulfillment ? 'delivery' : 'pickup',
      dated ? 'preorder' : 'ready'],
  );
  const snapshotLines: { lineId: string; listingVersionId: string; quantity: number; option: ListingOption }[] = [];
  for (const pl of priced.lines) {
    const l = lines.find((x) => x.lineId === pl.lineId)!;
    const snapshotId = randomUUID();
    if (l.option) snapshotLines.push({ lineId: snapshotId, listingVersionId: l.v.versionId, quantity: l.quantity, option: l.option });
    await tx.query(
      `INSERT INTO item_snapshots (id, seller_order_id, listing_id, listing_version_id, stock_item_id, title, quantity, unit_price_minor, gross_minor, discount_minor, net_minor,
         service_fee_minor, commission_minor, ingredients, allergens_declared, cross_contact)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [snapshotId, orderId, l.v.listingId, l.v.versionId, l.v.stockItemId, l.v.title, l.quantity, l.v.priceMinor, pl.grossMinor, pl.discountMinor, pl.netMinor,
        pl.serviceFeeMinor, pl.commissionMinor, l.v.ingredients, l.v.allergensDeclared, l.v.crossContact],
    );
  }
  if (dated) {
    await recordDatedTerms(tx, { orderId, makerId: input.makerId, marketId: market.id, customerId: input.customerId, currency: market.currency, now, dated, lines: snapshotLines });
  }
  await enqueueJob(tx, { kind: 'order.release_buffer', operationKey: `order.release_buffer:${orderId}`, payload: { orderId }, dueAt: bufferEndsAt, now });
  await appendOutbox(tx, { eventType: 'order.submitted', aggregateType: 'seller_order', aggregateId: orderId, aggregateVersion: 1, marketId: market.id, payload: { totalMinor: priced.totalMinor }, occurredAt: now });
  await recordAudit(tx, { actorId: input.customerId, action: 'order.submitted', subjectType: 'seller_order', subjectId: orderId, marketId: market.id, after: { totalMinor: priced.totalMinor, offerId: input.offer.id }, at: now });
  await notify(tx, { recipientId: input.customerId, eventKey: `order.submitted:${orderId}`, kind: 'order.submitted',
    payload: { orderId, bufferEndsAt: bufferEndsAt.toISOString() }, now });
  return { orderId, bufferEndsAt, totalMinor: priced.totalMinor };
}
