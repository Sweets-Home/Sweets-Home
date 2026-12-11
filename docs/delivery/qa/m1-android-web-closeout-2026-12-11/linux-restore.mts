/** Run inside the source-pinned local Linux image. Fresh owned source; genuine due provider jobs. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { withOwnedSandboxDatabase } from '/workspace/apps/api/src/sandbox/seed-cli';
import { withTx } from '/workspace/apps/api/src/db/pool';
import { seedWorld, SANDBOX_IDS, CATALOG_IDS } from '/workspace/apps/api/src/sandbox/seed';
import { assertRunIdentity } from '/workspace/apps/api/src/ops/truncate';
import { controlTotals, diffTotals } from '/workspace/apps/api/src/ops/control-totals';
import { FakeClock } from '/workspace/apps/api/src/platform/clock';
import { ORDER_POLICY } from '/workspace/apps/api/src/policy';
import { accept, api, checkoutOne, createSandbox, deliverEvent, getOrderAs,
  placeConfirmedOrder, releaseToMaker, setupPayment } from '/workspace/apps/api/src/sandbox/driver';

const source = '7ff4c9bb187c514ef131e6b14253b9234816982e';
for (const key of Object.keys(process.env)) if (key.includes('STRIPE')) delete process.env[key];
Object.assign(process.env, { APP_ENV: 'sandbox', PAYMENT_PROVIDER: 'fake', RESTORE_FENCE: '0', KEEP_TEST_DB: '1',
  DATABASE_URL_TEST_ADMIN: 'postgres://sah:sah_local_only@127.0.0.1:5432/postgres',
  DATABASE_URL: 'postgres://sah:sah_local_only@127.0.0.1:5432/postgres',
  DEV_TOKEN_SECRET: 'qa-linux-restore-synthetic-session-0123456789',
  HANDOFF_CODE_SECRET: 'qa-linux-restore-synthetic-handoff-0123456789', BUILD_ID: `restore-${source.slice(0, 8)}` });
const output = '/workspace/evidence/runs';
const runTool = promisify(execFile);
const P = SANDBOX_IDS.people;
const brownies = { makerId: CATALOG_IDS.makers.a, makerPersonId: P.makerA,
  listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 };
const expectStatus = (result: any, status: number) => {
  assert.equal(result.status, status, `Unexpected API status ${result.status}`);
  return result.body;
};

async function run() {
  const result = await withOwnedSandboxDatabase(async (pool, config, owner) => {
    await assertRunIdentity(pool, owner);
    await withTx(pool, seedWorld);
    // Use actual wall-clock date: two normal buffers bring the fixture to now before standalone boot.
    const clock = new FakeClock(new Date(Date.now() - 2 * ORDER_POLICY.bufferMs).toISOString());
    const sb = await createSandbox({ pool, config, clock });
    try {
      await setupPayment(sb, P.buyer1);
      await setupPayment(sb, P.buyer2);
      const canceledOrderId = await placeConfirmedOrder(sb, P.buyer1, brownies);
      const first = expectStatus(await getOrderAs(sb, P.makerA, canceledOrderId), 200);
      expectStatus(await api(sb, P.makerA, 'POST', `/v1/orders/${canceledOrderId}/maker-cancel`, {
        expectedVersion: first.version, reason: 'Synthetic owned restore fixture', disposition: 'return_to_stock' }), 200);
      const next = expectStatus(await checkoutOne(sb, P.buyer2, brownies), 201);
      const pendingOrderId = next.orders[0].sellerOrderId;
      await releaseToMaker(sb); // Fenced drain releases only local work; the refund remains due.
      expectStatus(await accept(sb, P.makerA, pendingOrderId), 202);
      const originalCharge = (await pool.query('SELECT provider_object_id FROM payment_attempts WHERE seller_order_id=$1', [canceledOrderId])).rows[0].provider_object_id;
      const event = await deliverEvent(sb, 'charge.updated', originalCharge, 'evt_owned_restore_original_capture');
      expectStatus(event, 200);
      const pending = (await pool.query(`SELECT kind,count(*)::int AS n FROM jobs
        WHERE kind=ANY($1::text[]) AND status='ready' AND due_at<=now()
          AND attempts=0 AND lease_token IS NULL GROUP BY kind ORDER BY kind`,
      [['payment.start', 'refund.send', 'provider_event.process']])).rows;
      assert.deepEqual(pending, [{ kind: 'payment.start', n: 1 }, { kind: 'provider_event.process', n: 1 }, { kind: 'refund.send', n: 1 }]);
      const before = await controlTotals(pool);
      assert.deepEqual(before.ordersByStatus, { accepted: 1, canceled: 1 });
      assert.deepEqual(before.succeededCaptures, { count: 1, sumMinor: 2120 });
      assert.deepEqual(before.refundsByStatus, { due: 2120 });
      assert.equal(before.heldUnits, 1);
      assert.equal(before.stockOnHandUnits, 9);
      const filesBefore = new Set(await readdir(output));
      const childEnvironment = { ...process.env, DATABASE_URL: owner.url,
        E2E_RUN_ID: owner.runId, E2E_OWNER_TOKEN: owner.ownerToken };
      const child = await runTool(process.execPath, ['--import', 'tsx', 'apps/api/scripts/restore-drill.ts'],
        { cwd: '/workspace', env: childEnvironment, timeout: 90_000, maxBuffer: 100_000 });
      const files = (await readdir(output)).filter(name => !filesBefore.has(name) && name.endsWith('-restore-drill.json'));
      assert.equal(files.length, 1, 'Require exactly one actual standalone drill artifact');
      const drill = JSON.parse(await readFile(`${output}/${files[0]}`, 'utf8'));
      assert.equal(drill.pass, true);
      assert.deepEqual(drill.syntheticJobs, [], 'Every required pending job must be genuine');
      assert.deepEqual(drill.differences, []);
      assert.equal(drill.externalJobsChanged, false);
      assert.equal(drill.cleanStop, true);
      for (const phase of [drill.api, drill.worker]) {
        assert.ok(phase.workerPolls >= 2);
        assert.equal(phase.adapterAttempts, 0);
        assert.equal(phase.outboundAttempts, 0);
      }
      assert.deepEqual(diffTotals(before, await controlTotals(pool)), []);
      const report = { status: 'PASS', source, surface: 'Local Linux container / real PostgreSQL and shipped standalone CLI; no phone/browser or second-machine claim',
        observedAt: new Date().toISOString(), node: process.version, dbName: owner.dbName, runId: owner.runId,
        canceledOrderId, pendingOrderId, originalCharge, pending, before,
        afterSource: await controlTotals(pool), artifact: files[0], cliStdout: child.stdout.trim(),
        cliStderr: child.stderr.trim(), sourceRetained: true, syntheticJobs: drill.syntheticJobs,
        humanRehearsal: 'PENDING', restoredFrontendUI: 'NOT EXECUTED' };
      await writeFile(`${output}/fixture-${owner.runId}.json`, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
      console.log(JSON.stringify(report));
      return { artifact: files[0], runId: owner.runId };
    } finally { await sb.app.close(); }
  });
  console.log(JSON.stringify({ retained: result.retained, dbName: result.dbName, ...result.value }));
}
await run().catch(error => {
  console.error(JSON.stringify({ status: 'FAIL', reason: String(error instanceof Error ? error.message : 'restore fixture failed')
    .replace(/postgres(?:ql)?:\/\/\S+|(?:pk|sk)_(?:test|live)_\w+|\w+_secret_\w+/g, '[REDACTED]').slice(0, 1500) }));
  process.exitCode = 1;
});
