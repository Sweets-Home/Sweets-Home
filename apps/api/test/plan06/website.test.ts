import { randomUUID } from 'node:crypto';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { enqueueJob, LeaseLost, runDueJobs, type JobLease } from '../../src/platform/jobs';
import { subscriptionHandlers } from '../../src/platform/subscriptions';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding,
  previewSubscriptionFunding, materializeRenewal,
  runSubscriptionGrace, paySubscriptionWebsite, reconcileSubscriptionWebsite,
  collectRenewalEarnings, type WebsiteRequest, type WebsiteGateway, type FakeEnrollmentGateway,
} from '../../src/modules/payments/subscriptions';
import { type Sandbox } from '../../src/sandbox/driver';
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

async function enroll(grant=false, taxBps=0, provider?:FakeEnrollmentGateway) {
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
  const { agreementId, invoiceId } = await enrollSubscription(db, makerA, clock, p, randomUUID(), {acceptanceId:receipt.id}, provider??{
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


const query = async (sql:string, args:unknown[]=[]) => (await db.query(sql,args)).rows;

async function issue(route:'website'|'earnings'='earnings', tax=0) {
  const {agreementId,p} = await enroll(false,tax);
  await choose(agreementId,route,p);
  clock.set(feb);
  const invoice = await renew(agreementId,feb,p);
  if (invoice.status!=='issued') throw Error(invoice.status);
  return {...invoice,p};
}

async function authorize() {
  const {invoiceId,agreementId}=await issue('website');
  return oneOff(agreementId,invoiceId);
}

async function oneOff(agreementId:string,invoiceId:string,route:'website'|'earnings'='website') {
  const preview=await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,policy,{
    action:'invoice',route,invoiceId,agreementId,
  }));
  const {consentId}=await withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,policy,randomUUID(),{preview,accepted:true}));
  return {invoiceId,consentId};
}

function gateway() {
  let calls=0;
  let proof:unknown;
  const provider:WebsiteGateway={
    mode:'fake',account:'fake-subscriptions',
    charge:async req=>{
      calls++;
      proof={...req,evidenceRef:'fake:'+randomUUID(),decidedAt:clock.now().toISOString(),outcome:'settled'};
      return proof;
    },
    lookup:async()=>proof,
  };
  return {provider,calls:()=>calls,put:(x:unknown)=>{proof=x;}};
}

const pay=(body:{invoiceId:string;consentId:string},provider:WebsiteGateway,key=randomUUID())=>
  paySubscriptionWebsite(db,makerA,clock,policy,key,body,provider);
const lookup=(id:string,provider:WebsiteGateway)=>reconcileSubscriptionWebsite(db,id,clock,provider);
const chargeRecords=async(id:string)=>query(
  'SELECT r.id,p.id AS period,r.journal_id FROM subscription_results r JOIN subscription_periods p ON p.settlement_id=r.id WHERE r.invoice_id=$1',[id]);

describe('P06-10 · one invoice across website and earnings',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    clock=new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
  });
  afterEach(async()=>{await sb.app.close();});

  it('commits the claim before dispatch and deduplicates commands, browser returns and callbacks',async()=>{
    const body=await authorize();
    const g=gateway();
    const dispatch=g.provider.charge;
    g.provider.charge=async req=>{
      const rows=await query('SELECT request_ref FROM subscription_attempts WHERE id=$1',[req.attemptId]);
      if(rows[0]?.request_ref!==req.requestRef) throw Error('missing durable claim');
      await withTx(db,async tx=>{
        const [scope]=(await tx.query("SELECT pg_try_advisory_xact_lock(hashtextextended('payout:'||$1,0)) AS ok",[makerId])).rows;
        if(!scope.ok) throw Error('provider blocked by payout lock');
      });
      return dispatch(req);
    };
    const key=randomUUID();
    const a=await pay(body,g.provider,key);
    expect(a.status).toBe('settled');
    expect(await pay(body,g.provider,key)).toEqual(a);
    expect(await pay(body,g.provider)).toEqual(a);
    expect(await lookup(a.attemptId,g.provider)).toEqual(a);
    expect(g.calls()).toBe(1);
    expect(await chargeRecords(body.invoiceId)).toHaveLength(1);
    await withTx(db,tx=>collectRenewalEarnings(tx,body.invoiceId,clock,policy,account));
    expect(await chargeRecords(body.invoiceId)).toHaveLength(1);
  });

  it('resolves a lost response after fallback by provider occurrence time and preserves continuous coverage',async()=>{
    const body=await authorize();
    const g=gateway();
    const dispatch=g.provider.charge;
    g.provider.charge=async r=>{await dispatch(r);throw Error('lost response');};
    clock.advance(3600000);
    const pending=await pay(body,g.provider);
    expect(pending.status).toBe('pending');
    expect(await pay(body,g.provider)).toEqual(pending);
    clock.set(deadline);
    expect(await withTx(db,tx=>runSubscriptionGrace(tx,body.invoiceId,clock,policy,account))).toMatchObject({status:'pending',plan:'basic'});
    const settled=await lookup(pending.attemptId,g.provider);
    expect(settled.status).toBe('settled');
    expect(await lookup(pending.attemptId,g.provider)).toEqual(settled);
    const spans=await withTx(db,tx=>coverage(tx,makerId,clock.now()));
    expect(spans?.map(s=>s.kind)).toEqual(['paid','grace','paid']);
    expect(spans?.[2].to).toBe(Date.parse(mar));
    expect(spans?.[1].to).toBe(spans?.[2].from);
    expect(await chargeRecords(body.invoiceId)).toHaveLength(1);
    expect(g.calls()).toBe(1);
  });

  it('requires the invoice-specific election and an authenticated maker',async()=>{
    const {invoiceId,consentId}=await issue('website');
    const g=gateway();
    await expect(pay({invoiceId,consentId},g.provider)).rejects.toThrow();
    await expect(paySubscriptionWebsite(db,founderB,clock,policy,randomUUID(),{invoiceId,consentId},g.provider)).rejects.toThrow();
    expect(g.calls()).toBe(0);
  });

  it('checks the reconciliation lease after reading the claim and before lookup',async()=>{
    const body=await authorize();
    const g=gateway();
    g.provider.charge=async()=>undefined;
    const {attemptId}=await pay(body,g.provider);
    const steps:string[]=[];
    const lease:JobLease={
      withLease:async fn=>{
        const value=await withTx(db,fn);
        steps.push('read');
        return value;
      },
      assertLease:async()=>{steps.push('check');throw new LeaseLost();},
    };
    g.provider.lookup=async()=>{steps.push('lookup');};
    await expect(reconcileSubscriptionWebsite(db,attemptId,clock,g.provider,lease)).rejects.toBeInstanceOf(LeaseLost);
    expect(steps).toEqual(['read','check']);
  });

  it('lets only the replacement worker settle when a reconciliation lease is lost during lookup',async()=>{
    const body=await authorize();
    const gateway=new FakeSubscriptionGateway(clock);
    const charge=gateway.charge.bind(gateway);
    let charges=0;
    gateway.charge=async request=>{charges++;await charge(request);throw Error('lost reply');};
    const pending=await pay(body,gateway);
    expect(pending.status).toBe('pending');
    const kind='subscription.reconcile';
    const operationKey=kind+':'+pending.attemptId;
    const now=clock.now();
    await enqueueJob(db,{kind,operationKey,payload:{id:pending.attemptId},now,dueAt:now});
    const worker={...sb.deps,clock,subscriptionWorker:{version:'sandbox-v1' as const,gateway,policy}};
    const poll=()=>runDueJobs(worker,subscriptionHandlers);
    const job=()=>query('SELECT status,attempts FROM jobs WHERE operation_key=$1',[operationKey]);

    // Let the replacement claim the same job but hold its reply until the former owner returns.
    let entered!:()=>void, resume!:()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;});
    const paused=new Promise<void>(resolve=>{resume=resolve;});
    const read=gateway.lookup.bind(gateway);
    let replacement:Promise<number>|undefined;
    gateway.lookup=async request=>{
      if (!replacement) {
        clock.advance(60_001);
        replacement=poll();
        await Promise.race([started,replacement]);
      } else {
        entered();
        await paused;
      }
      return read(request);
    };
    try {
      await poll();
      expect(await job()).toEqual([{status:'leased',attempts:2}]);
      expect(await query('SELECT id FROM subscription_results WHERE invoice_id=$1',[body.invoiceId])).toEqual([]);
    } finally {
      resume();
      await replacement;
    }
    expect(await job()).toEqual([{status:'done',attempts:2}]);
    expect(await lookup(pending.attemptId,gateway)).toEqual({...pending,status:'settled'});
    expect(await chargeRecords(body.invoiceId)).toHaveLength(1);
    expect(charges).toBe(1);
  });

  it('keeps a pre-acceptance timeout pending until authoritative failure and never retries old consent',async()=>{
    const body=await authorize();
    const g=gateway();
    let request!:WebsiteRequest;
    g.provider.charge=async r=>{request=r;throw Error('timeout');};
    const p=await pay(body,g.provider);
    clock.advance(86400000);
    expect(await lookup(p.attemptId,g.provider)).toEqual(p);
    g.put({...request,evidenceRef:'fake:'+randomUUID(),outcome:'failed',decidedAt:clock.now().toISOString()});
    expect((await lookup(p.attemptId,g.provider)).status).toBe('failed');
    await expect(pay(body,g.provider)).rejects.toThrow();
    expect(await chargeRecords(body.invoiceId)).toHaveLength(0);
  });

  it.each(['account','currency','requestRef','invoiceId','amountMinor','late'])('quarantines %s anomalies exactly once',async field=>{
    const body=await authorize();
    const g=gateway();
    g.provider.charge=async r=>{
      const response={...r,evidenceRef:'fake:'+randomUUID(),outcome:'settled',decidedAt:clock.now().toISOString()};
      if(field==='late') {clock.set(deadline);response.decidedAt=deadline;}
      else Object.assign(response,{[field]:field==='amountMinor'?1:randomUUID()});
      g.put(response);
      return response;
    };
    const p=await pay(body,g.provider);
    expect(p.status).toBe('review');
    expect((await lookup(p.attemptId,g.provider)).status).toBe('review');
    expect(await chargeRecords(body.invoiceId)).toHaveLength(0);
    expect(await query('SELECT x.id FROM subscription_exceptions x JOIN subscription_events e ON e.id=x.event_id WHERE e.invoice_id=$1',[body.invoiceId])).toHaveLength(1);
  });

  it('recognizes first website payment once at the original anchor after loss and quote expiry',async()=>{
    const adapter=new FakeSubscriptionGateway(clock);
    const {invoiceId}=await enroll(false,600,{
      mode:'fake',charge:async r=>{await adapter.enrollment.charge(r);throw Error('lost');},
    });
    const [{id}]=await query('SELECT id FROM subscription_attempts WHERE invoice_id=$1',[invoiceId]);
    clock.advance(601000);
    const callbacks=await Promise.all([lookup(id,adapter),lookup(id,adapter)]);
    expect(callbacks.map(r=>r.status)).toEqual(['settled','settled']);
    expect(await chargeRecords(invoiceId)).toHaveLength(1);
    expect(await query(`SELECT e.id FROM subscription_events e JOIN subscription_results r
      ON r.invoice_id=e.invoice_id AND e.payload->>'resultId'=r.id::text
      WHERE e.invoice_id=$1 AND e.kind='settled' AND r.decided_at=$2`,[invoiceId,jan])).toHaveLength(1);
    expect(await query("SELECT id FROM subscription_exceptions WHERE state='open'")).toHaveLength(1);
  });

  it.each(['settled','failed','wrong'])('records conflicting first reply after an earlier %s callback',async result=>{
    const g=gateway();
    g.provider.lookup=async r=>({...r,evidenceRef:'fake-'+r.attemptId,decidedAt:r.startedAt,
      amountMinor:result==='wrong'?1:r.amountMinor,outcome:result==='failed'?'failed':'settled'});
    const {invoiceId}=await enroll(false,0,{
      mode:'fake',charge:async r=>{
        await lookup(r.attemptId,g.provider);
        return {...r,outcome:'settled',evidenceRef:'fake:'+randomUUID(),decidedAt:r.startedAt};
      },
    });
    expect(await chargeRecords(invoiceId)).toHaveLength(result==='settled'?1:0);
    expect(await query("SELECT id FROM subscription_exceptions WHERE state='open'")).toHaveLength(result==='wrong'?2:1);
    if (result==='failed') {
      clock.advance(1000);
      const quote=await withTx(db,tx=>subscriptionQuote(tx,makerA,clock,policy.quote,randomUUID()));
      const accepted=await withTx(db,tx=>acceptSubscriptionQuote(tx,makerA,clock,policy,randomUUID(),{
        quote,agreementVersion:policy.agreementVersion,route:'website',accepted:true,
      }));
      await expect(enrollSubscription(db,makerA,clock,policy,randomUUID(),{acceptanceId:accepted.id},
        new FakeSubscriptionGateway(clock).enrollment)).rejects.toThrow();
      expect(await query('SELECT id FROM subscription_attempts')).toHaveLength(1);
    }
  });

  it('does not accept a payment more than a minute after the month starts or let corrupted proof release the claim',async()=>{
    const {invoiceId}=await enroll(false,0,{mode:'fake',charge:async()=>undefined});
    const [{id}]=await query('SELECT id FROM subscription_attempts WHERE invoice_id=$1',[invoiceId]);
    const g=gateway();
    clock.advance(60_001);
    g.provider.lookup=async r=>({...r,evidenceRef:'fake:'+randomUUID(),decidedAt:clock.now().toISOString(),outcome:'settled'});
    expect((await lookup(id,g.provider)).status).toBe('review');
    expect(await chargeRecords(invoiceId)).toHaveLength(0);
  });

  it('requires a new one-off authorization after a confirmed canceled payment',async()=>{
    const {invoiceId,agreementId}=await issue('website');
    const body=await oneOff(agreementId,invoiceId);
    const g=gateway();
    const key=randomUUID();
    g.provider.charge=async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome:'canceled',decidedAt:r.startedAt});
    const receipt=await pay(body,g.provider,key);
    expect(receipt.status).toBe('failed');
    expect(await pay(body,g.provider,key)).toEqual(receipt);
    await expect(pay(body,g.provider)).rejects.toThrow();
    const retry=await oneOff(agreementId,invoiceId);
    const adapter=new FakeSubscriptionGateway(clock);
    const paid=await pay(retry,adapter);
    expect(paid.status).toBe('settled');
    expect(await lookup(paid.attemptId,adapter)).toEqual(paid);
    expect(await chargeRecords(invoiceId)).toHaveLength(1);
  });

  it('never issues earnings or a duplicate dispatch while an invoice has an active claim',async()=>{
    const {invoiceId,agreementId}=await issue('earnings');
    const body=await oneOff(agreementId,invoiceId);
    const g=gateway();
    let during:unknown;
    let duplicate:unknown;
    const dispatch=g.provider.charge;
    g.provider.charge=async r=>{
      during=await withTx(db,tx=>collectRenewalEarnings(tx,invoiceId,clock,policy,account));
      duplicate=await pay(body,g.provider);
      return dispatch(r);
    };
    const paid=await pay(body,g.provider);
    expect(paid.status).toBe('settled');
    expect(during).toMatchObject({status:'pending'});
    expect(duplicate).toEqual({...paid,status:'pending'});
    expect(await chargeRecords(invoiceId)).toHaveLength(1);
    expect(g.calls()).toBe(1);
  });

  it.each(['cancel','revoke'] as const)('fences stale dispatch after %s',async route=>{
    const {invoiceId,agreementId}=await issue('website');
    const body=await oneOff(agreementId,invoiceId);
    await choose(agreementId,route);
    const g=gateway();
    await expect(pay(body,g.provider)).rejects.toThrow();
    expect(g.calls()).toBe(0);
  });

  it.each([true,false])('classifies delayed success by whether payment preceded stop (%s)',async before=>{
    const {invoiceId,agreementId}=await issue('website');
    const body=await oneOff(agreementId,invoiceId);
    const g=gateway();
    g.provider.charge=async()=>undefined;
    const pending=await pay(body,g.provider);
    clock.advance(1000);
    await choose(agreementId,'cancel');
    clock.advance(1000);
    g.provider.lookup=async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome:'settled',
      decidedAt:before?r.startedAt:clock.now().toISOString()});
    expect((await lookup(pending.attemptId,g.provider)).status).toBe(before?'settled':'review');
    expect(await chargeRecords(invoiceId)).toHaveLength(before?1:0);
  });

  it.each(['failed','settled'])('quarantines separate success after %s and prevents a fresh charge',async outcome=>{
    const {invoiceId,agreementId}=await issue('website');
    const body=await oneOff(agreementId,invoiceId);
    const g=gateway();
    g.provider.charge=async r=>({...r,evidenceRef:'fake:'+randomUUID(),outcome,decidedAt:r.startedAt});
    const initial=await pay(body,g.provider);
    expect(initial.status).toBe(outcome);
    const ref='fake:'+randomUUID();
    g.provider.lookup=async r=>({...r,evidenceRef:ref,outcome:'settled',decidedAt:r.startedAt});
    const a=await lookup(initial.attemptId,g.provider);
    expect(a.status).toBe('review');
    expect(await lookup(initial.attemptId,g.provider)).toEqual(a);
    const retry=outcome==='failed'?await oneOff(agreementId,invoiceId):body;
    expect(await pay(retry,g.provider)).toEqual(a);
    expect(await query("SELECT id FROM subscription_exceptions WHERE state='open'")).toHaveLength(1);
    expect(await chargeRecords(invoiceId)).toHaveLength(outcome==='failed'?0:1);
  });

  it('preserves each distinct anomalous payment when the invoice is already held',async()=>{
    const body=await authorize();
    const g=gateway();
    g.provider.charge=async r=>({...r,amountMinor:1,evidenceRef:'fake:'+randomUUID(),outcome:'settled',decidedAt:r.startedAt});
    const a=await pay(body,g.provider);
    const ref='fake:'+randomUUID();
    g.provider.lookup=async r=>({...r,evidenceRef:ref,outcome:'settled',decidedAt:r.startedAt});
    expect((await lookup(a.attemptId,g.provider)).status).toBe('review');
    expect(await lookup(a.attemptId,g.provider)).toEqual(a);
    expect(await query("SELECT id FROM subscription_exceptions WHERE state='open'")).toHaveLength(2);
    expect(await chargeRecords(body.invoiceId)).toHaveLength(0);
  });
});
