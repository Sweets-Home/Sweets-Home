import type { CheckoutRequest, CheckoutResult, Offer, PreviewRequest, PublicListing } from '@sah/contracts';

/**
 * In-app sandbox stand-in for checkout pricing, placement and lookup, so the device journey works
 * without a server. Development builds only; it never charges and never reaches a payment provider.
 * The real API replaces it when EXPO_PUBLIC_API_URL points at the local sandbox.
 */
const SERVICE_FEE_BPS = 600;
const BUFFER_MS = 5 * 60_000;
const OFFER_MS = 15 * 60_000;
const RECENT_MS = 30 * 60_000;
const SESSION_ID = '00000000-0000-4000-8000-00000000f00d';

type Reply = { status: number; body: object };

function fee(net: number): number {
  return Math.floor((net * SERVICE_FEE_BPS + 5_000) / 10_000); // half up, integer minor units
}

function uuid(): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function fail(status: number, code: string, details: object = {}): Reply {
  return { status, body: { error: { code, ...details } } };
}

export function createFixtureCheckout(listings: PublicListing[], marketId: string) {
  const offers = new Map<string, Offer>();
  const intents = new Map<string, CheckoutResult>();
  const stock = new Map(listings.map((listing) => [listing.versionId, listing.available]));

  function preview(body: PreviewRequest): Reply {
    if (body.marketId !== marketId) return fail(404, 'market_not_found');
    const quoted: Offer[] = [];
    const unavailable: { makerId: string; code: string }[] = [];
    for (const seller of body.sellers) {
      const lines = seller.lines.map((line) => ({ line, listing: listings.find((candidate) => candidate.versionId === line.listingVersionId) }));
      if (lines.some(({ listing }) => !listing || listing.maker.id !== seller.makerId)) { unavailable.push({ makerId: seller.makerId, code: 'listing_unavailable' }); continue; }
      if (lines.some(({ line, listing }) => (stock.get(listing!.versionId) ?? 0) < line.quantity)) { unavailable.push({ makerId: seller.makerId, code: 'insufficient_stock' }); continue; }
      const offerLines = lines.map(({ line, listing }) => {
        const net = listing!.priceMinor * line.quantity;
        return {
          listingId: listing!.listingId, listingVersionId: listing!.versionId, title: listing!.title, quantity: line.quantity, unitPriceMinor: listing!.priceMinor,
          netMinor: net, serviceFeeMinor: fee(net), allergensDeclared: listing!.allergensDeclared, crossContact: listing!.crossContact,
          available: stock.get(listing!.versionId) ?? 0,
        };
      });
      const net = offerLines.reduce((sum, line) => sum + line.netMinor, 0);
      const serviceFee = offerLines.reduce((sum, line) => sum + line.serviceFeeMinor, 0);
      const offerId = uuid();
      const offer: Offer = {
        offerId, digest: `fixture-offer-${offerId}`, expiresAt: new Date(Date.now() + OFFER_MS).toISOString(), makerId: seller.makerId, currency: 'USD',
        changes: [], pickup: { method: 'pickup', locality: lines[0].listing!.maker.locality }, lines: offerLines,
        netProductMinor: net, serviceFeeMinor: serviceFee, deliveryMinor: 0, taxMinor: 0, totalMinor: net + serviceFee,
      };
      offers.set(offer.digest, offer);
      quoted.push(offer);
    }
    return { status: 200, body: { marketId, offers: quoted, unavailable, totals: [{ currency: 'USD', totalMinor: quoted.reduce((n, o) => n + o.totalMinor, 0) }] } };
  }

  function checkout(body: CheckoutRequest): Reply {
    const existing = intents.get(body.clientIntentId);
    if (existing) return { status: 200, body: existing }; // the same request is answered, never placed twice (A01)
    if (body.marketId !== marketId) return fail(404, 'market_not_found');
    if (!body.paymentMethodRef) return fail(422, 'payment_method_required');
    const now = new Date();
    const result: CheckoutResult = {
      clientIntentId: body.clientIntentId, sessionId: SESSION_ID, marketId, createdAt: now.toISOString(), basketDigest: body.basketDigest,
      paymentMethodRef: body.paymentMethodRef, status: 'complete', lookup: `/v1/checkout-intents/${body.clientIntentId}`,
      orders: [], rejected: [], pendingMakers: [], ...(body.revises && { revises: body.revises }),
    };
    for (const reference of body.offers) {
      const offer = offers.get(reference.digest);
      if (!offer || offer.offerId !== reference.offerId) { result.rejected.push({ makerId: offer?.makerId ?? null, code: 'unknown_offer' }); continue; }
      if (offer.lines.some((line) => (stock.get(line.listingVersionId) ?? 0) < line.quantity)) {
        result.rejected.push({ makerId: offer.makerId, code: 'insufficient_stock' });
        continue;
      }
      for (const line of offer.lines) stock.set(line.listingVersionId, (stock.get(line.listingVersionId) ?? 0) - line.quantity);
      offers.delete(reference.digest); // an accepted offer is single use
      result.orders.push({
        sellerOrderId: uuid(), makerId: offer.makerId, status: 'held', currentStatus: 'held', totalMinor: offer.totalMinor, chargedMinor: 0,
        bufferEndsAt: new Date(now.getTime() + BUFFER_MS).toISOString(),
      });
    }
    intents.set(body.clientIntentId, result);
    if (!result.orders.length) return fail(409, 'checkout_rejected', result);
    return { status: 201, body: result };
  }

  function intent(id: string): Reply {
    const found = intents.get(id);
    return found ? { status: 200, body: found } : fail(404, 'intent_not_found');
  }

  function recent(digest: string): Reply {
    const now = Date.now();
    const matches = [...intents.values()].filter((entry) => entry.basketDigest === digest && now - Date.parse(entry.createdAt) < RECENT_MS);
    return { status: 200, body: { matches, since: new Date(now - RECENT_MS).toISOString(), serverNow: new Date(now).toISOString() } };
  }

  function list(): Reply {
    const sorted = [...intents.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { status: 200, body: { intents: sorted, nextCursor: null, serverNow: new Date().toISOString() } };
  }

  /** Current availability, so discovery reflects stock taken by placed requests. */
  function available(versionId: string): number {
    return stock.get(versionId) ?? 0;
  }

  return { preview, checkout, intent, recent, list, available };
}
