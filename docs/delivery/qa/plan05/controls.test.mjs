import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verify } from './verify.mjs';

function sample() {
  return {
    maker: 'A',
    adjustments: [{ line: 'L1', journal: 'J1', id: 'AD1', maker: 'A', delta: -100, balance: 0 }],
    recipients: ['A', 'B'], notices: ['B', 'A'],
    trust: { orders: 20, points: 190000, count: 10, sum: 48, recommended: true },
  };
}

for (const [name, alter, reason] of [
  ['duplicate adjustment', x => x.adjustments.push({ ...x.adjustments[0], id: 'AD2' }), /duplicate/],
  ['missing notice', x => x.notices.pop(), /notice/],
  ['crossed maker', x => x.adjustments[0].maker = 'B', /maker/],
  ['rounded-up badge', x => x.trust.points = 189999, /badge/],
  ['empty sample', x => x.trust = { orders: 0, points: 0, count: 0, sum: 0, recommended: false }, /sample/],
  ['unavailable client', x => x.client = { available: false }, /BLOCKED/],
]) {
  test(name, () => {
    const x = sample();
    alter(x);
    assert.throws(() => verify(x), reason);
  });
}
test('exact threshold with complete observations', () => verify(sample()));
