import { randomUUID } from 'node:crypto';
import { createApiClient, type Subscriptions as S } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { reconcileSubscriptionWebsite } from '../../src/modules/payments/subscriptions';
import { drainJobs } from '../../src/platform/jobs';
import { queueSubscriptionSweep } from '../../src/platform/subscriptions';
import { api, tokenFor, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshSandbox } from '../helpers/sandbox';
import { makerId, policy, seed } from './benefits/world';
import { seedSecondMaker } from './workers/world';

const { makerA, makerB, founderA, founderB, buyer1 } = SANDBOX_IDS.people;
const { pilot: marketId } = SANDBOX_IDS.markets;
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const root = '/v1/maker/subscription';
const funding = '/v1/plan/renewal-preference';
const me = { actorId: makerA, makerId, marketId, currency: 'USD' } as const;
const them = { ...me, actorId: makerB, makerId: CATALOG_IDS.makers.b } as const;
const key = () => ({ idempotencyKey: randomUUID() });
const code = (status: number, value?: string) => expect.objectContaining({ status, ...(value && { code: value }) });

describe('P06-19B3 · maker subscription commands', () => {
  let sb: Sandbox;
  let gateway: FakeSubscriptionGateway;
  /** The reply that the network loses after the server has answered. */
  let lose: boolean;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const claims = async () => (await rows('SELECT FROM subscription_attempts')).length;
  const income = async () => (await rows("SELECT FROM journals WHERE kind='subscription_collection'")).length;

  beforeEach(async () => {
    lose = false;
    ({ sb } = await freshSandbox({ clockIso: jan }));
    await withTx(sb.deps.pool, async tx => { await seed(tx); await seedSecondMaker(tx); });
    gateway = new FakeSubscriptionGateway(sb.clock);
    sb.deps.subscriptionWorker = { version: 'sandbox-v1', policy, gateway };
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  async function client(person: string = makerA) {
    const token = await tokenFor(sb, person);
    return createApiClient({ baseUrl: 'https://maker.test', getToken: () => token, subscriptionRecovery: new Map(),
      fetchImpl: async (input, init) => {
        const request = new Request(input, init);
        // A session does not outlive the month between two renewals. Sign in again at the current time.
        request.headers.set('authorization', `Bearer ${await tokenFor(sb, person)}`);
        const response = await sb.app.inject({ method: request.method as 'GET', url: new URL(request.url).pathname,
          payload: request.body ? await request.text() : undefined, headers: Object.fromEntries(request.headers) });
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.body).not.toMatch(/fake:|acct_|requestRef|evidenceRef|journalId|providerRef/);
        if (lose) { lose = false; throw new TypeError('lost'); }
        return new Response(response.body, { status: response.statusCode });
      } }).subscriptions;
  }
  type Client = Awaited<ReturnType<typeof client>>;
  const post = (url: string, body: unknown, idempotencyKey: string = randomUUID(), person: string | null = makerA) =>
    api(sb, person, 'POST', url, body, { idempotencyKey });

  async function offer(options: { maker?: string; grant?: boolean } = {}) {
    const from = '2026-12-01T05:00:00Z', to = feb;
    const target = { marketId, makerId: options.maker ?? null, offerRef: randomUUID(), reason: 'synthetic' };
    const terms = { opensAt: from, endsAt: to, qualifiesFrom: from, qualifiesUntil: to, currency: 'USD', regularMinor: 2999,
      ...(options.grant ? { kind: 'grant', freeMonths: 1, grantStartsAt: to, grantEndsAt: '2027-03-01T05:00:00Z' }
        : { kind: 'paid', introMinor: 1999, introMonths: 3 }) };
    let offerId = '';
    for (const action of ['draft', 'approve', 'publish']) {
      const done = await withTx(sb.deps.pool, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, sb.clock,
        randomUUID(), { ...target, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
      offerId = (done.body as { offerId: string }).offerId;
    }
    return offerId;
  }
  const accept = (route: 'website' | 'grant' = 'website') => ({ accepted: true, route }) as const;
  async function join(maker: Client) {
    await offer();
    return maker.enroll(me, await maker.quote(me, { locale: 'en' }, key()), accept(), key());
  }
  async function choose(maker: Client, pick: (s: S.Summary) => S.Choice) {
    const summary = await maker.get(me);
    const preview = await maker.preview(me, summary, pick(summary), key());
    return maker.confirm(me, summary, preview, { accepted: true }, key());
  }
  const future = (route: 'website' | 'earnings') => (s: S.Summary): S.Choice =>
    ({ action: 'future', agreementId: s.agreement!.agreementId, route });
  const once = (s: S.Summary): S.Choice =>
    ({ action: 'invoice', agreementId: s.agreement!.agreementId, invoiceId: s.invoice!.invoiceId, route: 'website' });
  async function work() {
    const worker = { ...sb.deps, subscriptionWorker: sb.deps.subscriptionWorker! };
    await queueSubscriptionSweep(worker, randomUUID(), 25);
    await drainJobs(worker, jobHandlers, { maxRounds: 60 });
  }
  /** February's unpaid invoice with one unused website consent. */
  async function due(maker: Client) {
    await join(maker);
    await choose(maker, future('website'));
    await work();
    sb.clock.set(feb);
    await work();
    await choose(maker, once);
    const { invoice } = await maker.get(me);
    return maker.invoice(me, invoice!.invoiceId);
  }
  const bill = (v: S.Invoice) => ({ expectedVersion: v.invoice.version, consentId: v.invoice.websiteConsent!.consentId,
    consentVersion: v.invoice.websiteConsent!.version });

  it('takes one maker from a quote through a renewal paid on the website, then cancels', async () => {
    const maker = await client();
    const joined = await join(maker);
    expect(joined).toMatchObject({ receipt: { status: 'settled' }, invoice: { status: 'paid', dueMinor: 1999 } });
    expect((await choose(maker, future('website'))).receipt).toMatchObject({ version: 2, route: 'website', effectiveAt: feb });
    await work();
    sb.clock.set(feb);
    await work();
    await choose(maker, once);
    const open = await maker.invoice(me, (await maker.get(me)).invoice!.invoiceId);
    const paid = await maker.payWebsite(me, open, key());
    expect(paid).toMatchObject({ receipt: { status: 'settled' }, invoice: { status: 'paid', websiteMinor: 1999, earningsDeductedMinor: 0 } });
    expect(paid.originalAttempt).toBeUndefined();
    sb.clock.advance(1000);
    await work();
    await choose(maker, s => ({ action: 'cancel', agreementId: s.agreement!.agreementId }));
    expect(await maker.get(me)).toMatchObject({ plan: 'premium', renewal: null, period: { kind: 'paid' } });
    expect(await income()).toBe(2);
  });

  it('charges once when the enrollment reply is lost and the same command is repeated', async () => {
    const maker = await client();
    await offer();
    const quote = await maker.quote(me, { locale: 'ar' }, key());
    const call = key();
    lose = true;
    await expect(maker.enroll(me, quote, accept(), call)).rejects.toEqual(code(0, 'network_error'));
    await maker.get(me);
    expect(await maker.enroll(me, quote, accept(), call)).toMatchObject({ receipt: { status: 'settled' } });
    expect([await claims(), await income()]).toEqual([1, 1]);
  });

  it('accepts one presentation once, however many tabs confirm it together', async () => {
    await offer();
    const { body: shown } = await post(`${root}/quotes`, { locale: 'en' });
    const body = { quoteId: shown.quote.quoteId, expectedVersion: 1, agreementVersion: shown.agreementVersion, ...accept() };
    const replies = await Promise.all([1, 2, 3].map(() => post(`${root}/enrollments`, body)));
    expect(replies.map(r => r.status).sort()).toEqual([201, 409, 409]);
    expect([await claims(), await income()]).toEqual([1, 1]);
  });

  it('reports an unanswered first charge as unresolved, and never charges it again', async () => {
    const maker = await client();
    await offer();
    const quote = await maker.quote(me, { locale: 'en' }, key());
    const charge = vi.spyOn(gateway.enrollment, 'charge').mockRejectedValue(Error('private provider text'));
    const call = key();
    const first = await maker.enroll(me, quote, accept(), call);
    expect(first).toMatchObject({ receipt: { status: 'reconcile' }, invoice: { status: 'pending', review: true } });
    const body = { quoteId: quote.quote.quoteId, expectedVersion: 1, agreementVersion: quote.agreementVersion, ...accept() };
    expect((await post(`${root}/enrollments`, body, call.idempotencyKey)).body.receipt).toEqual(first.receipt);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await income()).toBe(0);
  });

  it('asks for a check, not a retry, when a paid step cannot be verified afterwards', async () => {
    await offer();
    const { body: shown } = await post(`${root}/quotes`, { locale: 'en' });
    const real = gateway.enrollment.charge.bind(gateway.enrollment);
    vi.spyOn(gateway.enrollment, 'charge').mockImplementationOnce(async r => {
      await rows(`INSERT INTO subscription_agreements
        (id,offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at,recorded_at)
        SELECT gen_random_uuid(),offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at,recorded_at
        FROM subscription_agreements`);
      return real(r);
    });
    expect(await post(`${root}/enrollments`, { quoteId: shown.quote.quoteId, expectedVersion: 1,
      agreementVersion: shown.agreementVersion, ...accept() })).toMatchObject({ status: 200, body: { outcome: 'reconcile' } });
    expect([await claims(), await income()]).toEqual([1, 1]);
  });

  it('refuses a stale, altered, Basic-only or borrowed quote without claiming anything', async () => {
    const basic = (await post(`${root}/quotes`, { locale: 'en' })).body;
    await offer();
    const { body: shown } = await post(`${root}/quotes`, { locale: 'en' });
    const body = { quoteId: shown.quote.quoteId, expectedVersion: 1, agreementVersion: shown.agreementVersion, ...accept() };
    const send = (change: object, person: string = makerA) => post(`${root}/enrollments`, { ...body, ...change }, undefined, person);
    expect(await send({ quoteId: basic.quote.quoteId })).toMatchObject({ status: 409 });
    expect(await send({ expectedVersion: 2 })).toMatchObject({ status: 409 });
    expect(await send({ agreementVersion: 'v2' })).toMatchObject({ status: 409 });
    expect(await send({ route: 'grant' })).toMatchObject({ status: 409 });
    expect(await send({ accepted: false })).toMatchObject({ status: 422 });
    expect(await send({ amountMinor: 1 })).toMatchObject({ status: 422 });
    expect(await send({}, makerB)).toMatchObject({ status: 404 });
    expect(await send({}, buyer1)).toMatchObject({ status: 404 });
    sb.clock.advance(policy.quote.ttlMs);
    expect(await send({})).toMatchObject({ status: 409, body: { error: { code: 'refresh_subscription_quote' } } });
    expect(await claims()).toBe(0);
  });

  it('does not bring an expired quote back when its request is repeated', async () => {
    await offer();
    const call = randomUUID();
    const first = await post(`${root}/quotes`, { locale: 'en' }, call);
    expect((await post(`${root}/quotes`, { locale: 'en' }, call)).body.quote).toEqual(first.body.quote);
    sb.clock.advance(policy.quote.ttlMs);
    expect(await post(`${root}/quotes`, { locale: 'en' }, call)).toMatchObject({ status: 409, body: { error: { code: 'refresh_subscription_quote' } } });
  });

  it('keeps a maker-specific grant to that maker, once, while both signers hold their roles', async () => {
    const offerId = await offer({ maker: makerId, grant: true });
    await expect((await client(makerB)).quote(them, { locale: 'en', offerId }, key())).rejects.toEqual(code(409, 'refresh_subscription_quote'));
    const maker = await client();
    const quote = await maker.quote(me, { locale: 'en', offerId }, key());
    const revoke = (at: Date | null) => rows(`UPDATE role_grants SET revoked_at=$2,revoked_by=CASE WHEN $2::timestamptz IS NULL THEN NULL ELSE $3::uuid END,
      revoke_reason=CASE WHEN $2::timestamptz IS NULL THEN NULL ELSE 'synthetic' END WHERE person_id=$1 AND role='OWN'`, [founderB, at, founderA]);
    await revoke(sb.clock.now());
    await expect(maker.enroll(me, quote, accept('grant'), key())).rejects.toEqual(code(403));
    expect(await rows('SELECT FROM subscription_agreements')).toHaveLength(0);
    await rows("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'OWN',$2)", [founderB, sb.clock.now()]);
    const again = await maker.quote(me, { locale: 'en', offerId }, key());
    expect(await maker.enroll(me, again, accept('grant'), key())).toMatchObject({ receipt: { status: 'granted' }, invoice: { dueMinor: 0, status: 'scheduled' } });
    expect((await maker.quote(me, { locale: 'en' }, key())).quote.premium).toBeNull();
    expect([await claims(), await income()]).toEqual([0, 0]);
  });

  it('confirms exactly what was shown, once, and on the right path', async () => {
    const maker = await client();
    const { agreement: { agreementId } } = await join(maker);
    const choice = { action: 'future', agreementId, route: 'earnings' };
    expect(await post(`${funding}/preview`, { ...choice, expectedVersion: 9 })).toMatchObject({ status: 409 });
    expect(await rows("SELECT FROM audit_events WHERE action='subscription_funding.previewed'")).toHaveLength(0);
    const call = randomUUID();
    const { body: { preview: p } } = await post(`${funding}/preview`, { ...choice, expectedVersion: 1 }, call);
    expect((await post(`${funding}/preview`, { ...choice, expectedVersion: 1 }, call)).body.preview).toEqual(p);
    const body = { ...choice, previewId: p.id, expectedVersion: 1, agreementVersion: p.agreementVersion,
      coverageEndsAt: p.transition.coverageEndsAt, effective: p.effective, accepted: true };
    for (const change of [{ route: 'website' }, { expectedVersion: 2 }, { agreementVersion: 'v2' }, { coverageEndsAt: null }, { effective: 'immediate' }]) {
      expect(await post(funding, { ...body, ...change }), JSON.stringify(change)).toMatchObject({ status: 409 });
    }
    expect(await post(funding, { ...body, accepted: false })).toMatchObject({ status: 422 });
    expect(await post(`${root}/cancellations`, body)).toMatchObject({ status: 422 });
    const stop = { ...body, action: 'cancel', route: undefined };
    expect(await post(funding, stop)).toMatchObject({ status: 422 });
    expect(await post(`${root}/cancellations`, stop)).toMatchObject({ status: 409 });
    expect(await post(funding, body, undefined, makerB)).toMatchObject({ status: 404 });
    const sent = randomUUID();
    const replies = await Promise.all([post(funding, body, sent), post(funding, body, sent), post(funding, body)]);
    // Either key may arrive first. Two sends of one key always share one answer, and only one key wins.
    expect(replies[1].status).toBe(replies[0].status);
    expect([replies[0].status, replies[2].status].sort()).toEqual([201, 409]);
    if (replies[0].status === 201) expect(replies[1].body).toEqual(replies[0].body);
    expect(await rows('SELECT FROM subscription_consents')).toHaveLength(2);
  });

  it('claims a website payment once across a lost reply, two tabs and a changed request', async () => {
    const maker = await client();
    const open = await due(maker);
    const url = `/v1/renewal-invoices/${open.invoice.invoiceId}/web-payment`;
    const body = bill(open);
    expect(await post(url, { ...body, expectedVersion: body.expectedVersion + 1 })).toMatchObject({ status: 409 });
    expect(await post(url, { ...body, consentVersion: body.consentVersion + 1 })).toMatchObject({ status: 409 });
    expect(await post(url, body, undefined, makerB)).toMatchObject({ status: 404 });
    expect(await claims()).toBe(1);
    const charge = vi.spyOn(gateway, 'charge');
    const call = key();
    lose = true;
    await expect(maker.payWebsite(me, open, call)).rejects.toEqual(code(0, 'network_error'));
    expect(await post(url, body)).toMatchObject({ status: 409 });
    expect(await post(url, { ...body, consentVersion: body.consentVersion + 1 }, call.idempotencyKey))
      .toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });
    await maker.invoice(me, open.invoice.invoiceId);
    expect(await maker.payWebsite(me, open, call)).toMatchObject({ receipt: { status: 'settled' } });
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await income()).toBe(2);
  });

  it('sends one charge when two tabs pay together', async () => {
    const open = await due(await client());
    const charge = vi.spyOn(gateway, 'charge');
    const url = `/v1/renewal-invoices/${open.invoice.invoiceId}/web-payment`;
    const replies = await Promise.all([post(url, bill(open)), post(url, bill(open)), post(url, bill(open))]);
    expect(replies.filter(r => r.status === 201).length).toBeGreaterThan(0);
    for (const r of replies) expect([201, 409]).toContain(r.status);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await income()).toBe(2);
  });

  it('shows an earlier declined attempt beside the one that replaced it', async () => {
    const maker = await client();
    const open = await due(maker);
    vi.spyOn(gateway, 'charge').mockImplementationOnce((async (r: object & { startedAt: string }) =>
      ({ ...r, evidenceRef: 'fake:declined', outcome: 'failed', decidedAt: r.startedAt })) as never);
    const call = key();
    const declined = await maker.payWebsite(me, open, call);
    expect(declined).toMatchObject({ receipt: { status: 'failed' }, invoice: { status: 'grace', actions: ['choose-invoice'] } });
    await choose(maker, once);
    const paid = await maker.payWebsite(me, await maker.invoice(me, open.invoice.invoiceId), key());
    expect(paid).toMatchObject({ receipt: { status: 'settled' }, invoice: { status: 'paid' } });
    // Another device repeats the first command. It sees its own decline and the settled invoice.
    const late = await (await client()).payWebsite(me, open, call);
    expect(late).toMatchObject({ receipt: declined.receipt, originalAttempt: { number: 1, status: 'failed' },
      invoice: { status: 'paid', collection: { number: 2, status: 'settled' } } });
  });

  it('keeps an unanswered payment pending until evidence arrives', async () => {
    const maker = await client();
    const open = await due(maker);
    const real = gateway.charge.bind(gateway);
    vi.spyOn(gateway, 'charge').mockImplementationOnce(async r => { await real(r); throw Error('lost'); });
    const pending = await maker.payWebsite(me, open, key());
    expect(pending).toMatchObject({ receipt: { status: 'pending' }, invoice: { status: 'pending', actions: [], collectedMinor: 0 } });
    await reconcileSubscriptionWebsite(sb.deps.pool, pending.receipt.attemptId, sb.clock, gateway);
    expect((await maker.invoice(me, open.invoice.invoiceId)).invoice.status).toBe('paid');
  });

  const commands = [`${root}/quotes`, `${root}/enrollments`, `${funding}/preview`, funding, `${root}/cancellations`,
    `/v1/renewal-invoices/${randomUUID()}/web-payment`];
  it.each(['off', 'restored'])('answers only "disabled" and records nothing when %s', async mode => {
    await offer();
    const before = await rows('SELECT id FROM audit_events');
    if (mode === 'off') sb.deps.subscriptionWorker = undefined;
    else sb.deps.config = { ...sb.deps.config, RESTORE_FENCE: '1' };
    for (const url of commands) {
      expect(await post(url, { locale: 'en' }), url).toMatchObject({ status: 200, body: { outcome: 'disabled' } });
      expect(await post(url, {}, undefined, null), url).toMatchObject({ status: 401 });
    }
    expect(await rows('SELECT id FROM audit_events')).toEqual(before);
  });
});
