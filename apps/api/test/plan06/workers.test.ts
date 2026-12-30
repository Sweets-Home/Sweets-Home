import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { paySubscriptionWebsite, readSubscriptionTransition } from '../../src/modules/payments/subscriptions';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { claimJobs, completeJob, drainJobs, enqueueJob, runDueJobs } from '../../src/platform/jobs';
import { listNotifications } from '../../src/platform/notifications';
import {
  queueSubscriptionEligibility, queueSubscriptionSweep, subscriptionHandlers,
} from '../../src/platform/subscriptions';
import { ORDER_POLICY } from '../../src/policy';
import { checkoutOne, getOrderAs, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { createWorkerDeps } from '../../src/worker-deps';
import { freshSandbox } from '../helpers/sandbox';
import { makerId, policy, seed, world } from './benefits/world';
import { enroll, releaseEarnings, seedSecondMaker } from './workers/world';

const { makerA, makerB } = SANDBOX_IDS.people;
const jan = '2027-01-01T05:00:00.000Z';
const due = '2027-02-01T05:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';

describe('P06-14 · explicit isolated subscription worker', () => {
  let sb: Sandbox;
  let w: ReturnType<typeof world>;
  let gateway: FakeSubscriptionGateway;
  const worker = () => ({ ...sb.deps, subscriptionWorker: { version: 'sandbox-v1' as const, gateway, policy } });
  const poll = () => drainJobs(worker(), jobHandlers, { maxRounds: 60 });
  const sweep = (id = randomUUID(), size = 5) => queueSubscriptionSweep(worker(), id, size);
  const jobs = () => w.rows("SELECT * FROM jobs WHERE kind LIKE 'subscription.%' ORDER BY id");
  const notices = () => listNotifications(sb.deps.pool, makerA);
  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: jan }));
    await withTx(sb.deps.pool, async tx => {
      await seed(tx);
      await seedSecondMaker(tx);
    });
    w = world(sb);
    gateway = new FakeSubscriptionGateway(sb.clock);
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  it.each(['test', 'sandbox'] as const)('requires explicit capability on the registered %s worker', async APP_ENV => {
    const defaults = await createWorkerDeps({ ...sb.deps.config, APP_ENV }, sb.clock);
    try {
      expect(defaults.subscriptionWorker).toBeUndefined();
      await expect(queueSubscriptionSweep(defaults, randomUUID())).rejects.toThrow('subscription execution fenced');
      expect(await jobs()).toEqual([]);

      await sweep();
      const queued = await jobs();
      expect(queued).toHaveLength(2);
      expect(await runDueJobs(defaults, jobHandlers)).toBe(0);
      expect(await jobs()).toEqual(queued);

      const enabled = { ...defaults, subscriptionWorker: worker().subscriptionWorker };
      expect(await runDueJobs(enabled, jobHandlers)).toBe(2);
      expect(await jobs()).toMatchObject([
        { kind: 'subscription.sweep', status: 'done', attempts: 1 },
        { kind: 'subscription.sweep', status: 'done', attempts: 1 },
      ]);
    } finally {
      await defaults.pool.end();
    }
  });

  it('holds every new kind before LIMIT on disabled, stale, partial, spoofed, fenced and restored workers', async () => {
    const kinds = Object.keys(subscriptionHandlers);
    expect(kinds).toHaveLength(12);
    expect(kinds).toContain('subscription.reconcile');
    for (const kind of kinds) {
      expect(Object.getOwnPropertyDescriptor(jobHandlers, kind)?.value, kind).toBe(subscriptionHandlers[kind]);
    }
    const missing = Object.fromEntries(Object.entries(jobHandlers).filter(([k]) => !k.startsWith('subscription.')));
    expect(kinds.some(k => Object.hasOwn(missing, k))).toBe(false);
    const partial = { ...jobHandlers };
    delete partial['subscription.reconcile'];
    expect(await jobs()).toHaveLength(0);
    const now = sb.clock.now();
    for (const kind of [...kinds, 'subscription.future']) {
      await enqueueJob(sb.deps.pool, { kind, operationKey: randomUUID(), payload: {}, now, dueAt: now });
    }
    const before = await jobs();
    expect(await claimJobs(sb.deps.pool, { now })).toEqual([]);
    const deps = worker();
    const replaced = { ...jobHandlers, 'subscription.reconcile': vi.fn() };
    const restored = { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const },
      payments: new FencedPaymentProvider() };
    const lookup = vi.spyOn(gateway, 'lookup');
    for (const incompatible of [sb.deps, restored, { ...deps, payments: new FencedPaymentProvider() },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, subscriptionWorker: { ...deps.subscriptionWorker, gateway: { ...gateway } as FakeSubscriptionGateway } }]) {
      expect(await drainJobs(incompatible, jobHandlers)).toBe(0);
      await expect(queueSubscriptionSweep(incompatible, randomUUID())).rejects.toThrow();
    }
    expect(await drainJobs(deps, jobHandlers, { fenced: true })).toBe(0);
    expect(await drainJobs(deps, missing)).toBe(0);
    expect(await drainJobs(deps, partial)).toBe(0);
    expect(await drainJobs(deps, replaced)).toBe(0);
    expect(await drainJobs(deps, Object.create(jobHandlers))).toBe(0);
    expect(await drainJobs({ ...deps, subscriptionWorker: { ...deps.subscriptionWorker,
      version: 'sandbox-v0' as 'sandbox-v1' } }, jobHandlers)).toBe(0);
    expect(replaced['subscription.reconcile']).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(await listNotifications(restored.pool, makerA)).toEqual([]);
    const buyer = SANDBOX_IDS.people.buyer1;
    const paymentMethodRef = await setupPayment(sb, buyer);
    const checkout = await checkoutOne(sb, buyer, { paymentMethodRef, makerId,
      listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
    expect(checkout.status).toBe(201);
    sb.clock.advance(ORDER_POLICY.bufferMs);
    expect(await runDueJobs(restored, jobHandlers, { limit: 1 })).toBe(1);
    expect(await w.rows("SELECT FROM jobs WHERE kind='checkout.admit' AND status='done'")).toHaveLength(1);
    expect(await runDueJobs(restored, jobHandlers, { limit: 1 })).toBe(1);
    expect(await w.rows("SELECT FROM jobs WHERE kind='order.release_buffer' AND status='done'")).toHaveLength(1);
    expect((await getOrderAs(sb, buyer, checkout.body.orders[0].sellerOrderId)).body.status).toBe('maker_pending');
    expect(await jobs()).toEqual(before);
  });

  it('checkpoints one-row pages, schedules the original deadline and records only in-app Arabic messages', async () => {
    const first = await enroll(sb, gateway, { ar: true });
    await first.choose('earnings');
    const run = randomUUID();
    await expect(sweep(run, 101)).rejects.toThrow();
    await Promise.all([sweep(run, 1), sweep(run, 1)]);
    await poll();
    const kinds = (await notices()).map(n => n.kind);
    expect(kinds.sort()).toEqual(['subscription.activation', 'subscription.next_amount',
      'subscription.payment', 'subscription.route']);
    for (const n of await notices()) {
      expect(n.payload.locale).toBe('ar');
      expect(n.payload.message).toMatch(/[\u0600-\u06ff]/);
    }
    expect((await jobs()).filter(j => j.kind === 'subscription.sweep').length).toBeGreaterThan(2);
    expect(await w.rows("SELECT * FROM subscription_invoices WHERE kind='renewal'")).toHaveLength(0);
    sb.clock.set('2027-02-02T05:00:00Z');
    await Promise.all([poll(), poll()]);
    const [invoice] = await w.rows("SELECT * FROM subscription_invoices WHERE kind='renewal'");
    expect(invoice).toMatchObject({ amount_minor: 1999, deadline_at: new Date(deadline), due_at: new Date(due) });
    const shortfall = (await notices()).find(n => n.kind === 'subscription.shortfall');
    expect(shortfall.payload).toMatchObject({ locale: 'ar', shortfallMinor: 1999, currency: 'USD',
      deadlineLocal: '2027-02-04T00:00:00.000-05:00' });
    expect(shortfall.payload.message).toContain(shortfall.payload.deadlineLocal);
    sb.clock.set(deadline);
    await poll();
    await sweep();
    await poll();
    expect((await notices()).filter(n => n.kind === 'subscription.expiry')).toHaveLength(1);
    expect(await w.rows('SELECT * FROM subscription_attempts WHERE invoice_id=$1', [invoice.id])).toHaveLength(0);
    expect(await w.rows(`SELECT * FROM notifications WHERE channel<>'in_app'
      OR attempted_at IS NULL OR delivered_at IS NULL`)).toEqual([]);
    expect(await w.rows("SELECT * FROM jobs WHERE kind LIKE 'subscription.%' AND status<>'done'")).toEqual([]);
    expect(await listNotifications(sb.deps.pool, makerB)).toHaveLength(0);
  });

  it('processes an earnings release after a real food handoff once, suppressing a queued shortfall after payment', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('earnings');
    await sweep();
    await poll();
    sb.clock.set(due);
    await untilReminder();
    const reference = await releaseEarnings(sb);
    await Promise.all([queueSubscriptionEligibility(worker(), reference), queueSubscriptionEligibility(worker(), reference)]);
    await holdReminder();
    await Promise.all([poll(), poll()]);
    sb.clock.advance(60_001);
    await sweep();
    await poll();
    expect(await w.rows(`SELECT r.* FROM subscription_results r JOIN subscription_invoices i ON r.invoice_id=i.id
      WHERE i.kind='renewal' AND r.outcome='settled'`)).toHaveLength(1);
    expect(await w.rows("SELECT * FROM journals WHERE kind='subscription_collection'")).toHaveLength(2);
    expect((await notices()).filter(n => n.kind === 'subscription.shortfall')).toHaveLength(0);
    expect((await notices()).filter(n => n.kind === 'subscription.payment')).toHaveLength(2);
  });

  async function untilReminder() {
    for (let i = 0; i < 20; i++) {
      if ((await jobs()).some(j => j.kind === 'subscription.notice' && j.status === 'ready' && j.due_at <= sb.clock.now())) return;
      await runDueJobs(worker(), jobHandlers, { limit: 1 });
    }
    throw Error('missing reminder job');
  }

  async function holdReminder() {
    const r = await w.rows(`UPDATE jobs SET status='leased',lease_token=gen_random_uuid(),attempts=attempts+1,
      lease_expires_at=$1 WHERE kind='subscription.notice' AND status='ready' AND due_at<=$2 RETURNING id`,
    [new Date(+sb.clock.now() + 60_000), sb.clock.now()]);
    expect(r).toHaveLength(1);
  }

  it.each(['canceled', 'expired'] as const)('suppresses a lost website alert after the invoice is %s', async mode => {
    const first = await enroll(sb, gateway);
    await first.choose('website');
    await sweep();
    await poll();
    sb.clock.set(due);
    await untilReminder();
    await holdReminder();
    if (mode === 'canceled') {
      await first.choose('cancel');
      sb.clock.advance(60_001);
    } else sb.clock.set(deadline);
    await sweep();
    await poll();
    const messages = await notices();
    expect(messages.some(n => n.kind === 'subscription.website')).toBe(false);
    expect(messages.filter(n => n.kind === (mode === 'canceled' ? 'subscription.cancellation' : 'subscription.expiry'))).toHaveLength(1);
    expect(await w.rows('SELECT * FROM subscription_attempts')).toHaveLength(1);
  });

  describe('funding notices', () => {
    const transition = (id: string) => withTx(sb.deps.pool, tx => readSubscriptionTransition(tx, makerA, sb.clock, id));
    const routes = async () => (await notices()).filter(n => n.kind === 'subscription.route');

    describe('suppressed notice recovery', () => {
      const messages = async (topic: string) => (await notices()).filter(n => n.kind === 'subscription.' + topic);
      const delivery = async (event: string) => w.rows(`SELECT j.id,j.status,j.attempts FROM jobs j
        JOIN outbox o ON o.id::text=j.payload->>'id' WHERE j.kind='subscription.notice' AND o.aggregate_id=$1`, [event]);

      async function suppressReminder(route: 'earnings' | 'website') {
        const first = await enroll(sb, gateway, { ar: true });
        await first.choose(route);
        await sweep();
        await poll();
        sb.clock.set(due);
        await untilReminder();
        const [intent] = await w.rows("SELECT id,invoice_id FROM subscription_events WHERE kind='reminder'");
        const [job] = await delivery(intent.id);
        expect(job).toMatchObject({ status: 'ready', attempts: 0 });
        sb.clock.advance(2_000);
        await first.choose(route === 'earnings' ? 'website' : 'earnings', intent.invoice_id);
        await poll();
        expect(await delivery(intent.id)).toEqual([{ id: job.id, status: 'done', attempts: 1 }]);
        expect(await messages('shortfall')).toEqual([]);
        expect(await messages('website')).toEqual([]);
        return { first, intent, job };
      }

      it.each(['earnings', 'website'] as const)('recovers one live reminder when the invoice returns to %s', async route => {
        const { first, intent, job } = await suppressReminder(route);
        const topic = route === 'earnings' ? 'shortfall' : 'website';
        // Exercise both a delivered interim reminder and two choices between sweeps.
        if (route === 'earnings') {
          await sweep();
          await poll();
          expect(await messages('website')).toHaveLength(1);
          expect(await delivery(intent.id)).toEqual([{ id: job.id, status: 'done', attempts: 1 }]);
        }
        sb.clock.advance(2_000);
        await first.choose(route, intent.invoice_id);
        await Promise.all([sweep(), sweep()]);
        await Promise.all([poll(), poll()]);
        await sweep();
        await poll();
        expect(await messages(topic)).toMatchObject([{ eventKey: 'subscription.' + topic + ':' + intent.id,
          payload: { locale: 'ar', dueMinor: 1999, shortfallMinor: 1999, deadlineLocal: '2027-02-04T00:00:00.000-05:00' } }]);
        expect(await delivery(intent.id)).toEqual([{ id: job.id, status: 'done', attempts: 2 }]);
        expect(await w.rows('SELECT FROM subscription_attempts WHERE invoice_id=$1', [intent.invoice_id])).toEqual([]);
      });

      it('leaves the original exhausted reminder for investigation', async () => {
        const { first, intent, job } = await suppressReminder('website');
        await w.rows("UPDATE jobs SET attempts=max_attempts,status='dead' WHERE id=$1", [job.id]);
        await first.choose('website', intent.invoice_id);
        await sweep();
        await poll();
        expect(await messages('website')).toEqual([]);
        expect(await delivery(intent.id)).toEqual([{ id: job.id, status: 'dead', attempts: 8 }]);
      });

      it('catches up after a re-election races the original notice lease completion', async () => {
        const first = await enroll(sb, gateway);
        await first.choose('earnings');
        await first.choose('cancel');
        await sweep();
        await poll();
        await sweep();
        await poll();
        const [paid] = await w.rows("SELECT id FROM subscription_events WHERE kind='first_settled'");
        const [job] = await delivery(paid.id);
        expect(job).toMatchObject({ status: 'done', attempts: 1 });
        // Restore the instant after the sink transaction committed but before completeJob.
        const leaseToken = randomUUID();
        await w.rows(`UPDATE jobs SET status='leased',lease_token=$2,lease_expires_at=$3 WHERE id=$1`,
          [job.id, leaseToken, new Date(+sb.clock.now() + 60_000)]);
        sb.clock.advance(1_000);
        await first.choose('website');
        await sweep();
        await poll();
        expect(await messages('next_amount')).toEqual([]);
        expect(await delivery(paid.id)).toEqual([{ id: job.id, status: 'leased', attempts: 1 }]);
        expect(await completeJob(sb.deps.pool, { id: job.id, leaseToken }, sb.clock.now())).toBe(true);
        await sweep();
        await poll();
        expect(await messages('next_amount')).toHaveLength(1);
        expect(await delivery(paid.id)).toEqual([{ id: job.id, status: 'done', attempts: 2 }]);
      });

      it('recovers the paid period’s conditional amount after cancellation and a later re-election', async () => {
        const first = await enroll(sb, gateway);
        await first.choose('earnings');
        sb.clock.advance(1_000);
        await first.choose('cancel');
        await sweep();
        await poll();
        expect(await messages('next_amount')).toEqual([]);
        const [paid] = await w.rows("SELECT id FROM subscription_events WHERE kind='first_settled'");
        const [job] = await delivery(paid.id);
        expect(job).toMatchObject({ status: 'done', attempts: 1 });
        sb.clock.advance(1_000);
        await first.choose('website');
        await sweep();
        await poll();
        await sweep();
        await poll();
        expect(await messages('route')).toMatchObject([{ payload: { route: 'website' } }]);
        expect(await messages('next_amount')).toMatchObject([{ eventKey: 'subscription.next_amount:' + first.invoiceId,
          payload: { locale: 'en', amountMinor: 1999, currency: 'USD', dueLocal: '2027-02-01T00:00:00.000-05:00' } }]);
        expect(await delivery(paid.id)).toEqual([{ id: job.id, status: 'done', attempts: 2 }]);
        for (const topic of ['activation', 'payment', 'cancellation']) expect(await messages(topic)).toHaveLength(1);
        expect(await w.rows('SELECT FROM subscription_results')).toHaveLength(1);
      });
    });

    it('suppresses the standing route when the first sweep runs at final lapse without an invoice', async () => {
      const first = await enroll(sb, gateway);
      await first.choose('website');
      sb.clock.set(deadline);
      await sweep();
      await poll();
      expect(await transition(first.agreementId)).toMatchObject({ status: 'ended', futureRoute: null, activeInvoice: null });
      expect(await w.rows("SELECT FROM subscription_invoices WHERE kind='renewal'")).toEqual([]);
      expect(await routes()).toEqual([]);
      expect((await notices()).filter(n => n.kind === 'subscription.expiry')).toHaveLength(1);
    });

    it.each([0, 1])('rechecks the maker lock %i ms after the last valid instant before invoice issuance', async elapsed => {
      const first = await enroll(sb, gateway);
      await first.choose('website');
      sb.clock.set(due);
      const standing = await first.choose('earnings');
      sb.clock.set(deadline);
      sb.clock.advance(-1);
      expect(await transition(first.agreementId)).toMatchObject({ status: 'awaiting_invoice', activeInvoice: null,
        futureRoute: 'earnings', coverageEndsAt: due });
      // Deliver just this event while the due worker has yet to issue the invoice.
      const id = await w.event('subscription_funding.confirmed', standing.consentId);
      const now = sb.clock.now();
      await enqueueJob(sb.deps.pool, { kind: 'subscription.event', operationKey: 'subscription.event:' + id,
        payload: { id }, dueAt: now, now });
      await untilReminder();
      const blocker = await sb.deps.pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended('payout:'||$1,0))", [makerId]);
        const attempt = poll();
        let waiting = false;
        for (let i = 0; i < 200 && !waiting; i++) {
          waiting = !!(await blocker.query(`SELECT FROM pg_locks WHERE locktype='advisory' AND NOT granted
            AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount;
          if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
        }
        sb.clock.advance(elapsed);
        await blocker.query('COMMIT');
        await attempt;
        expect(waiting).toBe(true);
        expect((await jobs()).every(j => j.status === 'done')).toBe(true);
        expect(await routes()).toMatchObject(elapsed ? [] : [{ payload: { route: 'earnings', locale: 'en',
          effectiveLocal: '2027-03-01T00:00:00.000-05:00' } }]);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
    });

    it('drops a future election made during grace when delivery follows expiry', async () => {
      const first = await enroll(sb, gateway, { ar: true });
      await first.choose('earnings');
      await sweep();
      await poll();
      sb.clock.set(due);
      await poll();
      sb.clock.advance(2_000);
      await first.choose('website');
      expect(await transition(first.agreementId)).toMatchObject({ status: 'grace', futureRoute: 'website',
        activeInvoice: { route: 'earnings' } });
      sb.clock.set(deadline);
      await poll();
      await sweep();
      await poll();
      expect(await transition(first.agreementId)).toMatchObject({ status: 'ended', futureRoute: null, activeInvoice: null });
      expect(await routes()).toMatchObject([{ payload: { route: 'earnings', locale: 'ar' } }]);
    });

    it('announces the current Arabic route and next amount after re-election before the first sweep', async () => {
      const first = await enroll(sb, gateway, { ar: true });
      await first.choose('website');
      sb.clock.advance(1_000);
      await first.choose('cancel');
      sb.clock.advance(1_000);
      const standing = await first.choose('earnings');
      await sweep();
      await poll();
      expect(await transition(first.agreementId)).toMatchObject({ status: 'paid', futureRoute: 'earnings' });
      expect(await routes()).toMatchObject([{ eventKey: 'subscription.route:' + standing.consentId,
        payload: { route: 'earnings', locale: 'ar', message: expect.stringContaining('الأرباح المؤهلة') } }]);
      expect((await notices()).filter(n => n.kind === 'subscription.cancellation')).toEqual([]);
      expect((await notices()).filter(n => n.kind === 'subscription.next_amount')).toMatchObject([
        { payload: { locale: 'ar', amountMinor: 1999, currency: 'USD', dueLocal: '2027-02-01T00:00:00.000-05:00',
          message: expect.stringContaining('الدفعة التالية') } },
      ]);
    });

    it('suppresses a consumed one-use choice but allows a new invoice choice independent of future funding', async () => {
      const first = await enroll(sb, gateway);
      await first.choose('earnings');
      await sweep();
      await poll();
      sb.clock.set(due);
      await poll();
      const [invoice] = await w.rows("SELECT id FROM subscription_invoices WHERE kind='renewal'");
      sb.clock.advance(2_000);
      const choice = await first.choose('website', invoice.id);
      const receipt = await paySubscriptionWebsite(sb.deps.pool, makerA, sb.clock, policy, randomUUID(),
        { invoiceId: invoice.id, consentId: choice.consentId },
        { mode: 'fake', account: gateway.account, lookup: gateway.lookup.bind(gateway),
          charge: async request => ({ ...request, decidedAt: sb.clock.now().toISOString(),
            evidenceRef: 'fake:' + randomUUID(), outcome: 'failed' }) });
      expect(receipt.status).toBe('failed');
      sb.clock.advance(5_000);
      await sweep();
      await poll();
      expect(await transition(first.agreementId)).toMatchObject({ status: 'grace', canStillSettle: 'manual',
        futureRoute: 'earnings', activeInvoice: { invoiceId: invoice.id, route: null } });
      expect(await routes()).toMatchObject([{ payload: { route: 'earnings', locale: 'en' } }]);
      const retry = await first.choose('website', invoice.id);
      const future = await first.choose('earnings');
      await sweep();
      await poll();
      const messages = await routes();
      expect(messages).toHaveLength(3);
      expect(messages).toContainEqual(expect.objectContaining({ eventKey: 'subscription.route:' + retry.consentId,
        payload: expect.objectContaining({ message: expect.stringContaining('This invoice uses website payment') }) }));
      expect(messages).toContainEqual(expect.objectContaining({ eventKey: 'subscription.route:' + future.consentId,
        payload: expect.objectContaining({ message: expect.stringContaining('Future renewals use eligible earnings') }) }));
      expect(await w.rows('SELECT FROM subscription_attempts WHERE invoice_id=$1', [invoice.id])).toHaveLength(1);
    });

    it('keeps next amount suppressed if the latest standing choice cancels renewal', async () => {
      const first = await enroll(sb, gateway);
      await first.choose('website');
      await first.choose('cancel');
      await sweep();
      await poll();
      expect((await notices()).map(n => n.kind).sort()).toEqual([
        'subscription.activation', 'subscription.cancellation', 'subscription.payment',
      ]);
    });
  });

  it('starts and ends a dated grant without any charge, debt or fictitious payment', async () => {
    const grant = await enroll(sb, gateway, { grant: true });
    expect(grant.status).toBe('granted');
    await sweep();
    await poll();
    expect(await notices()).toEqual([]);
    sb.clock.set(due);
    await poll();
    expect((await notices()).map(n => n.kind)).toEqual(['subscription.activation']);
    sb.clock.set('2027-03-01T05:00:00Z');
    await poll();
    await sweep();
    await poll();
    expect((await notices()).map(n => n.kind)).toEqual(['subscription.expiry', 'subscription.activation']);
    expect(await w.rows('SELECT * FROM subscription_invoices')).toHaveLength(1);
    expect(await w.rows('SELECT * FROM subscription_attempts')).toEqual([]);
    expect(await w.rows("SELECT * FROM subscription_events WHERE kind='fallback'")).toHaveLength(1);
  });

  it.each(['reminder', 'future route'])('rolls back a %s that crossed its exact deadline while waiting for the local sink', async kind => {
    const first = await enroll(sb, gateway);
    await first.choose('website');
    await sweep();
    await poll();
    sb.clock.set(due);
    if (kind === 'future route') {
      await poll();
      await first.choose('earnings');
      await sweep();
    }
    await untilReminder();
    sb.clock.set(deadline);
    sb.clock.advance(-1);
    const blocker = await sb.deps.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE notifications IN SHARE MODE');
      const attempt = poll();
      let waiting = false;
      for (let i = 0; i < 200 && !waiting; i++) {
        waiting = !!(await blocker.query(`SELECT FROM pg_locks WHERE relation='notifications'::regclass
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT granted`)).rowCount;
        if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
      }
      sb.clock.advance(1);
      await blocker.query('COMMIT');
      await attempt;
      expect(waiting).toBe(true);
      expect((await jobs()).some(j => j.kind === 'subscription.notice' &&
        j.status === 'ready' && j.last_error === 'subscription alert outdated')).toBe(true);
      sb.clock.advance(10_000);
      await poll();
      if (kind === 'future route') {
        expect((await notices()).filter(n => n.kind === 'subscription.route' && n.payload.route === 'earnings')).toEqual([]);
      } else {
        expect((await notices()).filter(n => n.kind === 'subscription.website')).toEqual([]);
      }
      expect((await notices()).filter(n => n.kind === 'subscription.expiry')).toHaveLength(1);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });

  it('looks up a lost response outside all payout and job locks and replays a crash after commit', async () => {
    const first = await enroll(sb, gateway, { lost: true });
    expect(first.status).toBe('reconcile');
    const lookup = gateway.lookup.bind(gateway);
    const verify = vi.spyOn(gateway, 'lookup').mockImplementation(async request => {
      await w.tx(async tx => {
        const result = await tx.query(`SELECT pg_try_advisory_xact_lock(hashtextextended('payout:'||$1,0)) AS free`, [makerId]);
        if (!result.rows[0].free) throw Error('payout locked');
        await tx.query("SELECT FROM jobs WHERE kind='subscription.reconcile' FOR UPDATE NOWAIT");
      });
      return lookup(request);
    });
    const charge = vi.spyOn(gateway, 'charge');
    await sweep();
    await poll();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(await w.rows('SELECT * FROM subscription_results')).toHaveLength(1);
    const alreadySent = await notices();
    expect(alreadySent.length).toBeGreaterThan(0);
    const crashed = await w.rows(`UPDATE jobs SET status='leased',lease_token=gen_random_uuid(),lease_expires_at=$1
      WHERE kind IN ('subscription.reconcile','subscription.notice') AND status='done' RETURNING id`, [sb.clock.now()]);
    const before = await jobs();
    expect(await drainJobs(sb.deps, jobHandlers)).toBe(0);
    expect(await jobs()).toEqual(before);
    expect(await poll()).toBe(crashed.length);
    expect(await notices()).toEqual(alreadySent);
    expect(await w.rows("SELECT * FROM journals WHERE kind='subscription_collection'")).toHaveLength(1);
    expect(await w.rows('SELECT * FROM subscription_periods')).toHaveLength(1);
    expect(charge).not.toHaveBeenCalled();
  });

  it('isolates an unknown lookup through retry exhaustion from another maker on the next page', async () => {
    await enroll(sb, new FakeSubscriptionGateway(sb.clock), { lost: true });
    await enroll(sb, gateway, { other: true });
    await sweep(randomUUID(), 1);
    await poll();
    expect((await listNotifications(sb.deps.pool, makerB)).map(n => n.kind)).toContain('subscription.activation');
    for (let i = 1; i < 8; i++) {
      sb.clock.advance(600_000);
      await poll();
    }
    const [dead] = (await jobs()).filter(j => j.kind === 'subscription.reconcile' && j.status === 'dead');
    expect(dead).toMatchObject({ attempts: 8, max_attempts: 8 });
    await sweep();
    await poll();
    expect(await w.rows('SELECT * FROM subscription_results')).toHaveLength(1);
    expect(await w.rows('SELECT * FROM subscription_attempts')).toHaveLength(2);
    expect(await notices()).toEqual([]);
  });

  it('reconciles an on-time website renewal after the deadline without another charge or stale expiry', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('website');
    await sweep();
    await poll();
    sb.clock.set(due);
    await poll();
    const [invoice] = await w.rows("SELECT id FROM subscription_invoices WHERE kind='renewal'");
    const [alert] = (await notices()).filter(n => n.kind === 'subscription.website');
    expect(alert.payload).toMatchObject({ locale: 'en', dueMinor: 1999, shortfallMinor: 1999 });
    expect(alert.payload.message).toContain('2027-02-04T00:00:00.000-05:00');
    sb.clock.advance(1000);
    const consent = await first.choose('website', invoice.id);
    const charge = vi.spyOn(gateway, 'charge');
    const receipt = await paySubscriptionWebsite(sb.deps.pool, makerA, sb.clock, policy, randomUUID(),
      { invoiceId: invoice.id, consentId: consent.consentId },
      { account: gateway.account, mode: 'fake', charge: async request => {
        await gateway.charge(request);
        throw Error('lost reply');
      }, lookup: gateway.lookup.bind(gateway) });
    expect(receipt.status).toBe('pending');
    sb.clock.set(deadline);
    await sweep();
    await poll();
    sb.clock.advance(60_001);
    await sweep();
    await poll();
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await w.rows('SELECT * FROM subscription_attempts WHERE invoice_id=$1', [invoice.id])).toHaveLength(1);
    expect(await w.rows('SELECT * FROM subscription_periods WHERE invoice_id=$1', [invoice.id])).toHaveLength(1);
    expect(await w.rows("SELECT * FROM subscription_events WHERE kind='correction'")).toHaveLength(1);
    expect((await notices()).filter(n => n.kind === 'subscription.payment')).toHaveLength(2);
    expect((await notices()).filter(n => n.kind === 'subscription.expiry')).toHaveLength(0);
  });

  it('lets a paid term end without an election and deduplicates the end notice', async () => {
    await enroll(sb, gateway);
    await sweep();
    await poll();
    sb.clock.set(due);
    await poll();
    await sweep();
    await poll();
    expect(await w.rows('SELECT * FROM subscription_invoices')).toHaveLength(1);
    expect((await notices()).filter(n => n.kind === 'subscription.expiry')).toHaveLength(1);
  });

  it('rechecks the closed local week through the committed projection outbox ID exactly once', async () => {
    sb.clock.set('2026-12-07T15:00:00Z');
    await w.five();
    sb.clock.set('2026-12-10T18:00:00Z');
    await w.enroll();
    sb.clock.set('2026-12-14T15:00:00Z');
    const monday = '2026-12-07';
    const closed = await w.close(monday);
    await w.price(monday, closed);
    await sweep();
    await poll();
    await sweep();
    await poll();
    const rows = await w.rows(`SELECT r.id FROM tier_recalculations r JOIN outbox o ON o.id::text=r.trigger_event
      WHERE o.event_type='subscription.entitlement_recheck_requested'`);
    expect(rows).toHaveLength(1);
    expect(await w.rows("SELECT * FROM jobs WHERE kind='subscription.recheck' AND status='done'")).toHaveLength(1);
  });
});
