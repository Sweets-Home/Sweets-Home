import type { Health, Market, Personas } from '@sah/contracts';
import { PILOT_MARKET_ID } from './config';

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

function json(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Keeps the shell on the shared response parsers without reaching any service. */
export const fixtureFetch: typeof fetch = async (input, init) => {
  const { pathname } = new URL(String(input));
  if (init?.method === 'GET') {
    if (pathname === '/health') return json(health);
    if (pathname === `/v1/markets/${PILOT_MARKET_ID}`) return json(market);
    if (pathname === '/v1/dev/personas') return json(personas);
  }
  if (init?.method === 'POST' && pathname === '/v1/dev/sessions' && typeof init.body === 'string') {
    const personId: unknown = JSON.parse(init.body).personId;
    if (personas.personas.some((persona) => persona.id === personId)) {
      return json({ personId, token: `fixture-session-${personId}` }, 201);
    }
  }
  return json({ error: { code: 'internal_error' } }, 404);
};
