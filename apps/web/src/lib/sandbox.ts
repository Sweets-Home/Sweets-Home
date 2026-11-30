import { createHash, randomUUID } from 'node:crypto';
import { basketDigest, priceSellerOrder } from '@sah/domain';
import {
  CheckoutResult, Discovery, IntentList, Me, Order as OrderSchema, Preview, PublicListing,
  RecentIntents, Statement,
  fixtureMixedPreview, type CheckoutRequest, type Market, type NextAction, type Offer, type Order,
} from '@sah/contracts';
import { z } from 'zod';
import { createSandboxOps } from './sandbox-ops';
import { sandboxCards, sandboxMarketId, sandboxOutsideMarketId } from './sandbox-config';

export { sandboxMarketId } from './sandbox-config';

const makers = [
  { id: 'a', publicName: 'Harbor & Hearth', locality: 'Perry Hall, MD' },
  { id: 'b', publicName: 'Little Date Kitchen', locality: 'Kingsville, MD' },
];
type Person = Omit<Me, 'personId'> & { id: string; makerId: string | null };

function persona(id: string, displayName: string, role: string, options: {
  language?: Person['preferredLanguage']; makerId?: string; marketId?: string | null; expiresAt?: string;
} = {}): Person {
  return {
    id, displayName, preferredLanguage: options.language ?? 'en', makerId: options.makerId ?? null,
    grants: [{
      role, marketId: options.marketId === undefined ? sandboxMarketId : options.marketId,
      expiresAt: options.expiresAt ?? null,
    }],
  };
}

const people = [
  persona('buyer-one', 'Buyer One', 'customer'),
  persona('buyer-two', 'Buyer Two', 'customer', { language: 'ar' }),
  persona('maker-a', makers[0].publicName, 'maker', { makerId: 'a' }),
  persona('maker-b', makers[1].publicName, 'maker', { makerId: 'b', language: 'ar' }),
  persona('staff-ops', 'Pilot Operations', 'OPS'),
  persona('staff-owner', 'Sandbox Founder', 'OWN', { marketId: null }),
  persona('staff-finance', 'Platform Finance', 'FIN', { marketId: null }),
  persona('staff-market-finance', 'Pilot Finance', 'FIN'),
  persona('staff-support', 'Pilot Support', 'SUP'),
  persona('staff-other-ops', 'London Operations', 'OPS', { marketId: sandboxOutsideMarketId }),
  persona('staff-expired', 'Expired Staff Fixture', 'OPS', { expiresAt: '2020-01-01T00:00:00.000Z' }),
];
type StoredOrder = { order: Order; buyer: string; card: string; confirmations: Set<string>; returned: boolean; releasedToMaker: boolean };
type StoredPurchase = { buyer: string; body: CheckoutRequest; view: CheckoutResult };
const fiveMinutes = 300_000;
const halfHour = 30 * 60_000;
const headers = { 'cache-control': 'no-store' };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const failure = (code: string, status = 422, details: Record<string, unknown> = {}) =>
  json({ error: { code, ...details } }, status);

const PreviewBody = z.strictObject({
  marketId: z.literal(sandboxMarketId),
  sellers: z.array(z.strictObject({
    makerId: z.string(), lines: z.array(z.strictObject({ listingVersionId: z.string(), quantity: z.int().min(1).max(20) })).min(1).max(20),
  })).min(1).max(10),
});
const SubmitBody = z.strictObject({
  clientIntentId: z.uuid(), marketId: z.literal(sandboxMarketId), basketDigest: z.string().regex(/^[a-f0-9]{64}$/),
  paymentMethodRef: z.enum(sandboxCards).optional(), repeatOf: z.uuid().optional(),
  offers: z.array(z.strictObject({ offerId: z.uuid(), digest: z.string().length(64) })).min(1).max(10),
  revises: z.strictObject({ clientIntentId: z.uuid(), makerId: z.string(), offerDigest: z.string().length(64) }).optional(),
});
const versionBody = z.object({ expectedVersion: z.int().positive() });
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const asIso = (time: number) => new Date(time).toISOString();

/** Development-only fixture transport. All money, identity, inventory and pickup transitions here are synthetic. */
export function createSandboxHandler() {
  const listings = fixtureMixedPreview().offers.map((offer, index) => {
    const line = offer.lines[0];
    return PublicListing.parse({
      listingId: line.listingId, versionId: line.listingVersionId, title: line.title, priceMinor: line.unitPriceMinor,
      description: index === 0 ? 'Rich cocoa brownies with a crackly top, baked in small batches.' : 'Tender Egyptian butter cookies packed for sharing.',
      portion: index === 0 ? 'Tray of 6' : 'Box of 12', currency: offer.currency,
      ingredients: index === 0 ? ['cocoa', 'wheat flour', 'butter', 'eggs', 'sugar'] : ['wheat flour', 'butter', 'sugar'],
      allergensDeclared: line.allergensDeclared, crossContact: line.crossContact,
      storage: 'Keep sealed at room temperature.', methods: ['pickup'], orderTypes: ['ready'], available: 4,
      maker: makers[index],
    });
  });
  const sessions = new Map<string, Person>();
  const terms = new Map<string, { buyer: string; offer: Offer }>();
  const purchases = new Map<string, StoredPurchase>();
  const purchaseKey = (buyer: string, intent: string) => `${buyer}:${intent}`;
  const orders = new Map<string, StoredOrder>();
  const buffered = new Map<string, number>();
  let offset = 0;
  let open = true;
  let marketVersion = 1;
  const now = () => Date.now() + offset;
  const market = (): Market => ({
    id: sandboxMarketId, code: 'MD-SANDBOX', name: 'Maryland pilot', currency: 'USD', currencyExponent: 2,
    timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled: open,
    state: open ? 'active' : 'paused', browsingEnabled: true, version: marketVersion,
  });

  function quote(buyer: string, makerId: string, quoted: { listingVersionId: string; quantity: number }[]): Offer | null {
    const relevant = quoted.map(({ listingVersionId, quantity }) => ({
      quantity, listing: listings.find((product) => product.versionId === listingVersionId && product.maker.id === makerId),
    }));
    const maker = makers.find((entry) => entry.id === makerId);
    if (!maker || !relevant.length || relevant.some(({ listing, quantity }) => !listing || listing.available < quantity)) return null;
    const lines = relevant.map(({ listing, quantity }) => ({ listing: listing!, quantity }));
    const priced = priceSellerOrder({
      lines: lines.map(({ listing, quantity }) => ({ lineId: listing.listingId, quantity, unitPriceMinor: listing.priceMinor })),
      serviceFeeBps: 600, commissionBps: 1600, orderDiscountMinor: 0, taxMinor: 0, deliveryMinor: 0,
    });
    const concrete = {
      makerId, currency: 'USD', changes: [], pickup: { method: 'pickup', locality: maker.locality },
      lines: lines.map(({ listing, quantity }, index) => ({
        listingId: listing.listingId, listingVersionId: listing.versionId, title: listing.title, quantity,
        unitPriceMinor: listing.priceMinor, netMinor: priced.lines[index].netMinor,
        serviceFeeMinor: priced.lines[index].serviceFeeMinor, allergensDeclared: listing.allergensDeclared,
        crossContact: listing.crossContact, available: listing.available,
      })),
      netProductMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor,
      deliveryMinor: 0, taxMinor: 0, totalMinor: priced.totalMinor,
    };
    const offer: Offer = {
      ...concrete, offerId: randomUUID(), expiresAt: asIso(now() + 3 * fiveMinutes),
      digest: digest({ ...concrete, lines: concrete.lines.map(({ available: _availability, ...line }) => line) }),
    };
    terms.set(offer.offerId, { buyer, offer });
    return offer;
  }

  function releaseStock(entry: StoredOrder) {
    if (entry.returned) return;
    entry.returned = true;
    for (const item of entry.order.items) {
      const listing = listings.find((candidate) => candidate.listingId === item.listingId);
      if (listing) listing.available += item.quantity;
    }
  }

  function refresh(entry: StoredOrder) {
    const order = entry.order;
    if (order.status === 'held' && now() >= (buffered.get(order.id) ?? Infinity)) {
      order.status = 'maker_pending';
      entry.releasedToMaker = true;
      order.deadlines.responseDeadlineAt = asIso(Date.parse(order.deadlines.bufferEndsAt) + halfHour);
      order.version++;
    }
    if (order.status === 'maker_pending' && now() >= Date.parse(order.deadlines.responseDeadlineAt ?? '')) {
      order.status = 'expired';
      order.version++;
      releaseStock(entry);
    }
    if (order.status === 'accepted' && now() >= Date.parse(order.deadlines.retryDeadlineAt ?? '')) {
      order.status = 'canceled';
      order.cancelReason = 'payment_retry_expired';
      order.version++;
      releaseStock(entry);
    }
  }

  function viewOrder(entry: StoredOrder, maker: boolean): Order {
    refresh(entry);
    const order = entry.order;
    const actions: NextAction[] = [];
    if (maker && order.status === 'maker_pending') actions.push('accept', 'decline');
    if (!maker && ['held', 'maker_pending', 'accepted'].includes(order.status)) actions.push('cancel');
    if (!maker && order.status === 'accepted' && order.paymentStatus === 'definite_failure') actions.push('retry_payment');
    if (!maker && order.status === 'accepted' && order.paymentStatus === 'action_required') actions.push('complete_payment_action');
    if (order.status === 'confirmed') actions.push(maker ? 'enter_handoff_code' : 'show_handoff_code', 'confirm_handoff');
    if (maker && order.status === 'confirmed') actions.push('maker_cancel');
    return OrderSchema.parse({ ...order, nextActions: actions, serverNow: asIso(now()) });
  }

  function viewPurchase(purchase: StoredPurchase): CheckoutResult {
    return CheckoutResult.parse({
      ...purchase.view,
      orders: purchase.view.orders.map((item) => {
        const entry = orders.get(item.sellerOrderId);
        if (!entry) return item;
        refresh(entry);
        const order = entry.order;
        return {
          ...item, currentStatus: order.status, chargedMinor: order.payment.attempts.filter((attempt) => attempt.status === 'succeeded')
            .reduce((sum, attempt) => sum + attempt.amountMinor, 0),
        };
      }),
    });
  }

  function replyCheckout(view: CheckoutResult, success = 201) {
    return view.orders.length ? json(view, success) : failure('checkout_rejected', 409, view);
  }

  function buildOrder(offer: Offer, buyer: string, card: string, sessionId: string): Order {
    const id = randomUUID();
    const placedAt = now();
    buffered.set(id, placedAt + fiveMinutes);
    const commissionMinor = Math.round(offer.netProductMinor * .16);
    const order: Order = {
      id, sessionId, maker: makers.find((maker) => maker.id === offer.makerId)!,
      status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
      method: 'pickup', currency: offer.currency,
      items: offer.lines.map((line) => {
        const listing = listings.find((entry) => entry.listingId === line.listingId)!;
        listing.available -= line.quantity;
        return { ...line, lineId: randomUUID(), ingredients: listing.ingredients };
      }),
      totals: {
        netProductMinor: offer.netProductMinor, serviceFeeMinor: offer.serviceFeeMinor, deliveryMinor: offer.deliveryMinor,
        taxMinor: offer.taxMinor, totalMinor: offer.totalMinor, commissionMinor, makerPayableMinor: offer.netProductMinor - commissionMinor,
      },
      deadlines: { bufferEndsAt: asIso(placedAt + fiveMinutes), responseDeadlineAt: null, retryDeadlineAt: null },
      payment: { attempts: [], refunds: [] }, pickup: null,
      version: 1, createdAt: asIso(placedAt), confirmedAt: null, completedAt: null, nextActions: [], serverNow: asIso(now()),
    };
    orders.set(id, { order, buyer, card, returned: false, releasedToMaker: false, confirmations: new Set() });
    return order;
  }

  function checkout(person: Person, raw: unknown): Response {
    const data = SubmitBody.safeParse(raw);
    if (!data.success || !data.data.paymentMethodRef) return failure('payment_method_required');
    const body = data.data;
    const card = data.data.paymentMethodRef;
    const available = (id: string) => purchases.get(purchaseKey(person.id, id));
    const differs = (known: StoredPurchase) => [
      ...(known.body.paymentMethodRef !== card ? ['payment_method'] : []),
      ...(known.body.basketDigest !== body.basketDigest ? ['contents'] : []),
      ...(digest(known.body.offers.map((ref) => ref.digest).sort()) !== digest(body.offers.map((ref) => ref.digest).sort()) ? ['terms'] : []),
    ];
    const own = available(body.clientIntentId);
    if (own) {
      const changes = differs(own);
      return changes.length ? failure('intent_body_changed', 409, { clientIntentId: body.clientIntentId, differs: changes })
        : replyCheckout({ ...viewPurchase(own), equivalent: true }, 200);
    }
    if (!open) return failure('market_paused', 409);

    const related = [...purchases.values()].filter((entry) => entry.buyer === person.id);
    const revision = body.revises;
    const parent = revision ? available(revision.clientIntentId) : undefined;
    if (revision) {
      const rejection = parent?.view.rejected.find((entry) => entry.makerId === revision.makerId && entry.offer?.digest === revision.offerDigest);
      if (!rejection || parent?.body.paymentMethodRef !== card) return failure('offer_changed', 409);
    }
    const current = related.findLast((entry) => revision
      ? entry.body.revises?.clientIntentId === revision.clientIntentId && entry.body.revises.makerId === revision.makerId
      : entry.body.basketDigest === body.basketDigest && now() - Date.parse(entry.view.createdAt) < halfHour);
    if (body.repeatOf && (!available(body.repeatOf) || available(body.repeatOf)?.body.basketDigest !== body.basketDigest)) return failure('intent_not_found', 404);
    if (current && !body.repeatOf) {
      const changes = differs(current);
      const view = viewPurchase(current);
      return changes.length ? failure('purchase_in_progress', 409, { purchase: view, differs: changes })
        : replyCheckout({ ...view, claimedBy: view.clientIntentId });
    }

    const quoted = body.offers.map((ref) => ({ ref, stored: terms.get(ref.offerId) }));
    if (new Set(body.offers.map((offer) => offer.offerId)).size !== body.offers.length) return failure('duplicate_offer');
    if (quoted.some(({ stored, ref }) => stored?.buyer !== person.id || stored.offer.digest !== ref.digest)) return failure('offer_used', 409);
    const offers = quoted.map(({ stored }) => stored!.offer);
    if (basketDigest(offers) !== body.basketDigest) return failure('offer_changed', 409);
    if (revision && (offers.length !== 1 || offers[0].digest !== revision.offerDigest || offers[0].makerId !== revision.makerId)) return failure('offer_changed', 409);
    const sessionId = randomUUID();
    const view: CheckoutResult = {
      clientIntentId: body.clientIntentId, sessionId, marketId: sandboxMarketId, createdAt: asIso(now()), basketDigest: body.basketDigest,
      paymentMethodRef: card, status: 'complete', orders: [], rejected: [], pendingMakers: [],
      lookup: `/v1/checkout-intents/${body.clientIntentId}`, ...(revision && { revises: revision }),
    };
    for (const offer of offers) {
      const stillAvailable = offer.lines.every((line) => listings.some((item) => item.versionId === line.listingVersionId && item.available >= line.quantity));
      if (!stillAvailable) {
        view.rejected.push({ makerId: offer.makerId, code: 'insufficient_stock' });
      } else if (now() >= Date.parse(offer.expiresAt)) {
        const replacement = quote(person.id, offer.makerId, offer.lines);
        view.rejected.push({ makerId: offer.makerId, code: 'offer_expired', ...(replacement && { offer: replacement }) });
      } else {
        const order = buildOrder(offer, person.id, card, sessionId);
        view.orders.push({ sellerOrderId: order.id, makerId: order.maker.id, status: 'held', currentStatus: 'held', totalMinor: order.totals.totalMinor, chargedMinor: 0, bufferEndsAt: order.deadlines.bufferEndsAt });
      }
    }
    purchases.set(purchaseKey(person.id, body.clientIntentId), { buyer: person.id, body, view });
    if (parent && revision) {
      parent.view.revisedBy = [...parent.view.revisedBy ?? [], { ...revision, clientIntentId: body.clientIntentId }];
    }
    return replyCheckout(view);
  }

  function pay(entry: StoredOrder, card: string, bankApproved = false) {
    const order = entry.order;
    entry.card = card;
    const status = card === 'pm_fake_declined' ? 'definite_failure' : card === 'pm_fake_bank' && !bankApproved ? 'action_required' : 'succeeded';
    order.paymentStatus = status;
    if (bankApproved && order.payment.attempts.at(-1)?.status === 'action_required') {
      order.payment.attempts.at(-1)!.status = 'succeeded';
    } else {
      order.payment.attempts.push({
        attemptNo: order.payment.attempts.length + 1, status, failureCode: status === 'definite_failure' ? 'card_declined' : null,
        providerRef: `fixture-${order.id}-${order.payment.attempts.length + 1}`, amountMinor: order.totals.totalMinor,
      });
    }
    if (status === 'succeeded') {
      order.status = 'confirmed';
      order.confirmedAt = asIso(now());
      order.pickup = { instructions: 'Meet the maker at the agreed pickup location.' };
    } else {
      order.status = 'accepted';
      order.deadlines.retryDeadlineAt ??= asIso(now() + fiveMinutes);
    }
    order.version++;
  }

  function commandOrder(person: Person, id: string, action: string | undefined, method: string, data: unknown): Response {
    const entry = orders.get(id);
    if (!entry) return failure('order_not_found', 404);
    const isMaker = person.makerId === entry.order.maker.id;
    const own = entry.buyer === person.id;
    if (!isMaker && !own) return failure('order_not_found', 404);
    const order = entry.order;
    const view = () => viewOrder(entry, isMaker);
    const before = view();
    if (isMaker && !entry.releasedToMaker) return failure('order_not_found', 404);
    if (method === 'GET') {
      if (!action) return json(before);
      if (action === 'handoff-code' && own && order.status === 'confirmed') return json({ code: '001234' });
      if (action === 'payment-action' && own && order.paymentStatus === 'action_required' && order.status === 'accepted') {
        return json({ provider: 'fake', clientSecret: 'fixture-verification', paymentMethodRef: entry.card, until: order.deadlines.retryDeadlineAt });
      }
      return failure('order_not_found', 404);
    }
    const act = action === 'handoffs/code' ? 'enter_handoff_code'
      : action === 'handoffs/confirm' ? 'confirm_handoff' : action === 'payment-retry' ? 'retry_payment'
      : action === 'maker-cancel' ? 'maker_cancel' : action === 'payment-action/complete' ? 'complete_payment_action' : action;
    if (!before.nextActions.includes(act as NextAction)) return failure('stale_version', 409);
    if (['cancel', 'accept', 'decline', 'maker-cancel'].includes(action ?? '')) {
      const version = versionBody.safeParse(data);
      if (!version.success || version.data.expectedVersion !== order.version) return failure('stale_version', 409);
    }
    const operation = () => ({ operationId: 'fixture-operation', operationUrl: '/v1/operations/fixture-operation', order: view() });
    switch (action) {
      case 'accept':
        pay(entry, entry.card);
        return json(operation(), 202);
      case 'payment-retry': {
        const card = z.object({ paymentMethodRef: z.enum(sandboxCards) }).safeParse(data);
        if (!card.success) return failure('payment_method_required');
        pay(entry, card.data.paymentMethodRef);
        return json(operation(), 202);
      }
      case 'payment-action/complete':
        return json({ operationId: 'fixture-operation' }, 202);
      case 'cancel':
      case 'decline':
      case 'maker-cancel': {
        if (action === 'maker-cancel') {
          const cancellation = z.object({ reason: z.string().min(1), disposition: z.enum(['return_to_stock', 'waste']) }).safeParse(data);
          if (!cancellation.success) return failure('internal_error');
          if (cancellation.data.disposition === 'return_to_stock') releaseStock(entry);
          order.payment.refunds.push({ amountMinor: order.totals.totalMinor, settledAt: asIso(now()), reason: 'maker_canceled', status: 'settled' });
        } else releaseStock(entry);
        order.status = action === 'decline' ? 'declined' : 'canceled';
        order.cancelReason = action === 'maker-cancel' ? 'maker_canceled' : action === 'cancel' ? 'customer_free_cancel' : null;
        order.version++;
        return json(view());
      }
      case 'handoffs/code': {
        const safe = z.object({ code: z.string() }).safeParse(data);
        if (!safe.success || safe.data.code !== '001234') return failure('invalid_code');
        order.status = 'completed';
        order.completedAt = asIso(now());
        order.version++;
        return json({ status: 'completed', method: 'code', alreadyCompleted: false });
      }
      case 'handoffs/confirm':
        entry.confirmations.add(person.id);
        if (entry.confirmations.size < 2) return json({ status: 'pending_other_party', confirmedBy: [...entry.confirmations] });
        order.status = 'completed';
        order.completedAt = asIso(now());
        order.version++;
        return json({ status: 'completed', confirmedBy: [...entry.confirmations] });
      default: return failure('order_not_found', 404);
    }
  }

  const staffRoute = createSandboxOps({
    market, now,
    setCheckoutEnabled(enabled) {
      if (open !== enabled) { open = enabled; marketVersion++; }
      return market();
    },
    order(id) {
      const entry = orders.get(id);
      return entry ? viewOrder(entry, false) : undefined;
    },
  });

  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/api\/sandbox/, '');
    const method = request.method;
    const person = sessions.get(request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '');
    const body: unknown = method === 'POST' ? await request.json().catch(() => null) : null;
    if (path === '/health' && method === 'GET') return json({ status: 'ok', build: 'fixtures', environment: 'sandbox' });
    if (path === '/v1/dev/personas' && method === 'GET') return json({ personas: people.map(({ id, displayName, preferredLanguage }) => ({ id, displayName, preferredLanguage })) });
    if (path === '/v1/dev/sessions' && method === 'POST') {
      const value = z.object({ personId: z.string() }).safeParse(body);
      const account = value.success ? people.find((item) => item.id === value.data.personId) : null;
      if (!account) return failure('unauthenticated', 401);
      const token = randomUUID();
      sessions.set(token, account);
      return json({ token, personId: account.id });
    }
    if (path === `/v1/markets/${sandboxMarketId}` && method === 'GET') return json(market());
    if (path === '/v1/discovery' && method === 'GET') {
      const q = url.searchParams.get('q')?.toLowerCase() ?? '';
      return json(Discovery.parse({ market: market(), listings: listings.filter((listing) =>
        [listing.title, listing.maker.publicName, listing.maker.locality].some((word) => word.toLowerCase().includes(q))) }));
    }
    if (path.startsWith('/v1/listings/') && method === 'GET') {
      const listing = listings.find((item) => path === `/v1/listings/${item.listingId}`);
      return listing ? json(listing) : failure('listing_unavailable', 404);
    }
    if (!person) return failure('unauthenticated', 401);
    if (method === 'POST') {
      const key = request.headers.get('idempotency-key');
      if (!key || key.length < 8 || key.length > 200 || key.includes(',')) return failure('idempotency_key_required');
    }
    if (path === '/v1/me' && method === 'GET') return json(Me.parse({
      personId: person.id, displayName: person.displayName, preferredLanguage: person.preferredLanguage,
      grants: person.grants.filter((grant) => grant.expiresAt === null || Date.parse(grant.expiresAt) > now()),
    }));
    if (path === '/v1/dev/clock' && method === 'GET') return json({ now: asIso(now()) });
    if (path === '/v1/dev/clock/advance' && method === 'POST' && person.makerId) {
      const parsed = z.object({ ms: z.int().min(0).max(halfHour) }).safeParse(body);
      if (!parsed.success) return failure('internal_error');
      offset += parsed.data.ms;
      return json({ now: asIso(now()) });
    }
    if (path.startsWith('/v1/ops/')) {
      return staffRoute(url, path, method, body, person.grants) ?? failure('not_found', 404);
    }
    const approval = path.match(/^\/v1\/dev\/orders\/([^/]+)\/payment-action\/approve$/);
    if (approval && method === 'POST') {
      const entry = orders.get(approval[1]);
      const result = z.object({ outcome: z.enum(['succeeded', 'failed']) }).safeParse(body);
      if (!entry || entry.buyer !== person.id || !result.success || entry.order.status !== 'accepted' || entry.order.paymentStatus !== 'action_required') return failure('no_payment_action', 409);
      if (result.data.outcome === 'succeeded') pay(entry, entry.card, true);
      else {
        entry.order.paymentStatus = 'definite_failure';
        const attempt = entry.order.payment.attempts.at(-1);
        if (attempt) { attempt.status = 'definite_failure'; attempt.failureCode = 'card_declined'; }
        entry.order.version++;
      }
      return json({ outcome: result.data.outcome });
    }

    const customer = person.grants.some(({ role }) => role === 'customer');
    if (path === '/v1/checkout/preview' && method === 'POST' && customer) {
      if (!open) return failure('market_paused', 409);
      const value = PreviewBody.safeParse(body);
      if (!value.success) return failure('listing_unavailable');
      const offers: Offer[] = [];
      const unavailable: { makerId: string; code: string }[] = [];
      for (const { makerId, lines } of value.data.sellers) {
        const offer = quote(person.id, makerId, lines);
        if (offer) offers.push(offer);
        else unavailable.push({ makerId, code: 'insufficient_stock' });
      }
      return json(Preview.parse({ marketId: sandboxMarketId, offers, unavailable, totals: [{ currency: 'USD', totalMinor: offers.reduce((sum, offer) => sum + offer.totalMinor, 0) }] }));
    }
    if (path === '/v1/checkouts' && method === 'POST' && customer) return checkout(person, body);

    const history = () => [...purchases.values()].filter((record) => record.buyer === person.id).reverse().map(viewPurchase);
    if (path === '/v1/checkout-intents/recent' && method === 'GET') {
      const requested = url.searchParams.get('digest');
      if (!requested || !/^[a-f0-9]{64}$/.test(requested)) return failure('internal_error');
      const since = now() - halfHour;
      return json(RecentIntents.parse({ matches: history().filter((result) => result.basketDigest === requested && Date.parse(result.createdAt) > since), since: asIso(since), serverNow: asIso(now()) }));
    }
    if (path === '/v1/checkout-intents' && method === 'GET') {
      const start = Number(url.searchParams.get('cursor') ?? 0);
      if (!Number.isSafeInteger(start) || start < 0) return failure('internal_error');
      const all = history();
      return json(IntentList.parse({ intents: all.slice(start, start + 10), nextCursor: start + 10 < all.length ? String(start + 10) : null, serverNow: asIso(now()) }));
    }
    const intent = path.match(/^\/v1\/checkout-intents\/([^/]+)$/);
    if (intent && method === 'GET') {
      const value = purchases.get(purchaseKey(person.id, intent[1]));
      return value ? json(viewPurchase(value)) : failure('intent_not_found', 404);
    }
    if (path === '/v1/orders' && method === 'GET') return json({
      orders: [...orders.values()].filter((entry) => entry.buyer === person.id).reverse().map((entry) => viewOrder(entry, false)),
    });
    if (path === '/v1/maker/orders' && method === 'GET' && person.makerId) {
      return json({ orders: [...orders.values()].filter((entry) => entry.order.maker.id === person.makerId)
        .map((entry) => viewOrder(entry, true)).filter((order) => ['maker_pending', 'accepted', 'confirmed'].includes(order.status)) });
    }
    if (path === '/v1/maker/statement' && method === 'GET' && person.makerId) {
      const lines = [...orders.values()].filter(({ order }) => order.maker.id === person.makerId && order.confirmedAt)
        .map(({ order }) => ({
          sellerOrderId: order.id, createdAt: order.createdAt, orderStatus: order.status, productNetMinor: order.totals.netProductMinor,
          commissionMinor: order.totals.commissionMinor ?? 0, deliveryMinor: order.totals.deliveryMinor, makerPayableMinor: order.totals.makerPayableMinor ?? 0,
          payableStatus: order.status === 'completed' ? 'earned' : order.status === 'canceled' ? 'reversed' : 'pending',
          payableMinor: order.status === 'canceled' ? 0 : order.totals.makerPayableMinor ?? 0,
          eligibleAt: order.completedAt, providerRef: null,
          earningReason: order.status === 'completed' ? 'verified_handoff' : order.status === 'canceled' ? 'order_reversed' : 'awaiting_handoff',
        }));
      const pendingMinor = lines.filter((item) => item.payableStatus === 'pending').reduce((sum, item) => sum + item.payableMinor, 0);
      const earnedMinor = lines.filter((item) => item.payableStatus === 'earned').reduce((sum, item) => sum + item.payableMinor, 0);
      return json(Statement.parse({ currency: 'USD', lines, adjustments: [], totals: { pendingMinor, earnedMinor, adjustmentsMinor: 0, ledgerOwedToMakerMinor: earnedMinor } }));
    }
    const order = path.match(/^\/v1\/orders\/([^/]+)(?:\/(.+))?$/);
    return order ? commandOrder(person, order[1], order[2], method, body) : failure('not_found', 404);
  };
}
