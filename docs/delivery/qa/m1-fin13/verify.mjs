import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL('./' + p, import.meta.url));
const get = (p) => JSON.parse(read(p + '.json'));
const source = '6d15ab1403c403e06db942eedc9ebbd7e59b632b';
const suite = get('focused'),
  linux = get('linux'),
  retry = get('recovery');
for (const x of [suite, linux, retry]) assert.equal(x.source, source);
const list = suite.suites.flatMap((x) => x.cases);
assert.equal(list.length, 305);
assert.equal(suite.suites.length, 13);
assert.equal(list.filter((x) => x.status === 'passed').length, 304);
assert.equal(linux.cases.length, 5);
assert(linux.cases.every((c) => c.status === 'passed'));
const [failed] = list.filter((x) => x.status === 'failed');
assert(failed.name.includes('real API and dedicated worker'));
assert(linux.cases.some((x) => x.name === failed.name));
assert(
  retry.suites[0].cases
    .find((x) => x.name === failed.name)
    .diagnostic[0].frames.includes('restore-drill.ts:55:11'),
);
const db = new Set();
function row(p) {
  const r = get(p);
  assert.equal(r.source, source);
  assert.equal(r.status, 'PASS');
  assert.equal(r.mode, p.split('/')[1]);
  assert(r.db && !db.has(r.db));
  db.add(r.db);
  return r;
}
const one = (a, k) => assert.equal(a.filter((x) => x.kind === k).length, 1);
const check = (a) => assert(a.length && a.every((j) => j.balance === '0'));
for (const name of [
  'cash1500',
  'cash1501',
  'cash7500',
  'cash7501',
  'cash25000',
  'cash25001',
  'dual',
  'reserved',
  'roles',
  'parallel',
  'race',
  'same',
  'allocation/alloc',
  'deferred/delayed',
]) {
  const r = row(name.includes('/') ? name : 'final/' + name);
  check(r.journals);
  const e = r.events;
  if (name.startsWith('cash') || name === 'dual') {
    const n = Number(name.slice(4)) || 7501;
    assert.deepEqual(
      r.decisions.map((x) => x.role),
      n <= 1500 ? ['SUP'] : n <= 7500 ? ['LEAD'] : [n > 25000 ? 'OWN' : 'LEAD', 'FIN'],
    );
    assert.equal(new Set(r.decisions.map((d) => d.person_id)).size, r.decisions.length);
    assert(e.some((t) => t.who === 'outside' && t.http === 404));
    assert(e.some((t) => t.http === 403));
    assert.deepEqual(r.stock, [{ held: 0, on_hand: 0 }]);
    assert.deepEqual(
      r.refunds.map((x) => [x.status, x.amount_minor]),
      [['settled', n]],
    );
    one(r.journals, 'refund_settled');
  }
  if (r.mode === 'delayed') {
    assert.deepEqual(r.amounts, [0, -91, -70, -75, -75]);
    assert.deepEqual(
      r.fees.map((x) => [x.fee_minor, x.net_minor]),
      [
        [70, 2050],
        [75, 2045],
        [91, 2029],
      ],
    );
  }
  if (['alloc', 'race'].includes(r.mode)) assert.equal(r.lock.waiters.length, 2);
  if (r.mode === 'alloc') {
    assert(r.otherRejected);
    assert.deepEqual(r.outcomes, ['fulfilled', 'rejected']);
    assert.deepEqual(r.refunds.map((x) => [x.status, x.amount_minor]).sort(), [
      ['failed', 1200],
      ['settled', 920],
    ]);
  }
  if (name === 'race') {
    assert(e.some((x) => x.http === 409 && x.aggregate === 2000));
    assert.equal(r.decisions.length, 0);
  }
  if (name === 'reserved') {
    assert.equal(r.refunds.length, 2);
    assert.equal(r.refunds[0].reservation_id, r.refunds[1].reservation_id);
    one(r.journals, 'refund_settled');
    assert.equal(e.filter((t) => t.remaining === 920).length, 2);
  }
  if (name === 'same') {
    one(r.journals, 'goodwill_credit');
    assert.equal(e.filter((t) => t.code === 'terms_changed').length, 2);
  }
  if (name === 'parallel') {
    one(r.journals, 'reconciliation_correction');
    assert.deepEqual(
      e
        .filter((t) => t.tag === 'explain')
        .map((t) => t.http)
        .sort(),
      [200, 403, 409],
    );
  }
  if (name === 'roles') {
    assert.equal(e.filter((t) => t.tag === 'queue').length, 10);
    assert.deepEqual(
      e.filter((t) => t.tag === 'queue' && t.http === 200).map((t) => t.who),
      ['platform'],
    );
    assert(e.filter((t) => t.imported).every((t) => t.who === 'platform'));
  }
}
for (const [season, hours, count] of [
  ['spring', 23, 2],
  ['fall', 25, 4],
  ['december', 24, 3],
]) {
  const r = row('web/' + season);
  assert.equal(r.views.length, 2);
  assert.equal(r.runs.length, 4);
  for (const [i, x] of r.runs.entries()) {
    assert.equal(Date.parse(x.rangeTo) - Date.parse(x.rangeFrom), (i < 2 ? hours : 24) * 3600000);
    assert.equal(x.matched, i < 2 ? count : 1);
    assert.equal(x.open, 0);
    for (const t of x.ledger) assert.equal(t.openingMinor + t.movementsMinor, t.closingMinor);
    if (i % 2) {
      assert.equal(x.importedNew, 0);
      assert.deepEqual(x.ledger, r.runs[i - 1].ledger);
      const v = r.views[i >> 1];
      assert.equal(v[1], x.date);
      assert.equal(+v[4], x.matched);
      assert.equal(+v[5], 0);
      assert(read('web/' + season + x.date + '.png').length > 1000);
    }
  }
}
const receipt = row('web/refund');
assert.equal(receipt.views.length, 2);
for (const v of receipt.views) {
  check(v.ledger);
  for (const kind of ['web', 'native']) assert(read(kind + '/' + v.stage + '.png').length > 10000);
}
const [a, b] = receipt.views;
assert(a.labels.join('').includes('Refund needs attention'));
assert(b.labels.join('').includes('$9.20'));
assert.equal(a.refunds[0].reservation_id, b.refunds[1].reservation_id);
one(b.ledger, 'refund_settled');
assert.equal(db.size, 18);
console.log('PASS 18 fixtures and 305 cases across Windows and Linux. Inspect screenshots separately.');
