import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FencedPaymentProvider } from '../src/ops/fenced-provider';
import { systemClock } from '../src/platform/clock';
import { accept, api, checkoutOne, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { buildServer } from '../src/server';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const item = { makerId: CATALOG_IDS.makers.a, listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 };
const clock = '/v1/dev/clock';
const advance = clock + '/advance';
const drainRoute = '/v1/dev/jobs/drain';

describe('fake sandbox controls', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); await setupPayment(sb, P.buyer1); });
  afterEach(async () => { await sb?.app.close(); });

  it('exposes global controls only to the current platform operator and advances the worker clock', async () => {
    expect((await api(sb, null, 'GET', clock)).status).toBe(401);
    expect((await api(sb, P.buyer1, 'POST', advance, { ms: 300_000 })).status).toBe(403);
    await sb.deps.pool.query("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'OPS', $2, $3)",
      [P.support, SANDBOX_IDS.markets.pilot, sb.clock.now()]);
    expect((await api(sb, P.support, 'POST', drainRoute)).status).toBe(403);
    const before = await api(sb, P.founderA, 'GET', clock);
    expect(before.body).toEqual({ now: sb.clock.now().toISOString() });
    const order = (await checkoutOne(sb, P.buyer1, item)).body.orders[0].sellerOrderId;
    expect((await api(sb, P.founderA, 'POST', advance, { ms: 300_000 })).body).toEqual({
      now: new Date(Date.parse(before.body.now) + 300_000).toISOString(),
    });
    expect((await api(sb, P.founderA, 'POST', drainRoute)).body.processed).toBeGreaterThan(0);
    expect((await getOrderAs(sb, P.makerA, order)).body.status).toBe('maker_pending');
  });

  it('keeps the fake bank action private and completes only through F4 reconciliation', async () => {
    sb.fake.scriptCharges('requires_action');
    const order = (await checkoutOne(sb, P.buyer1, item)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, order)).status).toBe(202);
    await drain(sb);
    const path = `/v1/dev/orders/${order}/payment-action/approve`;
    expect((await api(sb, P.buyer2, 'POST', path, { outcome: 'succeeded' })).status).toBe(404);
    const simulated = await api(sb, P.buyer1, 'POST', path, { outcome: 'succeeded' });
    expect(simulated).toMatchObject({ status: 200, body: { outcome: 'succeeded' } });
    expect(simulated.body).toEqual({ outcome: 'succeeded' });
    expect((await getOrderAs(sb, P.buyer1, order)).body.paymentStatus).toBe('action_required');
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${order}/payment-action/complete`, {})).status).toBe(202);
    await drain(sb);
    expect((await getOrderAs(sb, P.buyer1, order)).body.status).toBe('confirmed');
    expect(sb.fake.chargeCount()).toBe(1);
  });

  it('does not simulate a bank action at its exact deadline', async () => {
    sb.fake.scriptCharges('requires_action');
    const order = (await checkoutOne(sb, P.buyer1, item)).body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    await accept(sb, P.makerA, order);
    await drain(sb);
    sb.clock.set((await getOrderAs(sb, P.buyer1, order)).body.deadlines.retryDeadlineAt);
    expect((await api(sb, P.buyer1, 'POST', `/v1/dev/orders/${order}/payment-action/approve`, { outcome: 'succeeded' })).status).toBe(409);
  });

  it('does not register controls with a fixed clock, Stripe mode, or a restore fence', async () => {
    const base = sb.deps;
    for (const deps of [
      { ...base, clock: systemClock },
      { ...base, config: { ...base.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...base, config: { ...base.config, RESTORE_FENCE: '1' as const }, payments: new FencedPaymentProvider() },
    ]) {
      const app = await buildServer(deps);
      try {
        expect((await app.inject({ method: 'GET', url: clock })).statusCode).toBe(404);
        expect((await app.inject({ method: 'POST', url: drainRoute })).statusCode).toBe(404);
      } finally { await app.close(); }
    }
  });
});
