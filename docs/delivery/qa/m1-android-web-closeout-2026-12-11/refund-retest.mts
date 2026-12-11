/** Normal API fixture for the native pickup-refund polling retest. Existing human order is immutable. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { basketDigest } from '../../../../packages/domain/src/index';
import { createApiClient } from '../../../../packages/contracts/src/client';
import { createPool } from '../../../../apps/api/src/db/pool';
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake'); assert.equal(session.runId, 'a29f943addfe');
assert.equal(session.apiUrl, 'http://127.0.0.1:33741');
const guest = createApiClient({ baseUrl: session.apiUrl, getToken: () => null });
assert.equal((await guest.health()).build, 'android-web-7ff4c9bb');
async function as(person: string) { const login = await guest.signIn(person); return createApiClient({ baseUrl: session.apiUrl, getToken: () => login.token }); }
const buyer = await as('00000000-0000-4000-8000-000000000022');
const maker = await as('00000000-0000-4000-8000-000000000011');
const originalBuyer = await as('00000000-0000-4000-8000-000000000021');
const originalOrderId = '95099725-9393-458e-b7de-f52d8d60db82';
const pool = createPool(`postgres://sah:sah_local_only@127.0.0.1:56321/${session.dbName}`, 1);
const save = async (name: string, value: unknown) => writeFile(new URL(`${name}.json`, directory), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const control = async (...args: string[]) => {
  const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./native-control.mts', import.meta.url)), ...args], { timeout: 45_000, maxBuffer: 2000 });
  assert.equal(JSON.parse(result.stdout).status, 'PASS');
};
async function assertOriginal() {
  const order = await originalBuyer.order(originalOrderId);
  assert.equal(order.status, 'completed'); assert.equal(order.payment.attempts.length, 1);
  assert.equal(order.payment.attempts[0].status, 'succeeded'); assert.equal(order.payment.refunds.length, 0);
  assert.equal(order.totals.totalMinor, 2120);
}
try {
  assert.equal((await pool.query('SELECT run_id FROM test_run_identity')).rows[0].run_id, session.runId);
  await assertOriginal();
  const action = process.argv[2];
  if (action === 'stage') {
    assert.equal((await buyer.intents()).intents.length, 0, 'Use Buyer Two only before any prior fixture order');
    const stock = (await pool.query("SELECT on_hand,held FROM stock_items WHERE listing_id='00000000-0000-4000-8000-000000000601'")).rows[0];
    assert.deepEqual(stock, { on_hand: 1, held: 0 });
    const clientIntentId = randomUUID();
    await save('refund-retest-plan', { source, runId: session.runId, clientIntentId, originalOrderId, initialStock: stock,
      createdAt: new Date().toISOString(), purpose: 'API-staged order; native screen convergence tested separately' });
    const setup = await buyer.setupPayment(); assert.equal(setup.provider, 'fake');
    const method = await buyer.completePayment(setup.setupId);
    const quote = await buyer.preview({ marketId: '00000000-0000-4000-8000-000000000101', sellers: [{ makerId: '00000000-0000-4000-8000-000000000501', lines: [{ listingVersionId: '00000000-0000-4000-8000-000000000701', quantity: 1 }] }] });
    assert.equal(quote.offers.length, 1); assert.equal(quote.offers[0].totalMinor, 2120); assert.equal(quote.unavailable.length, 0);
    const receipt = await buyer.checkout({ marketId: '00000000-0000-4000-8000-000000000101', clientIntentId,
      paymentMethodRef: method.paymentMethodRef, basketDigest: basketDigest(quote.offers),
      offers: quote.offers.map(({ offerId, digest }) => ({ offerId, digest })) }, { idempotencyKey: `qa-refund-${clientIntentId}` });
    assert.equal(receipt.orders.length, 1);
    const orderId = receipt.orders[0].sellerOrderId;
    await save('refund-retest-registered', { source, runId: session.runId, clientIntentId, orderId });
    await control('advance', '300000'); await control('drain');
    const released = await maker.order(orderId);
    await maker.accept(orderId, released.version); await control('drain');
    const confirmed = await buyer.order(orderId);
    assert.equal(confirmed.status, 'confirmed'); assert.equal(confirmed.payment.attempts.length, 1);
    assert.equal(confirmed.payment.attempts[0].status, 'succeeded');
    await save('refund-retest-ready', { source, runId: session.runId, clientIntentId, orderId, status: confirmed.status,
      amountMinor: confirmed.totals.totalMinor, providerRef: confirmed.payment.attempts[0].providerRef, stagedVia: 'normal API',
      observedAt: new Date().toISOString() });
    console.log(JSON.stringify({ status: 'READY', orderId, amountMinor: confirmed.totals.totalMinor, purpose: 'native refund readback; no phone purchase claim' }));
  } else {
    const ready = JSON.parse(await readFile(new URL('refund-retest-ready.json', directory), 'utf8'));
    assert.equal(ready.source, source); assert.equal(ready.runId, session.runId);
    if (action === 'cancel') {
      const before = await maker.order(ready.orderId); assert.equal(before.status, 'confirmed');
      const result = await maker.makerCancel(ready.orderId, before.version, 'Synthetic native settled-refund retest', 'return_to_stock');
      assert.equal(result.status, 'canceled');
      await save('refund-retest-canceled', { source, orderId: ready.orderId, status: result.status, payment: result.payment,
        observedAt: new Date().toISOString(), actionSurface: 'normal authorized maker API; native observation separate' });
      console.log(JSON.stringify({ status: result.status, orderId: ready.orderId, refunds: result.payment.refunds }));
    } else if (action === 'settle') {
      await control('drain');
      const result = await buyer.order(ready.orderId);
      assert.equal(result.status, 'canceled'); assert.equal(result.payment.refunds.length, 1);
      assert.equal(result.payment.refunds[0].status, 'settled'); assert.equal(result.payment.refunds[0].amountMinor, 2120);
      assert.equal(result.payment.attempts.length, 1); assert.equal(result.payment.attempts[0].status, 'succeeded');
      const stock = (await pool.query("SELECT on_hand,held FROM stock_items WHERE listing_id='00000000-0000-4000-8000-000000000601'")).rows[0];
      assert.deepEqual(stock, { on_hand: 1, held: 0 });
      await assertOriginal();
      await save('refund-retest-settled', { source, orderId: ready.orderId, status: result.status, payment: result.payment,
        stock, originalOrderPreserved: true, observedAt: new Date().toISOString() });
      console.log(JSON.stringify({ status: 'PASS', orderId: ready.orderId, refund: result.payment.refunds[0], stock }));
    } else throw new Error('Use stage, cancel or settle; no automatic retries');
  }
} finally { await pool.end(); }
