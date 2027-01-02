import { randomUUID } from 'node:crypto';
import { createApiClient, type Subscriptions as S } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { reconcileSubscriptionWebsite } from '../../src/modules/payments/subscriptions';
import { FakeClock } from '../../src/platform/clock';
import { drainJobs } from '../../src/platform/jobs';
import { queueSubscriptionSweep } from '../../src/platform/subscriptions';
import { api, createSandbox, tokenFor, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedPeopleAndMarkets } from '../../src/sandbox/seed';
import { resetDb, testPool } from '../helpers/db';
import { makerId, policy, seed } from './benefits/world';
import { seedSecondMaker } from './workers/world';

const { makerA, founderA, founderB } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const jan = '2027-01-05T15:00:00.000Z';
const root = '/v1/maker/subscription';
const me = { actorId: makerA, makerId, marketId, currency: 'USD' } as const;
const key = () => ({ idempotencyKey: randomUUID() });
const ms = (iso: string) => Date.parse(iso);

/** Time passes between any two readings, as it does on a real server. */
class RunningClock extends FakeClock {
  override now() { this.advance(3); return super.now(); }
}

describe('P06-05B · the first month starts when the maker pays', () => {
  let sb: Sandbox;
  let gateway: FakeSubscriptionGateway;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const count = async (table: string) => (await rows(`SELECT FROM ${table}`)).length;

  async function start(at = jan) {
    const pool = await testPool();
    await resetDb(pool);
    await withTx(pool, seedPeopleAndMarkets);
    sb = await createSandbox({ pool, clock: new RunningClock(at) });
    await withTx(pool, async tx => { await seed(tx); await seedSecondMaker(tx); });
    gateway = new FakeSubscriptionGateway(sb.clock);
    sb.deps.subscriptionWorker = { version: 'sandbox-v1', policy, gateway };
    const offer = { marketId, makerId: null, offerRef: randomUUID(), reason: 'synthetic' };
    const window = { opensAt: '2026-12-01T05:00:00Z', endsAt: '2027-03-01T05:00:00Z' };
    const terms = { ...window, qualifiesFrom: window.opensAt, qualifiesUntil: window.endsAt, currency: 'USD', kind: 'paid',
      regularMinor: 2999, introMinor: 1999, introMonths: 3 };
    for (const action of ['draft', 'approve', 'publish']) {
      await withTx(pool, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, sb.clock, randomUUID(),
        { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
    }
  }
  beforeEach(() => start());
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  function client() {
    return createApiClient({ baseUrl: 'https://maker.test', getToken: () => 'refreshed-below', subscriptionRecovery: new Map(),
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        request.headers.set('authorization', `Bearer ${await tokenFor(sb, makerA)}`);
        const response = await sb.app.inject({ method: request.method as 'GET', url: new URL(request.url).pathname,
          payload: request.body ? await request.text() : undefined, headers: Object.fromEntries(request.headers) });
        return new Response(response.body, { status: response.statusCode });
      } }).subscriptions;
  }
  const accept = { accepted: true, route: 'website' } as const;
  const shown = () => client().quote(me, { locale: 'en' }, key());
  const command = (v: S.QuoteView) => ({ quoteId: v.quote.quoteId, expectedVersion: 1, agreementVersion: v.agreementVersion, ...accept });
  const post = (body: unknown, idempotencyKey: string = randomUUID()) =>
    api(sb, makerA, 'POST', `${root}/enrollments`, body, { idempotencyKey });
  async function work() {
    const worker = { ...sb.deps, subscriptionWorker: sb.deps.subscriptionWorker! };
    await queueSubscriptionSweep(worker, randomUUID(), 25);
    await drainJobs(worker, jobHandlers, { maxRounds: 60 });
  }

  it('gives a maker who reads for a minute and a half their whole month', async () => {
    const offer = await shown();
    sb.clock.advance(90_000);
    const before = +sb.clock.now();
    const joined = await client().enroll(me, offer, accept, key());
    const { invoice, agreement: { quote } } = joined;
    expect(joined.receipt.status).toBe('settled');
    expect(ms(invoice.startsAt)).toBeGreaterThan(before);
    expect(ms(invoice.startsAt) - ms(offer.quote.premium!.coverage.startsAt)).toBeGreaterThan(90_000);
    expect(ms(invoice.paidAt!)).toBeGreaterThan(ms(invoice.startsAt));
    expect(quote.quoteId).not.toBe(offer.quote.quoteId);
    expect(quote.premium!.schedule.map(b => [b.dueLocal.slice(0, 10), b.totalMinor]))
      .toEqual(offer.quote.premium!.schedule.map(b => [b.dueLocal.slice(0, 10), b.totalMinor]));
    const summary = await client().get(me);
    expect(summary).toMatchObject({ plan: 'premium', period: { startsAt: invoice.paidAt, endsAt: invoice.endsAt } });
    expect(await rows("SELECT after FROM audit_events WHERE action='subscription_quote.restarted' AND subject_id=$1", [offer.quote.quoteId]))
      .toEqual([{ after: { quoteId: quote.quoteId } }]);
  });

  it('carries the payment time through the worker, the next invoice and its payment', async () => {
    const offer = await shown();
    sb.clock.advance(45_000);
    const { invoice: first } = await client().enroll(me, offer, accept, key());
    await work();
    const maker = client();
    const choose = async (pick: (s: S.Summary) => S.Choice) => {
      const s = await maker.get(me);
      return maker.confirm(me, s, await maker.preview(me, s, pick(s), key()), { accepted: true }, key());
    };
    expect((await maker.get(me)).benefits).toEqual(['premium_volume', 'premium_referral']);
    await choose(s => ({ action: 'future', agreementId: s.agreement!.agreementId, route: 'website' }));
    sb.clock.set(first.endsAt);
    await work();
    const due = (await maker.get(me)).invoice!;
    expect(due).toMatchObject({ kind: 'renewal', status: 'grace', startsAt: first.endsAt, dueMinor: 1999 });
    await choose(s => ({ action: 'invoice', agreementId: s.agreement!.agreementId, invoiceId: due.invoiceId, route: 'website' }));
    const paid = await maker.payWebsite(me, await maker.invoice(me, due.invoiceId), key());
    expect(paid.invoice).toMatchObject({ status: 'paid', review: false });
    expect(await rows("SELECT FROM subscription_exceptions")).toHaveLength(0);
    const finance = await api(sb, founderA, 'GET', `/v1/ops/markets/${marketId}/makers/${CATALOG_IDS.makers.a}/subscription/invoices/${first.invoiceId}`);
    expect(finance.body).toMatchObject({ balanced: true, review: false, exceptions: [] });
  });

  it('asks again when midnight changes a date the maker was shown', async () => {
    await sb.app.close();
    await start('2027-01-06T04:59:00.000Z'); // 23:59 in Maryland
    const offer = await shown();
    sb.clock.advance(70_000);
    expect(await post(command(offer))).toMatchObject({ status: 409, body: { error: { code: 'refresh_subscription_quote' } } });
    expect([await count('subscription_agreements'), await count('subscription_attempts')]).toEqual([0, 0]);
    expect((await client().enroll(me, await shown(), accept, key())).receipt.status).toBe('settled');
  });

  it('takes one payment for one presentation, whatever the keys, and repeats the same receipt', async () => {
    const offer = await shown();
    const charge = vi.spyOn(gateway.enrollment, 'charge');
    const keys = [randomUUID(), randomUUID()];
    const replies = await Promise.all([post(command(offer), keys[0]), post(command(offer), keys[0]), post(command(offer), keys[1])]);
    // Either key may arrive first. Two sends of one key always share one answer, and only one key wins.
    expect(replies[1].status).toBe(replies[0].status);
    expect([replies[0].status, replies[2].status].sort()).toEqual([201, 409]);
    const won = replies[0].status === 201 ? 0 : 2;
    const first = replies[won];
    const call = keys[won ? 1 : 0];
    if (!won) expect(replies[1].body.agreement).toEqual(first.body.agreement);
    sb.clock.advance(policy.quote.ttlMs * 2);
    expect((await post(command(offer), call)).body.agreement).toEqual(first.body.agreement);
    expect(await post(command(offer))).toMatchObject({ status: 409 });
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await count('subscription_invoices')).toBe(1);
  });

  it('needs a new offer after a declined payment, not the old screen sent again', async () => {
    const offer = await shown();
    const charge = vi.spyOn(gateway.enrollment, 'charge').mockImplementationOnce(async r =>
      ({ ...r, outcome: 'failed', evidenceRef: 'fake:declined', decidedAt: r.startedAt }) as never);
    expect((await post(command(offer))).body.receipt.status).toBe('failed');
    expect(await post(command(offer))).toMatchObject({ status: 409, body: { error: { code: 'refresh_subscription_consent' } } });
    expect(charge).toHaveBeenCalledTimes(1);
    expect((await client().enroll(me, await shown(), accept, key())).invoice).toMatchObject({ status: 'paid', dueMinor: 1999 });
  });

  it('does not accept an offer that closed while the maker was reading', async () => {
    const offer = await shown();
    sb.clock.advance(policy.quote.ttlMs);
    expect(await post(command(offer))).toMatchObject({ status: 409 });
    expect(await count('subscription_agreements')).toBe(0);
  });

  it.each([[59_000, 'settled'], [60_001, 'reconcile']] as const)('confirmed %i ms after the start is %s, and is never charged again', async (wait, status) => {
    const offer = await shown();
    const charge = vi.spyOn(gateway.enrollment, 'charge').mockImplementationOnce(async r => {
      const from = (await rows('SELECT starts_at FROM subscription_invoices'))[0].starts_at as Date;
      sb.clock.set(new Date(+from + wait).toISOString());
      return { ...r, outcome: 'settled', evidenceRef: 'fake:slow', decidedAt: new Date(+from + wait).toISOString() } as never;
    });
    const call = randomUUID();
    expect((await post(command(offer), call)).body.receipt.status).toBe(status);
    expect((await post(command(offer), call)).body.receipt.status).toBe(status);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await count('subscription_periods')).toBe(status === 'settled' ? 1 : 0);
    expect(await count('subscription_exceptions')).toBe(status === 'settled' ? 0 : 1);
  });

  it('recovers a lost confirmation at the time the payment really happened', async () => {
    const offer = await shown();
    const real = gateway.enrollment.charge;
    let decidedAt = '';
    vi.spyOn(gateway.enrollment, 'charge').mockImplementationOnce(async r => {
      decidedAt = ((await real(r)) as { decidedAt: string }).decidedAt;
      sb.clock.advance(3_600_000);
      throw Error('lost');
    });
    const reply = await post(command(offer));
    expect(reply.body.receipt.status).toBe('reconcile');
    const [{ id }] = await rows('SELECT id FROM subscription_attempts');
    expect((await reconcileSubscriptionWebsite(sb.deps.pool, id, sb.clock, gateway)).status).toBe('settled');
    expect((await rows('SELECT decided_at FROM subscription_results'))[0].decided_at.toISOString()).toBe(decidedAt);
    expect(await rows("SELECT FROM journals WHERE kind='subscription_collection'")).toHaveLength(1);
  });
});
