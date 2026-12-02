import type { Health, Market, Personas, PublicListing } from '@sah/contracts';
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
const makerA = { id: 'sandbox-maker-a', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' };
const makerB = { id: 'sandbox-maker-b', publicName: 'Maker B Bakery (sandbox)', locality: 'Kingsville, MD' };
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

/** Keeps the shell on the shared response parsers without reaching any service. */
export const fixtureFetch: typeof fetch = async (input, init) => {
  const { pathname, searchParams } = new URL(String(input));
  if (init?.method === 'GET') {
    if (pathname === '/health') return json(health);
    if (pathname === `/v1/markets/${PILOT_MARKET_ID}`) return json(market);
    if (pathname === '/v1/dev/personas') return json(personas);
    if (pathname === '/v1/discovery' && searchParams.get('marketId') === PILOT_MARKET_ID) {
      const text = searchParams.get('q')?.trim().toLowerCase();
      return json({ market, listings: (text ? listings.filter((l) => l.title.toLowerCase().includes(text)) : listings).map(current) });
    }
    const listingId = /^\/v1\/listings\/([^/]+)$/.exec(pathname)?.[1];
    const listing = listings.find((l) => l.listingId === listingId);
    if (listing) return json(current(listing));
    if (pathname === '/v1/checkout-intents/recent') return reply(checkout.recent(searchParams.get('digest') ?? ''));
    if (pathname === '/v1/checkout-intents') return reply(checkout.list());
    const intentId = /^\/v1\/checkout-intents\/([^/]+)$/.exec(pathname)?.[1];
    if (intentId) return reply(checkout.intent(decodeURIComponent(intentId)));
    if (pathname === '/v1/orders') return reply(checkout.listOrders());
    const orderId = /^\/v1\/orders\/([^/]+)$/.exec(pathname)?.[1];
    if (orderId) return reply(checkout.order(decodeURIComponent(orderId)));
  }
  if (init?.method === 'POST' && typeof init.body === 'string') {
    const body = JSON.parse(init.body);
    if (pathname === '/v1/dev/sessions' && personas.personas.some((persona) => persona.id === body.personId)) {
      return json({ personId: body.personId, token: `fixture-session-${body.personId}` }, 201);
    }
    if (pathname === '/v1/checkout/preview') return reply(checkout.preview(body));
    if (pathname === '/v1/checkouts') return reply(checkout.checkout(body));
    const canceling = /^\/v1\/orders\/([^/]+)\/cancel$/.exec(pathname)?.[1];
    if (canceling) return reply(checkout.cancel(decodeURIComponent(canceling), body.expectedVersion));
  }
  return json({ error: { code: 'internal_error' } }, 404);
};
