import { randomUUID } from 'node:crypto';
import { FinancePayouts, MakerPayouts, ScheduledPayoutRun } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding,
  previewSubscriptionFunding, materializeRenewal,
  collectRenewalEarnings, previewRenewalEarnings, reviewSubscriptionRefund,
} from '../../src/modules/payments/subscriptions';
import { requestRefund } from '../../src/modules/payments/refunds';

import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';

import { recordPayoutSignal, schedulePayout, recordPayoutCycle } from '../../src/modules/ledger/payouts';
import { lockPayoutScope } from '../../src/modules/ledger/payouts/inputs';
import { subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { applyRecovery } from '../../src/modules/ledger/recovery';

import { api, drain, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';
import { handoffCodeFor } from '../../src/modules/handoff/code';


let sb: Sandbox;
const account = 'acct_fake_platform';
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';
const { founderA, founderB, makerA } = SANDBOX_IDS.people;
const makerId = CATALOG_IDS.makers.a;
const marketId = SANDBOX_IDS.markets.pilot;
const policy = { agreementVersion:'v1', quote:{ taxBps:0, ttlMs:300_000, version:'test' } };
let db: Pool;
let clock: FakeClock;

async function enroll(grant=false, taxBps=0) {
  const scope = { marketId, makerId: grant ? makerId : null, offerRef:randomUUID(), reason:'synthetic' };
  const until = grant ? feb : '2028-01-01T05:00:00Z';
  const terms = {
    opensAt:jan, endsAt:until, qualifiesFrom:jan, qualifiesUntil:until,
    currency:'USD', regularMinor:2999,
    ...(grant ? { kind:'grant', freeMonths:1, grantStartsAt:feb, grantEndsAt:mar }
      : { kind:'paid', introMinor:1999, introMonths:3 }),
  };
  for (const action of ['draft','approve','publish']) {
    await withTx(db, tx => subscriptionOfferCommand(tx, action==='draft' ? founderA : founderB, clock,
      randomUUID(), { ...scope, action, ...(action==='draft' ? { terms, expectedVersion:0 } : { expectedVersion:1 }) }));
  }
  const p = { ...policy, quote:{ ...policy.quote, taxBps } };
  const quote = await withTx(db, tx => subscriptionQuote(tx, makerA, clock, p.quote, randomUUID()));
  const receipt = await withTx(db, tx => acceptSubscriptionQuote(tx, makerA, clock, p, randomUUID(), {
    quote, agreementVersion:p.agreementVersion, route:grant ? 'grant' : 'website', accepted:true,
  }));
  const { agreementId } = await enrollSubscription(db, makerA, clock, p, randomUUID(), {acceptanceId:receipt.id}, {
    mode:'fake', charge:async r => ({...r, outcome:'settled', evidenceRef:randomUUID(), decidedAt:r.startedAt}),
  });
  return { agreementId, receipt, p };
}

async function choose(agreementId:string, route:'website'|'earnings'|'cancel'|'revoke'='website', p=policy) {
  const choice = ['cancel','revoke'].includes(route) ? { agreementId, action:route } : { agreementId, action:'future', route };
  const preview = await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,p,choice));
  return withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,p,randomUUID(),{preview,accepted:true}));
}

function renew(agreementId:string, due=feb, p=policy) {
  return withTx(db,tx=>materializeRenewal(tx,agreementId,new Date(due),clock,p));
}

const scope = {marketId,makerId,currency:'USD'};
const query = async (sql:string, args:unknown[]=[]) => (await db.query(sql,args)).rows;
const collect = (id:string,p=policy) => withTx(db,tx=>collectRenewalEarnings(tx,id,clock,p,account));
const preview = (id:string) => withTx(db,tx=>previewRenewalEarnings(tx,id,clock,policy,account));

async function issue(route:'website'|'earnings'='earnings', tax=0) {
  const {agreementId,p} = await enroll(false,tax);
  await choose(agreementId,route,p);
  clock.set(feb);
  const invoice = await renew(agreementId,feb,p);
  if (invoice.status!=='issued') throw Error(invoice.status);
  return {...invoice,p};
}

async function sell(amount:number, handoff=true, other=false, releasedAt?:Date) {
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
  const order = await placeConfirmedOrder(sb,buyer1,{ makerId:saleScope.makerId,makerPersonId:personId,
    listingVersionId:version,expectedTotalMinor:priceMinor+Math.round(priceMinor*0.06) }).catch(e=>{ throw Error('sale '+amount+' '+e.message); });
  if (handoff) {
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET,order);
    expect((await api(sb,personId,'POST',`/v1/orders/${order}/handoffs/code`,{code})).status).toBe(200);
  }
  const [row] = await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[order]);
  expect(row.amount_minor).toBe(amount);
  const payableId:string = row.id;
  await withTx(db,tx=>recordPayoutSignal(tx,saleScope,{ kind:'available',reference:randomUUID(),
    payableId,observedAt:releasedAt ?? sb.clock.now(),amountMinor:amount }));
  return {order,payableId};
}


import { runDueJobs } from '../../src/platform/jobs';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { sandboxBatchPayouts, recordPayoutDestination } from '../../src/modules/ledger/execution/bridge';
import { inspectPayout, inspectSubscriptionPayout, recordSubscriptionCycle, type CycleVersion } from '../../src/modules/ledger/payouts';

const runDate='2027-02-01';
const runAt='2027-02-01T14:00:00Z';
const beforeDue='2027-02-01T04:59:59.000Z';
const premium:CycleVersion={version:'weekly1',plan:'premium',cadence:'weekly',anchor:runDate,
  effectiveAt:new Date(jan),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1};
const basic:CycleVersion={...premium,version:'basic1',plan:'basic',cadence:'fortnightly',anchor:'2027-02-05',
  effectiveAt:new Date(deadline)};
const schedule=(tx:Tx)=>schedulePayout(tx,scope,runDate,()=>clock.now(),undefined,account);
const seal=()=>withTx(db,schedule);
const command=(allocationId:string,replaces:string|null=null)=>({allocationId,attemptId:randomUUID(),replaces});

let fake:FakePayoutProvider;
const bridge=()=>sandboxBatchPayouts(sb.deps,fake);
const tick=async()=>{ sb.clock.advance(300001); await runDueJobs(sb.deps,bridge().handlers); };
async function waiting<T>(first:Tx,pending:Promise<T>) {
  const {rows:[{pid}]}=await first.query('SELECT pg_backend_pid() pid');
  await vi.waitFor(async()=>expect(await query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid]))
    .not.toHaveLength(0));
  await first.query('COMMIT');
  return pending;
}

async function raceSend<T>(invoiceId:string,renewalFirst:boolean,
  table:'payout_execution_events'|'payout_execution_commands',send:()=>Promise<T>) {
  const tx=await db.connect();
  try {
    await tx.query('BEGIN');
    if (renewalFirst) {
      expect(await collectRenewalEarnings(tx,invoiceId,clock,policy,account)).toMatchObject({status:'short',eligibleMinor:0});
      return await waiting(tx,send());
    }
    // Stop the Finance transaction at its final insert while it owns the
    // maker lock. Confirm the renewal is actually blocked behind that writer.
    await tx.query('LOCK TABLE '+table+' IN SHARE MODE');
    const {rows:[{pid}]}=await tx.query('SELECT pg_backend_pid() pid');
    const sending=send();
    const writer=await vi.waitFor(async()=>{
      const locked=await query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE $2',
        [pid,'%INSERT INTO '+table+'%']);
      expect(locked).toHaveLength(1);
      return locked[0].pid;
    },{timeout:5000});
    const renewing=collect(invoiceId);
    await vi.waitFor(async()=>expect(await query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[writer]))
      .not.toHaveLength(0),{timeout:5000});
    await tx.query('COMMIT');
    const [result,paid]=await Promise.all([sending,renewing]);
    expect(paid).toMatchObject({status:'short',eligibleMinor:0});
    return result;
  } finally {await tx.query('ROLLBACK');tx.release();}
}

describe('P06-12 · payout and subscription serialization',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setupPayment(sb,SANDBOX_IDS.people.buyer1);
    clock=new FakeClock(jan);
    fake=new FakePayoutProvider(account);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
    await withTx(db,tx=>recordPayoutDestination(tx,scope,{provider:'fake',environment:'test',
      destination:'fake_a',account,reference:randomUUID(),observedAt:clock.now(),verified:true}));
    await withTx(db,tx=>recordPayoutCycle(tx,scope,premium));
  });
  afterEach(async()=>{await sb.app.close();});

  describe('P06-12J · maker and Finance payout previews',()=>{
    const desk='/v1/ops/markets/'+marketId+'/makers/'+makerId+'/payouts';
    const effects=()=>query(`SELECT
      (SELECT count(*) FROM subscription_invoices) AS invoices,
      (SELECT count(*) FROM subscription_attempts) AS attempts,
      (SELECT count(*) FROM subscription_allocations) AS deductions,
      (SELECT count(*) FROM subscription_events) AS events,
      (SELECT count(*) FROM journals) AS journals,
      (SELECT count(*) FROM payout_signals) AS signals,
      (SELECT count(*) FROM payout_batches) AS batches,
      (SELECT count(*) FROM payout_execution_commands) AS commands`);

    async function checkViews(payableId:string,amount:number) {
      sb.clock.set(clock.now().toISOString());
      const before=await effects();
      const provider=await withTx(db,tx=>inspectPayout(tx,scope,runDate,()=>clock.now(),account));
      const maker=await api(sb,makerA,'GET','/v1/maker/payouts');
      const finance=await api(sb,founderA,'GET',desk);
      expect({maker:MakerPayouts.safeParse(maker.body).success,finance:FinancePayouts.safeParse(finance.body).success})
        .toEqual({maker:true,finance:true});
      const line={payableId,state:amount?'available':'held',reason:amount?null:'reconciliation'};
      expect(provider).toMatchObject({availableMinor:amount,requiresReview:!amount,lines:[line]});
      const expected={status:200,body:{availableMinor:amount,scheduleReason:amount?null:'finance_review',
        nextRun:{runDate},lines:[{...line,nextAction:amount?'await_run':'finance_review'}],batches:[]}};
      expect(maker).toMatchObject(expected);
      expect(finance).toMatchObject(expected);
      expect(maker.body).not.toHaveProperty('safeguards');
      expect(finance.body.safeguards).toEqual([]);
      expect(await effects()).toEqual(before);
    }

    it.each([false,true])('holds due earnings without issuing or collecting an invoice, issued=%s',async issued=>{
      const {agreementId}=await enroll();
      await choose(agreementId,'earnings');
      const {payableId}=await sell(2200);
      clock.set(beforeDue);
      await checkViews(payableId,2200);
      clock.set(feb);
      if (issued) expect(await renew(agreementId)).toMatchObject({status:'issued'});
      await checkViews(payableId,0);
      expect(await seal()).toBeNull();
      expect(await query("SELECT 1 FROM subscription_invoices WHERE kind='renewal'")).toHaveLength(issued?1:0);
      expect(await query('SELECT 1 FROM subscription_allocations')).toEqual([]);
      expect(await query('SELECT 1 FROM payout_batches')).toEqual([]);
    });

    describe('P06-12AD · cancellation cost after an earnings renewal',()=>{
      const nextRun='2027-02-08';
      async function refundDiscount(order:string) {
        const {buyer1}=SANDBOX_IDS.people;
        const url='/v1/orders/'+order;
        const {body:{changeId}}=await api(sb,buyer1,'POST',url+'/changes',{expectedVersion:1,note:'Synthetic'});
        const {body:{revisionId,version}}=await api(sb,makerA,'POST',url+'/revisions',
          {expectedVersion:1,changeId,deltaMinor:-300});
        for (const actor of [buyer1,makerA]) {
          expect((await api(sb,actor,'POST',url+'/revisions/'+revisionId+'/votes',
            {expectedVersion:version,decision:'approve'})).status).toBe(200);
        }
        await drain(sb);
        expect(await query('SELECT state FROM order_revisions WHERE id=$1',[revisionId])).toEqual([{state:'activated'}]);
        sb.clock.advance(1);
      }

      async function cancelSale(discount:boolean, lateRefund=false) {
        const canceled=await sell(1512,false);
        sb.clock.advance(1);
        if (discount) await refundDiscount(canceled.order);
        const [{version}]=await query('SELECT version FROM seller_orders WHERE id=$1',[canceled.order]);
        expect(await api(sb,makerA,'POST','/v1/orders/'+canceled.order+'/maker-cancel',
          {expectedVersion:version,reason:'Synthetic cancellation',disposition:'waste'})).toMatchObject({status:200});
        if (lateRefund) sb.clock.set('2027-02-07T05:00:00Z'); // Weekly cutoff, before the February 8 run.
        await drain(sb);
        const [fee]=await query(`SELECT id,reason,amount_minor FROM maker_adjustments
          WHERE seller_order_id=$1 AND reason='unrecovered_processor_cost'`,[canceled.order]);
        expect(fee).toMatchObject({reason:'unrecovered_processor_cost',amount_minor:-85});
        const refunds=await query('SELECT amount_minor,settled_at FROM refund_reservations WHERE seller_order_id=$1 ORDER BY created_at',
          [canceled.order]);
        expect(refunds.map(r=>r.amount_minor)).toEqual(discount?[300,1608]:[1908]);
        expect(refunds.every(r=>r.settled_at!==null)).toBe(true);
        if (discount) expect(refunds[0].settled_at.getTime()).toBeLessThan(refunds[1].settled_at.getTime());
        return {canceled,feeId:fee.id};
      }

      async function afterRenewal(prior=1999, fresh=1512, options:{discount?:boolean; lateRefund?:boolean; extraFee?:boolean}={}) {
        const {invoiceId,agreementId}=await issue();
        const old=await sell(prior);
        expect(await collect(invoiceId)).toMatchObject({status:'settled',remainingMinor:prior-1999,
          portions:[{payableId:old.payableId,amountMinor:1999}]});

        // The later orders occur after the first renewal and before the next weekly cutoff.
        sb.clock.set(feb);
        const sale=await sell(fresh);
        const {canceled,feeId}=await cancelSale(!!options.discount,options.lateRefund);
        if (options.extraFee) await cancelSale(false);
        sb.clock.set(nextRun+'T06:00:00Z');
        return {old,sale,canceled,feeId,agreementId};
      }

      async function statements() {
        const before=await effects();
        const maker=await api(sb,makerA,'GET','/v1/maker/payouts');
        const finance=await api(sb,founderA,'GET',desk);
        expect([maker.status,finance.status]).toEqual([200,200]);
        expect(await effects()).toEqual(before);
        return [MakerPayouts.parse(maker.body),FinancePayouts.parse(finance.body)];
      }

      it.each([false,true])('reserves just the later whole sale less the verified fee once on both statements and Finance replay (discount %s)',async discount=>{
        const {old,sale,canceled,feeId}=await afterRenewal(1999,1512,{discount});
        const before=await statements();
        const idempotencyKey=randomUUID();
        const reserve=()=>api(sb,founderA,'POST','/v1/ops/payout-runs',
          {action:'schedule',makerId,runDate:nextRun},{idempotencyKey});
        const scheduled=await reserve();
        expect({views:before.map(v=>[v.availableMinor,v.scheduleReason]),status:scheduled.status})
          .toEqual({views:[[1427,null],[1427,null]],status:200});
        const batch=ScheduledPayoutRun.parse(scheduled.body);
        expect(batch).toMatchObject({...scope,state:'scheduled',runDate:nextRun,netMinor:1427});
        expect(await reserve()).toMatchObject({status:200,body:batch,headers:{'idempotent-replayed':'true'}});
        const after=await statements();
        for (const view of [...before,...after]) {
          const booked=after.includes(view);
          const batchId=booked?batch.batchId:null;
          expect(view.availableMinor).toBe(booked?0:1427);
          expect(view.lines).toContainEqual(expect.objectContaining({payableId:old.payableId,state:'held',batchId:null}));
          expect(view.lines).toContainEqual(expect.objectContaining({payableId:sale.payableId,amountMinor:1512,
            state:booked?'scheduled':'available',batchId}));
          expect(view.lines).toContainEqual(expect.objectContaining({payableId:canceled.payableId,amountMinor:0,state:'reversed',batchId:null}));
          const fee={orderId:canceled.order,adjustmentId:feeId,reason:'unrecovered_processor_cost',
            amountMinor:-85,batchId,includedInPreview:!booked};
          if (discount) {
            const history={orderId:canceled.order,adjustmentId:expect.any(String),batchId:null};
            expect([...view.adjustments].sort((a,b)=>a.amountMinor-b.amountMinor)).toEqual([
              {...history,reason:'order_change',amountMinor:-238,includedInPreview:false},fee,
              {...history,reason:'order_change_reversed',amountMinor:238},
            ]);
          } else expect(view.adjustments).toEqual([fee]);
        }
        expect(await query('SELECT payable_id,amount_minor FROM subscription_allocations'))
          .toEqual([{payable_id:old.payableId,amount_minor:1999}]);
        expect(await query('SELECT id,net_minor,item_count FROM payout_batches'))
          .toEqual([{id:batch.batchId,net_minor:1427,item_count:2}]);
        expect(await query('SELECT payable_id,adjustment_id,amount_minor,subscription_allocation_ids FROM payout_items ORDER BY position'))
          .toEqual([{payable_id:sale.payableId,adjustment_id:null,amount_minor:1512,subscription_allocation_ids:null},
            {payable_id:null,adjustment_id:feeId,amount_minor:-85,subscription_allocation_ids:null}]);
        expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
      });

      it.each([false,true])('rechecks the fee after reservation and settles only the whole sale once through the fake bridge (discount %s)',async discount=>{
        const {sale,canceled}=await afterRenewal(1999,1512,{discount});
        const finance=bridge();
        const batch=await finance.scheduleWithResiduals(founderA,scope,nextRun);
        expect(batch).toMatchObject({netMinor:1427});
        if (discount) expect(await withTx(db,tx=>subscriptionResiduals(tx,scope,sb.clock,account))).toBeNull();
        const send=command(batch!.batchId);
        sb.clock.set(batch!.runAt.toISOString());
        const key=await finance.queue(founderA,send);
        const holdRef=randomUUID();
        await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',reference:holdRef,payableId:canceled.payableId,
          observedAt:sb.clock.now(),reason:'synthetic'}));
        await tick();
        expect(fake.lookup(key)).toBeUndefined();
        await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'release',reference:randomUUID(),holdRef,
          observedAt:sb.clock.now(),reason:'resolved'}));
        await tick();
        expect(fake.lookup(key)?.instruction).toMatchObject({...send,amountMinor:1427});
        fake.report(key,{id:randomUUID(),kind:'paid'});
        const settle=()=>finance.reconcile(founderA,send.attemptId);
        await settle();
        await settle();
        expect(await query('SELECT payable_id,proceeds_minor FROM payout_settlement_lines'))
          .toEqual([{payable_id:sale.payableId,proceeds_minor:1427}]);
        expect(await query("SELECT economic_event_key FROM journals WHERE kind='payout_paid'"))
          .toEqual([{economic_event_key:'payout-paid:'+sale.payableId}]);
      });

      it('sends a whole sale less both verified fees when only one cancellation had a discount',async()=>{
        const {sale}=await afterRenewal(1999,1512,{discount:true,extraFee:true});
        const finance=bridge();
        const batch=await finance.scheduleWithResiduals(founderA,scope,nextRun);
        expect(batch).toMatchObject({netMinor:1342});
        expect(await query('SELECT payable_id,amount_minor FROM payout_items ORDER BY position')).toEqual([
          {payable_id:sale.payableId,amount_minor:1512},
          {payable_id:null,amount_minor:-85},{payable_id:null,amount_minor:-85},
        ]);
        sb.clock.set(batch!.runAt.toISOString());
        const send=command(batch!.batchId);
        const key=await finance.queue(founderA,send);
        await tick();
        expect(fake.lookup(key)?.instruction).toMatchObject({...send,amountMinor:1342});
      });

      it.each(['partial sale','held partial','held fee','prior refund','renewal due',
        'discount with partial sale','discount on hold','discount with renewal due','discount with late refund'] as const)('keeps %s in review',async fault=>{
        const partial=fault==='partial sale' || fault==='held partial' || fault==='discount with partial sale';
        const discount=fault.startsWith('discount');
        const due=fault==='renewal due' || fault==='discount with renewal due';
        const {old,canceled,agreementId}=await afterRenewal(partial?2000:1999,due?2200:1512,
          {discount,lateRefund:fault==='discount with late refund'});
        let date=nextRun;
        if (fault==='held fee' || fault==='held partial' || fault==='discount on hold') {
          const payableId=fault==='held partial'?old.payableId:canceled.payableId;
          await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',reference:randomUUID(),payableId,
            observedAt:sb.clock.now(),reason:'synthetic'}));
        } else if (fault==='prior refund') {
          const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[old.order]);
          await withTx(db,tx=>requestRefund(tx,{attemptId,sellerOrderId:old.order,amountMinor:1,
            currency:'USD',reason:'manual_refund',remedyKey:randomUUID(),now:sb.clock.now()}));
        } else if (due) {
          date='2027-03-01';
          sb.clock.set(mar);
          clock.set(mar);
          const invoice=await renew(agreementId,mar);
          if (invoice.status!=='issued') throw Error(invoice.status);
          expect(await preview(invoice.invoiceId)).toMatchObject({status:'review'});
          expect(await collect(invoice.invoiceId)).toMatchObject({status:'review'});
        }
        for (const view of await statements()) {
          expect(view).toMatchObject({availableMinor:0,scheduleReason:'finance_review',batches:[]});
          expect(view.adjustments).toHaveLength(discount?3:1);
          for (const a of view.adjustments) {
            expect(a.batchId).toBeNull();
            if (a.reason==='order_change_reversed') expect(a).not.toHaveProperty('includedInPreview');
            else expect(a).toMatchObject({includedInPreview:false});
          }
        }
        expect(await bridge().scheduleWithResiduals(founderA,scope,date)).toBeNull();
        expect(await query('SELECT 1 FROM payout_items')).toEqual([]);
        expect(await query('SELECT payable_id,amount_minor FROM subscription_allocations'))
          .toEqual([{payable_id:old.payableId,amount_minor:1999}]);
      });
    });

    it('keeps a consumed sale held after its allocation signal is released',async()=>{
      const {invoiceId}=await issue();
      const {payableId}=await sell(2200);
      const receipt=await collect(invoiceId);
      expect(receipt).toMatchObject({status:'settled',remainingMinor:201});
      const [{reference}]=await query("SELECT reference FROM payout_signals WHERE kind='hold'");
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'release',reference:'test',holdRef:reference,
        observedAt:clock.now(),reason:'synthetic'}));
      await checkViews(payableId,0);
      expect(await seal()).toBeNull();
      expect(await collect(invoiceId)).toEqual(receipt);
    });

    it.each(['short','website','revoke'] as const)('keeps a payable available after %s',async mode=>{
      const {agreementId}=await issue(mode==='website'?'website':'earnings');
      if (mode==='revoke') await choose(agreementId,'revoke');
      const amount=mode==='short'?900:2200;
      const {payableId}=await sell(amount);
      await checkViews(payableId,amount);
      const batch=await seal();
      expect(batch).toMatchObject({netMinor:amount});
      expect(await seal()).toEqual(batch);
      for (const [actor,path] of [[makerA,'/v1/maker/payouts'],[founderA,desk]]) {
        const response=await api(sb,actor,'GET',path);
        (actor===makerA?MakerPayouts:FinancePayouts).parse(response.body);
        expect(response).toMatchObject({status:200,body:{availableMinor:0,
          lines:[{payableId,state:'scheduled',batchId:batch!.batchId}],batches:[{batchId:batch!.batchId}]}});
      }
      expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(1);
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    });

    it('preserves a genuine Finance hold alongside a renewal review',async()=>{
      await issue();
      const due=await sell(2200);
      const risk=await sell(900);
      sb.clock.set(feb);
      const reviewAt='2027-02-01T10:00:00.000Z';
      const hold=await api(sb,founderA,'POST',desk+'/safeguards',{payableId:risk.payableId,
        risk:'imminent_financial_risk',evidenceRef:randomUUID(),reason:'Synthetic risk',reviewAt});
      expect(hold.status).toBe(201);
      const actual={payableId:risk.payableId,state:'held',reason:'financial_hold'};
      const renewal={payableId:due.payableId,state:'held',reason:'reconciliation'};
      const provider=await withTx(db,tx=>inspectPayout(tx,scope,runDate,()=>clock.now(),account));
      expect(provider.lines).toEqual(expect.arrayContaining([expect.objectContaining(actual),expect.objectContaining(renewal)]));
      const maker=MakerPayouts.parse((await api(sb,makerA,'GET','/v1/maker/payouts')).body);
      const finance=FinancePayouts.parse((await api(sb,founderA,'GET',desk)).body);
      for (const view of [maker,finance]) {
        expect(view).toMatchObject({availableMinor:0,scheduleReason:'finance_review'});
        expect(view.lines).toContainEqual(expect.objectContaining({...actual,reviewAt,nextAction:'review_hold'}));
        expect(view.lines).toContainEqual(expect.objectContaining({...renewal,reviewAt:null,nextAction:'finance_review'}));
      }
      expect(finance.safeguards).toMatchObject([{holdId:hold.body.holdId,payableId:risk.payableId}]);
      expect(maker).not.toHaveProperty('safeguards');
    });

    it('rejects a public preview when its observed window expires during the coverage check',async()=>{
      const {agreementId}=await enroll();
      await choose(agreementId,'earnings');
      await sell(2200);
      clock.set(beforeDue);
      const held=await db.connect();
      try {
        await held.query('BEGIN');
        await held.query('LOCK TABLE subscription_consents IN ACCESS EXCLUSIVE MODE');
        const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() pid');
        const pending=withTx(db,tx=>inspectPayout(tx,scope,runDate,()=>clock.now(),account)).then(()=>null,e=>e);
        await vi.waitFor(async()=>expect(await query(
          'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).toHaveLength(1),{timeout:5000});
        clock.set(feb);
        await held.query('COMMIT');
        expect(await pending).toMatchObject({code:'payout_subscription_changed'});
        expect(await query('SELECT 1 FROM payout_batches')).toEqual([]);
      } finally {await held.query('ROLLBACK');held.release();}
    });

    async function waitingView(role:string, blocker:string, at:string) {
      const held=await db.connect();
      try {
        await held.query('BEGIN');
        if (blocker==='consent') await held.query('LOCK TABLE subscription_consents IN ACCESS EXCLUSIVE MODE');
        else if (blocker==='sale') await held.query('SELECT id FROM seller_orders WHERE maker_id=$1 FOR UPDATE',[makerId]);
        else await held.query("SELECT id FROM role_grants WHERE person_id=$1 AND role='FIN' FOR UPDATE",[founderA]);
        const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() pid');
        const pending=role==='maker'?api(sb,makerA,'GET','/v1/maker/payouts'):api(sb,founderA,'GET',desk);
        await vi.waitFor(async()=>expect(await query(
          `SELECT 1 FROM pg_stat_activity a WHERE $1=ANY(pg_blocking_pids(a.pid)) AND ($2 OR EXISTS (
             SELECT FROM pg_locks w WHERE w.pid=a.pid AND NOT w.granted AND w.relation='subscription_consents'::regclass))
           AND EXISTS (SELECT FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='advisory' AND l.granted)`,
          [pid,blocker!=='consent'])).toHaveLength(1),{timeout:5000});
        sb.clock.set(at);
        await held.query('COMMIT');
        const response=await pending;
        expect(response.status).toBe(200);
        return (role==='maker'?MakerPayouts:FinancePayouts).parse(response.body);
      } finally {await held.query('ROLLBACK');held.release();}
    }

    it.each([
      ['maker','consent'], ['finance','consent'], ['finance','authority'],
    ])('P06-12L rechecks renewal priority after the maker lock, %s waiting on %s',async (role,blocker)=>{
      const {agreementId}=await enroll();
      await choose(agreementId,'earnings');
      const {payableId}=await sell(2200);
      sb.clock.set(beforeDue);
      const before=await effects();
      const view=await waitingView(role,blocker,feb);
      expect(view).toMatchObject({availableMinor:0,scheduleReason:'finance_review',
        lines:[{payableId,state:'held',reason:'reconciliation',nextAction:'finance_review'}],batches:[]});
      expect(await effects()).toEqual(before);
    });

    it.each(['maker','finance'])('P06-12L QA rebuilds a run after a sale wait spans a cycle transition, %s',async role=>{
      const {payableId}=await sell(2200);
      await withTx(db,tx=>recordPayoutCycle(tx,scope,basic));
      sb.clock.set(beforeDue);
      const before=await effects();
      const view=await waitingView(role,'sale',deadline);
      expect(view).toMatchObject({availableMinor:2200,cycle:{version:basic.version},nextCycle:null,
        nextRun:{runDate:basic.anchor,cutoffAt:deadline},lines:[{payableId,state:'available',nextAction:'await_run'}]});
      expect(await effects()).toEqual(before);
    });

    it.each(['maker','finance'])('P06-12L keeps the hold and release in the same preview, %s',async role=>{
      const {agreementId}=await enroll();
      await choose(agreementId,'earnings');
      const {payableId}=await sell(2200);
      sb.clock.set(beforeDue);
      const reference=randomUUID();
      const releaseAt='2027-02-01T04:59:59.500Z';
      const reviewAt='2027-02-01T10:00:00.000Z';
      await withTx(db,async tx=>{
        await recordPayoutSignal(tx,scope,{kind:'hold',payableId,reference,reason:'synthetic',
          observedAt:sb.clock.now(),reviewAt:new Date(reviewAt)});
        await recordPayoutSignal(tx,scope,{kind:'release',reference:randomUUID(),holdRef:reference,
          reason:'synthetic',observedAt:new Date(releaseAt)});
      });
      const view=await waitingView(role,'consent',releaseAt);
      expect(view).toMatchObject({availableMinor:0,lines:[{payableId,state:'held',reason:'financial_hold',
        reviewAt,nextAction:'review_hold'}]});
      clock.set(releaseAt);
      await checkViews(payableId,2200);
    });

    it.each(['maker','finance'])('reads the due instant after waiting for the payout lock, %s',async role=>{
      const {agreementId}=await enroll();
      await choose(agreementId,'earnings');
      const {payableId}=await sell(2200);
      sb.clock.set(beforeDue);
      const held=await db.connect();
      try {
        await held.query('BEGIN');
        await lockPayoutScope(held,scope);
        const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() pid');
        const pending=role==='maker'?api(sb,makerA,'GET','/v1/maker/payouts'):api(sb,founderA,'GET',desk);
        await vi.waitFor(async()=>expect(await query(
          'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).toHaveLength(1),{timeout:5000});
        sb.clock.set(feb);
        await held.query('COMMIT');
        const response=await pending;
        (role==='maker'?MakerPayouts:FinancePayouts).parse(response.body);
        expect(response).toMatchObject({status:200,body:{availableMinor:0,scheduleReason:'finance_review',
          lines:[{payableId,state:'held',reason:'reconciliation',nextAction:'finance_review'}]}});
      } finally {await held.query('ROLLBACK');held.release();}
    });
  });

  it.each([true,false])('prioritizes due earnings, issued=%s, without charging or creating a renewal',async issued=>{
    const {agreementId}=await enroll();
    await choose(agreementId,'earnings');
    await sell(2200);
    clock.set(feb);
    if (issued) await renew(agreementId);
    expect(await seal()).toBeNull();
    expect(await query("SELECT 1 FROM subscription_invoices WHERE kind='renewal'")).toHaveLength(issued?1:0);
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(0);
    const result=await renew(agreementId);
    if (result.status!=='issued' && result.status!=='existing') throw Error(result.status);
    expect(await collect(result.invoiceId)).toMatchObject({status:'settled',remainingMinor:201});
    expect(await seal()).toBeNull();
  });

  it('does not treat a released hold as proof a settled slice is available again',async()=>{
    const {invoiceId}=await issue();
    await sell(2200);
    await collect(invoiceId);
    const [{reference}]=await query("SELECT reference FROM payout_signals WHERE kind='hold'");
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'release',reference:'test',holdRef:reference,
      observedAt:clock.now(),reason:'synthetic'}));
    expect(await seal()).toBeNull();
    expect(await withTx(db,tx=>schedulePayout(tx,scope,runDate,()=>clock.now()))).toBeNull();
    expect(await preview(invoiceId)).toMatchObject({remainingMinor:201});
  });

  it.each(['website','revoke','short'] as const)('still pays the maker when %s prevents an earnings debit',async mode=>{
    const {invoiceId,agreementId}=await issue(mode==='website'?'website':'earnings');
    const amount=mode==='short'?900:2200;
    await sell(amount);
    if (mode==='revoke') await choose(agreementId,'revoke');
    const batch=await seal();
    expect(batch).toMatchObject({netMinor:amount,version:premium.version});
    expect(await seal()).toEqual(batch);
    expect(await collect(invoiceId)).toMatchObject({status:mode==='short'?'short':'unauthorized'});
  });

  it('rechecks due time after an offset wait and rolls back stale reservation',async()=>{
    const {agreementId}=await enroll();
    await choose(agreementId,'earnings');
    await sell(2200);
    clock.set(beforeDue);
    await expect(withTx(db,tx=>schedulePayout(tx,scope,runDate,()=>clock.now(),async()=>{
      clock.set(feb);
      return {amountMinor:1,reference:'offset'};
    },account))).rejects.toThrow();
    expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(0);
  });

  it('uses the new approved calendar only on future allocations and rejects stale cadence',async()=>{
    await issue('website');
    await sell(2200);
    await expect(withTx(db,tx=>recordSubscriptionCycle(tx,scope,{...basic,cadence:'weekly'},clock))).rejects.toThrow();
    await withTx(db,tx=>recordSubscriptionCycle(tx,scope,basic,clock));
    const original=await seal();
    expect(original).toMatchObject({version:'weekly1',netMinor:2200});
    await sell(2000);
    clock.set('2027-02-04T08:00Z');
    expect(await seal()).toEqual(original);
    await withTx(db,tx=>recordSubscriptionCycle(tx,scope,basic,clock));
    const next=await withTx(db,tx=>schedulePayout(tx,scope,basic.anchor,()=>clock.now(),undefined,account));
    expect(next).toMatchObject({netMinor:2000,version:'basic1'});
  });

  it('rejects a stale Premium run after grace lapses',async()=>{
    await issue('website');
    await sell(2200);
    clock.set('2027-02-08T06:00Z');
    expect(await withTx(db,tx=>schedulePayout(tx,scope,'2027-02-08',()=>clock.now(),undefined,account))).toBeNull();
  });

  it('rejects a calendar insert blocked past its effective time',async()=>{
    await issue('website');
    const next:CycleVersion={...premium,version:'delayed',anchor:'2027-02-08',
      effectiveAt:new Date(clock.now().getTime()+1)};
    const blocker=await db.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE payout_cycles IN SHARE MODE');
      const pending=withTx(db,tx=>recordSubscriptionCycle(tx,scope,next,clock)).then(()=>null,e=>e);
      const {rows:[{pid}]}=await blocker.query('SELECT pg_backend_pid() pid');
      await vi.waitFor(async()=>expect(await query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%INSERT INTO payout_cycles%'",[pid])).toHaveLength(1));
      clock.advance(2);
      await blocker.query('COMMIT');
      expect(await pending).toMatchObject({message:'payout_subscription_changed'});
      expect(await query("SELECT 1 FROM payout_cycles WHERE version='delayed'")).toHaveLength(0);
    } finally {await blocker.query('ROLLBACK');blocker.release();}
  });

  it.each([true,false])('uses one seller lock when renewal and batch race, collection first=%s',async first=>{
    const {invoiceId}=await issue();
    await sell(2200);
    const tx=await db.connect();
    try {
      await tx.query('BEGIN');
      if (first) {
        expect(await collectRenewalEarnings(tx,invoiceId,clock,policy,account)).toMatchObject({remainingMinor:201});
        expect(await waiting(tx,seal())).toBeNull();
      } else {
        expect(await schedule(tx)).toBeNull();
        expect(await waiting(tx,collect(invoiceId))).toMatchObject({remainingMinor:201});
      }
      expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(0);
      expect(await query('SELECT amount_minor FROM subscription_allocations')).toEqual([{amount_minor:1999}]);
    } finally {await tx.query('ROLLBACK');tx.release();}
  });

  it.each(['renewal first','refund first','scheduled','uncertain send'] as const)(
    'P06-12S · E7 renewal, payout, refund and hold on one 2200-cent sale, %s',async mode=>{
      const {agreementId}=await enroll();
      await choose(agreementId,'earnings');
      const {order,payableId}=await sell(2200);
      const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
      const finance=bridge();
      const reserve=()=>finance.scheduleWithResiduals(founderA,scope,runDate);
      const dispatch=vi.spyOn(fake,'dispatch');
      sb.clock.set(beforeDue);
      expect(await withTx(db,tx=>inspectPayout(tx,scope,runDate,()=>sb.clock.now(),account)))
        .toMatchObject({availableMinor:2200,available:[{payableId,amountMinor:2200}]});
      const reserved=mode==='scheduled' || mode==='uncertain send';
      const batch=reserved ? await reserve() : null;
      if (reserved) expect(batch).toMatchObject({state:'scheduled',netMinor:2200});
      clock.set(feb);
      sb.clock.set(feb);
      const invoice=await renew(agreementId);
      if (invoice.status!=='issued') throw Error(invoice.status);
      const {invoiceId}=invoice;
      // At the exact tie the due renewal must prevent a fresh reservation.
      if (!reserved) expect(await reserve()).toBeNull();
      const send=batch && mode==='uncertain send' ? command(batch.batchId) : null;
      if (send) {
        sb.clock.set(runAt);
        const key=await finance.queue(founderA,send);
        fake.loseNextResponse=true;
        await tick();
        expect(fake.lookup(key)).toMatchObject({instruction:{...send,amountMinor:2200},reports:[]});
        expect(await query('SELECT attempts,last_error FROM jobs WHERE operation_key=$1',[key]))
          .toEqual([{attempts:1,last_error:'Fake payout response lost'}]);
        await tick();
        expect(await query('SELECT attempts,last_error FROM jobs WHERE operation_key=$1',[key]))
          .toEqual([{attempts:2,last_error:'Payout awaiting confirmation'}]);
        expect(dispatch).toHaveBeenCalledOnce();
        clock.set(sb.clock.now().toISOString());
      }
      if (batch) expect(await preview(invoiceId)).toMatchObject({status:'short',eligibleMinor:0,shortfallMinor:1999});

      // Stop the first two contenders on this capture. The renewal owns the
      // maker lock while it waits, so Finance and the hold queue behind it.
      const gate=await db.connect();
      const tasks:Promise<unknown>[]=[];
      try {
        await gate.query('BEGIN');
        const {rows:[{pid}]}=await gate.query<{pid:number}>(
          'SELECT pg_backend_pid() AS pid FROM payment_attempts WHERE id=$1 FOR UPDATE',[attemptId]);
        const waiters:number[]=[];
        async function blocked<T>(task:Promise<T>,statement:string,owners=[pid,...waiters]) {
          // Keep the original promise for the result assertions. Also drain
          // every started transaction if a lock assertion fails early.
          tasks.push(Promise.allSettled([task]));
          const waiter=await vi.waitFor(async()=>{
            const rows=await query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
              AND wait_event_type='Lock' AND query ILIKE $1 AND pg_blocking_pids(pid) && $2::int[]
              AND NOT (pid=ANY($3::int[]))`,['%'+statement+'%',owners,waiters]);
            expect(rows,statement).toHaveLength(1);
            return rows[0].pid as number;
          },{timeout:5000});
          waiters.push(waiter);
          return {task,waiter};
        }
        const refund=()=>blocked(withTx(db,tx=>requestRefund(tx,{attemptId,sellerOrderId:order,amountMinor:1,
          currency:'USD',reason:'manual_refund',remedyKey:randomUUID(),now:clock.now()})),'payment_attempts');
        const early=mode==='refund first' ? await refund() : null;
        const renewal=await blocked(withTx(db,async tx=>{
          const receipt=await collectRenewalEarnings(tx,invoiceId,clock,policy,account);
          // Observe the maximum spendable remainder under the same locks,
          // before the waiting refund and hold can reduce it to zero.
          const view=receipt.status==='settled'
            ? await inspectSubscriptionPayout(tx,scope,runDate,()=>clock.now(),account) : null;
          return {receipt,view};
        }),'payment_attempts');
        const refunding=early ?? await refund();
        const payout=await blocked(reserve(),'pg_advisory_xact_lock',[renewal.waiter]);
        const hold=await blocked(withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',reference:'e7-risk',
          reason:'synthetic review',observedAt:clock.now(),payableId})),'pg_advisory_xact_lock',[renewal.waiter]);
        // A direct-blocker check sees only the head of this queue. Require
        // all four distinct backends still waiting in the same lock chain.
        const observed=await query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database()
          AND wait_event_type='Lock' AND pg_blocking_pids(pid) && $1::int[]`,[[pid,...waiters]]);
        expect(new Set(observed.map(row=>row.pid))).toEqual(new Set(waiters));
        await gate.query('COMMIT');
        const [{receipt,view},refundResult,frozen]=await Promise.all([renewal.task,refunding.task,payout.task,hold.task]);
        expect(refundResult.created).toBe(true);
        expect(frozen).toEqual(batch);
        if (mode==='renewal first') {
          expect(receipt).toMatchObject({status:'settled',eligibleMinor:2200,remainingMinor:201,
            portions:[{payableId,amountMinor:1999}]});
          expect(view).toMatchObject({availableMinor:201,requiresReview:false,available:[{payableId,amountMinor:201}]});
        } else expect(receipt).toMatchObject({status:'short',eligibleMinor:0,shortfallMinor:1999});
      } finally {
        await gate.query('ROLLBACK');
        gate.release();
        await Promise.all(tasks);
      }

      const refunds=await query('SELECT id,payment_attempt_id,seller_order_id,amount_minor,settled_at FROM refund_reservations');
      expect(refunds).toEqual([{id:expect.any(String),payment_attempt_id:attemptId,seller_order_id:order,amount_minor:1,settled_at:null}]);
      expect(await query("SELECT payable_id FROM payout_signals WHERE kind='hold' AND reference='e7-risk'"))
        .toEqual([{payable_id:payableId}]);
      const renewed=mode==='renewal first';
      expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,refunds[0].id,clock))).toEqual(renewed?[invoiceId]:[]);
      expect(await query("SELECT state FROM subscription_exceptions WHERE reason='post_settlement_refund'"))
        .toEqual(renewed?[{state:'open'}]:[]);
      expect(await collect(invoiceId)).toMatchObject(renewed
        ? {status:'settled',remainingMinor:201} : {status:'short',eligibleMinor:0});
      expect(await reserve()).toEqual(batch);
      expect(await query('SELECT payable_id,amount_minor FROM subscription_allocations'))
        .toEqual(renewed?[{payable_id:payableId,amount_minor:1999}]:[]);
      expect(await query('SELECT batch_id,payable_id,amount_minor FROM payout_items'))
        .toEqual(batch?[{batch_id:batch.batchId,payable_id:payableId,amount_minor:2200}]:[]);
      if (batch) {
        if (!send) sb.clock.set(runAt);
        await expect(finance.queue(founderA,command(batch.batchId,send?.attemptId)))
          .rejects.toThrow('Payout source held or unavailable');
        if (send) {
          for (let i=0;i<2;i++) expect(await finance.reconcile(founderA,send.attemptId))
            .toMatchObject({attemptId:send.attemptId,status:'sent',returnRef:null});
          expect(await finance.read(founderA,batch.batchId)).toMatchObject({
            availableMinor:0,retryAllowed:false,settledBy:null,attempts:[{attemptId:send.attemptId,status:'sent'}],
          });
        }
      }
      expect(await query('SELECT allocation_id,attempt_id FROM payout_execution_commands'))
        .toEqual(send?[{allocation_id:send.allocationId,attempt_id:send.attemptId}]:[]);
      expect(await query("SELECT attempt_id FROM payout_execution_events WHERE event->>'kind'='sent'"))
        .toEqual(send?[{attempt_id:send.attemptId}]:[]);
      expect(dispatch).toHaveBeenCalledTimes(send?1:0);
    });

  it('does not allow a standalone tie to become a provider send',async()=>{
    await issue();
    await sell(2200);
    const legacy=await withTx(db,tx=>schedulePayout(tx,scope,runDate,()=>clock.now()));
    expect(legacy).toMatchObject({netMinor:2200});
    sb.clock.set(runAt);
    await expect(bridge().schedule(founderA,scope,runDate)).rejects.toThrow(/payout_subscription_changed/);
    await expect(bridge().queue(founderA,command(legacy!.batchId))).rejects.toThrow(/payout_subscription_changed/);
    expect(await query('SELECT 1 FROM payout_execution_events')).toHaveLength(0);
  });

  it.each([true,false])('rechecks a hold between preview, seal and dispatch, hold first=%s',async first=>{
    await issue('website');
    const {payableId}=await sell(2200);
    const before=await withTx(db,tx=>inspectPayout(tx,scope,runDate,()=>clock.now(),account));
    expect(before.availableMinor).toBe(2200);
    const tx=await db.connect();
    const hold={kind:'hold' as const,payableId,reference:'review',reason:'test',observedAt:clock.now()};
    try {
      await tx.query('BEGIN');
      if (first) {
        await recordPayoutSignal(tx,scope,hold);
        expect(await waiting(tx,seal())).toBeNull();
      } else {
        const sealed=await schedule(tx);
        await waiting(tx,withTx(db,c=>recordPayoutSignal(c,scope,hold)));
        sb.clock.set(runAt);
        await expect(bridge().queue(founderA,command(sealed!.batchId))).rejects.toThrow();
        expect(await seal()).toEqual(sealed);
      }
      expect(await query('SELECT 1 FROM payout_execution_events')).toHaveLength(0);
    } finally {await tx.query('ROLLBACK');tx.release();}
  });

  it.each([true,false])('preserves the allocated version under competing calendar changes, Basic first=%s',async first=>{
    const {agreementId}=await enroll();
    await choose(agreementId,'website');
    await sell(2200);
    clock.set(beforeDue);
    const tx=await db.connect();
    const staleCycle:CycleVersion={...premium,effectiveAt:new Date(feb),plan:'basic',
      version:'older_proposal',cadence:'fortnightly',anchor:'2027-02-02'};
    try {
      await tx.query('BEGIN');
      if (first) {
        await recordPayoutCycle(tx,scope,staleCycle);
        const pending=seal().then(b=>b,()=>null);
        const {rows:[{pid}]}=await tx.query('SELECT pg_backend_pid() pid');
        await vi.waitFor(async()=>expect(await query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).not.toHaveLength(0));
        clock.set(feb);
        await tx.query('COMMIT');
        expect(await pending).toBeNull();
        expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(0);
      } else {
        const original=await schedule(tx);
        expect(original).toMatchObject({version:premium.version,netMinor:2200});
        await waiting(tx,withTx(db,c=>recordPayoutCycle(c,scope,staleCycle)));
        clock.set(feb);
        expect(await seal()).toEqual(original);
      }
    } finally {await tx.query('ROLLBACK');tx.release();}
  });

  it('rolls back an insert blocked until the exact due instant',async()=>{
    const {agreementId}=await enroll();
    await choose(agreementId,'earnings');
    await sell(2200);
    clock.set(beforeDue);
    const blocker=await db.connect();
    try{
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE payout_items IN SHARE MODE');
      const pending=seal().then(()=>null,e=>e);
      const {rows:[{pid}]}=await blocker.query('SELECT pg_backend_pid() pid');
      await vi.waitFor(async()=>expect(await query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE '%INSERT INTO payout_items%'",[pid])).toHaveLength(1));
      clock.set(feb);
      await blocker.query('COMMIT');
      expect((await pending).message).toContain('payout_subscription_changed');
      expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(0);
    } finally {await blocker.query('ROLLBACK');blocker.release();}
  });

  it.each([true,false])('keeps a pre-due seal through uncertain dispatch, verified return, retry and payment, renewal first=%s',async first=>{
    const {agreementId}=await enroll();
    await choose(agreementId,'earnings');
    await sell(2200);
    sb.clock.set(beforeDue);
    const b=await bridge().schedule(founderA,scope,runDate);
    expect(b).toMatchObject({netMinor:2200,version:premium.version});
    clock.set(feb);
    const invoice=await renew(agreementId);
    if(invoice.status!=='issued') throw Error(invoice.status);
    const check=async()=>expect(await collect(invoice.invoiceId)).toMatchObject({status:'short',eligibleMinor:0});
    await check();
    sb.clock.set(runAt);
    const original=command(b!.batchId);
    const one=await bridge().queue(founderA,original);
    fake.loseNextResponse=true;
    await raceSend(invoice.invoiceId,first,'payout_execution_events',tick);
    const issued=fake.lookup(one);
    expect(issued?.instruction.amountMinor).toBe(2200);
    await check();
    const next=command(b!.batchId,original.attemptId);
    await expect(bridge().queue(founderA,next)).rejects.toThrow();
    fake.report(one,{id:'failed',kind:'failed'});
    await tick();
    await check();
    await expect(bridge().queue(founderA,next)).rejects.toThrow();
    fake.report(one,{id:'returned',kind:'returned',currency:'USD',amountMinor:2200,balanceRef:'returned_a'});
    fake.report(one,{id:'verified',kind:'destinationVerified',destination:'fake_a'});
    await bridge().reconcile(founderA,original.attemptId);
    await bridge().reconcile(founderA,original.attemptId);
    const state=await bridge().read(founderA,b!.batchId);
    expect(state.availableMinor).toBe(2200);
    expect(state.history.filter(h=>h.kind==='returned')).toHaveLength(1);
    await check();
    const replacement=await raceSend(invoice.invoiceId,first,'payout_execution_commands',()=>bridge().queue(founderA,next));
    await tick();
    expect(fake.lookup(one)?.payoutRef).toEqual(issued?.payoutRef);
    expect(fake.lookup(replacement)?.instruction).toMatchObject(next);
    fake.report(replacement,{id:'paid',kind:'paid'});
    await tick();
    await check();
    expect(await query('SELECT attempt_id,payout_ref FROM payout_settlements')).toEqual([{
      attempt_id:next.attemptId,payout_ref:fake.lookup(replacement)?.payoutRef}]);
    expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(1);
  });

  it('shows a provider preview on hold when earnings take priority',async()=>{
    await issue();
    await sell(2200);
    expect(await withTx(db,tx=>inspectPayout(tx,scope,runDate,()=>clock.now(),account))).toMatchObject({
      availableMinor:0,requiresReview:true});
  });

  it.each([true,false])('serializes a standalone paid import and a subscription in either order, import first=%s',async first=>{
    const {invoiceId}=await issue();
    const {order,payableId}=await sell(2200);
    const [charge]=await query("SELECT * FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
    const pay=(tx:Tx)=>applyRecovery(tx,{...scope,sellerOrderId:order,paymentAttemptId:charge.id,account,
      chargeRef:charge.provider_object_id},{kind:'paid',actor:founderA,id:'payment',payableId,amountMinor:2200,
      payoutMinor:2200,payoutRef:'paid_1',allocationRef:'import_1',paidAt:clock.now().toISOString()},()=>clock.now());
    const tx=await db.connect();
    try {
      await tx.query('BEGIN');
      if (first) {
        await pay(tx);
        expect(await waiting(tx,collect(invoiceId))).toMatchObject({status:'short',eligibleMinor:0});
      } else {
        await collectRenewalEarnings(tx,invoiceId,clock,policy,account);
        const result=await waiting(tx,withTx(db,pay).then(()=>null,e=>e));
        expect(result).toMatchObject({code:'23514',message:'payable already allocated to subscription'});
      }
      expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(first?1:0);
      expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(first?0:1);
      expect(await query('SELECT 1 FROM payout_recovery_groups')).toHaveLength(first?1:0);
    } finally {await tx.query('ROLLBACK');tx.release();}
  });

  it('preserves an earlier Finance allocation even when the first enrollment has the same timestamp',async()=>{
    await sell(2200);
    sb.clock.set(feb);
    const frozen=await bridge().schedule(founderA,scope,runDate);
    expect(frozen?.netMinor).toBe(2200);
    clock.set(feb);
    await enroll();
    sb.clock.set(runAt);
    expect(await bridge().schedule(founderA,scope,runDate)).toEqual(frozen);
    await bridge().queue(founderA,command(frozen!.batchId));
  });

  it.each(['held','available','collected'] as const)('discards the old proposal after offset work, %s',async event=>{
    const {invoiceId,agreementId}=await issue(event==='available'?'earnings':'website');
    const {payableId}=await sell(event==='available'?900:2200);
    if (event==='available') await sell(1300,true,false,new Date(clock.now().getTime()+1));
    await expect(withTx(db,tx=>schedulePayout(tx,scope,runDate,()=>clock.now(),async c=>{
      if (event==='held') await recordPayoutSignal(c,scope,{kind:'hold',payableId,observedAt:clock.now(),reason:'risk',reference:randomUUID()});
      if (event==='available') clock.advance(1);
      if (event==='collected') {
        const preview=await previewSubscriptionFunding(c,makerA,clock,policy,{action:'invoice',route:'earnings',agreementId,invoiceId});
        await confirmSubscriptionFunding(c,makerA,clock,policy,randomUUID(),{preview,accepted:true});
        expect(await collectRenewalEarnings(c,invoiceId,clock,policy,account)).toMatchObject({status:'settled'});
      }
      return null;
    },account))).rejects.toThrow('payout_subscription_changed');
    expect(await query('SELECT 1 FROM payout_items')).toHaveLength(0);
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(0);
  });
});
