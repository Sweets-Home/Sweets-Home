import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { compare } from './evidence.mjs';

const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url)));
const good = read('observations.json');
test('four retained histories on the recorded repair tree', () => compare(good));
for (const [why, change] of [
  ['original implementation substituted', data => data.economics[0].tree = 'ab5c3f2c39653f3197c22cc3e2b922647ab407b1'],
  ['mixed API and trust builds', data => data.trust[0].build = '0'.repeat(40)],
  ['different replay', data => data.samples[1].checksums[2] = '0'.repeat(64)],
  ['one fixture reused', data => data.economics[1].environment.db = data.economics[0].environment.db],
  ['unbalanced settlement', data => data.economics[3].observed.balances[0].balance++],
  ['missing adjustment', data => data.economics[0].observed.adjustments.pop()],
  ['changed score', data => data.trust[2].observed.points--],
  ['duplicate operation across histories', data => data.economics[2].observed.refund = data.economics[0].observed.refund],
  ['incomplete finance suite', data => data.candidate.passed--],
]) test('rejects ' + why, () => {
  const data = structuredClone(good);
  change(data);
  assert.throws(() => compare(data));
});
