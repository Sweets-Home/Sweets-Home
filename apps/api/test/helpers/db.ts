import { createPool, type Pool } from '../../src/db/pool';
import { migrate } from '../../src/db/migrate';
import { assertRunIdentity, ownRun, resetOwnedDatabase } from '../../src/ops/truncate';

let pool: Pool | undefined;
let initializing: Promise<Pool> | undefined;
let closing: Promise<void> | undefined;

async function initializePool(): Promise<Pool> {
  const url = process.env.DATABASE_URL_TEST;
  if (!url) throw new Error('DATABASE_URL_TEST is not set');
  const candidate = createPool(url, 25);
  try {
    await assertRunIdentity(candidate, ownRun());
    await migrate(candidate);
    pool = candidate; // Publish only after both ownership proof and migration succeed.
    return candidate;
  } catch (error) {
    await candidate.end().catch(() => undefined);
    throw error;
  }
}

export async function testPool(): Promise<Pool> {
  if (closing) await closing;
  if (pool) return pool;
  initializing ??= initializePool().finally(() => { initializing = undefined; });
  return initializing;
}

/** Empties this run's tables through the one shared reset, which checks the database identity first, every time (R3). */
export async function resetDb(p: Pool): Promise<void> {
  await resetOwnedDatabase(p, ownRun());
}

export async function closeTestPool(): Promise<void> {
  closing ??= (async () => {
    await initializing?.catch(() => undefined);
    const current = pool;
    pool = undefined;
    await current?.end();
  })().finally(() => { closing = undefined; });
  await closing;
}
