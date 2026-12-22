import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import type { AppDeps } from '../../worker-deps';
import { getMarket } from '../markets/markets';

// P03-09 · Delivery geography (R12.01, R12.04).
//
// One question: may this maker deliver this listing to this address, and if not, is pickup still on offer?
// Checks run in this order, and the first failure ends it:
//   maker and market -> normalised address inside that market -> listing -> selected ZIPs -> the optional circle.
// Every doubt resolves to "no delivery". A missing coordinate, a geocoder outage, an unreadable policy or a
// circle without a centre can only remove delivery, never add it. Pickup does not depend on the address.
//
// Distance is the full-precision straight-line geodesic on the WGS84 spheroid, computed by PostGIS
// (ST_Distance on geography, which uses GeographicLib). It is not rounded to the 0.01 mile of the fixtures.
// A spherical great-circle formula is not used: at 5 miles on this latitude it is out by tens of metres,
// more than the 4.99 / 5.00 / 5.01 steps (16 m) this card must separate (see the test).
//
// Whether a point exactly on the edge is inside is founder decision 5, confirmed by one founder only. It is read from
// the zone row's `boundary_policy` text. This file contains no default for it.

export interface GeoPoint { latitude: number; longitude: number }
export interface NormalizedAddress { line1: string; line2?: string; city: string; region: string; postalCode: string }
/**
 * Turns a normalised address into coordinates. No geocoder exists in the repository yet; whichever service is chosen implements this
 * and is attached as `deps.addressLocator`. Return null when the address cannot be located, and throw (or time out) on an outage.
 */
export interface AddressLocator { locate(address: NormalizedAddress): Promise<GeoPoint | null> }
export type CoverageDeps = AppDeps & { addressLocator?: AddressLocator };

export const PICKUP_AVAILABLE = { en: 'Pickup available', ar: 'الاستلام متاح' } as const;
export const LOCATOR_TIMEOUT_MS = 3_000;
/** One micrometre. PostGIS's geodesic is good to about 15 nm and doubles resolve 2e-12 m at 8 km, so this only absorbs arithmetic noise. */
export const BOUNDARY_TOLERANCE_METRES = 1e-6;
const METRES_PER_UNIT = { mi: 1609.344, km: 1000 } as const; // international mile, exact by definition

export type CoverageReason =
  | 'eligible' | 'delivery_not_offered' | 'outside_market' | 'listing_not_delivered' | 'zip_not_served'
  | 'outside_circle' | 'address_not_located' | 'locator_unavailable' | 'boundary_policy_unknown' | 'coverage_unavailable';
export interface CoverageResult {
  delivery: boolean; pickup: boolean; reason: CoverageReason;
  /** `delivery_zones.revision` of the maker's current zone, or null when there is none. This is the value `delivery_terms.zone_revision` stores. */
  zoneVersion: number | null;
  /** `maker_delivery_settings.revision`, the ZIP policy's own counter (0 when the maker has never saved one). It is not a zone revision. */
  settingsVersion: number;
  /** Present whenever delivery is refused. */
  message?: typeof PICKUP_AVAILABLE;
}
/**
 * `zoneVersion` and `settingsVersion` are what the client last saw. Left out, that counter is not checked. For `zoneVersion`, null says the
 * client saw no current zone. A counter that no longer matches is a 409 (`zone_revision_stale` or `settings_revision_stale`).
 */
export interface CoverageInput {
  makerId: string; listingId: string; address: NormalizedAddress; marketId?: string; zoneVersion?: number | null; settingsVersion?: number;
}

/** Trim, collapse inner whitespace and upper-case the region, so equal addresses compare and geocode the same way. */
export function normalizeAddress(address: NormalizedAddress): NormalizedAddress {
  const squash = (text: string) => text.trim().replace(/\s+/g, ' ');
  return {
    line1: squash(address.line1), ...(address.line2 ? { line2: squash(address.line2) } : {}),
    city: squash(address.city), region: squash(address.region).toUpperCase(), postalCode: address.postalCode.trim(),
  };
}

/** Straight-line geodesic distance in metres between two points, from PostGIS. */
export async function distanceMetres(db: Queryable, from: GeoPoint, to: GeoPoint): Promise<number> {
  const { rows: [row] } = await db.query<{ metres: number }>(
    `SELECT ST_Distance(ST_SetSRID(ST_MakePoint($1::float8, $2::float8), 4326)::geography,
                        ST_SetSRID(ST_MakePoint($3::float8, $4::float8), 4326)::geography) AS metres`,
    [from.longitude, from.latitude, to.longitude, to.latitude]);
  return Number(row.metres);
}

/**
 * The circle rule. `policy` is the zone's stored boundary text. Within the tolerance of the edge the policy decides; otherwise
 * the side of the edge does. Anything that is not a usable number, or a policy this code does not know, cannot make a point inside.
 */
export function decideCircle(input: { distanceMetres: number; radiusMetres: number; policy: string }): 'inside' | 'outside' | 'unknown' | 'policy_unknown' {
  const { distanceMetres: distance, radiusMetres: radius, policy } = input;
  if (!Number.isFinite(distance) || distance < 0 || !Number.isFinite(radius) || radius <= 0) return 'unknown';
  if (policy !== 'inclusive' && policy !== 'exclusive') return 'policy_unknown';
  const gap = distance - radius;
  if (Math.abs(gap) <= BOUNDARY_TOLERANCE_METRES) return policy === 'inclusive' ? 'inside' : 'outside';
  return gap < 0 ? 'inside' : 'outside';
}

const usable = (point: GeoPoint | null | undefined): point is GeoPoint =>
  !!point && Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
  && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180;

export async function locate(deps: CoverageDeps, address: NormalizedAddress): Promise<GeoPoint | null | 'unavailable'> {
  const locator = deps.addressLocator;
  if (!locator) return 'unavailable';
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<'unavailable'>((resolve) => { timer = setTimeout(() => resolve('unavailable'), LOCATOR_TIMEOUT_MS); });
    const found = await Promise.race([locator.locate(address), timeout]);
    return found === 'unavailable' ? found : usable(found) ? found : null;
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}

interface PolicyRow { enabled: boolean; listingIds: string[]; postalCodes: string[]; revision: number }
interface ZoneRow { revision: number; latitude: number | null; longitude: number | null; diameter: string | null; unit: 'mi' | 'km' | null; policy: string }

/**
 * Decides which fulfillment methods this maker offers for this listing at this address. Reads only, no locks, nothing stored.
 * Call it again whenever the address, the listing or the zone version changes; it keeps no state between calls.
 * The private dispatch point is read here and never leaves this function.
 */
export async function evaluateCoverage(tx: Tx, deps: CoverageDeps, input: CoverageInput): Promise<CoverageResult> {
  const { rows: [maker] } = await tx.query<{ marketId: string }>(`SELECT market_id AS "marketId" FROM makers WHERE id = $1 AND status = 'active'`, [input.makerId]);
  if (!maker) throw err.notFound('maker_not_found');
  if (input.marketId && input.marketId !== maker.marketId) throw err.conflict('market_mismatch');
  // Only a listing a customer can see: public discovery shows 'active' listings and no others, so a draft, paused or archived one is not found here either.
  const { rows: [listing] } = await tx.query(`SELECT 1 FROM listings WHERE id = $1 AND maker_id = $2 AND status = 'active'`, [input.listingId, input.makerId]);
  if (!listing) throw err.notFound('listing_not_found');
  const { rows: [policy] } = await tx.query<PolicyRow>(
    `SELECT enabled, listing_ids AS "listingIds", postal_codes AS "postalCodes", revision FROM maker_delivery_settings WHERE maker_id = $1`, [input.makerId]);
  const { rows: [zone] } = await tx.query<ZoneRow>(
    `SELECT revision, dispatch_latitude AS latitude, dispatch_longitude AS longitude, diameter::text AS diameter, diameter_unit AS unit, boundary_policy AS policy
       FROM delivery_zones WHERE maker_id = $1 AND superseded_at IS NULL`, [input.makerId]);
  const zoneVersion = zone?.revision ?? null;
  const settingsVersion = policy?.revision ?? 0;
  // The circle is checked first: it is the counter a delivery quote is bound to (delivery_terms.zone_revision).
  if (input.zoneVersion !== undefined && input.zoneVersion !== zoneVersion) throw err.conflict('zone_revision_stale', { zoneVersion, settingsVersion });
  if (input.settingsVersion !== undefined && input.settingsVersion !== settingsVersion) throw err.conflict('settings_revision_stale', { zoneVersion, settingsVersion });

  const refuse = (reason: CoverageReason): CoverageResult => ({ delivery: false, pickup: true, reason, zoneVersion, settingsVersion, message: PICKUP_AVAILABLE });
  const address = normalizeAddress(input.address);
  const market = await getMarket(tx, maker.marketId);
  if (address.region !== market.region.toUpperCase() || !market.postalCodes.includes(address.postalCode)) return refuse('outside_market');
  if (!policy?.enabled) return refuse('delivery_not_offered');
  if (!policy.listingIds.includes(input.listingId)) return refuse('listing_not_delivered');
  if (!policy.postalCodes.includes(address.postalCode)) return refuse('zip_not_served');

  const eligible: CoverageResult = { delivery: true, pickup: true, reason: 'eligible', zoneVersion, settingsVersion };
  if (!zone || zone.diameter === null) return eligible; // no circle: the selected ZIPs alone decide

  const center = zone.latitude === null || zone.longitude === null ? null : { latitude: zone.latitude, longitude: zone.longitude };
  const diameter = Number(zone.diameter);
  if (!center || !zone.unit || !Number.isFinite(diameter) || diameter <= 0) return refuse('coverage_unavailable');
  const where = await locate(deps, address);
  if (where === 'unavailable') return refuse('locator_unavailable');
  if (where === null) return refuse('address_not_located');
  const verdict = decideCircle({
    distanceMetres: await distanceMetres(tx, center, where),
    radiusMetres: diameter * METRES_PER_UNIT[zone.unit] / 2,
    policy: zone.policy,
  });
  if (verdict === 'inside') return eligible;
  if (verdict === 'outside') return refuse('outside_circle');
  return refuse(verdict === 'policy_unknown' ? 'boundary_policy_unknown' : 'coverage_unavailable');
}
