import { randomUUID } from 'node:crypto';
import { createApiClient, type Subscriptions as S } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import {
  materializeRenewal, paySubscriptionWebsite, previewSubscriptionFunding, reconcileSubscriptionWebsite, runSubscriptionGrace,
} from '../../src/modules/payments/subscriptions';
import { drainJobs } from '../../src/platform/jobs';
import { queueSubscriptionSweep } from '../../src/platform/subscriptions';
import { api, tokenFor, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshSandbox } from '../helpers/sandbox';
import { makerId, policy, seed } from './benefits/world';
import { enroll, releaseEarnings, seedSecondMaker } from './workers/world';

const { makerA, makerB, buyer1 } = SANDBOX_IDS.people;
const { pilot: marketId, london } = SANDBOX_IDS.markets;
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';
const root = '/v1/maker/subscription';
const owner = { actorId: makerA, makerId, marketId, currency: 'USD' } as const;

describe('P06-19B2 · maker subscription reads', () => {
  let sb: Sandbox;
  let gateway: FakeSubscriptionGateway;
  const pool = () => sb.deps.pool;

  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: jan }));
    await withTx(pool(), async tx => { await seed(tx); await seedSecondMaker(tx); });
    gateway = new FakeSubscriptionGateway(sb.clock);
    sb.deps.subscriptionWorker = { version: 'sandbox-v1', policy, gateway };
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  async function client(person: string = makerA) {
    const token = await tokenFor(sb, person);
    return createApiClient({ baseUrl: 'https://maker.test', getToken: () => token, fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const response = await sb.app.inject({ method: 'GET', url: new URL(request.url).pathname, headers: Object.fromEntries(request.headers) });
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).not.toMatch(/fake:|acct_|requestRef|evidenceRef|journalId|providerRef/);
      return new Response(response.body, { status: response.statusCode });
    } }).subscriptions;
  }

  /** One snapshot three ways. All must agree, and every offered action must be one the server accepts. */
  async function look(): Promise<S.Statement> {
    const maker = await client();
    const summary = await maker.get(owner);
    const statement = await maker.statement(owner);
    for (const [key, value] of Object.entries(summary)) expect(statement[key as keyof S.Statement], key).toEqual(value);
    if (summary.invoice && summary.agreement) {
      const { invoice, agreement: { agreementId } } = summary;
      expect((await maker.invoice(owner, invoice.invoiceId)).invoice).toEqual(invoice);
      for (const choice of [{ action: 'future', agreementId, route: 'website' }, { action: 'revoke', agreementId },
        { action: 'cancel', agreementId }, { action: 'invoice', agreementId, invoiceId: invoice.invoiceId, route: 'website' }] as const) {
        if (!summary.actions.includes(choice.action)) continue;
        const preview = await withTx(pool(), tx => previewSubscriptionFunding(tx, makerA, sb.clock, policy, choice));
        expect(preview.expectedVersion).toBe(summary.version);
      }
    }
    return statement;
  }
  async function renew(route?: 'earnings' | 'website') {
    const first = await enroll(sb, gateway);
    if (route) await first.choose(route);
    sb.clock.set(feb);
    const issue = async () => {
      const bill = await withTx(pool(), tx => materializeRenewal(tx, first.agreementId, new Date(feb), sb.clock, policy));
      if (bill.status !== 'issued') throw Error(bill.status);
      return bill.invoiceId;
    };
    return { first, issue };
  }
  const pay = (invoiceId: string, consentId: string) =>
    paySubscriptionWebsite(pool(), makerA, sb.clock, policy, randomUUID(), { invoiceId, consentId }, gateway);
  async function work() {
    const worker = { ...sb.deps, subscriptionWorker: sb.deps.subscriptionWorker! };
    await queueSubscriptionSweep(worker, randomUUID(), 25);
    await drainJobs(worker, jobHandlers, { maxRounds: 60 });
  }

  it('shows a maker without a plan as Basic, with only a quote to ask for', async () => {
    expect(await look()).toMatchObject({ owner, asOf: jan, version: 1, plan: 'basic', benefits: [], period: null,
      agreement: null, invoice: null, renewal: null, actions: ['quote'], invoices: [], agreements: [] });
    expect((await (await client()).notices(owner)).notices).toEqual([]);
  });

  it('claims Premium rates only once the worker has recorded them', async () => {
    const first = await enroll(sb, gateway);
    const bought = await look();
    expect(bought).toMatchObject({ plan: 'premium', period: { kind: 'paid', startsAt: jan, endsAt: feb }, benefits: [],
      renewal: null, actions: ['future'], invoice: { invoiceId: first.invoiceId, status: 'paid', dueMinor: 1999 } });
    sb.clock.advance(1000);
    await work();
    expect((await look()).benefits).toEqual(['premium_volume', 'premium_referral']);
    const { notices } = await (await client()).notices(owner);
    expect(notices.map(n => n.detail.kind).sort()).toEqual(['subscription.activation', 'subscription.next_amount', 'subscription.payment']);
  });

  it('offers to stop only after the maker has chosen to continue', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('earnings');
    const chosen = await look();
    expect(chosen).toMatchObject({ version: 2, actions: ['future', 'revoke', 'cancel'],
      renewal: { route: 'earnings', dueAt: feb, amountMinor: 1999, pendingReconciliation: false } });
    await first.choose('cancel');
    expect(await look()).toMatchObject({ version: 3, plan: 'premium', renewal: null, actions: ['future'], period: { endsAt: feb } });
  });

  it('keeps delayed issuance, partly funded grace and an expired month apart', async () => {
    const { issue } = await renew('earnings');
    expect(await look()).toMatchObject({ plan: 'basic', period: null, invoice: { status: 'paid' },
      awaitingInvoice: { dueAt: feb, amountMinor: 1999, route: 'earnings', canStillSettle: 'earnings', deadlineAt: deadline } });
    const id = await issue();
    const grace = await look();
    expect(grace).toMatchObject({ plan: 'premium', awaitingInvoice: null, period: { kind: 'grace', endsAt: deadline },
      invoice: { invoiceId: id, status: 'grace', month: 1, currentRoute: 'earnings', eligibleMinor: 0, shortfallMinor: 1999 },
      actions: ['future', 'invoice', 'revoke', 'cancel'] });
    expect(grace.invoices.map(i => i.status)).toEqual(['grace', 'paid']);
    expect(grace.agreements).toHaveLength(1);
    sb.clock.set(deadline);
    expect(await look()).toMatchObject({ plan: 'basic', period: null, actions: ['quote'], invoice: { status: 'expired', actions: [] } });
    await withTx(pool(), tx => runSubscriptionGrace(tx, id, sb.clock, policy, sb.fake.account));
    expect(await look()).toMatchObject({ plan: 'basic', actions: ['quote'] });
  });

  it('follows one website payment from consent through an unanswered charge to paid', async () => {
    const { first, issue } = await renew('website');
    const id = await issue();
    const { consentId } = await first.choose('website', id);
    expect((await look()).invoice).toMatchObject({ actions: ['choose-invoice', 'web-payment'], websiteConsent: { consentId } });
    const charge = gateway.charge.bind(gateway);
    vi.spyOn(gateway, 'charge').mockImplementationOnce(async r => { await charge(r); throw Error('lost'); });
    const { attemptId } = await pay(id, consentId);
    const pending = await look();
    expect(pending).toMatchObject({ plan: 'premium', invoice: { status: 'pending', actions: [] },
      renewal: { pendingReconciliation: true }, actions: ['revoke', 'cancel'] });
    sb.clock.advance(1000);
    await first.choose('cancel');
    expect(await look()).toMatchObject({ plan: 'basic', period: null, renewal: null, benefits: [], actions: [], invoice: { status: 'pending' } });
    await reconcileSubscriptionWebsite(pool(), attemptId, sb.clock, gateway);
    expect(await look()).toMatchObject({ plan: 'premium', period: { kind: 'paid' }, invoice: { status: 'paid', websiteMinor: 1999 } });
  });

  it('lets a disputed payment only be stopped', async () => {
    const { first, issue } = await renew('website');
    const id = await issue();
    const { consentId } = await first.choose('website', id);
    const evidence = (outcome: string) => async (r: object & { startedAt: string }) =>
      ({ ...r, evidenceRef: `fake:${outcome}`, outcome, decidedAt: r.startedAt }) as never;
    vi.spyOn(gateway, 'charge').mockImplementationOnce(evidence('failed') as never);
    vi.spyOn(gateway, 'lookup').mockImplementationOnce(evidence('settled') as never);
    const { attemptId } = await pay(id, consentId);
    expect((await look()).actions).toContain('invoice');
    await reconcileSubscriptionWebsite(pool(), attemptId, sb.clock, gateway);
    expect(await look()).toMatchObject({ invoice: { review: true, actions: [], eligibleMinor: null }, actions: ['revoke', 'cancel'] });
  });

  it('shows a grant as scheduled, active and ended, never with a renewal', async () => {
    await enroll(sb, gateway, { grant: true });
    expect(await look()).toMatchObject({ plan: 'basic', version: 1, period: null, invoice: { status: 'scheduled' }, renewal: null, actions: [] });
    sb.clock.set(feb);
    expect(await look()).toMatchObject({ plan: 'premium', period: { kind: 'grant' }, renewal: null, actions: [] });
    sb.clock.set('2027-03-01T05:00:00.000Z');
    expect(await look()).toMatchObject({ plan: 'basic', period: null, actions: ['quote'], invoice: { status: 'expired' } });
  });

  it('reports earnings that can pay, without moving them', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('earnings');
    await releaseEarnings(sb);
    const before = (await pool().query('SELECT FROM journals')).rowCount;
    const { eligibleMinor } = await look();
    expect(eligibleMinor).toBeGreaterThan(1999);
    expect((await pool().query('SELECT FROM journals')).rowCount).toBe(before);
  });

  it('discloses nothing across makers, and nothing to a buyer', async () => {
    const mine = await enroll(sb, gateway);
    const theirs = await enroll(sb, gateway, { other: true });
    expect(JSON.stringify(await look())).not.toContain(theirs.invoiceId);
    for (const [person, id] of [[makerA, theirs.invoiceId], [makerB, mine.invoiceId], [makerA, 'not-an-id']]) {
      expect(await api(sb, person, 'GET', `${root}/invoices/${id}`)).toMatchObject({ status: 404 });
    }
    const other = { ...owner, actorId: makerB, makerId: CATALOG_IDS.makers.b } as const;
    expect((await (await client(makerB)).get(other)).invoice?.invoiceId).toBe(theirs.invoiceId);
    for (const path of ['', '/statement', '/notices', `/invoices/${mine.invoiceId}`]) {
      expect(await api(sb, buyer1, 'GET', root + path)).toMatchObject({ status: 404 });
      expect(await api(sb, null, 'GET', root + path)).toMatchObject({ status: 401 });
    }
  });

  it('withholds the whole plan as "reconcile" when one record cannot be verified', async () => {
    const first = await enroll(sb, gateway);
    await pool().query(`INSERT INTO subscription_agreements
      (id,offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at,recorded_at)
      SELECT gen_random_uuid(),offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at,recorded_at
      FROM subscription_agreements WHERE id=$1`, [first.agreementId]);
    for (const path of ['', '/statement', `/invoices/${first.invoiceId}`]) {
      expect(await api(sb, makerA, 'GET', root + path)).toMatchObject({ status: 200, body: { outcome: 'reconcile' } });
    }
    await expect((await client()).get(owner)).rejects.toMatchObject({ status: 409, code: 'subscription_reconcile' });
  });

  it.each(['off', 'restored', 'another currency'])('answers only "disabled" when %s', async mode => {
    const first = await enroll(sb, gateway);
    if (mode === 'off') sb.deps.subscriptionWorker = undefined;
    if (mode === 'restored') sb.deps.config = { ...sb.deps.config, RESTORE_FENCE: '1' };
    const person = mode === 'another currency' ? buyer1 : makerA;
    if (person === buyer1) {
      await pool().query(`INSERT INTO makers SELECT (jsonb_populate_record(m,
        jsonb_build_object('id',gen_random_uuid(),'person_id',$1::text,'market_id',$2::text))).* FROM makers m WHERE id=$3`, [buyer1, london, makerId]);
    }
    for (const path of ['', '/statement', '/notices', ...(person === makerA ? [`/invoices/${first.invoiceId}`] : [])]) {
      expect(await api(sb, person, 'GET', root + path), path).toMatchObject({ status: 200, body: { outcome: 'disabled' } });
    }
  });
});
