import type { CheckoutRequest, CheckoutResult, Offer, Order, PreviewRequest, PublicListing } from '@sah/contracts';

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
  const orders = new Map<string, Order>();
  const stock = new Map(listings.map((listing) => [listing.versionId, listing.available]));

  /** A held order passes to the maker when its free-cancel buffer ends; the maker side arrives with M3. */
  function current(order: Order): Order {
    const now = new Date();
    let next = order;
    if (order.status === 'held' && now.getTime() >= Date.parse(order.deadlines.bufferEndsAt)) {
      next = {
        ...order, status: 'maker_pending', version: order.version + 1,
        deadlines: { ...order.deadlines, responseDeadlineAt: new Date(Date.parse(order.deadlines.bufferEndsAt) + 30 * 60_000).toISOString() },
      };
      orders.set(order.id, next);
    }
    return { ...next, serverNow: now.toISOString() };
  }

  function syncReceipt(order: Order) {
    for (const receipt of intents.values()) {
      const summary = receipt.orders.find((entry) => entry.sellerOrderId === order.id);
      if (summary) summary.currentStatus = order.status;
    }
  }

  function createOrder(offer: Offer, now: Date): Order {
    const order: Order = {
      id: uuid(), sessionId: SESSION_ID, status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
      maker: { ...listings.find((listing) => listing.maker.id === offer.makerId)!.maker }, method: 'pickup', currency: offer.currency,
      items: offer.lines.map((line, index) => {
        const listing = listings.find((candidate) => candidate.versionId === line.listingVersionId)!;
        return {
          lineId: `${index + 1}`, listingId: line.listingId, listingVersionId: line.listingVersionId, title: line.title, quantity: line.quantity,
          unitPriceMinor: line.unitPriceMinor, netMinor: line.netMinor, ingredients: listing.ingredients,
          allergensDeclared: line.allergensDeclared, crossContact: line.crossContact,
        };
      }),
      totals: { netProductMinor: offer.netProductMinor, serviceFeeMinor: offer.serviceFeeMinor, deliveryMinor: 0, taxMinor: 0, totalMinor: offer.totalMinor },
      deadlines: { bufferEndsAt: new Date(now.getTime() + BUFFER_MS).toISOString(), responseDeadlineAt: null, retryDeadlineAt: null },
      payment: { attempts: [], refunds: [] }, pickup: null, version: 1, createdAt: now.toISOString(), confirmedAt: null, completedAt: null,
      nextActions: ['cancel'], serverNow: now.toISOString(),
    };
    orders.set(order.id, order);
    return order;
  }

  function order(id: string): Reply {
    const found = orders.get(id);
    return found ? { status: 200, body: current(found) } : fail(404, 'order_not_found');
  }

  function listOrders(): Reply {
    return { status: 200, body: { orders: [...orders.values()].map(current).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)) } };
  }

  /** Free cancellation before the maker confirms; no money has moved, so nothing is charged or refunded. */
  function cancel(id: string, expectedVersion: number): Reply {
    const found = orders.get(id);
    if (!found) return fail(404, 'order_not_found');
    const latest = current(found);
    if (latest.version !== expectedVersion) return fail(409, 'stale_version', { version: latest.version });
    if (!latest.nextActions.includes('cancel') || !['held', 'maker_pending'].includes(latest.status)) return fail(409, 'invalid_transition');
    for (const item of latest.items) stock.set(item.listingVersionId, (stock.get(item.listingVersionId) ?? 0) + item.quantity);
    const canceled: Order = { ...latest, status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [], version: latest.version + 1 };
    orders.set(id, canceled);
    syncReceipt(canceled);
    return { status: 200, body: canceled };
  }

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
      const placed = createOrder(offer, now);
      result.orders.push({
        sellerOrderId: placed.id, makerId: offer.makerId, status: 'held', currentStatus: 'held', totalMinor: offer.totalMinor, chargedMinor: 0,
        bufferEndsAt: placed.deadlines.bufferEndsAt,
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

  return { preview, checkout, intent, recent, list, available, order, listOrders, cancel };
}
