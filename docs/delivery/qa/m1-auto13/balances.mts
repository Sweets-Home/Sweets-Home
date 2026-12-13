import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const [label, container] = process.argv.slice(2);
assert(/^ocp-mobile-[0-9a-f-]{36}$/.test(container) && /^[a-z0-9-]+$/.test(label));
const path = new URL('./' + label + '/', import.meta.url);
const all: any = {};
for (const name of readdirSync(path).filter((n) => n.endsWith('.json'))) {
  const row = JSON.parse(readFileSync(new URL(name, path), 'utf8'));
  if (!row.journals) continue;
  assert(/^sah_test_[a-f0-9]{12}$/.test(row.db) && /^[a-f0-9-]{36}$/.test(row.order));
  const query =
    "SELECT json_agg(t) FROM (SELECT j.id,j.kind,sum(p.amount_minor) balance,count(*) lines FROM journals j JOIN postings p ON p.journal_id=j.id WHERE j.seller_order_id='" +
    row.order +
    "' GROUP BY j.id,j.kind ORDER BY j.kind,j.id)t";
  const rows = JSON.parse(
    execFileSync('docker', ['exec', container, 'psql', '-XAt', '-U', 'postgres', '-d', row.db, '-c', query], {
      encoding: 'utf8',
    }),
  );
  assert(rows.length && rows.every((r: any) => r.balance === 0 && r.lines >= 2));
  assert.deepEqual(rows.map((r: any) => r.kind).sort(), row.journals.map((r: any) => r[1]).sort());
  all[row.mode] = { order: row.order, db: row.db, journals: rows };
}
assert(Object.keys(all).length);
writeFileSync(new URL('./' + label + '-balances.json', import.meta.url), JSON.stringify(all, null, 2) + '\n', {
  flag: 'wx',
});
console.log('Balanced', Object.keys(all));
