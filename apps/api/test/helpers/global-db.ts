import type { TestProject } from 'vitest/node';
import { createPool } from '../../src/db/pool';
import { migrate } from '../../src/db/migrate';
import { assertRunIdentity } from '../../src/ops/truncate';
import { createRunDatabase, dropRunDatabase, retainRunDatabase, type RunDatabase } from './run-db';

declare module 'vitest' {
  export interface ProvidedContext { testDb: { runId: string; url: string; ownerToken: string } }
}
async function cleanup(run: RunDatabase): Promise<void> {
  if (process.env.KEEP_TEST_DB === '1') {
    await retainRunDatabase(run.dbName, run);
    console.log(`kept ${run.dbName} for inspection`);
    return;
  }
  const outcome = await dropRunDatabase(run.dbName, run).catch(() => 'kept: cleanup refused');
  if (outcome !== 'dropped') console.warn(`${run.dbName} ${outcome}`);
}
export default async function setup(project: TestProject) {
  // No automatic sweep. Creation gets a fresh database and proves its own marker before migration.
  const run = await createRunDatabase();
  const pool = createPool(run.url, 2);
  try { await assertRunIdentity(pool, run); await migrate(pool); }
  catch (error) { await pool.end(); await cleanup(run); throw error; }
  await pool.end();
  project.provide('testDb', { runId: run.runId, url: run.url, ownerToken: run.ownerToken });
  return async () => cleanup(run);
}
