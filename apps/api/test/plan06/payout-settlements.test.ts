import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { FinancePayouts, MakerPayouts, QueuedPayoutRun, ScheduledPayoutRun } from '@sah/contracts';
import { runDueJobs } from '../../src/platform/jobs';
import { migrate } from '../../src/db/migrate';
import { createRunDatabase, dropRunDatabase, retainRunDatabase } from '../helpers/run-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPool, withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { seedWorld, CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { postJournal } from '../../src/modules/ledger/journals';
import * as ledger from '../../src/modules/ledger/journals';
import { digest } from '../../src/platform/idempotency';
import { sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { subscriptionPayoutResiduals, subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { requestRefund } from '../../src/modules/payments/refunds';
import { bindBatch, lockSources, recordPayoutDestination, recheckResidualReservation } from '../../src/modules/ledger/payouts/batch';
import * as store from '../../src/modules/ledger/execution/store';
import { FakePayoutProvider, fakeRef } from '../../src/modules/ledger/execution/fake';
import { applyRecovery, reserveOffset } from '../../src/modules/ledger/recovery';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding, previewSubscriptionFunding,
  materializeRenewal, collectRenewalEarnings, reviewSubscriptionRefund,
} from '../../src/modules/payments/subscriptions';
import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';
import { inspectSubscriptionPayout, recordPayoutSignal, recordPayoutCycle } from '../../src/modules/ledger/payouts';
import { sale } from '../payments/recovery/fixture';
import { prepare } from '../payments/partial-refunds/fixture';
import { createSandbox, api, drain, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';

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

async function sell(amount:number, other=false, ...deltas:number[]) {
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
  for (const [index,deltaMinor] of deltas.entries()) {
    if (index) sb.clock.advance(1);
    const expectedVersion=index+1;
    const base='/v1/orders/'+order;
    const {body:{changeId}}=await api(sb,buyer1,'POST',base+'/changes',{expectedVersion,note:'Synthetic'});
    const {body:{revisionId,version}}=await api(sb,personId,'POST',base+'/revisions',{expectedVersion,changeId,deltaMinor});
    for (const actor of [buyer1,personId]) {
      expect((await api(sb,actor,'POST',base+'/revisions/'+revisionId+'/votes',
        {expectedVersion:version,decision:'approve'})).status).toBe(200);
    }
    await drain(sb);
    expect(await query(`SELECT r.state, s.state AS money FROM order_revisions r
      JOIN revision_settlements s ON s.revision_id=r.id WHERE r.id=$1`,[revisionId]))
      .toEqual([{state:'activated',money:'succeeded'}]);
  }
  const {code} = (await api(sb,buyer1,'GET','/v1/orders/'+order+'/handoff-code')).body;
  expect((await api(sb,personId,'POST',`/v1/orders/${order}/handoffs/code`,{code})).status).toBe(200);
  const [row] = await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[order]);
  expect(row.amount_minor).toBe(amount);
  const payableId:string = row.id;
  await withTx(db,tx=>recordPayoutSignal(tx,saleScope,{kind:'available',reference:payableId,
    payableId,observedAt:sb.clock.now(),amountMinor:amount+Math.max(0,deltas.reduce((sum,n)=>sum+n,0))}));
  return {order,payableId};
}

type Item = {order:string; payableId:string; amount:number; ids?:string[]; adjustment?:{id:string;amount:number}};
type Change = 'omit check'|'account'|'no send'|'too early'|'paid net'|'refund reference'|'other sale'|
  'paid actor'|'swapped amount'|'allocation reference'|'wrong journal'|'wrong postings'|'wrong proof'|'wrong kind'|'null kind'|'late return'|'replacement'|'offset order'|'extra command'|'malformed hold'|'wrong collector';

type DebtChange = 'unpaid'|'already deducted'|'one cent'|'wrong asset owner'|'wrong payable account';

// Direct receipts exercise the database independently of the recovery writer.
// The proof always asserts the real $8.40 principal, even for a one-cent pair.
async function syntheticDebt(order:string, change:DebtChange) {
  const [row]=await query(`SELECT a.id,a.provider_object_id AS charge,f.id AS refund,f.provider_object_id AS ref,
    rr.id AS reservation,rr.amount_minor,j.id AS settlement,adj.journal_id AS adjustment
    FROM refund_reservations rr JOIN refunds f ON f.reservation_id=rr.id AND f.status='settled'
    JOIN payment_attempts a ON a.id=rr.payment_attempt_id
    JOIN journals j ON j.economic_event_key='refund:'||rr.id
    JOIN maker_adjustments adj ON adj.adjustment_key=rr.remedy_key WHERE rr.seller_order_id=$1`,[order]);
  const correction={refundId:row.refund,reservationId:row.reservation,refundRef:row.ref,amountMinor:row.amount_minor,
    settlementJournalId:row.settlement,principalMinor:840,adjustmentJournalId:row.adjustment};
  const claim={id:'reserve',actor:founderA,refundId:row.refund,authorizationRef:'terms',amountMinor:840};
  const amount=change==='one cent'?1:840;
  await withTx(db,async tx=>{
    const entry=await postJournal(tx,{economicEventKey:'receivable:'+row.reservation,kind:'seller_receivable',
      sellerOrderId:order,currency:'USD',providerRef:row.ref,now:clock.now(),postings:[
        {account:'asset:maker_receivable',ownerId:change==='wrong asset owner'?CATALOG_IDS.makers.b:makerId,amountMinor:amount},
        {account:change==='wrong payable account'?'liability:payout_offset':'liability:maker_payable',ownerId:makerId,amountMinor:-amount},
      ]});
    await tx.query(`INSERT INTO payout_recovery_events
      (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof,journal_id)
      VALUES('debt',$1,$2,'USD',$3,$4,$5,$6,$7),('auth',$1,$2,'USD',$3,$4,$8,'{}',NULL)`,
      [row.id,order,founderA,clock.now(),{id:'debt',actor:founderA,kind:'receivable',refundId:row.refund},
        {correction},entry.journalId,{...claim,kind:'authorized',method:'offset',id:'auth'}]);
  });
  return {claim,scope:{...scope,sellerOrderId:order,paymentAttemptId:row.id,account,chargeRef:row.charge}};
}

async function debit(change?:DebtChange) {
  const f=await sale(sb);
  const apply=(e:Parameters<typeof applyRecovery>[2])=>withTx(db,tx=>applyRecovery(tx,f.scope,e,()=>clock.now()));
  if (change!=='unpaid') await apply({id:'old',actor:founderA,kind:'paid',payableId:f.payableId,payoutMinor:4160,amountMinor:4160,
    payoutRef:'old_group',allocationRef:'old_alloc',paidAt:'2026-12-03T15:00:00Z'});
  await f.settle();
  if (change) return syntheticDebt(f.scope.sellerOrderId,change);
  await apply({id:'debt',actor:founderA,kind:'receivable',refundId:f.refundId});
  const claim={id:'reserve',actor:founderA,refundId:f.refundId,authorizationRef:'terms',amountMinor:840};
  await apply({...claim,kind:'authorized',method:'offset',id:'auth'});
  return {claim,scope:f.scope};
}

type OffsetCase = 'valid'|'missing claim'|'wrong batch'|'missing terms'|'other terms'|'other refund'|'wrong requester';
async function reserve(items:Item[],debt?:Awaited<ReturnType<typeof debit>>,receipt?:OffsetCase,day=runDate,bind=true,cutoff=clock.now()) {
  const batchId=randomUUID();
  const gross=items.reduce((n,i)=>n+i.amount+(i.adjustment?.amount??0),0);
  const offset=debt?.claim.amountMinor??0;
  const total=gross-offset;
  const count=items.length+items.filter(i=>i.adjustment).length;
  await withTx(db,async tx=>{
    if (debt && receipt && receipt!=='missing claim') {
      // Exercise the deferred database check with otherwise identical receipts.
      const actor=receipt==='wrong requester'?makerA:founderA;
      const event={...debt.claim,actor,kind:'offset',batchId:receipt==='wrong batch'?randomUUID():batchId,availableMinor:gross,
        refundId:receipt==='other refund'?randomUUID():debt.claim.refundId,
        authorizationRef:receipt==='missing terms'?undefined:receipt==='other terms'?'other':debt.claim.authorizationRef};
      await tx.query(`INSERT INTO payout_recovery_events
        (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof)
        VALUES($1,$2,$3,'USD',$4,$5,$6,'{}')`,
        [event.id,debt.scope.paymentAttemptId,debt.scope.sellerOrderId,actor,clock.now(),event]);
    } else if (debt && !receipt) await reserveOffset(tx,debt.scope,debt.claim,{...scope,batchId,availableMinor:gross},()=>clock.now());
    await tx.query(`INSERT INTO payout_batches
      (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,item_count,offset_minor,net_minor,offset_ref)
      VALUES($1,$2,$3,'USD','weekly1',$4,$10,$5,$5,$6,$7,$8,$9)`,
      [batchId,makerId,marketId,day,clock.now(),count,offset,total,debt?.claim.id,cutoff]);
    let position=0;
    for (const i of items) {
      await tx.query(`INSERT INTO payout_items
        (batch_id,position,payable_id,availability_ref,amount_minor,subscription_allocation_ids)
        VALUES($1,$2,$3,$4,$5,$6::uuid[])`,
        [batchId,++position,i.payableId,i.payableId,i.amount,i.ids??null]);
      if (i.adjustment) await tx.query(`INSERT INTO payout_items(batch_id,position,adjustment_id,amount_minor)
        VALUES($1,$2,$3,$4)`,[batchId,++position,i.adjustment.id,i.adjustment.amount]);
    }
    if (bind) await bindBatch(tx,batchId);
  });
  return {batchId,items,total,debt,offset,receipt};
}

// Construct synthetic immutable observations directly. The live scheduler
// and dispatch path still require Plan 3's remainder integration.
type Batch = Awaited<ReturnType<typeof reserve>>;
async function send(tx:Tx,batch:Batch,change?:Change,frozenDigest?:string) {
  const {batchId,total}=batch;
  const at=clock.now();
  const attemptId=randomUUID();
  const payoutRef=fakeRef(attemptId);
  const [grant]=(await tx.query("SELECT id FROM role_grants WHERE person_id=$1 AND role='FIN'",[founderA])).rows;
  const cmd={personId:founderA,grantId:grant.id,allocationId:batchId,attemptId,destination:'fake_dest',
    replaces:null,operationKey:'payout.send:'+attemptId};
  const exec={...scope,allocationId:batchId,runAt:at,amountMinor:total,itemsDigest:frozenDigest??'a'.repeat(64),
    account,provider:'fake',environment:'test'} as const;
  if (change!=='omit check'&&!frozenDigest) {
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
  return {attemptId,cmd,at,payoutRef,exec};
}

async function settle(tx:Tx,batch:Batch,change?:Change,sent?:Awaited<ReturnType<typeof send>>) {
  const {batchId,items,total,debt,offset}=batch;
  const {attemptId,cmd,at,payoutRef,exec}=sent??await send(tx,batch,change);
  const paidAt=change==='too early'?new Date(+at-1):at;
  const paid={...store.identity(exec),attemptId,kind:'paid' as const,actor:'fake:test:'+account,id:'provider:'+randomUUID()};
  // Insert synthetic observations directly when replay would reject the input
  // before the database check, or when racing on a separate connection.
  if (sent||change==='malformed hold'||change==='paid net'||change==='paid actor'||
    change==='no send'||change==='refund reference') {
    if (change==='paid net') paid.amountMinor++;
    if (change==='paid actor') paid.actor='fake:test:other';
    if (change==='refund reference') paid.id='refund:'+randomUUID();
    await tx.query(`INSERT INTO payout_execution_events(allocation_id,attempt_id,payout_ref,event,recorded_at)
      VALUES($1,$2,$3,$4,$5)`,[batchId,attemptId,payoutRef,paid,paidAt]);
  } else await (await store.locked(tx,batchId)).append(paid,paidAt);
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
      WHERE seller_order_id=$1 AND status='succeeded' AND revision_settlement_id IS NULL`,[order])).rows;
    const sale={...scope,sellerOrderId:order,paymentAttemptId:charge.id,account,chargeRef:charge.provider_object_id};
    const event={kind:'paid' as const,id,actor:founderA,payableId,paidAt:paidAt.toISOString(),
      allocationRef:(change==='allocation reference'?randomUUID():batchId)+':'+payableId,
      payoutRef,payoutMinor:total,amountMinor:proceeds};
    // Also prove the immediate reader rejection. Keep the original deferred 043
    // check by then inserting the same malformed synthetic evidence directly.
    const rejectedByReader=change==='swapped amount'||change==='allocation reference'||change==='account'||
      change==='omit check'||change==='other sale';
    if (rejectedByReader) {
      await expect(applyRecovery(tx,sale,event,()=>at)).rejects.toThrow('Invalid subscription settlement line');
    }
    if (rejectedByReader||change==='wrong journal'||change==='wrong postings'||change==='wrong proof'||change==='wrong kind'||change==='null kind') {
      if (!index) await tx.query(`INSERT INTO payout_recovery_groups(payout_ref,maker_id,market_id,currency,account,paid_at,amount_minor)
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
  if (debt && (change==='wrong collector'||batch.receipt)) {
    const actor=change==='wrong collector'?makerA:founderA;
    const id='collection:'+batchId;
    const balanceRef='offset:'+payoutRef;
    const entry=await postJournal(tx,{economicEventKey:'recovered:'+debt.claim.id,kind:'recovery_offset',
      sellerOrderId:debt.scope.sellerOrderId,currency:'USD',providerRef:balanceRef,now:at,postings:[
        {account:'liability:payout_offset',ownerId:makerId,amountMinor:offset},
        {account:'asset:maker_receivable',ownerId:makerId,amountMinor:-offset},
      ]});
    const event={id,kind:'collected',claimId:debt.claim.id,balanceRef,amountMinor:offset,actor};
    await tx.query(`INSERT INTO payout_recovery_events
      (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof,journal_id)
      VALUES($1,$2,$3,'USD',$4,$5,$6,$7,$8)`,
      [id,debt.scope.paymentAttemptId,debt.scope.sellerOrderId,actor,at,event,
        {settlement:{batchId,offsetMinor:offset}},entry.journalId]);
  } else if (debt) await applyRecovery(tx,debt.scope,{kind:'collected',id:'collection:'+batchId,actor:founderA,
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

async function changedSale(deltaMinor:number) {
  const invoice=await issue(await enroll());
  const sale=await sell(2520,false,deltaMinor);
  const changes=await query(`SELECT id,amount_minor AS amount FROM maker_adjustments
    WHERE reason='order_change' AND seller_order_id=$1`,[sale.order]);
  expect(changes).toEqual([{id:expect.any(String),amount:Math.sign(deltaMinor)*238}]);
  expect(await collect(invoice)).toMatchObject({status:'settled'});
  const ids=await idsFor(sale.payableId);
  expect(ids).toHaveLength(1);
  return {...sale,ids,amount:521,adjustment:changes[0] as {id:string;amount:number}};
}

async function setup() {
  clock=new FakeClock(jan);
  await setupPayment(sb,SANDBOX_IDS.people.buyer1);
  await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
  await withTx(db,tx=>recordPayoutCycle(tx,scope,{version:'weekly1',plan:'premium',cadence:'weekly',anchor:runDate,
    effectiveAt:new Date(jan),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1}));
}

async function missingItem() {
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
  return {f,p,a};
}

// P06-12H exercises the production reader and reconciler. Only the already frozen
// reservation, send marker and fake receipt are fixtures. No scheduler is enabled.
const readFrozen = (batch:Batch, sending=false, provider=account) => withTx(db,tx =>
  lockSources(tx,batch.batchId,provider,()=>clock.now(),sending));
const freezeAccount = (batch:Batch, provider=account) => query(
  'INSERT INTO payout_subscription_checks(batch_id,account) VALUES($1,$2)',[batch.batchId,provider]);

// Rebuild the existing digest independently. Full payables and adjustments have
// no subscription field, even in a batch with a partially used sale.
async function expectedDigest(batch:Batch, source:Item[]=batch.items) {
  const items=[];
  const lines=[];
  for (const {order,payableId,amount,ids,adjustment} of source) {
    items.push({position:items.length+1,payableId,availabilityRef:payableId,adjustmentId:null,
      orderId:order,amountMinor:amount,...(ids?{subscriptionAllocationIds:ids}:{})});
    if (adjustment) items.push({position:items.length+1,payableId:null,availabilityRef:null,
      adjustmentId:adjustment.id,orderId:order,amountMinor:adjustment.amount});
    const [charge]=await query("SELECT id,provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
    lines.push({scope:{...scope,account,sellerOrderId:order,paymentAttemptId:charge.id,chargeRef:charge.provider_object_id},
      payableId,proceedsMinor:amount+(adjustment?.amount??0)});
  }
  return digest({items,lines,version:'weekly1',cutoff:clock.now().toISOString(),
    offsetRef:batch.debt?.claim.id??null,offsetMinor:batch.offset});
}

async function observed(batch:Batch, itemsDigest:string) {
  const {attemptId,payoutRef}=await withTx(db,tx=>send(tx,batch,undefined,itemsDigest));
  const fake=new FakePayoutProvider(account);
  const {instruction,dispatched}=await withTx(db,tx=>store.loadAttempt(tx,attemptId));
  await fake.dispatch(instruction,async()=>{expect(dispatched).toBe(true);},()=>true);
  fake.report(instruction.operationKey,{id:'observed:'+attemptId,kind:'paid'});
  const service=sandboxBatchPayouts({...sb.deps,clock},fake);
  return {attemptId,payoutRef,reconcile:()=>service.reconcile(founderA,attemptId)};
}

async function unsupportedDebit(item:Item) {
  const amount=-1;
  return withTx(db,async tx=>{
    const key=randomUUID();
    const {journalId}=await postJournal(tx,{economicEventKey:key,kind:'synthetic_debit',sellerOrderId:item.order,
      currency:'USD',now:clock.now(),postings:[
        {account:'liability:maker_payable',ownerId:makerId,amountMinor:-amount},
        {account:'asset:processor_clearing',amountMinor:amount},
      ]});
    const {rows:[{id}]}=await tx.query(`INSERT INTO maker_adjustments
      (adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
      VALUES($1,$2,$3,'USD',$4,'synthetic_debit',$5,$6) RETURNING id`,[key,makerId,item.order,amount,journalId,clock.now()]);
    return {id,amount};
  });
}

async function deficitItems(march:string):Promise<Item[]> {
  const agreement=await enroll();
  const bill=await issue(agreement);
  const f=await prepare(sb);
  await f.complete();
  const [p]=await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[f.orderId]);
  await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:p.id,
    payableId:p.id,observedAt:sb.clock.now(),amountMinor:p.amount_minor}));
  expect(await collect(bill)).toMatchObject({remainingMinor:2161});
  expect(await collect(await issue(agreement,march))).toMatchObject({remainingMinor:162});
  expect((await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
    {eventId:randomUUID(),quantity:1,lineId:f.lineId})).body.amountMinor).toBe(1120);
  await drain(sb);
  const [refund]=await query('SELECT id FROM refund_reservations WHERE seller_order_id=$1',[f.orderId]);
  expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,refund.id,clock))).toHaveLength(2);
  // Synthetic Finance decisions remove the review hold, leaving the arithmetic deficit.
  await query(`INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,version,recorded_at)
    SELECT event_id,$1,reason,'resolved',2,$2 FROM subscription_exceptions WHERE version=1`,[founderA,clock.now()]);
  const [a]=await query('SELECT id,amount_minor FROM maker_adjustments WHERE seller_order_id=$1',[f.orderId]);
  return [{order:f.orderId,payableId:p.id,amount:162,ids:await idsFor(p.id),
    adjustment:{id:a.id,amount:a.amount_minor}},{...await sell(900),amount:900}];
}

describe('P06-12L · maker and Finance statements for frozen remainders',()=>{
  const desk='/v1/ops/markets/'+marketId+'/makers/'+makerId+'/payouts';
  const cutoff=new Date('2027-01-31T05:00:00Z');
  const requests=()=>Promise.all([api(sb,makerA,'GET','/v1/maker/payouts'),api(sb,founderA,'GET',desk)]);
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setup();
  });
  afterEach(async()=>{await sb.app.close();});

  async function reservation(items:Item[],bind=true) {
    clock.set('2027-02-01T14:00:00Z');
    sb.clock.set(clock.now().toISOString());
    return reserve(items,undefined,undefined,runDate,bind,cutoff);
  }

  async function views() {
    const [maker,finance]=await requests();
    expect([maker.status,finance.status]).toEqual([200,200]);
    const result=[MakerPayouts.parse(maker.body),FinancePayouts.parse(finance.body)];
    expect(maker.body).not.toHaveProperty('safeguards');
    return result;
  }

  async function rejectEvidence() {
    const responses=await requests();
    expect(responses.map(r=>r.status)).toEqual([409,409]);
    for (const {body} of responses) {
      expect(body).toMatchObject({error:{code:'payout_evidence_mismatch'}});
      expect(body).not.toHaveProperty('batches');
      expect(body).not.toHaveProperty('lines');
    }
  }

  describe('P06-12W · signed changes on partial payouts',()=>{
    const earnings=()=>withTx(db,tx=>subscriptionResiduals(tx,scope,clock,account));
    const payout=(tx:Tx)=>subscriptionPayoutResiduals(tx,scope,clock,account,cutoff);
    const preview=(tx:Tx)=>inspectSubscriptionPayout(tx,scope,runDate,()=>clock.now(),account);
    const schedule=()=>sandboxBatchPayouts({...sb.deps,clock},new FakePayoutProvider(account))
      .scheduleWithResiduals(founderA,scope,runDate);
    const run=()=>{
      clock.set('2027-02-01T14:00:00Z');
      sb.clock.set(clock.now().toISOString());
    };

    describe('P06-12Z · explicit Finance remainder runs',()=>{
      const request=(action:'schedule'|'start',key:string=randomUUID(),person:string=founderA)=>
        api(sb,person,'POST','/v1/ops/payout-runs',{action,makerId,runDate},{idempotencyKey:key});
      const destination=()=>withTx(db,tx=>recordPayoutDestination(tx,scope,{provider:'fake',environment:'test',
        account,destination:'fake_a',reference:randomUUID(),observedAt:sb.clock.now(),verified:true}));
      const tick=async(provider:FakePayoutProvider)=>{
        sb.clock.advance(300001);
        await runDueJobs(sb.deps,sandboxBatchPayouts(sb.deps,provider).handlers);
      };
      const commands=()=>query('SELECT attempt_id,replaces FROM payout_execution_commands ORDER BY queued_at');

      async function charge(order:string,extra:boolean) {
        const [attempt]=await query(`SELECT id,provider_object_id FROM payment_attempts WHERE seller_order_id=$1
          AND status='succeeded' AND (revision_settlement_id IS NOT NULL)=$2`,[order,extra]);
        const original={...scope,sellerOrderId:order,account,paymentAttemptId:attempt.id,chargeRef:attempt.provider_object_id};
        const disputeRef=randomUUID();
        return (fact:'dispute'|'debit'|'won'|'credit',delay=0)=>withTx(db,tx=>{
          const base={actor:founderA,id:randomUUID(),disputeRef};
          return applyRecovery(tx,original,fact==='dispute'
            ? {...base,kind:fact,amountMinor:100,deadline:'2027-02-15T05:00:00Z',reason:'synthetic',evidenceRef:randomUUID()}
            : fact==='won' ? {...base,kind:'decision',outcome:fact,replaces:null,evidenceRef:randomUUID()}
            : {...base,kind:'balance',type:fact,amountMinor:100,balanceRef:randomUUID()},
          ()=>new Date(+sb.clock.now()+delay));
        });
      }

      it.each([300,-300])('keeps both pages held until the exact credit return on a %i change',async delta=>{
        const part=await changedSale(delta);
        await sell(900);
        const saved=(await schedule())!;
        run();
        await destination();
        const read=()=>withTx(db,tx=>recheckResidualReservation(tx,saved.batchId,account,()=>sb.clock.now()));
        const proof=await read();
        const apply=await charge(part.order,delta>0);
        await apply('dispute');
        await apply('debit');
        await apply('won');
        await apply('credit',1);
        await expect(read()).rejects.toThrow();
        for(const p of await views()) {
          expect.soft(p.batches[0]).toMatchObject({state:'held',nextAction:'review_hold'});
          expect.soft(p.lines.map(l=>l.state)).toEqual(['held','held']);
          expect(p.availableMinor).toBe(0);
        }
        sb.clock.advance(1);
        for (const p of await views()) expect(p.batches[0]).toMatchObject({state:'scheduled',nextAction:'await_run'});
        expect(await read()).toEqual(proof);
        expect(await commands()).toEqual([]);
      });

      it('keeps a signed remainder below its configured minimum off the run',async()=>{
        await withTx(db,tx=>recordPayoutCycle(tx,scope,{version:'minimum',plan:'premium',cadence:'weekly',anchor:runDate,
          effectiveAt:new Date('2027-01-20T05:00:00Z'),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:760}));
        await changedSale(300);
        run();
        await destination();
        for (const p of await views()) expect(p).toMatchObject({availableMinor:759,scheduleReason:'below_minimum'});
        expect((await request('schedule')).status).toBe(409);
        expect((await request('start')).status).toBe(409);
        expect(await query('SELECT 1 FROM payout_batches')).toEqual([]);
      });

      it('stops the queued worker for a top-up dispute until its balance credit is due',async()=>{
        const part=await changedSale(300);
        await sell(900);
        const saved=(await schedule())!;
        run();
        await destination();
        expect((await request('start')).status).toBe(202);
        const provider=new FakePayoutProvider(account);
        const key='payout.send:'+saved.batchId;
        const apply=await charge(part.order,true);
        await apply('dispute');
        await apply('debit');
        await apply('won');
        await apply('credit',300002);
        await tick(provider);
        expect(provider.lookup(key)).toBeUndefined();
        expect(await query('SELECT 1 FROM payout_execution_events')).toEqual([]);
        for (const p of await views()) expect(p.batches[0]).toMatchObject({state:'held',nextAction:'review_hold'});
        await tick(provider);
        expect(provider.lookup(key)?.instruction).toMatchObject({attemptId:saved.batchId,amountMinor:1659});
        expect(await commands()).toHaveLength(1);
      });

      it.each([[300,1659],[-300,1183]])('previews and pays the signed %i position with its whole companion',async(delta,netMinor)=>{
        const part=await changedSale(delta);
        const whole=await sell(900);
        sb.clock.set(feb);
        await destination();
        for (const p of await views()) {
          expect.soft(p).toMatchObject({availableMinor:netMinor,scheduleReason:null});
          expect.soft(p.lines.find(l=>l.payableId===part.payableId)).toMatchObject({state:'available',amountMinor:521});
          expect.soft(p.adjustments).toMatchObject([{adjustmentId:part.adjustment.id,includedInPreview:true}]);
        }
        const response=await request('schedule');
        expect(response.status).toBe(200);
        const saved=ScheduledPayoutRun.parse(response.body);
        expect(saved.netMinor).toBe(netMinor);
        expect((await request('start')).status).toBe(409);
        expect(await commands()).toEqual([]);
        run();
        const key=randomUUID();
        const attempts=await Promise.all([request('start',key),request('start',key),request('start')]);
        expect(attempts.map(a=>a.status)).toEqual([202,202,202]);
        const initial=QueuedPayoutRun.parse(attempts[0].body);
        for (const a of attempts) expect(a.body).toEqual(initial);
        const id=saved.batchId;
        expect(initial).toMatchObject({attemptId:id,batchId:id,netMinor});
        expect(await commands()).toEqual([{attempt_id:id,replaces:null}]);
        await expect(withTx(db,tx=>recheckResidualReservation(tx,id,account,()=>clock.now()))).rejects.toThrow();
        const provider=new FakePayoutProvider(account);
        const finance=sandboxBatchPayouts(sb.deps,provider);
        await expect(finance.queue(founderA,{allocationId:id,attemptId:id,replaces:null})).rejects.toThrow();
        provider.loseNextResponse=true;
        const sends=vi.spyOn(provider,'dispatch');
        await tick(provider);
        await tick(provider);
        expect(sends).toHaveBeenCalledOnce();
        const operation='payout.send:'+id;
        expect(provider.lookup(operation)?.instruction).toMatchObject({amountMinor:netMinor,attemptId:id});
        expect(await earnings()).toBeNull();
        expect((await request('start',key)).body).toEqual(initial);
        expect((await request('schedule')).body).toEqual(saved);
        for (const p of await views()) expect(p).toMatchObject({availableMinor:0,batches:[{state:'sent',netMinor}]});
        provider.report(operation,{kind:'paid',id:'paid'});
        await finance.reconcile(founderA,id);
        await finance.reconcile(founderA,id);
        expect((await request('start')).body).toEqual(initial);
        expect(await query('SELECT payable_id,proceeds_minor FROM payout_settlement_lines ORDER BY proceeds_minor'))
          .toEqual([{payable_id:part.payableId,proceeds_minor:netMinor-900},{payable_id:whole.payableId,proceeds_minor:900}]);
        for(const p of await views()) expect(p).toMatchObject({availableMinor:0,batches:[{state:'paid',netMinor}]});
        expect(await query("SELECT 1 FROM payout_execution_events WHERE event->>'kind'='sent'")).toHaveLength(1);
        expect(await idsFor(part.payableId)).toEqual(part.ids);
      });

      it('E2 · keeps held and other earnings out, sends the 201 cents once through the registered worker',async()=>{
        const invoice=await issue(await enroll());
        await sell(900);
        const risk=await sell(2500);
        await sell(2400,true);
        await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',payableId:risk.payableId,
          reason:'synthetic',reference:randomUUID(),observedAt:sb.clock.now()}));
        expect(await collect(invoice)).toMatchObject({status:'short',shortfallMinor:1099});
        const part=await sell(1300);
        expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:201});
        run();
        await destination();
        expect((await request('start',randomUUID(),makerA)).status).toBeGreaterThanOrEqual(400);
        for (const p of await views()) {
          expect.soft(p.availableMinor).toBe(201);
          expect.soft(p.lines.find(l=>l.payableId===part.payableId)).toMatchObject({state:'available',amountMinor:201});
          expect(p.lines.find(l=>l.payableId===risk.payableId)?.state).toBe('held');
        }
        const started=await request('start');
        expect(started.status).toBe(202);
        const receipt=QueuedPayoutRun.parse(started.body);
        expect(receipt.netMinor).toBe(201);
        await drain(sb);
        expect(await query("SELECT attempt_id FROM payout_execution_events WHERE event->>'kind'='sent'"))
          .toEqual([{attempt_id:receipt.batchId}]);
        expect((await request('start')).body).toEqual(receipt);
        expect(await query('SELECT amount_minor FROM payout_items')).toEqual([{amount_minor:201}]);
        expect(await commands()).toHaveLength(1);
      });

      it('E7 · retries a verified return once and pays the same remainder',async()=>{
        await cost();
        run();
        await destination();
        const response=await request('start');
        expect(response.status).toBe(202);
        const {batchId:id}=QueuedPayoutRun.parse(response.body);
        const provider=new FakePayoutProvider(account);
        const finance=sandboxBatchPayouts(sb.deps,provider);
        const first='payout.send:'+id;
        const next={attemptId:randomUUID(),allocationId:id,replaces:id};
        const retry=()=>finance.replaceResidual(founderA,next);
        await tick(provider);
        await expect(retry()).rejects.toThrow();
        provider.report(first,{id:'failure',kind:'failed'});
        provider.report(first,{id:'returned',kind:'returned',amountMinor:201,currency:'USD',balanceRef:'confirmed'});
        await finance.reconcile(founderA,id);
        await expect(retry()).rejects.toThrow();
        provider.report(first,{id:'verified',kind:'destinationVerified',destination:'fake_a'});
        await finance.reconcile(founderA,id);
        expect(await earnings()).toBeNull();
        const holdId=randomUUID();
        await finance.hold(founderA,id,{id:randomUUID(),kind:'held',holdId});
        await expect(retry()).rejects.toThrow();
        await finance.hold(founderA,id,{id:randomUUID(),kind:'released',holdId});
        const second=await retry();
        expect(await retry()).toBe(second);
        await expect(finance.replaceResidual(founderA,{...next,attemptId:randomUUID()})).rejects.toThrow();
        await tick(provider);
        expect(provider.lookup(second)?.instruction).toMatchObject({...next,amountMinor:201});
        provider.report(second,{id:'settled',kind:'paid'});
        await finance.reconcile(founderA,next.attemptId);
        expect(await query('SELECT batch_id,attempt_id FROM payout_settlements')).toEqual([{batch_id:id,attempt_id:next.attemptId}]);
        expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(1);
        expect(await commands()).toHaveLength(2);
      });
    });

    it.each([[300,521,759],[-300,283,283]])('reserves and replays the exact %i change',async(delta,free,netMinor)=>{
      const item=await changedSale(delta);
      run();
      const {payableId,order,ids,adjustment}=item;
      const price={adjustmentId:adjustment.id,amountMinor:adjustment.amount};
      const sale={payableId,orderId:order,availabilityRef:payableId,amountMinor:521,subscriptionAllocationIds:ids};
      expect(await earnings()).toMatchObject({eligibleMinor:free,portions:[{payableId,amountMinor:free,offsetMinor:1999}]});
      await withTx(db,async tx=>{
        await tx.query('SAVEPOINT missing');
        expect((await tx.query("UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1",[order])).rowCount).toBe(1);
        expect(await payout(tx)).toBeNull();
        expect(await preview(tx)).toMatchObject({requiresReview:true,availableMinor:0});
        await tx.query('ROLLBACK TO SAVEPOINT missing');
      });
      expect.soft(await withTx(db,payout)).toEqual({eligibleMinor:netMinor,
        items:[{...sale,adjustments:[price],proceedsMinor:netMinor}]});
      expect.soft(await withTx(db,preview)).toMatchObject({requiresReview:false,availableMinor:netMinor,
        available:[sale],adjustments:[price]});
      const saved=await schedule();
      expect(saved).toMatchObject({state:'scheduled',netMinor,offsetMinor:0});
      const batchId=saved!.batchId;
      expect(await schedule()).toEqual(saved);
      expect(await query(`SELECT payable_id,amount_minor,adjustment_id,subscription_allocation_ids FROM payout_items
        ORDER BY position`)).toEqual([
        {payable_id:payableId,amount_minor:521,adjustment_id:null,subscription_allocation_ids:ids},
        {payable_id:null,amount_minor:adjustment.amount,adjustment_id:adjustment.id,subscription_allocation_ids:null},
      ]);
      await expect(withTx(db,tx=>lockSources(tx,batchId,account,()=>clock.now(),true)))
        .rejects.toThrow('Subscription remainder dispatch disabled');
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
      for (const view of await views()) expect(view).toMatchObject({availableMinor:0,scheduleReason:'below_minimum',
        lines:[{payableId,amountMinor:521,state:'scheduled',batchId,reason:null}],
        adjustments:[{...price,orderId:order,reason:'order_change',batchId,includedInPreview:false}],
        batches:[{batchId,state:'scheduled',netMinor,items:[{payableId,amountMinor:521},price]}]});
    });

    it.each([[300,759],[-300,283]])('keeps the %i change sealed before and after a paid receipt',async(delta,total)=>{
      const item=await changedSale(delta);
      const batch=await reservation([item]);
      await freezeAccount(batch);
      const {payableId,adjustment}=item;
      const {batchId}=batch;
      for (const state of ['scheduled','paid']) {
        if (state==='paid') {
          // Synthetic receipts only. Exercise the actual recovery and paid reader without dispatch.
          const frozen=await readFrozen(batch);
          await withTx(db,async tx=>settle(tx,batch,undefined,await send(tx,batch,undefined,frozen.itemsDigest)));
        }
        expect.soft(await earnings()).toMatchObject({eligibleMinor:0,portions:[],residuals:[{
          payableId,grossMinor:2520,allocatedMinor:1999,allocationIds:item.ids,adjustmentIds:[adjustment.id],
          eligibleMinor:0,residualMinor:total,
        }]});
        expect.soft(await withTx(db,payout)).toEqual({eligibleMinor:0,items:[]});
        for (const view of await views()) expect.soft(view).toMatchObject({scheduleReason:'below_minimum',availableMinor:0,
          lines:[{payableId,amountMinor:521,state,batchId,reason:null}],
          adjustments:[{adjustmentId:adjustment.id,amountMinor:adjustment.amount,reason:'order_change',batchId,includedInPreview:false}],
          batches:[{batchId,state,netMinor:total,items:[{payableId,amountMinor:521},
            {adjustmentId:adjustment.id,amountMinor:adjustment.amount}]}]});
        await expect.soft(schedule()).resolves.toMatchObject({batchId,netMinor:total});
      }
      expect(await idsFor(payableId)).toEqual(item.ids);
      expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(1);
      expect(await query('SELECT 1 FROM payout_execution_commands')).toHaveLength(1);
      expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(1);
    });

    it('cannot make a new payout position out of the increase alone after using the full original',async()=>{
      const invoice=await issue(await enroll());
      const {payableId,order}=await sell(1999,false,300);
      expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:0});
      run();
      expect(await earnings()).toMatchObject({eligibleMinor:0,residuals:[{payableId,allocatedMinor:1999,residualMinor:0}]});
      expect(await withTx(db,payout)).toEqual({eligibleMinor:0,items:[]});
      expect(await schedule()).toBeNull();
      expect(await query('SELECT amount_minor FROM maker_adjustments WHERE seller_order_id=$1',[order]))
        .toEqual([{amount_minor:238}]);
      expect(await query('SELECT 1 FROM payout_items')).toEqual([]);
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    });

    it.each([[2083,300,238],[2083,106,84],[2084,300,238],[2084,106,84]])(
      'separates payout and renewal eligibility for %i with a %i increase and a 106 reduction',async(gross,delta,credit)=>{
        const invoice=await issue(await enroll());
        const {payableId,order}=await sell(gross,false,delta,-106);
        const amountMinor=gross-1999;
        const free=amountMinor-84;
        const proceedsMinor=free+credit;
        expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:free});
        const ids=await idsFor(payableId);
        expect(ids).toHaveLength(1);
        const changes=await query(`SELECT id AS "adjustmentId",amount_minor AS "amountMinor"
          FROM maker_adjustments WHERE seller_order_id=$1 ORDER BY created_at`,[order]);
        expect(changes).toMatchObject([{amountMinor:credit},{amountMinor:-84}]);
        run();
        expect(await earnings()).toMatchObject({eligibleMinor:free,residuals:[{
          payableId,allocatedMinor:1999,deductedMinor:84,eligibleMinor:free,residualMinor:free,
        }]});
        await withTx(db,async tx=>{
          const none={eligibleMinor:0,items:[]};
          const [{eligible_at}]=(await tx.query('SELECT eligible_at FROM payables WHERE id=$1',[payableId])).rows;
          expect(await subscriptionPayoutResiduals(tx,scope,clock,account,eligible_at)).toEqual(none);
          await tx.query('SAVEPOINT held');
          await recordPayoutSignal(tx,scope,{kind:'hold',reason:'synthetic risk',reference:randomUUID(),
            payableId,observedAt:clock.now()});
          expect(await payout(tx)).toEqual(none);
          expect(await preview(tx)).toMatchObject({availableMinor:0,available:[]});
          await tx.query('ROLLBACK TO SAVEPOINT held');
          await tx.query('SAVEPOINT short');
          await recordPayoutSignal(tx,scope,{kind:'available',reference:randomUUID(),payableId,
            amountMinor:gross+credit-84-1,observedAt:cutoff});
          expect(await payout(tx)).toEqual(none);
          expect(await preview(tx)).toMatchObject({availableMinor:0,available:[]});
          await tx.query('ROLLBACK TO SAVEPOINT short');
          await recordPayoutSignal(tx,scope,{kind:'available',reference:randomUUID(),payableId,
            amountMinor:gross+credit-84,observedAt:cutoff});
        });
        const original={payableId,amountMinor,availabilityRef:payableId,subscriptionAllocationIds:ids};
        expect.soft(await withTx(db,payout)).toMatchObject({eligibleMinor:proceedsMinor,
          items:[{...original,adjustments:expect.arrayContaining(changes),proceedsMinor}]});
        expect.soft(await withTx(db,preview)).toMatchObject({availableMinor:proceedsMinor,requiresReview:false,
          available:[original]});
        const saved=await schedule();
        expect(saved).toMatchObject({netMinor:proceedsMinor});
        expect(await schedule()).toEqual(saved);
        expect(await idsFor(payableId)).toEqual(ids);
        expect(await withTx(db,payout)).toEqual({eligibleMinor:0,items:[]});
        expect(await earnings()).toMatchObject({eligibleMinor:0,portions:[],residuals:[{
          payableId,eligibleMinor:0,residualMinor:proceedsMinor,allocationIds:ids,
        }]});
        expect(await query('SELECT 1 FROM payout_items')).toHaveLength(3);
        expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
      });

    it('keeps a zero-net payout out when the reduction alone uses the original remainder',async()=>{
      const invoice=await issue(await enroll());
      await sell(2083,false,-106);
      expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:0});
      run();
      expect(await withTx(db,payout)).toEqual({eligibleMinor:0,items:[]});
      expect(await schedule()).toBeNull();
      expect(await query('SELECT 1 FROM payout_items')).toEqual([]);
    });

    it('backs the net increase when both a top-up and a reduction apply to one original sale',async()=>{
      const invoice=await issue(await enroll());
      const {payableId,order}=await sell(2520,false,300,-106);
      expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:437});
      const changes=await query(`SELECT id AS "adjustmentId",amount_minor AS "amountMinor"
        FROM maker_adjustments WHERE seller_order_id=$1 ORDER BY created_at`,[order]);
      expect(changes).toMatchObject([{amountMinor:238},{amountMinor:-84}]);
      run();
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:randomUUID(),payableId,
        amountMinor:2520+238-84,observedAt:cutoff}));
      expect(await withTx(db,payout)).toMatchObject({eligibleMinor:675,items:[{payableId,amountMinor:521,
        adjustments:expect.arrayContaining(changes),proceedsMinor:675}]});
      const saved=await schedule();
      expect(saved).toMatchObject({netMinor:675});
      expect(await schedule()).toEqual(saved);
      expect(await earnings()).toMatchObject({eligibleMinor:0,residuals:[{payableId,residualMinor:675,eligibleMinor:0}]});
      expect(await query('SELECT 1 FROM payout_items')).toHaveLength(3);
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    });

    it('checks the whole companion independently and requires uninterrupted backing for the entire increase',async()=>{
      const part=await changedSale(300);
      const whole=await sell(2520,false,-300);
      run();
      await withTx(db,async tx=>{
        await tx.query('SAVEPOINT companion');
        expect((await tx.query("UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1",[whole.order])).rowCount).toBe(1);
        expect(await preview(tx)).toMatchObject({requiresReview:true,availableMinor:0});
        await tx.query('ROLLBACK TO SAVEPOINT companion');
        await tx.query('SAVEPOINT interrupted');
        for (const [at,amountMinor] of [[cutoff,2757],[clock.now(),2758]] as const) {
          await recordPayoutSignal(tx,scope,{kind:'available',reference:randomUUID(),payableId:part.payableId,
            amountMinor,observedAt:at});
        }
        expect((await payout(tx))?.eligibleMinor??0).toBe(0);
        expect((await preview(tx)).available.some(p=>p.payableId===part.payableId)).toBe(false);
        await tx.query('ROLLBACK TO SAVEPOINT interrupted');
        await recordPayoutSignal(tx,scope,{kind:'available',reference:randomUUID(),payableId:part.payableId,
          amountMinor:2758,observedAt:cutoff});
      });
      const saved=await schedule();
      expect(saved).toMatchObject({netMinor:759+2282});
      expect(await schedule()).toEqual(saved);
      const frozen=await withTx(db,tx=>lockSources(tx,saved!.batchId,account,()=>clock.now(),false));
      expect(frozen.lines).toEqual(expect.arrayContaining([
        expect.objectContaining({payableId:part.payableId,proceedsMinor:759}),
        expect.objectContaining({payableId:whole.payableId,proceedsMinor:2282}),
      ]));
      expect(await earnings()).toMatchObject({eligibleMinor:0,portions:[]});
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    });
  });

  it('QA refuses a positive batch hiding a deficit on one sale',async()=>{
    const items=await deficitItems('2027-03-01T05:00:00Z');
    clock.set('2027-03-01T14:00:00Z');
    sb.clock.set(clock.now().toISOString());
    const batch=await reserve(items,undefined,undefined,'2027-03-01',true,new Date('2027-02-28T05:00:00Z'));
    expect(batch).toMatchObject({total:222,items:[{amount:162,adjustment:{amount:-840}},{amount:900}]});
    await freezeAccount(batch);
    await rejectEvidence();
  });

  it.each(['missing claim','wrong batch','other terms'] as const)('QA refuses an offset with %s',async problem=>{
    const item=await cost(3000);
    const debt=await debit();
    clock.set('2027-02-01T14:00:00Z');
    sb.clock.set(clock.now().toISOString());
    const batch=await reserve([item],debt,problem,runDate,true,cutoff);
    await freezeAccount(batch);
    expect(batch).toMatchObject({total:161,offset:840});
    await rejectEvidence();
  });

  it('QA shows the exact paid offset after the 043 settlement',async()=>{
    const items=[await cost(),{...await sell(900),amount:900}];
    const debt=await debit();
    clock.set('2027-02-01T14:00:00Z');
    sb.clock.set(clock.now().toISOString());
    const batch=await reserve(items,debt,undefined,runDate,true,cutoff);
    await freezeAccount(batch);
    const receipt=await observed(batch,(await readFrozen(batch)).itemsDigest);
    await receipt.reconcile();
    for (const view of await views()) expect(view).toMatchObject({availableMinor:0,batches:[{
      batchId:batch.batchId,state:'paid',providerRef:receipt.payoutRef,netMinor:261,offsetMinor:840,
      items:[{amountMinor:201},{amountMinor:900}],
    }]});
  });

  it.each(['remainder','companion'])('QA rejects a paid journal alone for the %s',async part=>{
    const remainder=await cost();
    const companion={...await sell(900),amount:900};
    const batch=await reservation([remainder,companion]);
    await freezeAccount(batch);
    const item=part==='remainder'?remainder:companion;
    await withTx(db,tx=>postJournal(tx,{
      economicEventKey:'payout-paid:'+item.payableId,kind:'payout_paid',sellerOrderId:item.order,currency:'USD',
      now:clock.now(),postings:[{account:'liability:maker_payable',ownerId:makerId,amountMinor:item.amount},
        {account:'asset:processor_clearing',amountMinor:-item.amount}],
    }));
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
    await rejectEvidence();
  });

  it('shows the exact $2.01 position and a whole companion when scheduled and paid',async()=>{
    const item=await cost();
    const whole={...await sell(900),amount:900};
    const batch=await reservation([item,whole]);
    await freezeAccount(batch);
    for (const state of ['scheduled','paid']) {
      let providerRef=null;
      if (state==='paid') {
        const receipt=await observed(batch,(await readFrozen(batch)).itemsDigest);
        await receipt.reconcile();
        providerRef=receipt.payoutRef;
      }
      for (const view of await views()) {
        expect(view).toMatchObject({availableMinor:0,batches:[{batchId:batch.batchId,state,netMinor:1101,providerRef,
          items:[{amountMinor:201,payableId:item.payableId},{amountMinor:900,payableId:whole.payableId}]}]});
        for (const {amount,payableId} of [item,whole]) {
          expect(view.lines).toContainEqual(expect.objectContaining({payableId,amountMinor:amount,state,
            reason:null,reviewAt:null,providerRef,batchId:batch.batchId}));
        }
      }
    }
    expect(await query('SELECT amount_minor FROM payables WHERE id=$1',[item.payableId])).toEqual([{amount_minor:2200}]);
    expect(await query('SELECT amount_minor FROM subscription_allocations')).toEqual([{amount_minor:1999}]);
    expect(await query('SELECT 1 FROM payout_execution_commands')).toHaveLength(1);
    const other=await api(sb,SANDBOX_IDS.people.makerB,'GET','/v1/maker/payouts');
    expect(MakerPayouts.parse(other.body)).toMatchObject({makerId:CATALOG_IDS.makers.b,lines:[],batches:[]});
  });

  it('keeps the $21.61 position separate from its signed $8.40 debit before and after settlement',async()=>{
    const {f,p,a}=await missingItem();
    const batch=await reservation([{order:f.orderId,payableId:p.id,amount:2161,ids:await idsFor(p.id),
      adjustment:{id:a.id,amount:a.amount_minor}}]);
    await freezeAccount(batch);
    for (const state of ['scheduled','paid']) {
      if (state==='paid') await (await observed(batch,(await readFrozen(batch)).itemsDigest)).reconcile();
      for (const view of await views()) expect(view).toMatchObject({availableMinor:0,
        lines:[{payableId:p.id,amountMinor:2161,state,batchId:batch.batchId}],
        adjustments:[{adjustmentId:a.id,amountMinor:-840,batchId:batch.batchId}],
        batches:[{state,netMinor:1321,items:[{payableId:p.id,amountMinor:2161},{adjustmentId:a.id,amountMinor:-840}]}]});
    }
  });

  it.each(['desk','lookalike','scope'])('keeps the %s hold on the batch alongside the allocation fence',async kind=>{
    const item=await cost();
    const batch=await reservation([item]);
    await freezeAccount(batch);
    const reviewAt='2027-02-02T05:00:00.000Z';
    if (kind==='desk') {
      const result=await api(sb,founderA,'POST',desk+'/safeguards',{payableId:item.payableId,
        risk:'imminent_financial_risk',evidenceRef:randomUUID(),reason:'Synthetic risk',reviewAt});
      expect(result.status).toBe(201);
    } else {
      const [{reason}]=await query("SELECT reason FROM payout_signals WHERE kind='hold'");
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',payableId:kind==='scope'?null:item.payableId,
        reason,reference:'subscription-allocation:'+randomUUID(),observedAt:clock.now(),
        ...(kind==='scope'?{reviewAt:new Date(reviewAt)}:{})}));
    }
    for (const view of await views()) expect(view).toMatchObject({availableMinor:0,
      lines:[{payableId:item.payableId,amountMinor:201,state:'held',reason:'financial_hold',nextAction:'review_hold',
        reviewAt:kind==='lookalike'?null:reviewAt}],
      batches:[{state:'held',reason:'financial_hold',nextAction:'review_hold'}]});
  });

  it.each(['missing account','different account','unbound','unsupported debit','unsettled paid event'])('refuses %s evidence',async problem=>{
    const item=await cost();
    if (problem==='unsupported debit') await unsupportedDebit(item);
    const batch=await reservation([item],problem!=='unbound');
    if (problem!=='missing account') await freezeAccount(batch,problem==='different account'?'other':account);
    const expectedCommands:{attempt_id:string}[]=[];
    if (problem==='unsettled paid event') {
      const digest=(await readFrozen(batch)).itemsDigest;
      const sent=await withTx(db,async tx=>{
        const {attemptId,exec}=await send(tx,batch,undefined,digest);
        await (await store.locked(tx,batch.batchId)).append({...store.identity(exec),attemptId,
          id:'provider:paid',kind:'paid',actor:'fake:test:'+account},clock.now());
        return attemptId;
      });
      expectedCommands.push({attempt_id:sent});
    }
    for (const response of await requests()) {
      expect(response.status).toBe(409);
      expect(response.body).not.toHaveProperty('lines');
    }
    expect(await query('SELECT attempt_id FROM payout_execution_commands')).toEqual(expectedCommands);
  });
});

describe('P06-12I · renewal after a sealed remainder',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setup();
  });
  afterEach(async()=>{await sb.app.close();});

  const proof=(provider=account)=>withTx(db,tx=>subscriptionResiduals(tx,scope,clock,provider));
  const march='2027-03-01T05:00:00Z';

  it.each([false,true])('uses only later sales once for the next invoice, paid=%s',async paid=>{
    const item=await cost();
    const batch=await reserve([item,{...await sell(900),amount:900}]);
    await freezeAccount(batch);
    const sealed={payableId:item.payableId,grossMinor:2200,allocatedMinor:1999,residualMinor:201,
      eligibleMinor:0,allocationIds:item.ids};
    expect(await proof()).toMatchObject({eligibleMinor:0,portions:[],residuals:[sealed]});
    if (paid) {
      const receipt=await observed(batch,await expectedDigest(batch));
      expect(await proof()).toBeNull(); // Sent, outcome still unknown to the ledger.
      await receipt.reconcile();
      await receipt.reconcile();
      expect(await proof()).toMatchObject({eligibleMinor:0,portions:[],residuals:[sealed]});
    }
    expect(await proof('other')).toBeNull();
    sb.clock.set('2027-02-08T15:00:00Z');
    const first=await sell(1998);
    const next=await issue(item.agreement,march);
    expect(await collect(next)).toMatchObject({status:'short',eligibleMinor:1998,shortfallMinor:1});
    expect(await idsFor(first.payableId)).toEqual([]);
    const last=await sell(900);
    const result=await collect(next);
    expect(result).toMatchObject({status:'settled',eligibleMinor:2898,remainingMinor:899,portions:[
      {payableId:first.payableId,amountMinor:1998,offsetMinor:0},
      {payableId:last.payableId,amountMinor:1,offsetMinor:0},
    ]});
    expect(await collect(next)).toEqual(result);
    expect(await idsFor(item.payableId)).toEqual(item.ids);
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(3);
    expect(await query('SELECT 1 FROM payout_settlements')).toHaveLength(paid?1:0);
    expect(await proof()).toMatchObject({eligibleMinor:899,portions:[{payableId:last.payableId,amountMinor:899}]});
  });

  it('keeps a settled missing-item debit with its own reservation and out of the new balance',async()=>{
    const {f,p,a}=await missingItem();
    const batch=await reserve([{order:f.orderId,payableId:p.id,amount:2161,ids:await idsFor(p.id),
      adjustment:{id:a.id,amount:a.amount_minor}}]);
    await freezeAccount(batch);
    const other=await sell(2200);
    const expected={eligibleMinor:2200,portions:[{payableId:other.payableId,amountMinor:2200}],residuals:[
      {payableId:p.id,grossMinor:4160,deductedMinor:840,allocatedMinor:1999,residualMinor:1321,
        adjustmentIds:[a.id],eligibleMinor:0},
    ]};
    expect(await proof()).toMatchObject(expected);
    await (await observed(batch,await expectedDigest(batch))).reconcile();
    expect(await proof()).toMatchObject(expected);
  });

  it.each(['unbound','missing account','wrong account','missing adjustment','offset','journal only'])(
    'keeps the scope in review for %s',async reason=>{
      if (reason==='missing adjustment') {
        const {f,p}=await missingItem();
        await freezeAccount(await reserve([{order:f.orderId,payableId:p.id,amount:2161,ids:await idsFor(p.id)}]));
      } else {
        const item=await cost(3000);
        const batch=await reserve([item],reason==='offset'?await debit():undefined,undefined,runDate,reason!=='unbound');
        if (reason!=='missing account') await freezeAccount(batch,reason==='wrong account'?'other':account);
        if (reason==='journal only') await withTx(db,tx=>postJournal(tx,{
          economicEventKey:'payout-paid:'+item.payableId,kind:'payout_paid',sellerOrderId:item.order,currency:'USD',
          now:clock.now(),postings:[{account:'liability:maker_payable',ownerId:makerId,amountMinor:item.amount},
            {account:'asset:processor_clearing',amountMinor:-item.amount}],
        }));
      }
      await sell(2200);
      expect(await proof()).toBeNull();
    });

  it.each([840,839])('requires the entire $8.40 debt to be recovered, offset=%i',async amountMinor=>{
    const item=await cost();
    const debt=await debit();
    const batch=await reserve([item,{...await sell(900),amount:900}],
      {...debt,claim:{...debt.claim,amountMinor}});
    await freezeAccount(batch);
    const receipt=await observed(batch,await expectedDigest(batch));
    expect(await proof()).toBeNull();
    await receipt.reconcile();
    await receipt.reconcile();
    expect(await query('SELECT proceeds_minor,offset_minor FROM payout_settlement_lines ORDER BY proceeds_minor'))
      .toEqual([{proceeds_minor:201,offset_minor:201},{proceeds_minor:900,offset_minor:amountMinor-201}]);
    expect(await query("SELECT 1 FROM journals WHERE kind='recovery_offset'")).toHaveLength(1);
    const other=await sell(2200);
    const invoice=await issue(item.agreement,march);
    if (amountMinor===839) {
      expect(await collect(invoice)).toEqual({status:'review',invoiceId:invoice});
      expect(await idsFor(other.payableId)).toEqual([]);
    } else {
      const result=await collect(invoice);
      expect(result).toMatchObject({status:'settled',eligibleMinor:2200,remainingMinor:201,
        portions:[{payableId:other.payableId,amountMinor:1999}]});
      expect(await collect(invoice)).toEqual(result);
      expect(await idsFor(item.payableId)).toEqual(item.ids);
      clock.advance(1000);
      await unsupportedDebit(item);
      expect(await proof()).toBeNull();
    }
  });

  it.each([840,839])('tracks a later recovery across two residual batches, offset=%i',async amountMinor=>{
    const item=await cost();
    const f=await prepare(sb,[{unitPriceMinor:1000,quantity:1},{unitPriceMinor:1000,quantity:3}]);
    await f.complete();
    const [p]=await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[f.orderId]);
    expect(p.amount_minor).toBe(4160);
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:p.id,
      payableId:p.id,observedAt:sb.clock.now(),amountMinor:p.amount_minor}));
    const whole={order:f.orderId,payableId:p.id,amount:4160};
    const first=await reserve([item,whole]);
    await freezeAccount(first);
    await (await observed(first,await expectedDigest(first))).reconcile();

    sb.clock.set('2027-02-08T15:00:00Z');
    const sale=await sell(3000);
    expect(await collect(await issue(item.agreement,march))).toMatchObject({status:'settled',remainingMinor:1001});
    sb.clock.set('2027-03-02T15:00:00Z');
    const refund=await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
      {eventId:randomUUID(),quantity:1,lineId:f.lineId});
    expect(refund.body.amountMinor).toBe(1060);
    await drain(sb);
    clock.set(sb.clock.now().toISOString());
    const [charge]=await query("SELECT id,provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[f.orderId]);
    const original={...scope,sellerOrderId:f.orderId,paymentAttemptId:charge.id,account,chargeRef:charge.provider_object_id};
    const claim={id:'reserve',actor:founderA,refundId:refund.body.refundId,authorizationRef:'terms',amountMinor};
    await withTx(db,tx=>applyRecovery(tx,original,{kind:'receivable',id:'debt',actor:founderA,refundId:claim.refundId},()=>clock.now()));
    await withTx(db,tx=>applyRecovery(tx,original,{...claim,kind:'authorized',method:'offset',id:'auth'},()=>clock.now()));

    clock.set('2027-03-08T15:00:00Z');
    const second=await reserve([{...sale,amount:1001,ids:await idsFor(sale.payableId)}],
      {scope:original,claim},undefined,'2027-03-08');
    await freezeAccount(second);
    const receipt=await observed(second,await expectedDigest(second));
    await receipt.reconcile();
    await receipt.reconcile();
    expect(await query('SELECT 1 FROM payout_settlements')).toHaveLength(2);
    expect(await query("SELECT sum(amount_minor)::int AS due FROM postings WHERE account='asset:maker_receivable'"))
      .toEqual([{due:840-amountMinor}]);
    expect(await query("SELECT 1 FROM subscription_exceptions")).toEqual([]);
    sb.clock.set('2027-03-09T15:00:00Z');
    const fresh=await sell(3600);
    const invoice=await issue(item.agreement,'2027-04-01T04:00:00Z');
    const result=await collect(invoice);
    if (amountMinor===839) {
      expect(result).toEqual({status:'review',invoiceId:invoice});
      expect(await idsFor(fresh.payableId)).toEqual([]);
    } else {
      expect(result).toMatchObject({status:'settled',eligibleMinor:3600,remainingMinor:601,
        portions:[{payableId:fresh.payableId,amountMinor:2999}]});
      expect(await collect(invoice)).toEqual(result);
      expect(await proof()).toMatchObject({eligibleMinor:601,portions:[{payableId:fresh.payableId,amountMinor:601}]});
      await unsupportedDebit(whole);
      expect(await proof()).toBeNull();
    }
  });

  it('rejects an unsupported debit hidden on a whole companion sale',async()=>{
    const item=await cost();
    const other={...await sell(900),amount:900};
    const adjustment=await unsupportedDebit(other);
    await freezeAccount(await reserve([item,{...other,adjustment}]));
    await sell(2200);
    expect(await proof()).toBeNull();
  });

  it('keeps a deficit on a used sale in review even when its mixed batch has a positive net',async()=>{
    const batch=await reserve(await deficitItems(march),undefined,undefined,'2027-03-01');
    expect(batch.total).toBe(222);
    await freezeAccount(batch);
    await sell(2200);
    expect(await proof()).toBeNull();
  });

  it('rechecks a refund committed during a capture wait after the remainder was paid',async()=>{
    const item=await cost();
    const batch=await reserve([item]);
    await freezeAccount(batch);
    await (await observed(batch,await expectedDigest(batch))).reconcile();
    await sell(2200);
    const invoice=await issue(item.agreement,march);
    const held=await db.connect();
    let pending:ReturnType<typeof collect>|undefined;
    try {
      await held.query('BEGIN');
      const {rows:[{id,pid}]}=await held.query(`SELECT id,pg_backend_pid() pid FROM payment_attempts
        WHERE seller_order_id=$1 AND status='succeeded' FOR UPDATE`,[item.order]);
      await requestRefund(held,{attemptId:id,sellerOrderId:item.order,remedyKey:randomUUID(),
        reason:'manual_refund',currency:'USD',amountMinor:1,now:sb.clock.now()});
      pending=collect(invoice);
      await vi.waitFor(async()=>expect(await query(
        'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).toHaveLength(1),{timeout:5000});
      await held.query('COMMIT');
      expect(await pending).toEqual({status:'review',invoiceId:invoice});
    } finally {
      await held.query('ROLLBACK');
      held.release();
      await pending;
    }
    await drain(sb);
    const [refund]=await query('SELECT id FROM refund_reservations WHERE seller_order_id=$1 AND settled_at IS NOT NULL',[item.order]);
    expect(await proof()).toBeNull();
    expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,refund.id,clock))).toHaveLength(1);
    expect(await collect(invoice)).toEqual({status:'review',invoiceId:invoice});
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(1);
  });
});

describe('P06-12H · reconcile frozen subscription remainders',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setup();
  });
  afterEach(async()=>{await sb.app.close();});

  it('preserves a full legacy digest without adding null allocation IDs',async()=>{
    const batch=await reserve([{...await sell(2200),amount:2200}]);
    expect((await readFrozen(batch)).itemsDigest).toBe(await expectedDigest(batch));
  });

  it('binds two settled slices in offset order and refuses a differently ordered receipt or new send',async()=>{
    const item=await cost(4200);
    expect(await collect(await issue(item.agreement,'2027-03-01T05:00:00Z'))).toMatchObject({remainingMinor:202});
    const ids=await idsFor(item.payableId);
    expect(ids).toHaveLength(2);
    const batch=await reserve([{...item,amount:202,ids}],undefined,undefined,'2027-03-01');
    await freezeAccount(batch);
    const reversed=await expectedDigest(batch,[{...batch.items[0],ids:[...ids].reverse()}]);
    const frozen=await readFrozen(batch);
    expect(frozen.itemsDigest).toBe(await expectedDigest(batch));
    expect(frozen.itemsDigest).not.toBe(reversed);
    await expect(readFrozen(batch,true)).rejects.toThrow('Subscription remainder dispatch disabled');
    const prior=await observed(batch,reversed);
    await expect(prior.reconcile()).rejects.toThrow('Settlement differs from authorized payout');
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
    expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toEqual([]);
  });

  it('reconciles a mixed payout and one offset despite a later hold, without touching gross earnings',async()=>{
    const item=await cost();
    const other={...await sell(900),amount:900};
    const batch=await reserve([item,other],await debit());
    await freezeAccount(batch);
    const expected=await expectedDigest(batch);
    expect(await readFrozen(batch)).toMatchObject({itemsDigest:expected,lines:[
      {payableId:item.payableId,proceedsMinor:201},{payableId:other.payableId,proceedsMinor:900},
    ]});
    const receipt=await observed(batch,expected);
    clock.advance(1000);
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',payableId:item.payableId,reference:randomUUID(),
      reason:'synthetic later review',observedAt:clock.now()}));
    expect((await readFrozen(batch)).itemsDigest).toBe(expected);
    await receipt.reconcile();
    await receipt.reconcile();
    expect(await query('SELECT attempt_id,payout_ref FROM payout_settlements')).toEqual([
      {attempt_id:receipt.attemptId,payout_ref:receipt.payoutRef}]);
    expect(await query('SELECT proceeds_minor,offset_minor FROM payout_settlement_lines ORDER BY proceeds_minor'))
      .toEqual([{proceeds_minor:201,offset_minor:201},{proceeds_minor:900,offset_minor:639}]);
    expect(await query('SELECT amount_minor FROM payables WHERE id=$1',[item.payableId])).toEqual([{amount_minor:2200}]);
    expect(await query('SELECT amount_minor FROM subscription_allocations')).toEqual([{amount_minor:1999}]);
    expect(await query("SELECT 1 FROM journals WHERE kind='recovery_offset'")).toHaveLength(1);
    expect(await query("SELECT amount_minor FROM payout_recovery_groups WHERE payout_ref=$1",[receipt.payoutRef]))
      .toEqual([{amount_minor:261}]);
    expect(await query("SELECT 1 FROM payout_execution_events WHERE event->>'kind'='sent'")).toHaveLength(1);
  });

  it('subtracts a missing item once as a separate sealed position',async()=>{
    const {f,p,a}=await missingItem();
    const item={order:f.orderId,payableId:p.id,amount:2161,ids:await idsFor(p.id),
      adjustment:{id:a.id,amount:a.amount_minor}};
    const batch=await reserve([item]);
    await freezeAccount(batch);
    const expected=await expectedDigest(batch);
    expect(await readFrozen(batch)).toMatchObject({itemsDigest:expected,lines:[{payableId:p.id,proceedsMinor:1321}]});
    await (await observed(batch,expected)).reconcile();
    expect(await query('SELECT proceeds_minor FROM payout_settlement_lines')).toEqual([{proceeds_minor:1321}]);
    expect(await query('SELECT amount_minor FROM payout_items ORDER BY position'))
      .toEqual([{amount_minor:2161},{amount_minor:-840}]);
  });

  it.each([false,true])('rejects an unsupported debit at freeze even if its journal balances, included=%s',async included=>{
    const item=await cost();
    const adjustment=await unsupportedDebit(item);
    const batch=await reserve([{...item,adjustment:included?adjustment:undefined}]);
    await freezeAccount(batch);
    await expect(readFrozen(batch)).rejects.toThrow('Unverified subscription payout correction');
  });

  it('refuses a missing or different frozen account',async()=>{
    const batch=await reserve([await cost()]);
    await expect(readFrozen(batch)).rejects.toThrow('Unverified subscription payout account');
    await freezeAccount(batch,'other');
    await expect(readFrozen(batch)).rejects.toThrow('Unverified subscription payout account');
    await expect(readFrozen(batch,false,'other')).rejects.toThrow();
  });
});

const changeVerified=async(tx:Tx,batch:Batch,provider=account)=>(await tx.query(
  'SELECT subscription_adjustments_match(b,$2) AS valid FROM payout_batches b WHERE b.id=$1',
  [batch.batchId,provider])).rows[0].valid;

describe('P06-12T · frozen subscription price changes',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setup();
  });
  afterEach(async()=>{await sb.app.close();});

  it.each([[300,759],[-300,283]])('settles the same sale once with a signed %i change',async(delta,proceeds)=>{
    const item=await changedSale(delta);
    const batch=await reserve([item]);
    await expect(readFrozen(batch,true)).rejects.toThrow('Subscription remainder dispatch disabled');
    expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    await withTx(db,tx=>settle(tx,batch));
    expect(await query('SELECT payable_id,proceeds_minor FROM payout_settlement_lines'))
      .toEqual([{payable_id:item.payableId,proceeds_minor:proceeds}]);
    expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(1);
  });

  it.each([300,-300])('requires the original charge to resolve at confirmation for %i',async delta=>{
    const item=await changedSale(delta);
    const batch=await reserve([item]);
    await withTx(db,async tx=>{
      const results=[];
      for (const time of ['NULL',"b.scheduled_at+interval '1 second'","o.confirmed_at-interval '1 millisecond'"]) {
        await tx.query('SAVEPOINT timing');
        expect((await tx.query(`UPDATE payment_attempts a SET resolved_at=${time}
          FROM seller_orders o,payout_batches b WHERE a.seller_order_id=o.id AND o.id=$1
            AND a.revision_settlement_id IS NULL AND b.id=$2`,[item.order,batch.batchId])).rowCount).toBe(1);
        results.push(await changeVerified(tx,batch));
        await tx.query('ROLLBACK TO SAVEPOINT timing');
      }
      expect(results).toEqual([false,false,false]);
      expect(await changeVerified(tx,batch)).toBe(true);
    });
  });

  it.each(['empty','complete'])('does not substitute a second %s original capture for a disputed sale',async kind=>{
    const item=await changedSale(300);
    const batch=await reserve([item]);
    await withTx(db,async tx=>{
      const id=randomUUID();
      const event={kind:'dispute',id,actor:founderA,disputeRef:randomUUID(),amountMinor:1};
      const {rows:[original]}=await tx.query(`INSERT INTO payout_recovery_events
        (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof)
        SELECT $2,id,seller_order_id,currency,$3,$4,$5,'{}' FROM payment_attempts
        WHERE seller_order_id=$1 AND revision_settlement_id IS NULL RETURNING payment_attempt_id`,
      [item.order,id,founderA,clock.now(),event]);
      expect(await changeVerified(tx,batch)).toBe(false);
      const ref='fake_duplicate_'+randomUUID();
      const {rows:[extra]}=await tx.query(`INSERT INTO payment_attempts
        (seller_order_id,attempt_no,operation_key,provider,provider_account,environment,provider_object_id,
         customer_ref,payment_method_ref,amount_minor,currency,status,created_at,dispatched_at,resolved_at,updated_at)
        SELECT seller_order_id,attempt_no+100,$2,provider,provider_account,environment,$3,customer_ref,
          payment_method_ref,amount_minor,currency,status,created_at,dispatched_at,resolved_at,updated_at
        FROM payment_attempts WHERE id=$1 RETURNING id,resolved_at`,[original.payment_attempt_id,randomUUID(),ref]);
      const {rows}=await tx.query(`SELECT p.account,p.owner_id AS "ownerId",p.amount_minor AS "amountMinor"
        FROM journals j JOIN postings p ON p.journal_id=j.id WHERE j.economic_event_key=$1`,
      ['capture:'+original.payment_attempt_id]);
      expect(rows.length).toBeGreaterThan(1);
      await ledger.postJournal(tx,{economicEventKey:'capture:'+extra.id,kind:'capture',sellerOrderId:item.order,
        currency:scope.currency,providerRef:ref,now:extra.resolved_at,postings:kind==='empty'?[]:rows});
      await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
      expect(await changeVerified(tx,batch)).toBe(false);
    });
  });

  it('requires the original capture split even with the right maker amount',async()=>{
    const write=ledger.postJournal;
    const writer=vi.spyOn(ledger,'postJournal').mockImplementation((tx,input)=>input.kind!=='capture'
      ? write(tx,input) : write(tx,{...input,postings:input.postings.map(p=>
        p.account===ledger.ACCOUNTS.processorClearing?{...p,ownerId:makerId}:p)}));
    let item;
    try {item=await changedSale(-300);}
    finally {writer.mockRestore();}
    const batch=await reserve([item]);
    await expect(withTx(db,tx=>settle(tx,batch))).rejects.toThrow('unverified subscription payout correction');
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
  });

  it.each([300,-300])('rejects an omitted adjustment for %i',async delta=>{
    const item=await changedSale(delta);
    const batch=await reserve([{...item,adjustment:undefined}]);
    await expect(withTx(db,tx=>settle(tx,batch))).rejects.toMatchObject({
      code:'23514',message:'unverified subscription payout correction'});
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
  });

  it('cannot put another sale’s top-up on an unrelated partial position',async()=>{
    const item=await cost(2520);
    const other=await sell(2520,false,300);
    const [adjustment]=await query("SELECT id,amount_minor AS amount FROM maker_adjustments WHERE seller_order_id=$1",
      [other.order]);
    expect(adjustment.amount).toBe(238);
    const batch=await reserve([{...item,adjustment}]);
    await expect(withTx(db,tx=>settle(tx,batch,'other sale'))).rejects.toThrow('unverified subscription payout correction');
  });

  it.each([300,-300])('checks account, evidence, commission and activation time for %i',async delta=>{
    const item=await changedSale(delta);
    const batch=await reserve([item]);
    await withTx(db,async tx=>{
      expect(await changeVerified(tx,batch,'other_fake_account')).toBe(false);
      for (const mismatch of [
        "UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1",
        "UPDATE order_revisions SET resolved_at=resolved_at+interval '1 second' WHERE seller_order_id=$1",
        "UPDATE seller_orders SET commission_bps=1000 WHERE id=$1",
        "UPDATE seller_orders SET service_fee_minor=service_fee_minor-1,tax_minor=tax_minor+1 WHERE id=$1",
        ...(delta>0 ? ["UPDATE payment_attempts SET status='unknown' WHERE seller_order_id=$1 AND revision_settlement_id IS NOT NULL"] : []),
      ]) {
        await tx.query('SAVEPOINT mismatch');
        expect((await tx.query(mismatch,[item.order])).rowCount).toBe(1);
        expect(await changeVerified(tx,batch),mismatch).toBe(false);
        await tx.query('ROLLBACK TO SAVEPOINT mismatch');
      }
      expect(await changeVerified(tx,batch)).toBe(true);
    });
  });

  it.each(['revision_topup','revision_reduction','refund_settled'])('rejects a balanced %s with the wrong posting owner',async kind=>{
    // Keep the actual activation, provider outcome, journal identity and amounts.
    // Only the cash or refund obligation posting now names a spurious owner.
    const write=ledger.postJournal;
    const writer=vi.spyOn(ledger,'postJournal').mockImplementation((tx,input)=>{
      if (input.kind!==kind) return write(tx,input);
      return write(tx,{...input,postings:input.postings.map(p=>p.account===ledger.ACCOUNTS.revisionUnapplied
        ? p : {...p,ownerId:makerId})});
    });
    let item;
    try {item=await changedSale(kind==='revision_topup'?300:-300);}
    finally {writer.mockRestore();}
    expect(await query(`SELECT FROM journals j JOIN postings p ON p.journal_id=j.id
      WHERE j.kind=$1 AND j.seller_order_id=$2 AND p.owner_id=$3`,[kind,item.order,makerId]))
      .toHaveLength(kind==='refund_settled'?2:1);
    const batch=await reserve([item]);
    await expect(withTx(db,tx=>settle(tx,batch))).rejects.toThrow('unverified subscription payout correction');
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
  });

  it('needs backing for the full increase through the freeze and ignores later changes',async()=>{
    const item=await changedSale(300);
    const batch=await reserve([item]);
    await withTx(db,async tx=>{
      for (const [ms,amountMinor,expected] of [[0,2757,false],[0,2758,true],[1,0,true]] as const) {
        await tx.query('SAVEPOINT signal');
        await recordPayoutSignal(tx,scope,{kind:'available',payableId:item.payableId,amountMinor,
          reference:randomUUID(),observedAt:new Date(+clock.now()+ms)});
        expect(await changeVerified(tx,batch)).toBe(expected);
        await tx.query('ROLLBACK TO SAVEPOINT signal');
      }
      for (const ms of [0,1]) {
        await tx.query('SAVEPOINT disputed');
        const id=randomUUID();
        const event={kind:'dispute',id,actor:founderA,disputeRef:randomUUID(),amountMinor:300};
        expect((await tx.query(`INSERT INTO payout_recovery_events
          (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof)
          SELECT $2,id,seller_order_id,currency,$3,$4,$5,'{}' FROM payment_attempts
          WHERE seller_order_id=$1 AND revision_settlement_id IS NOT NULL`,
          [item.order,id,founderA,new Date(+clock.now()+ms),event])).rowCount).toBe(1);
        expect(await changeVerified(tx,batch)).toBe(ms>0);
        await tx.query('ROLLBACK TO SAVEPOINT disputed');
      }
    });
  });
});

describe('P06-12F · exact residual settlement evidence in 043',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setup();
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

  it.each([true,false])('serializes competing paid and failed observations, paid first=%s',async paidFirst=>{
    const batch=await reserve([await cost()]);
    const sent=await withTx(db,tx=>send(tx,batch));
    const pay=(tx:Tx)=>settle(tx,batch,undefined,sent);
    const fail=(tx:Tx)=>tx.query(`INSERT INTO payout_execution_events
      (allocation_id,attempt_id,payout_ref,event,recorded_at) VALUES($1,$2,$3,$4,$5)`,
      [batch.batchId,sent.attemptId,sent.payoutRef,{...store.identity(sent.exec),attemptId:sent.attemptId,
        id:'provider:failed',kind:'failed',actor:'fake:test:'+account},sent.at]);
    const held=await db.connect();
    let pending:Promise<unknown>|undefined;
    try {
      await held.query('BEGIN');
      await (paidFirst?pay(held):fail(held));
      const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() AS pid');
      pending=withTx(db,async tx=>{if (paidFirst) await fail(tx); else await pay(tx);}).catch(error=>error);
      await vi.waitFor(async()=>expect(await query(
        'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).toHaveLength(1),{timeout:5000});
      await held.query('COMMIT');
      expect(await pending).toMatchObject({code:'23514',message:paidFirst?
        'subscription payout already settled':'unverified subscription payout execution'});
      expect(await query('SELECT 1 FROM payout_settlements')).toHaveLength(paidFirst?1:0);
      expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(paidFirst?1:0);
      expect(await query("SELECT 1 FROM payout_execution_events WHERE event->>'kind'='failed'")).toHaveLength(paidFirst?0:1);
    } finally {
      await held.query('ROLLBACK');
      held.release();
      await pending;
    }
  });

  it('settles a replacement only after failed, returned and reviewed evidence',async()=>{
    const batch=await reserve([await cost()]);
    await withTx(db,tx=>settle(tx,batch,'replacement'));
    expect(await query('SELECT 1 FROM payout_execution_commands')).toHaveLength(2);
    expect(await query('SELECT 1 FROM payout_settlements')).toHaveLength(1);
  });

  it.each([true,false])('requires the $8.40 missing item debit on its own sale, omitted=%s',async omitted=>{
    const {f,p,a}=await missingItem();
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

  it.each<OffsetCase>(['valid','missing terms','other terms','other refund','wrong requester'])(
    'matches the offset to the authorized refund and Finance actor (%s)',async receipt=>{
      const batch=await reserve([await cost(),{...await sell(900),amount:900}],await debit(),receipt);
      const result=withTx(db,tx=>settle(tx,batch));
      if (receipt==='valid') {
        await result;
        expect(await query('SELECT 1 FROM payout_settlements')).toHaveLength(1);
      } else {
        await expect(result).rejects.toMatchObject({code:'23514',message:'unverified subscription payout correction'});
        expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
        expect(await query("SELECT 1 FROM journals WHERE kind='recovery_offset'")).toEqual([]);
      }
    });

  it.each<DebtChange>(['unpaid','one cent','wrong asset owner','wrong payable account'])(
    'rejects an offset lacking the paid sale or full maker receivable (%s)',async change=>{
      const batch=await reserve([await cost(3000)],await debit(change),'valid');
      await expect(withTx(db,tx=>settle(tx,batch))).rejects.toMatchObject({
        code:'23514',message:'unverified subscription payout correction'});
      expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
      expect(await query("SELECT 1 FROM journals WHERE kind='recovery_offset'")).toEqual([]);
    });

  it('does not offset a refund already deducted from payout proceeds',async()=>{
    const item=await cost(3000);
    const f=await prepare(sb,[{unitPriceMinor:1000,quantity:1},{unitPriceMinor:1000,quantity:3}]);
    await f.complete();
    const [p]=await query('SELECT id FROM payables WHERE seller_order_id=$1',[f.orderId]);
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:p.id,
      payableId:p.id,observedAt:sb.clock.now(),amountMinor:4160}));
    const result=await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',{lineId:f.lineId});
    expect(result.body.amountMinor).toBe(1060);
    await drain(sb);
    const [adj]=await query('SELECT id,amount_minor FROM maker_adjustments WHERE seller_order_id=$1',[f.orderId]);
    const first=await reserve([{order:f.orderId,payableId:p.id,amount:4160,adjustment:{id:adj.id,amount:adj.amount_minor}}]);
    await withTx(db,tx=>settle(tx,first));
    expect(await query('SELECT proceeds_minor FROM payout_settlement_lines')).toEqual([{proceeds_minor:3320}]);

    clock.advance(7*86400_000);
    const batch=await reserve([item],await syntheticDebt(f.orderId,'already deducted'),'valid','2027-02-08');
    await expect(withTx(db,tx=>settle(tx,batch))).rejects.toMatchObject({
      code:'23514',message:'unverified subscription payout correction'});
    expect(await query('SELECT batch_id FROM payout_settlements')).toEqual([{batch_id:first.batchId}]);
    expect(await query("SELECT 1 FROM journals WHERE kind='recovery_offset'")).toEqual([]);
  });

  it('allows an authorized partial offset against the full receivable',async()=>{
    const item=await cost(3000);
    const debt=await debit();
    debt.claim.amountMinor=420;
    const batch=await reserve([item],debt);
    await withTx(db,tx=>settle(tx,batch));
    expect(await query("SELECT sum(amount_minor)::int AS due FROM postings WHERE account='asset:maker_receivable'"))
      .toEqual([{due:420}]);
    expect(await query('SELECT proceeds_minor,offset_minor FROM payout_settlement_lines'))
      .toEqual([{proceeds_minor:1001,offset_minor:420}]);
  });

  it('distributes one recovery offset in sealed order, including a zero cash line',async()=>{
    const item=await cost();
    const batch=await reserve([item,{...await sell(900),amount:900}],await debit());
    await expect(withTx(db,tx=>settle(tx,batch,'wrong collector'))).rejects.toMatchObject({code:'23514'});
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

async function beforeUpgrade(file:string,run:(sql:string)=>Promise<void>) {
  const owner=await createRunDatabase();
  db=createPool(owner.url);
  const dir=new URL('../../src/db/migrations/',import.meta.url);
  try {
    await db.query('CREATE TABLE schema_migrations(id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of (await readdir(dir)).filter(n=>n.endsWith('.sql')&&n<file).sort()) {
      const sql=await readFile(new URL(name,dir),'utf8');
      await withTx(db,async tx=>{
        await tx.query(sql);
        await tx.query('INSERT INTO schema_migrations(id) VALUES ($1)',[name]);
      });
    }
    await withTx(db,seedWorld);
    sb=await createSandbox({pool:db,clock:new FakeClock('2026-12-07T15:00:00Z')});
    try {
      await setup();
      await run(await readFile(new URL(file,dir),'utf8'));
    } finally {await sb.app.close();}
  } finally {
    await db.end();
    if (process.env.KEEP_TEST_DB==='1') await retainRunDatabase(owner.dbName,owner);
    else await dropRunDatabase(owner.dbName,owner);
  }
}

it('preserves a populated 042 reservation through rollback and upgrade, then settles it once',async()=>{
  const file='043_subscription_payout_settlements.sql';
  await beforeUpgrade(file,async sql=>{
    const batch=await reserve([await cost()]);
    const original=await query('SELECT * FROM payout_items');
    await expect(withTx(db,async tx=>{
      await tx.query(sql);
      throw Error('synthetic interruption');
    })).rejects.toThrow('synthetic interruption');
    await expect(withTx(db,tx=>settle(tx,batch))).rejects.toThrow('payable already allocated to subscription');
    expect(await query('SELECT * FROM payout_items')).toEqual(original);
    expect((await migrate(db))[0]).toBe(file);
    expect(await migrate(db)).toEqual([]);
    await withTx(db,tx=>settle(tx,batch));
    expect(await query('SELECT * FROM payout_items')).toEqual(original);
    expect(await query('SELECT proceeds_minor FROM payout_settlement_lines')).toEqual([{proceeds_minor:201}]);
  });
},120_000);

it('P06-12T · preserves an activated 043 reservation through rollback, upgrade and replay',async()=>{
  const file='045_subscription_order_changes.sql';
  await beforeUpgrade(file,async sql=>{
    const batch=await reserve([await changedSale(-300)]);
    const original=await query('SELECT * FROM payout_items ORDER BY position');
    expect(await withTx(db,tx=>changeVerified(tx,batch))).toBe(false);
    await expect(withTx(db,async tx=>{
      await tx.query(sql);
      expect(await changeVerified(tx,batch)).toBe(true);
      throw Error('synthetic interruption');
    })).rejects.toThrow('synthetic interruption');
    await expect(withTx(db,tx=>settle(tx,batch))).rejects.toThrow('unverified subscription payout correction');
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
    expect((await migrate(db))[0]).toBe(file);
    expect(await migrate(db)).toEqual([]);
    await withTx(db,tx=>settle(tx,batch));
    expect(await query('SELECT * FROM payout_items ORDER BY position')).toEqual(original);
    expect(await query('SELECT proceeds_minor FROM payout_settlement_lines')).toEqual([{proceeds_minor:283}]);
  });
},120_000);
