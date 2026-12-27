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
} from '../../src/modules/payments/subscriptions';

const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const apr = '2027-04-01T04:00:00.000Z';
const may = '2027-05-01T04:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';
const { founderA, founderB, makerA } = SANDBOX_IDS.people;
const makerId = CATALOG_IDS.makers.a;
const marketId = SANDBOX_IDS.markets.pilot;
const policy = { agreementVersion:'v1', quote:{ taxBps:0, ttlMs:300_000, version:'test' } };
let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;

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
const bills = async () => (await db.query("SELECT * FROM subscription_invoices WHERE kind='renewal' ORDER BY starts_at")).rows;

// Simulate definitive website evidence for a single opted-in invoice. No collection worker.
async function resolve(agreementId:string, invoice:string, success:boolean) {
  const preview = await withTx(db,tx=>previewSubscriptionFunding(tx,makerA,clock,policy,
    { agreementId, action:'invoice', route:'website', invoiceId:invoice }));
  const consent = await withTx(db,tx=>confirmSubscriptionFunding(tx,makerA,clock,policy,randomUUID(),{preview,accepted:true}));
  const now = clock.now();
  const attempt = randomUUID(), journal = success ? randomUUID() : null, result = randomUUID();
  await withTx(db,async tx=>{
    await tx.query(`INSERT INTO subscription_attempts
      (id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
      VALUES ($1,$2,$3,1,'website',1999,'USD',$4,$5,$5)`,[attempt,invoice,consent.consentId,randomUUID(),now]);
    if (journal) {
      await tx.query(`INSERT INTO journals(id,kind,economic_event_key,currency,posting_count,posted_at)
        VALUES ($1,'subscription_collection',$2,'USD',2,$3)`,[journal,'subscription:'+invoice,now]);
      await tx.query(`INSERT INTO postings(journal_id,account,amount_minor,currency) VALUES
        ($1,'asset:processor_clearing',1999,'USD'),($1,'revenue:subscription',-1999,'USD')`,[journal]);
    }
    await tx.query(`INSERT INTO subscription_results(id,attempt_id,outcome,journal_id,evidence_ref,decided_at,recorded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$6)`,[result,attempt,success ? 'settled' : 'failed',journal,randomUUID(),now]);
    if (journal) await tx.query('INSERT INTO subscription_periods(invoice_id,settlement_id,recorded_at) VALUES ($1,$2,$3)',[invoice,result,now]);
  });
}

describe('P06-07 renewal invoices',()=>{
  beforeEach(async()=>{
    const { sb } = await freshWorld();
    close = () => sb.app.close();
    db = sb.deps.pool;
    clock = new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
  });
  afterEach(async()=>{ await close(); });

  it('serializes concurrent workers and a fresh transaction across a payout calendar shift',async()=>{
    const {agreementId,receipt,p} = await enroll(false,600);
    const pref = await choose(agreementId,'website',p);
    clock.set(feb);
    const workers = await Promise.all([renew(agreementId,feb,p),renew(agreementId,feb,p)]);
    expect(workers.map(x=>x.status).sort()).toEqual(['existing','issued']);
    const [invoice] = await bills();
    expect(invoice).toMatchObject({amount_minor:2119,tax_minor:120,terms:receipt,currency:'USD',
      due_at:new Date(feb),starts_at:new Date(feb),ends_at:new Date(mar),deadline_at:new Date(deadline)});
    await db.query(`INSERT INTO payout_cycles(maker_id,market_id,currency,version,effective_at,
      timezone,plan,cadence,anchor,cutoff_days_before,cutoff_time,run_time,minimum_minor) VALUES
      ($1,$2,'USD','a',$3,'America/New_York','premium','weekly','2027-01-02',0,'01:00','10:00',100),
      ($1,$2,'USD','b',$4,'America/New_York','premium','fortnightly','2027-02-02',0,'01:00','11:00',100)`,
      [makerId,marketId,jan,feb]);
    expect(await renew(agreementId,feb,p)).toMatchObject({status:'existing',invoiceId:invoice.id});
    expect(await bills()).toHaveLength(1);
    const events = await db.query(`SELECT payload FROM subscription_events WHERE kind='renewal_issued'`);
    expect(events.rows).toEqual([{payload:expect.objectContaining({consentId:pref.consentId,consentVersion:pref.version,route:'website'})}]);
    expect((await db.query('SELECT 1 FROM subscription_attempts WHERE invoice_id=$1',[invoice.id])).rowCount).toBe(0);
  });

  it('uses original anchor through DST, the last discount and first regular month',async()=>{
    const {agreementId} = await enroll();
    await choose(agreementId);
    for (const due of [feb,mar]) {
      clock.set(due);
      expect(await renew(agreementId,due)).toMatchObject({status:'issued'});
      clock.advance(3600_000);
      await resolve(agreementId,(await bills()).at(-1).id,true);
      expect(await renew(agreementId,due)).toMatchObject({status:'settled'});
    }
    clock.set(apr);
    expect(await renew(agreementId,apr)).toMatchObject({status:'issued'});
    expect((await bills()).map(b=>[b.amount_minor,b.ends_at.toISOString()])).toEqual([[1999,mar],[1999,apr],[2999,may]]);
  });

  it('never extends grace after a delayed run and skips missed periods',async()=>{
    const {agreementId} = await enroll();
    await choose(agreementId,'earnings');
    clock.set(feb);
    clock.advance(-1);
    expect(await renew(agreementId)).toMatchObject({status:'early'});
    clock.set(deadline);
    clock.advance(-1);
    expect(await renew(agreementId)).toMatchObject({status:'issued'});
    expect((await bills())[0].deadline_at).toEqual(new Date(deadline));
    clock.advance(1);
    expect(await renew(agreementId)).toMatchObject({status:'expired'});
    clock.set(apr);
    expect((await renew(agreementId,apr)).status).not.toBe('issued');
    expect(await bills()).toHaveLength(1);
  });

  it('never reconstructs a debt after a completely missed grace window',async()=>{
    const {agreementId} = await enroll();
    await choose(agreementId);
    clock.set(deadline);
    expect(await renew(agreementId)).toMatchObject({status:'expired'});
    expect(await bills()).toHaveLength(0);
  });

  it.each(['cancel','revoke','missing'] as const)('requires recurring consent for %s',async action=>{
    const {agreementId} = await enroll();
    if (action!=='missing') {
      await choose(agreementId);
      await choose(agreementId,action);
    }
    clock.set(feb);
    expect(await renew(agreementId)).toMatchObject({status:action==='missing'?'no_choice':'canceled'});
    expect(await bills()).toHaveLength(0);
  });

  it('does not renew an expired grant',async()=>{
    const {agreementId} = await enroll(true);
    clock.set(feb);
    expect(await renew(agreementId)).toMatchObject({status:'grant'});
    clock.set(mar);
    expect(await renew(agreementId,mar)).toMatchObject({status:'grant_expired'});
    expect(await bills()).toHaveLength(0);
  });

  it('keeps a declined payment on the same invoice and honors cancellation during grace',async()=>{
    const {agreementId} = await enroll();
    await choose(agreementId);
    clock.set(feb);
    await renew(agreementId);
    const [invoice] = await bills();
    await resolve(agreementId,invoice.id,false);
    expect(await renew(agreementId)).toMatchObject({status:'declined',invoiceId:invoice.id});
    await choose(agreementId,'cancel');
    expect(await renew(agreementId)).toMatchObject({status:'canceled'});
    expect(await bills()).toHaveLength(1);
  });

  it('requires renewed terms and uses the last prior instruction despite changes during grace',async()=>{
    const {agreementId} = await enroll();
    await choose(agreementId,'earnings');
    const final = await choose(agreementId,'website');
    clock.set(feb);
    await choose(agreementId,'earnings');
    expect(await renew(agreementId,feb,{...policy,agreementVersion:'v2'})).toMatchObject({status:'review'});
    expect(await renew(agreementId)).toMatchObject({status:'issued',consentId:final.consentId,route:'website'});
  });

  async function replacement(grant=false) {
    if (grant) {
      const start='2027-02-10T05:00:00.000Z';
      const scope = {marketId,makerId,offerRef:randomUUID(),reason:'replacement grant'};
      const terms = {opensAt:feb,endsAt:start,qualifiesFrom:feb,qualifiesUntil:start,currency:'USD',regularMinor:2999,
        kind:'grant',freeMonths:1,grantStartsAt:start,grantEndsAt:'2027-03-10T05:00:00.000Z'};
      for (const action of ['draft','approve','publish']) {
        await withTx(db,tx=>subscriptionOfferCommand(tx,action==='draft'?founderA:founderB,clock,randomUUID(),
          {...scope,action,...(action==='draft'?{terms,expectedVersion:0}:{expectedVersion:1})}));
      }
    }
    const quote = await withTx(db, tx=>subscriptionQuote(tx,makerA,clock,policy.quote,randomUUID()));
    return withTx(db,tx=>acceptSubscriptionQuote(tx,makerA,clock,policy,randomUUID(),{
      quote,agreementVersion:policy.agreementVersion,route:grant?'grant':'website',accepted:true,
    }));
  }

  it.each(['settled','unknown','failed','grant'])('checks a competing %s enrollment after a missed run',async outcome=>{
    const {agreementId} = await enroll();
    await choose(agreementId);
    clock.set(feb);
    clock.advance(5000);
    const accepted = await replacement(outcome==='grant');
    const other = await enrollSubscription(db,makerA,clock,policy,randomUUID(),{acceptanceId:accepted.id},{
      mode:'fake',charge:async r=>({...r,outcome,evidenceRef:randomUUID(),decidedAt:r.startedAt}),
    });
    expect(other.status).toBe(outcome==='unknown'?'reconcile':outcome==='grant'?'granted':outcome);
    clock.advance(5000);
    const decision = await renew(agreementId);
    expect(decision.status).toBe(outcome==='failed'?'issued':'review');
    expect(await bills()).toHaveLength(outcome==='failed'?1:0);
  });

  it('blocks a competing accepted quote if the old renewal commits first',async()=>{
    const {agreementId} = await enroll();
    await choose(agreementId);
    clock.set(feb);
    clock.advance(3000);
    const accepted = await replacement();
    expect(await renew(agreementId)).toMatchObject({status:'issued'});
    await expect(enrollSubscription(db,makerA,clock,policy,randomUUID(),{acceptanceId:accepted.id},{
      mode:'fake',charge:async()=>{throw new Error('unexpected dispatch');},
    })).rejects.toMatchObject({httpStatus:409});
    expect((await db.query('SELECT 1 FROM subscription_attempts')).rowCount).toBe(1);
  });

  it('preserves a historical election after immediate revocation during grace without starting a debit',async()=>{
    const {agreementId} = await enroll();
    const pref = await choose(agreementId,'earnings');
    clock.set(feb);
    const invoice = await renew(agreementId);
    expect(invoice).toMatchObject({status:'issued',consentId:pref.consentId});
    clock.advance(1);
    await choose(agreementId,'revoke');
    expect(await renew(agreementId)).toMatchObject({status:'existing',consentId:pref.consentId});
    expect((await db.query('SELECT 1 FROM subscription_attempts')).rowCount).toBe(1);
  });

  it('rolls back issuance if an outbox wait crosses the original deadline',async()=>{
    const {agreementId} = await enroll();
    await choose(agreementId);
    clock.set(deadline);
    clock.advance(-1);
    const lock = await db.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE outbox IN SHARE MODE');
      const action = renew(agreementId).catch(e=>e);
      let waited = false;
      for (let n=0;n<200;n++) {
        if ((await lock.query(`SELECT 1 FROM pg_locks WHERE relation='outbox'::regclass
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT granted`)).rowCount) {
          waited = true;
          break;
        }
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      clock.advance(1);
      await lock.query('COMMIT');
      expect(await action).toMatchObject({status:'expired'});
      expect(waited).toBe(true);
      expect(await bills()).toHaveLength(0);
      expect((await db.query("SELECT 1 FROM subscription_events WHERE kind='renewal_issued'")).rowCount).toBe(0);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });
});
