import { randomBytes } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { RUN_DB_PATTERN, type RunOwner } from '../../src/ops/truncate';

export { RUN_DB_PATTERN };
export type { RunOwner };
export interface RunDatabase extends RunOwner { dbName: string; url: string }
interface Marker extends RunOwner { retained: boolean; createdAt: Date }
export interface SweepResult { eligible: string[]; dropped: string[]; skipped: { name: string; why: string }[] }
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function adminUrl(): string {
  return process.env.DATABASE_URL_TEST_ADMIN ?? 'postgres://sah:sah_local_only@localhost:5432/postgres';
}
export function urlFor(dbName: string): string {
  const url = new URL(adminUrl()); url.pathname = `/${dbName}`; return url.toString();
}
function adminClient() { return new pg.Client({ connectionString: adminUrl(), connectionTimeoutMillis: 5_000 }); }
function validOwner(dbName: string, owner: RunOwner) {
  return RUN_DB_PATTERN.test(dbName) && dbName === `sah_test_${owner.runId}` && typeof owner.ownerToken === 'string' && owner.ownerToken.length > 0;
}
async function withLifecycleLock<T>(dbName: string, action: (admin: pg.Client) => Promise<T>): Promise<T> {
  const admin = adminClient(); await admin.connect();
  try {
    // This maintenance-DB lock serializes cooperating retain/drop/sweep operations. Creation never holds it during its pause.
    await admin.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [`sah-run-lifecycle:${dbName}`]);
    return await action(admin);
  } finally { await admin.end(); } // closing the session releases its advisory lock, including error paths
}

export async function createRunDatabase(
  runId: string = randomBytes(6).toString('hex'), ownerToken: string = randomBytes(16).toString('hex'),
): Promise<RunDatabase> {
  const dbName = `sah_test_${runId}`;
  if (!validOwner(dbName, { runId, ownerToken })) throw new Error('invalid test run identity');
  const admin = adminClient(); await admin.connect();
  try {
    const version = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num);
    if (!Number.isInteger(version) || version < 160_000 || version >= 170_000) throw new Error('T01 lifecycle proofs require PostgreSQL 16');
    await admin.query(`CREATE DATABASE ${quote(dbName)}`); // A collision never adopts an existing database.
  } finally { await admin.end(); }
  const gate = process.env.RUN_DB_PAUSE_AFTER_CREATE;
  if (gate) {
    await writeFile(`${gate}.created`, dbName); // deterministic race-proof signal; no owner token is written
    let ready = false;
    for (let attempt = 0; attempt < 1200; attempt += 1) {
      try { await access(gate); ready = true; break; } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    if (!ready) throw new Error('timed out waiting for create-run proof gate');
  }
  const client = new pg.Client({ connectionString: urlFor(dbName), connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    await client.query(`CREATE TABLE public.test_run_identity (
      run_id text PRIMARY KEY, owner_token text NOT NULL, retained boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await client.query('INSERT INTO public.test_run_identity (run_id, owner_token) VALUES ($1, $2)', [runId, ownerToken]);
  } finally { await client.end(); }
  // If stamping fails, leave the markerless database untouched for explicit investigation; never guess ownership.
  return { runId, dbName, url: urlFor(dbName), ownerToken };
}

async function readMarker(dbName: string): Promise<Marker | null> {
  if (!RUN_DB_PATTERN.test(dbName)) return null;
  const client = new pg.Client({ connectionString: urlFor(dbName), connectionTimeoutMillis: 5_000 });
  try {
    await client.connect();
    const { rows } = await client.query<Marker>('SELECT run_id AS "runId", owner_token AS "ownerToken", retained, created_at AS "createdAt" FROM public.test_run_identity');
    if (rows.length !== 1 || !validOwner(dbName, rows[0]) || typeof rows[0].retained !== 'boolean' || !Number.isFinite(new Date(rows[0].createdAt).getTime())) return null;
    return rows[0];
  } catch { return null; }
  finally { await client.end().catch(() => undefined); }
}
function owns(marker: Marker | null, dbName: string, owner: RunOwner): marker is Marker {
  return validOwner(dbName, owner) && marker !== null && marker.runId === owner.runId && marker.ownerToken === owner.ownerToken;
}

export async function dropRunDatabase(dbName: string, owner: RunOwner): Promise<'dropped' | 'kept'> {
  if (!validOwner(dbName, owner)) throw new Error(`refusing to drop ${dbName}: not owned by run ${owner.runId}`);
  return withLifecycleLock(dbName, async admin => {
    const marker = await readMarker(dbName);
    if (!owns(marker, dbName, owner)) throw new Error(`refusing to drop ${dbName}: not owned by run ${owner.runId}`);
    if (marker.retained) return 'kept';
    await admin.query(`DROP DATABASE ${quote(dbName)}`); // Never FORCE and never terminate another session.
    return 'dropped';
  });
}

export async function retainRunDatabase(dbName: string, owner: RunOwner): Promise<void> {
  if (!validOwner(dbName, owner)) throw new Error(`refusing to retain ${dbName}: not owned by run ${owner.runId}`);
  await withLifecycleLock(dbName, async () => {
    const marker = await readMarker(dbName);
    if (!owns(marker, dbName, owner)) throw new Error(`refusing to retain ${dbName}: not owned by run ${owner.runId}`);
    const client = new pg.Client({ connectionString: urlFor(dbName), connectionTimeoutMillis: 5_000 });
    await client.connect();
    try {
      const result = await client.query('UPDATE public.test_run_identity SET retained = true WHERE run_id = $1 AND owner_token = $2', [owner.runId, owner.ownerToken]);
      if (result.rowCount !== 1) throw new Error(`refusing to retain ${dbName}: identity changed`);
    } finally { await client.end(); }
  });
}

/** Manual only. Default is a read-only listing; explicit apply is still guarded by every positive proof. */
export async function sweepStaleRunDatabases(opts: { hours?: number; apply?: boolean } = {}): Promise<SweepResult> {
  const hours = opts.hours ?? 24;
  if (!Number.isFinite(hours) || hours < 0) throw new Error('sweep expiry must be a finite nonnegative number of hours');
  const admin = adminClient(); await admin.connect();
  const result: SweepResult = { eligible: [], dropped: [], skipped: [] };
  try {
    const { rows } = await admin.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE 'sah\\_test\\_%' ORDER BY datname");
    for (const { datname } of rows) {
      if (!RUN_DB_PATTERN.test(datname)) { result.skipped.push({ name: datname, why: 'not a run database name' }); continue; }
      await withLifecycleLock(datname, async lockedAdmin => {
        const marker = await readMarker(datname);
        const skip = (why: string) => result.skipped.push({ name: datname, why });
        if (!marker) { skip('marker missing or unreadable'); return; }
        if (marker.retained) { skip('retained'); return; }
        if (Date.now() - new Date(marker.createdAt).getTime() < hours * 3_600_000) { skip('younger than the expiry'); return; }
        const active = Number((await lockedAdmin.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [datname])).rows[0].n);
        if (active > 0) { skip(`${active} active session(s)`); return; }
        result.eligible.push(datname);
        if (opts.apply === true) {
          try { await lockedAdmin.query(`DROP DATABASE ${quote(datname)}`); result.dropped.push(datname); }
          catch { skip('drop refused; database left untouched'); }
        }
      });
    }
  } finally { await admin.end(); }
  return result;
}
