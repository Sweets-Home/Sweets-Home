import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const d = read('paired/readback.json'),
  r = read('receipts/readback.json');
for (const group of [d, r])
  for (const [i, s] of group.steps.entries()) {
    assert.equal(s.seq, i + 1);
    assert(!s.blocked);
    assert(s.otherBuyer.every((x) => x === 404));
    assert.equal(new Set(s.orders.map((o) => o.id)).size, s.orders.length);
  }
const one = (n) => d.steps[n - 1],
  two = (n) => r.steps[n - 1];
assert.equal(d.steps.length, 14);
assert.equal(r.steps.length, 20);
assert.equal(one(1).attempts[0].status, 'unknown');
assert.equal(one(2).attempts[0].status, 'unknown');
assert.equal(one(3).attempts.length, 1);
assert.equal(one(3).attempts[0].id, one(1).attempts[0].id);
assert.equal(one(3).attempts[0].status, 'succeeded');
assert.deepEqual(
  d.posts.map((x) => x.surface),
  ['web', 'other'],
);
assert.notEqual(d.posts[0].intent, d.posts[1].intent);
assert.equal(one(11).posts, 1);
assert.equal(one(11).orders.length, 1);
assert.equal(one(12).orders.length, 2);
assert.equal(one(12).stock[0].held, 1);
assert.equal(one(14).attempts.length, 2);
assert(one(14).attempts.every((a) => a.status === 'succeeded' && a.amount_minor === 2120));
assert.equal(one(14).handoffs.length, 1);
assert.equal(one(14).handoffs[0].method, 'dual_confirmation');
assert.equal(one(14).stock[0].on_hand, 1);
for (const n of [3, 5, 8]) {
  assert.equal(two(n).attempts.length, 0);
  assert.equal(two(n).stock[0].held, 0);
}
assert.equal(two(8).orders.filter((o) => o.status === 'declined').length, 1);
assert.equal(two(8).orders.filter((o) => o.status === 'expired').length, 2);
assert.equal(two(9).posts - two(8).posts, 1);
assert.equal(two(9).orders.length - two(8).orders.length, 2);
assert.equal(two(11).attempts.length, 1);
assert.equal(two(11).attempts[0].amount_minor, 2120);
for (const n of [14, 16]) {
  assert.equal(two(n).orders.length, 6);
  assert.deepEqual(
    two(n).stock.map((x) => x.held),
    [0, 0, 1],
  );
}
assert.equal(two(17).orders.length, 7);
assert.deepEqual(
  two(17).stock.map((x) => x.held),
  [1, 0, 1],
);
const refund = readFileSync(new URL('receipts/refunds.txt', import.meta.url), 'utf8')
  .trim()
  .split('|');
assert.equal(refund.length, 5);
assert.deepEqual(refund.slice(2, 4), ['settled', '2332']);
assert.equal(two(19).orders.find((o) => o.id === refund[1]).status, 'confirmed');
assert.equal(two(20).orders.find((o) => o.id === refund[1]).status, 'canceled');
assert.equal(two(20).stock[0].on_hand - two(19).stock[0].on_hand, 1);
assert.equal(two(20).attempts.length, 2);
assert(two(20).stock.every((s) => s.held === 0));
for (const mode of ['queued', 'prepared', 'sent', 'retry', 'auth']) {
  const a = read('restarts/' + mode + '.json');
  assert.equal(a.status, 'PASS');
  assert.equal(new Set(a.reads.map((x) => x.pid)).size, 3);
}
assert.equal(read('backstop/admission.json').status, 'PASS');
console.log('PASS: paired, receipts, five API restarts, admission backstop');
