/** Ten authenticated FAKE event deliveries for the existing human order. No new charge or refund. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createPool } from '../../../../apps/api/src/db/pool';
import { FakePaymentProvider } from '../../../../apps/api/src/modules/payments/fake-provider';
import { controlTotals, diffTotals } from '../../../../apps/api/src/ops/control-totals';
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake');
assert.equal(session.runId, 'a29f943addfe'); assert.equal(session.apiUrl, 'http://127.0.0.1:33741');
const orderId = '95099725-9393-458e-b7de-f52d8d60db82';
const pool = createPool(`postgres://sah:sah_local_only@127.0.0.1:56321/${session.dbName}`, 1);
try {
  assert.equal((await pool.query('SELECT run_id FROM test_run_identity')).rows[0].run_id, session.runId);
  const before = await controlTotals(pool);
  assert.deepEqual(before.ordersByStatus, { completed: 1 });
  assert.deepEqual(before.succeededCaptures, { count: 1, sumMinor: 2120 });
  assert.deepEqual(before.payablesByStatus, { earned: 1680 });
  const attempt = (await pool.query(`SELECT provider_object_id,status FROM payment_attempts WHERE seller_order_id=$1`, [orderId])).rows;
  assert.equal(attempt.length, 1); assert.equal(attempt[0].status, 'succeeded');
  const eventId = `evt_m1_human_pickup_${randomUUID()}`;
  await writeFile(new URL('human-order-replay-plan.json', directory), JSON.stringify({ source, orderId, eventId,
    providerRef: attempt[0].provider_object_id, runId: session.runId, createdAt: new Date().toISOString() }, null, 2) + '\n', { flag: 'wx' });
  // The shipped factory uses the canonical fake's public test signing default. This object only signs; it creates no money objects.
  const signingFixture = new FakePaymentProvider();
  const signed = signingFixture.signEvent('charge.updated', attempt[0].provider_object_id, eventId);
  const deliveries = [];
  for (let i = 0; i < 10; i++) {
    const response = await fetch(`${session.apiUrl}/v1/provider-events/fake`, {
      method: 'POST', headers: signed.headers, body: signed.rawBody, signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const body = await response.json(); assert.equal(body.duplicate, i > 0);
    deliveries.push({ index: i + 1, status: response.status, duplicate: body.duplicate });
  }
  await promisify(execFile)(process.execPath,
    ['--import', 'tsx', new URL('./native-control.mts', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'), 'drain'],
    { timeout: 45_000, maxBuffer: 2000 });
  const event = (await pool.query('SELECT event_id,processed_at FROM provider_events WHERE event_id=$1', [eventId])).rows;
  assert.equal(event.length, 1); assert.ok(event[0].processed_at);
  const after = await controlTotals(pool); assert.deepEqual(diffTotals(before, after), []);
  const commits = (await pool.query("SELECT count(*)::int AS n,sum(quantity)::int AS units FROM stock_movements WHERE kind='sale_commit'")).rows[0];
  assert.deepEqual(commits, { n: 1, units: 1 });
  const unbalanced = (await pool.query('SELECT journal_id FROM postings GROUP BY journal_id,currency HAVING sum(amount_minor)<>0')).rows;
  assert.equal(unbalanced.length, 0);
  const confirmations = (await pool.query('SELECT party,actor_id,confirmed_at FROM handoff_confirmations WHERE seller_order_id=$1 ORDER BY confirmed_at', [orderId])).rows;
  assert.equal(confirmations.length, 2); assert.equal(new Set(confirmations.map(x => x.actor_id)).size, 2);
  const handoff = (await pool.query('SELECT method,completed_at FROM handoffs WHERE seller_order_id=$1', [orderId])).rows;
  assert.equal(handoff.length, 1); assert.equal(handoff[0].method, 'dual_confirmation');
  const report = { status: 'PASS', source, runId: session.runId, orderId, eventId, providerRef: attempt[0].provider_object_id,
    surface: 'Read-only SQL checks plus genuine signed fake-provider ingress and normal job processing; not a new phone test',
    observedAt: new Date().toISOString(), deliveries, before, after, commits, unbalancedJournals: unbalanced.length, confirmations, handoff };
  await writeFile(new URL('human-order-replay.json', directory), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: report.status, orderId, signedDeliveries: deliveries.length,
    captures: after.succeededCaptures, earnedPayable: after.payablesByStatus, stockCommits: commits, differences: [] }));
} finally { await pool.end(); }
