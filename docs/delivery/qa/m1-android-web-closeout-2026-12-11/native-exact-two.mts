/** Controlled native lost-reply proof. Stop only after durable registration; never clear data or restart the API. */
import { source } from './environment.mts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createPool } from '../../../../apps/api/src/db/pool';
const runTool = promisify(execFile);
const directory = new URL('./native/', import.meta.url);
const session = JSON.parse(await readFile(new URL('active-session.json', directory), 'utf8'));
assert.equal(session.source, source); assert.equal(session.provider, 'fake'); assert.equal(session.runId, 'a29f943addfe');
assert.equal(session.apiUrl, 'http://127.0.0.1:33741');
const action = process.argv[2];
const device = process.env.OCP_QA_DEVICE?.trim() ?? '';
if (action === 'crash') assert.match(device, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'Select OCP_QA_DEVICE locally; do not publish its value');
const pool = createPool(`postgres://sah:sah_local_only@127.0.0.1:56321/${session.dbName}`, 1);
const save = (name: string, value: unknown) => writeFile(new URL(`${name}.json`, directory), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
async function control(kind: string) {
  const output = await runTool(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./native-control.mts', import.meta.url)), kind], { timeout: 45_000, maxBuffer: 2000 });
  assert.equal(JSON.parse(output.stdout).status, 'PASS');
}
const stock = async () => (await pool.query("SELECT on_hand,held FROM stock_items WHERE listing_id='00000000-0000-4000-8000-000000000601'")).rows[0];
try {
  assert.equal((await pool.query('SELECT run_id FROM test_run_identity')).rows[0].run_id, session.runId);
  if (action === 'arm') {
    const features = JSON.parse(await readFile(new URL('runtime-before-exact-two-submit.json', directory), 'utf8'));
    assert.equal(features.features.hermes, true); assert.equal(features.features.randomUUID, 'undefined');
    assert.deepEqual(await stock(), { on_hand: 2, held: 0 });
    const priorOrders = (await pool.query('SELECT id,status FROM seller_orders ORDER BY id')).rows;
    assert.equal(priorOrders.length, 2);
    await save('exact-two-recovery-plan', { source, runId: session.runId, stock: await stock(), priorOrders,
      runtime: features, armedAt: new Date().toISOString(), surface: 'physical native Android UI' });
    await control('arm_checkout_response');
    console.log(JSON.stringify({ status: 'ARMED', source, runId: session.runId, stock: await stock() }));
  } else {
    const plan = JSON.parse(await readFile(new URL('exact-two-recovery-plan.json', directory), 'utf8'));
    assert.equal(plan.runId, session.runId); assert.equal(plan.source, source);
    if (action === 'crash') {
      let barrier: any;
      for (let i = 0; i < 80; i++) {
        const candidates = [];
        for (const name of (await readdir(directory)).filter(x => /^response-barrier-[a-f0-9-]{36}\.json$/.test(x))) {
          const value = JSON.parse(await readFile(new URL(name, directory), 'utf8'));
          if (value.source === source && value.runId === session.runId) candidates.push(value);
        }
        assert.ok(candidates.length <= 1, 'A second barrier needs separate reviewed evidence');
        if (candidates.length) { barrier = candidates[0]; break; }
        await new Promise(done => setTimeout(done, 100));
      }
      assert.ok(barrier, 'No postcommit withheld reply; do not claim an in-flight crash');
      assert.equal(barrier.phase, 'durable checkout committed; native response still withheld');
      const rows = (await pool.query(`SELECT o.id,o.status,c.client_intent_id FROM seller_orders o
        JOIN checkout_sessions c ON c.id=o.session_id WHERE c.client_intent_id=$1`, [barrier.clientIntentId])).rows;
      assert.equal(rows.length, 1); assert.equal(rows[0].status, 'held');
      assert.deepEqual(await stock(), { on_hand: 2, held: 1 });
      assert.equal((await pool.query('SELECT 1 FROM payment_attempts WHERE seller_order_id=$1', [rows[0].id])).rowCount, 0);
      const before = await runTool('adb', ['-s', device, 'shell', 'pidof', 'com.anonymous.onlinecookportal'], { timeout: 8000 });
      assert.match(before.stdout.trim(), /^\d+$/);
      await runTool('adb', ['-s', device, 'shell', 'am', 'force-stop', 'com.anonymous.onlinecookportal'], { timeout: 8000 });
      const proof = { source, runId: session.runId, orderId: rows[0].id, clientIntentId: barrier.clientIntentId,
        barrier, stoppedAt: new Date().toISOString(), beforePid: before.stdout.trim(), stock: await stock(),
        paymentAttempts: 0, action: 'force-stopped installed package only after durable checkout and withheld HTTP reply were proven' };
      await save('exact-two-inflight-crash', proof);
      await control('release_checkout_response');
      console.log(JSON.stringify(proof));
    } else if (action === 'verify' || action === 'verify-cancel') {
      const crash = JSON.parse(await readFile(new URL('exact-two-inflight-crash.json', directory), 'utf8'));
      const allOrders = (await pool.query('SELECT id,status FROM seller_orders ORDER BY id')).rows;
      assert.equal(allOrders.length, plan.priorOrders.length + 1);
      for (const prior of plan.priorOrders) assert.deepEqual(allOrders.find(x => x.id === prior.id), prior);
      const order = allOrders.find(x => x.id === crash.orderId); assert.ok(order);
      assert.equal(order.status, action === 'verify-cancel' ? 'canceled' : 'held');
      assert.equal((await pool.query('SELECT 1 FROM payment_attempts WHERE seller_order_id=$1', [order.id])).rowCount, 0);
      const { createApiClient } = await import('../../../../packages/contracts/src/client');
      const guest = createApiClient({ baseUrl: session.apiUrl, getToken: () => null });
      const login = await guest.signIn('00000000-0000-4000-8000-000000000022');
      const buyer = createApiClient({ baseUrl: session.apiUrl, getToken: () => login.token });
      assert.equal((await buyer.order(order.id)).payment.refunds.length, 0);
      assert.deepEqual(await stock(), { on_hand: 2, held: action === 'verify-cancel' ? 0 : 1 });
      await save(action === 'verify' ? 'exact-two-recovered-audit' : 'exact-two-free-cancel-audit', {
        status: 'PASS', source, runId: session.runId, orderId: order.id, clientIntentId: crash.clientIntentId,
        allOrders, stock: await stock(), paymentAttempts: 0, refunds: 0, observedAt: new Date().toISOString(),
        surface: 'SQL verification of native actions; native screenshots recorded separately' });
      console.log(JSON.stringify({ status: 'PASS', action, orderId: order.id, stock: await stock(), paymentAttempts: 0 }));
    } else throw new Error('Use arm, crash, verify or verify-cancel; no automatic retry');
  }
} finally { await pool.end(); }
