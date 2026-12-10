import { basketDigest, priceSellerOrder } from '@sah/domain';
import type { CheckoutRequest, PreviewRequest } from './client';
import type { CartLine } from './checkout-store';
import type { Offer, PublicListing, TermChange } from './schemas';

/** Display only. The server's preview is the price the buyer accepts; any difference is shown before sending (p.24, A07). */
export const DISPLAY_SERVICE_FEE_BPS = 600;
const MAX_QUANTITY = 20;

export type BasketLine = CartLine;
export type Basket = BasketLine[];

export interface MakerGroup {
  makerId: string;
  makerName: string;
  lines: BasketLine[];
  netProductMinor: number;
  serviceFeeMinor: number;
  totalMinor: number;
}

export function addToBasket(basket: readonly BasketLine[], listing: PublicListing, quantity = 1): Basket {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new RangeError('basket_quantity_invalid');
  const existing = basket.find((line) => line.listingId === listing.listingId);
  const listedPickup = listing.methods.includes('pickup') ? listing.maker.locality : undefined;
  // Increasing a quantity carries forward the existing line's pickup expectation, including a missing legacy value.
  const pickupLocality = existing?.makerId === listing.maker.id ? existing.pickupLocality : listedPickup;
  const fulfillment = existing?.fulfillment ?? basket.find(line => line.makerId === listing.maker.id)?.fulfillment;
  const updated: BasketLine = {
    listingId: listing.listingId,
    versionId: listing.versionId,
    makerId: listing.maker.id,
    makerName: listing.maker.publicName,
    title: listing.title,
    unitPriceMinor: listing.priceMinor,
    currency: listing.currency,
    quantity: Math.min(MAX_QUANTITY, quantity + (existing?.quantity ?? 0)),
    ...(fulfillment ? { fulfillment } : {}),
    ...(pickupLocality?.trim() ? { pickupLocality } : {}),
  };
  return existing ? basket.map((line) => line === existing ? updated : line) : [...basket, updated];
}

export function removeFromBasket(basket: readonly BasketLine[], listingId: string): Basket {
  return basket.filter((line) => line.listingId !== listingId);
}

function makerLines(basket: readonly BasketLine[]): Map<string, BasketLine[]> {
  const makers = new Map<string, BasketLine[]>();
  for (const line of basket) {
    const lines = makers.get(line.makerId);
    if (lines) lines.push(line);
    else makers.set(line.makerId, [line]);
  }
  return makers;
}

/** Display estimates only. The checkout preview supplies the reviewed server totals. */
export function groupByMaker(basket: readonly BasketLine[]): MakerGroup[] {
  return Array.from(makerLines(basket), ([makerId, lines]) => {
    const priced = priceSellerOrder({
      lines: lines.map((line) => ({ lineId: line.listingId, unitPriceMinor: line.unitPriceMinor, quantity: line.quantity })),
      orderDiscountMinor: 0, serviceFeeBps: DISPLAY_SERVICE_FEE_BPS, commissionBps: 0, deliveryMinor: 0, taxMinor: 0,
    });
    return {
      makerId, makerName: lines[0].makerName, lines,
      netProductMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor, totalMinor: priced.totalMinor,
    };
  });
}

export function basketToPreview(basket: readonly BasketLine[], marketId: string): PreviewRequest {
  for (const lines of makerLines(basket).values()) {
    const choice = JSON.stringify(lines[0].fulfillment ?? { method: 'pickup' });
    if (lines.some(line => JSON.stringify(line.fulfillment ?? { method: 'pickup' }) !== choice)) throw new Error('fulfillment_selection_inconsistent');
  }
  return {
    marketId,
    sellers: Array.from(makerLines(basket), ([makerId, lines]) => ({
      makerId,
      ...(lines[0].fulfillment ? { fulfillment: lines[0].fulfillment } : {}),
      lines: lines.map((line) => ({ listingVersionId: line.versionId, quantity: line.quantity })),
    })),
  };
}

type AcceptedOffer = Pick<Offer, 'offerId' | 'digest' | 'makerId'> & {
  lines: { listingVersionId: string; quantity: number }[];
};

/** Builds the wire body for reviewed offers. Submit through submitCheckoutOnce to persist and recover it. */
export function offersToCheckout(
  offers: readonly AcceptedOffer[], marketId: string, clientIntentId: string, paymentMethodRef?: string,
): CheckoutRequest {
  return {
    marketId, clientIntentId, paymentMethodRef, basketDigest: basketDigest([...offers]),
    offers: offers.map(({ offerId, digest }) => ({ offerId, digest })),
  };
}

export interface PriceDifference { makerId: string; wasMinor: number; nowMinor: number; changes: TermChange[] }

function pickupDifferences(
  lines: readonly BasketLine[], pickup: Offer['pickup'], serverChanges: readonly TermChange[],
): TermChange[] {
  if (pickup.method !== 'pickup') return [];
  const previous = new Set<string>();
  for (const { pickupLocality } of lines) {
    if (pickupLocality && pickupLocality !== pickup.locality) previous.add(pickupLocality);
  }
  for (const change of serverChanges) {
    if (change.kind === 'pickup' && change.before.method === pickup.method
      && change.after.method === pickup.method && change.after.locality === pickup.locality) {
      previous.delete(change.before.locality);
    }
  }
  return [...previous].sort().map((locality) => ({
    kind: 'pickup', before: { method: pickup.method, locality }, after: pickup,
  }));
}

/**
 * Makers whose server terms differ from the basket: a different total, server-reported changes, or a different
 * pickup locality from the public listing the buyer added. The buyer reviews those values even at the same total.
 */
export function priceDifferences(
  groups: readonly MakerGroup[],
  offers: readonly (Pick<Offer, 'makerId' | 'totalMinor'> & Partial<Pick<Offer, 'changes' | 'pickup'>>)[],
): PriceDifference[] {
  return offers.flatMap((o) => {
    const g = groups.find((x) => x.makerId === o.makerId);
    if (!g) return [];
    const serverChanges = o.changes ?? [];
    const changes = o.pickup ? [...serverChanges, ...pickupDifferences(g.lines, o.pickup, serverChanges)] : serverChanges;
    return g.totalMinor !== o.totalMinor || changes.length ? [{ makerId: o.makerId, wasMinor: g.totalMinor, nowMinor: o.totalMinor, changes }] : [];
  });
}

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** R2: one plain sentence per change, with the actual values, for both clients ("Brownie tray now lists: peanut."). */
export function describeChanges(t: Translate, changes: readonly TermChange[], money: (minor: number) => string, locale: 'en' | 'ar' = 'en'): string[] {
  return changes.flatMap((c): string[] => {
    switch (c.kind) {
      case 'price': return [t('change.price_line', { item: c.title, was: money(c.beforeMinor), now: money(c.afterMinor) })];
      case 'allergens': return [
        ...(c.added.length ? [t('change.allergens_added', { item: c.title, list: c.added.join(', ') })] : []),
        ...(c.removed.length ? [t('change.allergens_removed', { item: c.title, list: c.removed.join(', ') })] : []),
        ...(c.crossContactAdded.length ? [t('change.cross_contact_added', { item: c.title, list: c.crossContactAdded.join(', ') })] : []),
        ...(c.crossContactRemoved.length ? [t('change.cross_contact_removed', { item: c.title, list: c.crossContactRemoved.join(', ') })] : []),
      ];
      case 'pickup': {
        if (c.before.method !== 'delivery' && c.after.method !== 'delivery') return [t('change.pickup_place', { was: c.before.locality, now: c.after.locality })];
        const terms = (value: typeof c.before) => value.method === 'delivery'
          ? (locale === 'ar' ? `توصيل إلى ${value.locality}؛ الرسوم ${money(value.deliveryMinor ?? 0)}؛ المدة ${value.etaMinutes ?? '—'} دقيقة بعد المغادرة` : `Delivery to ${value.locality}; fee ${money(value.deliveryMinor ?? 0)}; estimated ${value.etaMinutes ?? '—'} minutes after dispatch`)
          : (locale === 'ar' ? `استلام من ${value.locality}` : `Pickup at ${value.locality}`);
        return [locale === 'ar' ? `شروط التسليم السابقة: ${terms(c.before)}. الشروط الجديدة: ${terms(c.after)}.` : `Previous fulfillment: ${terms(c.before)}. New fulfillment: ${terms(c.after)}.`];
      }
      case 'item_details': return [t('change.item_details_line', { item: c.title })];
    }
  });
}
