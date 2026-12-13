import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { withTx } from '../../../../apps/api/src/db/pool';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import {
  api,
  createSandbox,
  drain,
  setupPayment,
  accept,
  getOrderAs,
  checkoutOne,
  deliverEvent,
} from '../../../../apps/api/src/sandbox/driver';
import { basketDigest } from '@sah/domain';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
const [label, ...modes] = process.argv.slice(2);
assert(label && modes.length && [label, ...modes].every((x) => /^[a-z0-9-]+$/.test(x)));
const directory = new URL('./' + label + '/', import.meta.url);
mkdirSync(directory);
let seq = 0;
for (const mode of modes) {
  const record: any = { source, mode, history: [] };
  process.env.BUILD_ID = 'native13-' + source.slice(0, 8) + '-' + mode;
  await withOwnedSandboxDatabase(async (pool, config, owner) => {
    record.db = owner.dbName;
    await withTx(pool, seedWorld);
    const sb = await createSandbox({ pool, config }),
      P = S.people;
    try {
      const method = await setupPayment(sb, P.buyer1);
      const del = ['deliver', 'before', 'after'].includes(mode);
      let result;
      if (del) {
        const settings = {
          enabled: true,
          listingIds: [C.listings.brownies],
          postalCodes: ['21236'],
          feeMinor: 450,
          etaMinutes: 45,
        };
        assert.equal((await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', settings)).status, 200);
        const preview = (postalCode: string) =>
          api(sb, P.buyer1, 'POST', '/v1/checkout/preview', {
            marketId: S.markets.pilot,
            sellers: [
              {
                makerId: C.makers.a,
                fulfillment: {
                  method: 'delivery',
                  address: { line1: '1 Synthetic Street', city: 'Nottingham', region: 'MD', postalCode },
                },
                lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }],
              },
            ],
          });
        record.outside = (await preview('21128')).body.unavailable[0].code;
        assert.equal(record.outside, 'delivery_unavailable');
        const o = (await preview('21236')).body.offers[0];
        record.fee = o.deliveryMinor;
        assert.equal(record.fee, 450);
        assert.equal(o.totalMinor, 2570);
        result = await api(sb, P.buyer1, 'POST', '/v1/checkouts', {
          marketId: S.markets.pilot,
          clientIntentId: randomUUID(),
          paymentMethodRef: method,
          basketDigest: basketDigest([o]),
          offers: [{ offerId: o.offerId, digest: o.digest }],
        });
      } else
        result = await checkoutOne(sb, P.buyer1, {
          makerId: C.makers.a,
          listingVersionId: C.versions.brownies,
          expectedTotalMinor: 2120,
        });
      assert.equal(result.status, 201);
      const id = (record.order = result.body.orders[0].sellerOrderId);
      record.intent = result.body.clientIntentId;
      const get = async () => (await getOrderAs(sb, P.buyer1, id)).body;
      const post = (who: string, op: string, body = {}) =>
        api(sb, who, 'POST', '/v1/orders/' + id + '/' + op, body);
      if (mode === 'bank') sb.fake.scriptCharges('requires_action');
      if (mode === 'unknown') sb.fake.scriptCharges('lost_response');
      if (mode === 'retry') sb.fake.scriptCharges('fail', 'succeed');
      sb.clock.advance(mode === 'window' ? 299000 : 300000);
      await drain(sb);
      if (mode !== 'window') {
        assert.equal((await accept(sb, P.makerA, id)).status, 202);
        await drain(sb);
      }
      if (mode === 'after')
        assert.equal(
          (await post(P.makerA, 'start-delivery', { expectedVersion: (await get()).version })).status,
          200,
        );
      await sb.app.listen({ host: '127.0.0.1', port: 33817 });
      let command = 'start';
      while (true) {
        const view = await get();
        const entry = {
          seq: ++seq,
          command,
          at: new Date(),
          time: sb.clock.now(),
          status: view.status,
          dispatched: view.dispatchedAt,
          actions: view.nextActions,
          maker: (await getOrderAs(sb, P.makerA, id)).status,
          otherBuyer: (await getOrderAs(sb, P.buyer2, id)).status,
          attempts: (
            await pool.query(
              'SELECT id,provider_object_id,status,amount_minor FROM payment_attempts WHERE seller_order_id=$1 ORDER BY attempt_no',
              [id],
            )
          ).rows,
          refunds: view.payment?.refunds?.map((r: any) => [r.status, r.amountMinor]),
          stock: (
            await pool.query('SELECT on_hand,held FROM stock_items WHERE listing_id=$1', [C.listings.brownies])
          ).rows[0],
          charges: sb.fake.chargeCount(),
          handoffs: (await pool.query('SELECT method FROM handoffs WHERE seller_order_id=$1', [id])).rows,
        };
        record.history.push(entry);
        writeFileSync(new URL(mode + '.json', directory), JSON.stringify(record, null, 2) + '\n');
        console.log(mode, seq, view.status);
        const path = new URL('step-' + seq + '.txt', directory);
        while (!existsSync(path)) await wait(300);
        command = readFileSync(path, 'utf8').trim();
        if (command === 'stop' || command === 'next') break;
        if (command === 'buyer') await post(P.buyer1, 'handoffs/confirm');
        if (command === 'maker') await post(P.makerA, 'handoffs/confirm');
        if (command === 'release') sb.clock.advance(1000);
        if (command === 'expire') sb.clock.advance(1800000);
        if (command === 'recover') sb.clock.advance(60000);
        if (command === 'unlock') sb.clock.advance(900000);
        if (command === 'succeed' || command === 'fail') {
          const ref = entry.attempts.at(-1).provider_object_id;
          sb.fake.settleCharge(ref, command === 'fail' ? 'failed' : 'succeeded');
          await deliverEvent(sb, 'charge.updated', ref);
        }
        if (command === 'depart') await post(P.makerA, 'start-delivery', { expectedVersion: view.version });
        await drain(sb);
      }
      record.stop = command;
    } finally {
      await sb.app.close();
    }
  });
  if (record.stop === 'stop') break;
}
