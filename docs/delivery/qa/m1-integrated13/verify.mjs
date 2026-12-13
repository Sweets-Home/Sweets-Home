import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const file = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
function read(p) {
  const r = JSON.parse(file(p + '.json'));
  assert.equal(r.source, '58e2e14c57ae9892a0ac0e49444be7f766820f13');
  return r;
}
for (const [p, n] of Object.entries({
  'web/town': 0,
  'web/before': 1,
  'web/after': 1,
  'next/cross': 1,
  'next/tabs': 2,
  'next/nolocks': 2,
  'more/same': 1,
  'more/guest': 0,
  'more/price': 1,
  'more/peanut': 1,
})) {
  const r = read(p);
  assert.equal(r.status, 'PASS');
  assert.equal(r.final.orders.length, n);
  assert.equal(r.final.charges, 0);
  if (['tabs', 'nolocks', 'same'].includes(r.mode)) {
    assert.equal(r.posts.length, 1);
    assert.equal(r.locks, r.mode === 'tabs');
    assert.equal(r.final.stock[0].held, r.mode === 'same' ? 2 : 1);
  }
  if (['before', 'after'].includes(r.mode)) {
    assert.equal(r.responses[0], r.mode === 'before' ? 401 : 201);
    assert.equal(r.posts.length, r.mode === 'before' ? 2 : 1);
    assert.equal(new Set(r.posts.map((x) => x.clientIntentId)).size, 1);
    assert.equal(r.first.orders.length, r.mode === 'before' ? 0 : 1);
    assert.equal(r.final.stock[0].held, 1);
  }
}
const n = read('native/readback').steps,
  f = read('fresh/readback').steps,
  a = read('after2/readback');
assert.equal(n[1].stock[0].held, 1);
assert.equal(n[2].adjustments[0].amount_minor, -91);
assert.equal(n[2].refunds[0].status, 'settled');
assert.equal(n[2].stock[0].held, 0);
assert.ok(n[5].blocked);
assert.equal(f[3].orders.length, 0);
assert.equal(f[4].stock[0].held, 1);
assert.deepEqual(f[4].otherBuyer, [404]);
assert.equal(f[4].orders[0].status, 'held');
assert.deepEqual(f[7].orders, [{ ...f[4].orders[0], status: 'maker_pending' }]);
assert.equal(f[8].orders.length, 2);
assert.equal(f[8].stock[0].held, 2);
assert.equal(a.lost.status, 201);
assert.equal(a.submitted.length, 1);
for (const r of a.steps.slice(2)) {
  assert.deepEqual(r.orders, a.lost.orders);
  assert.equal(r.orders.length, 1);
  assert.equal(r.stock[0].held, 1);
  assert.equal(r.attempts.length, 0);
  assert.deepEqual(r.otherBuyer, [404]);
}
const rows = file('ACCEPTANCE-MATRIX.md')
  .split('\n')
  .filter((l) => /^\| [A-Z]\d/.test(l));
assert.equal(new Set(rows.map((r) => r.split('|')[1])).size, 71);
assert.equal(rows.length, 71);
assert.equal(rows.filter((x) => x.includes('| PASS |')).length, 25);
console.log('PASS 10 browser results, 3 native records and 71 matrix IDs');
