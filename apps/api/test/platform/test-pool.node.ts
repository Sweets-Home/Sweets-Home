import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { testPool, closeTestPool } from '../helpers/db';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function withFakePool(run: (state: ReturnType<typeof fakeState>) => Promise<void>) {
  const original = pg.Pool;
  const previous = { DATABASE_URL_TEST: process.env.DATABASE_URL_TEST, TEST_RUN_ID: process.env.TEST_RUN_ID, TEST_OWNER_TOKEN: process.env.TEST_OWNER_TOKEN };
  const state = fakeState();
  pg.Pool = state.FakePool as unknown as typeof pg.Pool;
  process.env.DATABASE_URL_TEST = 'postgres://fixture:fixture@localhost/sah_test_0123456789ab';
  process.env.TEST_RUN_ID = '0123456789ab';
  process.env.TEST_OWNER_TOKEN = 'a'.repeat(32);
  try { await run(state); }
  finally {
    state.gate?.resolve();
    await closeTestPool();
    pg.Pool = original;
    for (const key of Object.keys(previous) as (keyof typeof previous)[]) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
}

function fakeState() {
  const state = {
    failIdentity: false, failMigration: false,
    gate: undefined as ReturnType<typeof deferred> | undefined,
    entered: deferred(), instances: [] as FakePool[], migrations: 0,
  };
  class FakePool {
    ended = 0;
    queries: string[] = [];
    constructor() { state.instances.push(this); }
    async query(sql: string) {
      this.queries.push(sql);
      if (sql.includes('current_database()')) return { rows: [{ db: 'sah_test_0123456789ab' }], rowCount: 1 };
      if (sql.includes('FROM public.test_run_identity')) {
        state.entered.resolve();
        if (state.gate) await state.gate.promise;
        if (state.failIdentity) throw new Error('synthetic marker read denied');
        return { rows: [{ runId: '0123456789ab', ownerToken: 'a'.repeat(32) }], rowCount: 1 };
      }
      if (sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations') && state.failMigration) throw new Error('synthetic migration failure');
      if (sql.includes('CREATE EXTENSION IF NOT EXISTS postgis')) state.migrations += 1;
      return { rows: [], rowCount: 0 };
    }
    async connect() { return { query: (sql: string) => this.query(sql), release() {} }; }
    async end() { this.ended += 1; }
  }
  return Object.assign(state, { FakePool });
}

test('failed ownership initialization closes the candidate; retry revalidates and rejects again', async () => {
  await withFakePool(async state => {
    state.failIdentity = true;
    await assert.rejects(testPool(), /not this test run's database/);
    await assert.rejects(testPool(), /not this test run's database/);
    assert.equal(state.instances.length, 2);
    assert.deepEqual(state.instances.map(pool => pool.queries.length), [2, 2]);
    assert.deepEqual(state.instances.map(pool => pool.ended), [1, 1]);
    assert.equal(state.migrations, 0);
  });
});

test('concurrent callers share initialization and cannot see the pool before identity and migration finish', async () => {
  await withFakePool(async state => {
    state.gate = deferred();
    let settled = 0;
    const calls = [testPool(), testPool(), testPool()];
    for (const call of calls) void call.then(() => { settled += 1; });
    try {
      await state.entered.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(settled, 0);
      assert.equal(state.instances.length, 1);
      state.gate.resolve();
      const pools = await Promise.all(calls);
      assert.equal(pools[0], pools[1]); assert.equal(pools[1], pools[2]);
      assert.equal(state.migrations, 1);
      assert.equal(state.instances[0].queries.filter(sql => sql.includes('FROM public.test_run_identity')).length, 1);
    } finally { state.gate.resolve(); await Promise.allSettled(calls); }
  });
});

test('failed migration closes the proven candidate; a subsequent call starts a new proven initialization', async () => {
  await withFakePool(async state => {
    state.failMigration = true;
    await assert.rejects(testPool(), /synthetic migration failure/);
    assert.equal(state.instances[0].ended, 1);
    state.failMigration = false;
    const retried = await testPool();
    assert.equal(state.instances.length, 2);
    assert.equal(retried, state.instances[1]);
    assert.equal(state.instances[1].queries.filter(sql => sql.includes('FROM public.test_run_identity')).length, 1);
    assert.equal(state.migrations, 1);
  });
});

test('closing waits for initialization and a caller arriving during close gets a new initialized pool', async () => {
  await withFakePool(async state => {
    state.gate = deferred();
    const first = testPool();
    await state.entered.promise;
    const closing = closeTestPool();
    const next = testPool();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(state.instances.length, 1);
      assert.equal(state.instances[0].ended, 0);
      state.gate.resolve();
      const original = await first;
      await closing;
      const replacement = await next;
      assert.notEqual(original, replacement);
      assert.equal(state.instances[0].ended, 1);
      assert.equal(state.instances.length, 2);
    } finally { state.gate.resolve(); await Promise.allSettled([first, closing, next]); }
  });
});
