import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { resetDb, testPool } from './helpers/db';
import { createRunDatabase, dropRunDatabase } from './helpers/run-db';
import { freshSandbox } from './helpers/sandbox';

describe('foundation', () => {
  it('reports build and environment on /health', async () => {
    const { sb: { app } } = await freshSandbox();
    try {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok', build: 'local', environment: 'test' });
    } finally { await app.close(); }
  });

  it('applies migrations once and is idempotent', async () => {
    const pool = await testPool();
    expect(await migrate(pool)).toEqual([]);
    const { rows } = await pool.query(`SELECT extname FROM pg_extension WHERE extname = 'postgis'`);
    expect(rows).toHaveLength(1);
    const applied = await pool.query(`SELECT id FROM schema_migrations WHERE id = '003_identity_markets.sql'`);
    expect(applied.rows).toEqual([{ id: '003_identity_markets.sql' }]);
  });

  it('refuses live Stripe keys', () => {
    expect(() => loadConfig({ ...process.env, STRIPE_SECRET_KEY: 'sk_live_abc' })).toThrow(/test-mode/);
  });

  it('runs against this run\'s own database, never a shared one (T01, R2)', async () => {
    const pool = await testPool();
    const { rows } = await pool.query(`SELECT current_database() AS db`);
    expect(rows[0].db).toBe(`sah_test_${process.env.TEST_RUN_ID}`);
  });

  it('resets its own run database twice in a row and keeps the identity marker (T01, R3)', async () => {
    const pool = await testPool();
    await pool.query(`CREATE TABLE IF NOT EXISTS reset_probe (v text)`);
    await pool.query(`INSERT INTO reset_probe VALUES ('x')`);
    await resetDb(pool);
    await resetDb(pool); // the second reset still proves ownership: the marker survived the first
    expect((await pool.query(`SELECT count(*)::int AS n FROM reset_probe`)).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT run_id FROM test_run_identity`)).rows).toEqual([{ run_id: process.env.TEST_RUN_ID }]);
  });

  it('refuses to reset a database that belongs to another run, and leaves its fixtures intact (T01, R2)', async () => {
    const other = await createRunDatabase();
    const foreign = createPool(other.url, 2);
    try {
      await foreign.query(`CREATE TABLE fixture_probe (v text)`);
      await foreign.query(`INSERT INTO fixture_probe VALUES ('other run')`);
      await expect(resetDb(foreign)).rejects.toThrow(/not this test run's database/);
      expect((await foreign.query(`SELECT v FROM fixture_probe`)).rows).toEqual([{ v: 'other run' }]);
    } finally {
      await foreign.end();
      await dropRunDatabase(other.dbName, other);
    }
  });
});
