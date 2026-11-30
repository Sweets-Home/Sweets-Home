import { Health, Market, Me, Personas, Session } from '@sah/contracts';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { buildServer } from '../src/server';
import { freshSandbox } from './helpers/sandbox';

describe('API responses match the shared client contracts', () => {
  it('serves the documented health response from the real API', async () => {
    const app = await buildServer({ config: loadConfig() });
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      expect(response.statusCode).toBe(200);
      expect(Health.parse(response.json())).toEqual({ status: 'ok', build: 'local', environment: 'test' });
    } finally {
      await app.close();
    }
  });

  it('L3: parses market, persona, sandbox session and signed-in identity responses', async () => {
    const { sb, ids: { markets, people } } = await freshSandbox();
    try {
      for (const market of [
        { id: markets.pilot, code: 'US-MD-PILOT', currency: 'USD', timezone: 'America/New_York', checkoutEnabled: true },
        { id: markets.london, code: 'GB-LDN-SANDBOX', currency: 'GBP', timezone: 'Europe/London', checkoutEnabled: false },
      ]) {
        const response = await sb.app.inject({ method: 'GET', url: `/v1/markets/${market.id}` });
        expect(response.statusCode).toBe(200);
        expect(Market.parse(response.json())).toMatchObject({ ...market, currencyExponent: 2, languages: ['en', 'ar'] });
      }

      const listed = await sb.app.inject({ method: 'GET', url: '/v1/dev/personas' });
      expect(listed.statusCode).toBe(200);
      const { personas } = Personas.parse(listed.json());
      expect(personas.map(({ id }) => id).sort()).toEqual(Object.values(people).sort());

      for (const { personId, displayName, preferredLanguage, grants } of [
        {
          personId: people.support, displayName: 'Support Agent (sandbox)', preferredLanguage: 'en',
          grants: [{ role: 'SUP', marketId: markets.pilot, expiresAt: null }],
        },
        { personId: people.buyer2, displayName: 'Buyer Two (sandbox)', preferredLanguage: 'ar', grants: [] },
      ]) {
        expect(personas).toContainEqual({ id: personId, displayName, preferredLanguage });
        const signedIn = await sb.app.inject({ method: 'POST', url: '/v1/dev/sessions', payload: { personId } });
        expect(signedIn.statusCode).toBe(200);
        expect(signedIn.headers['cache-control']).toBe('no-store');
        const session = Session.parse(signedIn.json());
        expect(session.personId).toBe(personId);

        const me = await sb.app.inject({
          method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${session.token}` },
        });
        expect(me.statusCode).toBe(200);
        expect(me.headers['cache-control']).toBe('no-store');
        expect(Me.parse(me.json())).toEqual({ personId, displayName, preferredLanguage, grants });
      }

      for (const headers of [{}, { authorization: 'Bearer not-a-token' }]) {
        const rejected = await sb.app.inject({ method: 'GET', url: '/v1/me', headers });
        expect(rejected.statusCode).toBe(401);
        expect(rejected.json()).toEqual({ error: { code: 'unauthenticated', messageKey: 'errors.unauthenticated' } });
      }
    } finally {
      await sb.app.close();
    }
  });
  it.todo('O2/O3: parse public listing and discovery with current availability and allergens');
  it.todo('O4: parse payment setup, preview, processing lookup, complete and rejected responses, and recent intent history');
  it.todo('O4: recover a checkout after its reply is lost with two trays in stock, proving exactly one order and one reservation');
  it.todo('O4: use two independent previews of the same cart, proving equivalent terms replay and a different card reports intent_body_changed');
  it.todo('O4: submit simultaneously from independent stores, proving claimedBy, purchase_in_progress and an explicit repeatOf');
  it.todo('O4/F3/F7: parse per-maker recovery and the actual successful charge, including after a fresh history lookup');
  it.todo('O5/F3: parse order details, maker queue and accept response with serverNow, then confirm the successful order');
  it.todo('O6: parse pickup handoff responses across the completed journey');
  it.todo('F2: parse maker statement');
  it.todo('F4: parse payment retry and bank-action responses');
  it.todo('F6/F7: parse operations review, order timeline, money trail and reconciliation');
  it.todo('L6: parse sandbox clock and job-drain responses');
});
