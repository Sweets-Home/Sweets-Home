import { randomUUID } from 'node:crypto';
import { ApiError, createApiClient, type Subscriptions as S } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { api, tokenFor, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshSandbox } from '../helpers/sandbox';
import { makerId, policy, seed } from './benefits/world';
import { enroll, seedSecondMaker } from './workers/world';

const { makerA, founderA: admin, founderB: owner, support, buyer1 } = SANDBOX_IDS.people;
const { pilot: marketId, london } = SANDBOX_IDS.markets;
const jan = '2027-01-01T05:00:00.000Z';
const offers = '/v1/ops/subscription-offers';
const maker = `/v1/ops/markets/${marketId}/makers/${makerId}/subscription`;
const terms: S.OfferTerms = { kind: 'paid', currency: 'USD', regularMinor: 2999, introMinor: 1999, introMonths: 3,
  opensAt: '2026-12-01T05:00:00.000Z', endsAt: '2027-02-01T05:00:00.000Z',
  qualifiesFrom: '2026-12-01T05:00:00.000Z', qualifiesUntil: '2027-02-01T05:00:00.000Z' };
const code = (status: number, value?: string) => expect.objectContaining({ status, ...(value && { code: value }) });
const key = () => ({ idempotencyKey: randomUUID() });

describe('P06-19B1 · staff subscription routes', () => {
  let sb: Sandbox;
  let gateway: FakeSubscriptionGateway;
  const enable = () => { sb.deps.subscriptionWorker = { version: 'sandbox-v1', policy, gateway }; };
  const count = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rowCount;

  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: jan }));
    await withTx(sb.deps.pool, async tx => { await seed(tx); await seedSecondMaker(tx); });
    gateway = new FakeSubscriptionGateway(sb.clock);
    enable();
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  /** The published client, so every reply is checked against the strict shared schemas. */
  async function client(person: string) {
    const token = await tokenFor(sb, person);
    return createApiClient({ baseUrl: 'https://staff.test', getToken: () => token, fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const { pathname, search } = new URL(request.url);
      const response = await sb.app.inject({ method: request.method as 'GET', url: pathname + search,
        payload: request.body ? await request.text() : undefined, headers: Object.fromEntries(request.headers) });
      expect(response.headers['cache-control']).toBe('no-store');
      return new Response(response.body, { status: response.statusCode });
    } }).subscriptions;
  }
  const target = (actorId: string, role: 'ADM' | 'OWN', scope: Partial<S.CatalogTarget> = {}): S.CatalogTarget =>
    ({ actorId, role, marketId, makerId: null, ...scope });
  const finance = (actorId: string = admin): S.FinanceTarget => ({ actorId, role: 'FIN', makerId, marketId, currency: 'USD' });
  async function drafted(scope: Partial<S.CatalogTarget> = {}) {
    const draft: S.Draft = { offerRef: randomUUID(), expectedVersion: 0, reason: 'Synthetic prices', terms };
    return { draft, receipt: await (await client(admin)).draft(target(admin, 'ADM', scope), draft, key()) };
  }
  /** A website success that no attempt explains, so Finance has one thing to investigate. */
  async function exception() {
    const first = await enroll(sb, gateway);
    sb.clock.advance(1500);
    await sb.deps.pool.query(`INSERT INTO subscription_events(source,event_ref,invoice_id,agreement_id,kind,payload,occurred_at,recorded_at)
      VALUES ('subscription.website','local-unmatched',$1,$2,'settled','{"private":"do not disclose"}',$3,$3)`,
    [first.invoiceId, first.agreementId, sb.clock.now()]);
    sb.clock.advance(2750);
    return first.invoiceId;
  }

  it('takes an offer from draft to retirement through two different people', async () => {
    const author = await client(admin);
    const approver = await client(owner);
    const { draft, receipt } = await drafted();
    expect(receipt).toMatchObject({ owner: target(admin, 'ADM'), receipt: { offerRef: draft.offerRef, version: 1, action: 'draft' } });
    const mine = await author.offers(target(admin, 'ADM'));
    expect(mine.items).toMatchObject([{ stage: 'draft', authorId: admin, terms, actions: [] }]);
    const who = target(owner, 'OWN');
    for (const action of ['approve', 'publish', 'retire'] as const) {
      const [item] = (await approver.offers(who)).items;
      expect(item.actions).toContain(action);
      await approver.decide(who, item, { action, reason: 'Checked' }, key());
    }
    expect((await approver.offers(who)).items).toMatchObject([{ stage: 'retired', actions: [] }]);
  });

  it('replays one decision without a second effect, and refuses a changed one under the same key', async () => {
    await drafted();
    const approver = await client(owner);
    const who = target(owner, 'OWN');
    const [item] = (await approver.offers(who)).items;
    const call = key();
    const body = { action: 'reject', reason: 'Wrong dates', offerRef: item.offerRef, marketId, makerId: null, expectedVersion: 1 };
    const send = (value: object) => api(sb, owner, 'POST', `${offers}/${item.offerId}/decisions`, value, call);
    const replies = await Promise.all([send(body), send(body)]);
    expect(replies.map(r => r.status)).toEqual([200, 200]);
    expect(replies[0].body).toEqual(replies[1].body);
    expect(await send({ ...body, reason: 'Other' })).toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });
    expect(await count("SELECT FROM audit_events WHERE action='subscription_offer.reject'")).toBe(1);
  });

  it('lets only one of two simultaneous Owners approve', async () => {
    await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'OWN',$2)", [buyer1, jan]);
    const { draft, receipt } = await drafted();
    const body = { action: 'approve', reason: 'Checked', offerRef: draft.offerRef, marketId, makerId: null, expectedVersion: 1 };
    const replies = await Promise.all([owner, buyer1].map(person =>
      api(sb, person, 'POST', `${offers}/${receipt.receipt.offerId}/decisions`, body)));
    expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
    expect(replies.find(r => r.status === 409)?.body.error.code).toBe('offer_stage_changed');
    expect(await count("SELECT FROM audit_events WHERE action='subscription_offer.approve'")).toBe(1);
  });

  it('binds the path to the exact scoped revision and rolls back a mismatch', async () => {
    const { draft } = await drafted();
    const body = { action: 'approve', reason: 'Checked', offerRef: draft.offerRef, marketId, makerId: null, expectedVersion: 1 };
    expect(await api(sb, owner, 'POST', `${offers}/${randomUUID()}/decisions`, body)).toMatchObject({ status: 404 });
    expect(await api(sb, owner, 'POST', `${offers}/not-an-id/decisions`, body)).toMatchObject({ status: 404 });
    expect(await count("SELECT FROM audit_events WHERE action='subscription_offer.approve'")).toBe(0);
    expect(await count("SELECT FROM commands WHERE verb='subscription_offer' AND actor_id=$1", [owner])).toBe(0);
  });

  it('denies self-approval, a borrowed role and another market, whatever the request claims', async () => {
    const { draft, receipt } = await drafted({ makerId });
    const decide = (person: string, scope: object = {}) => api(sb, person, 'POST', `${offers}/${receipt.receipt.offerId}/decisions`,
      { action: 'approve', reason: 'Checked', offerRef: draft.offerRef, marketId, makerId, expectedVersion: 1, ...scope });
    // The author also holds an Owner grant.
    expect(await decide(admin)).toMatchObject({ status: 403, body: { error: { code: 'distinct_owner_required' } } });
    expect(await decide(support)).toMatchObject({ status: 403 });
    expect(await decide(owner, { marketId: london })).toMatchObject({ status: 404 });
    await expect((await client(owner)).offers(target(owner, 'ADM'))).rejects.toEqual(code(403, 'forbidden'));
    await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'ADM',$2,$3)", [buyer1, london, jan]);
    const other = await client(buyer1);
    await expect(other.offers(target(buyer1, 'ADM'))).rejects.toEqual(code(403));
    expect((await other.offers(target(buyer1, 'ADM', { marketId: london }))).items).toEqual([]);
    await expect(other.draft(target(buyer1, 'ADM'), { ...draft, offerRef: randomUUID() }, key())).rejects.toEqual(code(403));
  });

  it('stops a decision the moment the Owner grant is revoked, including a replay', async () => {
    await drafted();
    const approver = await client(owner);
    const who = target(owner, 'OWN');
    const [item] = (await approver.offers(who)).items;
    const call = key();
    await approver.decide(who, item, { action: 'approve', reason: 'Checked' }, call);
    await sb.deps.pool.query(`UPDATE role_grants SET revoked_at=$2,revoked_by=$3,revoke_reason='synthetic'
      WHERE person_id=$1 AND role='OWN'`, [owner, sb.clock.now(), admin]);
    await expect(approver.decide(who, item, { action: 'approve', reason: 'Checked' }, call)).rejects.toEqual(code(403));
    await expect(approver.offers(who)).rejects.toEqual(code(403));
  });

  it('shows Finance one maker’s evidence and records a step that resolves nothing', async () => {
    const invoiceId = await exception();
    const staff = await client(admin);
    const page = await staff.exceptions(finance());
    expect(page.items).toMatchObject([{ invoiceId, status: 'open', version: 1, ageSeconds: 2 }]);
    const report = await staff.reconciliation(finance(), invoiceId);
    expect(report).toMatchObject({ invoiceId, review: true, exceptions: page.items });
    const call = key();
    const step = await staff.explain(finance(), page.items[0], 'checking_consent', call);
    expect(step.receipt).toMatchObject({ invoiceId, status: 'investigating', version: 2 });
    await staff.reconciliation(finance(), invoiceId);
    expect(await staff.explain(finance(), page.items[0], 'checking_consent', call)).toEqual(step);
    await expect(staff.explain(finance(), page.items[0], 'checking_allocation', key())).rejects.toEqual(code(409));
    expect((await staff.exceptions(finance())).items).toMatchObject([{ status: 'investigating', version: 2 }]);
    expect(await count("SELECT FROM journals WHERE kind='subscription_collection'")).toBe(1);
    const raw = await api(sb, admin, 'GET', `${maker}/invoices/${invoiceId}`);
    expect(JSON.stringify(raw.body)).not.toMatch(/do not disclose|fake:|acct_|requestRef|evidenceRef/);
  });

  it('keeps Support to dates and statuses, and every staff read inside its maker', async () => {
    const invoiceId = await exception();
    const desk = await client(support);
    const scope = { makerId, marketId, currency: 'USD' } as const;
    const history = await desk.history({ ...scope, actorId: support, role: 'SUP' });
    expect(history.timeline.length).toBeGreaterThan(0);
    for (const entry of history.timeline) expect(Object.keys(entry).sort()).toEqual(['at', 'status']);
    await expect(desk.exceptions(finance(support))).rejects.toEqual(code(403));
    await expect(desk.reconciliation(finance(support), invoiceId)).rejects.toEqual(code(403));
    const other = maker.replace(makerId, CATALOG_IDS.makers.b);
    expect(await api(sb, admin, 'GET', `${other}/invoices/${invoiceId}`)).toMatchObject({ status: 404 });
    expect(await api(sb, admin, 'GET', `${maker.replace(marketId, london)}/invoices/${invoiceId}`)).toMatchObject({ status: 404 });
    expect(await api(sb, makerA, 'GET', `${maker}/history`)).toMatchObject({ status: 403 });
  });

  it.each([
    ['GET', `${offers}?role=OWN&marketId=${marketId}`], ['GET', `${offers}?role=FIN&marketId=${marketId}&makerId=null`],
    ['GET', `${offers}?role=OWN&marketId=null&makerId=${makerId}`], ['GET', `${offers}?role=OWN&role=ADM&marketId=null&makerId=null`],
    ['GET', `${offers}?role=OWN&marketId=null&makerId=null&actorId=${owner}`],
    ['GET', `/v1/ops/subscription-exceptions?marketId=${marketId}&makerId=${makerId}&limit=51`],
    ['GET', `/v1/ops/subscription-exceptions?marketId=${marketId}&makerId=${makerId}&limit=1e1`],
    ['POST', offers], ['POST', `${maker}/investigations`],
  ] as const)('refuses a malformed %s %s', async (method, url) => {
    expect(await api(sb, admin, method, url, method === 'POST' ? { action: 'draft' } : undefined)).toMatchObject({ status: 422 });
  });

  it('cannot save a decision through the draft route, or send a command without a usable key', async () => {
    const { draft } = await drafted();
    const approve = { action: 'approve', reason: 'x', offerRef: draft.offerRef, marketId, makerId: null, expectedVersion: 1 };
    expect(await api(sb, owner, 'POST', offers, approve)).toMatchObject({ status: 422 });
    for (const idempotencyKey of ['short', 'a,b-with-comma']) {
      expect(await api(sb, owner, 'POST', `${offers}/${randomUUID()}/decisions`, approve, { idempotencyKey }))
        .toMatchObject({ status: 422, body: { error: { code: 'idempotency_key_required' } } });
    }
  });

  const routes = [['GET', `${offers}?role=ADM&marketId=null&makerId=null`], ['POST', offers], ['POST', `${offers}/${randomUUID()}/decisions`],
    ['GET', `/v1/ops/subscription-exceptions?marketId=${marketId}&makerId=${makerId}&limit=20`],
    ['GET', `${maker}/invoices/${randomUUID()}`], ['POST', `${maker}/investigations`], ['GET', `${maker}/history`]] as const;

  it.each(['missing', 'wrong version', 'other gateway', 'restored', 'unowned database', 'without a run owner'])(
    'answers only "disabled" and writes nothing when the capability is %s', async reason => {
      const config = sb.deps.config;
      const token = process.env.TEST_OWNER_TOKEN;
      if (reason === 'missing') sb.deps.subscriptionWorker = undefined;
      if (reason === 'wrong version') sb.deps.subscriptionWorker!.version = 'sandbox-v0' as never;
      if (reason === 'other gateway') sb.deps.subscriptionWorker!.gateway = { mode: 'fake', account: 'fake-subscriptions', lookup() {} } as never;
      if (reason === 'restored') sb.deps.config = { ...config, RESTORE_FENCE: '1' };
      if (reason === 'unowned database') process.env.TEST_OWNER_TOKEN = 'someone-else';
      if (reason === 'without a run owner') delete process.env.TEST_OWNER_TOKEN;
      try {
        const before = await count('SELECT FROM audit_events');
        for (const [method, url] of routes) {
          expect(await api(sb, admin, method, url, method === 'POST' ? {} : undefined)).toMatchObject({ status: 200, body: { outcome: 'disabled' } });
        }
        expect(await count('SELECT FROM audit_events')).toBe(before);
        expect(await count("SELECT FROM commands WHERE verb LIKE 'subscription%'")).toBe(0);
      } finally { sb.deps.config = config; process.env.TEST_OWNER_TOKEN = token; }
    });

  it('reports a turned-off service to the shared client as a typed error', async () => {
    sb.deps.subscriptionWorker = undefined;
    const error = await (await client(admin)).exceptions(finance()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toEqual(code(409, 'subscription_disabled'));
  });

  it('does not report a failing database as a turned-off service', async () => {
    const query = sb.deps.pool.query.bind(sb.deps.pool) as (sql: string) => unknown;
    vi.spyOn(sb.deps.pool, 'query').mockImplementation(((sql: string) => {
      if (/current_database/.test(sql)) throw Object.assign(new Error('refusing to reset: lost'), { code: 'ECONNREFUSED' });
      return query(sql);
    }) as never);
    expect(await api(sb, admin, 'GET', routes[0][1])).toMatchObject({ status: 500 });
  });

  it('requires sign-in before saying whether the service is on', async () => {
    for (const [method, url] of routes) expect(await api(sb, null, method, url, method === 'POST' ? {} : undefined)).toMatchObject({ status: 401 });
  });
});
