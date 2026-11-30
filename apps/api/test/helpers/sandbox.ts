import { createSandbox, type Sandbox } from '../../src/sandbox/driver';
import { seedWorld } from '../../src/sandbox/seed';
import { SANDBOX_IDS, seedPeopleAndMarkets } from '../../src/sandbox/seed';
import { FakeClock } from '../../src/platform/clock';
import { withTx } from '../../src/db/pool';
import { resetDb, testPool } from './db';

export async function freshSandbox(opts: { clockIso?: string } = {}): Promise<{ sb: Sandbox; ids: typeof SANDBOX_IDS }> {
  const pool = await testPool();
  await resetDb(pool);
  await withTx(pool, seedPeopleAndMarkets);
  const sb = await createSandbox({ pool, clock: new FakeClock(opts.clockIso ?? '2026-12-07T15:00:00.000Z') });
  return { sb, ids: SANDBOX_IDS };
}

/** Owned test world with the synthetic catalog and initial stock batches. */
export async function freshWorld(opts: { clockIso?: string } = {}) {
  const ctx = await freshSandbox(opts);
  try {
    await withTx(ctx.sb.deps.pool, seedWorld);
    return ctx;
  } catch (error) {
    await ctx.sb.app.close();
    throw error;
  }
}
