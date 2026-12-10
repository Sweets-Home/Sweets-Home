/** Read-only verification of the explicitly fake native fixture. Tokens remain in memory. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createApiClient, ApiError } from '../../../../../packages/contracts/src/client';
import { createPool } from '../../../../../apps/api/src/db/pool';
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake'); assert.equal(session.apiUrl, 'http://127.0.0.1:3301');
assert.match(session.dbName, /^sah_test_[a-f0-9]{12}$/); assert.equal(session.dbName, `sah_test_${session.runId}`);
const name = process.argv[2]; assert.match(name, /^[a-z0-9-]+$/);
const guest = createApiClient({ baseUrl: session.apiUrl, getToken: () => null });
const health = await guest.health(); assert.equal(health.build, session.build); assert.equal(health.environment, 'sandbox');
async function as(personId: string) { const login = await guest.signIn(personId); return createApiClient({ baseUrl: session.apiUrl, getToken: () => login.token }); }
const buyer = await as('00000000-0000-4000-8000-000000000021');
const other = await as('00000000-0000-4000-8000-000000000022');
const makerA = await as('00000000-0000-4000-8000-000000000011');
const makerB = await as('00000000-0000-4000-8000-000000000012');
const finance = await as('00000000-0000-4000-8000-000000000001');
const history = await buyer.intents();
const receipts = [];
for (const item of history.intents) {
  const receipt = await buyer.intent(item.clientIntentId);
  const orders = [];
  for (const entry of receipt.orders) {
    const order = await buyer.order(entry.sellerOrderId);
    orders.push({ ...order, pickup: order.pickup ? { instructions: '[REDACTED]' } : null });
    await assert.rejects(other.order(order.id), error => error instanceof ApiError && error.status === 404);
  }
  await assert.rejects(other.intent(receipt.clientIntentId), error => error instanceof ApiError && error.status === 404);
  receipts.push({ receipt, orders });
}
const pool = createPool(`postgres://sah:sah_local_only@127.0.0.1:5432/${session.dbName}`, 1);
try {
  // No owner token is read/adopted; this helper executes only SELECTs, never a fixture mutation.
  const marker = await pool.query('SELECT run_id FROM test_run_identity');
  assert.equal(marker.rowCount, 1); assert.equal(marker.rows[0].run_id, session.runId);
  const stock = (await pool.query('SELECT listing_id,on_hand,held,on_hand-held AS available FROM stock_items ORDER BY listing_id')).rows;
  const movements = (await pool.query('SELECT stock_item_id,kind,quantity,reason FROM stock_movements ORDER BY at,id')).rows;
  const moneyTrails = [];
  for (const order of receipts.flatMap(item => item.orders)) {
    const trail = await finance.ops.moneyTrail(order.id);
    moneyTrails.push({ orderId: trail.orderId, status: trail.status, totalMinor: trail.totalMinor,
      charges: trail.charges.map(x => ({ providerObjectId: x.providerObjectId, amountMinor: x.amountMinor, status: x.status })),
      refunds: trail.refunds.map(x => ({ providerRefundId: x.providerRefundId, amountMinor: x.amountMinor, status: x.status })),
      providerTransactions: trail.providerTransactions.map(x => ({ transactionId: x.transactionId, kind: x.kind, amountMinor: x.amountMinor, feeMinor: x.feeMinor, netMinor: x.netMinor })),
      journals: trail.journals, makerPayable: trail.makerPayable, adjustments: trail.adjustments });
  }
  const report = { source, build: session.build, provider: 'fake', surface: 'Native Android actions with read-only API/SQL verification',
    dbName: session.dbName, runId: session.runId, observedAt: new Date().toISOString(), health, history, receipts, stock, movements, moneyTrails,
    accountIsolation: { buyerTwoReceiptAndOrderReads: '404 for every observed Buyer One order and receipt' },
    statements: { makerA: await makerA.statement(), makerB: await makerB.statement() } };
  await writeFile(new URL(`${name}.json`, directory), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ name, orders: receipts.flatMap(x => x.orders).map(x => ({ id: x.id, maker: x.maker.publicName,
    status: x.status, paymentStatus: x.paymentStatus, total: x.totals.totalMinor, attempts: x.payment.attempts, refunds: x.payment.refunds })), stock }));
} finally { await pool.end(); }
