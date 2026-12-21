import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { getPublishedOptions, isOrderableOption, type ListingOption } from '../catalog/options';
import {
  addDays, ALTERNATIVE_LOOKAHEAD_DAYS, CHOOSE_ANOTHER_TIME, feasibleUnits, getCalendar, isRealDate, isSlotOrderable, localDateOf,
  MAX_ADVANCE_DAYS, MAX_ALTERNATIVES, remainingWork, resolveLocalInstant, slotsForDate, type Calendar, type Slot, type SkippedWindow,
} from './slots';
import { getItemStock } from './stock';

export interface PublicListing {
  listingId: string;
  versionId: string;
  title: string;
  description: string;
  priceMinor: number;
  currency: string;
  portion: string;
  ingredients: string[];
  allergensDeclared: string[];
  crossContact: string[];
  storage: string;
  methods: string[];
  orderTypes: string[];
  available: number;
  maker: { id: string; publicName: string; locality: string };
}

interface DiscoveryMarket {
  id: string;
  code: string;
  name: string;
  currency: string;
  currencyExponent: number;
  timezone: string;
  languages: string[];
  checkoutEnabled: boolean;
}

// Both public reads share the pinned version and an explicit allowlist.
const PUBLIC_SELECT = `
  SELECT l.id AS "listingId", v.id AS "versionId", v.title, v.description, v.price_minor AS "priceMinor", v.currency, v.portion,
    v.ingredients, v.allergens_declared AS "allergensDeclared", v.cross_contact AS "crossContact", v.storage,
    v.methods, v.order_types AS "orderTypes", COALESCE(s.on_hand - s.held, 0) AS available,
    json_build_object('id', m.id, 'publicName', m.public_name, 'locality', m.locality) AS maker
  FROM listings l
  JOIN listing_versions v ON v.listing_id = l.id AND v.version = l.published_version
  JOIN makers m ON m.id = l.maker_id AND m.market_id = l.market_id
  JOIN markets mk ON mk.id = l.market_id
  LEFT JOIN stock_items s ON s.listing_id = l.id AND s.maker_id = l.maker_id
  WHERE l.status = 'active' AND m.status = 'active' AND mk.browsing_enabled AND mk.state IN ('active', 'paused')
    AND v.allergen_info_complete AND v.allergens_declared IS NOT NULL AND v.cross_contact IS NOT NULL
    AND v.title IS NOT NULL AND v.description IS NOT NULL AND v.price_minor > 0 AND v.portion IS NOT NULL AND v.storage IS NOT NULL`;

export async function discover(db: Queryable, input: {
  marketId: string; q?: string;
}): Promise<{ market: DiscoveryMarket; listings: PublicListing[] }> {
  // One statement keeps market flags and listing visibility on the same snapshot.
  const { rows } = await db.query<{ market: DiscoveryMarket; listings: PublicListing[] }>(
    `SELECT json_build_object(
         'id', market.id, 'code', market.code, 'name', market.name, 'currency', market.currency,
         'currencyExponent', market.currency_exponent, 'timezone', market.timezone, 'languages', market.languages,
         'checkoutEnabled', market.state = 'active' AND market.checkout_enabled
       ) AS market,
       to_json(ARRAY(
         SELECT row_to_json(listed)
         FROM (
           ${PUBLIC_SELECT}
             AND l.market_id = $1 AND ($2::text IS NULL OR strpos(lower(v.title), lower($2)) > 0
               OR strpos(lower(v.description), lower($2)) > 0)
           ORDER BY (COALESCE(s.on_hand - s.held, 0) > 0) DESC, v.title, l.id
           LIMIT 100
         ) AS listed
       )) AS listings
     FROM markets market WHERE market.id = $1`,
    [input.marketId, input.q?.trim() || null],
  );
  if (!rows[0]) throw err.notFound('market_not_found');
  return rows[0];
}

export async function getPublicListing(db: Queryable, listingId: string): Promise<PublicListing> {
  const { rows } = await db.query<PublicListing>(`${PUBLIC_SELECT} AND l.id = $1`, [listingId]);
  if (!rows[0]) throw err.notFound('listing_not_found');
  return rows[0];
}

export interface SlotQuery { date?: string; time?: string; offset?: string; option?: string; method?: string }
interface OfferedSlot {
  id: string; startsAt: Date; endsAt: Date; remainingUnits: number; available: number; version: number;
  options: { optionKey: string; available: number }[];
}

function offer(slot: Slot, options: ListingOption[], stock: number | null): OfferedSlot | null {
  const remaining = remainingWork(slot);
  const offered = options
    .map((o) => ({ optionKey: o.optionKey, available: feasibleUnits(remaining, o.workUnits, stock) }))
    .filter((o) => o.available > 0);
  if (!offered.length) return null;
  return {
    id: slot.id, startsAt: slot.startsAt, endsAt: slot.endsAt, remainingUnits: remaining,
    available: Math.max(...offered.map((o) => o.available)), version: slot.version, options: offered,
  };
}

/**
 * Dated slots a buyer can still order a listing's variants into on one local date. Capacity is shared by every product of the
 * maker, and what can be sold is the lesser of the work left and the item stock. Empty results carry "Choose another time" and
 * the next eligible slots. Reading creates the slots the calendar calls for.
 */
export async function getListingSlots(tx: Tx, listingId: string, input: SlotQuery, now: Date) {
  const published = await getPublishedOptions(tx, listingId);
  if (!published) throw err.notFound('listing_not_found');
  const { rows: [owner] } = await tx.query<{ makerId: string }>('SELECT maker_id AS "makerId" FROM listings WHERE id = $1', [listingId]);
  const base = { listingId, slots: [] as OfferedSlot[], skipped: [] as SkippedWindow[] };

  let options = published.options;
  if (input.option !== undefined) {
    options = options.filter((o) => o.optionKey === input.option);
    if (!options.length || !isOrderableOption(options[0])) throw err.invalid('option_unavailable');
  }
  if (input.method !== undefined) {
    options = options.filter((o) => o.methods.includes(input.method!));
    if (input.option !== undefined && !options.length) throw err.invalid('option_unavailable');
  }
  options = options.filter(isOrderableOption);
  if (!options.length) return { ...base, date: input.date ?? null, zone: null, reason: 'no_orderable_options' };

  const calendar = await getCalendar(tx, owner.makerId, 'share');
  if (!calendar) return { ...base, date: input.date ?? null, zone: null, reason: 'no_calendar' };
  const today = localDateOf(calendar.zone, now);
  const date = input.date;
  if (!date || !isRealDate(date) || date < today || date > addDays(today, MAX_ADVANCE_DAYS)) throw err.invalid('date_out_of_range');

  let at: Date | null = null;
  let reason: string | null = null;
  if (input.time !== undefined) {
    const resolved = resolveLocalInstant(calendar.zone, `${date}T${input.time}`, input.offset);
    if (resolved.kind === 'ambiguous') {
      throw err.invalid('ambiguous_local_time', { candidates: resolved.candidates.map((c) => ({ offset: c.offset, instant: c.instant })) });
    }
    if (resolved.kind === 'offset_mismatch') throw err.invalid('offset_mismatch');
    if (resolved.kind === 'nonexistent') reason = 'nonexistent_local_time';
    else at = resolved.instant;
  }

  const stock = (await getItemStock(tx, [listingId])).get(listingId) ?? null;
  const eligible = async (day: string): Promise<{ offered: OfferedSlot[]; skipped: SkippedWindow[] }> => {
    const found = await slotsForDate(tx, owner.makerId, calendar, day, now);
    const offered = found.slots.filter((slot) => isSlotOrderable(calendar, slot, now))
      .map((slot) => offer(slot, options, stock)).filter((slot): slot is OfferedSlot => slot !== null);
    return { offered, skipped: found.skipped };
  };

  const requested = await eligible(date);
  const slots = reason ? [] : requested.offered.filter((slot) => !at || (slot.startsAt <= at && at < slot.endsAt));
  const result = { listingId, date, zone: calendar.zone, slots, skipped: requested.skipped, reason };
  if (slots.length) return result;

  const alternatives: (OfferedSlot & { date: string })[] = requested.offered.map((slot) => ({ ...slot, date }));
  const last = addDays(today, MAX_ADVANCE_DAYS);
  for (let day = addDays(date, 1); alternatives.length < MAX_ALTERNATIVES && day <= addDays(date, ALTERNATIVE_LOOKAHEAD_DAYS) && day <= last; day = addDays(day, 1)) {
    for (const slot of (await eligible(day)).offered) alternatives.push({ ...slot, date: day });
  }
  return { ...result, prompt: CHOOSE_ANOTHER_TIME, alternatives: alternatives.slice(0, MAX_ALTERNATIVES) };
}

export type { Calendar };
