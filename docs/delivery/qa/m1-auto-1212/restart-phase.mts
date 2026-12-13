import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {basketDigest} from '@sah/domain';
import {createPool,withTx} from '../../../../apps/api/src/db/pool';
import {loadConfig} from '../../../../apps/api/src/config';
import {loadActor} from '../../../../apps/api/src/modules/identity/actor';
import {registerCheckout} from '../../../../apps/api/src/modules/orders/checkout';
import {createSandbox,api,preview,setupPayment,drain} from '../../../../apps/api/src/sandbox/driver';
import {CATALOG_IDS as C,SANDBOX_IDS as S} from '../../../../apps/api/src/sandbox/seed';
import {assertRunIdentity} from '../../../../apps/api/src/ops/truncate';
const {owner,input}=JSON.parse(readFileSync(0,'utf8'));
assert.equal(new URL(owner.url).hostname,'127.0.0.1');
const pool=createPool(owner.url,12);await assertRunIdentity(pool,owner);
const config=loadConfig({...process.env,DATABASE_URL:owner.url});
const sb=await createSandbox({pool,config});const P=S.people;
const snap=async()=>({orders:(await pool.query('select id,status,maker_id from seller_orders order by maker_id')).rows,
 stock:(await pool.query('select listing_id,on_hand,held from stock_items order by listing_id')).rows,
 attempts:(await pool.query('select count(*)::int n from payment_attempts')).rows[0].n,
 sessions:(await pool.query('select count(*)::int n from checkout_sessions')).rows[0].n});
try{
 if(!input){
  const paymentMethodRef=await setupPayment(sb,P.buyer1);
  const q=await preview(sb,P.buyer1,{sellers:[{makerId:C.makers.a,lines:[{listingVersionId:C.versions.brownies,quantity:1}]},{makerId:C.makers.b,lines:[{listingVersionId:C.versions.ghorayeba,quantity:1}]}]});
  assert.equal(q.body.offers.length,2);
  const body={marketId:S.markets.pilot,clientIntentId:randomUUID(),paymentMethodRef,basketDigest:basketDigest(q.body.offers),offers:q.body.offers.map(({offerId,digest})=>({offerId,digest}))};
  await withTx(pool,async tx=>registerCheckout({tx,actor:await loadActor(tx,P.buyer1,sb.clock.now()),deps:sb.deps,now:sb.clock.now()},body));
  const summary=await snap();assert.equal(summary.sessions,1);assert(!summary.orders.length);assert(summary.stock.every(x=>x.held===0));
  console.log(JSON.stringify({pid:process.pid,summary,body}));
 }else{
  const history=async()=> (await api(sb,P.buyer1,'GET','/v1/checkout-intents')).body.intents;
  const before=await history();assert.equal(before.length,1);assert.equal(before[0].status,'processing');assert.equal(before[0].clientIntentId,input.clientIntentId);assert.equal(before[0].pendingMakers.length,2);
  sb.clock.advance(30000);await drain(sb);
  const done=await history();assert.equal(done[0].status,'complete');assert.equal(done[0].orders.length,2);
  const stable=await snap();assert.deepEqual(stable.stock.map(x=>x.held),[1,0,1]);assert.equal(stable.attempts,0);
  const replay=await api(sb,P.buyer1,'POST','/v1/checkouts',input);
  assert.deepEqual(replay.body.orders,done[0].orders);await drain(sb);assert.deepEqual(await snap(),stable);
  console.log(JSON.stringify({pid:process.pid,intent:input.clientIntentId,initial:before[0].status,pending:before[0].pendingMakers,status:done[0].status,replay:replay.status,stable}));
 }
}finally{await sb.app.close();await pool.end()}
