// Offline QA against a supplied candidate root. Synthetic IDs. Does not call the provider.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = process.argv[2];
assert(root, 'Pass the staged source directory');
const { replayPayout } = await import(pathToFileURL(resolve(root, 'apps/api/src/modules/ledger/payout-retry.ts')).href);
const sample = { allocationId: 'F04-A', currency: 'USD', amountMinor: 4160 };
const original = { ...sample, attemptId: 'F04-1' };
const retry = { ...sample, attemptId: 'F04-2' };
const events = [
  { ...original, id: 'S', actor: 'worker', kind: 'sent', replaces: null, destination: 'A' },
  { ...original, id: 'F', actor: 'provider', kind: 'failed' },
  { ...original, id: 'R', actor: 'provider', kind: 'returned', balanceRef: 'R1' },
  { ...original, id: 'V', actor: 'provider', kind: 'destinationVerified', destination: 'B' },
  { ...retry, id: 'N', actor: 'worker', kind: 'sent', replaces: 'F04-1', destination: 'B' },
  { ...retry, id: 'P', actor: 'provider', kind: 'paid' },
];
function* permutations(ids: string): Generator<string> {
  if (ids.length === 0) yield '';
  for (const id of ids) for (const rest of permutations(ids.replace(id, ''))) yield id + rest;
}
const valid = ['SFRVNP', 'SRFVNP'];
let checked = 0, replays = 0, conflicts = 0;
for (const ids of permutations('SFRVNP')) {
  const history = [...ids].map(id => events.find(e => e.id === id)!);
  checked++;
  if (!valid.includes(ids)) {
    assert.throws(() => replayPayout(sample, history), undefined, ids);
    continue;
  }
  const paid = replayPayout(sample, history);
  assert.equal(paid.settledBy, 'F04-2');
  assert.equal(paid.netOutflowMinor, 4160);
  assert.equal(paid.availableMinor, 0);
  assert.equal(paid.attempts.length, 2);
  for (let index = 1; index <= history.length; index++) {
    const prefix = history.slice(0, index);
    const suffix = history.slice(index);
    // Recovery from a stored prefix with duplicated provider and internal notifications.
    const saved = JSON.parse(JSON.stringify(prefix));
    for (const event of prefix) {
      assert.deepEqual(replayPayout(sample, [...saved, event, ...suffix]), paid);
      replays++;
      assert.throws(() => replayPayout(sample, [...saved, { ...event, actor: 'changed' }, ...suffix]));
      conflicts++;
    }
  }
}
assert.equal(checked, 720);
assert.equal(replays, 42);
console.log(JSON.stringify({ checked, valid, replays, conflicts, trace: events.map((event, index) => {
  const { availableMinor, netOutflowMinor, retryAllowed, settledBy } = replayPayout(sample, events.slice(0, index + 1));
  return { ...event, availableMinor, netOutflowMinor, retryAllowed, settledBy };
}) }, null, 2));
