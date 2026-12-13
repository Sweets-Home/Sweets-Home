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
process.env.BUILD_ID = 'native13-' + source.slice(0, 8);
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
    await setupPayment(sb, P.buyer1);
    const extra = await api(sb, P.makerA, 'POST', '/v1/listings/' + C.listings.brownies + '/stock', {
      quantity: 4,
      reason: 'Fresh isolated paired scenarios',
    });
    assert.equal(extra.body.onHand, 5);
    await sb.app.listen({ host: '127.0.0.1', port: 33821 });
    let command = 'ready';
    for (let seq = 1; ; seq++) {
      const row: any = { seq, command, at: new Date() };
      try {
        if (command === 'make') {
          const r = await checkoutOne(sb, P.buyer1, {
            makerId: C.makers.a,
            listingVersionId: C.versions.brownies,
            expectedTotalMinor: 2120,
          });
          row.created = r.status;
          assert.equal(r.status, 201);
        }
        if (command === 'make' || command === 'release') sb.clock.advance(300000);
        if (command === 'expire') sb.clock.advance(1800000);
        if (command === 'new') sb.clock.advance(1860000);
        if (command === 'price' || command === 'peanut') {
          sb.clock.advance(1000);
          await withTx(pool, async (tx) => {
            const now = sb.clock.now(),
              actor = await loadActor(tx, P.makerA, now);
            await reviseListing(
              tx,
              actor,
              C.listings.brownies,
              command === 'price'
                ? { priceMinor: 2200 }
                : { allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'] },
              now,
            );
            await publishListing(tx, actor, C.listings.brownies, now);
          });
        }
        await drain(sb);
        if (command === 'decline' || command === 'split') {
          const pending = (await orders()).filter((o) => o.status === 'maker_pending');
          assert.equal(pending.length, command === 'split' ? 2 : 1);
          for (const o of pending) {
            const maker = o.maker_id === C.makers.a ? P.makerA : P.makerB;
            if (command === 'split' && maker === P.makerA) row.accept = (await accept(sb, maker, o.id)).status;
            else {
              const v = await getOrderAs(sb, maker, o.id);
              row.decline = (
                await api(sb, maker, 'POST', '/v1/orders/' + o.id + '/decline', {
                  expectedVersion: v.body.version,
                  reason: 'Synthetic schedule conflict',
                })
              ).status;
            }
          }
          await drain(sb);
        }
      } catch (e: any) {
        row.blocked = e.name;
        row.line = e.stack
          ?.split('\n')
          .find((s: string) => s.includes('maker.mts:'))
          ?.split('maker.mts:')
          .pop();
      }
      row.clock = sb.clock.now();
      row.orders = await orders();
      row.posts = log.submitted.length;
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
