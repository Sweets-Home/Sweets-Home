import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { postJournal } from '../../src/modules/ledger/journals';
import { bindBatch } from '../../src/modules/ledger/payouts/batch';
import * as store from '../../src/modules/ledger/execution/store';
import { fakeRef } from '../../src/modules/ledger/execution/fake';
import { applyRecovery, reserveOffset } from '../../src/modules/ledger/recovery';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding, previewSubscriptionFunding,
  materializeRenewal, collectRenewalEarnings,
} from '../../src/modules/payments/subscriptions';
import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';
import { recordPayoutSignal, recordPayoutCycle } from '../../src/modules/ledger/payouts';
import { sale } from '../payments/recovery/fixture';
import { prepare } from '../payments/partial-refunds/fixture';
import { api, drain, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';

let sb: Sandbox;
let db: Pool;
let clock: FakeClock;
const account = 'acct_fake_platform';
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const { founderA, founderB, makerA } = SANDBOX_IDS.people;
const makerId = CATALOG_IDS.makers.a;
const marketId = SANDBOX_IDS.markets.pilot;
const scope = {marketId,makerId,currency:'USD'};
const policy = { agreementVersion:'v1', quote:{ taxBps:0, ttlMs:300_000, version:'test' } };
const runDate = '2027-02-01';
const query = async (sql:string, args:unknown[]=[]) => (await db.query(sql,args)).rows;
const collect = (id:string) => withTx(db,tx=>collectRenewalEarnings(tx,id,clock,policy,account));

async function enroll() {
  const offer = { marketId, makerId:null, offerRef:randomUUID(), reason:'synthetic' };
  const until = '2028-01-01T05:00:00Z';
  const terms = {
    opensAt:jan, endsAt:until, qualifiesFrom:jan, qualifiesUntil:until,
    currency:'USD', regularMinor:2999, kind:'paid', introMinor:1999, introMonths:3,
  };
  for (const action of ['draft','approve','publish']) {
    await withTx(db, tx => subscriptionOfferCommand(tx, action==='draft' ? founderA : founderB, clock,
      randomUUID(), { ...offer, action, ...(action==='draft' ? { terms, expectedVersion:0 } : { expectedVersion:1 }) }));
  }
  const quote = await withTx(db, tx => subscriptionQuote(tx, makerA, clock, policy.quote, randomUUID()));
  const receipt = await withTx(db, tx => acceptSubscriptionQuote(tx, makerA, clock, policy, randomUUID(), {
    quote, agreementVersion:policy.agreementVersion, route:'website', accepted:true,
  }));
  const {agreementId} = await enrollSubscription(db,makerA,clock,policy,randomUUID(),{acceptanceId:receipt.id},{
    mode:'fake', charge:async r=>({...r,outcome:'settled',evidenceRef:randomUUID(),decidedAt:r.startedAt}),
  });
  const preview = await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,policy,
    {agreementId,action:'future',route:'earnings'}));
  await withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,policy,randomUUID(),{preview,accepted:true}));
  return agreementId;
}

async function issue(agreementId:string, due=feb) {
  clock.set(due);
  const bill = await withTx(db,tx=>materializeRenewal(tx,agreementId,new Date(due),clock,policy));
  if (bill.status!=='issued') throw Error(bill.status);
  return bill.invoiceId;
}

async function sell(amount:number, other=false) {
  sb.clock.advance(3600_000);
  const { buyer1, makerB } = SANDBOX_IDS.people;
  const personId = other ? makerB : makerA;
  const actor = {personId,grants:[]};
  const listing = other ? CATALOG_IDS.listings.ghorayeba : CATALOG_IDS.listings.brownies;
  const priceMinor = Math.round(amount/0.84);
  const version = await withTx(db,async tx=>{
    await reviseListing(tx,actor,listing,{priceMinor},sb.clock.now());
    const result = await publishListing(tx,actor,listing,sb.clock.now());
    await addStock(tx,actor,{listingId:listing,quantity:1,now:sb.clock.now(),reason:'synthetic stock'});
    return result.versionId;
  });
  const saleScope = {...scope,makerId:other ? CATALOG_IDS.makers.b : makerId};
  const order = await placeConfirmedOrder(sb,buyer1,{makerId:saleScope.makerId,makerPersonId:personId,
    listingVersionId:version,expectedTotalMinor:priceMinor+Math.round(priceMinor*0.06)});
  const {code} = (await api(sb,buyer1,'GET','/v1/orders/'+order+'/handoff-code')).body;
  expect((await api(sb,personId,'POST',`/v1/orders/${order}/handoffs/code`,{code})).status).toBe(200);
  const [row] = await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[order]);
  expect(row.amount_minor).toBe(amount);
  const payableId:string = row.id;
  await withTx(db,tx=>recordPayoutSignal(tx,saleScope,{kind:'available',reference:payableId,
    payableId,observedAt:sb.clock.now(),amountMinor:amount}));
  return {order,payableId};
}

type Item = {order:string; payableId:string; amount:number; ids?:string[]; adjustment?:{id:string;amount:number}};
type Change = 'omit check'|'account'|'no send'|'too early'|'paid net'|'refund reference'|
  'paid actor'|'swapped amount'|'allocation reference'|'wrong journal'|'wrong postings'|'wrong proof'|'wrong kind'|'null kind'|'late return'|'replacement'|'offset order'|'extra command'|'malformed hold';

async function debit() {
  const f=await sale(sb);
  const apply=(e:Parameters<typeof applyRecovery>[2])=>withTx(db,tx=>applyRecovery(tx,f.scope,e,()=>clock.now()));
  await apply({id:'old',actor:founderA,kind:'paid',payableId:f.payableId,payoutMinor:4160,amountMinor:4160,
    payoutRef:'old_group',allocationRef:'old_alloc',paidAt:'2026-12-03T15:00:00Z'});
  await f.settle();
  await apply({id:'debt',actor:founderA,kind:'receivable',refundId:f.refundId});
  const claim={id:'reserve',actor:founderA,refundId:f.refundId,authorizationRef:'terms',amountMinor:840};
  await apply({...claim,kind:'authorized',method:'offset',id:'auth'});
  return {claim,scope:f.scope};
}

async function reserve(items:Item[],debt?:Awaited<ReturnType<typeof debit>>) {
  const batchId=randomUUID();
  const gross=items.reduce((n,i)=>n+i.amount+(i.adjustment?.amount??0),0);
  const offset=debt?.claim.amountMinor??0;
  const total=gross-offset;
  const count=items.length+items.filter(i=>i.adjustment).length;
  await withTx(db,async tx=>{
    if (debt) await reserveOffset(tx,debt.scope,debt.claim,{...scope,batchId,availableMinor:gross},()=>clock.now());
    await tx.query(`INSERT INTO payout_batches
      (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,item_count,offset_minor,net_minor,offset_ref)
      VALUES($1,$2,$3,'USD','weekly1',$4,$5,$5,$5,$6,$7,$8,$9)`,
      [batchId,makerId,marketId,runDate,clock.now(),count,offset,total,debt?.claim.id]);
    let position=0;
    for (const i of items) {
      await tx.query(`INSERT INTO payout_items
        (batch_id,position,payable_id,availability_ref,amount_minor,subscription_allocation_ids)
        VALUES($1,$2,$3,$4,$5,$6::uuid[])`,
        [batchId,++position,i.payableId,i.payableId,i.amount,i.ids??null]);
      if (i.adjustment) await tx.query(`INSERT INTO payout_items(batch_id,position,adjustment_id,amount_minor)
        VALUES($1,$2,$3,$4)`,[batchId,++position,i.adjustment.id,i.adjustment.amount]);
    }
    await bindBatch(tx,batchId);
  });
  return {batchId,items,total,debt,offset};
}

// Construct synthetic immutable observations directly. The live scheduler
// and dispatch path still require Plan 3's remainder integration.
async function settle(tx:Tx,batch:Awaited<ReturnType<typeof reserve>>,change?:Change) {
  const {batchId,items,total,debt,offset}=batch;
  const at=clock.now();
  const attemptId=randomUUID();
  const payoutRef=fakeRef(attemptId);
  const [grant]=(await tx.query("SELECT id FROM role_grants WHERE person_id=$1 AND role='FIN'",[founderA])).rows;
  const cmd={personId:founderA,grantId:grant.id,allocationId:batchId,attemptId,destination:'fake_dest',
    replaces:null,operationKey:'payout.send:'+attemptId};
  const exec={...scope,allocationId:batchId,runAt:at,amountMinor:total,itemsDigest:'a'.repeat(64),
    account,provider:'fake',environment:'test'} as const;
  if (change!=='omit check') {
    await tx.query('INSERT INTO payout_subscription_checks(batch_id,account) VALUES($1,$2)',
      [batchId,change==='account'?'other':account]);
  }
  await store.bind(tx,exec);
  const log=await store.locked(tx,batchId);
  const replaces=change==='late return'||change==='replacement'?randomUUID():null;
  if (replaces) {
    const first={...cmd,attemptId:replaces,destination:'old',operationKey:'payout.send:'+replaces};
    const prior={...store.identity(exec),attemptId:replaces,actor:'fake:test:'+account};
    await store.reserve(tx,first,at);
    await log.append(store.sent(first,exec),at);
    await log.append({...prior,id:'provider:failed',kind:'failed'},at);
    await log.append({...prior,id:'provider:returned',kind:'returned',balanceRef:'returned'},at);
    await log.append({...prior,id:'provider:verified',kind:'destinationVerified',destination:cmd.destination},at);
  }
  await store.reserve(tx,{...cmd,replaces},at);
  if (change==='malformed hold') {
    for (const kind of ['held','released']) await tx.query(`INSERT INTO payout_execution_events
      (allocation_id,event,recorded_at) VALUES($1,$2,$3)`,[batchId,{...store.identity(exec),
        id:'hold:'+kind,actor:'not-finance',kind,holdId:'hold_1',amountMinor:3},at]);
  }
  if (change!=='no send') await log.append(store.sent({...cmd,replaces},exec),at);
  const paidAt=change==='too early'?new Date(+at-1):at;
  const paid={...store.identity(exec),attemptId,kind:'paid' as const,actor:'fake:test:'+account,id:'provider:'+randomUUID()};
  if (change==='paid net'||change==='paid actor'||change==='no send'||change==='refund reference') {
    if (change==='paid net') paid.amountMinor++;
    if (change==='paid actor') paid.actor='fake:test:other';
    if (change==='refund reference') paid.id='refund:'+randomUUID();
    await tx.query(`INSERT INTO payout_execution_events(allocation_id,attempt_id,payout_ref,event,recorded_at)
      VALUES($1,$2,$3,$4,$5)`,[batchId,attemptId,payoutRef,paid,paidAt]);
  } else await log.append(paid,paidAt);
  if (change==='extra command') {
    const next=randomUUID();
    await store.reserve(tx,{...cmd,attemptId:next,replaces:attemptId,operationKey:'payout.send:'+next},at);
  }
  if (change==='late return') await tx.query(`INSERT INTO payout_execution_events
    (allocation_id,attempt_id,payout_ref,event,recorded_at) VALUES($1,$2,$3,$4,$5)`,
    [batchId,attemptId,payoutRef,{...paid,id:'provider:late',kind:'returned',balanceRef:'late'},at]);
  await tx.query(`INSERT INTO payout_settlements(batch_id,attempt_id,payout_ref,paid_event,observed_at)
    SELECT allocation_id,attempt_id,payout_ref,ordinal,recorded_at FROM payout_execution_events
    WHERE attempt_id=$1 AND event->>'kind'='paid'`,[attemptId]);

  let remaining=offset;
  for (const [index,{order,payableId,amount,adjustment}] of items.entries()) {
    const id='settlement:'+payableId;
    const proceeds=change==='swapped amount'?items[1-index].amount:amount+(adjustment?.amount??0);
    const share=change==='offset order'&&!index?0:Math.min(remaining,proceeds);
    remaining-=share;
    await tx.query(`INSERT INTO payout_settlement_lines(batch_id,payable_id,event_id,proceeds_minor,offset_minor)
      VALUES ($1,$2,$3,$4,$5)`,[batchId,payableId,id,proceeds,share]);
    const [charge]=(await tx.query(`SELECT id,provider_object_id FROM payment_attempts
      WHERE seller_order_id=$1 AND status='succeeded'`,[order])).rows;
    const sale={...scope,sellerOrderId:order,paymentAttemptId:charge.id,account,chargeRef:charge.provider_object_id};
    const event={kind:'paid' as const,id,actor:founderA,payableId,paidAt:paidAt.toISOString(),
      allocationRef:(change==='allocation reference'?randomUUID():batchId)+':'+payableId,
      payoutRef,payoutMinor:total,amountMinor:proceeds};
    if (change==='wrong journal'||change==='wrong postings'||change==='wrong proof'||change==='wrong kind'||change==='null kind') {
      await tx.query(`INSERT INTO payout_recovery_groups(payout_ref,maker_id,market_id,currency,account,paid_at,amount_minor)
        VALUES($1,$2,$3,'USD',$4,$5,$6)`,[payoutRef,makerId,marketId,account,paidAt,total]);
      const {rows:[{journal}]}=await tx.query(`INSERT INTO journals
        (economic_event_key,kind,seller_order_id,currency,provider_ref,posting_count,posted_at)
        VALUES($1,'payout_paid',$2,'USD',$3,2,$4) RETURNING id AS journal`,
        ['payout-paid:'+payableId,order,change==='wrong journal'?'other':payoutRef,at]);
      await tx.query(`INSERT INTO postings(journal_id,account,owner_id,amount_minor,currency)
        VALUES($1,'liability:maker_payable',$2,$3,'USD'),($1,'asset:processor_clearing',NULL,-$3::bigint,'USD')`,
        [journal,makerId,change==='wrong postings'?proceeds+1:proceeds]);
      await tx.query(`INSERT INTO payout_recovery_events
        (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof,journal_id)
        VALUES($1,$2,$3,'USD',$4,$5,$6,$7,$8)`,
        [id,charge.id,order,founderA,at,
          change==='wrong kind'?{...event,kind:'decision'}:change==='null kind'?{...event,kind:null}:event,
          change==='wrong proof'?{}:{settlement:{batchId,offsetMinor:0}},journal]);
    } else {
      expect((await applyRecovery(tx,sale,event,()=>at)).created).toBe(true);
      expect((await applyRecovery(tx,sale,event,()=>at)).created).toBe(false);
    }
  }
  if (debt) await applyRecovery(tx,debt.scope,{kind:'collected',id:'collection:'+batchId,actor:founderA,
    amountMinor:offset,claimId:debt.claim.id,balanceRef:'offset:'+payoutRef},()=>at);
}

const idsFor = async (payableId:string) => (await query(
  'SELECT id FROM subscription_allocations WHERE payable_id=$1 ORDER BY offset_minor',[payableId])).map(x=>x.id as string);

async function cost(amount=2200) {
  const agreement=await enroll();
  const invoice=await issue(agreement);
  const sale=await sell(amount);
  expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:amount-1999});
  return {...sale,agreement,ids:await idsFor(sale.payableId),amount:amount-1999};
}

describe('P06-12F · exact residual settlement evidence in 043',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    clock=new FakeClock(jan);
    await setupPayment(sb,SANDBOX_IDS.people.buyer1);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
    await withTx(db,tx=>recordPayoutCycle(tx,scope,{version:'weekly1',plan:'premium',cadence:'weekly',anchor:runDate,
      effectiveAt:new Date(jan),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1}));
  });
  afterEach(async()=>{await sb.app.close();});

  it('discharges $2.01 once and retains the original $22 payable and $19.99 deduction',async()=>{
    const item=await cost();
    const batch=await reserve([item]);
    await withTx(db,tx=>settle(tx,batch));
    expect(await query('SELECT amount_minor FROM payables')).toEqual([{amount_minor:2200}]);
    expect(await query('SELECT amount_minor FROM subscription_allocations')).toEqual([{amount_minor:1999}]);
    expect(await query(`SELECT account,amount_minor FROM postings p JOIN journals j ON j.id=p.journal_id
      WHERE j.kind='payout_paid' ORDER BY amount_minor`)).toEqual([
      {account:'asset:processor_clearing',amount_minor:-201},
      {account:'liability:maker_payable',amount_minor:201},
    ]);
    expect(await query('SELECT amount_minor FROM payout_recovery_groups')).toEqual([{amount_minor:201}]);
    const next=randomUUID();
    await expect(query(`INSERT INTO payout_execution_commands
      (allocation_id,attempt_id,replaces,destination,operation_key,person_id,grant_id,queued_at)
      SELECT allocation_id,$1,attempt_id,destination,$2,person_id,grant_id,queued_at FROM payout_execution_commands`,
      [next,'payout.send:'+next])).rejects.toThrow('subscription payout already settled');
    await expect(query(`INSERT INTO payout_execution_events(allocation_id,attempt_id,payout_ref,event,recorded_at)
      SELECT allocation_id,attempt_id,payout_ref,event||'{"kind":"failed","id":"provider:late"}',recorded_at
      FROM payout_execution_events WHERE event->>'kind'='paid'`)).rejects.toThrow('subscription payout already settled');
  });

  it('checks each line even if the mixed batch balances and another line has no subscription',async()=>{
    const item=await cost();
    const batch=await reserve([item,{...await sell(900),amount:900}]);
    await expect(withTx(db,tx=>settle(tx,batch,'swapped amount'))).rejects.toMatchObject({code:'23514'});
    await withTx(db,tx=>settle(tx,batch));
    expect(await query('SELECT proceeds_minor FROM payout_settlement_lines ORDER BY proceeds_minor'))
      .toEqual([{proceeds_minor:201},{proceeds_minor:900}]);
  });

  it.each<Change>(['omit check','account','no send','too early','paid net','paid actor','refund reference',
    'allocation reference','wrong journal','wrong postings','wrong proof','wrong kind','null kind','late return','extra command','malformed hold'])('rolls back inconsistent %s',async change=>{
    const batch=await reserve([await cost()]);
    await expect(withTx(db,tx=>settle(tx,batch,change))).rejects.toMatchObject({code:'23514'});
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
    expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toEqual([]);
    expect(await query('SELECT 1 FROM payout_recovery_events')).toEqual([]);
    expect(await query('SELECT amount_minor FROM payout_items')).toEqual([{amount_minor:201}]);
  });

  it('settles a replacement only after failed, returned and reviewed evidence',async()=>{
    const batch=await reserve([await cost()]);
    await withTx(db,tx=>settle(tx,batch,'replacement'));
    expect(await query('SELECT 1 FROM payout_execution_commands')).toHaveLength(2);
    expect(await query('SELECT 1 FROM payout_settlements')).toHaveLength(1);
  });

  it.each([true,false])('requires the $8.40 missing item debit on its own sale, omitted=%s',async omitted=>{
    const invoice=await issue(await enroll());
    const f=await prepare(sb);
    await f.complete();
    const [p]=await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[f.orderId]);
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:p.id,
      payableId:p.id,observedAt:sb.clock.now(),amountMinor:p.amount_minor}));
    const result=await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
      {eventId:randomUUID(),quantity:1,lineId:f.lineId});
    expect(result.body.amountMinor).toBe(1120);
    await drain(sb);
    const [a]=await query('SELECT id,amount_minor FROM maker_adjustments WHERE seller_order_id=$1',[f.orderId]);
    expect(a.amount_minor).toBe(-840);
    expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:1321});
    if (omitted) {
      const batch=await reserve([{order:f.orderId,payableId:p.id,amount:2161,ids:await idsFor(p.id)}]);
      await expect(withTx(db,tx=>settle(tx,batch))).rejects.toMatchObject({code:'23514'});
      expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
      return;
    }
    const batch=await reserve([{order:f.orderId,payableId:p.id,amount:2161,ids:await idsFor(p.id),
      adjustment:{id:a.id,amount:a.amount_minor}}]);
    await withTx(db,tx=>settle(tx,batch));
    expect(await query('SELECT proceeds_minor FROM payout_settlement_lines')).toEqual([{proceeds_minor:1321}]);
  });

  it('distributes one recovery offset in sealed order, including a zero cash line',async()=>{
    const item=await cost();
    const batch=await reserve([item,{...await sell(900),amount:900}],await debit());
    await expect(withTx(db,tx=>settle(tx,batch,'offset order'))).rejects.toMatchObject({code:'23514'});
    await withTx(db,tx=>settle(tx,batch));
    expect(await query('SELECT proceeds_minor,offset_minor FROM payout_settlement_lines ORDER BY proceeds_minor'))
      .toEqual([{proceeds_minor:201,offset_minor:201},{proceeds_minor:900,offset_minor:639}]);
    expect(await query("SELECT 1 FROM journals WHERE kind='recovery_offset'")).toHaveLength(1);
    expect(await query("SELECT amount_minor FROM payout_recovery_groups WHERE payout_ref<>'old_group'"))
      .toEqual([{amount_minor:261}]);
  });

  it('rejects a second standalone paid event using the sealed group reference',async()=>{
    const batch=await reserve([await cost()]);
    await withTx(db,tx=>settle(tx,batch));
    const {order,payableId}=await sell(201);
    const [group]=await query('SELECT payout_ref FROM payout_settlements');
    const [charge]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
    await expect(withTx(db,async tx=>{
      const j=await postJournal(tx,{economicEventKey:'payout-paid:'+payableId,kind:'payout_paid',
        sellerOrderId:order,currency:'USD',providerRef:group.payout_ref,now:clock.now(),postings:[
          {account:'liability:maker_payable',ownerId:makerId,amountMinor:201},
          {account:'asset:processor_clearing',amountMinor:-201},
        ]});
      const event={kind:'paid',id:'other',actor:founderA,payableId,paidAt:clock.now().toISOString(),
        allocationRef:'other',payoutRef:group.payout_ref,payoutMinor:201,amountMinor:201};
      await tx.query(`INSERT INTO payout_recovery_events
        (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof,journal_id)
        VALUES('other',$1,$2,'USD',$3,$4,$5,'{}',$6)`,[charge.id,order,founderA,clock.now(),event,j.journalId]);
    })).rejects.toMatchObject({code:'23514'});
    expect(await query('SELECT 1 FROM payout_recovery_events')).toHaveLength(1);
  });

  it('still rejects an unrelated standalone paid import after earnings collection',async()=>{
    const {order,payableId}=await cost();
    const [charge]=await query("SELECT id,provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
    await expect(withTx(db,tx=>applyRecovery(tx,{...scope,sellerOrderId:order,paymentAttemptId:charge.id,account,
      chargeRef:charge.provider_object_id},{kind:'paid',actor:founderA,id:'payment',payableId,amountMinor:2200,
      payoutMinor:2200,payoutRef:'paid_1',allocationRef:'import_1',paidAt:clock.now().toISOString()},()=>clock.now())))
      .rejects.toThrow('payable already allocated to subscription');
    expect(await query('SELECT 1 FROM payout_recovery_groups')).toEqual([]);
  });
});
