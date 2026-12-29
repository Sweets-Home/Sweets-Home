import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';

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
import { recordPayoutSignal, recordPayoutCycle } from '../../src/modules/ledger/payouts';
import { subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { runDueJobs } from '../../src/platform/jobs';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { sandboxBatchPayouts, recordPayoutDestination } from '../../src/modules/ledger/execution/bridge';
import { api, drain, setupPayment, placeConfirmedOrder, type Sandbox } from '../../src/sandbox/driver';
import { handoffCodeFor } from '../../src/modules/handoff/code';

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
const proof = () => withTx(db,tx=>subscriptionResiduals(tx,scope,clock,account));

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

let fake: FakePayoutProvider;
const bridge=()=>sandboxBatchPayouts(sb.deps,fake);
const tick=async()=>{ sb.clock.advance(300001); await runDueJobs(sb.deps,bridge().handlers); };

async function freeze() {
  const invoiceId=await issue(await enroll());
  const used=await sell(2200);
  expect(await collect(invoiceId)).toMatchObject({status:'settled',remainingMinor:201});
  const whole=await sell(900);
  sb.clock.set(feb);
  const batch=await bridge().schedule(founderA,scope,runDate);
  expect(batch).toMatchObject({netMinor:900});
  expect(await query('SELECT payable_id FROM payout_items')).toEqual([{payable_id:whole.payableId}]);
  sb.clock.set('2027-02-01T14:00:00Z');
  const command={allocationId:batch!.batchId,attemptId:randomUUID(),replaces:null};
  const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[used.order]);
  const reserve=(tx:Tx)=>requestRefund(tx,{attemptId,sellerOrderId:used.order,remedyKey:randomUUID(),
    reason:'manual_refund',currency:'USD',amountMinor:1,now:sb.clock.now()});
  return {invoiceId,command,reserve,order:used.order};
}

async function replacement(command:Awaited<ReturnType<typeof freeze>>['command']) {
  const key=await bridge().queue(founderA,command);
  await tick();
  expect(fake.lookup(key)?.instruction.amountMinor).toBe(900);
  fake.report(key,{id:'failed',kind:'failed'});
  fake.report(key,{id:'returned',kind:'returned',currency:'USD',amountMinor:900,balanceRef:'returned_a'});
  fake.report(key,{id:'verified',kind:'destinationVerified',destination:'fake_a'});
  await bridge().reconcile(founderA,command.attemptId);
  return {...command,replaces:command.attemptId,attemptId:randomUUID()};
}

async function blockedBy(pid:number,pattern:string) {
  return vi.waitFor(async()=>{
    const rows=await query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query ILIKE $2',
      [pid,pattern]);
    expect(rows).toHaveLength(1);
    return rows[0].pid as number;
  },{timeout:5000});
}

describe('P06-12D · refund evidence between a frozen batch and a new provider send',()=>{
  beforeEach(async()=>{
    ({sb}=await freshWorld());
    db=sb.deps.pool;
    await setupPayment(sb,SANDBOX_IDS.people.buyer1);
    clock=new FakeClock(jan);
    fake=new FakePayoutProvider(account);
    await withTx(db,tx=>recordPayoutDestination(tx,scope,{provider:'fake',environment:'test',
      destination:'fake_a',account,reference:randomUUID(),observedAt:clock.now(),verified:true}));
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)",[founderA,jan]);
    await withTx(db,tx=>recordPayoutCycle(tx,scope,{version:'weekly1',plan:'premium',cadence:'weekly',anchor:runDate,
      effectiveAt:new Date(jan),cutoffDaysBefore:1,cutoffTime:'00:00',runTime:'09:00',minimumMinor:1}));
  });
  afterEach(async()=>{await sb.app.close();});

  describe('P06-12M · explicit Finance-only partial reservations',()=>{
    const reserve=(actor:string=founderA)=>bridge().scheduleWithResiduals(actor,scope,runDate);

    async function partial() {
      const bill=await issue(await enroll());
      const sale=await sell(2200);
      expect(await collect(bill)).toMatchObject({remainingMinor:201});
      sb.clock.set(feb);
      return sale;
    }

    it('fences authority, account, offsets, legacy promotion and all dispatch',async()=>{
      const part=await partial();
      await expect(reserve(makerA)).rejects.toThrow();
      await expect(sandboxBatchPayouts(sb.deps,new FakePayoutProvider('other'))
        .scheduleWithResiduals(founderA,scope,runDate)).rejects.toThrow('Payout scheduling fenced');
      const offset={id:'offset',authorizationRef:'terms',refundId:randomUUID(),amountMinor:1,
        scope:{...scope,account,sellerOrderId:part.order,paymentAttemptId:randomUUID(),chargeRef:'synthetic'}};
      await expect(bridge().scheduleWithResiduals(founderA,scope,runDate,offset)).rejects.toThrow('payout_residual_offset');
      expect(await bridge().schedule(founderA,scope,runDate)).toBeNull();
      expect(await query('SELECT 1 FROM payout_batches')).toEqual([]);
      const batch=await reserve();
      expect(batch).toMatchObject({netMinor:201});
      await expect(reserve(makerA)).rejects.toThrow();
      await expect(bridge().schedule(founderA,scope,runDate)).rejects.toThrow('payout_subscription_changed');
      sb.clock.set('2027-02-01T14:00:00Z');
      await expect(bridge().queue(founderA,{allocationId:batch!.batchId,attemptId:randomUUID(),replaces:null}))
        .rejects.toThrow('Subscription remainder dispatch disabled');
      expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
      expect(await query('SELECT 1 FROM payout_executions')).toEqual([]);
      expect(await query('SELECT 1 FROM payout_recovery_events')).toEqual([]);
    });

    it.each(['grant','run'])('rolls back a reservation waiting beyond its %s deadline',async mode=>{
      await partial();
      const end='2027-02-01T05:01:00Z';
      if (mode==='grant') await query("UPDATE role_grants SET expires_at=$1 WHERE role='FIN' AND person_id=$2",[end,founderA]);
      const held=await db.connect();
      try {
        await held.query('BEGIN');
        await held.query('LOCK TABLE payout_batch_bindings IN SHARE MODE');
        const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() pid');
        const pending=reserve().catch(error=>error);
        await blockedBy(pid,'%INSERT INTO payout_batch_bindings%');
        sb.clock.set(mode==='grant'?end:'2027-02-01T14:00:00.001Z');
        await held.query('COMMIT');
        expect(await pending).toMatchObject({message:mode==='grant'?'Payout authority expired':'outside_payout_window'});
      } finally {await held.query('ROLLBACK');held.release();}
      for (const table of ['payout_batches','payout_items','payout_subscription_checks','payout_batch_bindings']) {
        expect(await query('SELECT 1 FROM '+table)).toEqual([]);
      }
    });

    it('keeps the frozen mixed batch when a new invoice queues behind Finance',async()=>{
      const agreement=await enroll();
      const bill=await issue(agreement);
      await sell(2200);
      await collect(bill);
      await sell(1900);
      sb.clock.set('2027-03-01T04:59:59Z');
      const held=await db.connect();
      try {
        await held.query('BEGIN');
        await held.query('LOCK TABLE payout_batch_bindings IN SHARE MODE');
        const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() pid');
        const pending=bridge().scheduleWithResiduals(founderA,scope,'2027-03-01');
        const writer=await blockedBy(pid,'%INSERT INTO payout_batch_bindings%');
        const next=issue(agreement,'2027-03-01T05:00:00Z');
        await blockedBy(writer,'%pg_advisory_xact_lock%');
        await held.query('COMMIT');
        expect(await pending).toMatchObject({netMinor:2101});
        expect(await collect(await next)).toMatchObject({status:'short',eligibleMinor:0});
      } finally {await held.query('ROLLBACK');held.release();}
      expect(await query('SELECT 1 FROM payout_items')).toHaveLength(2);
      expect(await query('SELECT 1 FROM subscription_allocations')).toHaveLength(1);
    });
  });

  it.each([false,true])('rejects a new command after a refund on a consumed sale, replacement=%s',async retry=>{
    const {command,reserve}=await freeze();
    const send=retry?await replacement(command):command;
    await withTx(db,reserve);
    expect(await proof()).toBeNull();
    await expect(bridge().queue(founderA,send)).rejects.toThrow('payout_subscription_changed');
    expect(await query('SELECT 1 FROM payout_execution_commands WHERE attempt_id=$1',[send.attemptId])).toHaveLength(0);
    expect(await query('SELECT 1 FROM payout_batches')).toHaveLength(1);
  });

  it.each([false,true])('rechecks the same evidence after queue, replacement=%s',async retry=>{
    const {command,reserve}=await freeze();
    const send=retry?await replacement(command):command;
    const key=await bridge().queue(founderA,send);
    fake.beforeDispatch=async()=>{ await withTx(db,reserve); };
    await tick();
    expect(await proof()).toBeNull();
    expect(fake.lookup(key)).toBeUndefined();
    expect(await query('SELECT 1 FROM payout_execution_events WHERE attempt_id=$1',[send.attemptId])).toHaveLength(0);
  });

  it('allows paid reconciliation using the original uncertain key after a later refund',async()=>{
    const {command,reserve}=await freeze();
    const key=await bridge().queue(founderA,command);
    fake.loseNextResponse=true;
    await tick();
    const sent=fake.lookup(key)!;
    expect(sent.instruction.amountMinor).toBe(900);
    await withTx(db,reserve);
    fake.report(key,{kind:'paid',id:'settled'});
    await bridge().reconcile(founderA,command.attemptId);
    await bridge().reconcile(founderA,command.attemptId);
    expect(await query('SELECT attempt_id,payout_ref FROM payout_settlements')).toEqual([{
      attempt_id:command.attemptId,payout_ref:sent.payoutRef}]);
    expect(await query("SELECT 1 FROM payout_execution_events WHERE event->>'kind'='sent'")).toHaveLength(1);
  });

  it.each([false,true])('honors a committed refund and releases a rolled-back lock, rollback=%s',async rollback=>{
    const {command,reserve}=await freeze();
    const key=await bridge().queue(founderA,command);
    const first=await db.connect();
    try {
      await first.query('BEGIN');
      await reserve(first);
      const {rows:[{pid}]}=await first.query('SELECT pg_backend_pid() pid');
      const send=tick();
      await blockedBy(pid,'%payment_attempts%');
      await first.query(rollback?'ROLLBACK':'COMMIT');
      await send;
      expect(!!fake.lookup(key)).toBe(rollback);
      expect(await query("SELECT 1 FROM payout_execution_events WHERE event->>'kind'='sent'")).toHaveLength(rollback?1:0);
    } finally {await first.query('ROLLBACK');first.release();}
  });

  it.each([false,true])('serializes a later refund behind the send marker, replacement=%s',async retry=>{
    const {command,reserve}=await freeze();
    const send=retry?await replacement(command):command;
    const key=await bridge().queue(founderA,send);
    const block=await db.connect();
    try {
      await block.query('BEGIN');
      await block.query('LOCK TABLE payout_execution_events IN SHARE MODE');
      const {rows:[{pid}]}=await block.query('SELECT pg_backend_pid() pid');
      const pending=tick();
      const writer=await blockedBy(pid,'%INSERT INTO payout_execution_events%');
      const refund=withTx(db,reserve);
      await blockedBy(writer,'%payment_attempts%');
      await block.query('COMMIT');
      await Promise.all([pending,refund]);
      expect(fake.lookup(key)?.instruction).toMatchObject({...send,amountMinor:900});
      expect(await proof()).toBeNull();
      fake.report(key,{kind:'paid',id:'settled'});
      await bridge().reconcile(founderA,send.attemptId);
      expect(await query('SELECT attempt_id,payout_ref FROM payout_settlements')).toEqual([{
        attempt_id:send.attemptId,payout_ref:fake.lookup(key)?.payoutRef}]);
    } finally {await block.query('ROLLBACK');block.release();}
  });

  it('resumes the unchanged batch only after a settled refund is reviewed and resolved',async()=>{
    const {command,reserve,order,invoiceId}=await freeze();
    await withTx(db,reserve);
    await drain(sb);
    const [{id}]=await query('SELECT id FROM refund_reservations WHERE seller_order_id=$1 AND settled_at IS NOT NULL',[order]);
    await expect(bridge().queue(founderA,command)).rejects.toThrow('payout_subscription_changed');
    expect(await withTx(db,tx=>reviewSubscriptionRefund(tx,id,sb.clock))).toEqual([invoiceId]);
    await expect(bridge().queue(founderA,command)).rejects.toThrow('payout_subscription_changed');
    // Isolated decision fixture. No staff resolution endpoint or worker is activated.
    await db.query(`INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,version,recorded_at)
      SELECT event_id,$1,reason,'resolved',version+1,$2 FROM subscription_exceptions WHERE version=1`,
      [founderA,sb.clock.now()]);
    const key=await bridge().queue(founderA,command);
    expect(await bridge().queue(founderA,command)).toBe(key);
    await tick();
    expect(fake.lookup(key)?.instruction).toMatchObject({...command,amountMinor:900});
    expect(await query('SELECT 1 FROM payout_execution_commands')).toHaveLength(1);
  });
});
