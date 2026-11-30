import { execFile, type Serializable } from 'node:child_process';
import { promisify } from 'node:util';
import { createPool } from '../../src/db/pool';
import { migrate } from '../../src/db/migrate';
import { assertRunIdentity, resetOwnedDatabase } from '../../src/ops/truncate';
import setup from './global-db';
import { createRunDatabase, dropRunDatabase, type RunDatabase } from './run-db';
import type { TestProject } from 'vitest/node';

let owned: RunDatabase | undefined;
const send = (message: unknown) => new Promise<void>((resolve, reject) => {
  if (!process.send) { reject(new Error('proof child requires an IPC channel')); return; }
  process.send(message as Serializable, error => error ? reject(error) : resolve());
});
async function closeOwned() {
  if (!owned) return;
  const pool = createPool(owned.url, 1);
  try {
    await assertRunIdentity(pool, owned);
    await pool.query('UPDATE public.test_run_identity SET retained = false WHERE run_id = $1 AND owner_token = $2', [owned.runId, owned.ownerToken]);
  }
  finally { await pool.end(); }
  await dropRunDatabase(owned.dbName, owned);
}

process.on('message', async message => {
  if (message !== 'cleanup') return;
  try { await closeOwned(); await send({ type: 'cleaned' }); process.disconnect(); }
  catch (error) { await send({ type: 'error', message: (error as Error).message }); process.exitCode = 1; process.disconnect(); }
});

try {
  const mode = process.env.LIFECYCLE_PROOF_MODE;
  if (mode === 'collision') {
    try {
      owned = await createRunDatabase(process.env.E2E_RUN_ID, process.env.E2E_OWNER_TOKEN);
      const pool = createPool(owned.url, 1);
      try { await migrate(pool); await resetOwnedDatabase(pool, owned); }
      finally { await pool.end(); }
      await send({ type: 'collision', refused: false });
    } catch (error) {
      await send({ type: 'collision', refused: true, code: (error as { code?: string }).code, teardownAttempted: owned !== undefined });
    }
    process.disconnect();
  } else if (mode === 'retained') {
    const provided: Record<string, unknown> = {};
    const teardown = await setup({ provide(key: string, value: unknown) { provided[key] = value; } } as unknown as TestProject);
    const identity = provided.testDb as { runId: string; url: string; ownerToken: string };
    owned = { ...identity, dbName: `sah_test_${identity.runId}` };
    await teardown();
    await send({ type: 'retained', run: owned });
  } else {
    let sweep: unknown;
    if (mode === 'sweep-then-create') {
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/sweep-test-dbs.ts', '--apply'], { cwd: process.cwd(), env: process.env });
      sweep = JSON.parse(stdout);
    }
    owned = await createRunDatabase(process.env.LIFECYCLE_RUN_ID, process.env.LIFECYCLE_OWNER_TOKEN);
    const pool = createPool(owned.url, 1);
    try {
      await migrate(pool);
      await pool.query('CREATE TABLE lifecycle_fixture (value text NOT NULL)');
      await pool.query('INSERT INTO lifecycle_fixture VALUES ($1)', [owned.runId]);
      const { rows } = await pool.query('SELECT value FROM lifecycle_fixture');
      if (rows.length !== 1 || rows[0].value !== owned.runId) throw new Error('child fixture was lost');
    } finally { await pool.end(); }
    if (mode === 'sweep-then-create') {
      const runId = owned.runId;
      await closeOwned(); owned = undefined;
      await send({ type: 'swept', sweep, runId, fixtureSurvived: true });
      process.disconnect();
    } else {
      await send({ type: 'ready', run: owned });
    }
  }
} catch (error) {
  await send({ type: 'error', message: (error as Error).message });
  process.exitCode = 1; process.disconnect();
}
