import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding,
  previewSubscriptionFunding, materializeRenewal,
  runSubscriptionGrace, currentGraceReminder, graceCandidates,
  collectRenewalEarnings, previewRenewalEarnings,
} from '../../src/modules/payments/subscriptions';

import { reviseListing, publishListing } from '../../src/modules/catalog/listings';
import { addStock } from '../../src/modules/inventory/stock';
import { recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { api, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';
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
  const { agreementId, invoiceId } = await enrollSubscription(db, makerA, clock, p, randomUUID(), {acceptanceId:receipt.id}, {
    mode:'fake', charge:async r => ({...r, outcome:'settled', evidenceRef:randomUUID(), decidedAt:r.startedAt}),
  });
  return { agreementId, receipt, p, invoiceId };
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


const run = (id:string) => withTx(db,tx=>runSubscriptionGrace(tx,id,clock,policy,account));
const reminder = (id:string) => withTx(db,tx=>currentGraceReminder(tx,id,clock,policy,account));
const due = (after?:string) => withTx(db,tx=>graceCandidates(tx,makerId,clock,1,after));
const events = async (kind:string) => query(
  "SELECT * FROM subscription_events WHERE source='subscription.grace' AND kind=$1",[kind]);

describe('P06-09 · effective grace and bounded recovery',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setupPayment(sb,SANDBOX_IDS.people.buyer1);
    clock=new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
  });
  afterEach(async()=>{await sb.app.close();});

  it('rechecks F9 after a release and carries the original anchor through a late payment', async()=>{
    const {invoiceId,agreementId}=await issue();
    await sell(900);
    expect(await due()).toEqual([invoiceId]);
    expect(await due(invoiceId)).toEqual([]);
    const [a,b]=await Promise.all([run(invoiceId),run(invoiceId)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({plan:'premium',status:'grace',dueMinor:1999,eligibleMinor:900,
      shortfallMinor:1099,collectedMinor:0,route:'earnings',dueAt:feb,deadlineAt:deadline});
    if (a.status!=='grace') throw Error(a.status);
    expect(await reminder(a.reminderId)).toMatchObject({shortfallMinor:1099});
    expect(await events('reminder')).toHaveLength(1);
    clock.set(deadline);
    clock.advance(-1);
    await sell(1300,true,false,clock.now());
    expect(await reminder(a.reminderId)).toBeNull();
    expect(await query('SELECT * FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).toHaveLength(0);
    const results=await Promise.all([run(invoiceId),run(invoiceId)]);
    for(const item of results) expect(item).toMatchObject({status:'settled',collectedMinor:1999});
    expect(await query('SELECT * FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).toHaveLength(1);
    expect(await due()).toEqual([]);
    clock.set(deadline);
    expect(await run(invoiceId)).toMatchObject({status:'settled'});
    expect(await reminder(a.reminderId)).toBeNull();
    expect(await events('fallback')).toHaveLength(0);
    expect((await withTx(db,tx=>coverage(tx,makerId,clock.now())))?.at(-1)).toMatchObject({
      from:Date.parse(deadline)-1, to:Date.parse(mar),kind:'paid'});
    clock.set(mar);
    expect(await renew(agreementId,mar)).toMatchObject({status:'issued',dueAt:mar,amountMinor:1999});
  });

  it.each(['website','earnings'] as const)('closes confirmed unpaid %s once, with no late debit',async route=>{
    const {invoiceId}=await issue(route);
    clock.set(deadline);
    clock.advance(-1);
    const before=await run(invoiceId);
    if (before.status!=='grace') throw Error(before.status);
    expect(before).toMatchObject({plan:'premium',route,shortfallMinor:1999});
    clock.advance(1);
    await sell(2000,true,false,clock.now());
    expect(await reminder(before.reminderId)).toBeNull();
    expect(await run(invoiceId)).toMatchObject({status:'expired',plan:'basic',deadlineAt:deadline});
    clock.advance(1);
    expect(await run(invoiceId)).toMatchObject({status:'expired',plan:'basic'});
    expect(await due()).toEqual([]);
    expect(await events('fallback')).toHaveLength(1);
    expect(await events('closed')).toHaveLength(1);
    expect(await query('SELECT * FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).toHaveLength(0);
  });

  it('keeps a website-only invoice online even with enough earnings, then stops on cancellation',async()=>{
    const {invoiceId,agreementId}=await issue('website');
    await sell(2200);
    const result=await run(invoiceId);
    if (result.status!=='grace') throw Error(result.status);
    expect(result).toMatchObject({route:'website',shortfallMinor:1999,eligibleMinor:0});
    clock.advance(50);
    await choose(agreementId,'cancel');
    expect(await reminder(result.reminderId)).toBeNull();
    expect(await run(invoiceId)).toMatchObject({status:'canceled',plan:'basic'});
    expect(await query('SELECT * FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).toHaveLength(0);
    expect(await due()).toEqual([]);
  });

  it('fences an unresolved claim at expiry for reconciliation without finalizing debt',async()=>{
    const {invoiceId,agreementId}=await issue('website');
    const preview=await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,policy,
      {agreementId,invoiceId,route:'website',action:'invoice'}));
    const consent=await withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,policy,
      randomUUID(),{preview,accepted:true}));
    await db.query(`INSERT INTO subscription_attempts
      (invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
      VALUES ($1,$2,1,'website',1999,'USD',$3,$4,$4)`,[invoiceId,consent.consentId,randomUUID(),clock.now()]);
    expect(await run(invoiceId)).toMatchObject({status:'pending',plan:'premium'});
    clock.set(deadline);
    const a=await run(invoiceId);
    expect(a).toMatchObject({status:'pending',plan:'basic'});
    expect(await run(invoiceId)).toEqual(a);
    expect(await events('reconcile')).toHaveLength(1);
    expect(await events('closed')).toHaveLength(0);
    expect(await events('reminder')).toHaveLength(0);
    expect(await query('SELECT * FROM subscription_results WHERE invoice_id=$1',[invoiceId])).toHaveLength(0);
  });

  it('keeps the 72 elapsed hours through the spring clock change',async()=>{
    clock.set('2027-02-13T15:00:00.000Z');
    const {agreementId}=await enroll();
    await choose(agreementId);
    const start='2027-03-13T15:00:00.000Z';
    clock.set(start);
    const bill=await renew(agreementId,start);
    if (bill.status!=='issued') throw Error(bill.status);
    clock.advance(72*3600_000-1);
    expect(await run(bill.invoiceId)).toMatchObject({status:'grace',dueAt:start,
      deadlineAt:'2027-03-16T15:00:00.000Z',deadlineLocal:'2027-03-16T11:00:00.000-04:00'});
    clock.advance(1);
    expect(await run(bill.invoiceId)).toMatchObject({status:'expired'});
    clock.advance(1);
    expect(await run(bill.invoiceId)).toMatchObject({status:'expired'});
  });

  it('ends a grant without invoicing or automatic conversion',async()=>{
    const {invoiceId}=await enroll(true);
    expect(await run(invoiceId)).toMatchObject({status:'early'});
    clock.set(feb);
    expect(await run(invoiceId)).toMatchObject({status:'grant',plan:'premium'});
    clock.set(mar);
    expect(await due()).toEqual([invoiceId]);
    expect(await run(invoiceId)).toMatchObject({status:'grant_expired',plan:'basic'});
    expect(await run(invoiceId)).toMatchObject({status:'grant_expired',plan:'basic'});
    expect(await events('fallback')).toHaveLength(1);
    expect(await due()).toEqual([]);
    expect(await query('SELECT * FROM subscription_attempts')).toHaveLength(0);
    expect(await query('SELECT * FROM subscription_invoices')).toHaveLength(1);
  });

  it('fences stale pre-deadline work and reminder reads after a durable closure',async()=>{
    const {invoiceId}=await issue();
    const before=await run(invoiceId);
    if (before.status!=='grace') throw Error(before.status);
    await sell(2000);
    clock.set(deadline);
    expect(await run(invoiceId)).toMatchObject({status:'expired'});
    clock.advance(-1);
    expect(await run(invoiceId)).toMatchObject({status:'expired'});
    expect(await reminder(before.reminderId)).toBeNull();
    expect(await events('closed')).toHaveLength(1);
    expect(await query('SELECT * FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).toHaveLength(0);
  });

  it('closes a reconciled failure without a second fallback',async()=>{
    const {invoiceId,agreementId}=await issue('website');
    const initial=await run(invoiceId);
    if (initial.status!=='grace') throw Error(initial.status);
    const preview=await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,policy,
      {agreementId,invoiceId,route:'website',action:'invoice'}));
    const consent=await withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,policy,
      randomUUID(),{preview,accepted:true}));
    const {rows:[attempt]}=await db.query(`INSERT INTO subscription_attempts
      (invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
      VALUES ($1,$2,1,'website',1999,'USD',$3,$4,$4) RETURNING id`,[invoiceId,consent.consentId,randomUUID(),clock.now()]);
    clock.set(deadline);
    expect(await run(invoiceId)).toMatchObject({status:'pending',plan:'basic'});
    expect(await due()).toEqual([]);
    clock.advance(100);
    await db.query(`INSERT INTO subscription_results(attempt_id,outcome,evidence_ref,decided_at,recorded_at)
      VALUES ($1,'failed',$2,$3,$3)`,[attempt.id,randomUUID(),clock.now()]);
    expect(await due()).toEqual([invoiceId]);
    clock.advance(-101);
    expect(await reminder(initial.reminderId)).toBeNull();
    for (const operation of [previewRenewalEarnings,collectRenewalEarnings]) {
      expect(await withTx(db,tx=>operation(tx,invoiceId,clock,policy,account))).toMatchObject({status:'expired'});
    }
    expect(await run(invoiceId)).toMatchObject({status:'expired',plan:'basic'});
    expect(await events('closed')).toHaveLength(0);
    clock.advance(101);
    expect(await run(invoiceId)).toMatchObject({status:'expired',plan:'basic'});
    expect(await due()).toEqual([]);
    expect(await events('closed')).toHaveLength(1);
    expect(await events('fallback')).toHaveLength(1);
  });
  it('rolls back the reminder when the outbox write passes the deadline',async()=>{
    const {invoiceId}=await issue('website');
    clock.set(deadline);
    clock.advance(-1);
    const lock=await db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE outbox IN SHARE MODE');
      const action=run(invoiceId).catch(e=>e);
      let waited=false;
      for(let n=0;n<200;n++){
        if ((await lock.query(`SELECT FROM pg_locks WHERE relation='outbox'::regclass
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT granted`)).rowCount) {
          waited=true;
          break;
        }
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      clock.advance(1);
      await lock.query('COMMIT');
      expect(await action).toMatchObject({status:'expired'});
      expect(waited).toBe(true);
      expect(await events('reminder')).toEqual([]);
      expect(await events('fallback')).toHaveLength(1);
      expect(await query("SELECT FROM audit_events WHERE action='subscription.grace.reminder'")).toEqual([]);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });

  it('picks up a grant closed early under review without waiting for its original end',async()=>{
    const {invoiceId}=await enroll(true);
    clock.set('2027-02-15T05:00:00.000Z');
    await db.query(`INSERT INTO subscription_closures(period_id,closed_at,reviewer_id,reason,evidence_ref,recorded_at)
      SELECT id,$2,$3,'reviewed',$4,$2 FROM subscription_periods WHERE invoice_id=$1`,
      [invoiceId,clock.now(),founderB,randomUUID()]);
    expect(await due()).toEqual([invoiceId]);
    expect(await run(invoiceId)).toMatchObject({status:'grant_expired',plan:'basic',endedAt:clock.now().toISOString()});
    expect(await due()).toEqual([]);
    expect(await events('fallback')).toHaveLength(1);
  });

  it('recalculates reminder shortfall and suppresses the old reason when earnings are revoked',async()=>{
    const {invoiceId,agreementId}=await issue();
    const first=await run(invoiceId);
    if (first.status!=='grace') throw Error(first.status);
    await sell(900);
    expect(await reminder(first.reminderId)).toMatchObject({shortfallMinor:1099,route:'earnings'});
    await choose(agreementId,'revoke');
    expect(await reminder(first.reminderId)).toBeNull();
    const next=await run(invoiceId);
    expect(next).toMatchObject({status:'grace',route:'website',shortfallMinor:1999});
    expect(await run(invoiceId)).toEqual(next);
    expect(await events('reminder')).toHaveLength(2);
    expect(await query('SELECT * FROM subscription_attempts WHERE invoice_id=$1',[invoiceId])).toHaveLength(0);
  });
});
