import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { getPublishedOptions, isOrderableOption, type ListingOption } from '../catalog/options';
import { publicBadges } from '../catalog/public-trust';
import {
  addDays, ALTERNATIVE_LOOKAHEAD_DAYS, CHOOSE_ANOTHER_TIME, feasibleUnits, getCalendar, isRealDate, isSlotOrderable, localDateOf,
  MAX_ADVANCE_DAYS, MAX_ALTERNATIVES, remainingWork, resolveLocalInstant, slotsForDate, type Calendar, type Slot, type SkippedWindow,
  expandDate, MAX_REPORTED_UNITS, SHARED_RESOURCE,
} from './slots';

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

interface Filters {
  marketId: string; q?: string; region?: string; postalCode?: string; quantity?: number;
  method?: 'pickup' | 'delivery'; date?: string; time?: string; utcOffset?: string; limit?: number; offset?: number;
}
type Result = PublicListing & { recommended?: true; verifiedReviewCount?: number };

// Dated orders share work capacity, independent of ready stock. Preview the
// same windows as slotsForDate without materializing slots on an anonymous search.
async function datedCapacity(tx: Tx, input: Filters, now: Date) {
  if (!input.date) return [];
  const { date } = input;
  // Guard before padding the search dates. Local dates may differ from UTC
  // by one day, and a padded year outside 0001–9999 is not an ISO date here.
  const utc = now.toISOString().slice(0, 10);
  if (date < addDays(utc, -1) || date > addDays(utc, MAX_ADVANCE_DAYS + 1)) return [];
  const { rows: calendars } = await tx.query<Calendar & { makerId: string }>(`
    SELECT maker_id AS "makerId",zone,weekly_hours AS "weeklyHours",date_overrides AS "dateOverrides",
      blackout_dates::text[] AS blackouts,lead_minutes AS "leadMinutes",cutoff_rule AS "cutoffRule"
    FROM maker_calendars WHERE market_id=$1`, [input.marketId]);
  // UTC padding includes the requested local day in every supported maker zone.
  const { rows } = await tx.query<Slot>(`
    SELECT maker_id AS "makerId",starts_at AS "startsAt",ends_at AS "endsAt",limit_units AS "limitUnits",held,committed
    FROM capacity_slots WHERE market_id=$1 AND resource=$2 AND ends_at>$3 AND starts_at<$4`,
  [input.marketId, SHARED_RESOURCE, addDays(date, -1), addDays(date, 2)]);
  const booked = new Map<string, Slot[]>();
  for (const slot of rows) {
    const list = booked.get(slot.makerId) ?? [];
    list.push(slot);
    booked.set(slot.makerId, list);
  }
  const available: { makerId: string; remaining: number }[] = [];
  for (const calendar of calendars) {
    const today = localDateOf(calendar.zone, now);
    if (date < today || date > addDays(today, MAX_ADVANCE_DAYS)) continue;
    const time = input.time && resolveLocalInstant(calendar.zone, date + 'T' + input.time, input.utcOffset);
    if (time && time.kind !== 'ok') continue;
    const slots = booked.get(calendar.makerId) ?? [];
    let best = -1;
    for (const window of expandDate(calendar, date).windows) {
      if (!isSlotOrderable(calendar, window, now) || (time && (time.instant < window.startsAt || time.instant >= window.endsAt))) continue;
      const slot = slots.find(s => s.startsAt < window.endsAt && s.endsAt > window.startsAt);
      if (slot && (+slot.startsAt !== +window.startsAt || +slot.endsAt !== +window.endsAt)) continue;
      best = Math.max(best, slot ? remainingWork(slot) : window.limitUnits);
    }
    if (best >= 0) available.push({ makerId: calendar.makerId, remaining: best });
  }
  return available;
}

export async function discover(tx: Tx, input: Filters, now: Date): Promise<{
  market: DiscoveryMarket; listings: Result[]; alternatives?: Result[];
}> {
  const { rows: [area] } = await tx.query<{ market: DiscoveryMarket; matches: boolean; zip: boolean }>(
    `SELECT json_build_object(
         'id', market.id, 'code', market.code, 'name', market.name, 'currency', market.currency,
         'currencyExponent', market.currency_exponent, 'timezone', market.timezone, 'languages', market.languages,
         'checkoutEnabled', market.state = 'active' AND market.checkout_enabled
       ) AS market,
       ($2::text IS NULL OR upper(market.region)=upper($2)) AS matches,
       market.country='US' AND $3::text=ANY(market.postal_codes) AS zip
     FROM markets market WHERE market.id = $1`,
    [input.marketId, input.region ?? null, input.postalCode ?? null],
  );
  if (!area) throw err.notFound('market_not_found');
  const { market } = area;
  const delivery = input.method === 'delivery';
  const strict = !!(input.method || input.date || input.quantity);
  const empty = delivery ? { market, listings: [], alternatives: [] } : { market, listings: [] };
  if (!area.matches || (strict && !market.checkoutEnabled)) return empty;
  const capacity = await datedCapacity(tx, input, now);
  if (input.date && !capacity.length) return empty;
  const badges = market.checkoutEnabled ? await publicBadges(tx, market.id, now) : [];
  // Rank the full eligible set in PostgreSQL. Limit the public payload only
  // after separating feasible pickup alternatives from requested deliveries.
  const { rows } = await tx.query<{
    listing: PublicListing; units: number; reviews: number | null; alternative: boolean;
  }>(`
    WITH published AS (
      ${PUBLIC_SELECT} AND l.market_id=$1 AND ($2::text IS NULL OR strpos(lower(v.title),lower($2))>0
        OR strpos(lower(v.description),lower($2))>0)
    ), candidates AS (
      SELECT p AS listing,p.title,p."listingId" AS id,(p.maker->>'id')::uuid AS maker,p.available AS stock,
        CASE WHEN $5 THEN coalesce(variants.pickup,0)
          WHEN 'pickup'=ANY(p.methods) AND 'ready'=ANY(p."orderTypes") THEN p.available ELSE 0 END AS pickup,
        CASE WHEN $6::text=ANY(d.postal_codes) AND d.enabled AND p."listingId"=ANY(d.listing_ids)
          AND NOT EXISTS (SELECT 1 FROM delivery_zones z WHERE z.maker_id=d.maker_id
            AND z.superseded_at IS NULL AND z.diameter IS NOT NULL)
          THEN CASE WHEN $5 THEN coalesce(variants.delivery,0)
            WHEN 'ready'=ANY(p."orderTypes") THEN p.available ELSE 0 END ELSE 0 END AS delivery
      FROM published p
      LEFT JOIN maker_delivery_settings d ON d.maker_id=(p.maker->>'id')::uuid AND $7
      LEFT JOIN jsonb_to_recordset($4::jsonb) AS w("makerId" uuid, remaining int) ON w."makerId"=(p.maker->>'id')::uuid
      LEFT JOIN LATERAL (
        SELECT max(units) FILTER (WHERE 'pickup'=ANY(methods)) AS pickup,
          max(units) FILTER (WHERE 'delivery'=ANY(methods)) AS delivery
        FROM (
          SELECT o.methods,CASE WHEN o.work_units=0 THEN $13::int ELSE least($13,w.remaining/o.work_units) END AS units
          FROM listing_options o WHERE o.listing_version_id=p."versionId" AND w.remaining IS NOT NULL
            AND o.enabled AND o.allergen_info_complete AND o.allergens_declared IS NOT NULL AND o.cross_contact IS NOT NULL
            AND o.order_types && ARRAY['preorder','custom']
        ) options
      ) variants ON $5
      WHERE p.currency=$14
    ), choices AS (
      SELECT c.*,b."verifiedReviewCount" AS reviews,CASE WHEN $7 THEN delivery ELSE pickup END AS units
      FROM candidates c LEFT JOIN jsonb_to_recordset($3::jsonb) AS b("makerId" uuid,"verifiedReviewCount" int)
        ON b."makerId"=c.maker
    )
    (SELECT row_to_json(listing) AS listing,units,CASE WHEN units>=$8 THEN reviews END AS reviews,false AS alternative
      FROM choices WHERE NOT $9 OR units>=$8
      ORDER BY (units>=$8 AND reviews IS NOT NULL) DESC,(stock>0 AND NOT $5) DESC,title,id LIMIT $10 OFFSET $11)
    UNION ALL
    (SELECT row_to_json(listing),pickup,reviews,true FROM choices WHERE $7 AND delivery<$8 AND pickup>=$8
      ORDER BY (reviews IS NOT NULL) DESC,title,id LIMIT $12)`,
  [market.id, input.q?.trim() || null, JSON.stringify(badges), JSON.stringify(capacity), !!input.date,
    area.zip ? input.postalCode : null, delivery, input.quantity ?? 1, strict, input.limit ?? 100, input.offset ?? 0,
    MAX_ALTERNATIVES, MAX_REPORTED_UNITS, market.currency]);
  const listings: Result[] = [], alternatives: Result[] = [];
  for (const { listing, units, reviews, alternative } of rows) {
    const result: Result = input.date ? { ...listing, available: units } : listing;
    if (reviews !== null) Object.assign(result, { recommended: true, verifiedReviewCount: reviews });
    (alternative ? alternatives : listings).push(result);
  }
  return delivery ? { market, listings, alternatives } : { market, listings };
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

function offer(slot: Slot, options: ListingOption[]): OfferedSlot | null {
  const remaining = remainingWork(slot);
  const offered = options
    .map((o) => ({ optionKey: o.optionKey, available: feasibleUnits(remaining, o.workUnits) }))
    .filter((o) => o.available > 0);
  if (!offered.length) return null;
  return {
    id: slot.id, startsAt: slot.startsAt, endsAt: slot.endsAt, remainingUnits: remaining,
    available: Math.max(...offered.map((o) => o.available)), version: slot.version, options: offered,
  };
}

/**
 * Dated slots a buyer can still order a listing's variants into on one local date. Capacity is shared by every product of the
 * maker, and what can be sold is what the work left allows; ready-sale stock does not apply. Empty results carry "Choose another time" and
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

  const eligible = async (day: string): Promise<{ offered: OfferedSlot[]; skipped: SkippedWindow[] }> => {
    const found = await slotsForDate(tx, owner.makerId, calendar, day, now);
    const offered = found.slots.filter((slot) => isSlotOrderable(calendar, slot, now))
      .map((slot) => offer(slot, options)).filter((slot): slot is OfferedSlot => slot !== null);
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
