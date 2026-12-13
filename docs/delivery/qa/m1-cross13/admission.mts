import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { loadConfig } from '../../../../apps/api/src/config';
import { createPool, withTx } from '../../../../apps/api/src/db/pool';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { api, checkout, createSandbox, drain, setupPayment } from '../../../../apps/api/src/sandbox/driver';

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
      const path = '/v1/checkout-intents/' + job.intent;
      let http;
      if (job.kind === 'submit') {
        const r = await checkout(sb, P.buyer1, {
          clientIntentId: job.intent,
          sellers: [
            {
              makerId: C.makers.a,
              expectedTotalMinor: 2120,
              lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }],
            },
            {
              makerId: C.makers.b,
              expectedTotalMinor: 1590,
              lines: [{ listingVersionId: C.versions.ghorayeba, quantity: 1 }],
            },
          ],
        });
        http = r.status;
      }
      if (job.kind === 'resume') {
        await Promise.all([drain(sb), drain(sb)]);
      }
      const read = await api(sb, P.buyer1, 'GET', path);
      process.send({
        pid: process.pid,
        kind: job.kind,
        http,
        status: read.body.status,
        lookup: read.status,
        orders: read.body.orders?.map((o: any) => o.sellerOrderId),
        otherBuyer: (await api(sb, P.buyer2, 'GET', path)).status,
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

  const row: any = { source, at: new Date(), intent: randomUUID(), reads: [] };
  await withOwnedSandboxDatabase(async (pool, config, run) => {
    await assertRunIdentity(pool, run);
    row.db = run.dbName;
    await withTx(pool, seedWorld);
    const sb = await createSandbox({ pool, config });
    try {
      await setupPayment(sb, P.buyer1);
      const read = async (kind: string) => {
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
          intent: row.intent,
          iso: sb.clock.now().toISOString(),
          kind,
        });
        const [code] = await done;
        assert.equal(code, 0);
        assert(result);
        row.reads.push(result);
        assert.equal(result.otherBuyer, 404);
        return result;
      };

      const lock = await pool.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT id FROM stock_items WHERE listing_id=$1 FOR UPDATE', [C.listings.ghorayeba]);
        const initial = await read('submit');
        assert.equal(initial.http, 202);
        assert.equal(initial.status, 'processing');
        const fresh = await read('lookup');
        assert.equal(fresh.status, 'processing');
        assert.deepEqual(fresh.orders, initial.orders);
        assert.equal(fresh.orders.length, 1);
      } finally {
        await lock.query('ROLLBACK');
        lock.release();
      }
      sb.clock.advance(29999);
      const early = await read('resume');
      assert.equal(early.status, 'processing');
      assert.equal(early.orders.length, 1);
      sb.clock.advance(1);
      const resume = await read('resume');
      assert.equal(resume.orders.length, 2);
      sb.clock.advance(60000);
      const next = await read('resume');
      assert.deepEqual(next.orders.slice().sort(), resume.orders.slice().sort());
      row.orders = (await pool.query('SELECT id,maker_id,status FROM seller_orders ORDER BY id')).rows;
      row.stock = (await pool.query('SELECT listing_id,on_hand,held FROM stock_items ORDER BY listing_id')).rows;
      assert.equal(row.orders.length, 2);
      assert.equal(new Set(row.orders.map((o: any) => o.maker_id)).size, 2);
      assert.deepEqual(
        row.stock.map((s: any) => s.held),
        [1, 0, 1],
      );
      row.attempts = (await pool.query('SELECT count(*) AS n FROM payment_attempts')).rows[0].n;
      assert.equal(row.attempts, 0);
      row.status = 'PASS';
    } finally {
      await sb.app.close();
      writeFileSync(new URL('admission.json', dir), JSON.stringify(row, null, 2) + '\n');
    }
  });
  console.log('admission', row.status);
}
