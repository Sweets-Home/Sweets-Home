import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPool, withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { seedWorld, CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';

import { readFile, readdir } from 'node:fs/promises';
import { migrate } from '../../src/db/migrate';
import { applyRecovery } from '../../src/modules/ledger/recovery';
import { createRunDatabase, dropRunDatabase, retainRunDatabase } from '../helpers/run-db';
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
import { createSandbox, api, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';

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

type Item = {
  payableId:string;
  amount:number;
  ids?:Array<string|null>;
  reference?:string;
  total?:number;
  scheduledAt?:Date;
};

async function reserve(tx:Tx,line:Item) {
  const id=randomUUID();
  const at=line.scheduledAt ?? clock.now();
  await tx.query(`INSERT INTO payout_batches
    (id,maker_id,market_id,currency,version,run_date,cutoff_at,scheduled_at,run_at,item_count,offset_minor,net_minor)
    VALUES($1,$2,$3,'USD','weekly1',$4,$5,$5,$5,1,0,$6)`,
    [id,makerId,marketId,runDate,at,line.total ?? line.amount]);
  const refs=line.ids===undefined ? '' : ',subscription_allocation_ids';
  await tx.query(`INSERT INTO payout_items (batch_id,position,payable_id,availability_ref,amount_minor${refs})
    VALUES ($1,1,$2,$3,$4${refs?', $5::uuid[]':''})`,
    [id,line.payableId,line.reference ?? line.payableId,line.amount,...(refs?[line.ids]:[])]);
  return id;
}
const write = (line:Item) => withTx(db,tx=>reserve(tx,line));
const idsFor = async (payableId:string) => (await query(
  'SELECT id FROM subscription_allocations WHERE payable_id=$1 ORDER BY offset_minor',[payableId])).map(x=>x.id as string);

async function cost(amount=2200) {
  const agreement=await enroll();
  const invoice=await issue(agreement);
  const sale=await sell(amount);
  expect(await collect(invoice)).toMatchObject({status:'settled',remainingMinor:amount-1999});
  return {...sale,agreement,ids:await idsFor(sale.payableId),amount:amount-1999};
}

describe('P06-12E · exact residual reservation evidence in 042',()=>{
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

  it('stores the precise unspent $2.01 and no settlement or payment instruction',async()=>{
    const line=await cost();
    const id=await write(line);
    expect(await query(`SELECT amount_minor,subscription_allocation_ids FROM payout_items WHERE batch_id=$1`,[id]))
      .toEqual([{amount_minor:201,subscription_allocation_ids:line.ids}]);
    expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
    expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
  });

  it('rejects legacy full reservation over a settled slice',async()=>{
    const {payableId}=await cost();
    await expect(write({payableId,amount:2200})).rejects.toMatchObject({code:'23514'});
    expect(await query('SELECT 1 FROM payout_batches')).toEqual([]);
  });

  it('only accepts all prior settlements in offset order',async()=>{
    const first=await cost(4200);
    const next=await issue(first.agreement,'2027-03-01T05:00:00.000Z');
    expect(await collect(next)).toMatchObject({status:'settled',remainingMinor:202});
    const ids=await idsFor(first.payableId);
    expect(ids).toHaveLength(2);
    for (const refs of [[],first.ids,[ids[1]],[ids[1],ids[0]],[ids[0],ids[0]],[ids[0],null],[ids[0],randomUUID()]]) {
      await expect(write({...first,ids:refs,amount:202})).rejects.toMatchObject({code:'23514'});
    }
    await write({...first,ids,amount:202});
    expect(await query('SELECT amount_minor FROM payout_items')).toEqual([{amount_minor:202}]);
  });

  it('rejects an extra cent, an omitted cent, and a settlement after the batch was signed',async()=>{
    const line=await cost();
    for (const amount of [200,202,2200]) {
      await expect(write({...line,amount})).rejects.toMatchObject({code:'23514'});
    }
    await expect(write({...line,scheduledAt:new Date(+clock.now()-1)})).rejects.toMatchObject({code:'23514'});
    expect(await query('SELECT 1 FROM payout_items')).toEqual([]);
  });

  it('preserves scope, immutable references and deferred batch totals',async()=>{
    const line=await cost();
    const other=await sell(2200,true);
    await expect(write({...line,payableId:other.payableId})).rejects.toMatchObject({code:'23514'});
    await expect(write({...line,reference:other.payableId})).rejects.toMatchObject({code:'23514'});
    await expect(write({...line,total:202})).rejects.toThrow('payout batch incomplete or unbalanced');
    expect(await query('SELECT 1 FROM payout_batches')).toEqual([]);
    const id=await write(line);
    await expect(query('UPDATE payout_items SET subscription_allocation_ids=NULL WHERE batch_id=$1',[id])).rejects.toThrow();
    expect(await query('SELECT subscription_allocation_ids FROM payout_items')).toEqual([{subscription_allocation_ids:line.ids}]);
  });

  it('allows the legacy full item only with no allocation evidence',async()=>{
    const {payableId}=await sell(2200);
    await expect(write({payableId,amount:2200,ids:[randomUUID()]})).rejects.toMatchObject({code:'23514'});
    await expect(write({payableId,amount:2200,ids:[]})).rejects.toMatchObject({code:'23514'});
    await expect(write({payableId,amount:201})).rejects.toMatchObject({code:'23514'});
    await write({payableId,amount:2200});
    expect(await query('SELECT subscription_allocation_ids FROM payout_items')).toEqual([{subscription_allocation_ids:null}]);
  });

  async function race(first:(tx:Tx)=>Promise<unknown>,second:(tx:Tx)=>Promise<unknown>) {
    const held=await db.connect();
    let pending:Promise<unknown>|undefined;
    try {
      await held.query('BEGIN');
      await first(held);
      const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() AS pid');
      pending=withTx(db,second).catch(error=>error);
      await vi.waitFor(async()=>expect(await query(
        'SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))',[pid])).toHaveLength(1),{timeout:5000});
      await held.query('COMMIT');
      return await pending;
    } finally {
      await held.query('ROLLBACK');
      held.release();
      await pending;
    }
  }

  it.each([true,false])('conserves one payable across competing inserts, earnings first=%s',async first=>{
    const invoice=await issue(await enroll());
    const {payableId}=await sell(2200);
    const batch=(tx:Tx)=>reserve(tx,{payableId,amount:2200});
    const fund=(tx:Tx)=>collectRenewalEarnings(tx,invoice,clock,policy,account);
    if (first) {
      expect(await race(fund,batch)).toMatchObject({code:'23514'});
      await write({payableId,amount:201,ids:await idsFor(payableId)});
    } else {
      expect(await race(batch,fund)).toMatchObject({status:'short',eligibleMinor:0});
    }
    expect(await query('SELECT amount_minor FROM payout_items')).toEqual([{amount_minor:first?201:2200}]);
    expect(await query('SELECT amount_minor FROM subscription_allocations')).toEqual(first?[{amount_minor:1999}]:[]);
  });

  it.each([true,false])('serializes a standalone paid import against a full item, paid first=%s',async first=>{
    clock.set(feb);
    const {order,payableId}=await sell(2200);
    const [charge]=await query("SELECT id,provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[order]);
    const pay=(tx:Tx)=>applyRecovery(tx,{...scope,sellerOrderId:order,paymentAttemptId:charge.id,account,
      chargeRef:charge.provider_object_id},{kind:'paid',actor:founderA,id:'payment',payableId,amountMinor:2200,
      payoutMinor:2200,payoutRef:'paid_1',allocationRef:'import_1',paidAt:clock.now().toISOString()},()=>clock.now());
    const batch=(tx:Tx)=>reserve(tx,{payableId,amount:2200});
    expect(await (first?race(pay,batch):race(batch,pay))).toMatchObject({code:'23514'});
    expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(first?1:0);
    expect(await query('SELECT 1 FROM payout_items')).toHaveLength(first?0:1);
  });

  it('blocks an allocation appended directly to the reserved remainder',async()=>{
    const line=await cost();
    await write(line);
    // Check the early reservation guard before the independent 039 total check.
    await expect(query(`INSERT INTO subscription_allocations
      (settlement_id,maker_id,market_id,currency,payable_id,amount_minor,offset_minor)
      SELECT settlement_id,maker_id,market_id,currency,payable_id,1,1999 FROM subscription_allocations WHERE id=$1`,
      [line.ids[0]])).rejects.toMatchObject({code:'23514',message:'subscription source already reserved or paid'});
  });

  it('refuses a stale transaction snapshot for a new reservation',async()=>{
    const {payableId}=await sell(2200);
    await expect(withTx(db,async tx=>{
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return reserve(tx,{payableId,amount:2200});
    })).rejects.toMatchObject({code:'25000'});
  });
});

it('upgrades populated 041 once, preserving historical full items and rolling back an interrupted upgrade',async()=>{
  const owner=await createRunDatabase();
  db=createPool(owner.url,10);
  const dir=new URL('../../src/db/migrations/',import.meta.url);
  const file='042_subscription_payout_items.sql';
  try {
    await db.query('CREATE TABLE schema_migrations(id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const name of (await readdir(dir)).filter(n=>n.endsWith('.sql') && n<file).sort()) {
      const sql=await readFile(new URL(name,dir),'utf8');
      await withTx(db,async tx=>{
        await tx.query(sql);
        await tx.query('INSERT INTO schema_migrations(id) VALUES ($1)',[name]);
      });
    }
    await withTx(db,seedWorld);
    sb=await createSandbox({pool:db,clock:new FakeClock('2026-12-07T15:00:00Z')});
    try {
      clock=new FakeClock(feb);
      await setupPayment(sb,SANDBOX_IDS.people.buyer1);
      await withTx(db,tx=>recordPayoutCycle(tx,scope,{version:'weekly1',plan:'premium',cadence:'weekly',anchor:runDate,
        effectiveAt:new Date(jan),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1}));
      const {payableId}=await sell(2200);
      await write({payableId,amount:2200});
      const before=await query('SELECT * FROM payout_items');
      const rows=await query('SELECT * FROM payout_batches');
      const sql=await readFile(new URL(file,dir),'utf8');
      await expect(withTx(db,async tx=>{
        await tx.query(sql);
        throw Error('synthetic interruption');
      })).rejects.toThrow('synthetic interruption');
      expect(await query('SELECT * FROM payout_items')).toEqual(before);
      expect((await migrate(db))[0]).toBe(file);
      expect(await migrate(db)).toEqual([]);
      expect(await query('SELECT * FROM payout_items')).toEqual([{...before[0],subscription_allocation_ids:null}]);
      expect(await query('SELECT * FROM payout_batches')).toEqual(rows);
    } finally {await sb.app.close();}
  } finally {
    await db.end();
    if (process.env.KEEP_TEST_DB==='1') await retainRunDatabase(owner.dbName,owner);
    else await dropRunDatabase(owner.dbName,owner);
  }
},120_000);
