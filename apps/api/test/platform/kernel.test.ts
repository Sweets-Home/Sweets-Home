import { beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { loadConfig } from '../../src/config';
import { FakeClock } from '../../src/platform/clock';
import type { Deps } from '../../src/platform/deps';
import { runIdempotent } from '../../src/platform/idempotency';
import { claimJobs, completeJob, enqueueJob, failJob, renewLease, runDueJobs, type JobHandler } from '../../src/platform/jobs';
import { notify } from '../../src/platform/notifications';
import { recordAudit } from '../../src/platform/audit';
import { appendOutbox } from '../../src/platform/outbox';
import { createOperation, getOperationFor, settleOperation } from '../../src/platform/operations';
import { err } from '../../src/platform/errors';
import { randomUUID } from 'node:crypto';
import { resetDb, testPool } from '../helpers/db';

let pool: Pool;
let clock: FakeClock;
let deps: Deps;
let personId: string;

beforeEach(async () => {
  pool = await testPool();
  await resetDb(pool);
  clock = new FakeClock('2026-12-07T15:00:00.000Z');
  deps = { pool, clock, config: loadConfig(), payments: undefined };
  personId = (await pool.query(`INSERT INTO persons (display_name, email) VALUES ('Kernel Test', 'kernel@example.test') RETURNING id`)).rows[0].id;
});

describe('idempotent commands', () => {
  it('replays the first result and rejects a changed body', async () => {
    let calls = 0;
    const run = (body: unknown) => withTx(pool, (tx) =>
      runIdempotent(tx, { actorId: personId, verb: 'test.verb', key: 'key-12345', body, now: clock.now() }, async () => {
        calls += 1;
        return { statusCode: 201, body: { n: calls } };
      }));
    expect(await run({ a: 1, b: 2 })).toEqual({ statusCode: 201, body: { n: 1 }, replayed: false });
    expect(await run({ b: 2, a: 1 })).toEqual({ statusCode: 201, body: { n: 1 }, replayed: true });
    await expect(run({ a: 2 })).rejects.toMatchObject({ code: 'idempotency_key_reused', httpStatus: 409 });
    expect(calls).toBe(1);
  });
});

describe('jobs', () => {
  it('dedupes by operation key and waits for the due time', async () => {
    const dueAt = new Date('2026-12-07T15:05:00.000Z');
    expect(await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:1', payload: { v: 1 }, dueAt, now: clock.now() })).toBe(true);
    expect(await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:1', payload: { v: 2 }, dueAt, now: clock.now() })).toBe(false);
    const seen: unknown[] = [];
    const handlers: Record<string, JobHandler> = { 'test.echo': async (job) => { seen.push(job.payload); } };
    clock.set('2026-12-07T15:04:59.999Z');
    expect(await runDueJobs(deps, handlers)).toBe(0);
    clock.set('2026-12-07T15:05:00.000Z');
    expect(await runDueJobs(deps, handlers)).toBe(1);
    expect(await runDueJobs(deps, handlers)).toBe(0);
    expect(seen).toEqual([{ v: 1 }]);
  });

  it('reclaims a job whose lease expired after a worker crash', async () => {
    await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:2', payload: {}, dueAt: clock.now(), now: clock.now() });
    const [job] = await claimJobs(pool, { now: clock.now(), leaseMs: 60_000 });
    expect(await claimJobs(pool, { now: clock.now() })).toHaveLength(0);
    clock.advance(60_000);
    const reclaimed = await claimJobs(pool, { now: clock.now() });
    expect(reclaimed.map((j) => j.id)).toEqual([job.id]);
    expect(reclaimed[0].attempts).toBe(2);
  });

  it('skips a job whose lease ran out while an earlier job in the same batch was running (A11)', async () => {
    const seen: string[] = [];
    const handlers: Record<string, JobHandler> = {
      'test.slow': async () => { seen.push('slow'); clock.advance(61_000); },
      'test.echo': async () => { seen.push('echo'); },
    };
    await enqueueJob(pool, { kind: 'test.slow', operationKey: 'slow:1', payload: {}, dueAt: clock.now(), now: clock.now() });
    await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:after-slow', payload: {}, dueAt: new Date(clock.now().getTime() + 1), now: clock.now() });
    clock.advance(1);
    await runDueJobs(deps, handlers);
    expect(seen).toEqual(['slow']); // echo's lease expired before its turn, so this worker left it alone
    await runDueJobs(deps, handlers);
    expect(seen).toEqual(['slow', 'echo']); // reclaimed and run once
  });

  it('never lets a worker whose lease expired finish, fail or renew a job another worker reclaimed (A11)', async () => {
    await enqueueJob(pool, { kind: 'test.echo', operationKey: 'echo:lease', payload: {}, dueAt: clock.now(), now: clock.now() });
    const [l1] = await claimJobs(pool, { now: clock.now(), leaseMs: 60_000 });
    clock.advance(60_000);
    const [l2] = await claimJobs(pool, { now: clock.now(), leaseMs: 60_000 });
    expect(l2.id).toBe(l1.id);
    expect(l2.leaseToken).not.toBe(l1.leaseToken);
    expect(await completeJob(pool, l1, clock.now())).toBe(false);
    expect(await failJob(pool, l1, { now: clock.now(), error: new Error('stale') })).toBe(false);
    expect(await renewLease(pool, l1, { now: clock.now(), leaseMs: 60_000 })).toBe(false);
    expect((await pool.query(`SELECT status, last_error FROM jobs WHERE id = $1`, [l1.id])).rows[0]).toEqual({ status: 'leased', last_error: null });
    expect(await renewLease(pool, l2, { now: clock.now(), leaseMs: 60_000 })).toBe(true);
    expect(await completeJob(pool, l2, clock.now())).toBe(true);
    expect((await pool.query(`SELECT status FROM jobs WHERE id = $1`, [l1.id])).rows[0].status).toBe('done');
  });

  it('moves a job to dead after its attempt budget', async () => {
    await enqueueJob(pool, { kind: 'test.fail', operationKey: 'fail:1', payload: {}, dueAt: clock.now(), now: clock.now(), maxAttempts: 2 });
    const handlers: Record<string, JobHandler> = { 'test.fail': async () => { throw new Error('boom'); } };
    await runDueJobs(deps, handlers);
    clock.advance(10 * 60_000);
    await runDueJobs(deps, handlers);
    const { rows } = await pool.query(`SELECT status, attempts, last_error FROM jobs WHERE operation_key = 'fail:1'`);
    expect(rows[0]).toMatchObject({ status: 'dead', attempts: 2, last_error: 'boom' });
  });

  it('does not claim external-effect kinds when fenced', async () => {
    await enqueueJob(pool, { kind: 'payment.start', operationKey: 'pay:x', payload: {}, dueAt: clock.now(), now: clock.now() });
    expect(await runDueJobs(deps, {}, { fenced: true })).toBe(0);
  });
});

describe('notifications and audit', () => {
  it('records one notification per recipient, event and channel', async () => {
    const n = { recipientId: personId, eventKey: 'order.released:o1', kind: 'order.released', payload: {}, now: clock.now() };
    expect(await notify(pool, n)).toBe(true);
    expect(await notify(pool, n)).toBe(false);
  });

  it('keeps audit events append-only', async () => {
    await recordAudit(pool, { actorId: personId, action: 'test.action', subjectType: 'person', subjectId: personId, at: clock.now() });
    await expect(pool.query(`UPDATE audit_events SET reason = 'edited'`)).rejects.toThrow(/append-only/);
  });
});

describe('operation visibility and transactional event records', () => {
  it('hides an operation from unrelated people and keeps its first terminal result', async () => {
    const operationId = await createOperation(pool, { kind: 'fixture.operation', subjectId: personId, visibleTo: [personId], now: clock.now() });
    expect((await getOperationFor(pool, operationId, personId)).status).toBe('pending');
    await expect(getOperationFor(pool, operationId, randomUUID())).rejects.toMatchObject({ code: 'operation_not_found', httpStatus: 404 });
    await settleOperation(pool, { operationId, status: 'succeeded', result: { result: 'first' }, now: clock.now() });
    await settleOperation(pool, { operationId, status: 'failed', result: { result: 'later' }, now: clock.now() });
    expect(await getOperationFor(pool, operationId, personId)).toMatchObject({ status: 'succeeded', result: { result: 'first' } });
  });

  it('rolls back failed-command audit/outbox records, then commits them once on a successful retry', async () => {
    let reject = true;
    const execute = () => withTx(pool, tx => runIdempotent(tx, {
      actorId: personId, verb: 'fixture.atomic', key: 'atomic-key-123', body: { value: 1 }, now: clock.now(),
    }, async () => {
      await appendOutbox(tx, { eventType: 'fixture.changed', aggregateType: 'person', aggregateId: personId, aggregateVersion: 1, marketId: null, payload: { value: 1 }, occurredAt: clock.now() });
      await recordAudit(tx, { actorId: personId, action: 'fixture.changed', subjectType: 'person', subjectId: personId, at: clock.now() });
      if (reject) throw err.conflict('fixture_rejected');
      return { statusCode: 201, body: { accepted: true } };
    }));
    await expect(execute()).rejects.toMatchObject({ code: 'fixture_rejected' });
    for (const table of ['commands', 'audit_events', 'outbox']) expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
    reject = false;
    expect((await execute()).replayed).toBe(false); expect((await execute()).replayed).toBe(true);
    for (const table of ['commands', 'audit_events', 'outbox']) expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(1);
  });
});
