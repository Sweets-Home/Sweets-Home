import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { basketDigest } from '@sah/domain';
import { api, drain, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';
import { hashPassword, verifyPassword } from '../src/modules/identity/accounts';
import { validateDelivery } from '../src/modules/fulfillment/fulfillment';

describe('customer account password boundary', () => {
  it('salts hashes and rejects incorrect passwords and corrupt records', async () => {
    const first = await hashPassword('Synthetic-password-123');
    const second = await hashPassword('Synthetic-password-123');
    expect(first).not.toBe(second);
    expect(first).not.toContain('Synthetic-password');
    expect(await verifyPassword('Synthetic-password-123', first)).toBe(true);
    expect(await verifyPassword('wrong', first)).toBe(false);
    expect(await verifyPassword('Synthetic-password-123', 'broken')).toBe(false);
  });
});

describe('customer accounts and delivery on owned PostgreSQL 16', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });
  const credentials = { email: 'mobile.customer@example.test', password: 'Synthetic-password-123', displayName: 'Synthetic Customer' };
  const address = { line1: '1 Synthetic Street', city: 'Nottingham', region: 'MD', postalCode: '21236' };
  const C = CATALOG_IDS;
  const P = SANDBOX_IDS.people;
  const settings = () => ({ enabled: true, listingIds: [C.listings.brownies], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45 });
  async function account() {
    const response = await sb.app.inject({ method: 'POST', url: '/v1/auth/signup', payload: credentials });
    expect(response.statusCode).toBe(201);
    const session = response.json();
    const request = async (method: 'GET' | 'POST', url: string, payload?: object) => {
      const res = await sb.app.inject({ method, url, payload, headers: { authorization: `Bearer ${session.token}`, 'idempotency-key': randomUUID() } });
      return { status: res.statusCode, body: res.json() };
    };
    return { session, request };
  }
  const quoteBody = () => ({ marketId: SANDBOX_IDS.markets.pilot, sellers: [{ makerId: C.makers.a, fulfillment: { method: 'delivery', address }, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] }] });

  async function confirmedDelivery() {
    const result = await account();
    await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', settings());
    const setup = await result.request('POST', '/v1/payment-methods/setup', {});
    const card = await result.request('POST', '/v1/payment-methods/complete', { setupId: setup.body.setupId });
    const quote = await result.request('POST', '/v1/checkout/preview', quoteBody());
    expect(quote.body.offers).toHaveLength(1);
    const placed = await result.request('POST', '/v1/checkouts', { marketId: SANDBOX_IDS.markets.pilot, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.body.offers), paymentMethodRef: card.body.paymentMethodRef, offers: quote.body.offers.map((o: { offerId: string; digest: string }) => ({ offerId: o.offerId, digest: o.digest })) });
    expect(placed.status).toBe(201);
    const orderId = placed.body.orders[0].sellerOrderId;
    sb.clock.advance(5 * 60_000); await drain(sb);
    const maker = await api(sb, P.makerA, 'GET', `/v1/orders/${orderId}`);
    await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/accept`, { expectedVersion: maker.body.version }); await drain(sb);
    const order = (await result.request('GET', `/v1/orders/${orderId}`)).body;
    expect(order.status).toBe('confirmed');
    return { ...result, orderId, order };
  }

  it('cancels confirmed delivery before dispatch, returns delivery once, and preserves the retained product split', async () => {
    const { request, orderId, order } = await confirmedDelivery();
    expect((await request('POST', `/v1/orders/${orderId}/handoffs/confirm`, {})).status).toBe(409);
    const canceled = await request('POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: order.version });
    expect(canceled.status).toBe(200);
    expect(canceled.body.status).toBe('canceled');
    await request('POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: order.version });
    await drain(sb);
    const view = (await request('GET', `/v1/orders/${orderId}`)).body;
    expect(view.payment.refunds).toHaveLength(1);
    expect(view.payment.refunds[0]).toMatchObject({ amountMinor: 450, status: 'settled' });
    const payable = await sb.deps.pool.query('SELECT status,amount_minor FROM payables WHERE seller_order_id=$1', [orderId]);
    expect(payable.rows[0]).toEqual({ status: 'reversed', amount_minor: 2130 });
    const adjustments = await sb.deps.pool.query('SELECT amount_minor,reason FROM maker_adjustments WHERE seller_order_id=$1', [orderId]);
    expect(adjustments.rows).toEqual([{ amount_minor: 1680, reason: 'customer_late_cancel_retained' }]);
    const statement = await api(sb, P.makerA, 'GET', '/v1/maker/statement');
    expect(statement.body.totals.ledgerOwedToMakerMinor).toBe(1680);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: view.version })).status).toBe(409);
  });

  it('records an authorized actual departure once and retains delivery on later cancellation', async () => {
    const { request, orderId, order } = await confirmedDelivery();
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: order.version })).status).toBe(404);
    const dispatched = await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: order.version });
    expect(dispatched.status).toBe(200);
    expect(dispatched.body.dispatchedAt).toBe(sb.clock.now().toISOString());
    sb.clock.advance(60_000);
    const replay = await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: order.version });
    expect(replay.body.dispatchedAt).toBe(dispatched.body.dispatchedAt);
    const canceled = await request('POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: dispatched.body.version });
    expect(canceled.status).toBe(200); await drain(sb);
    const view = (await request('GET', `/v1/orders/${orderId}`)).body;
    expect(view.payment.refunds).toEqual([]);
    expect((await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body.totals.ledgerOwedToMakerMinor).toBe(2130);
  });

  it('serializes customer cancellation and maker dispatch without double refund or changing the departure record', async () => {
    const { request, orderId, order } = await confirmedDelivery();
    const results = await Promise.all([
      request('POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: order.version }),
      api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: order.version }),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    let view = (await request('GET', `/v1/orders/${orderId}`)).body;
    if (view.status === 'confirmed') {
      expect(view.dispatchedAt).toBeTruthy();
      expect((await request('POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: view.version })).status).toBe(200);
    }
    await drain(sb); view = (await request('GET', `/v1/orders/${orderId}`)).body;
    expect(view.status).toBe('canceled');
    expect(view.payment.refunds.reduce((n: number, r: { amountMinor: number }) => n + r.amountMinor, 0)).toBe(view.dispatchedAt ? 0 : 450);
  });

  it('creates a customer without grants; login works and logout revokes the actual session', async () => {
    const { session, request } = await account();
    expect((await request('GET', '/v1/me')).body.grants).toEqual([]);
    expect((await request('POST', '/v1/ops/grants', { personId: session.personId, role: 'OWN', marketId: null, expiresAt: null })).status).toBe(403);
    const stored = (await sb.deps.pool.query('SELECT token_hash FROM customer_sessions')).rows;
    expect(JSON.stringify(stored)).not.toContain(session.token);
    const logged = await sb.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: credentials.email.toUpperCase(), password: credentials.password } });
    expect(logged.statusCode).toBe(200);
    expect(logged.json().personId).toBe(session.personId);
    expect((await request('POST', '/v1/auth/logout')).status).toBe(200);
    expect((await request('GET', '/v1/me')).status).toBe(401);
    sb.clock.advance(8 * 3600_000);
    const expired = await sb.app.inject({ url: '/v1/me', headers: { authorization: `Bearer ${logged.json().token}` } });
    expect(expired.statusCode).toBe(401);
  });

  it('rejects duplicate normalized accounts, short passwords and client-supplied roles', async () => {
    await account();
    expect((await sb.app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { ...credentials, email: credentials.email.toUpperCase() } })).statusCode).toBe(409);
    expect((await sb.app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { ...credentials, password: 'short' } })).statusCode).toBe(422);
    expect((await sb.app.inject({ method: 'POST', url: '/v1/auth/signup', payload: { ...credentials, role: 'OWN' } })).statusCode).toBe(422);
  });

  it('rate limits bad credentials across repeated requests', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await sb.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: credentials.email, password: 'bad' } })).statusCode).toBe(401);
    }
    expect((await sb.app.inject({ method: 'POST', url: '/v1/auth/login', payload: { email: credentials.email, password: 'bad' } })).statusCode).toBe(429);
  });

  it('prices authorized delivery, snapshots the address and fee, then confirms a test payment after maker acceptance', async () => {
    const { session, request } = await account();
    expect((await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', settings())).status).toBe(200);
    const setup = await request('POST', '/v1/payment-methods/setup', {});
    const card = await request('POST', '/v1/payment-methods/complete', { setupId: setup.body.setupId });
    expect(card.status).toBe(200);
    const quote = await request('POST', '/v1/checkout/preview', quoteBody());
    expect(quote.body.unavailable).toEqual([]);
    const offer = quote.body.offers[0];
    expect(offer).toMatchObject({ deliveryMinor: 450, totalMinor: 2570, fulfillment: { address, feeMinor: 450, etaMinutes: 45 } });
    const body = { marketId: SANDBOX_IDS.markets.pilot, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.body.offers), paymentMethodRef: card.body.paymentMethodRef, offers: [{ offerId: offer.offerId, digest: offer.digest }] };
    const placed = await request('POST', '/v1/checkouts', body);
    expect(placed.status).toBe(201);
    const orderId = placed.body.orders[0].sellerOrderId;
    const view = await request('GET', `/v1/orders/${orderId}`);
    expect(view.body).toMatchObject({ method: 'delivery', fulfillment: { address }, totals: { deliveryMinor: 450, totalMinor: 2570 } });
    expect((await api(sb, P.buyer1, 'GET', `/v1/orders/${orderId}`)).status).toBe(404);
    sb.clock.advance(5 * 60_000); await drain(sb);
    const maker = await api(sb, P.makerA, 'GET', `/v1/orders/${orderId}`);
    expect(maker.body.fulfillment.address).toEqual(address);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/accept`, { expectedVersion: maker.body.version })).status).toBe(202);
    await drain(sb);
    expect((await request('GET', `/v1/orders/${orderId}`)).body).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    const ready = (await request('GET', `/v1/orders/${orderId}`)).body;
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: ready.version })).status).toBe(200);
    const code = await request('GET', `/v1/orders/${orderId}/handoff-code`);
    expect(code.status).toBe(200);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code: code.body.code })).status).toBe(200);
    expect((await request('GET', `/v1/orders/${orderId}`)).body.status).toBe('completed');
    expect((await sb.deps.pool.query('SELECT count(*)::int AS n FROM role_grants WHERE person_id=$1', [session.personId])).rows[0].n).toBe(0);
  });

  it('fails closed for unauthorized maker settings, out-of-market coverage, tampered fees and changed quotes', async () => {
    const { request } = await account();
    expect((await api(sb, P.buyer1, 'PUT', '/v1/maker/fulfillment', settings())).status).toBe(404);
    expect((await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', { ...settings(), postalCodes: ['99999'] })).status).toBe(422);
    await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', settings());
    const invalid = quoteBody();
    Object.assign(invalid.sellers[0].fulfillment, { feeMinor: 0 });
    expect((await request('POST', '/v1/checkout/preview', invalid)).status).toBe(422);
    const outside = quoteBody(); outside.sellers[0].fulfillment.address = { ...address, postalCode: '99999' };
    expect((await request('POST', '/v1/checkout/preview', outside)).body.unavailable[0].code).toBe('delivery_unavailable');
    const quote = await request('POST', '/v1/checkout/preview', quoteBody());
    await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', { ...settings(), feeMinor: 550 });
    const setup = await request('POST', '/v1/payment-methods/setup', {});
    const card = await request('POST', '/v1/payment-methods/complete', { setupId: setup.body.setupId });
    const placed = await request('POST', '/v1/checkouts', { marketId: SANDBOX_IDS.markets.pilot, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.body.offers), paymentMethodRef: card.body.paymentMethodRef, offers: quote.body.offers.map((offer: { offerId: string; digest: string }) => ({ offerId: offer.offerId, digest: offer.digest })) });
    expect(placed.status).toBe(409);
    expect(placed.body.error.code).toBe('checkout_rejected');
    expect(placed.body.error.orders).toEqual([]);
    expect(placed.body.error.rejected[0]).toMatchObject({ code: 'offer_changed', offer: { deliveryMinor: 550, totalMinor: 2670 } });
  });
});

describe('maker-authorized delivery', () => {
  const policy = { enabled: true, listingIds: [], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45, revision: 1 };
  it('takes fee and ETA only from maker policy', () => {
    expect(validateDelivery(policy, { postalCode: '21236', line1: '1 Synthetic Street', city: 'Test', region: 'MD' }))
      .toMatchObject({ feeMinor: 450, etaMinutes: 45, revision: 1 });
  });
  it('rejects disabled and out-of-area delivery instead of silently choosing pickup', () => {
    const address = { postalCode: '99999', line1: '1 Synthetic Street', city: 'Test', region: 'MD' };
    expect(() => validateDelivery(policy, address)).toThrow();
    expect(() => validateDelivery({ ...policy, enabled: false }, { ...address, postalCode: '21236' })).toThrow();
  });
});
