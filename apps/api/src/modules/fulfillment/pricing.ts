import { addMs, isOpen } from '@sah/domain';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { requireOwnMaker } from '../catalog/makers';
import { loadActor } from '../identity/actor';
import { getMarket } from '../markets/markets';
import { locate, normalizeAddress, type CoverageDeps, type GeoPoint, type NormalizedAddress } from './coverage';

// P03-10 · Delivery price, agreed terms and departure (R12.02, R12.03, R12.04).
//
// Two distances exist and are never exchanged. coverage.ts measures the straight line from the dispatch point and decides whether
// the maker delivers there. This file uses the road estimate (time and distance by road) and only to suggest a fee.
//
// The maker sets the price (founder decision 6). A suggestion needs an approved pricing policy, a road estimate and the handling facts.
// None of the three ships: no formula, band, mileage cap or rush price is in this code. With anything missing the answer is
// "manual quote", never a guess.

/** The maker's button, shown from confirmation. There is no Ready step in front of it. */
export const START_DELIVERY = { code: 'start_delivery', en: 'Start delivery', ar: 'بدء التوصيل' } as const;
export const ROUTE_TIMEOUT_MS = 3_000;

/** By road, from a routing provider. Not the straight-line coverage distance. */
export interface RoadEstimate { seconds: number; metres: number }
/** No routing provider exists yet; the chosen one implements this as `deps.routePlanner`. Null means no route; throw or time out on an outage. */
export interface RoutePlanner { estimate(from: GeoPoint, to: GeoPoint): Promise<RoadEstimate | null> }
/** What carrying the order takes. The category names are the pricing policy's own, not a list kept here. */
export interface HandlingInput { category: string; trays: number; loadingMinutes: number; specialSpace: boolean }
/** An approved way to turn a road estimate and handling into a fee. None is approved yet. Null means it does not price this handling. */
export interface PricingPolicy { version: string; feeMinor(input: { road: RoadEstimate; handling: HandlingInput }): number | null }
export type PricingDeps = CoverageDeps & { routePlanner?: RoutePlanner; deliveryPricing?: PricingPolicy };

export type MissingInput = 'pricing_policy' | 'handling' | 'dispatch_point' | 'address_location' | 'road_estimate';
export type FeeSuggestion =
  | { kind: 'suggested'; feeMinor: number; policyVersion: string; road: RoadEstimate }
  | { kind: 'manual_quote'; missing: MissingInput[] };

const usableRoad = (road: RoadEstimate | null | undefined): road is RoadEstimate =>
  !!road && [road.seconds, road.metres].every((n) => Number.isFinite(n) && n >= 0);

/** The fee an approved policy gives for these facts, or what is missing for one. */
export function suggestFee(input: { policy: PricingPolicy | null; road: RoadEstimate | null; handling: HandlingInput | null }): FeeSuggestion {
  const { policy, road, handling } = input;
  if (!policy || !handling || !usableRoad(road)) {
    return { kind: 'manual_quote', missing: [
      ...(policy ? [] : ['pricing_policy' as const]), ...(handling ? [] : ['handling' as const]), ...(usableRoad(road) ? [] : ['road_estimate' as const]),
    ] };
  }
  let feeMinor: number | null;
  try {
    feeMinor = policy.feeMinor({ road, handling });
  } catch {
    return { kind: 'manual_quote', missing: ['pricing_policy'] };
  }
  if (feeMinor === null) return { kind: 'manual_quote', missing: ['handling'] };
  if (!Number.isSafeInteger(feeMinor) || feeMinor < 0) return { kind: 'manual_quote', missing: ['pricing_policy'] };
  return { kind: 'suggested', feeMinor, policyVersion: policy.version, road };
}

async function roadEstimate(planner: RoutePlanner | undefined, from: GeoPoint, to: GeoPoint): Promise<RoadEstimate | null> {
  if (!planner) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ROUTE_TIMEOUT_MS); });
    return await Promise.race([planner.estimate(from, to), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The two counters an agreement is bound to. They count different things and only the first fits `delivery_terms.zone_revision`.
 * The table check is for a database still before migration 029, on which the P03-01 upgrade suite places a delivery. It has no circles. */
export async function deliveryVersions(db: Queryable, makerId: string): Promise<{ zoneVersion: number | null; settingsVersion: number }> {
  const { rows: [{ ready }] } = await db.query<{ ready: boolean }>("SELECT to_regclass('delivery_zones') IS NOT NULL AS ready");
  const { rows: [row] } = await db.query<{ zoneVersion: number | null; settingsVersion: number }>(
    `SELECT ${ready ? '(SELECT revision FROM delivery_zones WHERE maker_id = $1 AND superseded_at IS NULL)' : 'NULL::int'} AS "zoneVersion",
       coalesce((SELECT revision FROM maker_delivery_settings WHERE maker_id = $1), 0) AS "settingsVersion"`, [makerId]);
  return row;
}

/**
 * A suggestion for the signed-in maker about one address. It stores nothing and sets no price. Everything is read first in a short
 * transaction; the providers are called after it has ended, so no lock or connection waits on them. The dispatch point and the
 * located address are used here and never returned.
 */
export async function suggestDeliveryPrice(deps: PricingDeps, personId: string, input: { address: NormalizedAddress; handling?: HandlingInput }) {
  const address = normalizeAddress(input.address);
  const { point, currency, versions } = await withTx(deps.pool, async (tx) => {
    const maker = await requireOwnMaker(tx, await loadActor(tx, personId, deps.clock.now()));
    const market = await getMarket(tx, maker.marketId);
    if (address.region !== market.region.toUpperCase() || !market.postalCodes.includes(address.postalCode)) throw err.conflict('outside_market');
    const { rows: [home] } = await tx.query<GeoPoint>(
      `SELECT dispatch_latitude AS latitude, dispatch_longitude AS longitude FROM delivery_zones
       WHERE maker_id = $1 AND superseded_at IS NULL AND dispatch_latitude IS NOT NULL`, [maker.id]);
    return { point: home ?? null, currency: market.currency, versions: await deliveryVersions(tx, maker.id) };
  });
  const manual = (missing: MissingInput[], road: RoadEstimate | null = null) => ({ suggestion: null, manualQuote: true, missing, road, ...versions });

  const policy = deps.deliveryPricing ?? null;
  const handling = input.handling ?? null;
  const absent: MissingInput[] = [
    ...(policy ? [] : ['pricing_policy' as const]), ...(handling ? [] : ['handling' as const]), ...(point ? [] : ['dispatch_point' as const]),
  ];
  if (absent.length || !point) return manual(absent); // no provider is asked for an answer that could not be used
  const door = await locate(deps, address);
  if (door === null || door === 'unavailable') return manual(['address_location']);
  const road = await roadEstimate(deps.routePlanner, point, door);
  const result = suggestFee({ policy, road, handling });
  if (result.kind === 'manual_quote') return manual(result.missing, usableRoad(road) ? road : null);
  return {
    suggestion: { feeMinor: result.feeMinor, currency, policyVersion: result.policyVersion }, manualQuote: false, missing: [] as MissingInput[],
    road: result.road, ...versions,
  };
}

/** Identifies the address a price was agreed for. Spelling differences that `normalizeAddress` removes do not change it. */
export const addressDigest = (address: NormalizedAddress): string => digest(normalizeAddress(address));

/**
 * Locates the delivery addresses of a preview before its transaction opens, and returns deps that answer from those results. A command
 * holds the person's role rows, so no geocoder may be waited on inside it. Only a maker with a circle needs one. An address not located
 * here (a circle drawn in between) reads as an outage, which refuses delivery.
 */
export async function locateAhead(deps: CoverageDeps, sellers: { makerId: string; fulfillment?: { method: 'pickup' } | { method: 'delivery'; address: NormalizedAddress } }[]): Promise<CoverageDeps> {
  const asked = sellers.flatMap((s) => (s.fulfillment?.method === 'delivery' ? [{ makerId: s.makerId, address: normalizeAddress(s.fulfillment.address) }] : []));
  if (!asked.length || !deps.addressLocator) return deps;
  const { rows } = await deps.pool.query<{ makerId: string }>(
    `SELECT maker_id AS "makerId" FROM delivery_zones WHERE maker_id = ANY($1::uuid[]) AND superseded_at IS NULL AND diameter IS NOT NULL`, [asked.map((a) => a.makerId)]);
  const circled = new Set(rows.map((row) => row.makerId));
  const addresses = new Map(asked.filter((a) => circled.has(a.makerId)).map((a) => [addressDigest(a.address), a.address]));
  const found = new Map(await Promise.all([...addresses].map(async ([key, address]) => [key, await locate(deps, address)] as const)));
  return { ...deps, addressLocator: { locate: async (address) => {
    const point = found.get(addressDigest(address));
    if (point === undefined || point === 'unavailable') throw new Error('address not located before the transaction');
    return point;
  } } };
}

export interface DeliveryBinding { addressDigest: string; zoneVersion: number | null; settingsVersion: number }
/** Why what the customer agreed to no longer holds, or null when it does. Anything but null needs a new price and a new agreement. */
export function agreementProblem(agreed: DeliveryBinding & { expiresAt: Date }, current: DeliveryBinding, now: Date) {
  if (!isOpen(now, agreed.expiresAt)) return 'delivery_terms_expired';
  if (agreed.addressDigest !== current.addressDigest) return 'address_digest_stale';
  if (agreed.zoneVersion !== current.zoneVersion) return 'zone_revision_stale';
  if (agreed.settingsVersion !== current.settingsVersion) return 'settings_revision_stale';
  return null;
}

/** Refuses an agreement that no longer holds. The caller has locked the maker row, which every settings (and zone) writer also takes. */
export async function assertAgreementCurrent(tx: Tx, makerId: string, agreed: DeliveryBinding & { expiresAt: Date }, address: NormalizedAddress, now: Date) {
  const versions = await deliveryVersions(tx, makerId);
  const problem = agreementProblem(agreed, { addressDigest: addressDigest(address), ...versions }, now);
  if (problem) throw err.conflict(problem, { ...versions });
}

/** Stores accepted terms as the order's next version. Earlier versions stay. The caller holds the order, or has just created it. */
export async function recordDeliveryTerms(tx: Tx, input: {
  orderId: string; makerId: string; marketId: string; customerId: string; zoneVersion: number | null; address: NormalizedAddress;
  currency: string; feeMinor: number; window: { startsAt: Date; endsAt: Date }; policyVersion: string; now: Date;
}): Promise<void> {
  await tx.query(
    `INSERT INTO delivery_terms (seller_order_id, maker_id, market_id, customer_id, version, zone_revision, address, address_digest,
       currency, fee_minor, eta_starts_at, eta_ends_at, policy_version, actor_id, created_at)
     SELECT $1, $2, $3, $4, coalesce(max(version), 0) + 1, $5, $6, $7, $8, $9, $10, $11, $12, $4, $13 FROM delivery_terms WHERE seller_order_id = $1`,
    [input.orderId, input.makerId, input.marketId, input.customerId, input.zoneVersion, JSON.stringify(input.address), addressDigest(input.address),
      input.currency, input.feeMinor, input.window.startsAt, input.window.endsAt, input.policyVersion, input.now]);
}

export interface DeliveryProgress {
  /** What both sides agreed. Null on a ready order, which promises minutes after leaving and no window. */
  agreedWindow: { startsAt: string; endsAt: string } | null;
  estimatedArrivalAt: string | null;
  /** The estimate falls before the agreed window. The window stands until both agree to another. */
  arrivesEarly: boolean;
}
/** The agreed window next to the estimate, which is the departure plus the minutes the customer accepted. */
export async function deliveryProgress(db: Queryable, order: {
  id: string; orderType: string; dispatchedAt?: Date | null; terms?: { fulfillment?: { etaMinutes: number } };
}): Promise<DeliveryProgress> {
  const { rows: [agreed] } = order.orderType === 'ready' ? { rows: [] } : await db.query<{ startsAt: Date; endsAt: Date }>(
    `SELECT eta_starts_at AS "startsAt", eta_ends_at AS "endsAt" FROM delivery_terms WHERE seller_order_id = $1 ORDER BY version DESC LIMIT 1`, [order.id]);
  const minutes = order.terms?.fulfillment?.etaMinutes;
  const arrival = order.dispatchedAt && minutes !== undefined ? addMs(order.dispatchedAt, minutes * 60_000) : null;
  return {
    agreedWindow: agreed ? { startsAt: agreed.startsAt.toISOString(), endsAt: agreed.endsAt.toISOString() } : null,
    estimatedArrivalAt: arrival?.toISOString() ?? null,
    arrivesEarly: !!agreed && !!arrival && arrival < agreed.startsAt,
  };
}
