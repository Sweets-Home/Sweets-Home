import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const out = process.argv[2];
const read = (lane, name) => JSON.parse(readFileSync(join(out, lane, name + '.json'), 'utf8'));
const save = (name, data) => writeFileSync(join(out, name + '.json'), JSON.stringify(data, null, 2) + '\n');
// Match Git text across platforms. F04 executes the archived fixtures, not any local edits.
const digest = name => {
  const path = name.startsWith('../') ? join(out, 'candidate/docs/delivery/qa/plan05', name) : new URL(name, import.meta.url);
  return createHash('sha256').update(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')).digest('hex');
};
const fixtures = Object.fromEntries(['drill.test.ts.txt', 'verify.mjs', 'controls.test.mjs',
  '../plan04-integrated/finance.ts.txt', '../plan04-final/finance.ts.txt', '../plan04/delivery-proof.ts.txt',
  '../plan04/fee-proof.ts.txt'].map(name => [name, digest(name)]));

function suite(lane, name) {
  const report = read(lane, 'tests-' + name);
  assert.ok(report.success && report.numTotalTests > 0 && report.numTotalTests === report.numPassedTests);
  return report.testResults.flatMap(file => file.assertionResults.map(t => {
    assert.equal(t.status, 'passed');
    return t.title;
  }));
}

function finance(lane) {
  const payout = read(lane, 'payout');
  const recovery = read(lane, 'recovery');
  assert.equal(payout.provider, 'fake');
  assert.equal(recovery.provider, 'fake');
  assert.equal(payout.tree, recovery.tree);
  const tests = ['payout', 'recovery', 'F1-F2-F8'].flatMap(name => suite(lane, name));
  const checks = [/^F1 delivery/, /^settles F2 once/, /^F8 reconciles/].map(re => {
    const matched = tests.filter(t => re.test(t));
    assert.equal(matched.length, 1);
    return matched[0];
  });
  return { tree: payout.tree, passed: tests.length, checks,
    payout: { order: payout.orderId, allocation: payout.allocationId, paid: payout.settledBy,
      net: payout.netOutflowMinor, journalCount: payout.journals.length, outstanding: payout.outstanding,
      retries: payout.acceptedRequests },
    recovery: { order: recovery.sellerOrderId, refund: recovery.refundId, paid: recovery.paid,
      corrected: recovery.corrected, collected: recovery.collected, remaining: recovery.remaining,
      unreconciled: recovery.unreconciled, nextNet: recovery.nextNet } };
}
const baseline = finance('baseline');
const candidate = finance('candidate');
assert.deepEqual(baseline.checks, candidate.checks);
for (const value of [baseline, candidate]) {
  assert.deepEqual([value.payout.net, value.payout.journalCount, value.payout.outstanding, value.payout.retries],
    [4160, 1, 0, 1]);
  assert.deepEqual([value.recovery.paid, value.recovery.corrected, value.recovery.collected, value.recovery.remaining,
    value.recovery.unreconciled, value.recovery.nextNet], [4160, 3320, 840, 0, 0, 1160]);
}

const economics = [];
const trust = [];
const samples = [];
const runs = new Set();
const orders = new Set();
for (const plan of ['basic', 'premium']) {
  let firstFixture;
  for (const set of ['A', 'B']) {
    const id = set + '-' + plan;
    assert.equal(suite('candidate', id).length, 1);
    const result = read('candidate', id);
    const { build, tree, recorded, driver, environment, metrics, trustPolicy, reviews, scoreMembers, checksums, ...facts } = result;
    assert.equal(tree, candidate.tree);
    assert.equal(facts.plan, plan);
    assert.equal(checksums.length, 3);
    assert.equal(new Set(checksums).size, 1);
    assert.match(checksums[0], /^[a-f0-9]{64}$/);
    assert.match(environment.db, /^sah_test_[a-f0-9]+$/);
    assert.ok(!runs.has(environment.db) && !orders.has(facts.orderId));
    runs.add(environment.db);
    orders.add(facts.orderId);
    const comparable = {
      metrics, balances: facts.balances, notifications: facts.notifications, counts: facts.counts, net: facts.netMinor,
      changes: facts.adjustments.map(a => [a.delta, a.bps, a.balance]),
      captures: facts.snapshots.map(a => [a.rate, a.source, a.fee, a.commission]).sort(),
    };
    if (set === 'A') firstFixture = comparable;
    else assert.deepEqual(comparable, firstFixture);
    const common = { id, build, tree, recorded, driver, environment, mode: 'isolated', provider: 'fake',
      locale: 'API', status: 'PASS', artifacts: ['drill.test.ts.txt', 'reproduction.md'] };
    samples.push({ id, checksums });
    economics.push({ ...common, scenario: 'E1–E3 · recomputed before allocation', role: 'buyer, makers A/B, founder FIN',
      expected: { notices: 2, qualifying: [5, 4], netMinor: plan === 'basic' ? 8500 : 8600 },
      observed: facts, gap: 'A stale source before recalculation is a separate blocker. See RESULTS.md.' });
    trust.push({ ...common, scenario: 'E4 · D5 active unrestricted store at the threshold', role: 'buyer, maker A, guest',
      expected: { orders: 20, points: 190000, count: 10, sum: 48, recommended: true },
      observed: { ...metrics, trustPolicy, scoreMembers, reviews, asOf: facts.end },
      gap: 'Historical decisions are fixtures. Installed client and adjudication evidence are separate.' });
  }
}
const common = { fixtureHash: 'SHA-256, UTF-8 with LF', fixtures, samples };
save('economics', { ...common, currency: 'USD', amounts: 'minor units', baseline, candidate, economics });
save('trust', { ...common, trust });
console.log('Four independent databases. Initial state and two replays match in each. Both sets agree.');
console.log('See RESULTS.md for separate failures, blocked clients and the acceptance decision.');
