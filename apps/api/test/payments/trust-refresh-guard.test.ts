import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { day } from '../../src/modules/operations/trust/badge';
import { queueTrustEvent, queueTrustRefresh, scheduleTrustSweep } from '../../src/modules/operations/trust/refresh';
import { claimJobs, RetryLater, runDueJobs } from '../../src/platform/jobs';
import { relayProjections } from '../../src/platform/projection-relay';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { a, b } = CATALOG_IDS.makers;
const { people, markets } = SANDBOX_IDS;
const marketId = markets.pilot;
const conflict = 'Store refresh requires reconciliation';

describe('P05-15G shared trust refresh coverage', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const now = () => sb.clock.now();
  const queue = (makerId: string = a, boundary?: Date) =>
    tx(c => queueTrustRefresh(c, { makerId, marketId }, now(), boundary));
  const jobs = async () => (await sb.deps.pool.query("SELECT * FROM jobs WHERE kind='trust.refresh' ORDER BY operation_key")).rows;
  const audits = async () => (await sb.deps.pool.query(`SELECT actor_kind,actor_id,subject_id,subject_type,market_id,after,reason
    FROM audit_events WHERE action='trust.refresh_reconciliation_required'`)).rows;
  async function policy() {
    await sb.deps.pool.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,
      min_rating_tenths,window_days,valid_from,author_id,reason,created_at)
      VALUES(1,20,10,9500,48,90,$1,$2,'guard fixture',$1)`, [now(), people.founderA]);
  }
  async function exhaust() {
    await sb.deps.pool.query("UPDATE jobs SET max_attempts=1 WHERE kind='trust.refresh' AND status='ready'");
    expect(await runDueJobs(sb.deps, { 'trust.refresh': async () => { throw new Error('private failure'); } })).toBe(1);
    const [dead] = await jobs();
    expect(dead).toMatchObject({ status: 'dead', attempts: 1 });
    return dead;
  }

  it('surfaces an exhausted key through direct calls, committed events and the platform relay', async () => {
    await policy();
    await setupPayment(sb, people.buyer1);
    const id = await placeConfirmedOrder(sb, people.buyer1, { makerId: a, makerPersonId: people.makerA,
      listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 });
    const { code } = (await api(sb, people.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code')).body;
    expect((await api(sb, people.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
    await drain(sb);
    const { rows: [event] } = await sb.deps.pool.query("SELECT id FROM outbox WHERE event_type='order.completed'");
    const deliver = () => tx(c => queueTrustEvent(c, event.id, now()));
    expect(await deliver()).toBe(true);
    const dead = await exhaust();
    await expect(queue()).rejects.toThrow(conflict);
    await expect(deliver()).rejects.toThrow(conflict);
    await expect(relayProjections(sb.deps, { eventIds: [event.id], qualificationLimit: 0 })).rejects.toThrow(conflict);
    expect(await jobs()).toEqual([dead]);
    expect(await audits()).toEqual([]);
  });

  it('prevents extra scope fields from bypassing an exhausted operation key', async () => {
    await policy();
    expect(await queue()).toBe(true);
    const dead = await exhaust();
    const bad = { makerId: a, marketId, inputVersion: 99, source: 'invalid' };
    await expect(tx(c => queueTrustRefresh(c, bad, now()))).rejects.toThrow();
    expect(await jobs()).toEqual([dead]);
  });

  it('rechecks a concurrent publication and follows only a genuinely newer revision', async () => {
    await policy();
    const db = sb.deps.pool;
    for (const changed of [false, true]) {
      expect(await queue()).toBe(true);
      let waited = false;
      const inserted = await tx(c => queueTrustRefresh({
        async query(sql: string, values?: unknown[]) {
          if (!waited && /INSERT INTO jobs/.test(sql)) {
            waited = true;
            expect(await drain(sb)).toBe(1);
            if (changed) await db.query('UPDATE makers SET version=version+1 WHERE id=$1', [a]);
          }
          return c.query(sql, values);
        },
      } as unknown as Tx, { makerId: a, marketId }, now()));
      expect(waited).toBe(true);
      expect(inserted).toBe(changed);
      if (!changed) await db.query('UPDATE makers SET version=version+1 WHERE id=$1', [a]);
    }
    expect(await drain(sb)).toBe(1);
    expect((await db.query('SELECT input_version FROM trust_snapshots ORDER BY input_version')).rows)
      .toEqual([{ input_version: 1 }, { input_version: 2 }, { input_version: 3 }]);
    expect(await audits()).toEqual([]);
  });

  it('rejects a mismatched or terminal receipt and rolls back sibling jobs', async () => {
    await policy();
    await queue(b);
    const db = sb.deps.pool;
    const [job] = await jobs();
    for (const patch of [{ makerId: a }, { marketId: markets.london }, { source: '0'.repeat(64) },
      { inputVersion: 2 }, { dailyBoundary: 'bad' }, { extra: true }, null]) {
      await db.query('UPDATE jobs SET kind=$2,payload=$3 WHERE id=$1',
        [job.id, patch ? job.kind : 'trust.sweep', { ...job.payload, ...patch }]);
      const before = (await db.query('SELECT * FROM jobs ORDER BY id')).rows;
      await expect(tx(async c => {
        await queueTrustRefresh(c, { makerId: a, marketId }, now());
        await queueTrustRefresh(c, { makerId: b, marketId }, now());
      })).rejects.toThrow(conflict);
      expect((await db.query('SELECT * FROM jobs ORDER BY id')).rows).toEqual(before);
    }
    await db.query("UPDATE jobs SET kind=$2,payload=$3,status='done' WHERE id=$1", [job.id, job.kind, job.payload]);
    await expect(queue(b)).rejects.toThrow(conflict);
    await db.query("UPDATE jobs SET status='ready',attempts=max_attempts WHERE id=$1", [job.id]);
    await expect(queue(b)).rejects.toThrow(conflict);
    await db.query("UPDATE jobs SET status='leased' WHERE id=$1", [job.id]);
    await expect(queue(b)).rejects.toThrow(conflict);
    expect(await audits()).toEqual([]);
  });

  it('preserves no-policy, pending, daily, backoff, leased, reclaimable and already published work', async () => {
    expect(await queue()).toBe(false);
    await policy();
    expect(await queue(a, now())).toBe(true);
    expect(await queue()).toBe(false);
    expect(await runDueJobs(sb.deps, { 'trust.refresh': async () => { throw new RetryLater('retry', 10); } })).toBe(1);
    expect(await queue()).toBe(false);
    sb.clock.advance(10);
    expect(await claimJobs(sb.deps.pool, { now: now(), leaseMs: 5, includeKinds: ['trust.refresh'] })).toHaveLength(1);
    expect(await queue()).toBe(false);
    sb.clock.advance(6);
    expect(await queue()).toBe(false);
    expect(await drain(sb)).toBe(1);
    expect(await queue()).toBe(false);
    expect(await jobs()).toMatchObject([{ status: 'done', attempts: 3 }]);
    sb.clock.advance(1000);
    const boundary = now();
    expect(await queue(a, boundary)).toBe(true);
    expect(await queue(a, boundary)).toBe(false);
    // A still-fresh snapshot needs a later daily boundary. A plain event
    // without that boundary would be skipped by the worker.
    await sb.deps.pool.query("UPDATE jobs SET payload=payload-'dailyBoundary' WHERE kind='trust.refresh' AND status='ready'");
    await expect(queue(a, boundary)).rejects.toThrow(conflict);
    expect(await queue()).toBe(false);
  });

  it('continues past a failed store across sweep pages and records one service warning per blocked job', async () => {
    await policy();
    const db = sb.deps.pool;
    await queue();
    const dead = await exhaust();
    await db.query(`WITH extra AS (
      INSERT INTO persons(id,display_name,email,preferred_language)
      SELECT gen_random_uuid(),'Synthetic','sweep'||i||'@example.test','en' FROM generate_series(1,24) i RETURNING id
    ) INSERT INTO makers(person_id,market_id,public_name,locality,status,created_at)
      SELECT id,$1,'Synthetic','Fixture','draft',$2 FROM extra`, [marketId, now()]);
    await tx(async c => {
      await scheduleTrustSweep(c, now(), now(), false);
      await scheduleTrustSweep(c, now(), now(), true);
    });
    await Promise.all([runDueJobs(sb.deps, jobHandlers, { limit: 1 }), runDueJobs(sb.deps, jobHandlers, { limit: 1 })]);
    await drain(sb);
    const followups = async () => (await db.query("SELECT due_at,payload FROM jobs WHERE kind='trust.sweep' AND status='ready'")).rows;
    const snapshots = async () => (await db.query('SELECT maker_id,input_version FROM trust_snapshots')).rows;
    expect(await followups()).toEqual([{ due_at: new Date(+now() + day), payload: { daily: true } }]);
    expect(await snapshots()).toHaveLength(25);
    expect(await snapshots()).toContainEqual({ maker_id: b, input_version: 1 });
    const expected = [{ actor_kind: 'service', actor_id: null, subject_id: dead.id, subject_type: 'job',
      market_id: marketId, after: { makerId: a, inputVersion: 1 }, reason: null }];
    expect(await audits()).toEqual(expected);
    sb.clock.advance(day);
    await drain(sb);
    expect(await audits()).toEqual(expected);
    expect(await followups()).toEqual([{ due_at: new Date(+now() + day), payload: { daily: true } }]);
    expect(await snapshots()).toHaveLength(50);
    expect((await snapshots()).some(s => s.maker_id === a)).toBe(false);
    expect((await jobs()).filter(j => j.payload.makerId === a)).toEqual([dead]);
  });

  it('leaves an overdue worker follow-up retryable if the new revision is blocked', async () => {
    await policy();
    await queue();
    const [older] = await jobs();
    const db = sb.deps.pool;
    await db.query("UPDATE jobs SET due_at=due_at+interval '1 second' WHERE id=$1", [older.id]);
    await db.query('UPDATE makers SET version=version+1 WHERE id=$1', [a]);
    expect(await queue()).toBe(true);
    await db.query("UPDATE jobs SET max_attempts=1 WHERE id<>$1 AND kind='trust.refresh'", [older.id]);
    await runDueJobs(sb.deps, { 'trust.refresh': async () => { throw new Error('worker failure'); } });
    sb.clock.advance(1000);
    expect(await runDueJobs(sb.deps, jobHandlers)).toBe(1);
    const history = await jobs();
    expect(history).toHaveLength(2);
    expect(history.find(j => j.id === older.id)).toMatchObject({ status: 'ready', last_error: conflict });
    expect(history.find(j => j.id !== older.id)).toMatchObject({ status: 'dead', attempts: 1 });
    expect((await db.query('SELECT id FROM trust_snapshots')).rows).toEqual([]);
  });
});
