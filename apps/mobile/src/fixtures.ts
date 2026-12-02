import type { Health, Market, OwnedMaker, Personas, PublicListing } from '@sah/contracts';
import { PILOT_MARKET_ID } from './config';
import { createFixtureCheckout } from './fixture-checkout';

const health: Health = { status: 'ok', build: 'fixture', environment: 'sandbox' };
const market: Market = {
  id: PILOT_MARKET_ID,
  code: 'US-MD-PILOT',
  name: 'Maryland pilot (sandbox)',
  currency: 'USD',
  currencyExponent: 2,
  timezone: 'America/New_York',
  languages: ['en', 'ar'],
  checkoutEnabled: true,
};
const personas: Personas = {
  personas: [
    { id: 'sandbox-buyer', displayName: 'Buyer One (sandbox)', preferredLanguage: 'en' },
    { id: 'sandbox-maker', displayName: 'صانع تجريبي', preferredLanguage: 'ar' },
  ],
};

/** Synthetic sandbox listings from two makers, so a multi-maker basket can be built without a server. */
const makerA = { id: '00000000-0000-4000-8000-00000000a001', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' };
const makerB = { id: '00000000-0000-4000-8000-00000000b001', publicName: 'Maker B Bakery (sandbox)', locality: 'Kingsville, MD' };
/** The sandbox maker persona runs Maker A's kitchen, so the same phone can play both sides of an order. */
const ownedMakers: Record<string, OwnedMaker> = {
  'sandbox-maker': { id: makerA.id, personId: '00000000-0000-4000-8000-00000000c001', marketId: PILOT_MARKET_ID },
};
const listings: PublicListing[] = [
  {
    listingId: 'sandbox-listing-brownies', versionId: 'sandbox-version-brownies-1', title: 'Brownie tray', description: 'Twelve fudge brownies',
    priceMinor: 2000, currency: 'USD', portion: '12 pieces', ingredients: ['flour', 'cocoa', 'butter', 'sugar', 'eggs'],
    allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'], storage: 'Room temperature, 3 days',
    methods: ['pickup'], orderTypes: ['ready'], available: 3, maker: makerA,
  },
  {
    listingId: 'sandbox-listing-ghorayeba', versionId: 'sandbox-version-ghorayeba-1', title: 'Ghorayeba box', description: 'Butter cookies with pistachio',
    priceMinor: 1500, currency: 'USD', portion: '20 cookies', ingredients: ['flour', 'ghee', 'powdered sugar', 'pistachio'],
    allergensDeclared: ['wheat', 'milk', 'tree nuts'], crossContact: [], storage: 'Airtight tin, 2 weeks',
    methods: ['pickup'], orderTypes: ['ready'], available: 5, maker: makerB,
  },
  {
    listingId: 'sandbox-listing-basbousa', versionId: 'sandbox-version-basbousa-1', title: 'Basbousa tray', description: 'Semolina cake with syrup',
    priceMinor: 1800, currency: 'USD', portion: '16 squares', ingredients: ['semolina', 'yogurt', 'sugar', 'coconut'],
    allergensDeclared: [], crossContact: [], storage: 'Refrigerate, 4 days',
    methods: ['pickup'], orderTypes: ['ready'], available: 0, maker: makerB,
  },
];

function json(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const checkout = createFixtureCheckout(listings, PILOT_MARKET_ID);
const current = (listing: PublicListing): PublicListing => ({ ...listing, available: checkout.available(listing.versionId) });
const reply = ({ status, body }: { status: number; body: object }) => json(body, status);

/** The persona behind a fixture session token, and the maker it runs, if any. */
function caller(init?: RequestInit) {
  const header = new Headers(init?.headers).get('authorization') ?? '';
  const personId = /^Bearer fixture-session-(.+)$/.exec(header)?.[1] ?? null;
  const maker = personId ? ownedMakers[personId] ?? null : null;
  return { personId, maker, role: maker ? 'maker' as const : 'customer' as const, makerId: maker?.id ?? null };
}

const id = (pattern: RegExp, pathname: string) => {
  const match = pattern.exec(pathname)?.[1];
  return match ? decodeURIComponent(match) : null;
};

/** Keeps the shell on the shared response parsers without reaching any service. */
export const fixtureFetch: typeof fetch = async (input, init) => {
  const { pathname, searchParams } = new URL(String(input));
  const who = caller(init);
  if (init?.method === 'GET') {
    if (pathname === '/health') return json(health);
    if (pathname === `/v1/markets/${PILOT_MARKET_ID}`) return json(market);
    if (pathname === '/v1/dev/personas') return json(personas);
    if (pathname === '/v1/makers/me') return who.maker ? json(who.maker) : json({ error: { code: 'maker_not_found' } }, 404);
    if (pathname === '/v1/discovery' && searchParams.get('marketId') === PILOT_MARKET_ID) {
      const text = searchParams.get('q')?.trim().toLowerCase();
      return json({ market, listings: (text ? listings.filter((l) => l.title.toLowerCase().includes(text)) : listings).map(current) });
    }
    const listing = listings.find((l) => l.listingId === id(/^\/v1\/listings\/([^/]+)$/, pathname));
    if (listing) return json(current(listing));
    if (pathname === '/v1/checkout-intents/recent') return reply(checkout.recent(searchParams.get('digest') ?? ''));
    if (pathname === '/v1/checkout-intents') return reply(checkout.list());
    const intentId = id(/^\/v1\/checkout-intents\/([^/]+)$/, pathname);
    if (intentId) return reply(checkout.intent(intentId));
    if (pathname === '/v1/orders') return reply(checkout.listOrders());
    if (pathname === '/v1/maker/orders') return reply(checkout.makerQueue(who.makerId));
    if (pathname === '/v1/maker/statement') return reply(checkout.statement(who.makerId));
    const actionId = id(/^\/v1\/orders\/([^/]+)\/payment-action$/, pathname);
    if (actionId) return reply(checkout.paymentAction(actionId));
    const codeId = id(/^\/v1\/orders\/([^/]+)\/handoff-code$/, pathname);
    if (codeId) return reply(checkout.handoffCode(codeId));
    const orderId = id(/^\/v1\/orders\/([^/]+)$/, pathname);
    if (orderId) return reply(checkout.order(orderId, who.role, who.makerId));
  }
  if (init?.method === 'POST' && typeof init.body === 'string') {
    const body = JSON.parse(init.body);
    if (pathname === '/v1/dev/sessions' && personas.personas.some((persona) => persona.id === body.personId)) {
      return json({ personId: body.personId, token: `fixture-session-${body.personId}` }, 201);
    }
    if (pathname === '/v1/checkout/preview') return reply(checkout.preview(body));
    if (pathname === '/v1/checkouts') return reply(checkout.checkout(body));
    const routes: [RegExp, (orderId: string) => { status: number; body: object }][] = [
      [/^\/v1\/orders\/([^/]+)\/cancel$/, (orderId) => checkout.cancel(orderId, body.expectedVersion)],
      [/^\/v1\/orders\/([^/]+)\/accept$/, (orderId) => checkout.accept(orderId, body.expectedVersion, who.makerId)],
      [/^\/v1\/orders\/([^/]+)\/decline$/, (orderId) => checkout.decline(orderId, body.expectedVersion, who.makerId)],
      [/^\/v1\/orders\/([^/]+)\/payment-retry$/, (orderId) => checkout.retryPayment(orderId, body.paymentMethodRef)],
      [/^\/v1\/orders\/([^/]+)\/payment-action\/complete$/, (orderId) => checkout.completePaymentAction(orderId)],
      [/^\/v1\/dev\/orders\/([^/]+)\/payment-action\/approve$/, (orderId) => checkout.approvePaymentAction(orderId, body.outcome)],
      [/^\/v1\/orders\/([^/]+)\/handoffs\/code$/, (orderId) => checkout.submitCode(orderId, String(body.code), who.makerId)],
      [/^\/v1\/orders\/([^/]+)\/handoffs\/confirm$/, (orderId) => checkout.confirmHandoff(orderId, who.role, who.makerId)],
      [/^\/v1\/orders\/([^/]+)\/maker-cancel$/, (orderId) => checkout.makerCancel(orderId, body.expectedVersion, body.disposition, who.makerId)],
    ];
    for (const [pattern, handle] of routes) {
      const orderId = id(pattern, pathname);
      if (orderId) return reply(handle(orderId));
    }
  }
  return json({ error: { code: 'internal_error' } }, 404);
};
