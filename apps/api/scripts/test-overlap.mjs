import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// R3 (T01): two vitest runs at once, ordered by signals. Run A commits its fixture, run B then resets its own database,
// and only then does A check its fixture. With one database per run both pass. With a shared database, A fails.
const dir = mkdtempSync(path.join(tmpdir(), 'sah-overlap-'));
const run = (role) => new Promise((resolve) => {
  const child = spawn('npx', ['vitest', 'run', 'test/isolation-probe.test.ts'], {
    env: { ...process.env, OVERLAP_DIR: dir, OVERLAP_ROLE: role }, stdio: 'inherit', shell: process.platform === 'win32',
  });
  child.on('exit', (code) => resolve({ role, code }));
});
const results = await Promise.all([run('A'), run('B')]);
rmSync(dir, { recursive: true, force: true });
const failed = results.filter((r) => r.code !== 0);
if (failed.length) { console.error('overlapping test runs interfered:', failed); process.exit(1); }
console.log('two overlapping runs kept their own fixtures');
