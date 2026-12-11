/** Normal fake job processing while the humans operate the UI; no automated phone input. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, appendFile, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake');
assert.equal(session.apiUrl, 'http://127.0.0.1:33741');
assert.equal(session.dbName, `sah_test_${session.runId}`);
assert.ok(String(session.controlDirectory).includes('ocp-m1-native-control-'));
const stopFile = process.argv[2]; assert.ok(stopFile);
const exists = async (path: string) => { try { await access(path); return true; } catch { return false; } };
assert.ok(!await exists(stopFile), 'Stop file must initially be absent');
const log = new URL(`./human-worker-${Date.now()}.jsonl`, directory);
console.log(JSON.stringify({ status: 'READY', provider: 'fake', runId: session.runId, purpose: 'owned normal job processing; no phone inputs' }));
const minutes = Number(process.argv[3] ?? 20);
assert.ok(Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= 60, 'Bound the human worker to at most60minutes');
const deadline = Date.now() + minutes * 60_000;
while (Date.now() < deadline && !await exists(stopFile)) {
  const name = `${Date.now()}-${randomUUID()}.json`;
  await writeFile(resolve(session.controlDirectory, name), JSON.stringify({ kind: 'drain' }), { flag: 'wx' });
  const resultPath = resolve(session.controlDirectory, `result-${name}`);
  let result: { status: string } | undefined;
  for (let i = 0; i < 200; i++) {
    if (await exists(resolve(session.controlDirectory, `done-${name}`))) { result = JSON.parse(await readFile(resultPath, 'utf8')); break; }
    await new Promise(done => setTimeout(done, 200));
  }
  assert.equal(result?.status, 'PASS', 'Owned job processing did not acknowledge; do not silently retry');
  await appendFile(log, JSON.stringify(result) + '\n');
  await new Promise(done => setTimeout(done, 1000));
}
console.log(JSON.stringify({ status: 'STOPPED', runId: session.runId, timedOut: Date.now() >= deadline }));
