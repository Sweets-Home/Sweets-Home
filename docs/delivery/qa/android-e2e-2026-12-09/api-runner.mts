/** Existing sandbox only. No env/key files, SQL, clock changes, drain, seed or cleanup.
 * node --import tsx docs/delivery/qa/android-e2e-2026-12-09/api-runner.mts stage|finish|audit
 * Reuses only the synthetic Buyer Two method selected in this QA's web UI.
 * Authentication is transient, never serialized or logged. Results are allowlisted.
 */
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';
import {createApiClient} from '../../../../packages/contracts/src/client.ts';
import {basketDigest} from '../../../../packages/domain/src/fingerprint.ts';
const path=fileURLToPath(new URL('./api-results.json',import.meta.url));
const api='http://127.0.0.1:3000', market='00000000-0000-4000-8000-000000000101';
const method='pm_1UkxCVRkQmk3osGZZx0rwI7H';
const guest=createApiClient({baseUrl:api,getToken:()=>null});
assert.equal((await guest.health()).environment,'sandbox');
async function as(suffix:string){const session=await guest.signIn('00000000-0000-4000-8000-'+suffix.padStart(12,'0')); return createApiClient({baseUrl:api,getToken:()=>session.token});}
const buyer=await as('22'),other=await as('21'),makerA=await as('11'),makerB=await as('12');
const mode=process.argv[2];
if(mode==='stage'&&existsSync(path))throw new Error('Existing evidence retained. Use audit or a separate admitted run directory.');
let report:any= mode==='stage'?{startedAt:new Date().toISOString(),sourceRevision:'418124b3e8422f0185e86dc2982c734a3bf14512',build:await guest.health(),surface:'API supplemental; never native or browser E2E',results:[],orders:{}}:JSON.parse(await readFile(path,'utf8'));
async function save(){await writeFile(path,JSON.stringify(report,null,2)+'\n');}
function view(o:any){return {id:o.id,status:o.status,paymentStatus:o.paymentStatus,version:o.version,totalMinor:o.totals.totalMinor,method:o.method,deadlines:o.deadlines,bufferEndsAt:o.deadlines.bufferEndsAt,serverNow:o.serverNow,attempts:o.payment.attempts,refunds:o.payment.refunds};}
async function check(name:string,fn:()=>Promise<any>){try{let detail=await fn(); report.results.push({name,status:'PASS',at:new Date().toISOString(),detail});console.log('PASS '+name);}catch(e:any){report.results.push({name,status:'FAIL',at:new Date().toISOString(),code:e.code??e.name});console.log('FAIL '+name+' '+(e.code??e.name));} await save();}
async function stock(){return (await guest.discovery(market)).listings.map(l=>({listingId:l.listingId,available:l.available,methods:l.methods}));}
async function place(titles:string[],duplicate=false,card=method,repeatOf?:string){
 const listings=(await guest.discovery(market)).listings;
 const sellers=titles.map(title=>{const l=listings.find(l=>l.title===title);assert.ok(l&&l.available>0); return {makerId:l.maker.id,lines:[{listingVersionId:l.versionId,quantity:1}]};});
 const preview=await buyer.preview({marketId:market,sellers}); assert.equal(preview.unavailable.length,0);
 const body={marketId:market,clientIntentId:randomUUID(),paymentMethodRef:card,basketDigest:basketDigest(sellers),offers:preview.offers.map(o=>({offerId:o.offerId,digest:o.digest})),...(repeatOf?{repeatOf}:{})};
 const receipts=duplicate?await Promise.all([buyer.checkout(body),buyer.checkout(body)]):[await buyer.checkout(body)];
 let result=receipts[0];
 for(let i=0;result.status==='processing'&&i<10;i++){await new Promise(r=>setTimeout(r,500));result=await buyer.intent(body.clientIntentId);}
 assert.equal(result.orders.length,titles.length);
 if(duplicate){let same=await buyer.intent(receipts[1].clientIntentId);assert.deepEqual(same.orders.map(o=>o.sellerOrderId).sort(),result.orders.map(o=>o.sellerOrderId).sort());}
 return result;
}
async function waitOrder(id:string,done:(o:any)=>boolean,seconds=45){let o;for(let i=0;i<seconds;i++){o=await buyer.order(id);if(done(o))return o;await new Promise(r=>setTimeout(r,1000));} throw Object.assign(new Error('Expected state not observed'),{code:'state_timeout_'+o?.status+'_'+o?.paymentStatus});}
try{
if(mode==='final-audit'){
 const founder=await as('1');const uniqueIds=new Set<string>();for(const r of Object.values(report.orders) as any[])for(const o of r.orders??[])uniqueIds.add(o.sellerOrderId);for(const o of report.nativeAfter??[])uniqueIds.add(o.id);
 report.finalAudit={at:new Date().toISOString(),orders:[],money:[],stock:await stock(),expectedStock:[],preservedOriginalIds:[]};
 const consumed=new Map<string,number>();
 for(const id of uniqueIds){let o;try{o=await buyer.order(id);}catch{o=await other.order(id);}report.finalAudit.orders.push({...view(o),cancelReason:o.cancelReason,items:o.items.map(i=>({listingId:i.listingId,quantity:i.quantity}))});
 if(['held','maker_pending','accepted','confirmed','completed'].includes(o.status))for(const line of o.items)consumed.set(line.listingId,(consumed.get(line.listingId)??0)+line.quantity);
 const m=await founder.ops.moneyTrail(id);report.finalAudit.money.push({orderId:id,charges:m.charges.map(c=>({providerObjectId:c.providerObjectId,amountMinor:c.amountMinor,status:c.status})),refunds:m.refunds.map(r=>({providerRefundId:r.providerRefundId,amountMinor:r.amountMinor,status:r.status})),makerPayable:m.makerPayable,adjustments:m.adjustments});}
 for(const l of report.baselineStock){const expected=l.available-(consumed.get(l.listingId)??0);const actual=report.finalAudit.stock.find((s:any)=>s.listingId===l.listingId)?.available;report.finalAudit.expectedStock.push({listingId:l.listingId,baselineAvailable:l.available,scopedReservedOrConsumed:consumed.get(l.listingId)??0,expected,actual,passed:expected===actual&&actual>=0});}
 for(const id of report.preexistingBuyerOrderIds){await buyer.order(id);report.finalAudit.preservedOriginalIds.push(id);}for(const id of report.nativeBefore?.ids??[]){await other.order(id);report.finalAudit.preservedOriginalIds.push(id);}
 report.finalAudit.stockPassed=report.finalAudit.expectedStock.every((s:any)=>s.passed);await save();console.log(JSON.stringify({stockPassed:report.finalAudit.stockPassed,stock:report.finalAudit.expectedStock,orders:report.finalAudit.orders.length,preserved:report.finalAudit.preservedOriginalIds.length}));
}else if(mode==='native-two-before'){
 report.nativeTwoBefore={at:new Date().toISOString(),ids:(await buyer.orders()).orders.map(o=>o.id),stock:await stock()};await save();
}else if(mode==='native-two-after'){
 const receipts=(await buyer.intents()).intents.filter(r=>r.createdAt>=report.nativeTwoBefore.at&&r.orders.length===2);
 assert.equal(receipts.length,1,'Exactly one new two-maker phone purchase is required');report.orders.nativeTwoMaker=receipts[0];const newOrders=(await buyer.orders()).orders.filter(o=>!report.nativeTwoBefore.ids.includes(o.id));assert.equal(newOrders.length,2);report.nativeTwoSubmission={orderIds:newOrders.map(o=>o.id),receipt:receipts[0]};await save();console.log(JSON.stringify(receipts[0]));
}else if(mode==='stage-native-fail-replacement'){
 assert.ok(!report.orders.nativeScaFailReplacement,'Replacement already staged');
 report.results.push({name:'nativeScaFail initial UI execution',status:'BLOCKED',detail:'Fresh UIAutomator idle acquisition failed; challenge was not reached before original deadline. Existing order preserved and naturally expired. Not a successful bank failure test.'});
 const r=await place(['Ghorayeba box'],false,'pm_1UkxKXRkQmk3osGZBegJIH7v',report.orders.nativeScaSuccess.clientIntentId);report.orders.nativeScaFailReplacement=r;await save();console.log(JSON.stringify(r.orders));
 const canceledId=report.orders.nativeScaCancel.orders[0].sellerOrderId;let o=await buyer.order(canceledId);report.nativeCancelBeforeClose=view(o);assert.equal(o.paymentStatus,'definite_failure');assert.equal(o.payment.attempts.length,1);if(o.status==='accepted')await buyer.cancel(canceledId,o.version);await save();
}else if(mode==='accept-native-fail-replacement'){
 await check('nativeScaFailReplacement ready for native UI',async()=>{const id=report.orders.nativeScaFailReplacement.orders[0].sellerOrderId;let o=await buyer.order(id);if(o.status==='held')o=await waitOrder(id,o=>o.status==='maker_pending',360);assert.equal(o.status,'maker_pending');await makerB.accept(id,o.version);o=await waitOrder(id,o=>o.paymentStatus==='action_required');return view(o);});
}else if(mode==='stage-native'){
 assert.ok(!report.orders.nativeScaSuccess,'Native staging already exists; resume rather than create duplicates');
 for(let i=0;i<30;i++){if((await stock()).find(l=>l.listingId.endsWith('603'))?.available===3)break;await new Promise(r=>setTimeout(r,1000));}
 let previous=report.orders.scaSuccess.clientIntentId;
 for(const name of ['nativeScaCancel','nativeScaFail','nativeScaSuccess'])await check('stage '+name,async()=>{const r=await place(['Ghorayeba box'],false,'pm_1UkxKXRkQmk3osGZBegJIH7v',previous);assert.notEqual(r.clientIntentId,previous);report.orders[name]=r;previous=r.clientIntentId;return r;});
 await check('stage native declined-card retry',async()=>{const r=await place(['Date maamoul box'],false,'pm_1UkxJ0RkQmk3osGZ4A7RbUrl',report.orders.decline.clientIntentId);assert.notEqual(r.clientIntentId,report.orders.decline.clientIntentId);report.orders.nativeRetry=r;return r;});
 await check('stage native maker decline',async()=>{const r=await place(['Date maamoul box'],false,method,report.orders.nativeRetry.clientIntentId);assert.notEqual(r.clientIntentId,report.orders.nativeRetry.clientIntentId);report.orders.nativeDecline=r;return r;});
}else if(mode==='accept-native'){
 for(const name of ['nativeScaCancel','nativeScaFail','nativeScaSuccess','nativeRetry'])await check(name+' ready for native UI',async()=>{const id=report.orders[name].orders[0].sellerOrderId;let o=await buyer.order(id);if(o.status==='held')o=await waitOrder(id,o=>o.status==='maker_pending',360);assert.equal(o.status,'maker_pending');await (name==='nativeRetry'?makerA:makerB).accept(id,o.version);o=await waitOrder(id,o=>o.paymentStatus===(name==='nativeRetry'?'definite_failure':'action_required'));return view(o);});
}else if(mode==='verify-native'){
 for(const [name,expected] of [['nativeScaCancel','definite_failure'],['nativeScaFailReplacement','definite_failure'],['nativeScaSuccess','succeeded']])await check(name+' native SDK same original PaymentIntent',async()=>{const id=report.orders[name].orders[0].sellerOrderId;const o=await buyer.order(id);const original=report.results.find((r:any)=>r.name===name+' ready for native UI').detail;assert.equal(o.paymentStatus,expected);assert.equal(o.payment.attempts.length,1);assert.equal(o.payment.attempts[0].providerRef,original.attempts[0].providerRef);return {before:original,after:view(o),deadlinePreserved:expected==='succeeded'?null:o.deadlines.retryDeadlineAt===original.deadlines.retryDeadlineAt};});
 await check('native retry: one failed attempt and one capture',async()=>{const o=await buyer.order(report.orders.nativeRetry.orders[0].sellerOrderId);assert.equal(o.status,'confirmed');assert.equal(o.payment.attempts.length,2);assert.equal(o.payment.attempts.filter((a:any)=>a.status==='succeeded').length,1);return view(o);});
 await check('native maker decline: zero payment attempts',async()=>{const o=await buyer.order(report.orders.nativeDecline.orders[0].sellerOrderId);assert.equal(o.status,'declined');assert.equal(o.payment.attempts.length,0);return view(o);});
 await check('native maker cancellation: one settled full refund',async()=>{const o=await buyer.order(report.orders.scaSuccess.orders[0].sellerOrderId);assert.equal(o.status,'canceled');assert.equal(o.payment.refunds.length,1);assert.equal(o.payment.refunds[0].status,'settled');assert.equal(o.payment.refunds[0].amountMinor,o.totals.totalMinor);return view(o);});
}else if(mode==='verify-ui-payments'){
 for(const [name,expected] of [['scaCancel','definite_failure'],['scaFail','definite_failure'],['scaSuccess','succeeded']])await check(name+' same original PaymentIntent after web UI',async()=>{const id=report.orders[name].orders[0].sellerOrderId;const o=await buyer.order(id);const original=report.results.find((r:any)=>r.name===name+' awaits real bank authentication').detail;assert.equal(o.paymentStatus,expected);assert.equal(o.payment.attempts.length,1);assert.equal(o.payment.attempts[0].providerRef,original.attempts[0].providerRef);return view(o);});
 await check('web declined-card retry: one failure and one capture on same order',async()=>{const id=report.orders.retry.orders[0].sellerOrderId;const o=await buyer.order(id);assert.equal(o.status,'confirmed');assert.equal(o.payment.attempts.length,2);assert.equal(o.payment.attempts.filter((p:any)=>p.status==='succeeded').length,1);return view(o);});
 const founder=await as('1'); report.moneyReferences=[];
 for(const name of ['refund','retry','scaCancel','scaFail','scaSuccess']){const id=report.orders[name].orders[0].sellerOrderId;const m=await founder.ops.moneyTrail(id);report.moneyReferences.push({case:name,orderId:id,charges:m.charges.map(c=>({providerObjectId:c.providerObjectId,amountMinor:c.amountMinor,status:c.status})),refunds:m.refunds.map(r=>({providerRefundId:r.providerRefundId,amountMinor:r.amountMinor,status:r.status}))});}await save();
}else if(mode==='stage-sca'){
 let previous=report.orders.refund.clientIntentId;
 for(const name of ['scaCancel','scaFail','scaSuccess']){await check('stage '+name,async()=>{const r=await place(['Ghorayeba box'],false,'pm_1UkxKXRkQmk3osGZBegJIH7v',previous);assert.notEqual(r.clientIntentId,previous);report.orders[name]=r;previous=r.clientIntentId;return r;});}
 report.orders.retry=await buyer.intent('c4571889-50fb-8f1b-b5ff-2617ecf2fba7');await save();
}else if(mode==='accept-retry'){
 await check('declined card produces definite failure before retry',async()=>{const id=report.orders.retry.orders[0].sellerOrderId;let o=await buyer.order(id);if(o.status==='held')o=await waitOrder(id,o=>o.status==='maker_pending',360);if(o.status==='maker_pending')await makerA.accept(id,o.version);o=await waitOrder(id,o=>o.paymentStatus==='definite_failure');assert.equal(o.payment.attempts.length,1);return view(o);});
}else if(mode==='retry-success'){
 await check('retry on same order: one failed and one successful attempt',async()=>{const id=report.orders.retry.orders[0].sellerOrderId;await buyer.retryPayment(id,method);const o=await waitOrder(id,o=>o.status==='confirmed');assert.equal(o.payment.attempts.length,2);assert.equal(o.payment.attempts.filter((a:any)=>a.status==='succeeded').length,1);return view(o);});
}else if(mode==='accept-sca'){
 for(const name of ['scaCancel','scaFail','scaSuccess'])await check(name+' awaits real bank authentication',async()=>{const id=report.orders[name].orders[0].sellerOrderId;let o=await makerB.order(id);assert.equal(o.status,'maker_pending');await makerB.accept(id,o.version);o=await waitOrder(id,o=>o.paymentStatus==='action_required');return view(o);});
}else if(mode==='native-before'){
 report.nativeBefore={ids:(await other.orders()).orders.map(o=>o.id),stock:await stock()};await save();
}else if(mode==='native-after'){
 const orders=(await other.orders()).orders.filter(o=>!report.nativeBefore.ids.includes(o.id)); report.nativeAfter=orders.map(view);await save();console.log(JSON.stringify(report.nativeAfter));
}else if(mode==='stage'){
 report.baselineStock=await stock(); report.preexistingBuyerOrderIds=(await buyer.orders()).orders.map(o=>o.id);await save();
 await check('web-created cancellation: no attempts or refunds',async()=>{const o=await buyer.order('c4ebd591-d3b2-40b9-945d-c30337692dea');assert.equal(o.status,'canceled');assert.equal(o.payment.attempts.length,0);assert.equal(o.payment.refunds.length,0);return view(o);});
 await check('two-maker checkout plus concurrent duplicate submission',async()=>{const r=await place(['Date maamoul box','Ghorayeba box'],true);report.orders.twoMaker=r;return r;});
 await check('stage full maker-cancellation refund',async()=>{const r=await place(['Ghorayeba box']);report.orders.refund=r;return r;});
 await check('stage maker decline',async()=>{const r=await place(['Date maamoul box']);report.orders.decline=r;return r;});
 report.afterHoldsStock=await stock();await save();
 await check('account isolation of new order and purchase',async()=>{const r=report.orders.twoMaker; const id=r.orders[0].sellerOrderId;const denials=[];for(const action of [()=>other.order(id),()=>other.intent(r.clientIntentId),()=>makerB.order(id)]){let denied=false;try{await action();}catch(e:any){assert.ok([403,404].includes(e.status));denied=true;denials.push({status:e.status,code:e.code});}assert.ok(denied);}return {id,denials};});
}else if(mode==='finish'){
 report.results.push({name:'standalone decline fixture',status:'BLOCKED',detail:'Server coalesced the identical basket with the earlier canceled purchase. No standalone new order was created. Maker decline is exercised on the two-maker B order below.'});await save();
 await check('two-maker outcome: A accepted charged; B declined uncharged',async()=>{const rows=report.orders.twoMaker.orders;const a=rows.find((o:any)=>o.makerId.endsWith('501')).sellerOrderId,b=rows.find((o:any)=>o.makerId.endsWith('502')).sellerOrderId;await makerB.decline(b,(await makerB.order(b)).version,'QA synthetic unavailable');await makerA.accept(a,(await makerA.order(a)).version);const accepted=await waitOrder(a,o=>o.status==='confirmed');const declined=await buyer.order(b);assert.equal(declined.status,'declined');assert.equal(declined.payment.attempts.length,0);assert.equal(accepted.payment.attempts.filter((p:any)=>p.status==='succeeded').length,1);return {accepted:view(accepted),declined:view(declined)};});
 await check('full maker-cancellation: exactly one settled full refund',async()=>{const id=report.orders.refund.orders[0].sellerOrderId;let o=await buyer.order(id);if(o.status==='maker_pending')await makerB.accept(id,(await makerB.order(id)).version);o=await waitOrder(id,o=>o.status==='confirmed');await makerB.makerCancel(id,o.version,'QA synthetic damaged packaging','return_to_stock');o=await waitOrder(id,o=>o.status==='canceled'&&o.payment.refunds.some((r:any)=>r.status==='settled'));assert.equal(o.payment.refunds.length,1);assert.equal(o.payment.refunds[0].amountMinor,o.totals.totalMinor);return view(o);});
 report.finalStock=await stock();await save();
}else if(mode==='audit'){
 report.observedOrders=[];for(const r of Object.values(report.orders) as any[])for(const row of r.orders??[])report.observedOrders.push(view(await buyer.order(row.sellerOrderId)));
 report.currentStock=await stock();
 for(const id of report.preexistingBuyerOrderIds)await buyer.order(id);
 for(const id of report.nativeBefore?.ids??[])await other.order(id);
 report.preexistingBuyerOrdersStillPresent=true;
 report.lastAuditAt=new Date().toISOString();await save();console.log(JSON.stringify({orders:report.observedOrders,stock:report.currentStock}));
}else throw new Error('Use stage, finish, audit');
}finally{await save();}
