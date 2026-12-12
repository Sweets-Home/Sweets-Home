/** Read-only preservation check for the existing owner-marked fake fixture; never seeds, mutates or drains jobs. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createPool } from '../../../../apps/api/src/db/pool';
const phase = process.argv[2];
assert.ok(phase === 'before' || phase === 'after');
const pool = createPool('postgres://sah:sah_local_only@127.0.0.1:56321/sah_test_a29f943addfe', 1);
try {
  const c = await pool.connect();
  let data: Record<string, unknown>;
  try {
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.equal((await c.query('SELECT run_id FROM test_run_identity')).rows[0].run_id, 'a29f943addfe');
    assert.equal((await c.query('SELECT oid::int AS oid FROM pg_database WHERE datname=current_database()')).rows[0].oid, 22239);
    data = {
      orders: (await c.query('SELECT id,status,version FROM seller_orders ORDER BY id')).rows,
      checkouts: (await c.query('SELECT id,client_intent_id FROM checkout_sessions ORDER BY id')).rows,
      stock: (await c.query('SELECT listing_id,on_hand,held FROM stock_items ORDER BY listing_id')).rows,
      payments: (await c.query('SELECT id,seller_order_id,amount_minor,currency,status,provider,provider_object_id,fee_minor FROM payment_attempts ORDER BY id')).rows,
      refunds: (await c.query('SELECT id,reservation_id,status,provider,provider_object_id FROM refunds ORDER BY id')).rows,
      journals: (await c.query('SELECT id,kind,seller_order_id,currency,posting_count FROM journals ORDER BY id')).rows,
      postings: (await c.query('SELECT id,journal_id,account,owner_id,amount_minor,currency FROM postings ORDER BY id')).rows,
    };
    assert.equal((data.orders as unknown[]).length, 3);
    assert.ok((data.payments as { provider: string }[]).every(p => p.provider === 'fake'));
    assert.equal((await c.query('SELECT journal_id FROM postings GROUP BY journal_id HAVING sum(amount_minor)<>0')).rowCount, 0);
    await c.query('COMMIT');
  } catch (error) {
    await c.query('ROLLBACK');
    throw error;
  } finally { c.release(); }
  if (phase === 'after') {
    const before = JSON.parse(await readFile(new URL('./native/preservation-before.json', import.meta.url), 'utf8'));
    assert.deepEqual(data, before.data, 'Existing orders, checkout identities, stock or financial records changed');
  }
  const sha256 = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const report = { status: 'PASS', phase, readOnly: true, runId: 'a29f943addfe',
    base: '7ff4c9bb187c514ef131e6b14253b9234816982e',
    deviceAlias: 'qa-samsung', observedAt: new Date().toISOString(), dataSha256: sha256, data };
  await writeFile(new URL('./native/preservation-' + phase + '.json', import.meta.url), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ status: 'PASS', phase, readOnly: true, orders: 3, dataSha256: sha256 }));
} finally { await pool.end(); }
