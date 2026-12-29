import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { prepare } from '../payments/partial-refunds/fixture';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding, previewSubscriptionFunding,
  materializeRenewal, collectRenewalEarnings, reviewSubscriptionRefund,
} from '../../src/modules/payments/subscriptions';
import { requestRefund } from '../../src/modules/payments/refunds';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { lockSources } from '../../src/modules/ledger/payouts/batch';
import { payoutDecision } from '../../src/modules/ledger/payouts/eligibility';
import { lockPayoutScope } from '../../src/modules/ledger/payouts/inputs';
import { inspectSubscriptionPayout, recordPayoutSignal, schedulePayout, recordPayoutCycle, inspectPayout } from '../../src/modules/ledger/payouts';
import { subscriptionEarnings, subscriptionPayoutResiduals, subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { api, setupPayment, placeConfirmedOrder, drain, type Sandbox } from '../../src/sandbox/driver';
import { handoffCodeFor } from '../../src/modules/handoff/code';

let sb: Sandbox;
let db: Pool;
let clock: FakeClock;
const account = 'acct_fake_platform';
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const { founderA, founderB, makerA } = SANDBOX_IDS.people;
const makerId = CATALOG_IDS.makers.a;
const marketId = SANDBOX_IDS.markets.pilot;
const scope = {marketId,makerId,currency:'USD'};
const policy = { agreementVersion:'v1', quote:{ taxBps:0, ttlMs:300_000, version:'test' } };
const runDate = '2027-02-01';
const query = async (sql:string, args:unknown[]=[]) => (await db.query(sql,args)).rows;
const collect = (id:string) => withTx(db,tx=>collectRenewalEarnings(tx,id,clock,policy,account));
const proof = () => withTx(db,tx=>subscriptionResiduals(tx,scope,clock,account));
const earnings = () => withTx(db,tx=>subscriptionEarnings(tx,scope,clock,account));
const schedule = (tx:Tx) => schedulePayout(tx,scope,runDate,()=>clock.now(),undefined,account);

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

async function sell(amount:number, other=false, observedAt?:Date) {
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
  const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET,order);
  expect((await api(sb,personId,'POST',`/v1/orders/${order}/handoffs/code`,{code})).status).toBe(200);
  const [row] = await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[order]);
  expect(row.amount_minor).toBe(amount);
  const payableId:string = row.id;
  const availabilityRef=randomUUID();
  await withTx(db,tx=>recordPayoutSignal(tx,saleScope,{kind:'available',reference:availabilityRef,
    payableId,observedAt:observedAt??sb.clock.now(),amountMinor:amount}));
  return {order,payableId,availabilityRef};
}

async function refund(order:string) {
  const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
  await withTx(db,tx=>requestRefund(tx,{attemptId,sellerOrderId:order,remedyKey:randomUUID(),
    reason:'manual_refund',currency:'USD',amountMinor:1,now:sb.clock.now()}));
  await drain(sb);
  const [{id}]=await query('SELECT id FROM refund_reservations WHERE seller_order_id=$1 AND settled_at IS NOT NULL',[order]);
  return id as string;
}

async function hold(payableId:string) {
  await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',payableId,reference:randomUUID(),
    observedAt:clock.now(),reason:'synthetic risk'}));
}

async function commitAfterWait<T>(first:Tx,pending:Promise<T>) {
  const {rows:[{pid}]}=await first.query('SELECT pg_backend_pid() pid');
  await vi.waitFor(async()=>expect(await query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid]))
    .not.toHaveLength(0));
  await first.query('COMMIT');
  return pending;
}

describe('P06-12C · residual evidence under the payout lock',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setupPayment(sb,SANDBOX_IDS.people.buyer1);
    clock=new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
    await withTx(db,tx=>recordPayoutCycle(tx,scope,{version:'weekly1',plan:'premium',cadence:'weekly',anchor:runDate,
      effectiveAt:new Date(jan),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1}));
  });
  afterEach(async()=>{await sb.app.close();});

  describe('P06-12M · Finance reservation of proven remainders',()=>{
    const fake=new FakePayoutProvider(account);
    const reserve=(date=runDate)=>sandboxBatchPayouts({...sb.deps,clock},fake)
      .scheduleWithResiduals(founderA,scope,date);
    const preview=(date=runDate,provider=account)=>withTx(db,tx=>
      inspectSubscriptionPayout(tx,scope,date,()=>clock.now(),provider));
    const items=()=>query(`SELECT payable_id,availability_ref,amount_minor,subscription_allocation_ids,adjustment_id
      FROM payout_items ORDER BY position`);
    const slices=async (payableId:string)=>(await query(
      'SELECT id FROM subscription_allocations WHERE payable_id=$1 ORDER BY offset_minor',[payableId])).map(r=>r.id);

    it('reserves E2 once alongside a whole sale without touching held, consumed or unrelated money',async()=>{
      const invoice=await issue(await enroll());
      await sell(900);
      await hold((await sell(2500)).payableId);
      await sell(2400,true);
      expect(await collect(invoice)).toMatchObject({status:'short',shortfallMinor:1099});
      const part=await sell(1300);
      expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:201});
      const ids=await slices(part.payableId);
      expect(ids).toHaveLength(1);
      expect(await preview()).toMatchObject({availableMinor:201,requiresReview:false,
        available:[{payableId:part.payableId,amountMinor:201,availabilityRef:part.availabilityRef,subscriptionAllocationIds:ids}]});
      expect(await withTx(db,schedule)).toBeNull();
      const whole=await sell(800);
      expect(await preview()).toMatchObject({availableMinor:1001,requiresReview:false});
      expect(await preview(runDate,'other')).toMatchObject({availableMinor:0,requiresReview:true});
      expect(await query('SELECT 1 FROM payout_batches')).toEqual([]);
      const [batch,again]=await Promise.all([reserve(),reserve()]);
      expect(batch).toMatchObject({netMinor:1001,offsetMinor:0,version:'weekly1',state:'scheduled'});
      expect(again).toEqual(batch);
      const positions=await items();
      expect(positions).toHaveLength(2);
      expect(positions).toEqual(expect.arrayContaining([
        {payable_id:part.payableId,amount_minor:201,subscription_allocation_ids:ids,
          availability_ref:part.availabilityRef,adjustment_id:null},
        {payable_id:whole.payableId,amount_minor:800,subscription_allocation_ids:null,
          availability_ref:whole.availabilityRef,adjustment_id:null},
      ]));
      expect(await query('SELECT batch_id,account FROM payout_subscription_checks JOIN payout_batch_bindings USING(batch_id)'))
        .toEqual([{batch_id:batch!.batchId,account}]);
      expect(await earnings()).toEqual({eligibleMinor:0,portions:[]});
      await hold(part.payableId);
      clock.set('2027-02-08T05:00:00Z');
      expect(await reserve()).toEqual(batch);
      expect(await reserve('2027-02-08')).toBeNull();
      expect(await items()).toEqual(positions);
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    });

    it('rejects stale proposed slices or an already reserved payable after waits',async()=>{
      const bill=await issue(await enroll());
      await sell(2200);
      expect(await collect(bill)).toMatchObject({remainingMinor:201});
      const proposed=await preview();
      const decide=()=>withTx(db,async tx=>{
        await lockPayoutScope(tx,scope);
        return payoutDecision(tx,scope,()=>clock.now(),account,proposed,'reservation');
      });
      const part=proposed.available[0];
      const exact=part.subscriptionAllocationIds;
      expect(exact).toHaveLength(1);
      part.subscriptionAllocationIds=[randomUUID()];
      expect(await decide()).toBeNull();
      part.subscriptionAllocationIds=exact;
      expect(await decide()).not.toBeNull();
      expect(await reserve()).toMatchObject({netMinor:201});
      expect(await decide()).toBeNull();
    });

    describe('QA replay evidence',()=>{
      it.each(['partial','whole'])('checks the capture account of the %s sale in a mixed batch',async wrong=>{
        const bill=await issue(await enroll());
        const part=await sell(2200);
        expect(await collect(bill)).toMatchObject({remainingMinor:201});
        const other='acct_fake_other';
        // Keep the synthetic customer's payment method and record a real
        // second capture under a different fake account. Attempts are immutable.
        Object.assign(sb.deps.payments,{account:other});
        let whole;
        try {whole=await sell(900);} finally {Object.assign(sb.deps.payments,{account});}
        expect(await query(`SELECT provider_account FROM payment_attempts
          WHERE seller_order_id=ANY($1::uuid[]) AND status='succeeded' ORDER BY provider_account`,
          [[part.order,whole.order]])).toEqual([{provider_account:other},{provider_account:account}]);
        const seal=wrong==='whole'?account:other;
        const batch=randomUUID();
        const ids=await slices(part.payableId);
        await withTx(db,async tx=>{
          await tx.query(`INSERT INTO payout_batches
            (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,item_count,offset_minor,net_minor)
            VALUES($1,$2,$3,'USD','weekly1',$4,'2027-01-31T05:00:00Z',$5,'2027-02-01T14:00:00Z',2,0,1101)`,
            [batch,makerId,marketId,runDate,clock.now()]);
          await tx.query(`INSERT INTO payout_items
            (batch_id,position,payable_id,availability_ref,amount_minor,subscription_allocation_ids)
            VALUES($1,1,$2,$3,201,$4),($1,2,$5,$6,900,NULL)`,
            [batch,part.payableId,part.availabilityRef,ids,whole.payableId,whole.availabilityRef]);
          await tx.query('INSERT INTO payout_subscription_checks(batch_id,account) VALUES($1,$2)',[batch,seal]);
          await tx.query('INSERT INTO payout_batch_bindings(batch_id) VALUES($1)',[batch]);
        });
        const service=sandboxBatchPayouts({...sb.deps,clock,payments:new FakePaymentProvider({account:seal})},
          new FakePayoutProvider(seal));
        await expect(service.scheduleWithResiduals(founderA,scope,runDate)).rejects.toThrow('payout_subscription_changed');
        expect(await items()).toHaveLength(2);
      });

      it.each(['unbound','unbound sealed','bound unsealed'])('never adopts a whole legacy batch, %s',async kind=>{
        await sell(900);
        clock.set(feb);
        const batch=await withTx(db,tx=>schedulePayout(tx,scope,runDate,()=>clock.now(),undefined,
          kind==='unbound sealed'?account:null));
        expect(batch).toMatchObject({netMinor:900});
        const legacy=()=>sandboxBatchPayouts({...sb.deps,clock},fake).schedule(founderA,scope,runDate);
        if (kind==='bound unsealed') expect(await legacy()).toEqual(batch);
        await expect(reserve()).rejects.toThrow('payout_subscription_changed');
        expect(await query('SELECT 1 FROM payout_batch_bindings')).toHaveLength(kind==='bound unsealed'?1:0);
        expect(await query('SELECT 1 FROM payout_subscription_checks')).toHaveLength(kind==='unbound sealed'?1:0);
        expect(await legacy()).toEqual(batch);
        if (kind==='unbound sealed') expect(await reserve()).toEqual(batch);
      });

      it('keeps partial history after a later hold and outstanding refund',async()=>{
        const bill=await issue(await enroll());
        const part=await sell(2200);
        await collect(bill);
        const batch=await reserve();
        expect(batch).toMatchObject({netMinor:201});
        await hold(part.payableId);
        const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",
          [part.order]);
        await withTx(db,tx=>requestRefund(tx,{attemptId,sellerOrderId:part.order,remedyKey:randomUUID(),
          reason:'manual_refund',currency:'USD',amountMinor:1,now:clock.now()}));
        expect(await query('SELECT 1 FROM refund_reservations WHERE settled_at IS NULL')).toHaveLength(1);
        expect(await reserve()).toEqual(batch);
      });
    });

    it('uses the combined minimum and the exact first eligible cutoff',async()=>{
      await withTx(db,tx=>recordPayoutCycle(tx,scope,{version:'minimum',plan:'premium',cadence:'weekly',anchor:runDate,
        effectiveAt:new Date('2027-01-20T05:00:00Z'),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1001}));
      const invoice=await issue(await enroll());
      const part=await sell(2200,false,new Date('2027-01-31T05:00:00Z'));
      await collect(invoice);
      expect(await preview()).toMatchObject({availableMinor:0});
      expect(await reserve()).toBeNull();
      clock.set('2027-02-08T05:00:00Z');
      expect(await preview('2027-02-08')).toMatchObject({availableMinor:201});
      expect(await reserve('2027-02-08')).toBeNull();
      await sell(800);
      expect(await reserve('2027-02-08')).toMatchObject({version:'minimum',netMinor:1001});
      expect(await items()).toContainEqual(expect.objectContaining({payable_id:part.payableId,amount_minor:201}));
    });

    it('keeps both settled slice IDs in order even after the first fence is released',async()=>{
      const agreement=await enroll();
      const first=await issue(agreement);
      const {payableId}=await sell(4200);
      await collect(first);
      await collect(await issue(agreement,mar));
      const ids=await slices(payableId);
      expect(ids).toHaveLength(2);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'release',reference:'released',
        holdRef:'subscription-allocation:'+ids[0],reason:'synthetic',observedAt:clock.now()}));
      expect(await reserve('2027-03-01')).toMatchObject({netMinor:202});
      expect(await items()).toMatchObject([{payable_id:payableId,amount_minor:202,subscription_allocation_ids:ids}]);
    });

    it.each(['unbound','wrong account','excess debit','journal only'])(
      'refuses replay of an unverified frozen position with %s',async reason=>{
      const agreement=await enroll();
      const bill=await issue(agreement);
      const f=await prepare(sb);
      await f.complete();
      const [{id:payableId}]=await query('SELECT id FROM payables WHERE seller_order_id=$1',[f.orderId]);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:payableId,
        payableId,observedAt:sb.clock.now(),amountMinor:4160}));
      expect(await collect(bill)).toMatchObject({remainingMinor:2161});
      const excess=reason==='excess debit';
      if (excess) expect(await collect(await issue(agreement,mar))).toMatchObject({remainingMinor:162});
      expect((await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
        {eventId:randomUUID(),quantity:1,lineId:f.lineId})).body.amountMinor).toBe(1120);
      await drain(sb);
      const [{id:debit}]=await query('SELECT id FROM maker_adjustments WHERE seller_order_id=$1',[f.orderId]);
      const whole=await sell(900);
      const ids=await slices(payableId);
      const gross=excess?162:2161;
      const day=excess?'2027-03-01':runDate;
      const {cutoffAt,runAt}=await preview(day);
      const batch=randomUUID();
      await withTx(db,async tx=>{
        await tx.query(`INSERT INTO payout_batches
          (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,item_count,offset_minor,net_minor)
          VALUES($1,$2,$3,'USD','weekly1',$4,$5,$6,$7,3,0,$8)`,
          [batch,makerId,marketId,day,cutoffAt,clock.now(),runAt,gross+900-840]);
        await tx.query(`INSERT INTO payout_items
          (batch_id,position,payable_id,availability_ref,amount_minor,subscription_allocation_ids,adjustment_id)
          VALUES($1,1,$2,$3,$4,$5,NULL),($1,2,$6,$7,900,NULL,NULL),($1,3,NULL,NULL,-840,NULL,$8)`,
          [batch,payableId,payableId,gross,ids,whole.payableId,whole.availabilityRef,debit]);
        if (reason!=='unbound') await tx.query('INSERT INTO payout_batch_bindings(batch_id) VALUES($1)',[batch]);
        await tx.query('INSERT INTO payout_subscription_checks(batch_id,account) VALUES($1,$2)',
          [batch,reason==='wrong account'?'other':account]);
        if (reason==='journal only') await postJournal(tx,{
          economicEventKey:'payout-paid:'+whole.payableId,kind:'payout_paid',sellerOrderId:whole.order,currency:'USD',
          now:clock.now(),postings:[{account:'liability:maker_payable',ownerId:makerId,amountMinor:900},
            {account:'asset:processor_clearing',amountMinor:-900}],
        });
      });
      await expect(reserve(day)).rejects.toThrow('payout_subscription_changed');
      expect(await query('SELECT 1 FROM payout_batch_bindings')).toHaveLength(reason==='unbound'?0:1);
      expect(await items()).toHaveLength(3);
    });

    it.each([true,false])('seals the verified missing-item position once, on the partial sale=%s',async own=>{
      const bill=await issue(await enroll());
      if (!own) {
        await sell(2200);
        expect(await collect(bill)).toMatchObject({status:'settled',remainingMinor:201});
      }
      const f=await prepare(sb);
      await f.complete();
      const [{id:payableId}]=await query('SELECT id FROM payables WHERE seller_order_id=$1',[f.orderId]);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:payableId,
        payableId,observedAt:sb.clock.now(),amountMinor:4160}));
      expect((await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
        {eventId:randomUUID(),quantity:1,lineId:f.lineId})).body.amountMinor).toBe(1120);
      await drain(sb);
      if (own) expect(await collect(bill)).toMatchObject({status:'settled',remainingMinor:1321});
      const [{id}]=await query('SELECT id FROM maker_adjustments WHERE seller_order_id=$1',[f.orderId]);
      const total=own?1321:3521;
      expect(await preview()).toMatchObject({availableMinor:total,requiresReview:false,
        adjustments:[{adjustmentId:id,amountMinor:-840}]});
      const batch=await reserve();
      expect(batch).toMatchObject({netMinor:total});
      const positions=await items();
      expect(positions).toHaveLength(own?2:3);
      expect(positions).toContainEqual(expect.objectContaining({payable_id:payableId,amount_minor:own?2161:4160}));
      expect(positions).toContainEqual({payable_id:null,amount_minor:-840,availability_ref:null,
        adjustment_id:id,subscription_allocation_ids:null});
      expect(await withTx(db,tx=>lockSources(tx,batch!.batchId,account,()=>clock.now(),false)))
        .toMatchObject({b:{netMinor:total}});
    });

    it.each([true,false])('refuses an unsupported adjustment on the partial sale=%s',async own=>{
      const invoice=await issue(await enroll());
      const part=await sell(2200);
      await collect(invoice);
      const whole=await sell(800);
      await query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
        VALUES($1,$2,$3,'USD',1,'order_change',$4)`,[randomUUID(),makerId,own?part.order:whole.order,clock.now()]);
      expect(await preview()).toMatchObject({requiresReview:true,availableMinor:0});
      expect(await reserve()).toBeNull();
      expect(await items()).toEqual([]);
    });

    it('observes a committed risk hold after the preview and a real lock wait',async()=>{
      const invoice=await issue(await enroll());
      const part=await sell(2200);
      await collect(invoice);
      expect(await preview()).toMatchObject({availableMinor:201});
      const tx=await db.connect();
      try {
        await tx.query('BEGIN');
        await recordPayoutSignal(tx,scope,{kind:'hold',payableId:part.payableId,reason:'risk',
          reference:randomUUID(),observedAt:clock.now()});
        expect(await commitAfterWait(tx,reserve())).toBeNull();
      } finally {await tx.query('ROLLBACK');tx.release();}
      expect(await items()).toEqual([]);
    });

    it('protects an already due renewal and reads the post-collection balance after waiting',async()=>{
      const agreement=await enroll();
      const first=await issue(agreement);
      await sell(2200);
      await collect(first);
      await sell(1900);
      clock.set(mar);
      expect(await preview('2027-03-01')).toMatchObject({requiresReview:true,availableMinor:0});
      expect(await reserve('2027-03-01')).toBeNull();
      const second=await issue(agreement,mar);
      expect(await reserve('2027-03-01')).toBeNull();
      const tx=await db.connect();
      try {
        await tx.query('BEGIN');
        expect(await collectRenewalEarnings(tx,second,clock,policy,account)).toMatchObject({remainingMinor:102});
        expect(await commitAfterWait(tx,reserve('2027-03-01'))).toMatchObject({netMinor:102});
      } finally {await tx.query('ROLLBACK');tx.release();}
      expect(await items()).toMatchObject([{amount_minor:102}]);
      expect(await earnings()).toEqual({eligibleMinor:0,portions:[]});
    });
  });

  describe('P06-12K · residual payout evidence at a supplied cutoff',()=>{
    const cutoff=new Date('2027-01-31T05:00:00Z');
    const payout=(at=cutoff,provider=account)=>withTx(db,tx=>subscriptionPayoutResiduals(tx,scope,clock,provider,at));
    const none={eligibleMinor:0,items:[]};
    const slices=async (id:string)=>(await query(
      'SELECT id FROM subscription_allocations WHERE payable_id=$1 ORDER BY offset_minor',[id])).map(r=>r.id);

    it('returns only the $2.01 E2 remainder and never gross, fully used, held or unrelated sales',async()=>{
      const bill=await issue(await enroll());
      await sell(900);
      await hold((await sell(2500)).payableId);
      await sell(2400,true);
      expect(await collect(bill)).toMatchObject({status:'short',shortfallMinor:1099});
      expect(await payout()).toEqual(none);
      const {order,payableId,availabilityRef}=await sell(1300);
      expect(await collect(bill)).toMatchObject({remainingMinor:201});
      await sell(800);
      const expected={eligibleMinor:201,items:[{payableId,orderId:order,availabilityRef,
        amountMinor:201,subscriptionAllocationIds:await slices(payableId),adjustments:[],proceedsMinor:201}]};
      expect(await payout()).toEqual(expected);
      expect(await payout()).toEqual(expected);
      expect(await earnings()).toMatchObject({eligibleMinor:1001});
      expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(2);
      expect(await query('SELECT 1 FROM payout_items')).toEqual([]);
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    });

    it('requires both eligibility and the first backing signal strictly before cutoff',async()=>{
      const bill=await issue(await enroll());
      const {payableId,availabilityRef}=await sell(2200,false,cutoff);
      await collect(bill);
      expect(await earnings()).toMatchObject({eligibleMinor:201});
      expect(await payout()).toEqual(none);
      expect(await payout(new Date(+cutoff+1))).toMatchObject({eligibleMinor:201,items:[{payableId,availabilityRef}]});
    });

    it('retains the last pre-cutoff reference and enforces the exact sale release boundary',async()=>{
      const bill=await issue(await enroll());
      const {payableId,availabilityRef}=await sell(2200);
      const [{eligible_at:eligible}]=await query('SELECT eligible_at FROM payables WHERE id=$1',[payableId]);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:'at-cutoff',
        payableId,observedAt:cutoff,amountMinor:2200}));
      await collect(bill);
      expect(await payout(eligible)).toEqual(none);
      expect(await payout(new Date(+eligible+1))).toMatchObject({eligibleMinor:201,items:[{availabilityRef}]});
      expect(await payout()).toMatchObject({eligibleMinor:201,items:[{availabilityRef}]});
      expect(await earnings()).toMatchObject({eligibleMinor:201,portions:[{availabilityRef:'at-cutoff'}]});
    });

    it.each([0,2199])('does not restore interrupted original backing within the same run, floor=%i',async floor=>{
      const bill=await issue(await enroll());
      const {payableId}=await sell(2200);
      await collect(bill);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:floor?'available':'unavailable',reference:'reduced',
        payableId,observedAt:cutoff,amountMinor:floor}));
      expect(await payout()).toEqual(none);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:'restored',
        payableId,observedAt:clock.now(),amountMinor:2200}));
      expect(await earnings()).toMatchObject({eligibleMinor:201});
      expect(await payout()).toEqual(none);
      clock.set('2027-02-08T05:00:00Z');
      expect(await payout(new Date('2027-02-07T05:00:00Z'))).toMatchObject({
        eligibleMinor:201,items:[{payableId,availabilityRef:'restored'}]});
    });

    it('keeps exact allocation order and observes independent risk holds after a lock wait',async()=>{
      const agreement=await enroll();
      const invoice=await issue(agreement);
      const {payableId}=await sell(4200);
      await collect(invoice);
      await collect(await issue(agreement,mar));
      const ids=await slices(payableId);
      expect(ids).toHaveLength(2);
      expect(await payout()).toMatchObject({eligibleMinor:202,items:[{amountMinor:202,subscriptionAllocationIds:ids}]});
      const tx=await db.connect();
      try {
        await tx.query('BEGIN');
        await recordPayoutSignal(tx,scope,{kind:'hold',payableId,reason:'synthetic risk',reference:'risk',observedAt:clock.now()});
        expect(await commitAfterWait(tx,payout())).toEqual(none);
      } finally {await tx.query('ROLLBACK');tx.release();}
    });

    it('matches a settled missing item to a separate gross payout position and one signed debit',async()=>{
      const bill=await issue(await enroll());
      const f=await prepare(sb);
      await f.complete();
      const [{id:payableId}]=await query('SELECT id FROM payables WHERE seller_order_id=$1',[f.orderId]);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:payableId,
        payableId,observedAt:sb.clock.now(),amountMinor:4160}));
      expect((await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
        {eventId:randomUUID(),quantity:1,lineId:f.lineId})).body.amountMinor).toBe(1120);
      await drain(sb);
      expect(await collect(bill)).toMatchObject({status:'settled',remainingMinor:1321});
      const [{id}]=await query('SELECT id FROM maker_adjustments WHERE seller_order_id=$1',[f.orderId]);
      expect(await payout()).toEqual({eligibleMinor:1321,items:[{payableId,orderId:f.orderId,availabilityRef:payableId,
        amountMinor:2161,subscriptionAllocationIds:await slices(payableId),
        adjustments:[{adjustmentId:id,amountMinor:-840}],proceedsMinor:1321}]});
      expect(await earnings()).toMatchObject({eligibleMinor:1321});
    });

    it('refuses unverified accounts, a later refund and its open review',async()=>{
      const bill=await issue(await enroll());
      const {order}=await sell(2200);
      await collect(bill);
      expect(await payout(cutoff,'other')).toBeNull();
      expect(await payout(cutoff,'')).toBeNull();
      expect(await payout(new Date(NaN))).toBeNull();
      const reservation=await refund(order);
      expect(await payout()).toBeNull();
      expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,reservation,clock))).toEqual([bill]);
      expect(await payout()).toBeNull();
    });

    it('rejects a receipt recorded before its decision even when the event agrees',async()=>{
      const agreementId=await enroll();
      const invoiceId=await issue(agreementId);
      const {payableId,availabilityRef}=await sell(2200);
      const attempt=randomUUID(),settlementId=randomUUID(),slice=randomUUID(),ref=randomUUID();
      const recorded=clock.now();
      clock.advance(1);
      const at=clock.now();
      // A historical receipt can satisfy 039 but fail 042. The normal
      // earnings writer uses the decision time for both timestamps.
      await withTx(db,async tx=>{
        await tx.query(`INSERT INTO subscription_attempts
          (id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
          SELECT $1,$2,id,1,'earnings',1999,'USD',$3,$4,$4 FROM subscription_consents
          WHERE agreement_id=$5 AND route='earnings' ORDER BY version DESC LIMIT 1`,[attempt,invoiceId,ref,recorded,agreementId]);
        const {journalId}=await postJournal(tx,{economicEventKey:'subscription:'+invoiceId,kind:'subscription_collection',
          sellerOrderId:null,currency:'USD',now:at,postings:[
            {account:ACCOUNTS.makerPayable,ownerId:makerId,amountMinor:1999},{account:'revenue:subscription',amountMinor:-1999},
          ]});
        await tx.query(`INSERT INTO subscription_results(id,attempt_id,outcome,journal_id,evidence_ref,decided_at,recorded_at)
          VALUES ($1,$2,'settled',$3,$4,$5,$6)`,[settlementId,attempt,journalId,ref,at,recorded]);
        await tx.query(`INSERT INTO subscription_allocations
          (id,settlement_id,maker_id,market_id,currency,payable_id,offset_minor,amount_minor,recorded_at)
          VALUES ($1,$2,$3,$4,'USD',$5,0,1999,$6)`,[slice,settlementId,makerId,marketId,payableId,at]);
        await recordPayoutSignal(tx,scope,{kind:'hold',payableId,reference:'subscription-allocation:'+slice,
          reason:'subscription:'+invoiceId,observedAt:at});
        await tx.query('INSERT INTO subscription_periods(invoice_id,settlement_id,recorded_at) VALUES ($1,$2,$3)',
          [invoiceId,settlementId,at]);
        await tx.query(`INSERT INTO subscription_events(source,event_ref,invoice_id,agreement_id,kind,payload,occurred_at,recorded_at)
          VALUES ('subscription.earnings',$1,$2,$3,'settled',$4,$5,$6)`,[ref,invoiceId,agreementId,{
          settlementId,journalId,invoiceId,status:'settled',knownRefunds:[],
          portions:[{payableId,availabilityRef,offsetMinor:0,amountMinor:1999}],
        },at,recorded]);
      });
      expect(await proof()).toMatchObject({eligibleMinor:201});
      expect(await payout()).toBeNull();
    });

    it('does not propose a used payable with an unsupported order change',async()=>{
      const bill=await issue(await enroll());
      const {order}=await sell(2200);
      await collect(bill);
      await query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
        VALUES($1,$2,$3,'USD',1,'order_change',$4)`,[randomUUID(),makerId,order,clock.now()]);
      expect(await earnings()).toMatchObject({eligibleMinor:201});
      expect(await payout()).toBeNull();
    });

    it('never offers a reserved remainder again, even after the original fence is released',async()=>{
      const bill=await issue(await enroll());
      const {payableId,availabilityRef}=await sell(2200);
      await collect(bill);
      const ids=await slices(payableId);
      await withTx(db,async tx=>{
        const batch=randomUUID();
        await tx.query(`INSERT INTO payout_batches
          (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,item_count,offset_minor,net_minor)
          VALUES($1,$2,$3,'USD','weekly1',$4,$5,$6,$6,1,0,201)`,[batch,makerId,marketId,runDate,cutoff,clock.now()]);
        await tx.query(`INSERT INTO payout_items
          (batch_id,position,payable_id,availability_ref,amount_minor,subscription_allocation_ids)
          VALUES($1,1,$2,$3,201,$4)`,[batch,payableId,availabilityRef,ids]);
        await tx.query('INSERT INTO payout_batch_bindings(batch_id) VALUES($1)',[batch]);
        await tx.query('INSERT INTO payout_subscription_checks(batch_id,account) VALUES($1,$2)',[batch,account]);
        await recordPayoutSignal(tx,scope,{kind:'release',reference:'released',holdRef:'subscription-allocation:'+ids[0],
          observedAt:clock.now(),reason:'synthetic'});
      });
      expect(await payout()).toEqual(none);
      expect(await earnings()).toEqual({eligibleMinor:0,portions:[]});
      expect(await query('SELECT 1 FROM payout_items')).toHaveLength(1);
    });
  });

  it('holds a settled later refund before the review worker runs, even when clocks are out of order',async()=>{
    const bill=await issue(await enroll());
    const {order}=await sell(2200);
    expect(await collect(bill)).toMatchObject({status:'settled',remainingMinor:201});
    const id=await refund(order);
    expect(await query('SELECT 1 FROM subscription_exceptions')).toHaveLength(0);
    expect(await earnings()).toBeNull();
    expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,id,clock))).toEqual([bill]);
    expect(await proof()).toBeNull();
  });

  it('does not schedule another whole sale while the effect of a later refund is unresolved',async()=>{
    const bill=await issue(await enroll());
    const {order}=await sell(2200);
    await collect(bill);
    await sell(900);
    await refund(order);
    expect(await withTx(db,tx=>inspectPayout(tx,scope,runDate,()=>clock.now(),account)))
      .toMatchObject({requiresReview:true,availableMinor:0});
    expect(await withTx(db,schedule)).toBeNull();
    expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(0);
  });

  it('does not surface a future settlement at an earlier observation time',async()=>{
    const bill=await issue(await enroll());
    await sell(2200);
    clock.advance(1000);
    await collect(bill);
    clock.set(feb);
    expect(await earnings()).toBeNull();
  });

  it('preserves E2 per-payable evidence and ignores other makers and held proceeds',async()=>{
    const bill=await issue(await enroll());
    const a=await sell(900);
    await hold((await sell(2500)).payableId);
    await sell(2400,true);
    expect(await collect(bill)).toMatchObject({eligibleMinor:900,shortfallMinor:1099});
    const b=await sell(1300);
    expect(await collect(bill)).toMatchObject({status:'settled',remainingMinor:201});
    const ids=await query('SELECT id FROM subscription_allocations ORDER BY amount_minor');
    const read=await proof();
    expect(read).toMatchObject({eligibleMinor:201,residuals:[
      {payableId:a.payableId,grossMinor:900,allocatedMinor:900,deductedMinor:0,residualMinor:0,
        eligibleMinor:0,allocationIds:[ids[0].id],adjustmentIds:[]},
      {payableId:b.payableId,grossMinor:1300,allocatedMinor:1099,deductedMinor:0,residualMinor:201,
        eligibleMinor:201,allocationIds:[ids[1].id],adjustmentIds:[]},
    ],portions:[{payableId:b.payableId,amountMinor:201,offsetMinor:1099}]});
    expect(await earnings()).toEqual({eligibleMinor:201,portions:read!.portions});
    expect(await proof()).toEqual(read);
    expect(await withTx(db,schedule)).toBeNull();
  });

  it('keeps one original fence per deduction and preserves a separate risk hold',async()=>{
    const agreementId=await enroll();
    const bill=await issue(agreementId);
    const {payableId}=await sell(4200);
    await collect(bill);
    await collect(await issue(agreementId,mar));
    const [{reference}]=await query("SELECT reference FROM payout_signals WHERE kind='hold' ORDER BY observed_at");
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'release',reference:'release',holdRef:reference,
      observedAt:clock.now(),reason:'synthetic'}));
    expect(await proof()).toMatchObject({eligibleMinor:202,residuals:[
      {payableId,allocatedMinor:3998,residualMinor:202,eligibleMinor:202},
    ]});
    await hold(payableId);
    expect(await proof()).toMatchObject({eligibleMinor:0,residuals:[
      {payableId,allocatedMinor:3998,residualMinor:202,eligibleMinor:0},
    ]});
  });

  it('does not mistake a known refund for a later event',async()=>{
    const bill=await issue(await enroll());
    const {order}=await sell(2200);
    await refund(order);
    await collect(bill);
    expect(await proof()).toMatchObject({eligibleMinor:201});
  });

  it.each([true,false])('waits for the first E7 writer and never reuses reserved cents, renewal first=%s',async first=>{
    const agreementId=await enroll();
    await sell(2200);
    clock.set('2027-02-01T04:59:59.000Z');
    const tx=await db.connect();
    try {
      await tx.query('BEGIN');
      if (first) {
        const bill=await issue(agreementId);
        expect(await collectRenewalEarnings(tx,bill,clock,policy,account)).toMatchObject({status:'settled'});
        expect(await commitAfterWait(tx,withTx(db,schedule))).toBeNull();
        expect(await proof()).toMatchObject({eligibleMinor:201});
      } else {
        expect(await schedule(tx)).toMatchObject({netMinor:2200});
        clock.set(feb);
        expect(await commitAfterWait(tx,proof())).toMatchObject({eligibleMinor:0,portions:[],residuals:[]});
        expect(await collect(await issue(agreementId))).toMatchObject({status:'short',eligibleMinor:0});
      }
      expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(first?1:0);
    } finally {await tx.query('ROLLBACK');tx.release();}
  });

  it('nets a settled item adjustment before allocation and never counts the customer tax',async()=>{
    const bill=await issue(await enroll());
    const f=await prepare(sb);
    await f.complete();
    const [p]=await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[f.orderId]);
    expect(p.amount_minor).toBe(4160);
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:randomUUID(),
      payableId:p.id,observedAt:sb.clock.now(),amountMinor:p.amount_minor}));
    const result=await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
      {eventId:randomUUID(),quantity:1,lineId:f.lineId});
    expect(result.body.amountMinor).toBe(1120);
    expect(await earnings()).toBeNull();
    await drain(sb);
    const [adjustment]=await query('SELECT id,amount_minor FROM maker_adjustments WHERE seller_order_id=$1',[f.orderId]);
    expect(adjustment.amount_minor).toBe(-840);
    expect(await collect(bill)).toMatchObject({status:'settled',eligibleMinor:3320,remainingMinor:1321});
    expect(await proof()).toMatchObject({eligibleMinor:1321,residuals:[
      {payableId:p.id,grossMinor:4160,deductedMinor:840,allocatedMinor:1999,residualMinor:1321,
        eligibleMinor:1321,adjustmentIds:[adjustment.id]},
    ]});
  });

  it('requires the same provider account, currency and market for the proof',async()=>{
    const bill=await issue(await enroll());
    await sell(2200);
    await collect(bill);
    expect(await withTx(db,tx=>subscriptionResiduals(tx,scope,clock,'other-fake'))).toBeNull();
    for (const changed of [{currency:'CAD'},{marketId:randomUUID()}]) {
      await expect(withTx(db,tx=>subscriptionResiduals(tx,{...scope,...changed},clock,account)))
        .rejects.toMatchObject({code:'payout_scope_mismatch'});
    }
  });

  it('allows an unrelated whole sale but never pays a used slice in full',async()=>{
    const bill=await issue(await enroll());
    const first=await sell(2200);
    await collect(bill);
    const second=await sell(900);
    expect(await proof()).toMatchObject({eligibleMinor:1101});
    expect(await withTx(db,schedule)).toMatchObject({netMinor:900});
    expect(await query('SELECT payable_id FROM payout_items')).toEqual([{payable_id:second.payableId}]);
    expect(await proof()).toMatchObject({eligibleMinor:201,residuals:[{payableId:first.payableId,residualMinor:201}]});
  });

  it('keeps the unused cents on hold after provider backing drops',async()=>{
    const bill=await issue(await enroll());
    const {payableId}=await sell(2200);
    await collect(bill);
    await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'unavailable',reference:randomUUID(),
      payableId,observedAt:clock.now(),amountMinor:0}));
    expect(await proof()).toMatchObject({eligibleMinor:0,residuals:[{payableId,residualMinor:201,eligibleMinor:0}]});
  });

  it.each([
    {offset:-1,readDelay:1000,expected:null},
    {offset:99,readDelay:1000,expected:null,investigate:true},
    {offset:-2000,readDelay:1000,expected:null},
    {offset:-1,readDelay:-1,expected:null},
    {offset:1,readDelay:0,expected:null},
    {offset:0,readDelay:0,expected:201},
  ])('requires a dated resolution after review, offset $offset and read delay $readDelay',async test=>{
    const bill=await issue(await enroll());
    const {order}=await sell(2200);
    await collect(bill);
    const reservation=await refund(order);
    clock.advance(1000);
    const at=clock.now().getTime();
    expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,reservation,clock))).toEqual([bill]);
    if ('investigate' in test) await db.query(`INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,version,recorded_at)
      SELECT event_id,$1,reason,'investigating',2,$2 FROM subscription_exceptions WHERE version=1`,
      [founderA,new Date(at+100)]);
    await db.query(`INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,version,recorded_at)
      SELECT event_id,$1,reason,'resolved',version+1,$2 FROM subscription_exceptions ORDER BY version DESC LIMIT 1`,
      [founderA,new Date(at+test.offset)]);
    clock.set(new Date(at+test.readDelay).toISOString());
    const read=await proof();
    if (test.expected===null) expect(read).toBeNull();
    else expect(read).toMatchObject({eligibleMinor:test.expected});
  });
});
