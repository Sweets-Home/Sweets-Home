import { randomUUID } from 'node:crypto';
import { Subscriptions } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { lockPayoutScope } from '../../src/modules/ledger/payouts/inputs';
import { makerInvoiceDetail } from '../../src/modules/ledger/subscription-statement';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import type { WebsiteGateway } from '../../src/modules/payments/provider';
import {
  collectRenewalEarnings, materializeRenewal, paySubscriptionWebsite, reconcileSubscriptionWebsite,
} from '../../src/modules/payments/subscriptions';
import type { Sandbox } from '../../src/sandbox/driver';
import { SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshSandbox } from '../helpers/sandbox';
import { makerId, policy, seed } from '../plan06/benefits/world';
import { enroll, seedSecondMaker } from '../plan06/workers/world';
import { prepare } from './partial-refunds/fixture';

const { makerA, makerB } = SANDBOX_IDS.people;
const scope = { makerId, marketId: SANDBOX_IDS.markets.pilot, currency: 'USD' };
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';

describe('P06-15A · maker invoice detail', () => {
  let sb: Sandbox;
  let gateway: FakeSubscriptionGateway;
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const read = (c: Tx, id: string, person: string = makerA) =>
    makerInvoiceDetail(c, person, sb.clock, policy, sb.fake.account, id);
  const detail = (id: string, person: string = makerA) => tx(async c => {
    const result = await read(c, id, person);
    const parsed = Subscriptions.Invoice.parse(result);
    expect(parsed.owner).toEqual({ ...scope, actorId: makerA });
    expect(parsed.invoice.invoiceId).toBe(id);
    expect(parsed.agreement.agreementId).toBe(parsed.invoice.agreementId);
    expect(JSON.stringify(parsed)).not.toMatch(/fake:|evidenceRef|journalId|providerRef|requestRef/);
    return parsed.invoice;
  });

  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: jan }));
    gateway = new FakeSubscriptionGateway(sb.clock);
    await tx(async c => { await seed(c); await seedSecondMaker(c); });
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  async function sale(amountMinor: number) {
    const order = await prepare(sb, [{ unitPriceMinor: Math.round(amountMinor / 0.84), quantity: 1 }], 0, 0, 0);
    await order.complete();
    const { rows: [p] } = await sb.deps.pool.query(
      'SELECT id,amount_minor FROM payables WHERE seller_order_id=$1', [order.orderId]);
    expect(p.amount_minor).toBe(amountMinor);
    sb.clock.advance(60_000);
    return () => tx(c => recordPayoutSignal(c, scope, {
      kind: 'available', reference: randomUUID(), observedAt: sb.clock.now(), payableId: p.id, amountMinor,
    }));
  }

  async function renew(earnings = false) {
    const first = await enroll(sb, gateway);
    const consent = await first.choose('earnings');
    const release = earnings ? await sale(1300) : null;
    if (earnings) await (await sale(900))();
    sb.clock.set(feb);
    const bill = await tx(c => materializeRenewal(c, first.agreementId, new Date(feb), sb.clock, policy));
    if (bill.status !== 'issued') throw Error(bill.status);
    const id = bill.invoiceId;
    const choose = () => first.choose('website', id);
    const pay = (consentId: string) => paySubscriptionWebsite(sb.deps.pool, makerA, sb.clock, policy, randomUUID(),
      { invoiceId: id, consentId }, gateway);
    return { id, first, consent, release, choose, pay };
  }

  it('isolates the first invoice by authenticated maker and keeps the historical receipt', async () => {
    const { id, first } = await renew();
    const receipt = await detail(first.invoiceId);
    expect(receipt).toMatchObject({ kind: 'first', month: 0, status: 'paid', websiteMinor: 1999,
      earningsDeductedMinor: 0, actions: [], websiteConsent: null,
      collection: { status: 'settled', route: 'website', invoiceId: first.invoiceId } });
    expect(receipt.collection!.settlementId).toBeTruthy();
    await expect(detail(id, makerB)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(detail(first.invoiceId, makerB)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(detail('invalid')).rejects.toMatchObject({ httpStatus: 404 });
    await expect(detail(randomUUID())).rejects.toMatchObject({ httpStatus: 404 });
    await expect(detail(id, 'invalid')).rejects.toMatchObject({ httpStatus: 401 });
  });

  it('uses the grant calendar without inferring a payment or consent', async () => {
    const { invoiceId } = await enroll(sb, gateway, { grant: true, ar: true });
    const scheduled = await detail(invoiceId);
    expect(scheduled).toMatchObject({ kind: 'grant', status: 'scheduled', month: 0, dueMinor: 0,
      actions: [], collection: null, websiteConsent: null });
    sb.clock.set(feb);
    const active = await detail(invoiceId);
    expect(active.status).toBe('grant');
    expect(active.version).toBeGreaterThan(scheduled.version);
    sb.clock.set('2027-03-01T05:00:00.000Z');
    const ended = await detail(invoiceId);
    expect(ended.status).toBe('expired');
    expect(ended.version).toBeGreaterThan(active.version);
  });

  it('shows F9 and a single earnings deduction with the original remaining balance', async () => {
    const { id, consent, release } = await renew(true);
    const grace = await detail(id);
    expect(grace).toMatchObject({ status: 'grace', month: 1, dueMinor: 1999, eligibleMinor: 900,
      shortfallMinor: 1099, collectedMinor: 0, currentRoute: 'earnings', collection: null,
      deadlineAt: deadline, deadlineLocal: '2027-02-04T00:00:00.000-05:00', actions: ['choose-invoice'] });
    expect(await detail(id)).toEqual(grace);
    await release!();
    await tx(c => collectRenewalEarnings(c, id, sb.clock, policy, sb.fake.account));
    const paid = await detail(id);
    expect(paid).toMatchObject({ status: 'paid', currentRoute: null, earningsDeductedMinor: 1999,
      websiteMinor: 0, remainingAfterDeductionMinor: 201, actions: [], shortfallMinor: 0,
      collection: { status: 'settled', route: 'earnings', consentId: consent.consentId } });
    expect(paid.version).toBeGreaterThan(grace.version);
  });

  it('keeps an unused invoice election distinct from a future preference, then spends it once', async () => {
    const { id, first, choose, pay } = await renew();
    const before = await detail(id);
    await first.choose('website');
    expect((await detail(id)).websiteConsent).toBeNull();
    const { consentId } = await choose();
    const chosen = await detail(id);
    expect(chosen).toMatchObject({ currentRoute: 'website', eligibleMinor: 0, shortfallMinor: 1999,
      websiteConsent: { consentId, invoiceId: id, expectedAttempt: 0, route: 'website' } });
    expect(chosen.actions).toContain('web-payment');
    expect(chosen.version).toBeGreaterThan(before.version);
    const charge = gateway.charge.bind(gateway);
    vi.spyOn(gateway, 'charge').mockImplementationOnce(async request => { await charge(request); throw Error('lost'); });
    const receipt = await pay(consentId);
    const pending = await detail(id);
    expect(pending).toMatchObject({ status: 'pending', actions: [], websiteConsent: null,
      collection: { status: 'pending', consentId, attemptId: receipt.attemptId } });
    expect(pending.version).toBeGreaterThan(chosen.version);
    await reconcileSubscriptionWebsite(sb.deps.pool, receipt.attemptId, sb.clock, gateway);
    const paid = await detail(id);
    expect(paid).toMatchObject({ status: 'paid', actions: [], websiteConsent: null,
      collection: { status: 'settled', consentId, attemptId: receipt.attemptId }, websiteMinor: 1999,
      earningsDeductedMinor: 0, eligibleMinor: null, shortfallMinor: 0 });
    expect(paid.version).toBeGreaterThan(pending.version);
    expect(gateway.charge).toHaveBeenCalledTimes(1);
  });

  it('marks an unanswered first charge for review at quote expiry, with a new revision', async () => {
    const snapshots: Subscriptions.InvoiceLine[] = [];
    vi.spyOn(gateway.enrollment, 'charge').mockImplementationOnce(async request => {
      snapshots.push(await detail(request.invoiceId));
      sb.clock.advance(policy.quote.ttlMs);
      snapshots.push(await detail(request.invoiceId));
      return undefined;
    });
    const { invoiceId } = await enroll(sb, gateway, { lost: true });
    const [open, held] = snapshots;
    expect(open).toMatchObject({ kind: 'first', status: 'pending', actions: [], review: false,
      collection: { status: 'pending', settlementId: null } });
    expect(held).toMatchObject({ status: 'pending', review: true, actions: [], websiteConsent: null,
      collection: { status: 'review', settlementId: null } });
    expect(held.version).toBeGreaterThan(open.version);
    expect(await detail(invoiceId)).toMatchObject({ status: 'pending', review: true, actions: [],
      collection: { status: 'review', settlementId: null } });
  });

  it('requires fresh consent after a decline and suppresses all actions under review', async () => {
    const { id, choose, pay } = await renew();
    const first = await choose();
    const website: WebsiteGateway = gateway;
    vi.spyOn(website, 'charge').mockImplementationOnce(async request => ({
      ...request, evidenceRef: 'fake:declined', outcome: 'failed', decidedAt: request.startedAt,
    }));
    const receipt = await pay(first.consentId);
    const failed = await detail(id);
    expect(failed).toMatchObject({ status: 'grace', actions: ['choose-invoice'], websiteConsent: null,
      collection: { status: 'failed', consentId: first.consentId, settlementId: null } });
    const next = await choose();
    const retry = await detail(id);
    expect(retry.websiteConsent).toMatchObject({ expectedAttempt: 1, consentId: next.consentId });
    expect(retry.version).toBeGreaterThan(failed.version);
    vi.spyOn(website, 'lookup').mockImplementationOnce(async request => ({
      ...request, evidenceRef: 'fake:disputed', outcome: 'settled', decidedAt: request.startedAt,
    }));
    await reconcileSubscriptionWebsite(sb.deps.pool, receipt.attemptId, sb.clock, gateway);
    const held = await detail(id);
    expect(held).toMatchObject({ review: true, actions: [], websiteConsent: null,
      eligibleMinor: null, shortfallMinor: null, collection: { status: 'failed' } });
    expect(held.version).toBeGreaterThan(retry.version);
  });

  it('refuses an unverified one-off consent, changed terms or incomplete receipt', async () => {
    const { id, first, choose } = await renew();
    await choose();
    await expect(tx(c => makerInvoiceDetail(c, makerA, sb.clock,
      { ...policy, agreementVersion: 'changed' }, sb.fake.account, id))).rejects.toMatchObject({ httpStatus: 409 });
    const c = await sb.deps.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`CREATE TEMP VIEW audit_events AS SELECT * FROM public.audit_events
        WHERE action<>'subscription_funding.confirmed' OR after#>>'{choice,action}'<>'invoice'`);
      await expect(read(c, id)).rejects.toMatchObject({ httpStatus: 409 });
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query(`CREATE TEMP VIEW postings AS SELECT * FROM public.postings
        WHERE account<>'revenue:subscription'`);
      await expect(read(c, first.invoiceId)).rejects.toMatchObject({ httpStatus: 409 });
      await expect(read(c, id)).rejects.toMatchObject({ httpStatus: 409 });
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('observes a cancellation before exposing a stale action', async () => {
    const { id, first, choose } = await renew();
    await choose();
    const before = await detail(id);
    await first.choose('cancel');
    const after = await detail(id);
    expect(after).toMatchObject({ status: 'canceled', actions: [], websiteConsent: null, currentRoute: null });
    expect(after.version).toBeGreaterThan(before.version);
  });

  it('samples the grace deadline after the maker wait and rejects a stale transaction snapshot', async () => {
    const { id, choose } = await renew();
    await choose();
    const before = await detail(id);
    const c = await sb.deps.pool.connect();
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await expect(read(c, id)).rejects.toMatchObject({ httpStatus: 409 });
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await lockPayoutScope(c, scope);
      const pending = detail(id);
      const { rows: [{ pid }] } = await c.query('SELECT pg_backend_pid() AS pid');
      await vi.waitFor(async () => expect((await sb.deps.pool.query(
        'SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount).toBe(1),
      { timeout: 5000 });
      sb.clock.set(deadline);
      await c.query('COMMIT');
      const after = await pending;
      expect(after).toMatchObject({ status: 'expired', actions: [], websiteConsent: null, currentRoute: null });
      expect(after.version).toBeGreaterThan(before.version);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});
