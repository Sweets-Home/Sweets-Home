import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRestoreDrill } from '../../scripts/restore-drill';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { allocationEvidence } from '../../src/modules/ledger/payouts/subscription-earnings/evidence';
import { reprice } from '../../src/modules/ledger/tiers/recompute';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { collectRenewalEarnings, materializeRenewal } from '../../src/modules/payments/subscriptions';
import * as controls from '../../src/ops/control-totals';
import { captureSubscriptionState } from '../../src/ops/subscription-restore';
import { drainJobs, runDueJobs } from '../../src/platform/jobs';
import { queueSubscriptionSweep, subscriptionHandlers } from '../../src/platform/subscriptions';
import { checkoutOne, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshSandbox } from '../helpers/sandbox';
import { prepare } from '../payments/partial-refunds/fixture';
import { makerId, policy, seed, world } from './benefits/world';
import { enroll } from './workers/world';

// Inject faults into the throwaway copy only, during the existing food totals check.
function onCopy(change: (copy: pg.Pool) => Promise<void>) {
  const totals = controls.controlTotals;
  vi.spyOn(controls, 'controlTotals').mockImplementationOnce(totals).mockImplementationOnce(async copy => {
    if (!(copy instanceof pg.Pool)) throw Error('expected the restored pool');
    expect((await copy.query(`SELECT current_database() ~ '^sah_restore_[a-f0-9]{24}$' AS restored`)).rows)
      .toEqual([{ restored: true }]);
    await change(copy);
    return totals(copy);
  });
}

describe('P06-14B · subscription evidence on an isolated PostgreSQL restore', () => {
  const scope = { makerId, marketId: SANDBOX_IDS.markets.pilot, currency: 'USD' };
  let sb: Sandbox;
  let paid: Awaited<ReturnType<typeof enroll>>;

  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: '2027-01-01T05:00:00Z' }));
    const { pool } = sb.deps;
    await withTx(pool, seed);
    const gateway = new FakeSubscriptionGateway(sb.clock);
    const worker = { ...sb.deps, subscriptionWorker: { version: 'sandbox-v1' as const, gateway, policy } };
    const handlers = { ...jobHandlers, ...subscriptionHandlers };
    paid = await enroll(sb, gateway, { ar: true });
    expect(paid.status).toBe('settled');
    await queueSubscriptionSweep(worker, randomUUID());
    await drainJobs(worker, handlers);
    expect((await pool.query(`SELECT FROM notifications WHERE kind LIKE 'subscription.%'
      AND channel='in_app' AND attempted_at IS NOT NULL AND delivered_at IS NOT NULL`)).rowCount).toBe(3);

    // Stop after routing a real funding change, before delivering its notice.
    await paid.choose('website');
    await queueSubscriptionSweep(worker, randomUUID());
    await runDueJobs(worker, handlers);
    await runDueJobs(worker, handlers);
    // Child processes use wall time. Make the notice overdue and the renewal lease
    // reclaimable independently of that clock, with identical queue timestamps.
    expect((await pool.query(`UPDATE jobs SET due_at='2000-01-01Z', updated_at='2000-01-01Z'
      WHERE kind='subscription.notice' AND status='ready'`)).rowCount).toBe(1);
    expect((await pool.query(`UPDATE jobs SET status='leased', attempts=2, lease_token=gen_random_uuid(),
      lease_expires_at='2000-01-01Z', due_at='2000-01-01Z', updated_at='2000-01-01Z'
      WHERE kind='subscription.due' AND status='ready'`)).rowCount).toBe(1);
  });

  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  async function settleFromEarnings() {
    const { clock, deps: { pool } } = sb;
    await paid.choose('earnings');
    const sale = await prepare(sb, [{ unitPriceMinor: 5000, quantity: 1 }], 0, 0, 0);
    await sale.complete();
    const { rows: [payable] } = await pool.query(
      'SELECT id,amount_minor,eligible_at FROM payables WHERE seller_order_id=$1', [sale.orderId]);
    expect(payable.amount_minor).toBe(4200);
    await withTx(pool, tx => recordPayoutSignal(tx, scope, { kind: 'available', reference: randomUUID(),
      payableId: payable.id, observedAt: payable.eligible_at, amountMinor: payable.amount_minor }));
    clock.set('2027-02-01T05:00:00Z');
    const renewal = await withTx(pool, tx => materializeRenewal(tx, paid.agreementId, clock.now(), clock, policy));
    if (renewal.status !== 'issued') throw Error(renewal.status);
    expect(await withTx(pool, tx => collectRenewalEarnings(tx, renewal.invoiceId, clock, policy, sb.fake.account)))
      .toMatchObject({ status: 'settled', remainingMinor: 2201 });
    return payable.id;
  }

  async function queueFoodWork() {
    const buyer = SANDBOX_IDS.people.buyer1;
    const paymentMethodRef = await setupPayment(sb, buyer);
    expect((await checkoutOne(sb, buyer, { makerId, paymentMethodRef,
      listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 })).status).toBe(201);
    expect((await sb.deps.pool.query(`UPDATE jobs SET due_at='2000-01-01Z'
      WHERE kind='checkout.admit' AND status='ready'`)).rowCount).toBe(1);
  }

  it('preserves paid coverage, receipts, ready and expired work through both fenced processes', async () => {
    await queueFoodWork();
    const { rows: [jobs] } = await sb.deps.pool.query(`SELECT count(*) AS n FROM jobs WHERE kind LIKE 'subscription.%'`);
    // A separate connection commits after pg_export_snapshot, before the drill
    // reads subscriptions. It must not change either side of the comparison.
    const totals = controls.controlTotals;
    vi.spyOn(controls, 'controlTotals').mockImplementationOnce(async source => {
      expect((await sb.deps.pool.query(`UPDATE jobs SET attempts=attempts+1
        WHERE kind='subscription.due' AND status='leased'`)).rowCount).toBe(1);
      return totals(source);
    });
    const evidence = await runRestoreDrill(sb.deps.config);
    expect(evidence).toMatchObject({
      pass: true, cleanStop: true, externalJobsChanged: false, differences: [],
      subscriptions: { archiveMatches: true, afterPollsMatch: true, counts: {
        jobs: jobs.n, inAppReceipts: 3, paidPeriods: 1, invoices: 1, attempts: 1, results: 1, journals: 1, postings: 2,
      } },
      api: { health: true, outboundAttempts: 0, adapterAttempts: 0 },
      worker: { outboundAttempts: 0, adapterAttempts: 0 },
    });
    expect(evidence.api!.workerPolls).toBeGreaterThanOrEqual(2);
    expect(evidence.worker!.workerPolls).toBeGreaterThanOrEqual(2);
    expect(Object.keys(evidence.subscriptions).sort()).toEqual(['afterPollsMatch', 'archiveMatches', 'counts']);
    expect(Object.values(evidence.subscriptions.counts).every(Number.isSafeInteger)).toBe(true);
    expect(JSON.stringify(evidence)).not.toMatch(/[a-f0-9]{8}-[a-f0-9]{4}-|lease_token|payload|evidence_ref/i);
  }, 60_000);

  it('detects attempts, changed payloads, coverage closures and extra financial evidence independently', async () => {
    await withTx(sb.deps.pool, async tx => {
      const baseline = await captureSubscriptionState(tx);
      await tx.query("SET LOCAL TIME ZONE 'America/New_York'");
      expect(await baseline.matches(tx)).toBe(true);
      await tx.query('SAVEPOINT original');
      for (const statement of [
        "UPDATE jobs SET attempts=attempts+1 WHERE kind='subscription.due'",
        "UPDATE jobs SET payload='{}' WHERE kind='subscription.notice' AND status='ready'",
        "UPDATE notifications SET payload='{}' WHERE kind='subscription.activation'",
        `INSERT INTO subscription_closures(period_id,closed_at,reviewer_id,reason,evidence_ref)
          SELECT p.id,p.ends_at-interval '1 day',a.actor_id,'synthetic',gen_random_uuid()::text
          FROM subscription_periods p JOIN subscription_invoices i ON i.id=p.invoice_id
          JOIN subscription_agreements a ON a.id=i.agreement_id`,
      ]) {
        expect((await tx.query(statement)).rowCount).toBe(1);
        expect(await baseline.matches(tx)).toBe(false);
        await tx.query('ROLLBACK TO original');
        expect(await baseline.matches(tx)).toBe(true);
      }
      await postJournal(tx, { economicEventKey: 'subscription:' + randomUUID(), kind: 'subscription_collection',
        sellerOrderId: null, currency: 'USD', now: sb.clock.now(), postings: [
          { account: ACCOUNTS.processorClearing, amountMinor: 1999 }, { account: 'revenue:subscription', amountMinor: -1999 },
        ] });
      expect(await baseline.matches(tx)).toBe(false);
      expect((await captureSubscriptionState(tx)).counts).toMatchObject({ journals: 2, postings: 4 });
      await tx.query('ROLLBACK TO original');
    });
  });

  it('detects a missing allocation hold but ignores a separate food hold on the same payable', async () => {
    const payableId = await settleFromEarnings();
    await withTx(sb.deps.pool, async tx => {
      const baseline = await captureSubscriptionState(tx);
      await tx.query('SAVEPOINT original');
      await recordPayoutSignal(tx, scope, { kind: 'hold', reference: randomUUID(), reason: 'food review',
        payableId, observedAt: sb.clock.now() });
      expect(await baseline.matches(tx)).toBe(true);
      expect(await allocationEvidence(tx, scope, sb.clock.now())).not.toBeNull();
      await tx.query(`CREATE TEMP VIEW payout_signals AS SELECT * FROM public.payout_signals
        WHERE NOT starts_with(reference,'subscription-allocation:')`);
      expect(await allocationEvidence(tx, scope, sb.clock.now())).toBeNull();
      expect(await baseline.matches(tx)).toBe(false);
      await tx.query('ROLLBACK TO original');
      expect(await baseline.matches(tx)).toBe(true);
    });
  });

  it('detects a changed allocation hold even when the signal count is unchanged', async () => {
    await settleFromEarnings();
    await withTx(sb.deps.pool, async tx => {
      const baseline = await captureSubscriptionState(tx);
      await tx.query('SAVEPOINT original');
      await tx.query(`CREATE TEMP VIEW payout_signals AS
        SELECT (jsonb_populate_record(s, '{"reason":"changed"}')).* FROM public.payout_signals s
          WHERE starts_with(reference,'subscription-allocation:')
        UNION ALL SELECT * FROM public.payout_signals WHERE NOT starts_with(reference,'subscription-allocation:')`);
      expect((await captureSubscriptionState(tx)).counts).toEqual(baseline.counts);
      expect(await baseline.matches(tx)).toBe(false);
      await tx.query('ROLLBACK TO original');
    });
  });

  it('refuses oversized rehearsals instead of comparing a partial sample', async () => {
    await withTx(sb.deps.pool, async tx => {
      // A transaction-local view exercises the cap without persisting a large fixture.
      await tx.query('SAVEPOINT original');
      await tx.query(`CREATE TEMP VIEW jobs AS SELECT j.* FROM public.jobs j
        CROSS JOIN generate_series(1,100001) WHERE j.kind='subscription.due'`);
      await expect(captureSubscriptionState(tx)).rejects.toThrow('evidence row limit');
      await tx.query('ROLLBACK TO original');
    });
  });

  it('rejects a release linked only by hold_ref in the restored archive before boot', async () => {
    const payableId = await settleFromEarnings();
    onCopy(async copy => {
      expect((await copy.query(`INSERT INTO payout_signals
        (maker_id,market_id,currency,reference,observed_at,kind,hold_ref,reason)
        SELECT maker_id,market_id,currency,gen_random_uuid()::text,observed_at,'release',reference,'synthetic'
        FROM payout_signals WHERE payable_id=$1 AND kind='hold' AND starts_with(reference,'subscription-allocation:')`,
      [payableId])).rowCount).toBe(1);
    });
    expect(await runRestoreDrill(sb.deps.config)).toMatchObject({ pass: false, api: null, worker: null,
      differences: [], subscriptions: { archiveMatches: false, counts: { allocations: 1, payoutSignals: 1 } } });
  }, 60_000);

  it('rejects a replaced lease token in the archive before boot, with every count unchanged', async () => {
    onCopy(async copy => {
      expect((await copy.query(`UPDATE jobs SET lease_token=gen_random_uuid()
        WHERE kind='subscription.due'`)).rowCount).toBe(1);
    });
    const evidence = await runRestoreDrill(sb.deps.config);
    expect(evidence).toMatchObject({ pass: false, api: null, worker: null,
      subscriptions: { archiveMatches: false } });
  }, 60_000);

  it('rejects a one-microsecond receipt change during a permitted local food job', async () => {
    await queueFoodWork();
    onCopy(async copy => {
      await copy.query(`
        CREATE FUNCTION drift_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          UPDATE notifications SET delivered_at=delivered_at+interval '1 microsecond'
            WHERE kind='subscription.payment';
          RETURN NEW;
        END $$;
        CREATE TRIGGER drift_receipt AFTER UPDATE ON jobs FOR EACH ROW
          WHEN (NEW.kind='checkout.admit' AND OLD.status='ready' AND NEW.status='leased')
          EXECUTE FUNCTION drift_receipt()`);
    });
    const evidence = await runRestoreDrill(sb.deps.config);
    expect(evidence).toMatchObject({ pass: false, cleanStop: true, externalJobsChanged: false,
      subscriptions: { archiveMatches: true, afterPollsMatch: false, counts: { inAppReceipts: 3 } },
      api: { health: true, outboundAttempts: 0 }, worker: { outboundAttempts: 0 } });
  }, 60_000);
});

describe('P06-14C · subscription recheck evidence', () => {
  const monday = '2026-12-07';
  let sb: Sandbox;
  let w: ReturnType<typeof world>;
  let eventId: string;
  let recalculationId: string;
  let acquired: string;

  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: '2026-12-01T15:00:00Z' }));
    await withTx(sb.deps.pool, seed);
    w = world(sb);
    // Earn Basic in the preceding week so each Premium correction has both application IDs.
    await w.five();
    sb.clock.set('2026-12-07T15:00:00Z');
    await w.close('2026-11-30');
    acquired = (await w.five()).acquired[0];
    sb.clock.set('2026-12-10T18:00:00Z');
    await w.enroll();
    sb.clock.set('2026-12-14T15:00:00Z');
    expect(await w.price(monday, await w.close(monday))).toMatchObject({ plan: 'basic', makerDeltaMinor: 600 });
    const gateway = new FakeSubscriptionGateway(sb.clock);
    const worker = { ...sb.deps, subscriptionWorker: { version: 'sandbox-v1' as const, gateway, policy } };
    for (let i = 0; i < 2; ++i) {
      await queueSubscriptionSweep(worker, randomUUID());
      await drainJobs(worker, { ...jobHandlers, ...subscriptionHandlers });
    }
    expect(await w.rows("SELECT id FROM jobs WHERE kind='subscription.recheck' AND status='done'")).toHaveLength(1);
    eventId = await w.event('subscription.entitlement_recheck_requested');
    const receipt = await w.price(monday, eventId);
    expect(receipt).toMatchObject({ replay: true, plan: 'premium' });
    recalculationId = receipt.recalculationId;
  });

  afterEach(async () => { vi.restoreAllMocks(); await sb.app.close(); });

  it.each(['missing', 'duplicate'])('blocks boot on a %s tier receipt audit that breaks replay', async fault => {
    const baseline = await captureSubscriptionState(sb.deps.pool);
    onCopy(async copy => {
      expect(await baseline.matches(copy)).toBe(true);
      const replay = () => withTx(copy, tx => reprice(tx, { makerId, localStart: monday }, eventId, sb.clock));
      expect(await replay()).toMatchObject({ replay: true, recalculationId });
      const audit = "action='tier.recalculated' AND subject_type='tier_recalculation' AND subject_id=$1";
      if (fault === 'missing') {
        // Keep the append-only table intact. The restored pool uses one connection.
        await copy.query('CREATE TEMP TABLE audit_events AS TABLE public.audit_events');
        expect((await copy.query('DELETE FROM pg_temp.audit_events WHERE ' + audit, [recalculationId])).rowCount).toBe(1);
      } else {
        expect((await copy.query(`INSERT INTO audit_events
          (actor_id,actor_kind,action,subject_type,subject_id,market_id,before,after,reason,at)
          SELECT actor_id,actor_kind,action,subject_type,subject_id,market_id,before,after,reason,at
          FROM audit_events WHERE ${audit}`, [recalculationId])).rowCount).toBe(1);
      }
      await expect(replay()).rejects.toThrow('conflicting tier receipt');
    });
    expect(await runRestoreDrill(sb.deps.config)).toMatchObject({
      pass: false, differences: [], api: null, worker: null, subscriptions: { archiveMatches: false },
    });
  }, 60_000);

  it('blocks boot only on an exact recheck aggregate collision even under a different event name', async () => {
    const baseline = await captureSubscriptionState(sb.deps.pool);
    onCopy(async copy => {
      const replay = () => withTx(copy, tx => reprice(tx, { makerId, localStart: monday }, eventId, sb.clock));
      const { rows: [event] } = await copy.query(`SELECT aggregate_type,aggregate_id,aggregate_version FROM outbox
        WHERE id=$1 AND event_type='subscription.entitlement_recheck_requested'`, [eventId]);
      const { aggregate_type: type, aggregate_id: id, aggregate_version: version } = event;
      async function addEvent(entity: string, subject: string, revision: number) {
        expect((await copy.query(`INSERT INTO outbox
          (event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
          SELECT 'entitlement.changed',$2,$3,$4,market_id,payload,occurred_at FROM outbox WHERE id=$1`,
        [eventId, entity, subject, revision])).rowCount).toBe(1);
      }

      await addEvent('other', id, version);
      await addEvent(type, randomUUID(), version);
      await addEvent(type, id, version + 1);
      expect(await baseline.matches(copy)).toBe(true);
      expect(await replay()).toMatchObject({ replay: true, recalculationId });

      await addEvent(type, id, version);
      await expect(replay()).rejects.toThrow('missing or ambiguous tier trigger');
    });
    expect(await runRestoreDrill(sb.deps.config)).toMatchObject({
      pass: false, differences: [], api: null, worker: null, subscriptions: { archiveMatches: false },
    });
  }, 60_000);

  it('detects changed week, recalculation, correction and benefit records independently at unchanged counts', async () => {
    await w.tx(async tx => {
      const baseline = await captureSubscriptionState(tx);
      const { rows } = await tx.query(`SELECT r.qualifying_week_id AS week,l.id AS line,
          a.id AS original,b.id AS replacement,b.benefit_id AS award
        FROM tier_recalculations r JOIN correction_lines l ON l.recalculation_id=r.id
        JOIN benefit_applications a ON a.id=l.original_application_id
        JOIN benefit_applications b ON b.id=l.replacement_application_id
        WHERE r.id=$1`, [recalculationId]);
      expect(rows).toHaveLength(3);
      const { week, line, original, replacement, award } = rows[0];
      await tx.query('SAVEPOINT original');
      for (const [table, id, change] of [
        ['maker_weeks', week, 'qualifying_count=qualifying_count+1'],
        ['tier_recalculations', recalculationId, 'input_version=input_version+1'],
        ['correction_lines', line, "reason='changed'"],
        ['benefit_applications', original, "candidates='[]'"],
        ['benefit_applications', replacement, "candidates='[]'"],
        ['tier_benefits', award, 'bps=bps+1'],
        ...[recalculationId, line, replacement].map(id => ['audit_events', id, "reason='changed'"]),
      ]) {
        await tx.query(`CREATE TEMP TABLE ${table} AS TABLE public.${table}`);
        const key = table === 'audit_events' ? 'subject_id' : 'id';
        expect((await tx.query(`UPDATE pg_temp.${table} SET ${change} WHERE ${key}=$1`, [id])).rowCount).toBe(1);
        expect((await captureSubscriptionState(tx)).counts).toEqual(baseline.counts);
        expect(await baseline.matches(tx), table).toBe(false);
        await tx.query('ROLLBACK TO original');
        expect(await baseline.matches(tx)).toBe(true);
      }
    });
  });

  it('excludes a later food refund and recalculation of the same maker and local week', async () => {
    const baseline = await captureSubscriptionState(sb.deps.pool);
    expect(await w.price(monday, await w.refund(acquired))).toMatchObject({ replay: false, afterCount: 4 });
    expect(await baseline.matches(sb.deps.pool)).toBe(true);
    expect(baseline.counts).toMatchObject({ tierRecalculations: 1, makerWeeks: 1, correctionLines: 3,
      benefitApplications: 6, tierBenefits: 2, tierAudits: 10 });
  });
});
