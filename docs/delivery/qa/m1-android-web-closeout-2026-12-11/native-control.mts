import { readFile, writeFile, access } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const directory = fileURLToPath(new URL('./native/', import.meta.url));
const session = JSON.parse(await readFile(resolve(directory, 'active-session.json'), 'utf8'));
if (session.provider !== 'fake' || !String(session.controlDirectory).includes('ocp-m1-native-control-')) throw new Error('Expected this run’s owned fake session');
const kind = process.argv[2];
if (!['arm_checkout_response', 'release_checkout_response', 'advance', 'drain'].includes(kind)) throw new Error('Unsupported fixture control');
const name = `${Date.now()}-${randomUUID()}.json`;
const command = { kind, ...(kind === 'advance' && { milliseconds: Number(process.argv[3]) }) };
await writeFile(resolve(session.controlDirectory, name), JSON.stringify(command), { flag: 'wx' });
const result = resolve(session.controlDirectory, `result-${name}`);
for (let i = 0; i < 200; ++i) {
  try { await access(resolve(session.controlDirectory, `done-${name}`)); console.log(await readFile(result, 'utf8')); process.exit(0); }
  catch { await new Promise(r => setTimeout(r, 200)); }
}
throw new Error('Owned fixture control did not acknowledge; do not silently retry');
