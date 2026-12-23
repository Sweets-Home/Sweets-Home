import { addMs, isOpen, priceSellerOrder } from '@sah/domain';
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { command, created, ok, query, type TxContext } from '../../http/command';
import { ORDER_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { notify } from '../../platform/notifications';
import type { AppDeps } from '../../worker-deps';
import { combined, VISIBLE } from '../catalog/allergy-sharing';
import { DELIVERY_SELECT, type DeliveryPolicy } from '../fulfillment/fulfillment';
import { getMarket } from '../markets/markets';
import { isWellFormed, screenMessage } from './messages';
import { loadOrderableSlot, pickOption, slotTermsOf, workUnitsNeeded } from './preorder';
import { getPreorderPolicy } from './preorder-policy';
import { uuid } from './validation';

// P03-05 · Immutable quotes (R11.01).
//
// A maker publishes numbered versions of a quote on an inquiry. A published version never changes: a change is the next version. The
// customer accepts one exact version and gets a consent, which one checkout can use once. Nothing is held while they negotiate; the
// checkout takes the slot, as for any preorder.
//
// Lock order: the order or checkout first, then the inquiry, the consent, stock, the maker's calendar, the slot. The clock is read last.

/** Ahmed Salah's decision, awaiting Abdulrahman Ibrahim: 24 hours from sending, or the latest time preparation can start if sooner. */
export const QUOTE_VALIDITY_MS = 24 * 3_600_000;
const VALIDITY_POLICY = 'quote-validity-24h-v1';
/** Ahmed Salah's decision, awaiting Abdulrahman Ibrahim: how many versions one inquiry can have. */
export const MAX_QUOTE_VERSIONS = 20;
export const QUOTE_EXPIRED = { en: 'Quote expired', ar: 'انتهت صلاحية العرض' } as const;

const minor = (max: number) => z.number().int().min(0).max(max);
/** Not allowed in an allergen's name: two names that look the same must be the same. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u;
const foodName = z.string().trim().min(1).max(80)
  .refine((name) => isWellFormed(name) && VISIBLE.test(name) && !HIDDEN.test(name), { message: 'invalid_text' });
export const QuoteBody = z.strictObject({
  /** The version this one replaces, as the maker last saw it. 0 for the first. */
  expectedVersion: z.number().int().min(0),
  slotId: uuid,
  handoff: z.enum(['pickup', 'delivery']),
  /** The ZIP the delivery fee is for. The street address is the customer's to give, at checkout. */
  deliveryPostalCode: z.string().regex(/^\d{5}$/).optional(),
  deliveryMinor: minor(100_000).optional(),
  priceMinor: z.number().int().positive().max(10_000_000),
  portions: z.number().int().min(1).max(1000).optional(),
  description: z.string().trim().min(1).max(2000).refine(isWellFormed, { message: 'invalid_text' }),
  lines: z.array(z.strictObject({
    listingVersionId: uuid, optionKey: z.string().trim().min(1).max(80), quantity: z.number().int().min(1).max(ORDER_POLICY.maxQuantityPerLine),
    unitPriceMinor: minor(10_000_000).optional(),
    /** Allergens this custom work adds. They are added to the listing's and the variant's lists and can never shorten them. */
    addedAllergens: z.array(foodName).max(40).optional(), addedCrossContact: z.array(foodName).max(40).optional(),
  })).min(1).max(20),
}).refine((quote) => (quote.handoff === 'delivery') === (quote.deliveryPostalCode !== undefined)
  && (quote.handoff === 'delivery') === (quote.deliveryMinor !== undefined), { message: 'A delivery quote, and only that, names its ZIP and its fee' });
const AcceptBody = z.strictObject({ expectedVersion: z.number().int().positive() });

interface QuoteLine {
  listingId: string; listingVersionId: string; title: string; optionKey: string; optionLabel: string; disclosureVersion: number; quantity: number; unitPriceMinor: number;
  ingredients: string[]; allergensDeclared: string[]; crossContact: string[];
}
interface QuoteScope {
  description: string; deliveryPostalCode: string | null; slotTerms: string;
  schedule: { slotId: string; startsAt: string; endsAt: string; zone: string; cutoffAt: string | null };
  lines: QuoteLine[];
}
interface QuoteRow {
  id: string; inquiryId: string; version: number; scope: QuoteScope; portions: number | null; referenceMedia: string[]; allergySnapshot: { notes: string | null } | null;
  handoff: 'pickup' | 'delivery'; currency: string; productMinor: number; serviceFeeMinor: number; deliveryMinor: number; taxMinor: number; totalMinor: number;
  termsDigest: string; deadlineAt: Date; expiresAt: Date; createdAt: Date;
}
const quoteColumns = (scope = 'q.scope') => `q.id, q.inquiry_id AS "inquiryId", q.version, ${scope} AS scope, q.portions, q.reference_media AS "referenceMedia", q.allergy_snapshot AS "allergySnapshot",
  q.handoff, q.currency, q.product_minor AS "productMinor", q.service_fee_minor AS "serviceFeeMinor", q.delivery_minor AS "deliveryMinor", q.tax_minor AS "taxMinor",
  q.total_minor AS "totalMinor", q.terms_digest AS "termsDigest", q.deadline_at AS "deadlineAt", q.expires_at AS "expiresAt", q.created_at AS "createdAt"`;

interface Party { id: string; customerId: string; makerId: string; marketId: string; makerPersonId: string; role: 'customer' | 'maker' }
/** The two parties of an inquiry. Everyone else sees "not found". Parties never change, so no lock is needed. */
async function partyOf(db: Queryable, personId: string, inquiryId: string): Promise<Party> {
  const { rows: [row] } = await db.query<Omit<Party, 'role'>>(
    `SELECT i.id, i.customer_id AS "customerId", i.maker_id AS "makerId", i.market_id AS "marketId", m.person_id AS "makerPersonId"
     FROM inquiries i JOIN makers m ON m.id = i.maker_id WHERE i.id = $1`, [inquiryId]);
  const role = row && (row.customerId === personId ? 'customer' as const : row.makerPersonId === personId ? 'maker' as const : null);
  if (!row || !role) throw err.notFound('inquiry_not_found');
  return { ...row, role };
}

interface InquiryState { currentVersion: number; orderId: string | null; portions: number | null; referenceMedia: string[]; allergyNotes: string | null }
async function lockInquiry(tx: Tx, inquiryId: string): Promise<InquiryState> {
  const { rows: [row] } = await tx.query<InquiryState>(
    `SELECT COALESCE(current_quote_version, 0) AS "currentVersion", seller_order_id AS "orderId", portions, reference_media AS "referenceMedia",
       allergy_notes AS "allergyNotes" FROM inquiries WHERE id = $1 FOR UPDATE`, [inquiryId]);
  if (row.orderId) throw err.conflict('inquiry_converted', { orderId: row.orderId }); // a confirmed order changes by amendment (P03-06)
  return row;
}

/** The unfinished order made from any quote of this inquiry. At most one exists. The caller holds the inquiry, which admission also takes. */
async function openOrder(tx: Tx, inquiry: { id: string; customerId: string; makerId: string }) {
  const { rows: [order] } = await tx.query<{ id: string; status: string }>(
    `SELECT id, status FROM seller_orders WHERE customer_id = $1 AND maker_id = $2 AND order_type = 'preorder' AND status IN ('held', 'maker_pending', 'accepted')
       AND terms->'quote'->>'inquiryId' = $3`, [inquiry.customerId, inquiry.makerId, inquiry.id]);
  return order;
}

/** The maker's text as written, or a refusal. A quote cannot be masked and still be the maker's exact words. */
function cleanText(text: string, now: Date): string {
  const screened = screenMessage(text, { now });
  if (screened.rejected) throw err.invalid(screened.rejected);
  if (screened.masked) throw err.invalid('contact_not_allowed');
  if (!VISIBLE.test(screened.text)) throw err.invalid('invalid_text');
  return screened.text;
}

/** What each unit costs. The lines must add up to the price the maker typed, so the customer never sees two different sums. */
function unitPrices(priceMinor: number, lines: readonly { quantity: number; unitPriceMinor?: number }[]): number[] {
  if (lines.length === 1 && lines[0].unitPriceMinor === undefined && priceMinor % lines[0].quantity === 0) return [priceMinor / lines[0].quantity];
  const prices = lines.map((line) => {
    if (line.unitPriceMinor === undefined) throw err.invalid('line_prices_required');
    return line.unitPriceMinor;
  });
  const sum = prices.reduce((total, price, index) => total + price * lines[index].quantity, 0);
  if (sum !== priceMinor) throw err.invalid('quote_total_mismatch', { linesMinor: sum, priceMinor });
  return prices;
}

export function priceQuote(lines: readonly { listingId: string; quantity: number; unitPriceMinor: number }[], deliveryMinor: number) {
  return priceSellerOrder({
    lines: lines.map((line) => ({ lineId: line.listingId, unitPriceMinor: line.unitPriceMinor, quantity: line.quantity })),
    orderDiscountMinor: 0, serviceFeeBps: ORDER_POLICY.serviceFeeBps, commissionBps: ORDER_POLICY.marketplaceCommissionBps, deliveryMinor, taxMinor: 0,
  });
}

export async function publishQuote({ tx, actor, deps }: TxContext, inquiryId: string, input: z.infer<typeof QuoteBody>) {
  const party = await partyOf(tx, actor.personId, inquiryId);
  if (party.role !== 'maker') throw err.forbidden();
  const inquiry = await lockInquiry(tx, inquiryId);
  await tx.query('SELECT id FROM maker_calendars WHERE maker_id = $1 FOR SHARE', [party.makerId]);
  await tx.query(`SELECT id FROM listings WHERE id IN (SELECT listing_id FROM listing_versions WHERE id = ANY($1::uuid[])) ORDER BY id FOR SHARE`,
    [input.lines.map((line) => line.listingVersionId)]);
  const { rows: [maker] } = await tx.query<{ status: string }>('SELECT status FROM makers WHERE id = $1 FOR SHARE', [party.makerId]);
  await tx.query('SELECT id FROM markets WHERE id = $1 FOR SHARE', [party.marketId]);
  const now = deps.clock.now(); // after every lock

  if (inquiry.currentVersion >= MAX_QUOTE_VERSIONS) throw err.conflict('quote_limit_reached', { limit: MAX_QUOTE_VERSIONS });
  if (input.expectedVersion !== inquiry.currentVersion) throw err.conflict('quote_changed', { currentVersion: inquiry.currentVersion });
  // An order the maker has been given is answered first. One still in its buffer is not mentioned: the maker may not know of it yet, and
  // it closes by itself when its quote is replaced.
  const open = await openOrder(tx, party);
  if (open && open.status !== 'held') throw err.conflict('quote_in_checkout', { orderId: open.id });
  const market = await getMarket(tx, party.marketId);
  if (maker.status !== 'active' || market.state !== 'active') throw err.conflict('maker_unavailable');
  const policy = await getPreorderPolicy(tx, market.id, now);
  if (!policy) throw err.conflict('preorders_unavailable');

  const description = cleanText(input.description, now);
  const slot = await loadOrderableSlot(tx, party.makerId, input.slotId, now, { replyCloseMarginMs: policy.replyCloseMarginMs });
  const prices = unitPrices(input.priceMinor, input.lines);
  const delivery = input.handoff === 'delivery' ? (await tx.query<DeliveryPolicy>(DELIVERY_SELECT, [party.makerId])).rows[0] : undefined;
  if (input.handoff === 'delivery' && (!delivery?.enabled || market.country !== 'US' || !market.postalCodes.includes(input.deliveryPostalCode!)
    || !delivery.postalCodes.includes(input.deliveryPostalCode!))) throw err.conflict('delivery_unavailable');

  const lines: (QuoteLine & { optionId: string; workUnits: number })[] = [];
  for (const [index, line] of input.lines.entries()) {
    const { rows: [version] } = await tx.query<{
      listingId: string; title: string; currency: string; makerId: string; status: string; published: boolean; complete: boolean; allergens: string[] | null; cross: string[] | null;
    }>(`SELECT v.listing_id AS "listingId", v.title, v.currency, l.maker_id AS "makerId", l.status, v.version IS NOT DISTINCT FROM l.published_version AS published,
          v.allergen_info_complete AS complete, v.allergens_declared AS allergens, v.cross_contact AS "cross"
        FROM listing_versions v JOIN listings l ON l.id = v.listing_id WHERE v.id = $1`, [line.listingVersionId]);
    if (!version || version.makerId !== party.makerId) throw err.invalid('listing_not_found', { listingVersionId: line.listingVersionId });
    if (!version.published) throw err.conflict('listing_version_changed', { listingId: version.listingId });
    if (version.status !== 'active' || !version.complete || !version.allergens || !version.cross) throw err.conflict('listing_unavailable', { listingId: version.listingId });
    if (lines.some((other) => other.listingId === version.listingId)) throw err.invalid('duplicate_line', { listingId: version.listingId });
    if (delivery && !delivery.listingIds.includes(version.listingId)) throw err.conflict('method_unavailable', { listingId: version.listingId });
    const option = await pickOption(tx, line.listingVersionId, line.optionKey, input.handoff, QUOTED_ORDER_TYPES);
    if (version.currency !== market.currency || option.currency !== market.currency) throw err.conflict('currency_mismatch');
    const added = (names: string[] | undefined) => (names ?? []).map((name) => cleanText(name, now).toLowerCase());
    lines.push({
      listingId: version.listingId, listingVersionId: line.listingVersionId, title: version.title, optionKey: option.optionKey, optionLabel: option.label,
      disclosureVersion: option.disclosureVersion, quantity: line.quantity, unitPriceMinor: prices[index], ingredients: option.ingredients,
      allergensDeclared: combined(version.allergens, option.allergensDeclared!, added(line.addedAllergens)),
      crossContact: combined(version.cross, option.crossContact!, added(line.addedCrossContact)), optionId: option.id, workUnits: option.workUnits,
    });
  }
  // Nothing is held, so remaining work is not promised. Work beyond the whole window could never be sold.
  if (workUnitsNeeded(lines.map((line) => ({ quantity: line.quantity, option: line }))) > slot.slot.limitUnits) throw err.conflict('slot_too_small', { slotId: input.slotId });

  const priced = priceQuote(lines, input.deliveryMinor ?? 0);
  const totals = { productMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor, deliveryMinor: priced.deliveryMinor, taxMinor: 0, totalMinor: priced.totalMinor };
  const version = inquiry.currentVersion + 1;
  const scope: QuoteScope = {
    description, deliveryPostalCode: input.deliveryPostalCode ?? null, slotTerms: slotTermsOf(slot.calendar, slot.slot, policy.version),
    schedule: { slotId: input.slotId, startsAt: slot.slot.startsAt.toISOString(), endsAt: slot.slot.endsAt.toISOString(), zone: slot.calendar.zone,
      cutoffAt: slot.cutoffAt?.toISOString() ?? null },
    lines: lines.map(({ optionId: _o, workUnits: _w, ...line }) => line),
  };
  // Health data, and the only erasable part. The digest covers it with a random salt that is erased with it, so what remains cannot be
  // used to test guesses about someone's allergies.
  const allergySnapshot = { notes: inquiry.allergyNotes, salt: randomBytes(16).toString('hex') };
  const expiresAt = new Date(Math.min(addMs(now, QUOTE_VALIDITY_MS).getTime(), slot.latestStart.getTime()));
  const fixed = {
    inquiryId, version, makerId: party.makerId, marketId: party.marketId, customerId: party.customerId, slotId: input.slotId, scope,
    portions: input.portions ?? inquiry.portions, referenceMedia: inquiry.referenceMedia, allergySnapshot, handoff: input.handoff, currency: market.currency, ...totals,
    policyVersion: `${policy.version}/${ORDER_POLICY.pricingPolicyVersion}/${VALIDITY_POLICY}`, deadlineAt: slot.latestStart.toISOString(), expiresAt: expiresAt.toISOString(),
  };
  const { rows: [quote] } = await tx.query<{ id: string }>(
    `INSERT INTO quote_versions (inquiry_id, version, maker_id, market_id, customer_id, slot_id, scope, line_count, portions, reference_media, allergy_snapshot, handoff,
       currency, product_minor, service_fee_minor, delivery_minor, tax_minor, total_minor, terms_digest, policy_version, deadline_at, expires_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24) RETURNING id`,
    [inquiryId, version, party.makerId, party.marketId, party.customerId, input.slotId, JSON.stringify(scope), lines.length, fixed.portions, fixed.referenceMedia,
      JSON.stringify(allergySnapshot), input.handoff, market.currency, totals.productMinor, totals.serviceFeeMinor, totals.deliveryMinor, totals.taxMinor, totals.totalMinor,
      digest(fixed), fixed.policyVersion, slot.latestStart, expiresAt, actor.personId, now]);
  for (const [index, line] of lines.entries()) {
    await tx.query(
      `INSERT INTO quote_lines (quote_version_id, line_no, maker_id, market_id, listing_id, listing_version_id, option_id, quantity, unit_price_minor, actor_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [quote.id, index + 1, party.makerId, party.marketId, line.listingId, line.listingVersionId, line.optionId, line.quantity, line.unitPriceMinor, actor.personId, now]);
  }
  await tx.query('UPDATE inquiries SET current_quote_version = $2, first_reply_at = COALESCE(first_reply_at, $3), version = version + 1 WHERE id = $1', [inquiryId, version, now]);
  await recordAudit(tx, { actorId: actor.personId, action: 'quote.published', subjectType: 'quote_version', subjectId: quote.id, marketId: party.marketId,
    after: { inquiryId, version, totalMinor: totals.totalMinor }, at: now });
  await notify(tx, { recipientId: party.customerId, eventKey: `quote.published:${quote.id}`, kind: 'quote.published', payload: { inquiryId, quoteId: quote.id, version }, now });
  return { quoteId: quote.id, version, currency: market.currency, ...totals, expiresAt: expiresAt.toISOString() };
}

/** A quote is agreed work, so a variant sold only as custom work can be quoted too. */
export const QUOTED_ORDER_TYPES = ['preorder', 'custom'] as const;

export async function acceptQuote({ tx, actor, deps }: TxContext, inquiryId: string, quoteId: string, expectedVersion: number) {
  const party = await partyOf(tx, actor.personId, inquiryId);
  if (party.role !== 'customer') throw err.forbidden();
  const { currentVersion } = await lockInquiry(tx, inquiryId);
  const now = deps.clock.now(); // after the lock: a quote that expired while this waited is expired
  const { rows: [quote] } = await tx.query<QuoteRow>(`SELECT ${quoteColumns()} FROM quote_versions q WHERE q.id = $1 AND q.inquiry_id = $2`, [quoteId, inquiryId]);
  if (!quote) throw err.notFound('quote_not_found');
  if (quote.version !== expectedVersion || quote.version !== currentVersion) throw err.conflict('quote_changed', { currentVersion });
  if (!isOpen(now, quote.expiresAt)) throw err.conflict('quote_expired', { message: QUOTE_EXPIRED });
  const { rows: [prior] } = await tx.query<{ id: string }>('SELECT id FROM quote_consents WHERE quote_version_id = $1 AND customer_id = $2', [quoteId, actor.personId]);
  if (prior) return { isNew: false, consent: { consentId: prior.id, quoteId, version: quote.version } };
  const { rows: [consent] } = await tx.query<{ id: string }>(
    `INSERT INTO quote_consents (quote_version_id, customer_id, market_id, terms_digest, consented_at, actor_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $2, $5) RETURNING id`, [quoteId, actor.personId, party.marketId, quote.termsDigest, now]);
  await recordAudit(tx, { actorId: actor.personId, action: 'quote.accepted', subjectType: 'quote_version', subjectId: quoteId, marketId: party.marketId,
    after: { inquiryId, version: quote.version, consentId: consent.id }, at: now });
  await notify(tx, { recipientId: party.makerPersonId, eventKey: `quote.accepted:${quoteId}`, kind: 'quote.accepted', payload: { inquiryId, quoteId, version: quote.version }, now });
  return { isNew: true, consent: { consentId: consent.id, quoteId, version: quote.version } };
}

type ListedQuote = Omit<QuoteRow, 'scope'> & { scope: Omit<QuoteScope, 'lines'> & { lines?: QuoteLine[] }; linesDigest: string };
/** The names of the fields that moved between two versions, so a client can highlight them. */
function quoteChanges(before: ListedQuote | undefined, after: ListedQuote): string[] {
  if (!before) return [];
  const fields = (quote: ListedQuote): Record<string, unknown> => ({
    description: quote.scope.description, portions: quote.portions, handoff: quote.handoff, deliveryPostalCode: quote.scope.deliveryPostalCode, schedule: quote.scope.schedule,
    lines: quote.linesDigest, productMinor: quote.productMinor, serviceFeeMinor: quote.serviceFeeMinor, deliveryMinor: quote.deliveryMinor, taxMinor: quote.taxMinor,
    totalMinor: quote.totalMinor,
  });
  const [old, next] = [fields(before), fields(after)];
  return Object.keys(next).filter((field) => digest(old[field] ?? null) !== digest(next[field] ?? null));
}

/**
 * Every version, newest first. One of them has its lines: `fullId`, or else the current version. The others have null, because twenty
 * versions of the longest lines are megabytes, and an empty list would read as "no allergens". Whether a consent was used is the
 * customer's to see: the maker may not know of the order yet.
 */
export async function listQuotes({ tx, actor, now }: Pick<TxContext, 'tx' | 'actor' | 'now'>, inquiryId: string, fullId: string | null = null) {
  const { role } = await partyOf(tx, actor.personId, inquiryId);
  const { rows } = await tx.query<ListedQuote & { currentVersion: number; consentId: string | null; consentedAt: Date | null; consumedAt: Date | null }>(
    `SELECT ${quoteColumns("CASE WHEN COALESCE(q.id = $2, q.version = i.current_quote_version) THEN q.scope ELSE q.scope - 'lines' END")},
       md5((q.scope->'lines')::text) AS "linesDigest", i.current_quote_version AS "currentVersion", c.id AS "consentId",
       c.consented_at AS "consentedAt", c.consumed_at AS "consumedAt"
     FROM quote_versions q JOIN inquiries i ON i.id = q.inquiry_id LEFT JOIN quote_consents c ON c.quote_version_id = q.id AND c.customer_id = q.customer_id
     WHERE q.inquiry_id = $1 ORDER BY q.version DESC`, [inquiryId, fullId]);
  return {
    currentVersion: rows[0]?.currentVersion ?? 0,
    quotes: rows.map((quote, index) => {
      const state = quote.version !== quote.currentVersion ? 'replaced' : isOpen(now, quote.expiresAt) ? 'current' : 'expired';
      return {
        quoteId: quote.id, version: quote.version, state, ...(state === 'expired' ? { message: QUOTE_EXPIRED } : {}),
        description: quote.scope.description, portions: quote.portions, referenceMedia: quote.referenceMedia, handoff: quote.handoff,
        deliveryPostalCode: quote.scope.deliveryPostalCode, schedule: quote.scope.schedule, lines: quote.scope.lines ?? null, allergyNotes: quote.allergySnapshot?.notes ?? null,
        currency: quote.currency, totals: { productMinor: quote.productMinor, serviceFeeMinor: quote.serviceFeeMinor, deliveryMinor: quote.deliveryMinor,
          taxMinor: quote.taxMinor, totalMinor: quote.totalMinor },
        createdAt: quote.createdAt, expiresAt: quote.expiresAt, changes: quoteChanges(rows[index + 1], quote),
        consent: !quote.consentId ? null : role === 'maker' ? { consentedAt: quote.consentedAt }
          : { consentId: quote.consentId, consentedAt: quote.consentedAt, used: quote.consumedAt !== null },
        ...(role === 'maker' ? { latestPreparationStart: quote.deadlineAt } : {}),
      };
    }),
    serverNow: now,
  };
}

/** One version with all its lines, for its two parties. */
export async function getQuote(ctx: Pick<TxContext, 'tx' | 'actor' | 'now'>, inquiryId: string, quoteId: string) {
  const { currentVersion, quotes, serverNow } = await listQuotes(ctx, inquiryId, quoteId);
  const quote = quotes.find((candidate) => candidate.quoteId === quoteId);
  if (!quote) throw err.notFound('quote_not_found');
  return { currentVersion, quote, serverNow };
}

/** The quote an offer or an order was made from. Ids only: the terms stay in the quote. */
export interface QuoteReference { inquiryId: string; quoteVersionId: string; consentId: string; version: number; termsDigest: string; expiresAt: string }
export interface AgreedQuote {
  reference: QuoteReference; slotId: string; slotTerms: string; deadlineAt: Date; handoff: 'pickup' | 'delivery'; deliveryPostalCode: string | null; lines: QuoteLine[];
  totals: { productMinor: number; serviceFeeMinor: number; deliveryMinor: number; totalMinor: number };
}

/**
 * The quote behind a consent, if it can still be bought: this customer's consent to this maker's current, unexpired version, unused, with
 * no other order in progress from the same inquiry. A preview reads it; admission calls it again holding the inquiry and the consent.
 */
export async function loadAgreedQuote(tx: Tx, input: { consentId: string; customerId: string; makerId: string; marketId: string; now: Date }): Promise<AgreedQuote> {
  const { rows: [quote] } = await tx.query<QuoteRow & { currentVersion: number | null; orderId: string | null; consumedAt: Date | null; consentDigest: string }>(
    `SELECT ${quoteColumns()}, i.current_quote_version AS "currentVersion", i.seller_order_id AS "orderId", c.consumed_at AS "consumedAt", c.terms_digest AS "consentDigest"
     FROM quote_consents c JOIN quote_versions q ON q.id = c.quote_version_id JOIN inquiries i ON i.id = q.inquiry_id
     WHERE c.id = $1 AND c.customer_id = $2 AND q.maker_id = $3 AND q.market_id = $4`, [input.consentId, input.customerId, input.makerId, input.marketId]);
  if (!quote) throw err.notFound('quote_consent_not_found');
  if (quote.consumedAt) throw err.conflict('quote_consent_used');
  if (quote.orderId) throw err.conflict('inquiry_converted', { orderId: quote.orderId });
  if (quote.version !== quote.currentVersion || quote.consentDigest !== quote.termsDigest) throw err.conflict('quote_changed', { currentVersion: quote.currentVersion });
  if (!isOpen(input.now, quote.expiresAt)) throw err.conflict('quote_expired', { message: QUOTE_EXPIRED });
  const open = await openOrder(tx, { id: quote.inquiryId, customerId: input.customerId, makerId: input.makerId });
  if (open) throw err.conflict('quote_order_in_progress', { orderId: open.id });
  return {
    reference: { inquiryId: quote.inquiryId, quoteVersionId: quote.id, consentId: input.consentId, version: quote.version, termsDigest: quote.termsDigest,
      expiresAt: quote.expiresAt.toISOString() },
    slotId: quote.scope.schedule.slotId, slotTerms: quote.scope.slotTerms, deadlineAt: quote.deadlineAt, handoff: quote.handoff,
    deliveryPostalCode: quote.scope.deliveryPostalCode, lines: quote.scope.lines,
    totals: { productMinor: quote.productMinor, serviceFeeMinor: quote.serviceFeeMinor, deliveryMinor: quote.deliveryMinor, totalMinor: quote.totalMinor },
  };
}

/** Admission takes the inquiry, which every new version also takes, and then the consent. */
export async function lockQuoteForCheckout(tx: Tx, quote: Pick<QuoteReference, 'inquiryId' | 'consentId'>): Promise<void> {
  await tx.query('SELECT id FROM inquiries WHERE id = $1 FOR UPDATE', [quote.inquiryId]);
  await tx.query('SELECT id FROM quote_consents WHERE id = $1 FOR UPDATE', [quote.consentId]);
}

/** One consent, one checkout. Called with the order it pays for, so a refused order leaves the consent unused. */
export async function consumeConsent(tx: Tx, input: { consentId: string; sessionId: string; now: Date }): Promise<void> {
  const used = await tx.query('UPDATE quote_consents SET consumed_session_id = $2, consumed_at = $3 WHERE id = $1 AND consumed_session_id IS NULL',
    [input.consentId, input.sessionId, input.now]);
  if (used.rowCount !== 1) throw err.conflict('quote_consent_used');
}

export function registerQuoteRoutes(app: FastifyInstance, deps: AppDeps) {
  app.post('/v1/inquiries/:inquiryId/quotes', command(deps, 'quote.publish', QuoteBody, async (ctx, { params, body }) =>
    created(await publishQuote(ctx, uuid.parse(params.inquiryId), body))));
  app.post('/v1/inquiries/:inquiryId/quotes/:quoteId/accept', command(deps, 'quote.accept', AcceptBody, async (ctx, { params, body }) => {
    const { isNew, consent } = await acceptQuote(ctx, uuid.parse(params.inquiryId), uuid.parse(params.quoteId), body.expectedVersion);
    return isNew ? created(consent) : ok(consent);
  }));
  app.get('/v1/inquiries/:inquiryId/quotes', query(deps, async (ctx, { params }) => listQuotes(ctx, uuid.parse(params.inquiryId))));
  app.get('/v1/inquiries/:inquiryId/quotes/:quoteId', query(deps, async (ctx, { params }) =>
    getQuote(ctx, uuid.parse(params.inquiryId), uuid.parse(params.quoteId))));
}
