import {source} from './fixture.mts';
import {withOwnedSandboxDatabase} from '../../../../apps/api/src/sandbox/seed-cli';
import {seedWorld,CATALOG_IDS as C,SANDBOX_IDS as S} from '../../../../apps/api/src/sandbox/seed';
import {withTx} from '../../../../apps/api/src/db/pool';
import {api,createSandbox,drain,setupPayment,accept,getOrderAs} from '../../../../apps/api/src/sandbox/driver';
import {basketDigest} from '@sah/domain';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
assert(/^[a-z0-9-]+$/.test(process.argv[2])&&process.argv[2]);
const report:any={source,surface:'API injection, fake provider, deterministic clock, fresh PostgreSQL 16',at:new Date().toISOString(),cases:[]};
for(const mode of ['handoff','cancel-before','cancel-after','deadline']){
 const row:any={mode,status:'BLOCKED'};report.cases.push(row);
 try{await withOwnedSandboxDatabase(async(pool,config,owner)=>{
  row.db=owner.dbName;await withTx(pool,seedWorld);
  const sb=await createSandbox({pool,config});const P=S.people;
  try{
   row.stage='configure';const settings={enabled:true,listingIds:[C.listings.brownies],postalCodes:['21236'],feeMinor:450,etaMinutes:45};
   assert.equal((await api(sb,P.makerA,'PUT','/v1/maker/fulfillment',settings)).status,200);
   const preview=(postalCode:string)=>api(sb,P.buyer1,'POST','/v1/checkout/preview',{marketId:S.markets.pilot,sellers:[{makerId:C.makers.a,fulfillment:{method:'delivery',address:{line1:'1 Synthetic Street',city:'Nottingham',region:'MD',postalCode}},lines:[{listingVersionId:C.versions.brownies,quantity:1}]}]});
   row.outside=(await preview('21128')).body.unavailable[0].code;assert.equal(row.outside,'delivery_unavailable');
   const paymentMethodRef=await setupPayment(sb,P.buyer1);
   const q=await preview('21236');const o=q.body.offers[0];row.fee=o.deliveryMinor;row.total=o.totalMinor;
   assert.equal(row.fee,450);assert.equal(row.total,2570);
   row.intent=randomUUID();row.stage='place';
   const r=await api(sb,P.buyer1,'POST','/v1/checkouts',{marketId:S.markets.pilot,clientIntentId:row.intent,paymentMethodRef,basketDigest:basketDigest(q.body.offers),offers:[{offerId:o.offerId,digest:o.digest}]});
   assert.equal(r.status,201);row.order=r.body.orders[0].sellerOrderId;
   const get=async(person=P.buyer1 as string)=>getOrderAs(sb,person,row.order);
   const act=(person:string,path:string,data={})=>api(sb,person,'POST','/v1/orders/'+row.order+'/'+path,data);
   row.stage='visibility';sb.clock.advance(299000);await drain(sb);
   row.maker459=(await get(P.makerA)).status;assert.equal(row.maker459,404);
   sb.clock.advance(1000);await drain(sb);row.maker500=(await get(P.makerA)).body.status;assert.equal(row.maker500,'maker_pending');
   if(mode==='deadline'){
    const visible=(await get(P.makerA)).body;
    row.deadline=visible.deadlines.responseDeadlineAt;const delta=Date.parse(row.deadline)-Number(sb.clock.now());assert.equal(delta,1800000);
    sb.clock.advance(delta-1);row.before=(await get(P.makerA)).body.nextActions;assert(row.before.includes('accept'));
    sb.clock.advance(1);row.atDeadline=(await accept(sb,P.makerA,row.order)).status;assert.equal(row.atDeadline,409);await drain(sb);
   }else{
    row.stage='accept';assert.equal((await accept(sb,P.makerA,row.order)).status,202);await drain(sb);
    const confirmed=(await get()).body;assert.equal(confirmed.status,'confirmed');
    row.paid=confirmed.paymentStatus;assert.equal(row.paid,'succeeded');
    const departure=async()=>act(P.makerA,'start-delivery',{expectedVersion:confirmed.version});
    row.stage='delivery';
    if(mode!=='cancel-before'){
     const first=await departure();assert.equal(first.status,200);row.departed=first.body.dispatchedAt;
     sb.clock.advance(1000);assert.equal((await departure()).body.dispatchedAt,row.departed);
    }
    if(mode==='handoff'){
     await act(P.buyer1,'handoffs/confirm');row.oneSide=(await get()).body.status;assert.equal(row.oneSide,'confirmed');
     await act(P.makerA,'handoffs/confirm');await act(P.makerA,'handoffs/confirm');await drain(sb);
    }else{
     const v=(await get()).body.version;
     assert.equal((await act(P.buyer1,'cancel',{expectedVersion:v})).status,200);
     await act(P.buyer1,'cancel',{expectedVersion:v});await drain(sb);
    }
   }
   row.stage='final';const end=(await get()).body;row.final=end.status;
   row.refunds=(await pool.query('select r.id,rr.amount_minor,r.status from refunds r join refund_reservations rr on rr.id=r.reservation_id')).rows;
   row.stock=(await pool.query('select on_hand,held from stock_items where listing_id=$1',[C.listings.brownies])).rows[0];
   row.attempts=(await pool.query('select id,status,amount_minor from payment_attempts')).rows;
   row.payable=(await api(sb,P.makerA,'GET','/v1/maker/statement')).body.totals.ledgerOwedToMakerMinor;
   assert.equal(row.stock.held,0);assert.equal(row.attempts.length,mode==='deadline'?0:1);
   assert.equal(row.refunds.length,mode==='cancel-before'?1:0);
   if(mode==='cancel-before')assert.equal(row.refunds[0].amount_minor,450);
   if(mode!=='deadline'){assert.equal(row.final,mode==='handoff'?'completed':'canceled');assert.equal(row.payable,mode==='cancel-before'?1680:2130)}
   row.status='PASS';
  }finally{await sb.app.close()}
 })}catch(e:any){row.error=e.code??e.name;row.line=e.stack?.split('\n').find((s:string)=>s.includes('delivery.mts:'))?.split('delivery.mts:').pop();process.exitCode=1}
 console.log(JSON.stringify(row));
}
writeFileSync(new URL('./delivery-'+process.argv[2]+'.json',import.meta.url),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
