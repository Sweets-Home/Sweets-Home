/** Web UI for the SAME owned fake native fixture. No private .env or provider network. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { createWriteStream, existsSync } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, '../../../../apps/web');
const root = resolve(here, '../../../..');
for (const base of [root, web]) for (const name of ['.env', '.env.local', '.env.development', '.env.development.local']) {
  assert.ok(!existsSync(resolve(base, name)), 'Private environment file present; founder must launch privately instead');
}
const session = JSON.parse(await readFile(resolve(here, 'native/active-session.json'), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake');
assert.equal(session.apiUrl, 'http://127.0.0.1:33741');
const health = await (await fetch(`${session.apiUrl}/health`)).json();
assert.equal(health.build, session.build); assert.equal(health.environment, 'sandbox');
const stopFile = process.argv[2]; assert.ok(stopFile);
try { await access(stopFile); throw new Error('Unique stop file already exists'); }
catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
const portProbe = createServer();
await new Promise<void>((done, reject) => { portProbe.once('error', reject); portProbe.listen(3200, '127.0.0.1', done); });
await new Promise<void>((done, reject) => portProbe.close(error => error ? reject(error) : done()));
const dir = resolve(here, 'web', new Date().toISOString().replace(/[:.]/g, '-'));
await mkdir(dir, { recursive: true });
const log = createWriteStream(resolve(dir, 'next.log'), { flags: 'wx' });
const childEnvironment = { ...process.env, NEXT_TELEMETRY_DISABLED: '1', SAH_WEB_BACKEND: 'real',
  SAH_WEB_API_URL: session.apiUrl, SAH_WEB_MARKET_ID: '00000000-0000-4000-8000-000000000101' };
for (const key of Object.keys(childEnvironment)) if (key.includes('STRIPE')) delete childEnvironment[key];
const child = spawn(process.execPath, [resolve(root, 'node_modules/next/dist/bin/next'), 'dev', '--webpack',
  '--hostname', '127.0.0.1', '--port', '3200'], { cwd: web, env: childEnvironment, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout?.pipe(log, { end: false }); child.stderr?.pipe(log, { end: false });
let spawnError: Error | undefined; child.once('error', error => { spawnError = error; });
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
try {
  let ready = false;
  for (let i = 0; i < 180; i++) {
    if (spawnError) throw spawnError;
    assert.equal(child.exitCode, null, 'Owned Next server exited before readiness');
    try { ready = (await fetch('http://127.0.0.1:3200/en/sign-in', { signal: AbortSignal.timeout(1500) })).ok; } catch { /* compiling */ }
    if (ready) break; await wait(500);
  }
  assert.ok(ready, 'Owned web did not become ready');
  const record = { source, webUrl: 'http://localhost:3200', apiUrl: session.apiUrl, provider: 'fake',
    apiBuild: session.build, runId: session.runId, dbName: session.dbName, childPid: child.pid, dir };
  await writeFile(resolve(dir, 'session.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  await writeFile(resolve(here, 'web/active-web.json'), JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify(record));
  while (true) { try { await access(stopFile); break; } catch { await wait(250); } }
} finally {
  // Terminate ONLY the process tree this wrapper spawned; never another Metro/API/Next process.
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
  log.end();
}
