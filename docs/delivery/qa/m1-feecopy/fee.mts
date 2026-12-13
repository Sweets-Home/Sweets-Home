import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { withTx } from '../../../../apps/api/src/db/pool';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { api, createSandbox, drain, setupPayment, accept, getOrderAs, checkoutOne } from '../../../../apps/api/src/sandbox/driver';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
const label = process.argv[2];
assert(label && /^[a-z0-9-]+$/.test(label));
const dir = new URL('./' + label + '/', import.meta.url);
mkdirSync(dir);
process.env.BUILD_ID = 'native13-' + source.slice(0,8);
await withOwnedSandboxDatabase(async (pool, config, owner) => {
  const P = S.people;
  await withTx(pool, seedWorld);
  const sb = await createSandbox({ pool, config });
  try {
    await setupPayment(sb, P.buyer1);
    const checkout = await checkoutOne(sb, P.buyer1, {
      makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
    });
    assert.equal(checkout.status, 201);
    const id = checkout.body.orders[0].sellerOrderId;
    sb.clock.advance(300000);
    await drain(sb);
    assert.equal((await accept(sb, P.makerA, id)).status, 202);
    await drain(sb);
    const confirmed = (await getOrderAs(sb, P.makerA, id)).body;
    assert.equal(confirmed.status, 'confirmed');
    const cancel = await api(sb, P.makerA, 'POST', '/v1/orders/' + id + '/maker-cancel', {
      expectedVersion: confirmed.version, reason: 'Synthetic test', disposition: 'return_to_stock',
    });
    assert.equal(cancel.status, 200);
    await drain(sb);
    const adjustments = (await pool.query('SELECT reason,amount_minor FROM maker_adjustments WHERE seller_order_id=$1',[id])).rows;
    assert.deepEqual(adjustments, [{ reason: 'unrecovered_processor_cost', amount_minor: -91 }]);
    const payments = (await pool.query('SELECT id,provider_object_id,status,amount_minor FROM payment_attempts')).rows;
    const refunds = (await pool.query('SELECT id,provider_object_id,status FROM refunds')).rows;
    assert.equal(refunds.length,1);
    assert.equal(refunds[0].status,'settled');
    await sb.app.listen({ host: '127.0.0.1', port: 33821 });
    writeFileSync(new URL('fee.json', dir), JSON.stringify({
      source, db: owner.dbName, id, at: new Date(), payments, refunds, adjustments,
    }, null, 2) + '\n');
    console.log('Ready for Maker A earnings');
    while (!existsSync(new URL('stop.txt', dir))) await wait(500);
  } finally { await sb.app.close(); }
});
