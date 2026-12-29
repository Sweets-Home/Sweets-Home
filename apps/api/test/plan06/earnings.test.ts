import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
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

import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';
import { requestRefund } from '../../src/modules/payments/refunds';
import { recordPayoutSignal, schedulePayout, recordPayoutCycle } from '../../src/modules/ledger/payouts';
import * as inputs from '../../src/modules/ledger/payouts/inputs';
import { subscriptionPayoutResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { postJournal, ACCOUNTS } from '../../src/modules/ledger/journals';
import { api, drain, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';
import { handoffCodeFor } from '../../src/modules/handoff/code';
import { coverage } from '../../src/modules/orders/subscription-entitlements/history';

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

async function refund(order:string) {
  const [{id:lineId}] = await query('SELECT id FROM item_snapshots WHERE seller_order_id=$1',[order]);
  sb.clock.set(clock.now().toISOString());
  expect((await api(sb,makerA,'POST',`/v1/orders/${order}/missing-items`,{lineId})).status).toBe(200);
}

async function hold(payableId:string) {
  await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',payableId,reference:randomUUID(),
    observedAt:clock.now(), reason:'synthetic hold'}));
}

describe('P06-08 · eligible earnings only',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db = sb.deps.pool;
    await setupPayment(sb,SANDBOX_IDS.people.buyer1);
    clock = new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
  });
  afterEach(async()=>{ await sb.app.close(); });

  it.each([1998,1999,2000])('settles the whole amount or takes nothing from %i',async amount=>{
    const { invoiceId } = await issue();
    await sell(amount);
    const enough = amount>=1999;
    const result = await Promise.all([collect(invoiceId),collect(invoiceId)]);
    expect(result[0]).toEqual(result[1]);
    expect(result[0]).toMatchObject({status:enough?'settled':'short',eligibleMinor:amount,
      remainingMinor:enough?amount-1999:amount,shortfallMinor:enough?0:1});
    for (const table of ['attempts','results','periods']) {
      expect(await query(`SELECT 1 FROM subscription_${table} WHERE invoice_id=$1`,[invoiceId])).toHaveLength(enough?1:0);
    }
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(enough?1:0);
    expect(await query('SELECT 1 FROM journals WHERE economic_event_key=$1',['subscription:'+invoiceId])).toHaveLength(enough?1:0);
  });

  it.each([[900,1300],[1200,800]])('F9 on %i then %i without taking a hold, tax or another maker',async (first,next)=>{
    const {invoiceId} = await issue();
    const a=await sell(first);
    await hold((await sell(2500)).payableId);
    await sell(2400,true,true);
    await sell(2300,false);
    await withTx(db,tx=>postJournal(tx,{economicEventKey:randomUUID(),kind:'synthetic_tax',sellerOrderId:null,currency:'USD',now:clock.now(),
      postings:[{account:ACCOUNTS.taxPayable,amountMinor:-9999},{account:ACCOUNTS.processorClearing,amountMinor:9999}]}));
    expect(await collect(invoiceId)).toMatchObject({status:'short',eligibleMinor:first,shortfallMinor:1999-first,
      deadlineAt:deadline});
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(0);
    expect((await withTx(db,tx=>coverage(tx,makerId,clock.now())))?.at(-1)).toMatchObject({kind:'grace',to:Date.parse(deadline)});
    clock.advance(3600_000);
    const b=await sell(next,true,false,clock.now());
    const total = first+next;
    expect(await collect(invoiceId)).toMatchObject({status:'settled',eligibleMinor:total,remainingMinor:total-1999});
    expect(await query('SELECT payable_id,amount_minor FROM subscription_allocations ORDER BY amount_minor DESC'))
      .toEqual([{payable_id:a.payableId,amount_minor:first},{payable_id:b.payableId,amount_minor:1999-first}]
        .sort((x,y)=>y.amount_minor-x.amount_minor));
    expect(await query('SELECT 1 FROM payout_items')).toHaveLength(0);
    expect(await query("SELECT 1 FROM postings WHERE account='liability:tax_payable' AND amount_minor=-9999")).toHaveLength(1);
  });

  it('rechecks a hold added after preview and rejects a revoked recurring instruction',async()=>{
    const {invoiceId,agreementId} = await issue();
    const {payableId} = await sell(2100);
    expect(await preview(invoiceId)).toMatchObject({status:'available',eligibleMinor:2100});
    await hold(payableId);
    expect(await collect(invoiceId)).toMatchObject({status:'short',eligibleMinor:0});
    await choose(agreementId,'revoke');
    expect(await collect(invoiceId)).toMatchObject({status:'unauthorized'});
  });

  it('requires separate earnings authorization for one website invoice and posts tax separately',async()=>{
    const {invoiceId,agreementId,p} = await issue('website',600);
    await sell(2200);
    expect(await collect(invoiceId,p)).toMatchObject({status:'unauthorized'});
    const choice = await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,p,
      { action:'invoice',route:'earnings',agreementId,invoiceId }));
    await withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,p,randomUUID(),{preview:choice,accepted:true}));
    expect(await collect(invoiceId,p)).toMatchObject({status:'settled',remainingMinor:81});
    expect(await query(`SELECT account,amount_minor FROM postings p JOIN journals j ON j.id=p.journal_id
      WHERE economic_event_key=$1 ORDER BY amount_minor`,['subscription:'+invoiceId])).toEqual([
      {account:'revenue:subscription',amount_minor:-1999},{account:ACCOUNTS.taxPayable,amount_minor:-120},
      {account:ACCOUNTS.makerPayable,amount_minor:2119},
    ]);
  });

  it.each([false,true])('P06-12N rejects an allocation hold with a review date, released=%s',async released=>{
    const {invoiceId,agreementId}=await issue();
    const {payableId}=await sell(4200);
    // Supply the malformed observation at first write. Keep the actual
    // collection, immutable receipt and all subsequent reads in PostgreSQL.
    const append=inputs.recordPayoutSignal;
    const writer=vi.spyOn(inputs,'recordPayoutSignal').mockImplementationOnce((tx,owner,signal)=>
      append(tx,owner,signal.kind==='hold'?{...signal,reviewAt:new Date(deadline)}:signal));
    try {
      expect(await collect(invoiceId)).toMatchObject({status:'settled',remainingMinor:2201});
    } finally {writer.mockRestore();}
    const [{reference,review_at}]=await query(`SELECT h.reference,h.review_at FROM payout_signals h
      JOIN subscription_allocations x ON h.reference='subscription-allocation:'||x.id WHERE x.payable_id=$1`,[payableId]);
    expect(review_at).toEqual(new Date(deadline));
    if (released) await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'release',reference:randomUUID(),
      holdRef:reference,observedAt:clock.now(),reason:'synthetic release'}));
    const payout=await withTx(db,tx=>subscriptionPayoutResiduals(tx,scope,clock,account,clock.now()));
    clock.set(mar);
    const next=await renew(agreementId,mar);
    if (next.status!=='issued') throw Error(next.status);
    const quote=await preview(next.invoiceId);
    const result=await collect(next.invoiceId);
    expect({payout:payout?.eligibleMinor??null,preview:quote.status,collection:result.status})
      .toEqual({payout:null,preview:'review',collection:'review'});
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(1);
    expect(await query('SELECT 1 FROM subscription_results WHERE invoice_id=$1',[next.invoiceId])).toEqual([]);
    expect(await query('SELECT 1 FROM payout_items')).toEqual([]);
  });

  it('reuses the residual slice on a later renewal without taking the first cents again',async()=>{
    const {invoiceId,agreementId} = await issue();
    await sell(4200);
    expect(await collect(invoiceId)).toMatchObject({remainingMinor:2201});
    clock.set(mar);
    const bill = await renew(agreementId,mar);
    if (bill.status!=='issued') throw Error(bill.status);
    expect(await collect(bill.invoiceId)).toMatchObject({remainingMinor:202});
    expect(await query('SELECT offset_minor FROM subscription_allocations ORDER BY 1')).toEqual([{offset_minor:0},{offset_minor:1999}]);
  });

  async function schedule(date='2027-02-01') {
    return withTx(db,async tx=>{
      await recordPayoutCycle(tx,scope,{version:'sandbox',plan:'premium',cadence:'weekly',anchor:date,
        effectiveAt:new Date(jan),cutoffDaysBefore:0,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1});
      return schedulePayout(tx,scope,date,()=>clock.now());
    });
  }

  it('fences an allocated payable against legacy scheduling and honors a further hold',async()=>{
    const {invoiceId,agreementId}=await issue();
    const {payableId}=await sell(4200);
    expect(await collect(invoiceId)).toMatchObject({status:'settled',remainingMinor:2201});
    expect(await schedule()).toBeNull();
    await hold(payableId);
    clock.set(mar);
    const next=await renew(agreementId,mar);
    if (next.status!=='issued') throw Error(next.status);
    expect(await collect(next.invoiceId)).toMatchObject({status:'short',eligibleMinor:0});
  });

  it('excludes an already scheduled sale and never spends elsewhere in its place',async()=>{
    const {invoiceId}=await issue();
    await sell(2100);
    expect(await schedule()).toMatchObject({netMinor:2100});
    expect(await collect(invoiceId)).toMatchObject({status:'short',eligibleMinor:0});
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(0);
  });

  it.each([true,false])('serializes customer refund and subscription, refund first %s',async refundFirst=>{
    const {invoiceId}=await issue();
    const {order}=await sell(2300);
    const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
    const input={attemptId,sellerOrderId:order,remedyKey:randomUUID(),reason:'manual_refund',currency:'USD',amountMinor:1,now:clock.now()};
    const first=await db.connect(), second=await db.connect();
    clock.advance(1000);
    try {
      await first.query('BEGIN');
      if (refundFirst) await requestRefund(first,input);
      else expect(await collectRenewalEarnings(first,invoiceId,clock,policy,account)).toMatchObject({status:'settled'});
      await second.query('BEGIN');
      const {rows:[{pid}]}=await second.query('SELECT pg_backend_pid() AS pid');
      const waiter=refundFirst ? collectRenewalEarnings(second,invoiceId,clock,policy,account) : requestRefund(second,input);
      await expect.poll(async()=> (await first.query('SELECT cardinality(pg_blocking_pids($1)) AS n',[pid])).rows[0].n)
        .toBeGreaterThan(0);
      await first.query('COMMIT');
      const result=await waiter;
      if (refundFirst) expect(result).toMatchObject({status:'short',eligibleMinor:0});
      await second.query('COMMIT');
    } finally {
      await first.query('ROLLBACK');
      await second.query('ROLLBACK');
      first.release();second.release();
    }
    const [{id}]=await query('SELECT id FROM refund_reservations WHERE seller_order_id=$1',[order]);
    expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,id,clock))).toEqual(refundFirst?[]:[invoiceId]);
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(refundFirst?0:1);
  });

  it('does not reopen an earlier settled refund as a new remedy on a later collection',async()=>{
    const {invoiceId}=await issue();
    const {order}=await sell(2400);
    const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
    await withTx(db,tx=>requestRefund(tx,{attemptId,sellerOrderId:order,remedyKey:randomUUID(),
      reason:'manual_refund',currency:'USD',amountMinor:1,now:sb.clock.now()}));
    expect(await collect(invoiceId)).toMatchObject({status:'short',eligibleMinor:0});
    await drain(sb);
    const [{id}]=await query('SELECT id FROM refund_reservations WHERE seller_order_id=$1 AND settled_at IS NOT NULL',[order]);
    expect(await collect(invoiceId)).toMatchObject({status:'settled',eligibleMinor:2400,remainingMinor:401});
    expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,id,clock))).toEqual([]);
    expect(await query('SELECT 1 FROM subscription_exceptions')).toHaveLength(0);
  });

  it.each([[1200,800],[900,1300]])('keeps all earnings when a website claim wins on %i plus %i',async(first,next)=>{
    const {invoiceId,agreementId}=await issue();
    await sell(first);
    expect(await collect(invoiceId)).toMatchObject({status:'short',shortfallMinor:1999-first});
    const choice=await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,policy,
      {action:'invoice',route:'website',agreementId,invoiceId}));
    const consent=await withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,policy,randomUUID(),
      {preview:choice,accepted:true}));
    const attempt=randomUUID();
    const now=clock.now();
    // Synthetic website claim and verified provider result stand in for P06-10.
    await db.query(`INSERT INTO subscription_attempts
      (id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
      VALUES ($1,$2,$3,1,'website',1999,'USD',$4,$5,$5)`,[attempt,invoiceId,consent.consentId,randomUUID(),now]);
    clock.advance(3600_000);
    if (first===1200) await sell(next,true,false,clock.now());
    expect(await collect(invoiceId)).toMatchObject({status:'pending'});
    await withTx(db,async tx=>{
      const now=clock.now();
      const {journalId}=await postJournal(tx,{economicEventKey:'subscription:'+invoiceId,kind:'subscription_collection',
        sellerOrderId:null,currency:'USD',now,postings:[
          {account:ACCOUNTS.processorClearing,amountMinor:1999},{account:'revenue:subscription',amountMinor:-1999},
        ]});
      const result=randomUUID();
      await tx.query(`INSERT INTO subscription_results
        (id,attempt_id,outcome,journal_id,evidence_ref,decided_at,recorded_at)
        VALUES ($1,$2,'settled',$3,$4,$5,$5)`,[result,attempt,journalId,randomUUID(),now]);
      await tx.query('INSERT INTO subscription_periods(invoice_id,settlement_id,recorded_at) VALUES ($1,$2,$3)',
        [invoiceId,result,now]);
    });
    clock.advance(3600_000);
    if (first===900) await sell(next,true,false,clock.now());
    for (let i=0;i<2;i++) expect(await collect(invoiceId)).toMatchObject({status:'review'});
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(0);
    clock.set('2027-02-02T05:00:00Z');
    expect(await schedule('2027-02-02')).toMatchObject({netMinor:first+next});
  });

  it('keeps later refund evidence and settlement separate, with one review on replay',async()=>{
    const {invoiceId} = await issue();
    const {order}=await sell(2400);
    expect(await collect(invoiceId)).toMatchObject({status:'settled'});
    await refund(order);
    const [{id}]=await query('SELECT id FROM refund_reservations WHERE seller_order_id=$1',[order]);
    const review = () => withTx(db,tx=>reviewSubscriptionRefund(tx,id,clock));
    expect(await review()).toHaveLength(1);
    expect(await review()).toHaveLength(1);
    expect(await query('SELECT 1 FROM subscription_exceptions')).toHaveLength(1);
    expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(1);
    expect(await collect(invoiceId)).toMatchObject({status:'settled'});
  });
});
