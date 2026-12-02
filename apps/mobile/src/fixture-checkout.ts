import type { CheckoutRequest, CheckoutResult, NextAction, Offer, Order, PreviewRequest, PublicListing, Statement } from '@sah/contracts';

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
const RESPONSE_MS = 30 * 60_000;
const RETRY_MS = 5 * 60_000;
const COMMISSION_BPS = 1600;
const CARD_FEE_BPS = 290;
const CARD_FEE_FIXED_MINOR = 30;
const PAYOUT_HOLD_MS = 48 * 60 * 60_000;
const MAX_CODE_ATTEMPTS = 5;

type Role = 'customer' | 'maker';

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
  /** Sandbox-only order facts the API does not expose: the card used, the pickup code and handoff progress. */
  const meta = new Map<string, { card: string; code: string | null; attempts: number; confirmedBy: Set<Role>; adjustments: Statement['adjustments'] }>();

  function actionsFor(order: Order, role: Role): NextAction[] {
    if (order.cancellationRequested) return [];
    if (role === 'maker') {
      if (order.status === 'maker_pending') return ['accept', 'decline'];
      if (order.status === 'confirmed') return ['enter_handoff_code', 'confirm_handoff', 'maker_cancel'];
      return [];
    }
    if (order.status === 'held' || order.status === 'maker_pending') return ['cancel'];
    if (order.status === 'accepted' && order.paymentStatus === 'definite_failure') return ['cancel', 'retry_payment'];
    if (order.status === 'accepted' && order.paymentStatus === 'action_required') return ['cancel', 'complete_payment_action'];
    if (order.status === 'confirmed') return ['show_handoff_code', 'confirm_handoff'];
    return [];
  }

  function restock(order: Order): Order {
    for (const item of order.items) stock.set(item.listingVersionId, (stock.get(item.listingVersionId) ?? 0) + item.quantity);
    return order;
  }

  function save(order: Order) {
    orders.set(order.id, order);
    const captured = order.payment.attempts.filter((entry) => entry.status === 'succeeded').reduce((sum, entry) => sum + entry.amountMinor, 0);
    for (const receipt of intents.values()) {
      const summary = receipt.orders.find((entry) => entry.sellerOrderId === order.id);
      if (summary) { summary.currentStatus = order.status; summary.chargedMinor = captured; }
    }
  }

  /** Applies time-based transitions, then shapes the order for the caller. */
  function current(order: Order, role: Role = 'customer'): Order {
    const now = new Date();
    let next = order;
    if (next.status === 'held' && now.getTime() >= Date.parse(next.deadlines.bufferEndsAt)) {
      next = {
        ...next, status: 'maker_pending', version: next.version + 1,
        deadlines: { ...next.deadlines, responseDeadlineAt: new Date(Date.parse(next.deadlines.bufferEndsAt) + RESPONSE_MS).toISOString() },
      };
    }
    if (next.status === 'maker_pending' && next.deadlines.responseDeadlineAt && now.getTime() >= Date.parse(next.deadlines.responseDeadlineAt)) {
      next = restock({ ...next, status: 'expired', version: next.version + 1 });
    }
    if (next.status === 'accepted' && next.paymentStatus !== 'succeeded' && next.deadlines.retryDeadlineAt
      && now.getTime() >= Date.parse(next.deadlines.retryDeadlineAt)) {
      next = restock({ ...next, status: 'canceled', cancelReason: 'payment_retry_expired', version: next.version + 1 });
    }
    if (next !== order) save(next);
    const commissionMinor = Math.round((next.totals.netProductMinor * COMMISSION_BPS) / 10_000);
    const totals = role === 'maker'
      ? { ...next.totals, commissionMinor, makerPayableMinor: next.totals.netProductMinor - commissionMinor }
      : next.totals;
    return { ...next, totals, nextActions: actionsFor(next, role), serverNow: now.toISOString() };
  }

  function createOrder(offer: Offer, now: Date, card: string): Order {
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
    meta.set(order.id, { card, code: null, attempts: 0, confirmedBy: new Set(), adjustments: [] });
    return order;
  }

  /** The latest order for a caller who may act on it, or the refusal. */
  function owned(id: string, role: Role, makerId: string | null): { order: Order } | { refusal: Reply } {
    const found = orders.get(id);
    if (!found || (role === 'maker' && found.maker.id !== makerId)) return { refusal: fail(404, 'order_not_found') };
    return { order: current(found, role) };
  }

  function guard(found: Order, expectedVersion: number | null, action: NextAction, role: Role): Reply | null {
    if (expectedVersion !== null && found.version !== expectedVersion) return fail(409, 'stale_version', { version: found.version });
    if (!actionsFor(found, role).includes(action)) return fail(409, 'invalid_transition');
    return null;
  }

  function order(id: string, role: Role = 'customer', makerId: string | null = null): Reply {
    const found = owned(id, role, makerId);
    return 'refusal' in found ? found.refusal : { status: 200, body: found.order };
  }

  function listOrders(): Reply {
    const all = [...orders.values()].map((entry) => current(entry)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return { status: 200, body: { orders: all } };
  }

  function makerQueue(makerId: string | null): Reply {
    const mine = [...orders.values()].filter((entry) => entry.maker.id === makerId).map((entry) => current(entry, 'maker'))
      .filter((entry) => ['maker_pending', 'accepted', 'confirmed'].includes(entry.status))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    return { status: 200, body: { orders: mine } };
  }

  /** Free cancellation before the maker confirms; no money has moved, so nothing is charged or refunded. */
  function cancel(id: string, expectedVersion: number): Reply {
    const found = owned(id, 'customer', null);
    if ('refusal' in found) return found.refusal;
    const refusal = guard(found.order, expectedVersion, 'cancel', 'customer');
    if (refusal) return refusal;
    if (found.order.status === 'accepted') return fail(409, 'invalid_transition');
    const canceled = restock({ ...found.order, status: 'canceled', cancelReason: 'customer_free_cancel', version: found.order.version + 1 });
    save(canceled);
    return { status: 200, body: current(canceled) };
  }

  function newCode(id: string) {
    meta.get(id)!.code = String(Math.floor(100_000 + Math.random() * 900_000));
  }

  /** One fake card attempt for the order total; the test card decides the outcome. Never reaches a provider. */
  function attempt(found: Order, card: string): Order {
    const now = new Date();
    const attemptNo = found.payment.attempts.length + 1;
    const outcome = card === 'pm_fake_visa' ? 'succeeded' : card === 'pm_fake_bank' ? 'action_required' : 'definite_failure';
    const entry = {
      attemptNo, status: outcome === 'definite_failure' ? 'failed' : outcome, failureCode: outcome === 'definite_failure' ? 'card_declined' : null,
      providerRef: `pi_fake_${found.id.slice(0, 8)}_${attemptNo}`, amountMinor: found.totals.totalMinor,
    };
    const payment = { ...found.payment, attempts: [...found.payment.attempts, entry] };
    if (outcome === 'succeeded') {
      newCode(found.id);
      return { ...found, status: 'confirmed', paymentStatus: 'succeeded', payment, confirmedAt: now.toISOString(), version: found.version + 1 };
    }
    const retryDeadlineAt = found.deadlines.retryDeadlineAt ?? new Date(now.getTime() + RETRY_MS).toISOString();
    return { ...found, status: 'accepted', paymentStatus: outcome, payment, deadlines: { ...found.deadlines, retryDeadlineAt }, version: found.version + 1 };
  }

  function accept(id: string, expectedVersion: number, makerId: string | null): Reply {
    const found = owned(id, 'maker', makerId);
    if ('refusal' in found) return found.refusal;
    const refusal = guard(found.order, expectedVersion, 'accept', 'maker');
    if (refusal) return refusal;
    const next = attempt(found.order, meta.get(id)!.card);
    save(next);
    return { status: 202, body: { operationId: uuid(), operationUrl: `/v1/operations/${id}`, order: current(next, 'maker') } };
  }

  function decline(id: string, expectedVersion: number, makerId: string | null): Reply {
    const found = owned(id, 'maker', makerId);
    if ('refusal' in found) return found.refusal;
    const refusal = guard(found.order, expectedVersion, 'decline', 'maker');
    if (refusal) return refusal;
    const next = restock({ ...found.order, status: 'declined', version: found.order.version + 1 });
    save(next);
    return { status: 200, body: current(next, 'maker') };
  }

  function retryPayment(id: string, card: string | undefined): Reply {
    const found = owned(id, 'customer', null);
    if ('refusal' in found) return found.refusal;
    if (guard(found.order, null, 'retry_payment', 'customer')) return fail(409, 'retry_not_available');
    if (found.order.payment.attempts.length >= 2) return fail(409, 'retry_limit_reached');
    const info = meta.get(id)!;
    info.card = card ?? info.card;
    const next = attempt(found.order, info.card);
    save(next);
    return { status: 202, body: { operationId: uuid(), operationUrl: `/v1/operations/${id}`, order: current(next) } };
  }

  function paymentAction(id: string): Reply {
    const found = owned(id, 'customer', null);
    if ('refusal' in found) return found.refusal;
    if (found.order.paymentStatus !== 'action_required') return fail(409, 'no_payment_action');
    return { status: 200, body: { provider: 'fake', clientSecret: `${id}_secret_sandbox`, paymentMethodRef: meta.get(id)!.card, until: found.order.deadlines.retryDeadlineAt } };
  }

  function completePaymentAction(id: string): Reply {
    const found = owned(id, 'customer', null);
    if ('refusal' in found) return found.refusal;
    if (found.order.paymentStatus !== 'action_required') return fail(409, 'no_payment_action');
    return { status: 202, body: { operationId: null } };
  }

  /** Sandbox bank check: approving finishes the same charge; failing it leaves the retry window open. */
  function approvePaymentAction(id: string, outcome: 'succeeded' | 'failed'): Reply {
    const found = owned(id, 'customer', null);
    if ('refusal' in found) return found.refusal;
    const latest = found.order;
    if (latest.paymentStatus !== 'action_required') return fail(409, 'no_payment_action');
    const last = latest.payment.attempts.length - 1;
    const attempts = latest.payment.attempts.map((entry, index) => (index === last
      ? { ...entry, status: outcome === 'succeeded' ? 'succeeded' : 'failed', failureCode: outcome === 'succeeded' ? null : 'authentication_failed' }
      : entry));
    let next: Order;
    if (outcome === 'succeeded') {
      newCode(id);
      next = { ...latest, status: 'confirmed', paymentStatus: 'succeeded', payment: { ...latest.payment, attempts }, confirmedAt: new Date().toISOString(), version: latest.version + 1 };
    } else {
      next = { ...latest, paymentStatus: 'definite_failure', payment: { ...latest.payment, attempts }, version: latest.version + 1 };
    }
    save(next);
    return { status: 200, body: { outcome } };
  }

  function handoffCode(id: string): Reply {
    const found = owned(id, 'customer', null);
    if ('refusal' in found) return found.refusal;
    const code = meta.get(id)!.code;
    if (found.order.status !== 'confirmed' || !code) return fail(409, 'code_not_available');
    return { status: 200, body: { code } };
  }

  function complete(found: Order) {
    save({ ...found, status: 'completed', completedAt: new Date().toISOString(), version: found.version + 1 });
  }

  function submitCode(id: string, code: string, makerId: string | null): Reply {
    const found = owned(id, 'maker', makerId);
    if ('refusal' in found) return found.refusal;
    if (found.order.status !== 'confirmed') return fail(409, 'code_not_available');
    const info = meta.get(id)!;
    if (info.attempts >= MAX_CODE_ATTEMPTS) return fail(429, 'code_locked');
    if (code !== info.code) {
      info.attempts += 1;
      return fail(422, 'invalid_code', { remainingAttempts: MAX_CODE_ATTEMPTS - info.attempts });
    }
    complete(found.order);
    return { status: 200, body: { status: 'completed', method: 'code', alreadyCompleted: false } };
  }

  function confirmHandoff(id: string, role: Role, makerId: string | null): Reply {
    const found = owned(id, role, makerId);
    if ('refusal' in found) return found.refusal;
    if (found.order.status === 'completed') return { status: 200, body: { status: 'completed', confirmedBy: ['customer', 'maker'] } };
    if (found.order.status !== 'confirmed') return fail(409, 'invalid_transition');
    const info = meta.get(id)!;
    info.confirmedBy.add(role);
    if (info.confirmedBy.size === 2) complete(found.order);
    return { status: 200, body: { status: info.confirmedBy.size === 2 ? 'completed' : 'pending_other_party', confirmedBy: [...info.confirmedBy] } };
  }

  /** Maker cancels before pickup: the customer's full total is refunded once; the maker carries the card fee. */
  function makerCancel(id: string, expectedVersion: number, disposition: string, makerId: string | null): Reply {
    const found = owned(id, 'maker', makerId);
    if ('refusal' in found) return found.refusal;
    const refusal = guard(found.order, expectedVersion, 'maker_cancel', 'maker');
    if (refusal) return refusal;
    const latest = found.order;
    const now = new Date().toISOString();
    const base: Order = {
      ...latest, status: 'canceled', cancelReason: 'maker_canceled', version: latest.version + 1,
      payment: { ...latest.payment, refunds: [...latest.payment.refunds, { amountMinor: latest.totals.totalMinor, status: 'settled', reason: 'maker_canceled', settledAt: now }] },
    };
    const next = disposition === 'return_to_stock' ? restock(base) : base;
    meta.get(id)!.adjustments.push({
      sellerOrderId: id, amountMinor: -(Math.round(latest.totals.totalMinor * CARD_FEE_BPS / 10_000) + CARD_FEE_FIXED_MINOR),
      reason: 'Card processing fee (canceled before pickup)', createdAt: now,
    });
    save(next);
    return { status: 200, body: current(next, 'maker') };
  }

  /** Per-order earnings after commission: pending until pickup is verified, earned after, reversed if canceled. */
  function statement(makerId: string | null): Reply {
    const paid = [...orders.values()].filter((entry) => entry.maker.id === makerId && entry.payment.attempts.some((item) => item.status === 'succeeded'));
    const lines = paid.map((entry) => current(entry, 'maker')).map((entry) => {
      const makerPayableMinor = entry.totals.makerPayableMinor ?? 0;
      const payableStatus = entry.status === 'completed' ? 'earned' as const : entry.status === 'canceled' ? 'reversed' as const : 'pending' as const;
      return {
        sellerOrderId: entry.id, createdAt: entry.createdAt, orderStatus: entry.status, productNetMinor: entry.totals.netProductMinor,
        commissionMinor: entry.totals.commissionMinor ?? 0, deliveryMinor: 0, makerPayableMinor, payableStatus,
        payableMinor: payableStatus === 'reversed' ? 0 : makerPayableMinor,
        eligibleAt: entry.completedAt ? new Date(Date.parse(entry.completedAt) + PAYOUT_HOLD_MS).toISOString() : null,
        providerRef: entry.payment.attempts.find((item) => item.status === 'succeeded')?.providerRef ?? null,
        earningReason: payableStatus === 'earned' ? 'verified_handoff' : payableStatus === 'reversed' ? 'order_reversed' : 'awaiting_handoff',
      };
    });
    const adjustments = [...orders.values()].filter((entry) => entry.maker.id === makerId).flatMap((entry) => meta.get(entry.id)!.adjustments);
    const sum = (status: string) => lines.filter((line) => line.payableStatus === status).reduce((n, line) => n + line.payableMinor, 0);
    const adjustmentsMinor = adjustments.reduce((n, adjustment) => n + adjustment.amountMinor, 0);
    return {
      status: 200,
      body: {
        currency: 'USD', lines, adjustments,
        totals: { pendingMinor: sum('pending'), earnedMinor: sum('earned'), adjustmentsMinor, ledgerOwedToMakerMinor: sum('pending') + sum('earned') + adjustmentsMinor },
      },
    };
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
      const placed = createOrder(offer, now, body.paymentMethodRef);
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

  return {
    preview, checkout, intent, recent, list, available, order, listOrders, cancel, makerQueue, accept, decline, retryPayment,
    paymentAction, completePaymentAction, approvePaymentAction, handoffCode, submitCode, confirmHandoff, makerCancel, statement,
  };
}
