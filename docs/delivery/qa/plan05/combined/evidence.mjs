import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const previous = name => read(new URL('../' + name + '.json', import.meta.url));
const tree = 'a2f64a867e5c44a97ec2e2730692c43ba145776d';
const recorded = 'd52f8f34c72660643748431adcc779c97ade5818';
const sha256 = /^[0-9a-f]{64}$/;
const ledger = ({ balances, counts, snapshots, adjustments, netMinor, notifications, qualifyingWeek, saleWeek }) => ({
  balances, counts, netMinor, notifications, qualifyingWeek, saleWeek,
  captures: snapshots.map(({ source, rate, policy, commission, fee }) => [source, rate, policy, commission, fee]).sort(),
  corrections: adjustments.map(({ maker, delta, balance, bps }) => [maker, delta, balance, bps]),
});
const scores = ({ orders, points, count, sum, recommended }) => ({ orders, points, count, sum, recommended });

export function compare(data, build = recorded) {
  const original = previous('economics');
  const trust = previous('trust');
  const ids = ['A-basic', 'B-basic', 'A-premium', 'B-premium'];
  assert.equal(data.candidate.tree, tree);
  assert.equal(data.baseline.tree, original.baseline.tree);
  assert.deepEqual(data.fixtures, original.fixtures);
  for (const [name, hash] of Object.entries(original.fixtures)) {
    const source = readFileSync(new URL('../' + name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(createHash('sha256').update(source).digest('hex'), hash);
  }
  for (const report of [data.baseline, data.candidate]) {
    assert.equal(report.passed, 22);
    assert.deepEqual(report.checks, original.candidate.checks);
    const { payout, recovery } = report;
    assert.deepEqual([payout.net, payout.journalCount, payout.outstanding, payout.retries], [4160, 1, 0, 1]);
    assert.deepEqual([recovery.paid, recovery.corrected, recovery.collected, recovery.remaining, recovery.unreconciled,
      recovery.nextNet], [4160, 3320, 840, 0, 0, 1160]);
  }
  for (const group of [data.samples, data.economics, data.trust]) assert.deepEqual(group.map(r => r.id), ids);
  const operations = new Set();
  for (const i of ids.keys()) {
    const e = data.economics[i], t = data.trust[i];
    for (const row of [e, t]) {
      assert.equal(row.build, build);
      assert.equal(row.tree, tree);
      assert.equal(row.status, 'PASS');
      assert.equal(row.mode, 'isolated');
      assert.equal(row.provider, 'fake');
    }
    assert.deepEqual(e.environment, t.environment);
    assert.match(e.environment.db, /^sah_test_[a-f0-9]+$/);
    const sale = e.observed;
    const sample = data.samples[i].checksums;
    assert.equal(sample.length, 3);
    assert.match(sample[0], sha256);
    assert.equal(new Set(sample).size, 1);
    for (const digest of [sale.statement, sale.economics, t.observed.scoreMembers, t.observed.reviews]) assert.match(digest, sha256);
    for (const id of [e.environment.db, sale.refund, sale.opened, sale.removal, sale.pair, sale.batch, sale.policy,
      t.observed.trustPolicy, ...sale.snapshots.flatMap(s => [s.id, s.journal]),
      ...sale.adjustments.flatMap(a => [a.id, a.line, a.journal])]) {
      assert.ok(id && !operations.has(id), 'missing or repeated identifier');
      operations.add(id);
    }
    assert.equal(sale.balances.reduce((sum, line) => sum + line.balance, 0), 0);
    assert.deepEqual(ledger(sale), ledger(original.economics[i].observed));
    assert.deepEqual(scores(t.observed), scores(trust.trust[i].observed));
    assert.deepEqual(scores(t.observed), t.expected);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [dir, build] = process.argv.slice(2);
  assert.ok(dir && /^[0-9a-f]{40}$/.test(build), 'Expected a fresh rehearsal output folder and full commit');
  assert.equal(execFileSync('git', ['rev-parse', build + '^{tree}'], { encoding: 'utf8' }).trim(), tree);
  const e = read(join(dir, 'economics.json')), t = read(join(dir, 'trust.json'));
  assert.deepEqual(e.fixtures, t.fixtures);
  assert.deepEqual(e.samples, t.samples);
  const report = { ...e, trust: t.trust };
  // The original collector describes the earlier verdict. Preserve every observed field
  // and point these rows at the separately exercised adverse paths on this candidate.
  for (const row of [...report.economics, ...report.trust]) {
    row.artifacts = ['../drill.test.ts.txt', '../reproduction.md', 'REPORT.md'];
  }
  for (const row of report.economics) row.gap = 'Ordered replay only. See REPORT.md for stale-source regressions.';
  compare(report, build);
  writeFileSync(join(dir, 'observations.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('Four independent histories match the original positive path. Each has two identical replays.');
}
