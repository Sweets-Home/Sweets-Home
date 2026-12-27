import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding, previewSubscriptionFunding,
  materializeRenewal, readSubscriptionTransition, collectRenewalEarnings, paySubscriptionWebsite,
  reconcileSubscriptionWebsite, runSubscriptionGrace, currentGraceReminder, type WebsiteGateway,
} from '../../src/modules/payments/subscriptions';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';
import { recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { api, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';
import { handoffCodeFor } from '../../src/modules/handoff/code';
import { coverage } from '../../src/modules/orders/subscription-entitlements/history';

const jan='2027-01-01T05:00:00.000Z';
const feb='2027-02-01T05:00:00.000Z';
const mar='2027-03-01T05:00:00.000Z';
const deadline='2027-02-04T05:00:00.000Z';
const account='acct_fake_platform';
const { founderA, founderB, makerA, makerB, buyer1 }=SANDBOX_IDS.people;
const makerId=CATALOG_IDS.makers.a;
const marketId=SANDBOX_IDS.markets.pilot;
const policy={agreementVersion:'v1',quote:{taxBps:0,ttlMs:300_000,version:'test'}};
let sb:Sandbox;
let db:Pool;
let clock:FakeClock;
let gateway:FakeSubscriptionGateway;

async function publish(grant=false) {
  const scope={marketId,makerId:grant?makerId:null,offerRef:randomUUID(),reason:'synthetic'};
  const until=grant?feb:'2028-01-01T05:00:00Z';
  const terms={
    opensAt:jan,endsAt:until,qualifiesFrom:jan,qualifiesUntil:until,currency:'USD',regularMinor:2999,
    ...(grant?{kind:'grant',freeMonths:1,grantStartsAt:feb,grantEndsAt:mar}
      :{kind:'paid',introMinor:1999,introMonths:3}),
  };
  for (const action of ['draft','approve','publish']) {
    await withTx(db,tx=>subscriptionOfferCommand(tx,action==='draft'?founderA:founderB,clock,randomUUID(),
      {...scope,action,...(action==='draft'?{terms,expectedVersion:0}:{expectedVersion:1})}));
  }
}

const quote=()=>withTx(db,tx=>subscriptionQuote(tx,makerA,clock,policy.quote,randomUUID(),{locale:'ar'}));
async function enroll() {
  const current=await quote();
  const receipt=await withTx(db,tx=>acceptSubscriptionQuote(tx,makerA,clock,policy,randomUUID(),{
    quote:current,agreementVersion:policy.agreementVersion,
    route:current.premium!.kind==='grant'?'grant':'website',accepted:true,
  }));
  return enrollSubscription(db,makerA,clock,policy,randomUUID(),{acceptanceId:receipt.id},gateway.enrollment);
}
const read=(id:string,actor:string=makerA)=>withTx(db,tx=>readSubscriptionTransition(tx,actor,clock,id));
const preview=(agreementId:string,choice:object)=>withTx(db,tx=>
  previewSubscriptionFunding(tx,makerA,clock,policy,{agreementId,...choice}));
const confirm=(p:unknown,key=randomUUID())=>withTx(db,tx=>
  confirmSubscriptionFunding(tx,makerA,clock,policy,key,{preview:p,accepted:true}));
const choose=async(id:string,choice:object)=>confirm(await preview(id,choice));
const future=(route:'earnings'|'website')=>({action:'future',route});
const cancel={action:'cancel'};
const renew=(id:string,due=feb)=>withTx(db,tx=>materializeRenewal(tx,id,new Date(due),clock,policy));
const events=async(id:string,kind:string)=>(await db.query(
  "SELECT occurred_at FROM subscription_events WHERE source='subscription.grace' AND invoice_id=$1 AND kind=$2",
  [id,kind])).rows;
async function issue(route:'earnings'|'website'='earnings') {
  const {agreementId}=await enroll();
  await choose(agreementId,future(route));
  clock.set(feb);
  const result=await renew(agreementId);
  if (result.status!=='issued') throw Error(result.status);
  clock.advance(1000);
  return result;
}
async function pay(id:string,invoiceId:string,provider:WebsiteGateway=gateway) {
  const {consentId}=await choose(id,{action:'invoice',route:'website',invoiceId});
  return paySubscriptionWebsite(db,makerA,clock,policy,randomUUID(),{invoiceId,consentId},provider);
}

// Generate a real eligible sandbox payable worth 2100 cents.
async function funds() {
  await setupPayment(sb,buyer1);
  const actor={personId:makerA,grants:[]};
  const listing=CATALOG_IDS.listings.brownies;
  const listingVersionId=await withTx(db,async tx=>{
    await reviseListing(tx,actor,listing,{priceMinor:2500},sb.clock.now());
    const result=await publishListing(tx,actor,listing,sb.clock.now());
    await addStock(tx,actor,{listingId:listing,quantity:1,now:sb.clock.now(),reason:'synthetic'});
    return result.versionId;
  });
  const order=await placeConfirmedOrder(sb,buyer1,{makerId,makerPersonId:makerA,listingVersionId,expectedTotalMinor:2650});
  const code=handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET,order);
  expect((await api(sb,makerA,'POST',`/v1/orders/${order}/handoffs/code`,{code})).status).toBe(200);
  const {rows:[{id:payableId}]}=await db.query('SELECT id FROM payables WHERE seller_order_id=$1',[order]);
  await withTx(db,tx=>recordPayoutSignal(tx,{makerId,marketId,currency:'USD'},{
    kind:'available',reference:randomUUID(),payableId,observedAt:sb.clock.now(),amountMinor:2100,
  }));
}

describe('P06-11 · maker transitions',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    clock=new FakeClock(jan);
    gateway=new FakeSubscriptionGateway(clock);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
    await publish();
  });
  afterEach(async()=>{await sb.app.close();});

  it('keeps paid coverage, stops the next invoice and reopens the exact cancellation receipt',async()=>{
    const {agreementId:id}=await enroll();
    await choose(id,future('earnings'));
    const p=await preview(id,cancel);
    expect(p.transition).toMatchObject({coverageEndsAt:feb,coverageAfter:feb,activeInvoice:null,
      futureRoute:'earnings',methodAfter:null,canStillSettle:'none'});
    const key=randomUUID();
    const receipt=await confirm(p,key);
    clock.advance(1000);
    expect(await read(id)).toMatchObject({status:'paid',coverageEndsAt:feb,futureRoute:null,latestChange:receipt});
    for (const actor of [makerB,founderB]) await expect(read(id,actor)).rejects.toMatchObject({httpStatus:404});
    clock.set(feb);
    expect(await confirm(p,key)).toEqual(receipt);
    expect(await renew(id)).toEqual({status:'canceled'});
    expect(await read(id)).toMatchObject({status:'ended',coverageEndsAt:feb,activeInvoice:null});
    expect((await db.query('SELECT FROM subscription_invoices')).rowCount).toBe(1);
  });

  it('changes future instructions independently of the current bill and settles once online',async()=>{
    const {agreementId:id,invoiceId}=await issue();
    const change=await preview(id,future('website'));
    expect(change.transition).toMatchObject({activeInvoice:{invoiceId,amountMinor:1999,deadlineAt:deadline,
      status:'unpaid',route:'earnings'},coverageEndsAt:deadline,effectiveAt:mar,canStillSettle:'earnings'});
    await expect(confirm({...change,transition:{...change.transition,canStillSettle:'none'}}))
      .rejects.toMatchObject({httpStatus:409});
    await confirm(change);
    await choose(id,future('earnings'));
    await choose(id,future('website'));
    expect(await read(id)).toMatchObject({futureRoute:'website',activeInvoice:{invoiceId,route:'earnings'}});
    expect(await pay(id,invoiceId)).toMatchObject({status:'settled',invoiceId});
    const next=await choose(id,future('earnings'));
    expect(next.transition).toMatchObject({activeInvoice:null,coverageEndsAt:mar,futureRoute:'website',methodAfter:'earnings'});
    clock.set(mar);
    expect(await renew(id,mar)).toMatchObject({status:'issued',route:'earnings'});
    expect((await db.query("SELECT FROM subscription_results WHERE invoice_id=$1",[invoiceId])).rowCount).toBe(1);
  });

  it('closes a canceled invoice immediately, suppresses reminders and requires paid re-enrollment',async()=>{
    const {agreementId:id,invoiceId}=await issue('website');
    const grace=await withTx(db,tx=>runSubscriptionGrace(tx,invoiceId,clock,policy,account));
    if (grace.status!=='grace') throw Error(grace.status);
    const stop=await choose(id,cancel);
    expect(stop.transition.coverageAfter).toBe(stop.recordedAt);
    expect(await events(invoiceId,'closed')).toEqual([{occurred_at:clock.now()}]);
    expect(await withTx(db,tx=>currentGraceReminder(tx,grace.reminderId,clock,policy,account))).toBeNull();
    expect(await read(id)).toMatchObject({status:'ended',coverageEndsAt:stop.recordedAt,activeInvoice:null});
    const offer=(await quote()).premium!;
    expect(offer).toMatchObject({dueNow:{totalMinor:2999},introEndsAt:null,coverage:{startsAt:stop.recordedAt}});
    const prior=(await db.query('SELECT terms FROM subscription_agreements WHERE id=$1',[id])).rows[0].terms;
    await expect(withTx(db,tx=>acceptSubscriptionQuote(tx,makerA,clock,policy,randomUUID(),{
      quote:prior.quote,agreementVersion:policy.agreementVersion,route:'website',accepted:true,
    }))).rejects.toMatchObject({httpStatus:409});
    const next=await enroll();
    expect(next.agreementId).not.toBe(id);
    expect(next.status).toBe('settled');
    expect(await read(id)).toMatchObject({latestChange:stop});
    expect((await db.query('SELECT amount_minor FROM subscription_invoices ORDER BY starts_at')).rows)
      .toEqual([{amount_minor:1999},{amount_minor:1999},{amount_minor:2999}]);
    expect(await withTx(db,tx=>coverage(tx,makerId,clock.now()))).not.toBeNull();
  });

  it('avoids an impossible new period at the precise canceled due millisecond',async()=>{
    const {agreementId:id}=await enroll();
    await choose(id,future('website'));
    clock.set(feb);
    expect((await renew(id)).status).toBe('issued');
    await choose(id,cancel);
    expect((await quote()).premium).toBeNull();
    clock.advance(1);
    expect((await quote()).premium?.dueNow.totalMinor).toBe(2999);
  });

  it('discloses the queued deduction before invoice issuance even after a future switch',async()=>{
    const {agreementId:id}=await enroll();
    await choose(id,future('earnings'));
    clock.set(feb);
    clock.advance(1000);
    expect(await read(id)).toMatchObject({status:'awaiting_invoice',activeInvoice:null,canStillSettle:'earnings'});
    const receipt=await choose(id,future('website'));
    expect(receipt.transition).toMatchObject({canStillSettle:'earnings',methodAfter:'website',effectiveAt:mar});
    expect(await read(id)).toMatchObject({canStillSettle:'earnings',futureRoute:'website'});
    expect((await renew(id)).status).toBe('issued');
    expect(await read(id)).toMatchObject({canStillSettle:'earnings',futureRoute:'website'});
  });

  it('allows cancellation after grace while a website decision is still unknown',async()=>{
    const {agreementId:id,invoiceId}=await issue();
    const provider:WebsiteGateway={mode:'fake',account:'fake-subscriptions',charge:async()=>null,
      lookup:async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome:'settled',decidedAt:r.startedAt})};
    const result=await pay(id,invoiceId,provider);
    clock.set(deadline);
    clock.advance(1000);
    expect(await read(id)).toMatchObject({status:'ended',canStillSettle:'reconcile',futureRoute:'earnings'});
    const receipt=await choose(id,cancel);
    expect(receipt.transition).toMatchObject({canStillSettle:'reconcile',coverageAfter:deadline});
    expect(await read(id)).toMatchObject({status:'ended',futureRoute:null});
    expect((await quote()).premium).toBeNull();
    expect((await reconcileSubscriptionWebsite(db,result.attemptId,clock,provider)).status).toBe('settled');
    expect(await read(id)).toMatchObject({status:'paid',futureRoute:null,coverageEndsAt:mar});
    clock.set(mar);
    expect(await renew(id,mar)).toEqual({status:'canceled'});
  });

  it('closes an overdue failed claim at its deadline, even if the grace worker missed it',async()=>{
    const {agreementId:id,invoiceId}=await issue();
    const provider:WebsiteGateway={mode:'fake',account:'fake-subscriptions',charge:async()=>null,
      lookup:async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome:'failed',decidedAt:r.startedAt})};
    const result=await pay(id,invoiceId,provider);
    clock.set(deadline);
    clock.advance(1000);
    await choose(id,cancel);
    expect(await events(invoiceId,'reconcile')).toHaveLength(1);
    expect(await events(invoiceId,'closed')).toHaveLength(0);
    expect((await reconcileSubscriptionWebsite(db,result.attemptId,clock,provider)).status).toBe('failed');
    expect(await events(invoiceId,'closed')).toEqual([{occurred_at:new Date(deadline)}]);
    expect(await events(invoiceId,'fallback')).toHaveLength(1);
    expect((await quote()).premium?.dueNow.totalMinor).toBe(2999);
  });

  it('does not invent an invoice to cancel when the worker was delayed',async()=>{
    const {agreementId:id}=await enroll();
    await choose(id,future('earnings'));
    clock.set(feb);
    clock.advance(1000);
    const stop=await choose(id,cancel);
    expect(stop.transition.activeInvoice).toBeNull();
    expect((await renew(id)).status).toBe('canceled');
    expect((await db.query('SELECT FROM subscription_invoices')).rowCount).toBe(1);
  });

  it.each(['failed','settled'] as const)('reconciles an in-flight %s website claim before any new term',async outcome=>{
    const {agreementId:id,invoiceId}=await issue('website');
    const provider:WebsiteGateway={mode:'fake',account:'fake-subscriptions',charge:async()=>null,
      lookup:async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome,decidedAt:r.startedAt})};
    const result=await pay(id,invoiceId,provider);
    expect(result.status).toBe('pending');
    const stale=await preview(id,cancel);
    expect(stale.transition).toMatchObject({canStillSettle:'reconcile',activeInvoice:{status:'pending',invoiceId}});
    clock.advance(1000);
    const stop=await confirm(stale);
    expect(stop.transition.coverageAfter).toBe(stop.recordedAt);
    expect(await events(invoiceId,'closed')).toHaveLength(0);
    expect(await events(invoiceId,'reconcile')).toHaveLength(1);
    expect(await read(id)).toMatchObject({activeInvoice:{status:'pending'},canStillSettle:'reconcile',futureRoute:null});
    expect((await quote()).premium).toBeNull();
    await expect(preview(id,{action:'invoice',route:'earnings',invoiceId})).rejects.toMatchObject({httpStatus:409});
    const resolved=await reconcileSubscriptionWebsite(db,result.attemptId,clock,provider);
    expect(resolved.status).toBe(outcome);
    const settled=outcome==='settled';
    expect(await events(invoiceId,'closed')).toHaveLength(settled?0:1);
    expect(await read(id)).toMatchObject({activeInvoice:null,coverageEndsAt:settled?mar:stop.recordedAt,
      status:settled?'paid':'ended',latestChange:stop});
    if (settled) {
      expect((await quote()).premium).toBeNull();
      clock.set(mar);
      expect(await renew(id,mar)).toEqual({status:'canceled'});
    }
    expect((await quote()).premium?.dueNow.totalMinor).toBe(2999);
  });

  it('shows a review hold after contradictory evidence and never turns a later choice into payment',async()=>{
    const {agreementId:id,invoiceId}=await issue('website');
    let calls=0;
    const provider:WebsiteGateway={mode:'fake',account:'fake-subscriptions',
      charge:async r=>{
        calls++;
        return {...r,evidenceRef:'fake:'+randomUUID(),outcome:'failed',decidedAt:r.startedAt};
      },
      lookup:async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome:'settled',decidedAt:r.startedAt})};
    const original=await pay(id,invoiceId,provider);
    expect(original.status).toBe('failed');
    const disputed=await reconcileSubscriptionWebsite(db,original.attemptId,clock,provider);
    expect(disputed.status).toBe('review');
    const receipt=await choose(id,{action:'invoice',route:'website',invoiceId});
    expect(receipt.transition).toMatchObject({canStillSettle:'reconcile',activeInvoice:{status:'review'}});
    expect(await paySubscriptionWebsite(db,makerA,clock,policy,randomUUID(),{
      invoiceId,consentId:receipt.consentId,
    },provider)).toEqual(disputed);
    expect(calls).toBe(1);
    expect((await db.query('SELECT FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).rowCount).toBe(1);
  });

  it('requires a new preview when a pending attempt resolves while reviewing cancellation',async()=>{
    const {agreementId:id,invoiceId}=await issue('website');
    const provider:WebsiteGateway={mode:'fake',account:'fake-subscriptions',charge:async()=>null,
      lookup:async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome:'failed',decidedAt:r.startedAt})};
    const result=await pay(id,invoiceId,provider);
    const stale=await preview(id,cancel);
    await reconcileSubscriptionWebsite(db,result.attemptId,clock,provider);
    await expect(confirm(stale)).rejects.toMatchObject({httpStatus:409});
    expect((await preview(id,cancel)).transition.activeInvoice?.status).toBe('unpaid');
  });

  it('shows a grant expiration without automatic conversion or consuming introductory pricing',async()=>{
    await publish(true);
    const {agreementId:id}=await enroll();
    clock.set(feb);
    expect(await read(id)).toMatchObject({status:'grant',coverageEndsAt:mar,canStillSettle:'none',futureRoute:null});
    clock.set(mar);
    expect(await read(id)).toMatchObject({status:'ended',activeInvoice:null});
    expect((await quote()).premium?.dueNow.totalMinor).toBe(1999);
    expect((await db.query('SELECT FROM subscription_attempts')).rowCount).toBe(0);
  });

  it('restarts at the current full price after expiry and never pays arrears',async()=>{
    const {agreementId:id,invoiceId}=await issue('website');
    clock.set(deadline);
    expect(await read(id)).toMatchObject({status:'ended',activeInvoice:null,futureRoute:null,coverageEndsAt:deadline});
    const next=await enroll();
    expect(next.agreementId).not.toBe(id);
    expect((await db.query('SELECT amount_minor FROM subscription_invoices WHERE id=$1',[next.invoiceId])).rows)
      .toEqual([{amount_minor:2999}]);
    expect((await db.query('SELECT FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).rowCount).toBe(0);
  });

  it.each(['cancel','revoke','collect'] as const)('serializes competing requests when %s commits first',async first=>{
    const {agreementId:id,invoiceId}=await issue();
    await funds();
    const collect=(tx:Tx)=>collectRenewalEarnings(tx,invoiceId,clock,policy,account);
    const p=await preview(id,{action:first==='revoke'?'revoke':'cancel'});
    const stop=(tx:Tx)=>confirmSubscriptionFunding(tx,makerA,clock,policy,randomUUID(),{preview:p,accepted:true});
    const paid=first==='collect';
    const a=await db.connect(), b=await db.connect();
    try {
      await a.query('BEGIN');
      if (paid) expect(await collect(a)).toMatchObject({status:'settled'});
      else await stop(a);
      await b.query('BEGIN');
      const {rows:[{pid}]}=await b.query('SELECT pg_backend_pid() AS pid');
      const waiting=(paid?stop(b):collect(b)).catch(e=>e);
      await expect.poll(async()=> (await a.query('SELECT cardinality(pg_blocking_pids($1)) AS n',[pid])).rows[0].n)
        .toBeGreaterThan(0);
      await a.query('COMMIT');
      expect(await waiting).toMatchObject(paid?{httpStatus:409}:{status:'unauthorized'});
      await b.query(paid?'ROLLBACK':'COMMIT');
    } finally {
      await a.query('ROLLBACK');
      await b.query('ROLLBACK');
      a.release();
      b.release();
    }
    expect((await db.query('SELECT FROM subscription_allocations')).rowCount).toBe(paid?1:0);
    if (paid) {
      const latest=await choose(id,cancel);
      expect(latest.transition).toMatchObject({coverageAfter:mar,activeInvoice:null});
      expect(await read(id)).toMatchObject({status:'paid',coverageEndsAt:mar,futureRoute:null});
    } else if (first==='revoke') {
      expect(await read(id)).toMatchObject({futureRoute:null,canStillSettle:'manual',coverageEndsAt:deadline});
      expect((await pay(id,invoiceId)).status).toBe('settled');
    } else expect(await events(invoiceId,'closed')).toHaveLength(1);
  });
});
