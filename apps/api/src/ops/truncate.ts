import type { Pool, Queryable } from '../db/pool';

export const RUN_DB_PATTERN = /^sah_test_[0-9a-f]{12}$/;
const KEEP = ['schema_migrations', 'spatial_ref_sys', 'test_run_identity'];
export interface RunOwner { runId: string; ownerToken: string }
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export async function assertRunIdentity(db: Queryable, owner: RunOwner): Promise<void> {
  const name = (await db.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db;
  let markers: { runId: string; ownerToken: string }[] = [];
  if (name && RUN_DB_PATTERN.test(name) && name === `sah_test_${owner.runId}` && owner.ownerToken) {
    try {
      markers = (await db.query<{ runId: string; ownerToken: string }>(
        'SELECT run_id AS "runId", owner_token AS "ownerToken" FROM public.test_run_identity',
      )).rows;
    } catch { /* Missing or unreadable is never evidence of ownership. */ }
  }
  if (markers.length !== 1 || markers[0].runId !== owner.runId || markers[0].ownerToken !== owner.ownerToken) {
    throw new Error(`refusing to reset ${name ?? 'unknown'}: it is not this test run's database (expected run ${owner.runId})`);
  }
}

/** The single reset entrypoint. A Pool is pinned to one client for the complete transaction. */
export async function resetOwnedDatabase(db: Queryable, owner: RunOwner): Promise<void> {
  const candidate = db as Pool;
  const client = typeof candidate.connect === 'function' && typeof candidate.totalCount === 'number'
    ? await candidate.connect() : undefined;
  const target = client ?? db;
  try {
    if (client) await client.query('BEGIN');
    await assertRunIdentity(target, owner);
    if (client) {
      // Do not allow the marker to disappear or change between the proof and TRUNCATE.
      await client.query('LOCK TABLE public.test_run_identity IN SHARE MODE');
      await assertRunIdentity(client, owner);
    }
    const { rows } = await target.query<{ t: string }>(
      `SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND NOT (tablename = ANY($1::text[]))`, [KEEP],
    );
    if (rows.length) await target.query(`TRUNCATE ${rows.map(row => `public.${quote(row.t)}`).join(', ')} RESTART IDENTITY CASCADE`);
    if (client) await client.query('COMMIT');
  } catch (error) {
    if (client) await client.query('ROLLBACK');
    throw error;
  } finally { client?.release(); }
}

/** A partial Vitest identity cannot borrow a browser token, or vice versa. */
export function ownRun(): RunOwner {
  const vitest = process.env.TEST_RUN_ID !== undefined || process.env.TEST_OWNER_TOKEN !== undefined;
  const runId = vitest ? process.env.TEST_RUN_ID : process.env.E2E_RUN_ID;
  const ownerToken = vitest ? process.env.TEST_OWNER_TOKEN : process.env.E2E_OWNER_TOKEN;
  if (!runId || !ownerToken) throw new Error('no run owner: start through vitest, the scenario runner or Playwright so a run database exists');
  return { runId, ownerToken };
}
