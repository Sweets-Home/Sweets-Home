import { randomUUID } from 'node:crypto';
import { Discovery, Health, Market, Me, Personas, PublicListing, Session } from '@sah/contracts';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { withTx } from '../src/db/pool';
import { reserveStock } from '../src/modules/inventory/stock';
import { api } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, STOCK_IDS } from '../src/sandbox/seed';
import { buildServer } from '../src/server';
import { freshSandbox, freshWorld } from './helpers/sandbox';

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

  it('O2/O3: parses public listing and discovery with current availability and allergens', async () => {
    const { sb, ids: { markets, people } } = await freshWorld();
    const listingId = CATALOG_IDS.listings.brownies;
    const listingUrl = `/v1/listings/${listingId}`;
    const pilotUrl = `/v1/discovery?marketId=${markets.pilot}`;
    try {
      const initial = await sb.app.inject({ method: 'GET', url: listingUrl });
      expect(initial.statusCode).toBe(200);
      const published = PublicListing.parse(initial.json());
      expect(published).toMatchObject({
        listingId, versionId: CATALOG_IDS.versions.brownies, title: 'Brownie tray', available: 1,
        currency: 'USD', allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'],
        maker: { id: CATALOG_IDS.makers.a, publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
      });

      const draft = await api(sb, people.makerA, 'PUT', listingUrl, {
        title: 'Unpublished brownie draft', allergensDeclared: ['wheat', 'milk', 'egg', 'soy'],
      });
      expect(draft.status).toBe(200);
      expect(draft.body).toMatchObject({ listingId, version: 2 });

      const sellerOrderId = randomUUID();
      await withTx(sb.deps.pool, (tx) => reserveStock(tx, {
        sellerOrderId, items: [{ stockItemId: STOCK_IDS.brownies, quantity: 1 }], now: sb.clock.now(),
      }));

      const detail = await sb.app.inject({ method: 'GET', url: listingUrl });
      expect(detail.statusCode).toBe(200);
      const rawDetail = detail.json();
      const listing = PublicListing.parse(rawDetail);
      expect(listing).toEqual({ ...published, available: 0 });
      expect(rawDetail).toEqual(listing);

      const pilot = await sb.app.inject({ method: 'GET', url: pilotUrl });
      expect(pilot.statusCode).toBe(200);
      const rawDiscovery = pilot.json();
      const discovery = Discovery.parse(rawDiscovery);
      expect(discovery.market).toMatchObject({ id: markets.pilot, currency: 'USD', checkoutEnabled: true });
      expect(discovery.listings.find((entry) => entry.listingId === listingId)).toEqual(listing);
      expect(discovery.listings).toContainEqual(expect.objectContaining({ listingId: CATALOG_IDS.listings.maamoul, available: 5 }));
      expect(rawDiscovery).toEqual(discovery);
      for (const response of [detail, pilot]) {
        expect(response.body).not.toContain(PRIVATE_PICKUP_MARKER);
        expect(response.body).not.toContain(sellerOrderId);
      }

      const london = await sb.app.inject({ method: 'GET', url: `/v1/discovery?marketId=${markets.london}` });
      expect(london.statusCode).toBe(200);
      expect(Discovery.parse(london.json())).toMatchObject({
        market: { id: markets.london, currency: 'GBP', checkoutEnabled: false }, listings: [],
      });
    } finally {
      await sb.app.close();
    }
  });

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
