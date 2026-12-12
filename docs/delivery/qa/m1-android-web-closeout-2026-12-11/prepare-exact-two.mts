/** Add one synthetic tray through the normal maker stock command, only in this owned fake fixture. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createApiClient } from '../../../../packages/contracts/src/client';
import { createPool } from '../../../../apps/api/src/db/pool';
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake'); assert.equal(session.runId, 'a29f943addfe');
assert.equal(session.apiUrl, 'http://127.0.0.1:33741');
const pool = createPool(`postgres://sah:sah_local_only@127.0.0.1:56321/${session.dbName}`, 1);
try {
  assert.equal((await pool.query('SELECT run_id FROM test_run_identity')).rows[0].run_id, session.runId);
  const listingId = '00000000-0000-4000-8000-000000000601';
  const before = (await pool.query('SELECT on_hand,held FROM stock_items WHERE listing_id=$1', [listingId])).rows[0];
  assert.deepEqual(before, { on_hand: 1, held: 0 });
  const idempotencyKey = `qa-exact-two-stock-${randomUUID()}`;
  await writeFile(new URL('exact-two-stock-plan.json', directory), JSON.stringify({ source, runId: session.runId, listingId,
    before, quantity: 1, idempotencyKey, purpose: 'normal stock.add in owned synthetic fixture; original sandbox unchanged' }, null, 2) + '\n', { flag: 'wx' });
  const guest = createApiClient({ baseUrl: session.apiUrl, getToken: () => null });
  const login = await guest.signIn('00000000-0000-4000-8000-000000000011');
  const response = await fetch(`${session.apiUrl}/v1/listings/${listingId}/stock`, { method: 'POST',
    headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
    body: JSON.stringify({ quantity: 1, reason: 'Owned exact-two native lost-response fixture' }), signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const after = (await pool.query('SELECT on_hand,held FROM stock_items WHERE listing_id=$1', [listingId])).rows[0];
  assert.deepEqual(after, { on_hand: 2, held: 0 });
  const report = { status: 'READY', source, runId: session.runId, listingId, before, after, surface: 'normal maker stock API',
    observedAt: new Date().toISOString(), preserved: ['completed human order', 'canceled settled-refund order', 'original sandbox'] };
  await writeFile(new URL('exact-two-stock-ready.json', directory), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(report));
} finally { await pool.end(); }
