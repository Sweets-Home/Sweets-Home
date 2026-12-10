/** Bounded missing-evidence runner. Uses only repository marker-owned test databases. Never loads .env. */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adminUrl } from '../../../../apps/api/test/helpers/run-db';

const dir = fileURLToPath(new URL('.', import.meta.url));
const mode = process.argv[2];
// Synthetic credentials belong solely to this new fake run; no private configuration is read.
for (const key of Object.keys(process.env)) if (key.startsWith('STRIPE_')) delete process.env[key];
process.env.APP_ENV = 'sandbox';
process.env.PAYMENT_PROVIDER = 'fake';
process.env.DATABASE_URL_TEST_ADMIN = adminUrl();
process.env.DATABASE_URL = process.env.DATABASE_URL_TEST_ADMIN;
process.env.DEV_TOKEN_SECRET = `synthetic-ms1-${randomUUID()}`;
process.env.HANDOFF_CODE_SECRET = `synthetic-ms1-${randomUUID()}`;
process.env.BUILD_ID = 'milestone1-19eea628';
process.env.RESTORE_FENCE = '0';
process.env.KEEP_TEST_DB = '1';

await mkdir(resolve(dir, 'automated'), { recursive: true });
if (mode === 'scenarios') {
  const { runScenarioCommand } = await import('../../../../apps/api/scripts/scenarios');
  const r = await runScenarioCommand(resolve(dir, 'automated'));
  console.log(JSON.stringify({ mode, pass: r.evidence.pass, file: r.file, dbName: r.dbName, retained: r.retained }));
  if (!r.evidence.pass) process.exitCode = 1;
} else if (mode === 'w6') {
  process.env.W6_SOURCE_REVISION = '19eea628ec2a384b3d2021899e956678d8db675c';
  process.env.W6_EVIDENCE_DIR = resolve(dir, 'automated/w6');
  await import('../../../../apps/web/e2e/journeys.mts');
} else if (mode === 'keyboard') {
  await import('./browser-keyboard.mts');
} else if (mode === 'tabs') {
  await import('./browser-tabs.mts');
} else if (mode === 'native-server') {
  const { withOwnedSandboxDatabase } = await import('../../../../apps/api/src/sandbox/seed-cli');
  const { withTx } = await import('../../../../apps/api/src/db/pool');
  const { seedWorld } = await import('../../../../apps/api/src/sandbox/seed');
  const { OffsetClock, demoStart } = await import('../../../../apps/api/src/sandbox/offset-clock');
  const { createWorkerDeps } = await import('../../../../apps/api/src/worker-deps');
  const { buildServer } = await import('../../../../apps/api/src/server');
  const stopFile = process.argv[3];
  if (!stopFile) throw new Error('Supply a unique stop-file path outside the repository');
  const info = await withOwnedSandboxDatabase(async (pool, config, owner) => {
    await withTx(pool, seedWorld);
    const deps = await createWorkerDeps(config, new OffsetClock(new Date(demoStart)));
    const api = await buildServer(deps);
    const apiUrl = await api.listen({ host: '127.0.0.1', port: 3301 });
    const record = { apiUrl, build: config.BUILD_ID, dbName: owner.dbName, runId: owner.runId, pid: process.pid,
      source: '19eea628ec2a384b3d2021899e956678d8db675c', provider: 'fake', startedAt: new Date().toISOString() };
    await writeFile(resolve(dir, 'automated/native-session.json'), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ mode, ...record }));
    try {
      while (true) { try { await access(stopFile); break; } catch { await new Promise(r => setTimeout(r, 500)); } }
    } finally { await api.close(); await deps.pool.end(); }
    return { stopped: true, stoppedAt: new Date().toISOString() };
  });
  console.log(JSON.stringify({ mode, ...info.value, retained: info.retained, dbName: info.dbName }));
} else throw new Error('Use scenarios, w6, keyboard, tabs, or native-server');
