import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
let barrier;
for (let index = 0; index < 100; index++) {
  const names = (await readdir(directory)).filter(x => /^response-barrier-[a-f0-9-]{36}\.json$/.test(x));
  const candidates = await Promise.all(names.map(async name => JSON.parse(await readFile(new URL(name, directory), 'utf8'))));
  const owned = candidates.filter(x => x.runId === session.runId && x.source === source);
  assert.ok(owned.length <= 1, 'A repeat needs a separate reviewed fixture, never reuse a barrier');
  if (owned.length) { barrier = owned[0]; break; }
  await new Promise(done => setTimeout(done, 200));
}
assert.ok(barrier, 'No durable committed checkout with withheld native response was observed; do not claim an in-flight crash');
assert.equal(barrier.dbName, session.dbName); assert.equal(barrier.phase, 'durable checkout committed; native response still withheld');
execFileSync('python', ['docs/delivery/qa/milestone-1-completion-2026-12-10/qa/native/phone.py', 'snapshot', 'native-response-withheld'], { stdio: 'ignore' });
execFileSync('adb', ['-s', 'R5CX81QDEXJ', 'shell', 'am', 'force-stop', 'com.anonymous.onlinecookportal']);
const proof = { source, dbName: session.dbName, runId: session.runId, barrier, stoppedAt: new Date().toISOString(),
  action: 'native package force-stopped only after SQL proved durable registration and HTTP response remained withheld' };
await writeFile(new URL('in-flight-crash.json', directory), JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(proof));
