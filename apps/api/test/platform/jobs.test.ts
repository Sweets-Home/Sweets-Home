import { beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from '../../src/db/pool';
import { loadConfig } from '../../src/config';
import { FakeClock } from '../../src/platform/clock';
import type { Deps } from '../../src/platform/deps';
import { claimJobs, completeJob, enqueueJob, LeaseLost, runDueJobs, type Job, type JobHandler } from '../../src/platform/jobs';
import { resetDb, testPool } from '../helpers/db';

let pool: Pool;
let clock: FakeClock;
let deps: Deps;
function signal() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }

beforeEach(async () => {
  pool = await testPool(); await resetDb(pool);
  clock = new FakeClock('2026-12-07T15:00:00.000Z');
  deps = { pool, clock, config: loadConfig(), payments: undefined };
  await pool.query('CREATE TABLE IF NOT EXISTS lease_effects (operation_key text PRIMARY KEY, worker text NOT NULL)');
});

describe('R2-04a / R3 guarded job effects', () => {
  it('refuses the business effect of a handler that lost its lease while it ran', async () => {
    await enqueueJob(pool, { kind: 'test.guarded', operationKey: 'guard:lost', payload: {}, dueAt: clock.now(), now: clock.now() });
    const started = signal(); const resume = signal();
    let oldJob!: Job; let refused: unknown; let staleCallbackEntered = false;
    const first: Record<string, JobHandler> = {
      'test.guarded': async (job, _deps, lease) => {
        oldJob = job; started.resolve(); await resume.promise;
        try {
          await lease.withLease(async tx => {
            staleCallbackEntered = true;
            await tx.query('INSERT INTO lease_effects VALUES ($1, $2)', [job.operationKey, 'old worker']);
          });
        } catch (error) { refused = error; throw error; }
      },
    };
    const staleWorker = runDueJobs(deps, first);
    try {
      await started.promise;
      clock.advance(60_001);
      const second: Record<string, JobHandler> = {
        'test.guarded': async (job, _deps, lease) => lease.withLease(async tx => {
          await tx.query('INSERT INTO lease_effects VALUES ($1, $2)', [job.operationKey, 'new worker']);
        }),
      };
      expect(await runDueJobs(deps, second)).toBe(1);
    } finally { resume.resolve(); await staleWorker; }
    expect(refused).toBeInstanceOf(LeaseLost);
    expect(staleCallbackEntered).toBe(false);
    expect(await completeJob(pool, oldJob, clock.now())).toBe(false);
    expect((await pool.query('SELECT operation_key, worker FROM lease_effects')).rows).toEqual([{ operation_key: 'guard:lost', worker: 'new worker' }]);
    expect((await pool.query('SELECT status, attempts FROM jobs')).rows).toEqual([{ status: 'done', attempts: 2 }]);
  });

  it('holds the lease row lock in the same transaction as a valid local business write', async () => {
    await enqueueJob(pool, { kind: 'test.atomic', operationKey: 'guard:atomic', payload: {}, dueAt: clock.now(), now: clock.now() });
    const handlers: Record<string, JobHandler> = {
      'test.atomic': async (job, _deps, lease) => lease.withLease(async tx => {
        clock.advance(60_001);
        // Another real PostgreSQL connection would reclaim this expired lease if the guard released its lock before the write.
        expect(await claimJobs(pool, { now: clock.now() })).toHaveLength(0);
        await tx.query('INSERT INTO lease_effects VALUES ($1, $2)', [job.operationKey, 'guarded owner']);
      }),
    };
    await runDueJobs(deps, handlers);
    expect((await pool.query('SELECT worker FROM lease_effects')).rows).toEqual([{ worker: 'guarded owner' }]);
    expect((await pool.query('SELECT status FROM jobs')).rows).toEqual([{ status: 'done' }]);
  });

  it('rolls back a local business write if the guarded transaction fails', async () => {
    await enqueueJob(pool, { kind: 'test.rollback', operationKey: 'guard:rollback', payload: {}, dueAt: clock.now(), now: clock.now() });
    const handlers: Record<string, JobHandler> = {
      'test.rollback': async (job, _deps, lease) => lease.withLease(async tx => {
        await tx.query('INSERT INTO lease_effects VALUES ($1, $2)', [job.operationKey, 'must roll back']);
        throw new Error('guarded callback rejected');
      }),
    };
    await runDueJobs(deps, handlers);
    expect((await pool.query('SELECT * FROM lease_effects')).rows).toHaveLength(0);
    expect((await pool.query('SELECT status, last_error FROM jobs')).rows).toEqual([{ status: 'ready', last_error: 'guarded callback rejected' }]);
  });
});
