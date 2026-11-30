import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock, systemClock } from '../../src/platform/clock';
import { DomainError, err } from '../../src/platform/errors';
import { digest } from '../../src/platform/idempotency';
import { completeJob, LeaseLost, runDueJobs, type JobHandler } from '../../src/platform/jobs';
import type { Deps } from '../../src/platform/deps';

function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
test('clock snapshots do not mutate the controlled time', () => {
  const clock = new FakeClock('2026-12-07T15:00:00Z'); const snapshot = clock.now(); snapshot.setTime(0);
  assert.equal(clock.now().toISOString(), '2026-12-07T15:00:00.000Z');
  clock.advance(1000); assert.equal(clock.now().toISOString(), '2026-12-07T15:00:01.000Z');
  clock.set('2026-12-08T00:00:00Z'); assert.equal(clock.now().toISOString(), '2026-12-08T00:00:00.000Z');
  assert(systemClock.now() instanceof Date);
});
test('domain failures retain machine code, HTTP status and structured details', () => {
  const failure = err.conflict('fixture_conflict', { expected: 1 });
  assert(failure instanceof DomainError); assert.equal(failure.code, 'fixture_conflict'); assert.equal(failure.httpStatus, 409); assert.deepEqual(failure.details, { expected: 1 });
  assert.equal(err.forbidden().httpStatus, 403); assert.equal(err.unauthenticated().httpStatus, 401);
});
test('command digests canonicalize object keys while retaining material changes and array order', () => {
  assert.equal(digest({ b: { y: 2, x: 1 }, a: [1, 2] }), digest({ a: [1, 2], b: { x: 1, y: 2 } }));
  assert.notEqual(digest({ a: [1, 2] }), digest({ a: [2, 1] }));
  assert.notEqual(digest({ amount: 1 }), digest({ amount: 2 }));
});

function fixture() {
  const state = { token: 'claim-a', status: 'ready', attempts: 0, effect: 0, commits: 0, rollbacks: 0, lockHeld: false, effectWasLocked: false };
  const clock = new FakeClock('2026-12-07T15:00:00Z');
  const job = { id: 'fixture-job', kind: 'test.guarded', operationKey: 'stable-operation', payload: {}, attempts: 1, maxAttempts: 8, dueAt: clock.now(), leaseToken: 'claim-a' };
  async function query(sql: string, values: unknown[] = []) {
    if (sql.includes('UPDATE jobs SET status = \'leased\'')) {
      if (state.status !== 'ready') return { rows: [], rowCount: 0 };
      state.status = 'leased'; state.attempts += 1; return { rows: [{ ...job }], rowCount: 1 };
    }
    if (sql.includes('UPDATE jobs SET lease_expires_at')) return { rows: [], rowCount: state.status === 'leased' && values[1] === state.token ? 1 : 0 };
    if (sql.includes('FOR UPDATE') && sql.trimStart().startsWith('SELECT')) {
      const valid = state.status === 'leased' && values[1] === state.token;
      if (valid) state.lockHeld = true;
      return { rows: valid ? [{ id: job.id }] : [], rowCount: valid ? 1 : 0 };
    }
    if (sql === 'BEGIN') return { rows: [], rowCount: 0 };
    if (sql === 'COMMIT') { state.commits += 1; state.lockHeld = false; return { rows: [], rowCount: 0 }; }
    if (sql === 'ROLLBACK') { state.rollbacks += 1; state.effect = 0; state.lockHeld = false; return { rows: [], rowCount: 0 }; }
    if (sql === 'FIXTURE LOCAL WRITE') { state.effect += 1; state.effectWasLocked = state.lockHeld; return { rows: [], rowCount: 1 }; }
    if (sql.includes('UPDATE jobs SET status')) {
      const valid = state.status === 'leased' && values[1] === state.token;
      if (valid) state.status = sql.includes("status = 'done'") ? 'done' : 'ready';
      return { rows: [], rowCount: valid ? 1 : 0 };
    }
    throw new Error('unexpected fixture query');
  }
  const pool = { query, async connect() { return { query, release() {} }; } };
  const deps = { pool, clock, config: {}, payments: undefined } as unknown as Deps;
  return { state, deps, job };
}
test('every job handler receives a guarded local-write transaction', async () => {
  const { state, deps } = fixture();
  const handlers: Record<string, JobHandler> = { 'test.guarded': async (_job, _deps, lease) => {
    assert.equal(typeof lease.withLease, 'function');
    await lease.withLease(tx => tx.query('FIXTURE LOCAL WRITE'));
  } };
  await runDueJobs(deps, handlers);
  assert.equal(state.effect, 1); assert.equal(state.effectWasLocked, true); assert.equal(state.commits, 1);
});
test('lost-token guard refuses its callback and does not overwrite the replacement owner', async () => {
  const { state, deps, job } = fixture(); const started = deferred(); const resume = deferred(); let refusal: unknown;
  const handlers: Record<string, JobHandler> = { 'test.guarded': async (_job, _deps, lease) => {
    started.resolve(); await resume.promise;
    try { await lease.withLease(tx => tx.query('FIXTURE LOCAL WRITE')); }
    catch (error) { refusal = error; throw error; }
  } };
  const running = runDueJobs(deps, handlers); await started.promise;
  state.token = 'replacement-claim'; state.status = 'done'; resume.resolve(); await running;
  assert(refusal instanceof LeaseLost); assert.equal(state.effect, 0); assert.equal(state.status, 'done'); assert.equal(state.rollbacks, 1);
  assert.equal(await completeJob(deps.pool, job, deps.clock.now()), false);
});
test('guarded callback failure rolls its local effect back', async () => {
  const { state, deps } = fixture();
  const handlers: Record<string, JobHandler> = { 'test.guarded': async (_job, _deps, lease) => lease.withLease(async tx => {
    await tx.query('FIXTURE LOCAL WRITE'); throw new Error('synthetic callback rejection');
  }) };
  await runDueJobs(deps, handlers);
  assert.equal(state.effect, 0); assert.equal(state.commits, 0); assert.equal(state.rollbacks, 1); assert.equal(state.status, 'ready');
});
