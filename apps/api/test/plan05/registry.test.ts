import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { queueWeekClose } from '../../src/modules/ledger/tiers/close';
import { enqueueQualifications } from '../../src/modules/ledger/tiers/events';
import { scheduleTrustSweep } from '../../src/modules/operations/trust/refresh';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { drainJobs, enqueueJob, runDueJobs } from '../../src/platform/jobs';
import { accept, api, checkoutOne, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedTierPolicies } from '../../src/sandbox/seed';
import { createWorkerDeps } from '../../src/worker-deps';
import { freshWorld } from '../helpers/sandbox';

const kinds = ['tier.qualify', 'tier.close', 'trust.refresh', 'trust.sweep'];
const makerId = CATALOG_IDS.makers.a;
const { people } = SANDBOX_IDS;

describe('P05-15B registered projection workers', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });

  const jobs = async () => (await sb.deps.pool.query(
    'SELECT kind,status,attempts FROM jobs WHERE kind=ANY($1) ORDER BY kind', [kinds])).rows;

  it('refuses all four jobs before parsing payloads or entering a lease outside the unfenced fake sandbox', async () => {
    const { deps } = sb;
    const blocked = [
      { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const } },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, config: { ...deps.config, APP_ENV: 'production' as typeof deps.config.APP_ENV } },
      { ...deps, payments: new FencedPaymentProvider() },
      { ...deps, payments: { name: 'fake', environment: 'test' } },
      { ...deps, payments: { name: 'stripe', environment: 'test' } },
    ];
    const unexpected = vi.fn(async (): Promise<never> => { throw new Error('unexpected lease'); });
    const lease = { assertLease: unexpected, withLease: unexpected };
    for (const kind of kinds) {
      expect(jobHandlers[kind], kind).toBeTypeOf('function');
      const job = { id: 'blocked', kind, operationKey: 'blocked', payload: {}, attempts: 1, maxAttempts: 8,
        dueAt: sb.clock.now() };
      for (const runtime of blocked) {
        await expect(jobHandlers[kind](job, runtime, lease)).rejects.toThrow('Projection execution fenced');
      }
    }
    expect(unexpected).not.toHaveBeenCalled();
  });

  it('keeps every due projection unclaimed during a restore', async () => {
    const now = sb.clock.now();
    for (const kind of kinds) {
      await enqueueJob(sb.deps.pool, { kind, operationKey: kind + ':blocked', payload: {}, now, dueAt: now });
    }
    const worker = await createWorkerDeps({ ...sb.deps.config, RESTORE_FENCE: '1' }, sb.clock);
    try {
      expect(await runDueJobs(worker, jobHandlers)).toBe(0);
      expect(await jobs()).toEqual(kinds.map(kind => ({ kind, status: 'ready', attempts: 0 }))
        .sort((a, b) => a.kind.localeCompare(b.kind)));
    } finally {
      await worker.pool.end();
    }
  });

  it.each(['test', 'sandbox'] as const)('uses the real %s registry only for explicitly queued work', async APP_ENV => {
    const db = sb.deps.pool;
    const now = sb.clock.now();
    await withTx(db, seedTierPolicies);
    await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
      VALUES('fixture',gen_random_uuid(),'registry',1,$1,'basic',$2,$2)`, [makerId, now]);
    await db.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
      window_days,valid_from,author_id,reason,created_at) VALUES(1,20,10,9500,48,90,$1,$2,'registry fixture',$1)`,
    [now, people.founderA]);

    await setupPayment(sb, people.buyer1);
    const order = await checkoutOne(sb, people.buyer1,
      { makerId, listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
    expect(order.status).toBe(201);
    const id: string = order.body.orders[0].sellerOrderId;
    await withTx(db, tx => enableSandboxCommission(tx, sb.deps, id));
    await releaseToMaker(sb);
    expect((await accept(sb, people.makerA, id)).status).toBe(202);
    await drain(sb);
    const { code } = (await api(sb, people.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code')).body;
    expect((await api(sb, people.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);

    sb.clock.set('2026-12-14T05:00:00.000Z');
    const worker = await createWorkerDeps({ ...sb.deps.config, APP_ENV }, sb.clock);
    try {
      await drainJobs(worker, jobHandlers);
      expect(await jobs()).toEqual([]);
      const at = sb.clock.now();
      expect(await enqueueQualifications(db, at)).toBeGreaterThan(0);
      await drainJobs(worker, jobHandlers);
      expect((await db.query('SELECT seller_order_id,counts FROM qualification_current')).rows)
        .toEqual([{ seller_order_id: id, counts: true }]);
      expect(await enqueueQualifications(db, at)).toBe(0);
      expect((await jobs()).every(job => job.kind === 'tier.qualify')).toBe(true);

      await withTx(db, async tx => {
        await queueWeekClose(tx, { makerId, localStart: '2026-12-07' }, at);
        // A one-off wake-up exercises the actual sweep and refresh without starting a daily chain.
        await scheduleTrustSweep(tx, at, at, false);
      });
      await drainJobs(worker, jobHandlers);
      expect((await db.query('SELECT maker_id,state,qualifying_count FROM maker_weeks')).rows)
        .toEqual([{ maker_id: makerId, state: 'closed', qualifying_count: 1 }]);
      expect((await db.query('SELECT input_version,recommended FROM trust_snapshots WHERE maker_id=$1', [makerId])).rows)
        .toEqual([{ input_version: 1, recommended: false }]);
      const receipts = await jobs();
      expect(new Set(receipts.map(job => job.kind))).toEqual(new Set(kinds));
      for (const job of receipts) expect(job).toMatchObject({ status: 'done', attempts: 1 });
      expect(await runDueJobs(worker, jobHandlers)).toBe(0);
    } finally {
      await worker.pool.end();
    }
  });
});
