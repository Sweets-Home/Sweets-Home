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
import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';
import { recordPayoutSignal, schedulePayout, recordPayoutCycle, inspectPayout } from '../../src/modules/ledger/payouts';
import { subscriptionEarnings, subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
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
  const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET,order);
  expect((await api(sb,personId,'POST',`/v1/orders/${order}/handoffs/code`,{code})).status).toBe(200);
  const [row] = await query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1',[order]);
  expect(row.amount_minor).toBe(amount);
  const payableId:string = row.id;
  await withTx(db,tx=>recordPayoutSignal(tx,saleScope,{kind:'available',reference:randomUUID(),
    payableId,observedAt:sb.clock.now(),amountMinor:amount}));
  return {order,payableId};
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
