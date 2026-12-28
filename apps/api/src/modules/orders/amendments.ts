import { addMs, isOpen } from '@sah/domain';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { command, created, ok, query, requirePerson, type TxContext } from '../../http/command';
import { minimumChargeMinor, ORDER_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { DomainError, err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import { notify } from '../../platform/notifications';
import type { AppDeps } from '../../worker-deps';
import type { MakerRow } from '../catalog/makers';
import { listVersionOptions } from '../catalog/options';
import { firstStoppedListing, mayRaiseOrderPrice } from '../catalog/readiness';
import { evaluateCoverage, normalizeAddress, type CoverageDeps, type NormalizedAddress } from '../fulfillment/coverage';
import { DeliveryAddress } from '../fulfillment/fulfillment';
import { addressDigest, locateAhead } from '../fulfillment/pricing';
import { holdRevisionExtras, liveRevisionHolds, lockRevisionResources, releaseRevisionHolds, revisionResources, secureRevisionHolds } from '../inventory/slots';
import { readSettlementState, startSettlement } from '../payments/revision-settlement';
import { isWellFormed, MESSAGE_MAX_CHARS, screenMessage, screenOrRefuse } from './messages';
import { pickOption } from './preorder';
import { priceQuote, QUOTED_ORDER_TYPES } from './quotes';
import { closeProposal, getOrder, getOrderItems, lockOrder, makerPersonId, resolveViewer, revisionsReady, type OrderRow } from './repo';
import { uuid } from './validation';

// P03-06 · Amendment approvals (R11.01, R11.02).
//
// Either party asks for a change to a paid order. The maker proposes exact new terms and the exact signed difference, as a numbered
// version that never changes. Both parties then approve that same version. The maker's proposal is not a vote.
//
// The agreement in force stays binding throughout: this file writes no order, line, price, delivery, payment or ledger row. The second
// approval moves the version to `settling` and stops there. P03-07 settles the money and P03-08 activates.
//
// Lock order: the order, then stock by id, slots by id, listings by id, the maker. The clock is read last.

/** Ahmed Salah, 2026-12-23, awaiting Abdulrahman Ibrahim: both sides can answer until the agreed window starts, and then for 5 minutes. */
export const ANSWER_AFTER_START_MS = 5 * 60_000;
/** A ready order has no agreed window: both sides have as long as a maker has to accept a new ready order (Ahmed Salah, 2026-12-23, as above). */
export const READY_VALIDITY_MS = ORDER_POLICY.readyManualResponseMs;
/** A proposal nobody has fully answered keeps the maker's extra capacity this long at most (Ahmed Salah, 2026-12-23, as above). */
export const EXTRAS_HELD_MS = 2 * 3_600_000;
/** One page of an order's history. There is no limit on how many requests and proposals an order can have. */
const PAGE = 20;
const POLICY_VERSION = `${ORDER_POLICY.pricingPolicyVersion}/change-window-5m-hold-2h-v1`;
export const COMPARISON_LABELS = { current: { en: 'Current', ar: 'الحالي' }, proposed: { en: 'Proposed', ar: 'المقترح' } } as const;

// ---- input ---------------------------------------------------------------------------------------------------------------

/** A character a person can see, and the ones that hide in a name. The same rules as a quote's (quotes.ts keeps them private). */
const VISIBLE = /(?![\p{Default_Ignorable_Code_Point}\u2800])[\p{L}\p{N}\p{P}\p{S}]/u;
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const foodName = z.string().trim().min(1).max(80)
  .refine((name) => isWellFormed(name) && VISIBLE.test(name) && !HIDDEN.test(name), { message: 'invalid_text' });
/** The highest version of this order the sender has seen: 1 is the original agreement. */
const expectedVersion = z.number().int().min(1);
const MAX_MINOR = 10_000_000;

const ChangeBody = z.strictObject({
  expectedVersion, note: z.string().trim().min(1).max(MESSAGE_MAX_CHARS).refine(isWellFormed, { message: 'invalid_text' }),
});
const RevisionBody = z.strictObject({
  expectedVersion,
  /** The request this answers. */
  changeId: uuid,
  /** The new total less the current one. The server computes it again and refuses any other number. */
  deltaMinor: z.number().int().min(-MAX_MINOR).max(MAX_MINOR),
  /** The complete new list. Left out, the lines stay; with a single line its price absorbs the difference. */
  lines: z.array(z.strictObject({
    listingVersionId: uuid, optionKey: z.string().trim().min(1).max(80).optional(), quantity: z.number().int().min(1).max(ORDER_POLICY.maxQuantityPerLine),
    unitPriceMinor: z.number().int().min(0).max(MAX_MINOR).optional(),
    addedAllergens: z.array(foodName).max(40).optional(), addedCrossContact: z.array(foodName).max(40).optional(),
  })).min(1).max(20).optional(),
  deliveryMinor: z.number().int().min(0).max(100_000).optional(),
  address: DeliveryAddress.optional(),
  portions: z.number().int().min(1).max(1000).optional(),
  description: z.string().trim().min(1).max(MESSAGE_MAX_CHARS).refine(isWellFormed, { message: 'invalid_text' }).optional(),
});
const HistoryQuery = z.strictObject({ requestsBefore: uuid.optional(), revisionsBefore: z.coerce.number().int().min(1).max(2_000_000_000).optional() });
const VoteBody = z.strictObject({ expectedVersion, decision: z.enum(['approve', 'reject']) });
type RevisionInput = z.infer<typeof RevisionBody>;

/** Moving an order to another time is P03-11's, and changing how it is received is not offered. Said plainly, not as an unknown field. */
function refuseOtherChanges(req: FastifyRequest): void {
  requirePerson(req);
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  if (['slotId', 'startsAt', 'endsAt', 'date', 'window', 'schedule'].some((key) => key in body)) throw err.invalid('window_change_separate');
  if (['handoff', 'method', 'fulfillment'].some((key) => key in body)) throw err.invalid('handoff_change_not_supported');
}

/** The maker's text as written, or a refusal: terms cannot be masked and still be exact. */
function cleanText(text: string, now: Date): string {
  const screened = screenMessage(text, { now });
  if (screened.rejected) throw err.invalid(screened.rejected);
  if (screened.masked) throw err.invalid('contact_not_allowed');
  if (!VISIBLE.test(screened.text)) throw err.invalid('invalid_text');
  return screened.text;
}
/** A request is a message, so contact details in it are hidden rather than refused. */
function cleanNote(note: string, now: Date): string {
  const { text } = screenOrRefuse(note, { now });
  if (!VISIBLE.test(text)) throw err.invalid('invalid_text');
  return text;
}

/**
 * The receipt's digest of a body that may name an allergy or an address. It is keyed, so the stored digest cannot be used to test
 * guesses about either.
 */
const sealed = (deps: AppDeps, body: unknown) => createHmac('sha256', deps.config.DEV_TOKEN_SECRET).update(`order-change:${digest(body)}`).digest('hex');

const plainName = (name: string) => name.normalize('NFC').replace(/\s+/gu, ' ').trim();
const nameKey = (name: string) => plainName(name.toLowerCase());
function combined(...lists: (readonly string[])[]): string[] {
  const names = new Map<string, string>();
  for (const name of lists.flat()) if (!names.has(nameKey(name))) names.set(nameKey(name), plainName(name));
  return [...names.values()].sort();
}
/** The names in the first list that no other list has. */
function without(names: readonly string[], ...known: (readonly string[])[]): string[] {
  const seen = new Set(known.flat().map(nameKey));
  return combined(names.filter((name) => !seen.has(nameKey(name))));
}

// ---- terms ---------------------------------------------------------------------------------------------------------------

interface Line {
  listingId: string; listingVersionId: string; title: string; optionKey: string | null; optionLabel: string | null; quantity: number; unitPriceMinor: number;
  ingredients: string[]; allergensDeclared: string[]; crossContact: string[];
  /** Server only: what one unit takes from the slot, or the stock it comes from. */
  workUnits: number; stockItemId: string | null;
}
interface Totals { productMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number; totalMinor: number }
/** Everything a change can touch, plus the window, which it cannot. Stored whole on both sides of a revision. */
export interface AgreementTerms {
  portions: number | null; description: string | null; method: 'pickup' | 'delivery'; address: NormalizedAddress | null;
  schedule: { slotId: string; startsAt: string; endsAt: string; zone: string } | null;
  lines: Line[]; totals: Totals;
}
interface Limits { cutoffAt: Date | null; latestStart: Date | null }

/**
 * The terms in force. Address, lines, scope and totals: the snapshot of the last activated revision, or else the original order
 * (`seller_orders.terms` for the address). Window: the order's schedule record; `assertChangeable` refuses an order that has been moved.
 */
async function currentAgreement(db: Queryable, order: OrderRow): Promise<{ terms: AgreementTerms; limits: Limits }> {
  const { rows: [dated] } = await db.query<{ slotId: string; startsAt: Date; endsAt: Date; cutoffAt: Date | null; zone: string; latestStart: string }>(
    `SELECT slot_id AS "slotId", receiving_starts_at AS "startsAt", receiving_ends_at AS "endsAt", cutoff_at AS "cutoffAt", snapshot->>'zone' AS zone,
       snapshot->>'latestPreparationStart' AS "latestStart" FROM order_schedule_terms WHERE seller_order_id = $1 AND slot_id IS NOT NULL`, [order.id]);
  const schedule = dated ? { slotId: dated.slotId, startsAt: dated.startsAt.toISOString(), endsAt: dated.endsAt.toISOString(), zone: dated.zone } : null;
  const limits = { cutoffAt: dated?.cutoffAt ?? null, latestStart: dated ? new Date(dated.latestStart) : null };
  return { terms: { ...await activeTerms(db, order.id) ?? await originalTerms(db, order), schedule }, limits };
}

/** The terms of the last change that took effect, or null when the original order still stands. */
export async function activeTerms(db: Queryable, orderId: string): Promise<AgreementTerms | null> {
  const { rows: [active] } = await db.query<{ terms: AgreementTerms }>(
    `SELECT proposed_snapshot AS terms FROM order_revisions WHERE seller_order_id = $1 AND state = 'activated' ORDER BY version DESC LIMIT 1`, [orderId]);
  return active?.terms ?? null;
}

/** The order as it was bought, without its window. Every row read here is written once. */
export async function originalTerms(db: Queryable, order: OrderRow): Promise<Omit<AgreementTerms, 'schedule'>> {
  const { rows: options } = await db.query<{ lineId: string; optionKey: string; workUnits: number; label: string }>(
    `SELECT line_id AS "lineId", option_key AS "optionKey", work_units AS "workUnits", snapshot->>'label' AS label FROM order_line_options WHERE seller_order_id = $1`, [order.id]);
  const { rows: [quote] } = order.terms?.quote ? await db.query<{ portions: number | null; description: string }>(
    `SELECT portions, scope->>'description' AS description FROM quote_versions WHERE id = $1`, [order.terms.quote.quoteVersionId]) : { rows: [] };
  const lines: Line[] = (await getOrderItems(db, order.id)).map((item) => {
    const option = options.find((o) => o.lineId === item.lineId);
    return {
      listingId: item.listingId, listingVersionId: item.listingVersionId, title: item.title, optionKey: option?.optionKey ?? null, optionLabel: option?.label ?? null,
      quantity: item.quantity, unitPriceMinor: item.unitPriceMinor, ingredients: item.ingredients, allergensDeclared: item.allergensDeclared,
      crossContact: item.crossContact, workUnits: option?.workUnits ?? 0, stockItemId: item.stockItemId,
    };
  }).sort(byListing);
  return {
    portions: quote?.portions ?? null, description: quote?.description ?? null, method: order.method ?? 'pickup',
    address: order.terms?.fulfillment ? normalizeAddress(order.terms.fulfillment.address) : null, lines,
    totals: { productMinor: order.netProductMinor, serviceFeeMinor: order.serviceFeeMinor, deliveryMinor: order.deliveryMinor, taxMinor: order.taxMinor, totalMinor: order.totalMinor },
  };
}
const byListing = (a: Line, b: Line) => (a.listingId < b.listingId ? -1 : a.listingId > b.listingId ? 1 : 0);

const totalsOf = (lines: readonly Line[], deliveryMinor: number): Totals => {
  const priced = priceQuote(lines, deliveryMinor);
  return { productMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor, deliveryMinor: priced.deliveryMinor, taxMinor: 0, totalMinor: priced.totalMinor };
};

/** The unit price that makes a one-line order cost exactly `totalMinor`. Every cent on the unit moves the total, so there is at most one. */
function solveUnitPrice(line: Line, deliveryMinor: number, totalMinor: number, currentMinor: number): number {
  const total = (unitPriceMinor: number) => totalsOf([{ ...line, unitPriceMinor }], deliveryMinor).totalMinor;
  let [low, high] = [1, MAX_MINOR];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (total(middle) < totalMinor) low = middle + 1; else high = middle;
  }
  if (total(low) === totalMinor) return low;
  throw err.invalid('delta_not_reachable', { nearestMinor: [...(low > 1 ? [total(low - 1)] : []), total(low)].map((minor) => minor - currentMinor) });
}

type AskedLine = NonNullable<RevisionInput['lines']>[number];
type Product = Pick<Line, 'listingVersionId' | 'optionKey'>;
const sameProduct = (a: Product, b: Product) => a.listingVersionId === b.listingVersionId && a.optionKey === b.optionKey;

/**
 * A product that is not in the agreement yet, if the maker can sell it on this order now: on sale, at the version published now, with its
 * food facts complete. A proposal and its last approval both ask here. A version never changes, so an answer now covers what was read then.
 */
async function productOnSale(db: Queryable, order: OrderRow, terms: Pick<AgreementTerms, 'method' | 'schedule'>, product: { listingVersionId: string; optionKey?: string | null }) {
  const { listingVersionId } = product;
  const { rows: [version] } = await db.query<{
    listingId: string; title: string | null; currency: string; makerId: string; status: string; published: boolean; complete: boolean; ingredients: string[];
    allergens: string[] | null; cross: string[] | null; methods: string[]; orderTypes: string[]; stockItemId: string | null;
  }>(`SELECT v.listing_id AS "listingId", v.title, v.currency, l.maker_id AS "makerId", l.status, v.version IS NOT DISTINCT FROM l.published_version AS published,
        v.allergen_info_complete AS complete, v.ingredients, v.allergens_declared AS allergens, v.cross_contact AS "cross", v.methods, v.order_types AS "orderTypes",
        s.id AS "stockItemId"
      FROM listing_versions v JOIN listings l ON l.id = v.listing_id LEFT JOIN stock_items s ON s.listing_id = l.id WHERE v.id = $1`, [listingVersionId]);
  if (!version || version.makerId !== order.makerId) throw err.invalid('listing_not_found', { listingVersionId });
  if (!version.published) throw err.conflict('listing_version_changed', { listingId: version.listingId });
  if (version.status !== 'active' || !version.title || !version.complete || !version.allergens || !version.cross) throw err.conflict('listing_unavailable', { listingId: version.listingId });
  if (version.currency !== order.currency) throw err.conflict('currency_mismatch');
  const facts = { listingId: version.listingId, listingVersionId, title: version.title };
  if (!terms.schedule) {
    if (!version.orderTypes.includes('ready') || (terms.method === 'pickup' && !version.methods.includes('pickup'))) throw err.conflict('method_unavailable', { listingId: version.listingId });
    if (!version.stockItemId) throw err.conflict('insufficient_stock', { stockItemId: null, available: 0 });
    return { ...facts, optionKey: null, optionLabel: null, ingredients: version.ingredients, allergens: version.allergens, cross: version.cross, workUnits: 0, stockItemId: version.stockItemId };
  }
  const option = await pickOption(db, listingVersionId, product.optionKey ?? undefined, terms.method, QUOTED_ORDER_TYPES);
  if (option.currency !== order.currency) throw err.conflict('currency_mismatch');
  return {
    ...facts, optionKey: option.optionKey, optionLabel: option.label, ingredients: option.ingredients, allergens: [...version.allergens, ...option.allergensDeclared!],
    cross: [...version.cross, ...option.crossContact!], workUnits: option.workUnits, stockItemId: null,
  };
}

/**
 * One proposed line. The product the customer already bought keeps the words and disclosures they bought it with, whatever the maker has
 * published since. Anything else must be on sale now. Allergens can be added and never taken off.
 */
async function proposedLine(db: Queryable, order: OrderRow, current: AgreementTerms, asked: AskedLine, now: Date): Promise<Line & { priced: boolean }> {
  if (!current.schedule && asked.optionKey !== undefined) throw err.invalid('option_not_allowed', { listingVersionId: asked.listingVersionId });
  const added = (names: string[] | undefined) => (names ?? []).map((name) => cleanText(name, now).toLowerCase());
  const disclosed = (allergens: string[], cross: string[]) => ({
    allergensDeclared: combined(allergens, added(asked.addedAllergens)), crossContact: combined(cross, added(asked.addedCrossContact)) });
  const price = { quantity: asked.quantity, unitPriceMinor: asked.unitPriceMinor ?? 0, priced: asked.unitPriceMinor !== undefined };

  const kept = current.lines.find((line) => sameProduct(line, { listingVersionId: asked.listingVersionId, optionKey: asked.optionKey ?? null }));
  if (kept) return { ...kept, ...price, ...disclosed(kept.allergensDeclared, kept.crossContact) };

  const { allergens, cross, ...product } = await productOnSale(db, order, current, asked);
  // Allergens the maker had added for this customer stay with the product when only its variant or version changes.
  const before = current.schedule ? current.lines.find((line) => line.listingId === product.listingId) : undefined;
  const own = before ? await addedForThisOrder(db, before) : { allergens: [], cross: [] };
  return { ...product, ...price, ...disclosed([...allergens, ...own.allergens], [...cross, ...own.cross]) };
}

/** What a line declares beyond its published listing and variant. */
async function addedForThisOrder(db: Queryable, line: Line): Promise<{ allergens: string[]; cross: string[] }> {
  const { rows: [version] } = await db.query<{ allergens: string[] | null; cross: string[] | null }>(
    'SELECT allergens_declared AS allergens, cross_contact AS "cross" FROM listing_versions WHERE id = $1', [line.listingVersionId]);
  const option = (await listVersionOptions(db, line.listingVersionId)).find((candidate) => candidate.optionKey === line.optionKey);
  return {
    allergens: without(line.allergensDeclared, version.allergens ?? [], option?.allergensDeclared ?? []),
    cross: without(line.crossContact, version.cross ?? [], option?.crossContact ?? []),
  };
}

/** The complete new terms. The description has been screened by the caller, once. */
async function proposedTerms(db: Queryable, order: OrderRow, current: AgreementTerms, input: RevisionInput, now: Date): Promise<AgreementTerms> {
  if (current.method === 'pickup' && (input.deliveryMinor !== undefined || input.address)) throw err.invalid('pickup_has_no_delivery');
  const asked: AskedLine[] = input.lines ?? current.lines.map((line) => ({
    listingVersionId: line.listingVersionId, ...(line.optionKey ? { optionKey: line.optionKey } : {}), quantity: line.quantity,
    ...(current.lines.length > 1 ? { unitPriceMinor: line.unitPriceMinor } : {}),
  }));
  const built: Awaited<ReturnType<typeof proposedLine>>[] = [];
  for (const line of asked) {
    const next = await proposedLine(db, order, current, line, now);
    if (built.some((other) => other.listingId === next.listingId)) throw err.invalid('duplicate_line', { listingId: next.listingId });
    built.push(next);
  }
  const lines = built.map(({ priced: _p, ...line }) => line).sort(byListing);
  const deliveryMinor = input.deliveryMinor ?? current.totals.deliveryMinor;
  const wanted = current.totals.totalMinor + input.deltaMinor;
  if (built.some((line) => !line.priced)) {
    if (lines.length > 1) throw err.invalid('line_prices_required');
    lines[0].unitPriceMinor = solveUnitPrice(lines[0], deliveryMinor, wanted, current.totals.totalMinor);
  }
  const totals = totalsOf(lines, deliveryMinor);
  if (totals.productMinor <= 0) throw err.invalid('product_total_required');
  if (totals.totalMinor !== wanted) throw err.invalid('delta_mismatch', { computedDeltaMinor: totals.totalMinor - current.totals.totalMinor });
  let address = current.address;
  if (input.address) {
    for (const part of [input.address.line1, input.address.line2, input.address.city]) if (part) cleanText(part, now);
    const given = normalizeAddress(input.address);
    if (!address || addressDigest(given) !== addressDigest(address)) address = given;
  }
  return {
    portions: input.portions ?? current.portions, description: input.description ?? current.description,
    method: current.method, address, schedule: current.schedule, lines, totals,
  };
}

/** The names of what moved, so a client can point at it. An unchanged total with a changed line still names the line. */
function changedFields(before: AgreementTerms, after: AgreementTerms): string[] {
  const fields = (terms: AgreementTerms): Record<string, unknown> => ({
    lines: terms.lines, portions: terms.portions, description: terms.description, address: terms.address, ...terms.totals });
  const [old, next] = [fields(before), fields(after)];
  return ['lines', 'portions', 'description', 'address', 'productMinor', 'serviceFeeMinor', 'deliveryMinor', 'taxMinor', 'totalMinor']
    .filter((field) => digest(old[field] ?? null) !== digest(next[field] ?? null));
}

/** New food facts, apart from everything else, compared product by product. A client must have these acknowledged before an approval. */
function attentionOf(before: AgreementTerms, after: AgreementTerms) {
  const added = (pick: (line: Line) => string[]) => after.lines.flatMap((line) => {
    const old = before.lines.find((other) => other.listingId === line.listingId);
    const names = without(pick(line).map((name) => name.toLowerCase()), old ? pick(old) : []);
    return names.length ? [{ title: line.title, names }] : [];
  });
  const changedItems = after.lines
    .filter((line) => !before.lines.some((old) => sameProduct(old, line)))
    .map((line) => ({ title: line.title, optionLabel: line.optionLabel }));
  const found = {
    newAllergens: added((line) => line.allergensDeclared), newCrossContact: added((line) => line.crossContact), newIngredients: added((line) => line.ingredients), changedItems };
  return { required: Object.values(found).some((list) => list.length > 0), ...found };
}

// ---- extra capacity ------------------------------------------------------------------------------------------------------

export const workOf = (terms: AgreementTerms) => terms.lines.reduce((sum, line) => sum + line.quantity * line.workUnits, 0);

/** Only what the new terms need beyond the terms in force. Less work or stock holds nothing and gives nothing back before activation. */
export function extrasNeeded(before: AgreementTerms, after: AgreementTerms) {
  const work = after.schedule ? workOf(after) - workOf(before) : 0;
  const stock = after.schedule ? [] : after.lines.flatMap((line) => {
    const units = line.quantity - (before.lines.find((old) => old.stockItemId === line.stockItemId)?.quantity ?? 0);
    return units > 0 ? [{ stockItemId: line.stockItemId!, units }] : [];
  });
  return { slots: work > 0 ? [{ slotId: after.schedule!.slotId, units: work }] : [], stock };
}

// ---- which orders can change ---------------------------------------------------------------------------------------------

/**
 * A paid, confirmed order that has not left, is not being cancelled, and whose handoff neither side has begun to confirm. The caller holds
 * the order, which cancelling, departing and handing over also take.
 */
async function assertChangeable(db: Queryable, order: OrderRow): Promise<void> {
  if (order.status !== 'confirmed' || order.paymentStatus !== 'succeeded' || order.cancelRequestedAt || order.dispatchedAt) {
    throw err.conflict('change_not_available', { status: order.status });
  }
  if (await handoffBegun(db, order.id)) throw err.conflict('change_not_available', { status: order.status, reason: 'handoff_started' });
  // The slot, cutoff and preparation start below are read from the order's first schedule, which can never be rewritten. After an accepted
  // move they are the old ones, and extra work would be held on the wrong slot. P03-11 supplies the new ones and lifts this.
  const moved = await db.query(`SELECT 1 FROM window_responses WHERE seller_order_id = $1 AND decision = 'accept'`, [order.id]);
  if (moved.rowCount) throw err.conflict('change_not_available', { status: order.status, reason: 'rescheduled' });
}

/** Either side has begun to confirm the handoff, or has asked for help with it. */
export async function handoffBegun(db: Queryable, orderId: string): Promise<boolean> {
  return !!(await db.query(
    `SELECT 1 FROM handoff_confirmations WHERE seller_order_id = $1 UNION ALL SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL`, [orderId])).rowCount;
}

/** Fixed when the proposal is made: 5 minutes after the agreed window starts, or 5 minutes from now once it has started. Exclusive. */
function answerDeadline(schedule: AgreementTerms['schedule'], now: Date): Date {
  if (!schedule) return addMs(now, READY_VALIDITY_MS);
  const start = new Date(schedule.startsAt);
  return addMs(isOpen(now, start) ? start : now, ANSWER_AFTER_START_MS);
}

/**
 * The one place that says whether work can be added after orders for the slot have closed or preparation had to start. It can, because both
 * sides must approve (Ahmed Salah, 2026-12-23, awaiting Abdulrahman Ibrahim). Set this to true to refuse it, at the proposal and at the
 * last approval. Capacity and stock are always checked.
 */
const REFUSE_EXTRA_WORK_AFTER_CLOSING: boolean = false;
function assertExtraWorkAllowed(limits: Limits, now: Date): void {
  if (REFUSE_EXTRA_WORK_AFTER_CLOSING && [limits.cutoffAt, limits.latestStart].some((at) => at !== null && !isOpen(now, at))) throw err.conflict('change_window_closed');
}

/**
 * Less food for the same money is a higher price too (Ahmed Salah, 2026-12-25, awaiting Abdulrahman Ibrahim). No product that stays may cost
 * more by the piece, and a smaller agreed size may keep at most its share of the old product total, rounded down to the cent. Both compare
 * with the agreement in force, so half as many pieces for half the size may cost half, not a quarter.
 */
function foodCostsMore(before: AgreementTerms, after: AgreementTerms): boolean {
  if (after.lines.some((line) => before.lines.some((old) => sameProduct(old, line) && line.unitPriceMinor > old.unitPriceMinor))) return true;
  if (before.portions === null || after.portions === null || after.portions >= before.portions) return false;
  return after.totals.productMinor * before.portions > before.totals.productMinor * after.portions; // whole numbers: the same as rounding down
}

/** What a change sells that the agreement does not already cover. Anything here must be allowed when it is proposed and at the last approval. */
function newlySold(before: AgreementTerms, after: AgreementTerms) {
  const extras = extrasNeeded(before, after);
  const products = after.lines.filter((line) => !before.lines.some((old) => sameProduct(old, line)));
  const moved = after.address !== null && before.address !== null && addressDigest(after.address) !== addressDigest(before.address);
  // Counted by the piece, so fewer of another product, or a lower price, does not hide it. The agreed size belongs to no line, so a bigger
  // one, or one where none was agreed, is more of every product.
  const bigger = (after.portions ?? 0) > (before.portions ?? 0);
  const more = after.lines.filter((line) => before.lines.some((old) => sameProduct(old, line) && (bigger || line.quantity > old.quantity))).map((line) => line.listingId);
  return {
    extras, products, more, any: extras.slots.length > 0 || extras.stock.length > 0 || products.length > 0 || moved || more.length > 0,
    /** The customer pays more in all, more goes to the delivery fee, which is the maker's without commission, or the food itself costs more. */
    dearer: after.totals.totalMinor > before.totals.totalMinor || after.totals.deliveryMinor > before.totals.deliveryMinor || foodCostsMore(before, after),
    /** Listings that go somewhere they were not going before. */
    delivered: after.address ? (moved ? after.lines : products).map((line) => line.listingId) : [],
  };
}
type Sold = ReturnType<typeof newlySold>;

/** Keeps every listing named by the terms as it is until the transaction ends. After the stock and slots, before the maker. */
const lockListings = (tx: Tx, terms: AgreementTerms) =>
  tx.query('SELECT id FROM listings WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE', [terms.lines.map((line) => line.listingId)]);

/**
 * Whether this maker may sell anything more, or ask more for it, now. Locks the maker and the market, so the answer holds until the
 * transaction ends. The caller holds the listings.
 */
async function assertMaySell(tx: Tx, order: OrderRow, sold: Sold): Promise<void> {
  if (!sold.any && !sold.dearer) return;
  const { rows: [maker] } = await tx.query<Pick<MakerRow, 'status'>>('SELECT status FROM makers WHERE id = $1 FOR SHARE', [order.makerId]);
  if (sold.any) {
    const { rows: [market] } = await tx.query<{ state: string }>('SELECT state FROM markets WHERE id = $1 FOR SHARE', [order.marketId]);
    if (maker.status !== 'active' || market.state !== 'active') throw err.conflict('maker_unavailable');
  }
  if (sold.dearer && !mayRaiseOrderPrice(maker.status)) throw err.conflict('maker_restricted');
  const listingId = await firstStoppedListing(tx, sold.more);
  if (listingId) throw err.conflict('listing_stopped', { listingId });
}

/** Reasons that say something about the maker or a stopped product. The customer gets one answer for all of them. */
export const MAKER_ONLY = ['maker_unavailable', 'maker_restricted', 'listing_stopped'];
const refusalFor = (party: 'customer' | 'maker', order: OrderRow, refusal: DomainError) =>
  (party === 'customer' && MAKER_ONLY.includes(refusal.code) ? err.conflict('change_not_available', { status: order.status }) : refusal);

async function assertDelivered(tx: Tx, deps: AppDeps, order: OrderRow, sold: Sold, address: NormalizedAddress | null): Promise<void> {
  if (!address) return;
  for (const listingId of sold.delivered) {
    const coverage = await evaluateCoverage(tx, deps, { makerId: order.makerId, listingId, address }).catch((error: unknown) => {
      if (error instanceof DomainError) return { delivery: false, reason: error.code };
      throw error;
    });
    if (!coverage.delivery) throw err.conflict('delivery_unavailable', { listingId, reason: coverage.reason });
  }
}

/** The same questions as at the proposal, asked again for the last approval. Returns the refusal, so the caller can answer in its own order. */
async function refusalToSell(tx: Tx, deps: AppDeps, order: OrderRow, before: AgreementTerms, after: AgreementTerms): Promise<DomainError | null> {
  const sold = newlySold(before, after);
  try {
    await assertMaySell(tx, order, sold);
    for (const product of sold.products) await productOnSale(tx, order, after, product);
    await assertDelivered(tx, deps, order, sold, after.address);
    return null;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
}

/**
 * Whether the extra payment of an agreed change may still be taken, asked again each time one is made or sent. Returns the reason why not, or
 * null. A restriction is named first, whatever else is wrong. A product the change adds must not be stopped either; one its maker has only
 * paused was already agreed. `restriction` asks about the maker alone: for money that has arrived, and once more just before the change takes
 * effect, also when it sells something more for the same total. The caller holds the order and its payment and reads the clock after this. The change's stock and slots come first, because ending it gives them back.
 */
export async function extraPaymentRefusal(tx: Tx, order: OrderRow, change: { revisionId: string; base: AgreementTerms; proposed: AgreementTerms },
  ask: 'everything' | 'restriction'): Promise<string | null> {
  const sold = newlySold(change.base, change.proposed);
  await lockRevisionResources(tx, await revisionResources(tx, change.revisionId));
  try {
    if (ask === 'everything') await lockListings(tx, change.proposed);
    const sameTotal = change.proposed.totals.totalMinor === change.base.totals.totalMinor;
    await assertMaySell(tx, order, { ...sold, dearer: sold.dearer || (sameTotal && sold.any), any: false, more: [] });
    if (ask === 'everything') await assertMaySell(tx, order, { ...sold, more: [...sold.more, ...sold.products.map((line) => line.listingId)] });
    return null;
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
}

// ---- revisions -----------------------------------------------------------------------------------------------------------

type State = 'proposed' | 'settling' | 'activated' | 'rejected' | 'expired' | 'superseded' | 'canceled' | 'failed';
interface RevisionRow {
  id: string; version: number; baseVersion: number; changeId: string | null; base: AgreementTerms; proposed: AgreementTerms; currency: string; deltaMinor: number;
  termsDigest: string; deadlineAt: Date; state: State; createdAt: Date; resolvedAt: Date | null;
}
const REVISION_COLUMNS = `id, version, base_version AS "baseVersion", change_request_id AS "changeId", base_agreement AS base, proposed_snapshot AS proposed, currency,
  delta_minor AS "deltaMinor", terms_digest AS "termsDigest", deadline_at AS "deadlineAt", state, created_at AS "createdAt", resolved_at AS "resolvedAt"`;

/** The latest version of the order's terms anyone has written, and whether an agreed one is waiting for its money. */
async function changeState(db: Queryable, orderId: string): Promise<{ version: number; settling: boolean }> {
  const { rows: [row] } = await db.query<{ version: number; settling: boolean }>(
    `SELECT coalesce(max(version), 1) AS version, coalesce(bool_or(state = 'settling'), false) AS settling FROM order_revisions WHERE seller_order_id = $1`, [orderId]);
  return row;
}
async function assertLatest(tx: Tx, orderId: string, expected: number) {
  const state = await changeState(tx, orderId);
  if (state.settling) throw err.conflict('change_settling', { currentVersion: state.version });
  if (expected !== state.version) throw err.conflict('revision_changed', { currentVersion: state.version });
  return state;
}
const ids = (orderId: string, revision: { id: string; version: number }) => ({ orderId, revisionId: revision.id, version: revision.version });

export async function requestChange({ tx, actor, deps }: TxContext, orderId: string, input: z.infer<typeof ChangeBody>) {
  const order = await lockOrder(tx, orderId);
  const role = await resolveViewer(tx, order, actor);
  const now = deps.clock.now(); // after the lock
  await assertChangeable(tx, order);
  await assertLatest(tx, orderId, input.expectedVersion);
  const { rows: [change] } = await tx.query<{ id: string }>(
    `INSERT INTO order_change_requests (seller_order_id, maker_id, market_id, customer_id, note, actor_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [orderId, order.makerId, order.marketId, order.customerId, cleanNote(input.note, now), actor.personId, now]);
  await recordAudit(tx, { actorId: actor.personId, action: 'order.change_requested', subjectType: 'seller_order', subjectId: orderId, marketId: order.marketId,
    after: { changeId: change.id, by: role }, at: now });
  await notify(tx, { recipientId: role === 'customer' ? await makerPersonId(tx, order.makerId) : order.customerId,
    eventKey: `order.change_requested:${change.id}`, kind: 'order.change_requested', payload: { orderId, changeId: change.id }, now });
  return { changeId: change.id };
}

export async function proposeRevision({ tx, actor, deps }: TxContext, orderId: string, input: RevisionInput) {
  const order = await lockOrder(tx, orderId);
  if (await resolveViewer(tx, order, actor) !== 'maker') throw err.forbidden(); // only the maker names terms and a price
  await assertChangeable(tx, order);
  const { version: latest } = await assertLatest(tx, orderId, input.expectedVersion);
  const change = await tx.query('SELECT 1 FROM order_change_requests WHERE id = $1 AND seller_order_id = $2', [input.changeId, orderId]);
  if (!change.rowCount) throw err.notFound('change_not_found');
  const { terms: current, limits } = await currentAgreement(tx, order);
  // A confirmed order carries neither today. Changing one that did would need the rules for them, which do not exist.
  const listed = current.lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0);
  if (current.totals.taxMinor !== 0 || listed !== current.totals.productMinor) throw err.conflict('change_not_available', { status: order.status, reason: 'tax_or_discount' });

  const minimumMinor = minimumChargeMinor(order.currency); // the bank would not take a smaller payment
  if (input.deltaMinor > 0 && input.deltaMinor < minimumMinor) throw err.invalid('increase_below_minimum', { minimumMinor, currency: order.currency });

  // Screened once, before any stock or slot is locked: a long text can take a while.
  const asked = input.description === undefined ? input : { ...input, description: cleanText(input.description, deps.clock.now()) };
  // Read once to learn what to lock, then again under the locks, whose answer is the one used.
  const draft = await proposedTerms(tx, order, current, asked, deps.clock.now());
  const { rows: [open] } = await tx.query<{ id: string }>(`SELECT id FROM order_revisions WHERE seller_order_id = $1 AND state = 'proposed'`, [orderId]);
  const held = open ? await liveRevisionHolds(tx, open.id) : [];
  const planned = newlySold(current, draft);
  const needed = planned.extras;
  await lockRevisionResources(tx, {
    stockItemIds: [...held.flatMap((hold) => hold.stockItemId ?? []), ...needed.stock.map((item) => item.stockItemId)],
    slotIds: [...held.flatMap((hold) => hold.slotId ?? []), ...needed.slots.map((slot) => slot.slotId)],
  });
  await lockListings(tx, draft);
  await assertMaySell(tx, order, planned);
  const now = deps.clock.now(); // after every lock

  const proposed = await proposedTerms(tx, order, current, asked, now);
  if (!changedFields(current, proposed).length) throw err.invalid('nothing_changed');
  const sold = newlySold(current, proposed);
  await assertDelivered(tx, deps, order, sold, proposed.address);
  const { extras } = sold;
  if (extras.slots.length) assertExtraWorkAllowed(limits, now);
  const deadlineAt = answerDeadline(current.schedule, now);
  const heldUntil = new Date(Math.min(addMs(now, EXTRAS_HELD_MS).getTime(), deadlineAt.getTime()));

  // The earlier proposal and its votes end here, in the same transaction that holds what this one needs. If that fails, it still stands.
  await closeProposal(tx, order, 'superseded', { actorId: actor.personId, now });
  const { rows: [agreement] } = await tx.query<{ version: number }>('SELECT active_invoice_version AS version FROM order_agreements WHERE seller_order_id = $1', [orderId]);
  const fixed = { orderId, version: latest + 1, baseVersion: agreement?.version ?? 1, currency: order.currency, base: current, proposed,
    deltaMinor: proposed.totals.totalMinor - current.totals.totalMinor, policyVersion: POLICY_VERSION, deadlineAt: deadlineAt.toISOString() };
  const { rows: [revision] } = await tx.query<{ id: string }>(
    `INSERT INTO order_revisions (seller_order_id, maker_id, market_id, customer_id, version, base_version, change_request_id, base_agreement, proposed_snapshot, currency,
       delta_minor, terms_digest, policy_version, deadline_at, state, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'proposed', $15, $16) RETURNING id`,
    [orderId, order.makerId, order.marketId, order.customerId, fixed.version, fixed.baseVersion, input.changeId, JSON.stringify(current), JSON.stringify(proposed),
      order.currency, fixed.deltaMinor, digest(fixed), POLICY_VERSION, deadlineAt, actor.personId, now]);
  await holdRevisionExtras(tx, { revisionId: revision.id, sellerOrderId: orderId, makerId: order.makerId, marketId: order.marketId, actorId: actor.personId,
    expiresAt: heldUntil, now, ...extras });
  if (heldUntil < deadlineAt && (extras.slots.length || extras.stock.length)) {
    await enqueueJob(tx, { kind: 'order.change_extras_release', operationKey: `order.change_extras_release:${revision.id}`, payload: { orderId, revisionId: revision.id }, dueAt: heldUntil, now });
  }
  await enqueueJob(tx, { kind: 'order.change_expiry', operationKey: `order.change_expiry:${revision.id}`, payload: { orderId, revisionId: revision.id }, dueAt: deadlineAt, now });
  await recordAudit(tx, { actorId: actor.personId, action: 'order.change_proposed', subjectType: 'order_revision', subjectId: revision.id, marketId: order.marketId,
    after: { orderId, version: fixed.version, deltaMinor: fixed.deltaMinor, totalMinor: proposed.totals.totalMinor }, at: now });
  await notify(tx, { recipientId: order.customerId, eventKey: `order.change_proposed:${revision.id}`, kind: 'order.change_proposed',
    payload: ids(orderId, { id: revision.id, version: fixed.version }), now });
  return { revisionId: revision.id, version: fixed.version, state: 'proposed', currency: order.currency, deltaMinor: fixed.deltaMinor,
    totalMinor: proposed.totals.totalMinor, deadlineAt: deadlineAt.toISOString() };
}

export async function voteOnRevision({ tx, actor, deps }: TxContext, orderId: string, revisionId: string, input: z.infer<typeof VoteBody>) {
  const order = await lockOrder(tx, orderId);
  const party = await resolveViewer(tx, order, actor);
  const { rows: [revision] } = await tx.query<RevisionRow>(`SELECT ${REVISION_COLUMNS} FROM order_revisions WHERE id = $1 AND seller_order_id = $2`, [revisionId, orderId]);
  if (!revision) throw err.notFound('revision_not_found');
  const { version: latest } = await changeState(tx, orderId);
  const { rows: votes } = await tx.query<{ party: string; decision: string }>('SELECT party, decision FROM revision_votes WHERE revision_id = $1', [revisionId]);
  // Take what this vote may reserve or give back before reading the clock.
  const resources = revision.state === 'proposed' ? await revisionResources(tx, revisionId) : { stockItemIds: [], slotIds: [] };
  await lockRevisionResources(tx, resources);
  const completes = input.decision === 'approve' && votes.some((vote) => vote.party !== party && vote.decision === 'approve');
  let refusal: DomainError | null = null;
  if (completes && revision.state === 'proposed') {
    await lockListings(tx, revision.proposed);
    refusal = await refusalToSell(tx, deps, order, revision.base, revision.proposed);
  }
  const now = deps.clock.now(); // after every lock: time spent waiting counts
  if (revision.version !== latest || input.expectedVersion !== revision.version) throw err.conflict('revision_changed', { currentVersion: latest });
  if (revision.state === 'expired' || (revision.state === 'proposed' && !isOpen(now, revision.deadlineAt))) throw err.conflict('revision_expired');

  const answer = (state: string) => ({ revisionId, version: revision.version, state });
  const mine = votes.find((vote) => vote.party === party);
  if (mine && mine.decision !== input.decision) throw err.conflict('already_voted', { decision: mine.decision });
  if (mine) return answer(revision.state === 'proposed' ? 'awaiting_other' : revision.state);
  if (revision.state !== 'proposed') throw err.conflict('revision_closed', { state: revision.state });
  if (input.decision === 'approve') await assertChangeable(tx, order);

  await tx.query(
    `INSERT INTO revision_votes (revision_id, seller_order_id, market_id, party, decision, terms_digest, decided_at, actor_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7)`,
    [revisionId, orderId, order.marketId, party, input.decision, revision.termsDigest, now, actor.personId]);
  await recordAudit(tx, { actorId: actor.personId, action: input.decision === 'approve' ? 'order.change_approved' : 'order.change_rejected', subjectType: 'order_revision',
    subjectId: revisionId, marketId: order.marketId, after: { orderId, version: revision.version, by: party }, at: now });
  const maker = await makerPersonId(tx, order.makerId);
  const other = party === 'customer' ? maker : order.customerId;
  if (input.decision === 'reject') {
    await closeProposal(tx, order, 'rejected', { actorId: actor.personId, now });
    await notify(tx, { recipientId: other, eventKey: `order.change_rejected:${revisionId}`, kind: 'order.change_rejected', payload: ids(orderId, revision), now });
    return answer('rejected');
  }
  if (!completes) {
    await notify(tx, { recipientId: other, eventKey: `order.change_approved:${revisionId}`, kind: 'order.change_approved', payload: ids(orderId, revision), now });
    return answer('awaiting_other');
  }
  // Both have approved this version. The comparison they saw must still start from the terms in force.
  const { terms: current, limits } = await currentAgreement(tx, order);
  if (digest(current) !== digest(revision.base)) throw err.conflict('agreement_changed');
  if (refusal) throw refusalFor(party, order, refusal); // the maker could not propose this now, so it cannot be agreed now either
  if (resources.slotIds.length) assertExtraWorkAllowed(limits, now);
  await secureRevisionHolds(tx, { revisionId, now }); // throws, and so records no vote, when released extras are gone
  await tx.query(`UPDATE order_revisions SET state = 'settling' WHERE id = $1 AND state = 'proposed'`, [revisionId]);
  await recordAudit(tx, { actorId: actor.personId, action: 'order.change_agreed', subjectType: 'order_revision', subjectId: revisionId, marketId: order.marketId,
    after: { orderId, version: revision.version, deltaMinor: revision.deltaMinor }, at: now });
  await startSettlement(tx, order, revision, { actorId: actor.personId, now }); // durable here; no money moves inside this transaction
  for (const recipientId of [order.customerId, maker]) {
    await notify(tx, { recipientId, eventKey: `order.change_agreed:${revisionId}`, kind: 'order.change_agreed', payload: ids(orderId, revision), now });
  }
  return answer('settling');
}

/** Ends a proposal nobody finished answering. It looks at the state first, so an agreed change is never touched, however late this runs. */
export const handleChangeExpiry: JobHandler = async (job, deps, lease) => {
  const { orderId, revisionId } = z.object({ orderId: uuid, revisionId: uuid }).parse(job.payload);
  await lease.withLease(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const now = deps.clock.now(); // after the lock
    const { rows: [revision] } = await tx.query<{ id: string; version: number; state: State; deadlineAt: Date }>(
      `SELECT id, version, state, deadline_at AS "deadlineAt" FROM order_revisions WHERE id = $1 AND seller_order_id = $2`, [revisionId, orderId]);
    if (revision?.state !== 'proposed') return;
    if (isOpen(now, revision.deadlineAt)) throw new RetryLater('change still open', revision.deadlineAt.getTime() - now.getTime());
    await closeProposal(tx, order, 'expired', { actorId: null, now });
    for (const recipientId of [order.customerId, await makerPersonId(tx, order.makerId)]) {
      await notify(tx, { recipientId, eventKey: `order.change_expired:${revisionId}`, kind: 'order.change_expired', payload: ids(orderId, revision), now });
    }
  });
};

/**
 * Gives a proposal's extras back once their time limit has passed. The proposal stays open, and its last approval takes them again if they
 * are still there. An agreed change has no time limit and is never touched.
 */
export const handleExtrasRelease: JobHandler = async (job, deps, lease) => {
  const { orderId, revisionId } = z.object({ orderId: uuid, revisionId: uuid }).parse(job.payload);
  await lease.withLease(async (tx) => {
    const order = await lockOrder(tx, orderId);
    const now = deps.clock.now(); // after the lock
    const { rows: [hold] } = await tx.query<{ until: Date | null }>(
      `SELECT max(h.expires_at) AS until FROM revision_holds h JOIN order_revisions r ON r.id = h.revision_id
       WHERE r.id = $1 AND r.seller_order_id = $2 AND r.state = 'proposed' AND h.state = 'held'`, [revisionId, orderId]);
    if (!hold.until) return;
    if (isOpen(now, hold.until)) throw new RetryLater('extras still reserved', hold.until.getTime() - now.getTime());
    await releaseRevisionHolds(tx, { revisionId, now });
    await recordAudit(tx, { actorId: null, action: 'order.change_extras_released', subjectType: 'order_revision', subjectId: revisionId, marketId: order.marketId, after: { orderId }, at: now });
  });
};

// ---- reads ---------------------------------------------------------------------------------------------------------------

type VoteRow = { revisionId: string; party: 'customer' | 'maker'; decision: 'approve' | 'reject'; decidedAt: Date };
/** What the state is now. A proposal past its deadline has expired, whether or not the timer has run. */
const stateAt = (revision: { state: State; deadlineAt: Date }, now: Date): State =>
  revision.state === 'proposed' && !isOpen(now, revision.deadlineAt) ? 'expired' : revision.state;
const awaiting = (state: State, votes: readonly Pick<VoteRow, 'party'>[]) =>
  (state === 'proposed' ? (['customer', 'maker'] as const).filter((party) => !votes.some((vote) => vote.party === party)) : []);

function termsView(terms: AgreementTerms) {
  const { address, lines, ...rest } = terms;
  return { ...rest, delivery: address ? { address } : null, lines: lines.map(({ workUnits: _w, stockItemId: _s, ...line }) => line) };
}

interface ExtrasRow { revisionId: string; held: boolean; heldUntil: Date | null }
/** Whether the extra work and food are reserved now. When they are not, the last approval still takes them if they are free. */
async function extrasOf(db: Queryable, revisionIds: readonly string[]): Promise<ExtrasRow[]> {
  return (await db.query<ExtrasRow>(
    `SELECT revision_id AS "revisionId", bool_and(state <> 'released') AS held, max(expires_at) FILTER (WHERE state = 'held') AS "heldUntil"
     FROM revision_holds WHERE revision_id = ANY($1::uuid[]) GROUP BY revision_id`, [revisionIds])).rows;
}

function revisionView(revision: RevisionRow, votes: readonly VoteRow[], extras: ExtrasRow | undefined, role: 'customer' | 'maker', now: Date) {
  const state = stateAt(revision, now);
  const voteOf = (party: VoteRow['party']) => {
    const vote = votes.find((candidate) => candidate.party === party);
    return vote ? { decision: vote.decision, decidedAt: vote.decidedAt } : null;
  };
  return {
    revisionId: revision.id, version: revision.version, baseVersion: revision.baseVersion, changeId: revision.changeId, state, currency: revision.currency,
    labels: COMPARISON_LABELS, current: termsView(revision.base), proposed: termsView(revision.proposed), deltaMinor: revision.deltaMinor,
    changes: changedFields(revision.base, revision.proposed), attention: attentionOf(revision.base, revision.proposed),
    votes: { customer: voteOf('customer'), maker: voteOf('maker') }, awaiting: awaiting(state, votes),
    extras: { needed: extras !== undefined, held: extras?.held ?? false, heldUntil: extras?.heldUntil ?? null },
    deadlineAt: revision.deadlineAt, createdAt: revision.createdAt,
    // Capacity is the maker's own business.
    ...(role === 'maker' && revision.base.schedule ? { extraWorkUnits: Math.max(0, workOf(revision.proposed) - workOf(revision.base)) } : {}),
  };
}

async function votesOn(db: Queryable, revisionIds: readonly string[]): Promise<VoteRow[]> {
  return (await db.query<VoteRow>(
    `SELECT revision_id AS "revisionId", party, decision, decided_at AS "decidedAt" FROM revision_votes WHERE revision_id = ANY($1::uuid[])`, [revisionIds])).rows;
}

/** The newest page of each list, and where the next older page starts. The open or settling proposal is always the newest. */
async function listChanges({ tx, actor, now }: TxContext, orderId: string, page: z.infer<typeof HistoryQuery>) {
  const order = await getOrder(tx, orderId);
  const role = await resolveViewer(tx, order, actor);
  const { rows: requests } = await tx.query<{ changeId: string; actorId: string; note: string; createdAt: Date }>(
    `SELECT id AS "changeId", actor_id AS "actorId", note, created_at AS "createdAt" FROM order_change_requests WHERE seller_order_id = $1
       AND ($2::uuid IS NULL OR (created_at, id) < (SELECT created_at, id FROM order_change_requests WHERE id = $2 AND seller_order_id = $1))
     ORDER BY created_at DESC, id DESC LIMIT ${PAGE + 1}`, [orderId, page.requestsBefore ?? null]);
  const { rows: revisions } = await tx.query<RevisionRow>(`SELECT ${REVISION_COLUMNS} FROM order_revisions
     WHERE seller_order_id = $1 AND ($2::int IS NULL OR version < $2) ORDER BY version DESC LIMIT ${PAGE + 1}`, [orderId, page.revisionsBefore ?? null]);
  const older = { requests: requests.length > PAGE ? requests[PAGE - 1].changeId : null, revisions: revisions.length > PAGE ? revisions[PAGE - 1].version : null };
  const shown = revisions.slice(0, PAGE);
  const shownIds = shown.map((revision) => revision.id);
  const [votes, extras, state] = [await votesOn(tx, shownIds), await extrasOf(tx, shownIds), await changeState(tx, orderId)];
  return {
    currentVersion: state.version, canChange: !state.settling && await isChangeable(tx, order),
    requests: requests.slice(0, PAGE).map(({ actorId, ...request }) => ({ ...request, by: actorId === order.customerId ? 'customer' : 'maker' })),
    revisions: shown.map((revision) => revisionView(revision, votes.filter((vote) => vote.revisionId === revision.id), extras.find((row) => row.revisionId === revision.id), role, now)),
    older, serverNow: now,
  };
}

async function isChangeable(db: Queryable, order: OrderRow): Promise<boolean> {
  try {
    await assertChangeable(db, order);
    return true;
  } catch (error) {
    if (error instanceof DomainError) return false;
    throw error;
  }
}

async function readRevision({ tx, actor, now }: TxContext, orderId: string, revisionId: string) {
  const order = await getOrder(tx, orderId);
  const role = await resolveViewer(tx, order, actor);
  const { rows: [revision] } = await tx.query<RevisionRow>(`SELECT ${REVISION_COLUMNS} FROM order_revisions WHERE id = $1 AND seller_order_id = $2`, [revisionId, orderId]);
  if (!revision) throw err.notFound('revision_not_found');
  return { ...revisionView(revision, await votesOn(tx, [revisionId]), (await extrasOf(tx, [revisionId]))[0], role, now), serverNow: now };
}

/** A pointer for the order screen while a change is open or waiting for its money. The order's own terms and totals stay the binding ones. */
export async function pendingChange(db: Queryable, order: OrderRow, now: Date) {
  if (!order.confirmedAt || !(await revisionsReady(db))) return null;
  const { rows: [revision] } = await db.query<Pick<RevisionRow, 'id' | 'version' | 'state' | 'deltaMinor' | 'deadlineAt'>>(
    `SELECT id, version, state, delta_minor AS "deltaMinor", deadline_at AS "deadlineAt" FROM order_revisions
     WHERE seller_order_id = $1 AND state IN ('proposed', 'settling') ORDER BY version DESC LIMIT 1`, [order.id]);
  if (!revision || stateAt(revision, now) === 'expired') return null;
  const votes = await votesOn(db, [revision.id]);
  return { revisionId: revision.id, version: revision.version, state: revision.state, deltaMinor: revision.deltaMinor, awaiting: awaiting(revision.state, votes),
    ...(revision.state === 'proposed' ? { deadlineAt: revision.deadlineAt } : { settlement: await readSettlementState(db, revision.id) }) };
}

// ---- routes --------------------------------------------------------------------------------------------------------------

/** No geocoder is waited on inside the transaction, and none is asked for anyone but the order's maker. */
async function locateProposal(deps: AppDeps, personId: string, orderId: unknown, body: unknown): Promise<CoverageDeps> {
  const [order, asked] = [uuid.safeParse(orderId), RevisionBody.safeParse(body ?? {})];
  if (!order.success || !asked.success) return deps; // the command refuses it
  const { rows: [row] } = await deps.pool.query<{ makerId: string; address: NormalizedAddress | null }>(
    `SELECT o.maker_id AS "makerId", coalesce((SELECT r.proposed_snapshot->'address' FROM order_revisions r WHERE r.seller_order_id = o.id AND r.state = 'activated'
        ORDER BY r.version DESC LIMIT 1), o.terms->'fulfillment'->'address') AS address FROM seller_orders o JOIN makers m ON m.id = o.maker_id
     WHERE o.id = $1 AND m.person_id = $2 AND o.method = 'delivery' AND o.status = 'confirmed'`, [order.data, personId]);
  const address = asked.data.address ?? row?.address;
  return row && address ? locateAhead(deps, [{ makerId: row.makerId, fulfillment: { method: 'delivery', address } }]) : deps;
}

/**
 * The same for an approval of a change that sends something to an address it was not going to. Asked only for a party, and for the first
 * approval too: two sent together cannot tell which of them will complete it.
 */
async function locateVote(deps: AppDeps, personId: string, params: { orderId?: string; revisionId?: string }, body: unknown): Promise<CoverageDeps> {
  const [order, revision, asked] = [uuid.safeParse(params.orderId), uuid.safeParse(params.revisionId), VoteBody.safeParse(body ?? {})];
  if (!order.success || !revision.success || !asked.success || asked.data.decision !== 'approve') return deps;
  const { rows: [row] } = await deps.pool.query<{ makerId: string; base: AgreementTerms; proposed: AgreementTerms }>(
    `SELECT r.maker_id AS "makerId", r.base_agreement AS base, r.proposed_snapshot AS proposed FROM order_revisions r JOIN makers m ON m.id = r.maker_id
     WHERE r.id = $1 AND r.seller_order_id = $2 AND r.state = 'proposed' AND $3 IN (r.customer_id, m.person_id)`,
    [revision.data, order.data, personId]);
  if (!row?.proposed.address || !newlySold(row.base, row.proposed).delivered.length) return deps;
  return locateAhead(deps, [{ makerId: row.makerId, fulfillment: { method: 'delivery', address: row.proposed.address } }]);
}

export function registerAmendmentRoutes(app: FastifyInstance, deps: AppDeps) {
  app.post('/v1/orders/:orderId/changes', async (req, reply) => {
    refuseOtherChanges(req);
    return command(deps, 'order.change_request', ChangeBody, async (ctx, { params, body }) => created(await requestChange(ctx, uuid.parse(params.orderId), body)),
      { digestBody: (body) => sealed(deps, { ...body, note: cleanNote(body.note, deps.clock.now()) }) })(req, reply);
  });
  app.post('/v1/orders/:orderId/revisions', async (req, reply) => {
    refuseOtherChanges(req);
    const located = await locateProposal(deps, requirePerson(req), (req.params as { orderId?: string }).orderId, req.body);
    return command(deps, 'order.change_propose', RevisionBody, async (ctx, { params, body }) =>
      created(await proposeRevision({ ...ctx, deps: located }, uuid.parse(params.orderId), body)), { digestBody: (body) => sealed(deps, body) })(req, reply);
  });
  app.post('/v1/orders/:orderId/revisions/:revisionId/votes', async (req, reply) => {
    const located = await locateVote(deps, requirePerson(req), req.params as { orderId?: string; revisionId?: string }, req.body);
    return command(deps, 'order.change_vote', VoteBody, async (ctx, { params, body }) =>
      ok(await voteOnRevision({ ...ctx, deps: located }, uuid.parse(params.orderId), uuid.parse(params.revisionId), body)))(req, reply);
  });
  app.get('/v1/orders/:orderId/changes', query(deps, (ctx, { params, query: page }) => listChanges(ctx, uuid.parse(params.orderId), HistoryQuery.parse(page))));
  app.get('/v1/orders/:orderId/revisions/:revisionId', query(deps, (ctx, { params }) => readRevision(ctx, uuid.parse(params.orderId), uuid.parse(params.revisionId))));
}
