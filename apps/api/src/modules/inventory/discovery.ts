import type { Queryable } from '../../db/pool';
import { err } from '../../platform/errors';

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
