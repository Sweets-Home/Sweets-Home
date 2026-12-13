// Generate a review index from the retained, redacted runs. Never modify evidence.
import { readFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const groups = process.argv.slice(2);
assert(groups.length);
const rows = [],
  seen = new Set(),
  passed = new Set(),
  all = new Set();
for (const group of groups) {
  assert(/^[a-z0-9-]+$/.test(group));
  const path = new URL('./' + group + '/', import.meta.url);
  for (const name of readdirSync(path)
    .filter((n) => n.endsWith('.json'))
    .sort()) {
    const data = JSON.parse(readFileSync(new URL(name, path), 'utf8'));
    assert(name === data.mode + '.json' && ['PASS', 'BLOCKED', 'FAIL'].includes(data.status));
    assert(/^[0-9a-f]{40}$/.test(data.source) && /^sah_test_[a-f0-9]{12}$/.test(data.db));
    assert(!seen.has(data.db));
    seen.add(data.db);
    all.add(data.mode);
    if (data.status === 'PASS') passed.add(data.mode);
    rows.push(
      '| [' +
        group +
        '/' +
        data.mode +
        '](' +
        group +
        '/' +
        name +
        ') | ' +
        data.status +
        ' | ' +
        data.stage +
        ' | ' +
        data.db +
        ' |',
    );
  }
}
console.log(
  '# Execution index\n\n' +
    rows.length +
    ' fixture attempts across ' +
    all.size +
    ' modes. ' +
    passed.size +
    ' modes have a passing execution. These counts include bounded subcases and API-only probes. See [Results](RESULTS.md) for the scope and the unresolved checks.\n\n| Evidence | Runner result | Last stage | Fresh database |\n|---|---|---|---|\n' +
    rows.join('\n'),
);
