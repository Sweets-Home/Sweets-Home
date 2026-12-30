import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import { makerSubscriptionStatement } from '../../src/modules/ledger/statement';
import { recordPayoutCycle, recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { lockPayoutScope } from '../../src/modules/ledger/payouts/inputs';
import {
  explainSubscriptionException, subscriptionExceptions, subscriptionReconciliation, supportSubscriptionHistory,
} from '../../src/modules/operations/subscriptions';
import type { WebsiteGateway } from '../../src/modules/payments/provider';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import {
  acceptSubscriptionQuote, enrollSubscription, collectRenewalEarnings, materializeRenewal,
  confirmSubscriptionFunding, previewSubscriptionFunding,
  paySubscriptionWebsite, reconcileSubscriptionWebsite, runSubscriptionGrace, type FakeEnrollmentGateway,
} from '../../src/modules/payments/subscriptions';
import { api, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshSandbox } from '../helpers/sandbox';
import { prepare } from '../payments/partial-refunds/fixture';
import { makerId, policy, seed } from './benefits/world';
import { enroll, seedSecondMaker } from './workers/world';

const { makerA, makerB, founderA, founderB, support, buyer1 } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const target = { makerId, marketId };
const scope = { ...target, currency: 'USD' };
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';

describe('P06-15 · subscription statements and staff investigations', () => {
  let sb: Sandbox;
  let gateway: FakeSubscriptionGateway;
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const maker = (invoiceId?: string, actor: string = makerA) =>
    tx(c => makerSubscriptionStatement(c, actor, sb.clock, sb.fake.account, invoiceId));
  const finance = (invoiceId: string, actor: string = founderA, key: { makerId: string; marketId: string } = target) =>
    tx(c => subscriptionReconciliation(c, actor, sb.clock, key, invoiceId));
  const queue = (page = {}, actor: string = founderA) =>
    tx(c => subscriptionExceptions(c, actor, sb.clock, target, page));
  const explain = (body: unknown, key: string = randomUUID(), actor: string = founderA) =>
    tx(c => explainSubscriptionException(c, actor, sb.clock, target, key, body));

  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: jan }));
    await tx(async c => { await seed(c); await seedSecondMaker(c); });
    gateway = new FakeSubscriptionGateway(sb.clock);
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  async function sale(amountMinor: number, tax = 0) {
    const order = await prepare(sb, [{ unitPriceMinor: Math.round(amountMinor / 0.84), quantity: 1,
      productTaxMinor: tax }], 0, 0, 0);
    await order.complete();
    const { rows: [p] } = await sb.deps.pool.query(
      'SELECT id,amount_minor FROM payables WHERE seller_order_id=$1', [order.orderId]);
    expect(p.amount_minor).toBe(amountMinor);
    const payableId: string = p.id;
    const release = () => tx(c => recordPayoutSignal(c, scope, {
      kind: 'available', reference: randomUUID(), observedAt: sb.clock.now(), payableId, amountMinor,
    }));
    sb.clock.advance(60_000);
    return { payableId, release };
  }

  async function renew(beforeDue?: () => Promise<void>) {
    const first = await enroll(sb, gateway);
    const choice = await first.choose('earnings');
    if (beforeDue) await beforeDue();
    sb.clock.set(feb);
    const bill = await tx(c => materializeRenewal(c, first.agreementId, new Date(feb), sb.clock, policy));
    if (bill.status !== 'issued') throw Error(bill.status);
    const invoiceId = bill.invoiceId;
    const pay = async () => {
      const { consentId } = await first.choose('website', invoiceId);
      return paySubscriptionWebsite(sb.deps.pool, makerA, sb.clock, policy, randomUUID(),
        { invoiceId, consentId }, gateway);
    };
    const collect = () => tx(c => collectRenewalEarnings(c, invoiceId, sb.clock, policy, sb.fake.account));
    return { first, choice, invoiceId, pay, collect };
  }

  it.each(['earnings', 'website'])('E2/E3 · reconciles %s with separate food tax, holds and exact residual', async route => {
    let later: Awaited<ReturnType<typeof sale>>;
    const { first, invoiceId, pay, collect, choice } = await renew(async () => {
      await tx(c => recordPayoutCycle(c, scope, { version: 'weekly1', plan: 'premium', cadence: 'weekly',
        anchor: '2027-02-03', effectiveAt: new Date(jan), cutoffDaysBefore: 1, cutoffTime: '00:00',
        runTime: '09:00', minimumMinor: 1 }));
      await (await sale(900, 73)).release();
      const held = await sale(2500);
      await held.release();
      await tx(c => recordPayoutSignal(c, scope, { kind: 'hold', reference: randomUUID(),
        payableId: held.payableId, reason: 'synthetic', observedAt: sb.clock.now() }));
      later = await sale(1300);
    });
    expect(await maker(invoiceId)).toMatchObject({
      ...scope, plan: 'premium', period: { invoiceId, kind: 'grace', endsAt: deadline },
      renewal: { route: 'earnings' }, eligibleMinor: 900,
      invoices: [{ invoiceId, status: 'grace', dueMinor: 1999, eligibleMinor: 900, shortfallMinor: 1099, collectedMinor: 0,
        deadlineAt: deadline, deadlineLocal: '2027-02-04T00:00:00.000-05:00' }],
    });
    expect((await finance(first.invoiceId)).totals).toMatchObject({
      foodPayableMinor: 4700, foodTaxMinor: 73, websiteMinor: 1999, earningsDeductedMinor: 0,
    });
    const web = route === 'website';
    if (web) {
      const receipt = await pay();
      expect(receipt.status).toBe('settled');
      expect(await reconcileSubscriptionWebsite(sb.deps.pool, receipt.attemptId, sb.clock, gateway)).toEqual(receipt);
    }
    await later!.release();
    await collect();
    const balance = web ? 2200 : 201;
    const totals = { websiteMinor: web ? 1999 : 0, earningsDeductedMinor: web ? 0 : 1999,
      subscriptionRevenueMinor: 1999, subscriptionTaxMinor: 0, foodTaxMinor: 0, foodPayableMinor: 0 };
    const read = await maker(invoiceId);
    expect(read).toMatchObject({ eligibleMinor: balance, period: { kind: 'paid', invoiceId },
      invoices: [{ invoiceId, status: 'paid', route, collectedMinor: 1999, shortfallMinor: 0,
        earningsDeductedMinor: totals.earningsDeductedMinor, websiteMinor: totals.websiteMinor,
        remainingAfterDeductionMinor: web ? null : 201 }] });
    const matched = await finance(invoiceId);
    expect(matched).toMatchObject({ ...scope, invoiceId, totals, exceptions: [], periodId: expect.any(String),
      attempts: [{ route, consentId: web ? expect.any(String) : choice.consentId, outcome: 'settled',
        verified: true, evidenceId: expect.any(String), journalId: expect.any(String) }] });
    expect(matched.allocations.map(a => a.amountMinor)).toEqual(web ? [] : [900, 1099]);
    expect(JSON.stringify([matched, read])).not.toMatch(/fake:|acct_|providerRef|evidenceRef|requestRef|knownRefunds|availabilityRef/);
    expect(await queue()).toEqual({ items: [], nextCursor: null });

    // The second release at due must precede this batch's cutoff, even for a partial payout.
    sb.clock.set('2027-02-03T05:00:00.000Z');
    const scheduled = await api(sb, founderA, 'POST', '/v1/ops/payout-runs',
      { action: 'schedule', makerId, runDate: '2027-02-03' }, { idempotencyKey: randomUUID() });
    expect(scheduled.status).toBe(200);
    const { batchId } = scheduled.body;
    expect(await maker()).toMatchObject({ eligibleMinor: 0,
      payoutCycle: { version: 'weekly1', cadence: 'weekly' },
      deductions: web ? [] : [{ invoiceId, amountMinor: -1999, remainingMinor: 201, payoutBatchIds: [batchId] }],
      nextPayout: { batchId, cutoffAt: '2027-02-02T05:00:00.000Z', runAt: '2027-02-03T14:00:00.000Z', netMinor: balance } });
    const after = await finance(invoiceId);
    expect(after.totals).toEqual(matched.totals);
    if (!web) {
      expect(after.allocations).toMatchObject([{ batchId: null }, { batchId, payoutMinor: 201 }]);
      expect((await maker(invoiceId)).invoices[0].payoutBatchIds).toEqual([batchId]);
    }
  });

  it('keeps a taxed website receipt after fallback, isolated from other maker and currency totals', async () => {
    const settings = { ...policy, quote: { ...policy.quote, taxBps: 600 } };
    const offer = { ...target, offerRef: randomUUID(), reason: 'synthetic tax' };
    const terms = { kind: 'paid', opensAt: jan, endsAt: feb, qualifiesFrom: jan, qualifiesUntil: feb,
      currency: 'USD', regularMinor: 2999, introMinor: 1999, introMonths: 3 };
    for (const action of ['draft', 'approve', 'publish']) {
      await tx(c => subscriptionOfferCommand(c, action === 'draft' ? founderA : founderB, sb.clock, randomUUID(),
        { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
    }
    const quote = await tx(c => subscriptionQuote(c, makerA, sb.clock, settings.quote, randomUUID()));
    const acceptance = await tx(c => acceptSubscriptionQuote(c, makerA, sb.clock, settings, randomUUID(),
      { quote, accepted: true, route: 'website', agreementVersion: settings.agreementVersion }));
    const { invoiceId } = await enrollSubscription(sb.deps.pool, makerA, sb.clock, settings, randomUUID(),
      { acceptanceId: acceptance.id }, gateway.enrollment);
    const other = await enroll(sb, gateway, { other: true });
    await sale(900, 61);
    sb.clock.set(feb);
    expect(await maker(invoiceId)).toMatchObject({ plan: 'basic',
      invoices: [{ dueMinor: 2119, taxMinor: 120, websiteMinor: 2119, earningsDeductedMinor: 0 }] });
    expect(await finance(invoiceId)).toMatchObject({ ...scope, exceptions: [], totals: {
      websiteMinor: 2119, subscriptionRevenueMinor: 1999, subscriptionTaxMinor: 120,
      foodPayableMinor: 900, foodTaxMinor: 61, earningsDeductedMinor: 0,
    } });
    expect((await finance(other.invoiceId, founderA, { makerId: CATALOG_IDS.makers.b, marketId })).totals)
      .toMatchObject({ subscriptionTaxMinor: 0, foodPayableMinor: 0, foodTaxMinor: 0 });
    const london = SANDBOX_IDS.markets.london;
    const foreign = randomUUID();
    await sb.deps.pool.query(`INSERT INTO makers
      (id,person_id,market_id,public_name,locality,kitchen_type,status,provider_status,created_at,activated_at)
      VALUES ($1,$2,$3,'Other market','Synthetic','home','active','enabled',$4,$4)`, [foreign, buyer1, london, jan]);
    expect(await maker(undefined, buyer1)).toMatchObject({ currency: 'GBP', invoices: [], eligibleMinor: 0 });
    await expect(finance(invoiceId, founderA, { makerId: foreign, marketId: london })).rejects.toMatchObject({ httpStatus: 404 });
  });

  it('keeps a late March invoice separate from a switch at the full-price April renewal', async () => {
    const { first, pay } = await renew();
    expect((await pay()).status).toBe('settled');
    const march = '2027-03-01T05:00:00.000Z';
    const april = '2027-04-01T04:00:00.000Z';
    sb.clock.set(march);
    await first.choose('website');
    expect(await maker()).toMatchObject({
      plan: 'basic', period: null,
      awaitingInvoice: { route: 'earnings', amountMinor: 1999, dueAt: march, deadlineAt: '2027-03-04T05:00:00.000Z' },
      renewal: { route: 'website', amountMinor: 2999, dueAt: april, effectiveAt: april },
    });
    const issued = await tx(c => materializeRenewal(c, first.agreementId, new Date(march), sb.clock, policy));
    if (issued.status !== 'issued') throw Error(issued.status);
    expect(await maker(issued.invoiceId)).toMatchObject({ awaitingInvoice: null, plan: 'premium',
      invoices: [{ currentRoute: 'earnings', dueMinor: 1999 }], renewal: { route: 'website', amountMinor: 2999, dueAt: april } });
  });

  it('projects scheduled grants, exact end, and Basic without inventing a debit or payout', async () => {
    expect(await maker()).toMatchObject({ plan: 'basic', period: null, invoices: [], nextPayout: null });
    const { invoiceId } = await enroll(sb, gateway, { grant: true });
    expect(await maker()).toMatchObject({ plan: 'basic', invoices: [{ status: 'scheduled' }] });
    sb.clock.set(feb);
    expect(await maker()).toMatchObject({ plan: 'premium', period: { invoiceId, kind: 'grant' } });
    sb.clock.set('2027-03-01T05:00:00.000Z');
    expect(await maker()).toMatchObject({ plan: 'basic', invoices: [{ status: 'expired', collectedMinor: 0 }] });
    expect(await finance(invoiceId)).toMatchObject({ attempts: [], allocations: [], exceptions: [] });
  });

  it('detects a missing allocation and a later release of its exact hold on both Finance reads', async () => {
    const { invoiceId, collect } = await renew(async () => { await (await sale(2200)).release(); });
    const receipt = await collect();
    if (receipt.status !== 'settled') throw Error(receipt.status);
    const original = await finance(invoiceId);
    const [slice] = original.allocations;
    expect(original.balanced).toBe(true);
    const expected = [{ invoiceId, reason: 'allocation_mismatch', evidenceId: receipt.settlementId }];

    // Model an incomplete restored archive on one connection only.
    const conn = await sb.deps.pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query('CREATE TEMP VIEW subscription_allocations AS SELECT * FROM public.subscription_allocations WHERE false');
      expect((await subscriptionExceptions(conn, founderA, sb.clock, target)).items).toMatchObject(expected);
      expect(await subscriptionReconciliation(conn, founderA, sb.clock, target, invoiceId))
        .toMatchObject({ balanced: false, exceptions: expected });
    } finally { await conn.query('ROLLBACK'); conn.release(); }

    const holdRef = 'subscription-allocation:' + slice.allocationId;
    await tx(c => recordPayoutSignal(c, scope, { kind: 'release', reference: randomUUID(), holdRef,
      observedAt: sb.clock.now(), reason: 'synthetic restored release' }));
    expect((await queue()).items).toMatchObject(expected);
    expect(await finance(invoiceId)).toMatchObject({ balanced: false, allocations: [{ verified: false }],
      exceptions: expected, totals: original.totals });
    await explain({ ...expected[0], expectedVersion: 1, explanation: 'checking_allocation' });
    expect((await queue()).items).toMatchObject([{ ...expected[0], status: 'investigating', version: 2 }]);
    const { rows } = await sb.deps.pool.query(
      'SELECT kind FROM payout_signals WHERE reference=$1 OR hold_ref=$1 ORDER BY kind', [holdRef]);
    expect(rows).toEqual([{ kind: 'hold' }, { kind: 'release' }]);
    expect((await finance(invoiceId)).totals).toEqual(original.totals);
  });

  it('compares the website result to the actual journal reference without disclosing either', async () => {
    const { invoiceId } = await enroll(sb, gateway);
    const conn = await sb.deps.pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query(`CREATE TEMP VIEW journals AS SELECT id,economic_event_key,kind,seller_order_id,
        currency,memo,'synthetic-mismatch'::text AS provider_ref,posting_count,posted_at FROM public.journals`);
      const review = await subscriptionReconciliation(conn, founderA, sb.clock, target, invoiceId);
      expect(review.attempts).toMatchObject([{ verified: false }]);
      expect(review.exceptions).toMatchObject([{ invoiceId, reason: 'unmatched_success' }]);
      expect((await subscriptionExceptions(conn, founderA, sb.clock, target)).items).toEqual(review.exceptions);
      expect(JSON.stringify(review)).not.toMatch(/synthetic-mismatch|fake:|evidenceRef|providerRef/);
    } finally { await conn.query('ROLLBACK'); conn.release(); }
  });

  it('flags missing subscription revenue on a restored journal in the queue and the per-invoice totals', async () => {
    const { invoiceId } = await enroll(sb, gateway);
    const conn = await sb.deps.pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query(`CREATE TEMP VIEW postings AS SELECT * FROM public.postings
        WHERE account<>'revenue:subscription'`);
      const review = await subscriptionReconciliation(conn, founderA, sb.clock, target, invoiceId);
      expect(review).toMatchObject({ balanced: false, review: true, totals: { websiteMinor: 1999, subscriptionRevenueMinor: 0 } });
      expect(review.exceptions).toMatchObject([{ invoiceId, reason: 'journal_mismatch' }]);
      expect((await subscriptionExceptions(conn, founderA, sb.clock, target)).items).toEqual(review.exceptions);
    } finally { await conn.query('ROLLBACK'); conn.release(); }
  });

  it('reports expired uncertainty and later confirmation without changing the original invoice', async () => {
    const { pay, invoiceId } = await renew();
    const original = gateway.charge.bind(gateway);
    vi.spyOn(gateway, 'charge').mockImplementationOnce(async req => { await original(req); throw Error('lost'); });
    const pending = await pay();
    expect(pending.status).toBe('pending');
    sb.clock.set(deadline);
    expect(await maker()).toMatchObject({ plan: 'basic', period: null });
    const page = await queue();
    expect(page.items).toMatchObject([{ reason: 'expired_uncertainty', evidenceId: pending.attemptId, invoiceId,
      status: 'open', version: 1, ageSeconds: 0, nextAction: 'investigate' }]);
    expect(await queue()).toEqual(page);
    await explain({ invoiceId, evidenceId: pending.attemptId, reason: 'expired_uncertainty',
      expectedVersion: 1, explanation: 'awaiting_provider_confirmation' });
    expect((await reconcileSubscriptionWebsite(sb.deps.pool, pending.attemptId, sb.clock, gateway)).status).toBe('settled');
    expect(await queue()).toEqual({ items: [], nextCursor: null });
    expect(await finance(invoiceId)).toMatchObject({ exceptions: [],
      investigations: [{ explanation: 'awaiting_provider_confirmation' }], totals: { websiteMinor: 1999 } });
    expect(await maker()).toMatchObject({ plan: 'premium', period: { invoiceId, kind: 'paid' } });
  });

  async function duplicate() {
    const { invoiceId, pay } = await renew();
    const { attemptId } = await pay();
    const original = gateway.lookup.bind(gateway);
    vi.spyOn(gateway, 'lookup').mockImplementation(async request => {
      const prior = await original(request);
      return prior && { ...prior, evidenceRef: 'fake:duplicate' };
    });
    for (let i = 0; i < 2; i++) {
      expect((await reconcileSubscriptionWebsite(sb.deps.pool, attemptId, sb.clock, gateway)).status).toBe('review');
    }
    const { items } = await queue();
    expect(items).toMatchObject([{ invoiceId, reason: 'duplicate_success', status: 'open', version: 1 }]);
    return { invoiceId, evidenceId: items[0].evidenceId, reason: 'duplicate_success',
      expectedVersion: 1, explanation: 'referred_for_approved_remedy' };
  }

  it('preserves each explanation and the hold across concurrent replay, repeated reads and conflicting versions', async () => {
    const input = await duplicate();
    const key = randomUUID();
    const [a, b] = await Promise.all([explain(input, key), explain(input, key)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ status: 'investigating', version: 2 });
    await expect(explain(input)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(explain({ ...input, explanation: 'checking_consent' }, key)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(explain({ ...input, explanation: 'private payment text' })).rejects.toMatchObject({ httpStatus: 422 });
    await expect(explain({ ...input, state: 'resolved' })).rejects.toMatchObject({ httpStatus: 422 });
    await explain({ ...input, expectedVersion: 2, explanation: 'checking_consent' });
    expect(await explain(input, key)).toEqual(a);
    expect((await queue()).items).toMatchObject([{ version: 3, status: 'investigating', reason: input.reason }]);
    const result = await finance(input.invoiceId);
    expect(result.investigations).toMatchObject([
      { explanation: input.explanation, version: 2 }, { explanation: 'checking_consent', version: 3 },
    ]);
    expect(await finance(input.invoiceId)).toEqual(result);
    expect(await maker()).toMatchObject({ eligibleMinor: null });
    const rows = async (sql: string) => (await sb.deps.pool.query(sql)).rows;
    expect(await rows('SELECT state,reason FROM subscription_exceptions ORDER BY version')).toEqual(
      ['open','investigating','investigating'].map(state => ({ state, reason: 'duplicate_success' })));
    const audit = await rows("SELECT after FROM audit_events WHERE action='subscription.investigated'");
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toMatch(/fake:|Minor|account|requestRef|evidenceRef|fingerprint/);
    expect(await rows("SELECT 1 FROM outbox WHERE event_type='subscription.investigated'")).toHaveLength(2);
    expect(await rows("SELECT 1 FROM journals WHERE kind='subscription_collection'")).toHaveLength(2);
  });

  it('scopes all reads and replays, and restricts Support to dates and public status', async () => {
    const other = await enroll(sb, gateway, { other: true });
    const input = await duplicate();
    const id = input.invoiceId;
    await expect(maker(id, makerB)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(maker(other.invoiceId)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(finance(other.invoiceId)).rejects.toMatchObject({ httpStatus: 404 });
    expect(JSON.stringify(await maker())).not.toContain(other.invoiceId);
    expect(JSON.stringify(await queue())).not.toContain(other.invoiceId);
    const key = randomUUID();
    await explain(input, key);
    for (const person of [support, founderB, makerA]) {
      await expect(finance(id, person)).rejects.toMatchObject({ httpStatus: 403 });
      await expect(explain(input, key, person)).rejects.toMatchObject({ httpStatus: 403 });
    }
    await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
      [buyer1, SANDBOX_IDS.markets.london, jan]);
    await expect(queue({}, buyer1)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(finance(id, buyer1, { makerId, marketId: SANDBOX_IDS.markets.london }))
      .rejects.toMatchObject({ httpStatus: 404 });
    await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
      [makerA, marketId, jan]);
    await expect(finance(id, makerA)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(explain({ ...input, expectedVersion: 2 }, randomUUID(), makerA)).rejects.toMatchObject({ httpStatus: 403 });
    await sb.deps.pool.query(`UPDATE role_grants SET revoked_at=$2,revoked_by=$3,revoke_reason='synthetic'
      WHERE person_id=$1 AND role='FIN'`, [founderA, sb.clock.now(), founderB]);
    await expect(explain(input, key)).rejects.toMatchObject({ httpStatus: 403 });
    const history = await tx(c => supportSubscriptionHistory(c, support, sb.clock, target));
    expect(history.timeline.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(history)).toEqual(['timeline']);
    for (const entry of history.timeline) expect(Object.keys(entry).sort()).toEqual(['at','status']);
    expect(JSON.stringify(history)).not.toMatch(/duplicate|website|receipt|fake|[a-f0-9]{8}-/);
    await expect(tx(c => supportSubscriptionHistory(c, support, sb.clock,
      { makerId, marketId: SANDBOX_IDS.markets.london }))).rejects.toMatchObject({ httpStatus: 403 });
  });

  it.each(['expiry', 'revocation'])('rechecks original Finance authority after a real scope lock wait on %s', async cause => {
    const input = await duplicate();
    const until = new Date(sb.clock.now().getTime() + 100);
    const { rows: [grant] } = await sb.deps.pool.query(
      "INSERT INTO role_grants(person_id,role,market_id,granted_at,expires_at) VALUES ($1,'FIN',$2,$3,$4) RETURNING id",
      [buyer1, marketId, jan, until]);
    const db = sb.deps.pool;
    const first = await db.connect();
    try {
      await first.query('BEGIN');
      await lockPayoutScope(first, scope);
      const { rows: [{ pid }] } = await first.query('SELECT pg_backend_pid() AS pid');
      const denied = expect(explain(input, randomUUID(), buyer1)).rejects.toMatchObject({ httpStatus: 403 });
      await vi.waitFor(async () => {
        expect((await db.query('SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBe(1);
      });
      if (cause === 'expiry') sb.clock.set(until.toISOString());
      else await db.query("UPDATE role_grants SET revoked_at=$2, revoked_by=$3, revoke_reason='synthetic' WHERE id=$1",
        [grant.id, sb.clock.now(), founderB]);
      await first.query('COMMIT');
      await denied;
    } finally { await first.query('ROLLBACK'); first.release(); }
    expect((await queue()).items).toMatchObject([{ status: 'open', version: 1 }]);
    expect((await db.query("SELECT 1 FROM audit_events WHERE action='subscription.investigated'")).rowCount).toBe(0);
  });

  it('distinguishes missing provider match, stale consent and duplicates with stable scoped pagination', async () => {
    const { invoiceId, first, choice } = await renew();
    await first.choose('cancel');
    sb.clock.advance(1);
    const db = sb.deps.pool;
    await db.query(`INSERT INTO subscription_attempts
      (invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
      VALUES ($1,$2,1,'earnings',1999,'USD','synthetic-stale',$3,$3)`, [invoiceId, choice.consentId, sb.clock.now()]);
    await db.query(`INSERT INTO subscription_events(source,event_ref,invoice_id,agreement_id,kind,payload,occurred_at,recorded_at)
      VALUES ('subscription.website','local-unmatched',$1,$2,'settled','{"private":"do not disclose"}',$3,$3)`,
      [invoiceId, first.agreementId, sb.clock.now()]);
    const all = await queue();
    expect(all.items.map(i => i.reason)).toEqual(expect.arrayContaining(['stale_consent', 'unmatched_success']));
    expect(JSON.stringify(all)).not.toContain('do not disclose');
    const one = await queue({ limit: 1 });
    expect(one.items).toHaveLength(1);
    expect(one.nextCursor).toBeTruthy();
    const rest = await queue({ cursor: one.nextCursor });
    expect([...one.items, ...rest.items]).toEqual(all.items);
    expect(await queue()).toEqual(all);
    await expect(queue({ cursor: randomUUID() })).rejects.toMatchObject({ httpStatus: 404 });
  });

  // A temporary view simulates an incomplete restore on this connection only.
  // Keep the immutable evidence and every other reader's search path intact.
  async function restored(invoiceId: string, view: string, inspectMaker = false) {
    const conn = await sb.deps.pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query(view);
      const report = await subscriptionReconciliation(conn, founderA, sb.clock, target, invoiceId);
      const page = await subscriptionExceptions(conn, founderA, sb.clock, target);
      expect(page.items).toEqual(report.exceptions);
      const statement = inspectMaker
        ? await makerSubscriptionStatement(conn, makerA, sb.clock, sb.fake.account, invoiceId) : null;
      return { report, statement };
    } finally { await conn.query('ROLLBACK'); conn.release(); }
  }

  function loseWebsiteReply() {
    const issue = gateway.charge.bind(gateway);
    vi.spyOn(gateway, 'charge').mockImplementationOnce(async request => {
      await issue(request);
      throw Error('lost');
    });
  }

  it.each([0, 1000])('QA1 shows confirmation %i ms after fallback while preserving payment time', async delay => {
    const { pay, invoiceId } = await renew();
    loseWebsiteReply();
    sb.clock.advance(7000);
    const effective = sb.clock.now().toISOString();
    const pending = await pay();
    expect(pending.status).toBe('pending');
    sb.clock.set(deadline);
    expect(await tx(c => runSubscriptionGrace(c, invoiceId, sb.clock, policy, sb.fake.account)))
      .toMatchObject({ status: 'pending', plan: 'basic' });
    sb.clock.advance(delay);
    const recorded = sb.clock.now().toISOString();
    expect((await reconcileSubscriptionWebsite(sb.deps.pool, pending.attemptId, sb.clock, gateway)).status).toBe('settled');
    expect((await finance(invoiceId)).attempts).toMatchObject([{ verified: true }]);
    const statement = await maker(invoiceId);
    expect(statement).toMatchObject({ plan: 'premium', invoices: [{ paidAt: effective }] });
    expect(statement.timeline).toContainEqual({ invoiceId, at: effective, status: 'paid' });
    const last = [{ at: deadline, status: 'fallback' }, { at: recorded, status: 'correction' }];
    const history = await tx(c => supportSubscriptionHistory(c, support, sb.clock, target));
    expect.soft(history.timeline.slice(-2)).toEqual(last);
    expect(statement.timeline.slice(-2)).toEqual(last.map(item => ({ invoiceId, ...item })));
  });

  it.each(['settled', 'pending'])('QA2/QA8 keeps the %s attempt when one-off consent is missing', async outcome => {
    const { pay, invoiceId } = await renew();
    if (outcome === 'pending') loseWebsiteReply();
    const receipt = await pay();
    expect(receipt.status).toBe(outcome);
    sb.clock.set(deadline);
    const [before] = (await finance(invoiceId)).attempts;
    const { report } = await restored(invoiceId, `CREATE TEMP VIEW subscription_consents AS
      SELECT * FROM public.subscription_consents WHERE terms#>>'{choice,action}' IS DISTINCT FROM 'invoice'`);
    expect.soft(report.attempts).toMatchObject([{ attemptId: receipt.attemptId, consentId: before.consentId,
      consentVersion: null, verified: false }]);
    expect(report.review).toBe(true);
    expect(report.exceptions.map(item => item.reason)).toEqual(outcome === 'pending'
      ? ['stale_consent', 'expired_uncertainty'] : ['stale_consent']);
    expect(report.exceptions.every(item => item.evidenceId === receipt.attemptId)).toBe(true);
  });

  async function deduction() {
    const { invoiceId, collect } = await renew(async () => { await (await sale(2200)).release(); });
    expect(await collect()).toMatchObject({ status: 'settled', remainingMinor: 201 });
    expect(await finance(invoiceId)).toMatchObject({ balanced: true, review: false, remainingAfterDeductionMinor: 201 });
    return invoiceId;
  }

  it.each([
    ['contradictory', `CREATE TEMP VIEW subscription_events AS
      SELECT id,source,event_ref,agreement_id,invoice_id,actor_id,kind,
        CASE WHEN source='subscription.earnings' AND kind='settled'
          THEN payload||'{"eligibleMinor":51999,"remainingMinor":50000}'::jsonb ELSE payload END AS payload,
        occurred_at,recorded_at FROM public.subscription_events`],
    ['missing', `CREATE TEMP VIEW audit_events AS
      SELECT * FROM public.audit_events WHERE action<>'subscription.earnings.settled'`],
  ])('QA3 withholds a balance with a %s audit receipt', async (_, view) => {
    const invoiceId = await deduction();
    const { report, statement } = await restored(invoiceId, view, true);
    expect.soft(report).toMatchObject({ review: true, balanced: false, remainingAfterDeductionMinor: null,
      attempts: [{ verified: false }], exceptions: [{ reason: 'allocation_mismatch' }] });
    expect(statement).toMatchObject({ eligibleMinor: null, deductions: [{ amountMinor: -1999, remainingMinor: null }],
      invoices: [{ review: true, remainingAfterDeductionMinor: null }] });
  });

  it('QA4 checks that the original availability signal backed the gross payable', async () => {
    const invoiceId = await deduction();
    for (const amount of [0, 1999]) {
      const { report } = await restored(invoiceId, `CREATE TEMP VIEW payout_signals AS
        SELECT s.* FROM public.payout_signals p CROSS JOIN LATERAL jsonb_populate_record(
          NULL::public.payout_signals, to_jsonb(p)||CASE WHEN p.kind='available'
            THEN jsonb_build_object('amount_minor',${amount}) ELSE '{}'::jsonb END) s`);
      expect(report).toMatchObject({ balanced: false, allocations: [{ verified: false }],
        exceptions: [{ reason: 'allocation_mismatch' }] });
    }
  });

  it('QA5 withholds live eligibility after the exact allocation hold is released', async () => {
    const invoiceId = await deduction();
    const [slice] = (await finance(invoiceId)).allocations;
    const holdRef = 'subscription-allocation:' + slice.allocationId;
    await tx(c => recordPayoutSignal(c, scope, { kind: 'release', reference: randomUUID(), holdRef,
      observedAt: sb.clock.now(), reason: 'synthetic' }));
    expect((await queue()).items).toMatchObject([{ invoiceId, reason: 'allocation_mismatch' }]);
    expect(await maker(invoiceId)).toMatchObject({ eligibleMinor: null, invoices: [{ review: true }],
      deductions: [{ amountMinor: -1999, remainingMinor: 201 }] });
    expect((await maker()).eligibleMinor).toBeNull();
  });

  it.each(['failed', 'canceled'])('QA6 keeps historical deductions after a %s website attempt', async outcome => {
    const { invoiceId, first, pay, collect } = await renew(async () => { await (await sale(5800)).release(); });
    const website: WebsiteGateway = gateway;
    vi.spyOn(website, 'charge').mockImplementationOnce(async request => ({
      ...request, evidenceRef: 'fake:declined', outcome, decidedAt: sb.clock.now().toISOString(),
    }));
    expect((await pay()).status).toBe('failed');
    await first.choose('earnings', invoiceId);
    expect(await collect()).toMatchObject({ status: 'settled', remainingMinor: 3801 });
    expect(await finance(invoiceId)).toMatchObject({ balanced: true, review: false, attempts: [
      { route: 'website', outcome: 'failed', verified: true }, { route: 'earnings', outcome: 'settled', verified: true },
    ] });
    const march = '2027-03-01T05:00:00.000Z';
    sb.clock.set(march);
    const third = await tx(c => materializeRenewal(c, first.agreementId, new Date(march), sb.clock, policy));
    if (third.status !== 'issued') throw Error(third.status);
    expect(await tx(c => collectRenewalEarnings(c, third.invoiceId, sb.clock, policy, sb.fake.account)))
      .toMatchObject({ status: 'settled', remainingMinor: 1802 });
    expect((await maker()).deductions).toMatchObject([
      { invoiceId: third.invoiceId, remainingMinor: 1802, amountMinor: -1999 },
      { invoiceId, remainingMinor: 3801, amountMinor: -1999 },
    ]);
    expect((await queue()).items).toEqual([]);
  });

  it('QA7 rejects a website success contradicting its observed outcome', async () => {
    const { pay, invoiceId } = await renew();
    const receipt = await pay();
    expect(receipt.status).toBe('settled');
    const { report } = await restored(invoiceId, `CREATE TEMP VIEW subscription_events AS
      SELECT id,source,event_ref,agreement_id,invoice_id,actor_id,kind,
        CASE WHEN source='subscription.website' AND kind='settled'
          THEN payload||'{"observed":"failed"}'::jsonb ELSE payload END AS payload,
        occurred_at,recorded_at FROM public.subscription_events`);
    expect(report).toMatchObject({ review: true, attempts: [{ verified: false }],
      exceptions: [{ reason: 'unmatched_success', evidenceId: receipt.attemptId }] });
  });

  it('QA9 rejects an extra allocation ID on a frozen payout item', async () => {
    await tx(c => recordPayoutCycle(c, scope, { version: 'weekly1', plan: 'premium', cadence: 'weekly',
      anchor: '2027-02-03', effectiveAt: new Date(jan), cutoffDaysBefore: 1, cutoffTime: '00:00',
      runTime: '09:00', minimumMinor: 1 }));
    const invoiceId = await deduction();
    sb.clock.set('2027-02-03T05:00:00.000Z');
    const scheduled = await api(sb, founderA, 'POST', '/v1/ops/payout-runs',
      { action: 'schedule', makerId, runDate: '2027-02-03' }, { idempotencyKey: randomUUID() });
    expect(scheduled.status).toBe(200);
    expect((await finance(invoiceId)).allocations).toMatchObject([{ verified: true, payoutMinor: 201 }]);
    const { report } = await restored(invoiceId, `CREATE TEMP VIEW payout_items AS
      SELECT s.* FROM public.payout_items p CROSS JOIN LATERAL jsonb_populate_record(
        NULL::public.payout_items, to_jsonb(p)||jsonb_build_object('subscription_allocation_ids',
          array_append(p.subscription_allocation_ids,'00000000-0000-4000-8000-000000000001'::uuid))) s`);
    expect(report).toMatchObject({ balanced: false, allocations: [{ verified: false }],
      exceptions: [{ reason: 'allocation_mismatch' }] });
  });

  it('QA10 denies replay under a replacement grant or a different signer', async () => {
    const { invoiceId, pay } = await renew();
    const db = sb.deps.pool;
    loseWebsiteReply();
    const pending = await pay();
    sb.clock.set(deadline);
    const grant = (at: string) => db.query(
      "INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)", [buyer1, marketId, at]);
    await grant(jan);
    const key = randomUUID();
    const input = { invoiceId, evidenceId: pending.attemptId, reason: 'expired_uncertainty', expectedVersion: 1,
      explanation: 'checking_consent' };
    const original = await explain(input, key, buyer1);
    expect(await explain(input, key, buyer1)).toEqual(original);
    await db.query(`UPDATE role_grants SET revoked_at=$2,revoked_by=$3,revoke_reason='synthetic'
      WHERE person_id=$1 AND role='FIN'`, [buyer1, sb.clock.now(), founderB]);
    await grant(sb.clock.now().toISOString());
    await expect(explain(input, key, buyer1)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(explain(input, key, founderA)).rejects.toMatchObject({ httpStatus: 409 });
    expect((await finance(invoiceId)).investigations).toHaveLength(1);
  });

  async function rejoin() {
    const quote = await tx(c => subscriptionQuote(c, makerA, sb.clock, policy.quote, randomUUID()));
    const acceptance = await tx(c => acceptSubscriptionQuote(c, makerA, sb.clock, policy, randomUUID(),
      { quote, accepted: true, route: 'website', agreementVersion: policy.agreementVersion }));
    const next = await enrollSubscription(sb.deps.pool, makerA, sb.clock, policy, randomUUID(),
      { acceptanceId: acceptance.id }, gateway.enrollment);
    expect(next.status).toBe('settled');
    return next.invoiceId;
  }

  it.each(['cancel', 'expire'])('QA11 counts food once across grace, %s and reactivation', async reason => {
    const { invoiceId, first } = await renew();
    await sale(1300, 73);
    if (reason === 'cancel') await first.choose('cancel');
    else {
      sb.clock.set(deadline);
      expect(await tx(c => runSubscriptionGrace(c, invoiceId, sb.clock, policy, sb.fake.account)))
        .toMatchObject({ status: 'expired' });
    }
    const end = sb.clock.now().toISOString();
    const until = '2028-01-01T05:00:00.000Z';
    const offer = { marketId, makerId: null, offerRef: randomUUID(), reason: 'synthetic' };
    const terms = { kind: 'paid', opensAt: feb, endsAt: until, qualifiesFrom: feb, qualifiesUntil: until,
      currency: 'USD', regularMinor: 2999, introMinor: 1999, introMonths: 3 };
    for (const action of ['draft', 'approve', 'publish']) {
      await tx(c => subscriptionOfferCommand(c, action === 'draft' ? founderA : founderB, sb.clock, randomUUID(),
        { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
    }
    const next = await rejoin();
    await sale(900, 61);
    expect(await finance(next)).toMatchObject({ startsAt: end, totals: { foodPayableMinor: 900, foodTaxMinor: 61 } });
    expect(await finance(invoiceId)).toMatchObject({ periods: [{ kind: 'grace', startsAt: feb, endsAt: end }],
      totals: { foodPayableMinor: 1300, foodTaxMinor: 73 } });
  });

  it('QA11 excludes a failed initial claim from the next paid term food and tax', async () => {
    const initial: FakeEnrollmentGateway = gateway.enrollment;
    vi.spyOn(initial, 'charge').mockImplementationOnce(async request => ({
      ...request, outcome: 'failed', evidenceRef: randomUUID(), decidedAt: request.startedAt,
    }));
    const failed = await enroll(sb, gateway);
    expect(failed.status).toBe('failed');
    sb.clock.advance(1000);
    const next = await rejoin();
    await sale(900, 61);
    expect(await finance(next)).toMatchObject({ totals: { foodPayableMinor: 900, foodTaxMinor: 61 } });
    expect(await finance(failed.invoiceId)).toMatchObject({ periods: [], totals: { foodPayableMinor: 0, foodTaxMinor: 0 } });
  });

  it.each(['settled', 'failed', 'canceled'])('QA12 keeps the choice conditional until %s', async result => {
    const { pay, invoiceId, first } = await renew();
    loseWebsiteReply();
    const pending = await pay();
    expect(pending.status).toBe('pending');
    sb.clock.set(deadline);
    const choice = { route: 'earnings', dueAt: '2027-03-01T05:00:00.000Z', amountMinor: 1999 };
    expect(await maker(invoiceId)).toMatchObject({ plan: 'basic', period: null,
      renewal: { ...choice, pendingReconciliation: true },
      invoices: [{ status: 'pending', currentRoute: 'website', collectedMinor: 0 }] });
    if (result === 'canceled') {
      await first.choose('cancel');
      expect((await maker(invoiceId)).renewal).toBeNull();
    }
    if (result === 'failed') {
      const website: WebsiteGateway = gateway;
      vi.spyOn(website, 'lookup').mockImplementationOnce(async request => ({
        ...request, evidenceRef: 'fake:declined', outcome: 'failed', decidedAt: request.startedAt,
      }));
    }
    const resolved = await reconcileSubscriptionWebsite(sb.deps.pool, pending.attemptId, sb.clock, gateway);
    expect(resolved.status).toBe(result === 'failed' ? 'failed' : 'settled');
    expect(await maker(invoiceId)).toMatchObject({ plan: result === 'failed' ? 'basic' : 'premium',
      renewal: result === 'settled' ? { ...choice, pendingReconciliation: false } : null });
  });

  it.each([
    ['amount_minor', 123], ['currency', 'GBP'], ['agreement_id', '00000000-0000-4000-8000-000000000001'],
  ])('QA13 keeps a restored attempt with the wrong %s visible and unverified', async (field, value) => {
    const { invoiceId, pay } = await renew();
    const receipt = await pay();
    expect(receipt.status).toBe('settled');
    const { report } = await restored(invoiceId, `CREATE TEMP VIEW subscription_attempts AS
      SELECT s.* FROM public.subscription_attempts t CROSS JOIN LATERAL jsonb_populate_record(
        NULL::public.subscription_attempts, to_jsonb(t)||CASE WHEN t.id='${receipt.attemptId}'
          THEN jsonb_build_object('${field}','${value}') ELSE '{}'::jsonb END) s`);
    expect(report).toMatchObject({ review: true, attempts: [{ attemptId: receipt.attemptId, verified: false }],
      exceptions: [{ reason: 'unmatched_claim', evidenceId: receipt.attemptId }] });
  });

  it('QA14 separates website grace from next month’s earnings choice and the live payout balance', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('website');
    await (await sale(2200)).release();
    sb.clock.set(feb);
    const bill = await tx(c => materializeRenewal(c, first.agreementId, new Date(feb), sb.clock, policy));
    if (bill.status !== 'issued') throw Error(bill.status);
    const { invoiceId } = bill;
    await first.choose('earnings');
    const reminder = await tx(c => runSubscriptionGrace(c, invoiceId, sb.clock, policy, sb.fake.account));
    expect(reminder).toMatchObject({ status: 'grace', route: 'website', eligibleMinor: 0, shortfallMinor: 1999 });
    expect(await maker(invoiceId)).toMatchObject({ eligibleMinor: 2200,
      renewal: { route: 'earnings', dueAt: '2027-03-01T05:00:00.000Z' },
      invoices: [{ status: 'grace', currentRoute: 'website', eligibleMinor: 0, shortfallMinor: 1999,
        deadlineAt: deadline, collectedMinor: 0 }] });
    await first.choose('earnings', invoiceId);
    expect((await maker(invoiceId)).invoices).toMatchObject([
      { currentRoute: 'earnings', eligibleMinor: 2200, shortfallMinor: 0, collectedMinor: 0 },
    ]);
    await first.choose('cancel');
    expect((await maker(invoiceId)).invoices).toMatchObject([
      { status: 'canceled', eligibleMinor: null, shortfallMinor: null },
    ]);
  });

  it('QA14 shows a manual shortfall after revocation and suppresses it on a pending claim', async () => {
    const { first, invoiceId, pay } = await renew(async () => { await (await sale(2200)).release(); });
    await first.choose('earnings', invoiceId);
    const preview = await tx(c => previewSubscriptionFunding(c, makerA, sb.clock, policy,
      { agreementId: first.agreementId, action: 'revoke' }));
    await tx(c => confirmSubscriptionFunding(c, makerA, sb.clock, policy, randomUUID(), { preview, accepted: true }));
    expect(await tx(c => runSubscriptionGrace(c, invoiceId, sb.clock, policy, sb.fake.account)))
      .toMatchObject({ status: 'grace', route: 'website', eligibleMinor: 0, shortfallMinor: 1999 });
    expect(await maker(invoiceId)).toMatchObject({ renewal: null, eligibleMinor: 2200,
      invoices: [{ currentRoute: 'website', eligibleMinor: 0, shortfallMinor: 1999 }] });
    loseWebsiteReply();
    expect((await pay()).status).toBe('pending');
    expect((await maker(invoiceId)).invoices).toMatchObject([
      { status: 'pending', currentRoute: 'website', eligibleMinor: null, shortfallMinor: null },
    ]);
  });

  it('QA14 shows the unpaid amount after a failed one-off payment until a dispute opens', async () => {
    const { invoiceId, pay } = await renew(async () => { await (await sale(2200)).release(); });
    const website: WebsiteGateway = gateway;
    vi.spyOn(website, 'charge').mockImplementationOnce(async request => ({
      ...request, evidenceRef: 'fake:declined', outcome: 'failed', decidedAt: request.startedAt,
    }));
    const receipt = await pay();
    expect(receipt.status).toBe('failed');
    expect(await maker(invoiceId)).toMatchObject({ eligibleMinor: 2200, renewal: { route: 'earnings' },
      invoices: [{ status: 'grace', currentRoute: 'website', eligibleMinor: 0, shortfallMinor: 1999 }] });
    vi.spyOn(website, 'lookup').mockImplementationOnce(async request => ({
      ...request, evidenceRef: 'fake:disputed', outcome: 'settled', decidedAt: request.startedAt,
    }));
    expect((await reconcileSubscriptionWebsite(sb.deps.pool, receipt.attemptId, sb.clock, gateway)).status).toBe('review');
    expect((await maker(invoiceId)).invoices).toMatchObject([
      { review: true, eligibleMinor: null, shortfallMinor: null },
    ]);
  });

  function restoredResult(attemptId: string, field: string, value: string | number) {
    return `CREATE TEMP VIEW subscription_results AS
      SELECT s.* FROM public.subscription_results r CROSS JOIN LATERAL jsonb_populate_record(
        NULL::public.subscription_results, to_jsonb(r)||CASE WHEN r.attempt_id='${attemptId}'
          THEN jsonb_build_object('${field}','${value}') ELSE '{}'::jsonb END) s`;
  }

  it.each([
    ['currency', 'GBP'], ['market_id', SANDBOX_IDS.markets.london], ['maker_id', CATALOG_IDS.makers.b],
    ['number', 2],
  ])('QA15 flags a result with a mismatched %s in both Finance readers', async (field, value) => {
    const { invoiceId, pay } = await renew();
    const receipt = await pay();
    expect(receipt.status).toBe('settled');
    const { report, statement } = await restored(invoiceId, restoredResult(receipt.attemptId, String(field), value), true);
    expect(report).toMatchObject({ review: true, balanced: false,
      attempts: [{ attemptId: receipt.attemptId, verified: false, journalId: null, resultId: null }] });
    expect(report.exceptions).toContainEqual(expect.objectContaining({
      invoiceId, evidenceId: receipt.attemptId, reason: 'unmatched_success',
    }));
    expect(statement?.invoices).toMatchObject([{ review: true, paidAt: null, collectedMinor: 0 }]);
  });

  it('QA15 withholds a result pointing at another maker’s invoice without hiding the attempt', async () => {
    const { invoiceId } = await enroll(sb, gateway);
    const { invoiceId: other } = await enroll(sb, gateway, { other: true });
    const [{ attemptId }] = (await finance(invoiceId)).attempts;
    const { report, statement } = await restored(invoiceId, restoredResult(attemptId, 'invoice_id', other), true);
    expect(report).toMatchObject({ review: true, balanced: false,
      attempts: [{ attemptId, verified: false, resultId: null, journalId: null }] });
    expect(report.exceptions).toContainEqual(expect.objectContaining({
      invoiceId, evidenceId: attemptId, reason: 'unmatched_success',
    }));
    expect(statement?.invoices).toMatchObject([{ review: true, paidAt: null, collectedMinor: 0 }]);
    expect(JSON.stringify([report, statement])).not.toContain(other);
  });

  it('QA15 withholds a deduction against a different attempt number', async () => {
    const invoiceId = await deduction();
    const [{ attemptId }] = (await finance(invoiceId)).attempts;
    const { report, statement } = await restored(invoiceId, restoredResult(attemptId, 'number', 2), true);
    expect(report).toMatchObject({ review: true, balanced: false, attempts: [{ attemptId, verified: false }],
      totals: { earningsDeductedMinor: 0 }, allocations: [{ verified: false }] });
    expect(report.exceptions).toContainEqual(expect.objectContaining({
      invoiceId, evidenceId: attemptId, reason: 'unmatched_success',
    }));
    expect(statement).toMatchObject({ deductions: [], eligibleMinor: null, invoices: [{ review: true }] });
  });

  it.each(['maker_id', 'attempt_id'])('QA15 retains a failed attempt with the wrong result %s', async field => {
    const { invoiceId, pay } = await renew();
    const website: WebsiteGateway = gateway;
    vi.spyOn(website, 'charge').mockImplementationOnce(async request => ({
      ...request, evidenceRef: 'fake:declined', outcome: 'failed', decidedAt: request.startedAt,
    }));
    const receipt = await pay();
    expect(receipt.status).toBe('failed');
    const value = field === 'maker_id' ? CATALOG_IDS.makers.b : randomUUID();
    const { report } = await restored(invoiceId, restoredResult(receipt.attemptId, field, value));
    expect(report).toMatchObject({ review: true, attempts: [{ attemptId: receipt.attemptId, verified: false }],
      exceptions: [{ invoiceId, reason: 'unmatched_claim', evidenceId: receipt.attemptId }] });
  });
});
