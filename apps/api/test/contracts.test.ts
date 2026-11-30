import { Health } from '@sah/contracts';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { buildServer } from '../src/server';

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

  it.todo('L3: parse market, persona, sandbox session and signed-in identity responses');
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
