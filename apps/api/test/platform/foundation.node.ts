import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../../src/config';
import { buildServer } from '../../src/server';
import { assertRunIdentity, ownRun, resetOwnedDatabase } from '../../src/ops/truncate';
import type { Queryable } from '../../src/db/pool';

const fixture = {
  APP_ENV: 'test', DATABASE_URL: 'postgres://fixture:fixture@localhost/unused',
  DEV_TOKEN_SECRET: 'synthetic-local-test-secret-0123456789',
  HANDOFF_CODE_SECRET: 'synthetic-handoff-0123456789', PAYMENT_PROVIDER: 'fake', BUILD_ID: 'unit-proof',
};

test('health and allowed CORS origin use the configured sandbox build', async () => {
  const app = await buildServer({ config: loadConfig({ ...fixture, CORS_ORIGINS: 'https://fixture.example' }) });
  try {
    const response = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://fixture.example' } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { status: 'ok', build: 'unit-proof', environment: 'test' });
    assert.equal(response.headers['access-control-allow-origin'], 'https://fixture.example');
    const foreign = await app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://foreign.example' } });
    assert.equal(foreign.headers['access-control-allow-origin'], undefined);
  } finally { await app.close(); }
});

test('production environment and live provider credentials fail closed', () => {
  assert.throws(() => loadConfig({ ...fixture, APP_ENV: 'production' }));
  assert.throws(() => loadConfig({ ...fixture, STRIPE_SECRET_KEY: 'sk_live_synthetic_rejected' }), /test-mode/);
  assert.throws(() => loadConfig({ ...fixture, PAYMENT_PROVIDER: 'stripe' }), /requires/);
  assert.equal(loadConfig({ ...fixture, STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' }).PAYMENT_PROVIDER, 'fake');
});

function queryFixture(name: string, markers: unknown[], tables: string[] = []) {
  const commands: string[] = [];
  const db = {
    async query(sql: string) {
      commands.push(sql);
      if (sql.includes('current_database()')) return { rows: [{ db: name }] };
      if (sql.includes('FROM public.test_run_identity')) return { rows: markers };
      if (sql.includes('FROM pg_tables')) return { rows: tables.map(t => ({ t })) };
      return { rows: [] };
    },
  } as Queryable;
  return { db, commands };
}

const owner = { runId: '0123456789ab', ownerToken: 'a'.repeat(32) };
for (const [label, name, markers, candidate] of [
  ['developer database', 'sah_dev', [{ ...owner }], owner],
  ['foreign run id', 'sah_test_0123456789ab', [{ ...owner }], { ...owner, runId: 'abcdef123456' }],
  ['foreign token', 'sah_test_0123456789ab', [{ ...owner }], { ...owner, ownerToken: 'b'.repeat(32) }],
  ['missing marker', 'sah_test_0123456789ab', [], owner],
  ['multiple markers', 'sah_test_0123456789ab', [{ ...owner }, { ...owner }], owner],
] as const) {
  test(`reset refuses ${label} before issuing TRUNCATE`, async () => {
    const { db, commands } = queryFixture(name, [...markers]);
    await assert.rejects(resetOwnedDatabase(db, candidate), /not this test run's database/);
    assert.equal(commands.some(sql => sql.includes('TRUNCATE')), false);
  });
}

test('name must agree with the marker, even if marker and supplied owner agree', async () => {
  const { db } = queryFixture('sah_test_abcdef123456', [{ ...owner }]);
  await assert.rejects(assertRunIdentity(db, owner), /not this test run's database/);
});

test('reset quotes identifiers and always protects identity and migration tables', async () => {
  const { db, commands } = queryFixture(`sah_test_${owner.runId}`, [{ ...owner }], ['a"quoted']);
  await resetOwnedDatabase(db, owner);
  assert(commands.some(sql => sql.includes('TRUNCATE public."a""quoted"')));
  assert(commands.some(sql => sql.includes('FROM pg_tables') && sql.includes('ANY')));
});

test('ownRun never combines credentials from different Vitest and browser runs', () => {
  const keys = ['TEST_RUN_ID', 'TEST_OWNER_TOKEN', 'E2E_RUN_ID', 'E2E_OWNER_TOKEN'] as const;
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    process.env.TEST_RUN_ID = owner.runId;
    process.env.E2E_OWNER_TOKEN = owner.ownerToken;
    assert.throws(() => ownRun(), /no run owner/);
    process.env.TEST_OWNER_TOKEN = owner.ownerToken;
    assert.deepEqual(ownRun(), owner);
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
    }
  }
});

test('automatic sweeping is absent from global setup and CI; CLI requires explicit apply', async () => {
  const globalSetup = await readFile(new URL('../helpers/global-db.ts', import.meta.url), 'utf8');
  const ci = await readFile(new URL('../../../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const cli = await readFile(new URL('../../scripts/sweep-test-dbs.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(globalSetup, /\bsweepStaleRunDatabases\s*\(/);
  assert.doesNotMatch(ci, /test:db:sweep|sweep-test-dbs/);
  assert.match(cli, /process\.argv\.includes\('--apply'\)/);
});
