import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, type Config } from '../config';
import { migrate } from '../db/migrate';
import { createPool, withTx, type Pool } from '../db/pool';
import { assertRunIdentity } from '../ops/truncate';
import { createRunDatabase, dropRunDatabase, retainRunDatabase, type RunDatabase } from '../../test/helpers/run-db';
import { fakeSandboxEnabled } from './offset-clock';
import { seedTierPolicies, seedWorld } from './seed';

export function sandboxCliConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const config = loadConfig(env);
  if (!fakeSandboxEnabled(config)) throw new Error('Sandbox commands require an unfenced fake environment');
  let admin: URL | undefined;
  try { admin = new URL(env.DATABASE_URL_TEST_ADMIN ?? ''); } catch { /* Reject before database creation. */ }
  if (!admin || !['postgres:', 'postgresql:'].includes(admin.protocol)
    || !['localhost', '127.0.0.1'].includes(admin.hostname) || admin.pathname !== '/postgres'
    || admin.search || admin.hash) {
    throw new Error('Sandbox commands require an explicit local DATABASE_URL_TEST_ADMIN for postgres');
  }
  return config;
}

export async function withOwnedSandboxDatabase<T>(
  action: (pool: Pool, config: Config, run: RunDatabase) => Promise<T>, retainOnSuccess = false,
): Promise<{ value: T; dbName: string; retained: boolean }> {
  const config = sandboxCliConfig();
  const run = await createRunDatabase();
  const pool = createPool(run.url, 25);
  let completed = false;
  const keep = process.env.KEEP_TEST_DB === '1';
  try {
    await assertRunIdentity(pool, run);
    await migrate(pool);
    const value = await action(pool, { ...config, DATABASE_URL: run.url }, run);
    completed = true;
    return { value, dbName: run.dbName, retained: keep || retainOnSuccess };
  } finally {
    try { await pool.end(); }
    finally {
      if (keep || (completed && retainOnSuccess)) await retainRunDatabase(run.dbName, run);
      else await dropRunDatabase(run.dbName, run);
    }
  }
}

async function seed() {
  const { dbName } = await withOwnedSandboxDatabase(pool => withTx(pool, async tx => { await seedWorld(tx); await seedTierPolicies(tx); }), true);
  console.log(`Seeded fresh synthetic sandbox ${dbName} with 2 founders, 1 support agent, 2 makers, 2 buyers and 3 listings.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await seed().catch(() => {
    console.error('Sandbox seed failed. Check the explicit fake configuration and local PostgreSQL 16 sandbox.');
    process.exitCode = 1;
  });
}
