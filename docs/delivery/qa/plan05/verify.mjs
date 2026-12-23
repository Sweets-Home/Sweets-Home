import assert from 'node:assert/strict';

// Independent oracle over the projected records, also exercised by controls.test.mjs.
export function verify({ maker, adjustments, recipients, notices, trust, client }) {
  if (client !== undefined) assert.equal(client?.available, true, 'BLOCKED — unavailable client');
  assert.ok(maker && adjustments.length && recipients.length, 'empty sample');
  for (const key of ['line', 'id', 'journal']) {
    const keys = adjustments.map(a => a[key]);
    assert.ok(keys.every(Boolean) && new Set(keys).size === keys.length, 'missing or duplicate ' + key);
  }
  for (const row of adjustments) {
    assert.equal(row.maker, maker, 'crossed maker');
    assert.equal(row.balance, 0, 'unbalanced journal');
    assert.ok(Number.isSafeInteger(row.delta) && row.delta !== 0);
  }
  assert.deepEqual([...notices].sort(), [...recipients].sort(), 'notice recipients');
  const { orders, points, count, sum, recommended } = trust;
  assert.ok([orders, points, count, sum].every(Number.isSafeInteger) && orders > 0 && count > 0,
    'missing or empty sample');
  assert.ok(points >= 0 && points <= 10000 * orders && sum >= count && sum <= 5 * count);
  assert.equal(recommended, orders >= 20 && count >= 10 && points >= 9500 * orders && 10 * sum >= 48 * count,
    'badge must use exact score and rating for this active unrestricted store');
}
