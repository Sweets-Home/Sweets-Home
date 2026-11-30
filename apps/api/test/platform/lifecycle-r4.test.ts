import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, access, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPool } from '../../src/db/pool';
import { assertRunIdentity, resetOwnedDatabase } from '../../src/ops/truncate';
import { adminUrl, createRunDatabase, dropRunDatabase, retainRunDatabase, sweepStaleRunDatabases, type RunDatabase } from '../helpers/run-db';
import { testPool } from '../helpers/db';

const childPath = fileURLToPath(new URL('../helpers/lifecycle-child.ts', import.meta.url));
const newOwner = () => ({ runId: randomBytes(6).toString('hex'), ownerToken: randomBytes(16).toString('hex') });
function launch(env: NodeJS.ProcessEnv) {
  const child = fork(childPath, [], { execArgv: ['--import', 'tsx'], env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages: Record<string, unknown>[] = [];
  const waiters: { type: string; resolve: (m: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = [];
  child.on('message', (message: unknown) => {
    const m = message as Record<string, unknown>;
    messages.push(m);
    for (const waiter of [...waiters]) if (m.type === waiter.type || m.type === 'error') {
      clearTimeout(waiter.timer); waiters.splice(waiters.indexOf(waiter), 1);
      if (m.type === 'error') waiter.reject(new Error(String(m.message))); else waiter.resolve(m);
    }
  });
  child.on('error', error => { for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.reject(error); } });
  child.on('exit', code => { for (const w of waiters.splice(0)) { clearTimeout(w.timer); w.reject(new Error(`proof child exited ${code} before reporting ${w.type}`)); } });
  return { child, wait(type: string): Promise<Record<string, unknown>> {
    const found = messages.find(m => m.type === type || m.type === 'error');
    if (found) return found.type === 'error' ? Promise.reject(new Error(String(found.message))) : Promise.resolve(found);
    if (child.exitCode !== null) return Promise.reject(new Error(`proof child already exited ${child.exitCode}`));
    return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`child did not report ${type}`)), 25_000); waiters.push({ type, resolve, reject, timer }); });
  } };
}
async function cleanupChild(runner: ReturnType<typeof launch>) {
  if (runner.child.exitCode !== null) return;
  if (runner.child.connected) { runner.child.send('cleanup'); await runner.wait('cleaned'); }
}
async function waitForFile(file: string) {
  for (let count = 0; count < 500; count += 1) {
    try { await access(file); return; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  throw new Error('create pause signal was not observed');
}
async function exists(name: string) {
  const admin = new pg.Client({ connectionString: adminUrl() }); await admin.connect();
  try { return (await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount === 1; }
  finally { await admin.end(); }
}
async function fixture(run: RunDatabase) {
  const pool = createPool(run.url, 1);
  await pool.query('CREATE TABLE lifecycle_probe (value text NOT NULL)');
  await pool.query("INSERT INTO lifecycle_probe VALUES ('belongs to this run')");
  return pool;
}

describe('T01 R4 lifecycle proofs on PostgreSQL 16', () => {
  // Keep this executing Vitest run visibly connected while explicit sweep proofs inspect the server.
  beforeAll(async () => { await testPool(); });
  it('R4-1: B explicitly sweeps, migrates and tears down while A pauses before stamping; A survives', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sah-r4-create-'));
    const gate = path.join(dir, 'resume');
    const owner = newOwner();
    const a = launch({ LIFECYCLE_PROOF_MODE: 'paused-create', LIFECYCLE_RUN_ID: owner.runId, LIFECYCLE_OWNER_TOKEN: owner.ownerToken, RUN_DB_PAUSE_AFTER_CREATE: gate });
    try {
      await waitForFile(`${gate}.created`);
      const b = launch({ LIFECYCLE_PROOF_MODE: 'sweep-then-create', RUN_DB_PAUSE_AFTER_CREATE: '' });
      const observed = await b.wait('swept');
      expect(observed.fixtureSurvived).toBe(true);
      expect((observed.sweep as { skipped: unknown[] }).skipped).toContainEqual({ name: `sah_test_${owner.runId}`, why: 'marker missing or unreadable' });
      expect(await exists(`sah_test_${owner.runId}`)).toBe(true);
      expect(await exists(`sah_test_${observed.runId}`)).toBe(false);
      await writeFile(gate, 'resume');
      const { run } = await a.wait('ready');
      const pool = createPool((run as RunDatabase).url, 1);
      try { expect((await pool.query('SELECT value FROM lifecycle_fixture')).rows).toEqual([{ value: owner.runId }]); }
      finally { await pool.end(); }
    } finally { await writeFile(gate, 'resume'); await cleanupChild(a); await rm(dir, { recursive: true, force: true }); }
  }, 60_000);

  it('R4-2a: missing marker makes sweep, reset, teardown and retain leave fixtures untouched', async () => {
    const run = await createRunDatabase(); const pool = await fixture(run);
    try {
      await pool.query('DROP TABLE public.test_run_identity');
      expect((await sweepStaleRunDatabases({ apply: true })).skipped).toContainEqual({ name: run.dbName, why: 'marker missing or unreadable' });
      await expect(resetOwnedDatabase(pool, run)).rejects.toThrow(/not this test run's database/);
      await expect(dropRunDatabase(run.dbName, run)).rejects.toThrow(/not owned/);
      await expect(retainRunDatabase(run.dbName, run)).rejects.toThrow(/not owned/);
      expect((await pool.query('SELECT value FROM lifecycle_probe')).rows).toEqual([{ value: 'belongs to this run' }]);
    } finally {
      // Restore only this test's deliberately removed marker, using the original owner, for owned cleanup.
      await pool.query('CREATE TABLE public.test_run_identity (run_id text PRIMARY KEY, owner_token text NOT NULL, retained boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now())');
      await pool.query('INSERT INTO public.test_run_identity (run_id, owner_token) VALUES ($1, $2)', [run.runId, run.ownerToken]);
      await pool.end(); await dropRunDatabase(run.dbName, run);
    }
  });

  it('R4-2b: revoked marker read access is never interpreted as cleanup permission', async () => {
    const run = await createRunDatabase(); const pool = await fixture(run);
    const role = `sah_marker_${randomBytes(6).toString('hex')}`;
    const original = process.env.DATABASE_URL_TEST_ADMIN;
    const adminConnection = adminUrl();
    let restricted: pg.Pool | undefined;
    try {
      await pool.query(`CREATE ROLE "${role}" NOLOGIN`);
      await pool.query(`GRANT USAGE ON SCHEMA public TO "${role}"`);
      await pool.query(`GRANT SELECT ON lifecycle_probe TO "${role}"`);
      await pool.query(`GRANT SELECT ON public.test_run_identity TO "${role}"`);
      const url = new URL(run.url); url.searchParams.set('options', `-c role=${role}`);
      restricted = createPool(url.toString(), 1);
      expect((await restricted.query('SELECT run_id FROM public.test_run_identity')).rows).toEqual([{ run_id: run.runId }]);
      await pool.query(`REVOKE SELECT ON public.test_run_identity FROM "${role}"`);
      await expect(assertRunIdentity(restricted, run)).rejects.toThrow(/not this test run's database/);
      await expect(resetOwnedDatabase(restricted, run)).rejects.toThrow(/not this test run's database/);
      const maintenance = new URL(adminConnection); maintenance.searchParams.set('options', `-c role=${role}`);
      process.env.DATABASE_URL_TEST_ADMIN = maintenance.toString();
      expect((await sweepStaleRunDatabases({ apply: true })).skipped).toContainEqual({ name: run.dbName, why: 'marker missing or unreadable' });
      await expect(dropRunDatabase(run.dbName, run)).rejects.toThrow(/not owned/);
      await expect(retainRunDatabase(run.dbName, run)).rejects.toThrow(/not owned/);
      expect((await restricted.query('SELECT value FROM lifecycle_probe')).rows).toEqual([{ value: 'belongs to this run' }]);
    } finally {
      if (original === undefined) delete process.env.DATABASE_URL_TEST_ADMIN; else process.env.DATABASE_URL_TEST_ADMIN = original;
      await restricted?.end(); await pool.end(); await dropRunDatabase(run.dbName, run);
      const admin = new pg.Client({ connectionString: adminConnection }); await admin.connect();
      try { await admin.query(`DROP ROLE "${role}"`); } finally { await admin.end(); }
    }
  });

  it('R4-3: a colliding browser E2E run cannot migrate, reset or tear down the existing database', async () => {
    const run = await createRunDatabase(); const pool = await fixture(run);
    try {
      const second = launch({ LIFECYCLE_PROOF_MODE: 'collision', E2E_RUN_ID: run.runId, E2E_OWNER_TOKEN: randomBytes(16).toString('hex'), RUN_DB_PAUSE_AFTER_CREATE: '' });
      const result = await second.wait('collision');
      expect(result).toMatchObject({ refused: true, code: '42P04', teardownAttempted: false });
      expect((await pool.query('SELECT value FROM lifecycle_probe')).rows).toEqual([{ value: 'belongs to this run' }]);
      await assertRunIdentity(pool, run);
      expect((await pool.query("SELECT to_regclass('public.schema_migrations') AS name")).rows[0].name).toBe(null);
    } finally { await pool.end(); await dropRunDatabase(run.dbName, run); }
  });

  it('R4-4: expired but connected run is skipped; plain DROP refuses without terminating it', async () => {
    const run = await createRunDatabase(); const pool = await fixture(run);
    try {
      await pool.query("UPDATE public.test_run_identity SET created_at = now() - interval '25 hours'");
      const result = await sweepStaleRunDatabases({ apply: true });
      expect(result.skipped).toContainEqual(expect.objectContaining({ name: run.dbName, why: expect.stringContaining('active session') }));
      await expect(dropRunDatabase(run.dbName, run)).rejects.toThrow(/being accessed/);
      expect((await pool.query('SELECT value FROM lifecycle_probe')).rows).toHaveLength(1);
    } finally { await pool.end(); await dropRunDatabase(run.dbName, run); }
  });

  it('R4-5: actual global teardown with KEEP_TEST_DB=1 retains the run against all cleanup', async () => {
    const child = launch({ LIFECYCLE_PROOF_MODE: 'retained', KEEP_TEST_DB: '1', RUN_DB_PAUSE_AFTER_CREATE: '' });
    const { run } = await child.wait('retained'); const retained = run as RunDatabase;
    try {
      expect(await exists(retained.dbName)).toBe(true);
      expect(await dropRunDatabase(retained.dbName, retained)).toBe('kept');
      expect((await sweepStaleRunDatabases({ apply: true })).skipped).toContainEqual({ name: retained.dbName, why: 'retained' });
    } finally { await cleanupChild(child); }
  });

  it('R4-6: two owned resets preserve marker; foreign IDs and tokens cannot reset, drop or retain', async () => {
    const run = await createRunDatabase(); const pool = await fixture(run);
    try {
      for (const foreign of [{ ...run, runId: randomBytes(6).toString('hex') }, { ...run, ownerToken: randomBytes(16).toString('hex') }]) {
        await expect(resetOwnedDatabase(pool, foreign)).rejects.toThrow(/not this test run's database/);
        await expect(dropRunDatabase(run.dbName, foreign)).rejects.toThrow(/not owned/);
        await expect(retainRunDatabase(run.dbName, foreign)).rejects.toThrow(/not owned/);
      }
      expect((await pool.query('SELECT value FROM lifecycle_probe')).rows).toHaveLength(1);
      await resetOwnedDatabase(pool, run); await resetOwnedDatabase(pool, run);
      await assertRunIdentity(pool, run);
      expect((await pool.query('SELECT value FROM lifecycle_probe')).rows).toHaveLength(0);
    } finally { await pool.end(); await dropRunDatabase(run.dbName, run); }
  });

  it('listing an expired, disconnected owned run does not drop it; explicit apply does', async () => {
    const run = await createRunDatabase(); const pool = createPool(run.url, 1);
    await pool.query("UPDATE public.test_run_identity SET created_at = now() - interval '25 hours'"); await pool.end();
    expect((await sweepStaleRunDatabases()).eligible).toContain(run.dbName);
    expect(await exists(run.dbName)).toBe(true);
    expect((await sweepStaleRunDatabases({ apply: true })).dropped).toContain(run.dbName);
    expect(await exists(run.dbName)).toBe(false);
  });
});
