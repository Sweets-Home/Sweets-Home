import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { queueTrustRefresh } from '../../src/modules/operations/trust/refresh';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { claimJobs, RetryLater, runDueJobs } from '../../src/platform/jobs';
import { refreshChangedStores } from '../../src/platform/projection-stores';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people, markets } = SANDBOX_IDS;
const { a, b } = CATALOG_IDS.makers;
const marketId = markets.pilot;

describe('P05-15E targeted store trust refresh', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { vi.restoreAllMocks(); await sb?.app.close(); });
  const makers = (...makerIds: string[]) => refreshChangedStores(sb.deps, { makerIds });
  const visible = () => api(sb, null, 'GET', '/v1/makers/' + a + '/trust');
  const jobs = async () => (await sb.deps.pool.query(
    "SELECT kind,payload,status FROM jobs WHERE kind LIKE 'trust.%' ORDER BY operation_key")).rows;
  const snapshots = async () => (await sb.deps.pool.query(
    'SELECT maker_id,input_version,restricted,reasons,star_sum FROM trust_snapshots ORDER BY maker_id,input_version')).rows;
  async function policy() {
    await sb.deps.pool.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,
      min_rating_tenths,window_days,valid_from,author_id,reason,created_at)
      VALUES(1,20,10,9500,48,90,$1,$2,'store fixture',$1)`, [sb.clock.now(), people.founderA]);
  }

  it('refuses unscoped, forged or excessive work and incompatible runtimes before connecting', async () => {
    const { deps } = sb;
    const connect = vi.spyOn(deps.pool, 'connect');
    for (const runtime of [
      { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const } },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, config: { ...deps.config, APP_ENV: 'other' as typeof deps.config.APP_ENV } },
      { ...deps, payments: new FencedPaymentProvider() },
      { ...deps, payments: { name: 'fake', environment: 'test' } },
    ]) await expect(refreshChangedStores(runtime, { makerIds: [a] })).rejects.toThrow(/fenced/);
    for (const invalid of [{}, { makerIds: [] }, { makerIds: ['bad'] }, { makerIds: Array(26).fill(a) },
      { makerIds: [a], marketId }, { makerIds: [a], restricted: true }, { marketId, limit: 0 },
      { marketId, limit: 26 }, { marketId, limit: 1.5 }, { marketId, limit: 1, after: 'bad' }]) {
      await expect(refreshChangedStores(deps, invalid as never)).rejects.toThrow();
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it('requires committed targets, leaves missing policy alone and coalesces repeated or reversed maker lists', async () => {
    expect(await makers(a)).toEqual({ examined: 1, queued: 0, nextAfter: null });
    expect(await jobs()).toEqual([]);
    await policy();
    await expect(makers(a, randomUUID())).rejects.toBeInstanceOf(RetryLater);
    await expect(refreshChangedStores(sb.deps, { marketId: randomUUID(), limit: 1 })).rejects.toBeInstanceOf(RetryLater);
    expect(await jobs()).toEqual([]);
    const results = await Promise.all([makers(b, a, b), refreshChangedStores({
      ...sb.deps, config: { ...sb.deps.config, APP_ENV: 'sandbox' },
    }, { makerIds: [a, b] })]);
    expect(results.map(r => r.queued).sort()).toEqual([0, 2]);
    expect(results.map(r => r.examined)).toEqual([2, 2]);
    expect(await snapshots()).toEqual([]);
    expect(await jobs()).toMatchObject([a, b].map(makerId => ({
      kind: 'trust.refresh', status: 'ready', payload: { makerId, marketId, inputVersion: 1 },
    })));
    await drain(sb);
    expect(await makers(a, b)).toEqual({ examined: 2, queued: 0, nextAfter: null });
    expect(await snapshots()).toHaveLength(2);
  });

  it('pages only the changed market, including inactive makers, and catches reactivation behind a cursor', async () => {
    await policy();
    const db = sb.deps.pool;
    await db.query("UPDATE makers SET status='draft',version=version+1 WHERE id=$1", [a]);
    const page = (after?: string) => refreshChangedStores(sb.deps, { marketId, limit: 1, after });
    const end = { examined: 0, queued: 0, nextAfter: null };
    expect(await refreshChangedStores(sb.deps, { marketId: markets.london, limit: 1 })).toEqual(end);
    expect(await page()).toEqual({ examined: 1, queued: 1, nextAfter: a });
    expect(await page()).toEqual({ examined: 1, queued: 0, nextAfter: a });
    expect(await jobs()).toMatchObject([{ payload: { makerId: a } }]);
    await drain(sb);
    expect((await snapshots())[0].reasons).toContain('inactive_store');
    await db.query("UPDATE makers SET status='active',version=version+1 WHERE id=$1", [a]);
    expect(await page(a)).toEqual({ examined: 1, queued: 1, nextAfter: null });
    expect(await page(b)).toEqual(end);
    expect((await visible()).body).toEqual({ recommended: false, verifiedReviewCount: null });
    expect(await makers(a)).toEqual({ examined: 1, queued: 1, nextAfter: null });
    await drain(sb);
    expect((await visible()).body).toEqual({ recommended: false, verifiedReviewCount: 0 });
    await db.query('UPDATE markets SET browsing_enabled=false,version=version+1 WHERE id=$1', [marketId]);
    expect((await visible()).status).toBe(404);
    expect(await refreshChangedStores(sb.deps, { marketId, limit: 2 })).toEqual({ examined: 2, queued: 2, nextAfter: null });
    await drain(sb);
    expect((await snapshots()).filter(r => r.reasons.includes('inactive_store'))).toHaveLength(3);
  });

  it('follows an executed suspension and joint lift without exposing evidence or changing a negative review', async () => {
    await policy();
    await setupPayment(sb, people.buyer1);
    const id = await placeConfirmedOrder(sb, people.buyer1, { makerId: a, makerPersonId: people.makerA,
      listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
    const { code } = (await api(sb, people.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code')).body;
    expect((await api(sb, people.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
    const review = { stars: 1, taste: 'Too sweet for me' };
    expect((await api(sb, people.buyer1, 'POST', '/v1/orders/' + id + '/review', review)).status).toBe(201);
    const saved = async () => (await sb.deps.pool.query('SELECT * FROM verified_reviews')).rows;
    const before = await saved();
    expect(before).toMatchObject([{ ...review, state: 'published' }]);
    await makers(a);
    await drain(sb);
    const path = '/v1/ops/governance';
    const responseDueAt = new Date(+sb.clock.now() + 3_600_000).toISOString();
    const reason = 'Synthetic governance evidence';
    const request = await api(sb, people.founderA, 'POST', path,
      { action: 'suspend', makerId: a, marketId, evidenceRef: randomUUID(), responseDueAt, reason });
    expect(request.status).toBe(201);
    const { requestId } = request.body;
    const decide = async (termsHash: string, decision: string) => {
      const vote = (who: string) => api(sb, who, 'POST', path + '/' + requestId + '/decisions', { termsHash, decision, reason });
      expect((await vote(people.founderA)).body.status).toBe('pending');
      expect((await makers(a)).queued).toBe(0);
      return (await vote(people.founderB)).body.status;
    };
    sb.clock.set(responseDueAt);
    expect(await decide(request.body.termsHash, 'approve')).toBe('suspended');
    expect((await visible()).status).toBe(404);
    expect((await makers(a)).queued).toBe(1);
    await drain(sb);
    expect((await snapshots()).at(-1)).toMatchObject({ restricted: true, star_sum: 1 });
    const appeal = '/v1/makers/me/suspensions/' + requestId + '/appeals';
    expect((await api(sb, people.makerA, 'POST', appeal, { statement: 'Please reconsider.' })).status).toBe(200);
    const current = await api(sb, people.founderA, 'GET', path + '/' + requestId);
    expect(await decide(current.body.termsHash, 'lift')).toBe('lifted');
    expect((await visible()).body).toEqual({ recommended: false, verifiedReviewCount: null });
    expect((await makers(a)).queued).toBe(1);
    await drain(sb);
    expect((await visible()).body).toEqual({ recommended: false, verifiedReviewCount: 1 });
    expect(await saved()).toEqual(before);
    expect((await snapshots()).map(r => r.restricted)).toEqual([false, true, false]);
    const log = JSON.stringify(await jobs());
    for (const privateValue of [requestId, reason, review.taste]) expect(log).not.toContain(privateValue);
  });

  it('rolls back the entire page, bounds retryable failures and rechecks the adapter after a wait', async () => {
    await policy();
    for (const failure of ['40001', '40P01', '23505', 'fence', 'recover']) {
      let attempts = 0;
      const deps = { ...sb.deps, pool: { connect: async () => {
        const tx = await sb.deps.pool.connect();
        attempts++;
        return {
          async query(sql: string, values?: unknown[]) {
            const result = await tx.query(sql, values);
            if (result.rowCount && /INSERT INTO jobs/.test(sql)) {
              if (failure === 'fence') deps.payments = new FencedPaymentProvider();
              else if (failure !== 'recover' || attempts === 1) {
                throw Object.assign(new Error('controlled abort'), { code: failure === 'recover' ? '40001' : failure });
              }
            }
            return result;
          },
          release: () => tx.release(),
        };
      } } as unknown as Pool };
      const work = refreshChangedStores(deps, { marketId, limit: 2 });
      if (failure === 'recover') {
        expect(await work).toEqual({ examined: 2, queued: 2, nextAfter: null });
        expect(attempts).toBe(2);
        expect(await jobs()).toHaveLength(2);
      } else {
        if (failure === 'fence') await expect(work).rejects.toThrow(/fenced/);
        else await expect(work).rejects.toMatchObject({ code: failure });
        expect(attempts).toBe(['40001', '40P01'].includes(failure) ? 3 : 1);
        expect(await jobs()).toEqual([]);
      }
    }
  });

  it('stops a stale page on an exhausted or falsely completed refresh without advancing or rewriting jobs', async () => {
    await policy();
    const db = sb.deps.pool;
    await makers(b);
    await drain(sb);
    await db.query('UPDATE markets SET version=version+1 WHERE id=$1', [marketId]);
    expect((await makers(b)).queued).toBe(1);
    await db.query("UPDATE jobs SET max_attempts=1 WHERE kind='trust.refresh' AND status='ready'");
    expect(await runDueJobs(sb.deps, { 'trust.refresh': async () => { throw new Error('worker exhausted'); } })).toBe(1);
    const history = async () => (await db.query("SELECT * FROM jobs WHERE kind='trust.refresh' ORDER BY operation_key")).rows;
    for (const status of ['dead', 'done']) {
      if (status === 'done') await db.query("UPDATE jobs SET status='done' WHERE kind='trust.refresh' AND status='dead'");
      const before = await history();
      expect(before).toMatchObject([{ status: 'done' }, { status, attempts: 1 }]);
      await expect(makers(b)).rejects.toThrow(/reconciliation/);
      await expect(refreshChangedStores(sb.deps, { marketId, limit: 2 })).rejects.toThrow(/reconciliation/);
      expect(await history()).toEqual(before);
      expect(await snapshots()).toHaveLength(1);
    }
  });

  it('rejects a mismatched kind or payload under the current operation key', async () => {
    await policy();
    await makers(b);
    const db = sb.deps.pool;
    const { rows: [job] } = await db.query("SELECT * FROM jobs WHERE kind='trust.refresh'");
    for (const patch of [{ makerId: a }, { marketId: markets.london }, { source: '0'.repeat(64) },
      { inputVersion: 2 }, { dailyBoundary: 'bad' }, { extra: true }, null]) {
      await db.query('UPDATE jobs SET kind=$2,payload=$3 WHERE id=$1',
        [job.id, patch ? job.kind : 'trust.sweep', { ...job.payload, ...patch }]);
      const before = (await db.query('SELECT * FROM jobs WHERE id=$1', [job.id])).rows;
      await expect(makers(a, b)).rejects.toThrow(/reconciliation/);
      expect((await db.query('SELECT * FROM jobs WHERE id=$1', [job.id])).rows).toEqual(before);
      expect(await jobs()).toHaveLength(1);
    }
  });

  it('coalesces valid daily, backoff, leased and reclaimable work until the worker publishes', async () => {
    await policy();
    const db = sb.deps.pool;
    const now = sb.clock.now();
    expect(await withTx(db, tx => queueTrustRefresh(tx, { makerId: a, marketId }, now, now))).toBe(true);
    expect((await makers(a)).queued).toBe(0);
    expect(await runDueJobs(sb.deps, { 'trust.refresh': async () => { throw new RetryLater('retry', 10); } })).toBe(1);
    expect((await makers(a)).queued).toBe(0);
    sb.clock.advance(10);
    expect(await claimJobs(db, { now: sb.clock.now(), leaseMs: 5, includeKinds: ['trust.refresh'] })).toHaveLength(1);
    expect((await makers(a)).queued).toBe(0);
    sb.clock.advance(6);
    expect((await makers(a)).queued).toBe(0);
    expect(await drain(sb)).toBe(1);
    expect((await makers(a)).queued).toBe(0);
    expect(await snapshots()).toHaveLength(1);
    expect(await jobs()).toMatchObject([{ kind: 'trust.refresh', status: 'done' }]);
    await sb.deps.pool.query('UPDATE markets SET version=version+1 WHERE id=$1', [marketId]);
    expect((await makers(a)).queued).toBe(1);
    await sb.deps.pool.query("UPDATE jobs SET status='done' WHERE kind='trust.refresh' AND status='ready'");
    await expect(refreshChangedStores(sb.deps, { marketId, limit: 1 })).rejects.toThrow(/reconciliation/);
  });
});
