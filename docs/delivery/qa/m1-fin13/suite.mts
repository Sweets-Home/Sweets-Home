import { source } from '../m1-auto-1212/fixture.mts';
import { spawnSync } from 'node:child_process';
import { resolve, basename } from 'node:path';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const label = process.argv[2];
assert(label && /^[a-z0-9-]+$/.test(label));
const names =
  process.argv[3] === 'restore'
    ? ['resilience']
    : [
        'approvals',
        'identity',
        'ledger',
        'maker-cancel-recon',
        'operations',
        'payments-confirm',
        'payments-recovery',
        'reconciliation',
        'remedies',
        'inventory',
        'checkout',
        'handoff',
        'resilience',
      ];
const run = spawnSync(
  process.execPath,
  [
    resolve('node_modules/vitest/vitest.mjs'),
    'run',
    '--reporter=json',
    ...names.map((n) => 'test/' + n + '.test.ts'),
  ],
  { cwd: resolve('apps/api'), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
);
const i = run.stdout.indexOf('{"numTotalTestSuites"');
assert(i !== -1, 'No structured report');
const result = JSON.parse(run.stdout.slice(i, run.stdout.lastIndexOf('}') + 1));
const suites = result.testResults.map((s: any) => ({
  file: basename(s.name),
  cases: s.assertionResults.map((t: any) => ({
    name: t.fullName,
    status: t.status,
    ...(t.status === 'failed'
      ? {
          diagnostic: t.failureMessages.map((m: string) => ({
            timeout: /timed out|timeout/i.test(m),
            missing: /ENOENT|not found|cannot find/i.test(m),
            frames: m.match(/[\w-]+\.(?:mts|ts|js):\d+:\d+/g),
          })),
        }
      : {}),
  })),
}));
writeFileSync(
  new URL('./' + label + '.json', import.meta.url),
  JSON.stringify(
    {
      source,
      at: new Date(),
      exit: run.status,
      passed: result.numPassedTests,
      failed: result.numFailedTests,
      suites,
    },
    null,
    2,
  ) + '\n',
  { flag: 'wx' },
);
console.log(suites.length, result.numPassedTests, result.numFailedTests);
assert.equal(suites.length, names.length);
assert.equal(run.status, 0);
assert.equal(result.numPassedTests, result.numTotalTests);
