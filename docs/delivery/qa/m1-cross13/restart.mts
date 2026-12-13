import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { loadConfig } from '../../../../apps/api/src/config';
import { createPool, withTx } from '../../../../apps/api/src/db/pool';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import {
  api,
  createSandbox,
  accept,
  checkoutOne,
  drain,
  getOrderAs,
  setupPayment,
  deliverEvent,
} from '../../../../apps/api/src/sandbox/driver';
import {
  prepareAttempt,
  claimDispatch,
  chargeRequestFor,
} from '../../../../apps/api/src/modules/payments/attempts';
import { assertRunIdentity } from '../../../../apps/api/src/ops/truncate';
import { FakeClock } from '../../../../apps/api/src/platform/clock';
const P = S.people;
if (process.send) {
  // No inherited project config. Each child gets a new fake-only server and local connection.
  const [job]: any[] = await once(process, 'message');
  assert(/^[a-f0-9]{12}$/.test(job.runId) && Number.isInteger(job.port) && job.port > 0 && job.port < 65536);
  const url = 'postgres://postgres@127.0.0.1:' + job.port + '/sah_test_' + job.runId;
  const config = loadConfig({
    APP_ENV: 'sandbox',
    PAYMENT_PROVIDER: 'fake',
    DATABASE_URL: url,
    DEV_TOKEN_SECRET: randomUUID(),
    HANDOFF_CODE_SECRET: randomUUID(),
  });
  const pool = createPool(url);
  try {
    await assertRunIdentity(pool, job);
    const sb = await createSandbox({ pool, config, clock: new FakeClock(job.iso) });
    try {
      const get = async (who: string) => getOrderAs(sb, who, job.id);
      const before = await get(P.buyer1);
      assert.equal(before.status, 200);
      const action = job.cancel
        ? await api(sb, P.buyer1, 'POST', '/v1/orders/' + job.id + '/cancel', {
            expectedVersion: before.body.version,
          })
        : null;
      const after = await get(P.buyer1),
        maker = await get(P.makerA);
      process.send({
        pid: process.pid,
        before: before.body.status,
        http: action?.status,
        buyer: after.body.status,
        maker: maker.body.status,
        actions: after.body.nextActions,
        otherBuyer: (await get(P.buyer2)).status,
        refunds: after.body.payment.refunds.map((x: any) => [x.amountMinor, x.status]),
      });
    } finally {
      await sb.app.close();
    }
  } finally {
    await pool.end();
    process.disconnect();
  }
} else {
  const label = process.argv[2];
  assert(label && /^[a-z0-9-]+$/.test(label));
  const { source } = await import('../m1-auto-1212/fixture.mts');
  const dir = new URL('./' + label + '/', import.meta.url);
  mkdirSync(dir);
  for (const mode of ['queued', 'prepared', 'sent', 'retry', 'auth']) {
    const row: any = { mode, source, at: new Date(), status: 'BLOCKED', reads: [] };
    try {
      await withOwnedSandboxDatabase(async (pool, config, run) => {
        await assertRunIdentity(pool, run);
        row.db = run.dbName;
        await withTx(pool, seedWorld);
        const sb = await createSandbox({ pool, config });
        try {
          await setupPayment(sb, P.buyer1);
          const res = await checkoutOne(sb, P.buyer1, {
            makerId: C.makers.a,
            listingVersionId: C.versions.brownies,
            expectedTotalMinor: 2120,
          });
          assert.equal(res.status, 201);
          const id = (row.order = res.body.orders[0].sellerOrderId);
          const read = async (cancel = false) => {
            await assertRunIdentity(pool, run);
            const child = fork(new URL(import.meta.url), [], {
              execArgv: ['--import', 'tsx'],
              env: {
                SystemRoot: process.env.SystemRoot,
                PATH: process.env.PATH,
                TEMP: process.env.TEMP,
                TMP: process.env.TMP,
              },
              stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
              timeout: 60000,
            });
            let result: any;
            child.on('message', (x) => (result = x));
            const done = once(child, 'exit');
            child.send({
              port: Number(new URL(run.url).port),
              runId: run.runId,
              ownerToken: run.ownerToken,
              id,
              iso: sb.clock.now().toISOString(),
              cancel,
            });
            const [code] = await done;
            assert.equal(code, 0);
            assert(result);
            row.reads.push(result);
            assert.equal(result.otherBuyer, 404);
            return result;
          };
          sb.clock.advance(300000);
          await drain(sb);
          const start = await accept(sb, P.makerA, id);
          assert.equal(start.status, 202);
          if (['prepared', 'sent'].includes(mode)) {
            const a = await withTx(pool, (tx) =>
              prepareAttempt(
                tx,
                {
                  orderId: id,
                  operationId: start.body.operationId,
                  attemptNo: 1,
                  predecessorId: null,
                  now: sb.clock.now(),
                },
                sb.deps,
              ),
            );
            assert(a);
            if (mode === 'sent') {
              assert(await withTx(pool, (tx) => claimDispatch(tx, a.id, sb.clock.now())));
              row.object = (await sb.fake.createCharge(chargeRequestFor(a))).objectId;
            }
          }
          const timed = mode === 'retry' || mode === 'auth';
          if (timed) {
            sb.fake.scriptCharges(mode === 'retry' ? 'fail' : 'requires_action');
            await drain(sb);
          }
          const pre = await read();
          assert.equal(pre.buyer, 'accepted');
          if (timed) {
            assert(pre.actions.includes(mode === 'retry' ? 'retry_payment' : 'complete_payment_action'));
            sb.clock.advance(300000);
            const late = await read();
            assert(!late.actions.includes('retry_payment') && !late.actions.includes('complete_payment_action'));
          } else {
            const r = await read(true);
            assert([200, 202].includes(r.http));
          }
          await drain(sb);
          if (mode === 'sent') {
            for (let i = 0; i < 2; i++) {
              await deliverEvent(sb, 'charge.updated', row.object, 'evt_repeat_' + id);
              await drain(sb);
            }
          }
          const post = await read();
          row.attempts = (await pool.query('SELECT id,status,provider_object_id FROM payment_attempts')).rows;
          row.charges = sb.fake.chargeCount();
          row.refundCalls = sb.fake.calls.createRefund.length;
          row.stock = (
            await pool.query('SELECT on_hand,held FROM stock_items WHERE listing_id=$1', [C.listings.brownies])
          ).rows[0];
          assert.equal(post.buyer, 'canceled');
          assert.equal(post.maker, 'canceled');
          assert.deepEqual(post.actions, []);
          assert.equal(row.charges, mode === 'sent' || timed ? 1 : 0);
          assert.equal(row.refundCalls, mode === 'sent' ? 1 : 0);
          assert.deepEqual(post.refunds, mode === 'sent' ? [[2120, 'settled']] : []);
          assert.equal(row.stock.held, 0);
        } finally {
          await sb.app.close();
        }
      });
      row.status = 'PASS';
    } catch (e: any) {
      row.error = [
        e.name,
        e.code,
        e.stack
          ?.split('\n')
          .find((s: string) => s.includes('restart.mts:'))
          ?.split('restart.mts:')
          .pop(),
      ];
      process.exitCode = 1;
    }
    writeFileSync(new URL(mode + '.json', dir), JSON.stringify(row, null, 2) + '\n');
    console.log(mode, row.status, row.error);
    if (row.status !== 'PASS' && !row.reads.length) break;
  }
}
