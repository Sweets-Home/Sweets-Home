import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resetDb, testPool } from './helpers/db';

// R3: the overlap is proven by signals, not sleeps. Run A commits its fixture and says so; run B waits for that, resets
// its own database and says so; only then does A check its fixture. Without OVERLAP_ROLE the probe runs on its own.
const dir = process.env.OVERLAP_DIR ?? '';
const role = process.env.OVERLAP_ROLE;
const signal = (name: string) => writeFileSync(path.join(dir, name), String(process.env.TEST_RUN_ID));
async function waitFor(name: string) {
  for (let i = 0; i < 600; i += 1) { if (existsSync(path.join(dir, name))) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${name}`);
}

describe('test database isolation (T01, R2, R3)', () => {
  it('keeps this run\'s fixture while another run resets its own database', async () => {
    const pool = await testPool();
    if (role === 'B') await waitFor('a-committed');
    await resetDb(pool);
    await pool.query(`CREATE TABLE IF NOT EXISTS isolation_probe (run_id text NOT NULL)`);
    await pool.query(`INSERT INTO isolation_probe (run_id) VALUES ($1)`, [process.env.TEST_RUN_ID]); // autocommit: committed here
    if (role === 'A') { signal('a-committed'); await waitFor('b-reset'); }
    if (role === 'B') signal('b-reset');
    const { rows } = await pool.query(`SELECT run_id FROM isolation_probe`);
    expect(rows).toEqual([{ run_id: process.env.TEST_RUN_ID }]);
  });
});
