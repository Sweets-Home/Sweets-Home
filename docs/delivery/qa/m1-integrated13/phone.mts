import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld, CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import {
  api,
  createSandbox,
  drain,
  setupPayment,
  accept,
  checkoutOne,
  getOrderAs,
} from '../../../../apps/api/src/sandbox/driver';
import { loadActor } from '../../../../apps/api/src/modules/identity/actor';
import { reviseListing, publishListing } from '../../../../apps/api/src/modules/catalog/listings';
import { setTimeout as wait } from 'node:timers/promises';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const label = process.argv[2];
assert(/^[a-z0-9-]+$/.test(label) && label);
const dir = new URL('./' + label + '/', import.meta.url);
mkdirSync(dir);
process.env.BUILD_ID = 'integrated-' + source.slice(0, 8);
await withOwnedSandboxDatabase(async (pool, config, owner) => {
  await withTx(pool, seedWorld);
  const sb = await createSandbox({ pool, config }),
    P = S.people;
  const log: any = { source, db: owner.dbName, steps: [], submitted: [] };
  const query = async (sql: string) => (await pool.query(sql)).rows;
  const orders = () => query('SELECT id,session_id,maker_id,status FROM seller_orders ORDER BY id');
  try {
    sb.app.addHook('preHandler', async (req) => {
      if (req.method === 'POST' && req.url === '/v1/checkouts')
        log.submitted.push({ intent: (req.body as any).clientIntentId, at: new Date() });
    });
    if (label.startsWith('after')) {
      // Drop only the first successful checkout reply, then let the existing session expire.
      let lost = false;
      sb.app.addHook('onSend', async (req, reply, payload) => {
        if (!lost && req.method === 'POST' && req.url === '/v1/checkouts' && reply.statusCode === 201) {
          lost = true;
          log.lost = { status: reply.statusCode, clock: sb.clock.now(), orders: await orders() };
          sb.clock.advance(2000);
          reply.hijack();
          reply.raw.destroy();
        }
        return payload;
      });
    }
    await setupPayment(sb, P.buyer1);
    if (label.startsWith('fresh') || label.startsWith('after')) {
      const extra = await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
        quantity: 1,
        reason: 'Synthetic fresh check',
      });
      assert.equal(extra.body.onHand, 2);
    }
    await sb.app.listen({ host: '127.0.0.1', port: 33831 });
    let command = 'ready';
    for (let seq = 1; ; seq++) {
      const row: any = { seq, command, at: new Date() };
      try {
        if (command === 'sold') {
          const r = await checkoutOne(sb, P.buyer1, {
            makerId: C.makers.a,
            listingVersionId: C.versions.brownies,
            expectedTotalMinor: 2120,
          });
          assert.equal(r.status, 201);
        }
        if (command === 'fee') {
          sb.clock.advance(300000);
          await drain(sb);
          const [o] = await orders();
          assert.equal((await accept(sb, P.makerA, o.id)).status, 202);
          await drain(sb);
          const v = await getOrderAs(sb, P.makerA, o.id);
          assert.equal(
            (
              await api(sb, P.makerA, 'POST', '/v1/orders/' + o.id + '/maker-cancel', {
                expectedVersion: v.body.version,
                reason: 'QA cancellation',
                disposition: 'return_to_stock',
              })
            ).status,
            200,
          );
          await drain(sb);
          await drain(sb);
          row.refunds = await query('SELECT id,status,provider_object_id FROM refunds');
          row.adjustments = await query('SELECT amount_minor,reason FROM maker_adjustments');
        }
        if (command === 'town') {
          assert.equal(
            (await api(sb, P.makerA, 'PUT', '/v1/makers/me', { locality: 'Nottingham, MD' })).status,
            200,
          );
        }
        if (command === 'cross') {
          await withTx(pool, async (tx) => {
            const now = sb.clock.now(),
              actor = await loadActor(tx, P.makerA, now);
            await reviseListing(tx, actor, C.listings.brownies, { crossContact: ['sesame', 'hazelnut'] }, now);
            await publishListing(tx, actor, C.listings.brownies, now);
          });
        }
        if (command === 'new') sb.clock.advance(1860000);
        if (command === 'pause' || command === 'resume') {
          const reply = await api(sb, P.founderB, 'POST', '/v1/ops/markets/' + S.markets.pilot + '/' + command, {
            reason: 'Synthetic schedule',
          });
          row.response = reply.status;
          assert.equal(reply.status, 200);
        }
        if (command === 'near') sb.clock.advance(28799000);
        if (command === 'expire-session') sb.clock.advance(2000);
        if (command === 'release') sb.clock.advance(300000);
        if (command === 'confirm') {
          const o = (await orders()).find((x) => x.status === 'maker_pending');
          assert(o);
          assert.equal((await accept(sb, P.makerA, o.id)).status, 202);
        }
        await drain(sb);
      } catch (e: any) {
        row.blocked = e.name;
        row.line = e.stack
          ?.split('\n')
          .find((s: string) => s.includes('phone.mts:'))
          ?.split('phone.mts:')
          .pop();
      }
      row.clock = sb.clock.now();
      row.orders = await orders();
      row.posts = log.submitted.length;
      row.intentStatus = await Promise.all(
        log.submitted.map(
          async (s: any) => (await api(sb, P.buyer1, 'GET', '/v1/checkout-intents/' + s.intent)).status,
        ),
      );
      row.attempts = await query(
        'SELECT seller_order_id,id,status,amount_minor,provider_object_id FROM payment_attempts ORDER BY id',
      );
      row.stock = await query('SELECT listing_id,on_hand,held FROM stock_items ORDER BY listing_id');
      row.otherBuyer = await Promise.all(
        row.orders.map(async (o: any) => (await getOrderAs(sb, P.buyer2, o.id)).status),
      );
      log.steps.push(row);
      writeFileSync(new URL('readback.json', dir), JSON.stringify(log, null, 2) + '\n');
      console.log(seq, command, row.blocked ?? 'ready');
      const path = new URL('step-' + seq + '.txt', dir);
      while (!existsSync(path)) await wait(250);
      command = readFileSync(path, 'utf8').trim();
      if (command === 'stop') break;
    }
  } finally {
    await sb.app.close();
  }
});
