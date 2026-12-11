/** Resume this exact, positively audited, pre-order fake fixture. Never seed/reset/drop. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sandboxCliConfig } from '../../../../apps/api/src/sandbox/seed-cli';
import { OffsetClock } from '../../../../apps/api/src/sandbox/offset-clock';
import { createWorkerDeps } from '../../../../apps/api/src/worker-deps';
import { buildServer } from '../../../../apps/api/src/server';
import { drainJobs } from '../../../../apps/api/src/platform/jobs';
import { jobHandlers } from '../../../../apps/api/src/jobs/registry';

const directory = fileURLToPath(new URL('./native/', import.meta.url));
const previous = JSON.parse(await readFile(resolve(directory, 'active-session.json'), 'utf8'));
assert.equal(source, '7ff4c9bb187c514ef131e6b14253b9234816982e');
assert.equal(previous.source, source);
assert.equal(previous.runId, 'a29f943addfe');
assert.equal(previous.dbName, 'sah_test_a29f943addfe');
assert.equal(previous.apiUrl, 'http://127.0.0.1:33741');
assert.equal(previous.provider, 'fake');
const inspection = JSON.parse(execFileSync('docker', ['inspect', '--format', '{{json .}}',
  'ocp-m1-aw-01a25dc5-20261211'], { encoding: 'utf8' }));
assert.equal(inspection.Id, 'fb619067cd096c941aa513126d81717b9f5616b81af31b7484c5fce32e3768a9');
assert.equal(inspection.Config.Labels['ocp.qa.owner'], 'qa-m1-android-web-01a25dc5-20261211');
assert.equal(inspection.State.Status, 'running');
const stopFile = process.argv[2];
assert.ok(stopFile, 'Supply a unique initially absent stop file');
try { await access(stopFile); throw new Error('Stop file already exists'); }
catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
const sample = JSON.parse(await readFile(resolve(directory, 'before-ahmed-human-case.json'), 'utf8'));
// Preserve elapsed demo time from the last saved server-time observation. No pending order deadlines exist.
const offset = +new Date(sample.history.serverNow) - +new Date(sample.observedAt);
assert.ok(Number.isFinite(offset));
const clock = new OffsetClock(new Date(Date.now() + offset));
const config = { ...sandboxCliConfig(), DATABASE_URL: `postgres://sah:sah_local_only@127.0.0.1:56321/${previous.dbName}` };
const deps = await createWorkerDeps(config, clock);
assert.equal(deps.payments.name, 'fake');
assert.equal(deps.payments.environment, 'test');
let databaseFailed = false;
deps.pool.on('error', () => {
  databaseFailed = true;
  console.error(JSON.stringify({ status: 'FAIL', reason: 'owned test database connection lost; pause human inputs; no automatic command replay' }));
});
async function assertSameFixture() {
  // This is non-destructive resumption by the original admitted author, not lifecycle-token adoption.
  const result = await deps.pool.query(`SELECT current_database() AS name, d.oid::int AS oid,
    r.run_id, r.created_at FROM pg_database d CROSS JOIN test_run_identity r WHERE d.datname=current_database()`);
  assert.equal(result.rowCount, 1);
  assert.equal(result.rows[0].name, previous.dbName);
  assert.equal(result.rows[0].oid, 22239);
  assert.equal(result.rows[0].run_id, previous.runId);
  assert.equal(result.rows[0].created_at.toISOString(), '2026-12-11T08:03:13.611Z');
}
await assertSameFixture();
const counts = (await deps.pool.query(`SELECT
  (SELECT count(*)::int FROM checkout_sessions) AS sessions,
  (SELECT count(*)::int FROM seller_orders) AS orders,
  (SELECT count(*)::int FROM payment_attempts) AS attempts,
  (SELECT count(*)::int FROM refunds) AS refunds,
  (SELECT count(*)::int FROM journals) AS journals,
  (SELECT count(*)::int FROM provider_events) AS events,
  (SELECT count(*)::int FROM provider_balance_movements) AS movements,
  (SELECT count(*)::int FROM jobs) AS jobs`)).rows[0];
assert.deepEqual(counts, { sessions: 0, orders: 0, attempts: 0, refunds: 0, journals: 0, events: 0, movements: 0, jobs: 0 },
  'Cold fake-provider resumption is allowed only before any financial operation; reconcile otherwise');
const controlDirectory = resolve(tmpdir(), `ocp-m1-native-control-${randomUUID()}`);
await mkdir(controlDirectory);
const api = await buildServer(deps);
let armed = false;
let release: (() => void) | undefined;
api.addHook('onSend', async (request, reply, payload) => {
  if (armed && request.method === 'POST' && request.routeOptions.url === '/v1/checkouts' && reply.statusCode < 300) {
    armed = false;
    await assertSameFixture();
    const intent = (request.body as { clientIntentId?: unknown })?.clientIntentId;
    assert.equal(typeof intent, 'string');
    assert.match(intent as string, /^[a-f0-9-]{36}$/);
    const held = new Promise<void>(done => { release = done; });
    assert.equal((await deps.pool.query('SELECT 1 FROM checkout_sessions WHERE client_intent_id=$1', [intent])).rowCount, 1);
    await writeFile(resolve(directory, `response-barrier-${intent}.json`), JSON.stringify({ source, dbName: previous.dbName,
      runId: previous.runId, clientIntentId: intent, httpStatus: reply.statusCode, observedAt: new Date().toISOString(),
      phase: 'durable checkout committed; native response still withheld' }, null, 2) + '\n', { flag: 'wx' });
    await held;
    release = undefined;
  }
  return payload;
});
try {
  const apiUrl = await api.listen({ host: '127.0.0.1', port: 33741 });
  const record = { ...previous, apiUrl, pid: process.pid, controlDirectory, resumedAt: new Date().toISOString(),
    previousPid: previous.pid, preResumeCounts: counts, demoOffsetMs: offset,
    recovery: 'same physical DB; no seed/migration/reset; fresh control directory; no old commands replayed' };
  await writeFile(resolve(directory, `resumption-${Date.now()}.json`), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
  await writeFile(resolve(directory, 'active-session.json'), JSON.stringify(record, null, 2) + '\n');
  console.log(JSON.stringify({ status: 'READY', source, runId: previous.runId, apiUrl, provider: 'fake', counts }));
  while (!databaseFailed) {
    try { await access(stopFile); break; } catch { /* Only this run's stop file. */ }
    for (const name of (await readdir(controlDirectory)).filter(name => /^\d{13}-[a-f0-9-]{36}\.json$/.test(name)).sort()) {
      const path = resolve(controlDirectory, name);
      let result: Record<string, unknown>;
      try {
        await assertSameFixture();
        const command = JSON.parse(await readFile(path, 'utf8'));
        if (command.kind === 'arm_checkout_response') { assert.ok(!armed && !release); armed = true; }
        else if (command.kind === 'release_checkout_response') { armed = false; release?.(); }
        else if (command.kind === 'advance') {
          assert.ok(Number.isSafeInteger(command.milliseconds) && command.milliseconds > 0 && command.milliseconds <= 86_400_000);
          clock.advance(command.milliseconds);
        } else if (command.kind === 'drain') await drainJobs(deps, jobHandlers);
        else throw new Error('Unsupported fixture control');
        result = { status: 'PASS', kind: command.kind, source, dbName: previous.dbName, runId: previous.runId, serverTime: clock.now().toISOString() };
      } catch { result = { status: 'FAIL', reason: 'owned fixture command failed; do not silently retry' }; }
      await writeFile(resolve(controlDirectory, `result-${name}`), JSON.stringify(result));
      await rename(path, resolve(controlDirectory, `done-${name}`));
    }
    await new Promise(done => setTimeout(done, 200));
  }
} finally { release?.(); await api.close(); await deps.pool.end(); }
if (databaseFailed) process.exitCode = 1;
