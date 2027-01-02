import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { drainJobs } from '../../src/platform/jobs';
import { queueSubscriptionSweep } from '../../src/platform/subscriptions';
import { api, createSandbox, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { enableIsolatedSubscriptions, seedSubscriptionWorld, steppedClock } from '../../src/sandbox/subscriptions';
import { createWorkerDeps } from '../../src/worker-deps';
import { resetDb, testPool } from '../helpers/db';

const { makerA, founderA, founderB } = SANDBOX_IDS.people;
const start = '2027-01-05T15:00:00.000Z';
const root = '/v1/maker/subscription';

describe('P06-19B5 · the isolated sandbox hook', () => {
  let sb: Sandbox;
  const rows = async (sql: string) => (await sb.deps.pool.query(sql)).rows;
  const plan = () => api(sb, makerA, 'GET', root);
  beforeEach(async () => {
    const pool = await testPool();
    await resetDb(pool);
    await withTx(pool, seedSubscriptionWorld);
    sb = await createSandbox({ pool, clock: steppedClock(start) as never });
  });
  afterEach(async () => { await sb.app.close(); });

  async function join() {
    const offer = { marketId: SANDBOX_IDS.markets.pilot, makerId: null, offerRef: randomUUID(), reason: 'synthetic' };
    const at = { opensAt: '2027-01-01T05:00:00Z', endsAt: '2027-01-31T05:00:00Z' };
    const terms = { ...at, qualifiesFrom: at.opensAt, qualifiesUntil: at.endsAt, currency: 'USD', regularMinor: 2999,
      kind: 'paid', introMinor: 1999, introMonths: 3 };
    for (const action of ['draft', 'approve', 'publish']) {
      await withTx(sb.deps.pool, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, sb.deps.clock, randomUUID(),
        { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
    }
    const { body } = await api(sb, makerA, 'POST', `${root}/quotes`, { locale: 'en' });
    return api(sb, makerA, 'POST', `${root}/enrollments`, { quoteId: body.quote.quoteId, expectedVersion: 1,
      agreementVersion: body.agreementVersion, accepted: true, route: 'website' });
  }

  it('stays off after an ordinary start, and turns on only through the hook', async () => {
    const ordinary = await createWorkerDeps(sb.deps.config, sb.deps.clock);
    try { expect(ordinary.subscriptionWorker).toBeUndefined(); } finally { await ordinary.pool.end(); }
    expect(await plan()).toMatchObject({ status: 200, body: { outcome: 'disabled' } });
    await enableIsolatedSubscriptions(sb.deps);
    expect(await plan()).toMatchObject({ status: 200, body: { plan: 'basic', actions: ['quote'] } });
  });

  it.each(['a restored server', 'a fenced provider', 'a Stripe configuration', 'a database it does not own'])('refuses %s and leaves it off', async mode => {
    const token = process.env.TEST_OWNER_TOKEN;
    const deps = { ...sb.deps };
    if (mode === 'a restored server') deps.config = { ...deps.config, RESTORE_FENCE: '1' };
    if (mode === 'a fenced provider') deps.payments = new FencedPaymentProvider();
    if (mode === 'a Stripe configuration') deps.config = { ...deps.config, PAYMENT_PROVIDER: 'stripe' };
    if (mode === 'a database it does not own') process.env.TEST_OWNER_TOKEN = 'someone-else';
    try { await expect(enableIsolatedSubscriptions(deps)).rejects.toThrow(/fenced|refusing/); } finally { process.env.TEST_OWNER_TOKEN = token; }
    expect(deps.subscriptionWorker).toBeUndefined();
  });

  it('shares one queue with an ordinary worker that leaves plan jobs alone, then finishes them itself', async () => {
    const world = await enableIsolatedSubscriptions(sb.deps);
    expect(await join()).toMatchObject({ status: 201, body: { receipt: { status: 'settled' } } });
    await queueSubscriptionSweep(sb.deps, randomUUID(), 25);
    const waiting = () => rows("SELECT id,status,attempts FROM jobs WHERE kind LIKE 'subscription.%' ORDER BY id");
    const queued = await waiting();
    expect(queued.length).toBeGreaterThan(0);
    const ordinary = await createWorkerDeps(sb.deps.config, sb.deps.clock);
    try { await drainJobs(ordinary, jobHandlers, { maxRounds: 20 }); } finally { await ordinary.pool.end(); }
    expect(await waiting()).toEqual(queued);
    await world.work();
    const notices = await rows("SELECT kind,channel,delivered_at IS NOT NULL AS delivered FROM notifications WHERE kind LIKE 'subscription.%' ORDER BY kind");
    expect(notices).toEqual(['activation', 'next_amount', 'payment'].map(k => ({ kind: `subscription.${k}`, channel: 'in_app', delivered: true })));
    expect((await plan()).body.benefits).toEqual(['premium_volume', 'premium_referral']);
  });

  it('records no investigation for an exception that has no evidence', async () => {
    await enableIsolatedSubscriptions(sb.deps);
    const { body: { invoice } } = await join();
    const staff = `/v1/ops/markets/${SANDBOX_IDS.markets.pilot}/makers/${CATALOG_IDS.makers.a}/subscription`;
    expect(await api(sb, founderA, 'POST', `${staff}/investigations`, { invoiceId: invoice.invoiceId, evidenceId: randomUUID(),
      reason: 'duplicate_success', expectedVersion: 1, explanation: 'checking_consent' })).toMatchObject({ status: 404 });
    expect(await rows("SELECT FROM audit_events WHERE action='subscription.investigated'")).toHaveLength(0);
  });

  it('keeps the record when turned off or restored, and continues from it', async () => {
    const world = await enableIsolatedSubscriptions(sb.deps);
    const { body: { invoice } } = await join();
    await world.work();
    const facts = () => rows('SELECT id FROM journals UNION ALL SELECT id FROM notifications UNION ALL SELECT id FROM subscription_events ORDER BY id');
    const before = await facts();
    world.disable();
    expect(await plan()).toMatchObject({ body: { outcome: 'disabled' } });
    await expect(world.work()).rejects.toThrow('fenced');
    world.enable();
    const { config } = sb.deps;
    sb.deps.config = { ...config, RESTORE_FENCE: '1' };
    expect(await plan()).toMatchObject({ body: { outcome: 'disabled' } });
    await expect(world.work()).rejects.toThrow('fenced');
    sb.deps.config = config;
    expect(await facts()).toEqual(before);
    expect((await plan()).body.invoice.invoiceId).toBe(invoice.invoiceId);
  });
});
