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
import { recordPayoutSignal, recordPayoutCycle, schedulePayout } from '../../src/modules/ledger/payouts';
import { lockSources, recheckResidualReservation } from '../../src/modules/ledger/payouts/batch';
import { applyRecovery } from '../../src/modules/ledger/recovery';
import { postJournal } from '../../src/modules/ledger/journals';
import * as store from '../../src/modules/ledger/execution/store';
import { prepare } from '../payments/partial-refunds/fixture';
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

  describe('P06-12Y · internal evidence before a first partial command',()=>{
    const now=()=>sb.clock.now();
    const check=(id:string,acct=account)=>withTx(db,tx=>recheckResidualReservation(tx,id,acct,now));
    const reserve=()=>bridge().scheduleWithResiduals(founderA,scope,runDate);
    const positions=()=>query('SELECT * FROM payout_items ORDER BY position');

    async function sales() {
      const bill=await issue(await enroll());
      const part=await sell(2200);
      expect(await collect(bill)).toMatchObject({status:'settled',remainingMinor:201});
      return part;
    }

    async function mixed() {
      const part=await sales();
      const whole=await sell(900);
      sb.clock.set(feb);
      const batch=(await reserve())!;
      expect(batch.netMinor).toBe(1101);
      sb.clock.set(batch.runAt.toISOString());
      return {part,whole,batch,id:batch.batchId};
    }

    describe('P06-12Z · explicit command and pre-send fences',()=>{
      const start=()=>api(sb,founderA,'POST','/v1/ops/payout-runs',{action:'start',makerId,runDate},
        {idempotencyKey:randomUUID()});
      const sent=()=>query("SELECT attempt_id FROM payout_execution_events WHERE event->>'kind'='sent'");
      const refund=async(sellerOrderId:string)=>{
        const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",
          [sellerOrderId]);
        return (tx:Tx)=>requestRefund(tx,{attemptId,sellerOrderId,remedyKey:randomUUID(),
          reason:'manual_refund',currency:'USD',amountMinor:1,now:now()});
      };

      it('requires the explicit Finance request even with the true actor and grant',async()=>{
        const {id}=await mixed();
        const [grant]=await query(`SELECT id AS "grantId",expires_at AS "expiresAt" FROM role_grants
          WHERE person_id=$1 AND role='FIN' AND revoked_at IS NULL`,[founderA]);
        expect(grant).toBeDefined();
        await expect(bridge().start(founderA,id,grant)).rejects.toThrow('Missing residual command');
        expect(await query('SELECT 1 FROM payout_executions')).toEqual([]);
        expect(await query("SELECT 1 FROM jobs WHERE kind='payout.send'")).toEqual([]);
        expect((await start()).status).toBe(202);
        expect(await bridge().start(founderA,id,grant)).toBe('payout.send:'+id);
        expect(await query("SELECT 1 FROM jobs WHERE kind='payout.send'")).toHaveLength(1);
      });

      it('blocks a send when the clock goes backwards during its last marker wait',async()=>{
        const {id}=await mixed();
        expect((await start()).status).toBe(202);
        const block=await db.connect();
        try {
          await block.query('BEGIN');
          await block.query('LOCK TABLE payout_execution_events IN SHARE MODE');
          const {rows:[{pid}]}=await block.query('SELECT pg_backend_pid() pid');
          const worker=tick();
          await blockedBy(pid,'%INSERT INTO payout_execution_events%');
          sb.clock.set(new Date(+now()-1).toISOString());
          await block.query('COMMIT');
          await worker;
        } finally {await block.query('ROLLBACK');block.release();}
        expect(await sent()).toEqual([]);
        expect(fake.lookup('payout.send:'+id)).toBeUndefined();
      });

      it('sees the renewal which commits while Finance waits for the maker',async()=>{
        const invoice=await issue(await enroll());
        const sale=await sell(2200);
        sb.clock.set('2027-02-01T14:00:00Z');
        const writer=await db.connect();
        try {
          await writer.query('BEGIN');
          const {rows:[{pid}]}=await writer.query('SELECT pg_backend_pid() pid');
          expect(await collectRenewalEarnings(writer,invoice,clock,policy,account)).toMatchObject({remainingMinor:201});
          const request=start();
          await blockedBy(pid,'%pg_advisory_xact_lock%');
          await writer.query('COMMIT');
          expect(await request).toMatchObject({status:202,body:{netMinor:201}});
        } finally {await writer.query('ROLLBACK');writer.release();}
        expect(await positions()).toMatchObject([{payable_id:sale.payableId,amount_minor:201}]);
        expect(await query('SELECT amount_minor FROM subscription_allocations')).toEqual([{amount_minor:1999}]);
      });

      describe('P06-12Z · 043 command history before the marker',()=>{
        it.each(['tie','later','microsecond'])('compares a repeated destination review at the exact queue time, %s',async timing=>{
          const {id}=await mixed();
          const first='payout.send:'+id;
          expect((await start()).status).toBe(202);
          await tick();
          fake.report(first,{id:'failed',kind:'failed'});
          fake.report(first,{id:'returned',kind:'returned',amountMinor:1101,currency:'USD',balanceRef:'test_a'});
          fake.report(first,{id:'verified',kind:'destinationVerified',destination:'fake_a'});
          await bridge().reconcile(founderA,id);
          const next={allocationId:id,replaces:id,attemptId:randomUUID()};
          const key=await bridge().replaceResidual(founderA,next);
          const commands=()=>query('SELECT * FROM payout_execution_commands ORDER BY attempt_id');
          const queued=await commands();
          expect(queued).toHaveLength(2);
          fake.report(first,{id:'again',kind:'destinationVerified',destination:'fake_a'});
          if (timing==='microsecond') {
            // The JS fake clock rounds this observation to the command instant.
            // Commit the matching provider fact while the worker waits for the execution.
            const writer=await db.connect();
            try {
              await writer.query('BEGIN');
              const {rows:[{pid}]}=await writer.query(`SELECT pg_backend_pid() pid FROM payout_executions
                WHERE allocation_id=$1 FOR UPDATE`,[id]);
              await writer.query(`INSERT INTO payout_execution_events(allocation_id,attempt_id,payout_ref,event,recorded_at)
                SELECT allocation_id,attempt_id,payout_ref,event||jsonb_build_object('id','provider:again'),
                  recorded_at+interval '1 microsecond' FROM payout_execution_events
                WHERE allocation_id=$1 AND event->>'kind'='destinationVerified'`,[id]);
              const worker=tick();
              await blockedBy(pid,'%FROM payout_executions%FOR UPDATE%');
              await writer.query('COMMIT');
              await worker;
            } finally {await writer.query('ROLLBACK');writer.release();}
          } else {
            if (timing==='later') sb.clock.advance(1);
            await bridge().reconcile(founderA,id);
            await tick();
          }
          expect(await commands()).toEqual(queued);
          expect(await query(`SELECT event->>'id' AS id FROM payout_execution_events
            WHERE event->>'kind'='destinationVerified' ORDER BY ordinal`)).toEqual([{id:'provider:verified'},{id:'provider:again'}]);
          if (timing!=='tie') {
            await tick();
            expect(fake.lookup(key)).toBeUndefined();
            expect(await sent()).toEqual([{attempt_id:id}]);
            expect(await proof()).toBeNull();
            expect(await query('SELECT 1 FROM payout_settlements')).toEqual([]);
            expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toEqual([]);
            return;
          }
          expect(fake.lookup(key)?.instruction).toMatchObject({...next,amountMinor:1101});
          fake.report(key,{id:'paid',kind:'paid'});
          await bridge().reconcile(founderA,next.attemptId);
          await bridge().reconcile(founderA,next.attemptId);
          expect(await sent()).toHaveLength(2);
          expect(await query('SELECT attempt_id FROM payout_settlements')).toEqual([{attempt_id:next.attemptId}]);
          expect(await query("SELECT 1 FROM journals WHERE kind='payout_paid'")).toHaveLength(2);
        });

        it.each(['extra command','unverified holds'])('blocks settlement-incompatible history, %s',async change=>{
          const {id}=await mixed();
          expect((await start()).status).toBe(202);
          if (change==='extra command') {
            // Another writer changes only the commands after the worker has read the events.
            fake.beforeDispatch=()=>withTx(db,async tx=>{
              const prior=(await store.reservation(tx,id))!;
              const attemptId=randomUUID();
              await store.reserve(tx,{...prior,attemptId,replaces:id,operationKey:'payout.send:'+attemptId},now());
            });
          } else {
            await withTx(db,async tx=>{
              const ledger=await store.locked(tx,id);
              for (const kind of ['held','released'] as const) await ledger.append({...store.identity(ledger.scope),
                id:'hold:'+kind,kind,holdId:'synthetic',actor:'unverified'},now());
            });
          }
          await tick();
          expect(fake.lookup('payout.send:'+id)).toBeUndefined();
          expect(await sent()).toEqual([]);
          expect(await proof()).toBeNull();
        });
      });

      it('checks a late risk hold again on the one verified replacement',async()=>{
        const {id,part}=await mixed();
        const first='payout.send:'+id;
        expect((await start()).status).toBe(202);
        await tick();
        fake.report(first,{id:'failed',kind:'failed'});
        fake.report(first,{id:'return',kind:'returned',amountMinor:1101,currency:'USD',balanceRef:'test_a'});
        fake.report(first,{id:'verified',kind:'destinationVerified',destination:'fake_a'});
        await bridge().reconcile(founderA,id);
        const next={allocationId:id,replaces:id,attemptId:randomUUID()};
        const key=await bridge().replaceResidual(founderA,next);
        const holdRef=randomUUID();
        fake.beforeDispatch=async()=>{
          await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',reference:holdRef,payableId:part.payableId,
            reason:'review',observedAt:now()}));
        };
        await tick();
        expect(fake.lookup(key)).toBeUndefined();
        expect(await sent()).toEqual([{attempt_id:id}]);
        fake.beforeDispatch=undefined;
        await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'release',reference:randomUUID(),holdRef,
          reason:'cleared',observedAt:now()}));
        await tick();
        expect(fake.lookup(key)?.instruction).toMatchObject({...next,amountMinor:1101});
        expect(await sent()).toHaveLength(2);
      });

      it.each(['queue','worker','rollback'])('observes the refund after a capture wait at %s',async phase=>{
        const {id,part,whole}=await mixed();
        const before=await positions();
        if (phase!=='queue') expect((await start()).status).toBe(202);
        const reserveRefund=await refund(phase==='queue'?part.order:whole.order);
        const first=await db.connect();
        try {
          await first.query('BEGIN');
          await reserveRefund(first);
          const {rows:[{pid}]}=await first.query('SELECT pg_backend_pid() pid');
          const pending=phase==='queue' ? start().then(r=>r.status) : tick();
          await blockedBy(pid,'%payment_attempts%');
          await first.query(phase==='rollback'?'ROLLBACK':'COMMIT');
          const status=await pending;
          if (phase==='queue') {
            expect(status).toBe(409);
            expect(await query('SELECT 1 FROM payout_execution_commands')).toEqual([]);
          }
          expect(!!fake.lookup('payout.send:'+id)).toBe(phase==='rollback');
          expect(await sent()).toEqual(phase==='rollback'?[{attempt_id:id}]:[]);
          expect(await positions()).toEqual(before);
        } finally {await first.query('ROLLBACK');first.release();}
      });

      it('serializes a refund behind dispatch and reconciles the paid key once after a lost response',async()=>{
        const {id,part}=await mixed();
        const key='payout.send:'+id;
        const reserveRefund=await refund(part.order);
        expect((await start()).status).toBe(202);
        fake.loseNextResponse=true;
        const block=await db.connect();
        try {
          await block.query('BEGIN');
          await block.query('LOCK TABLE payout_execution_events IN SHARE MODE');
          const {rows:[{pid}]}=await block.query('SELECT pg_backend_pid() pid');
          const worker=tick();
          const writer=await blockedBy(pid,'%INSERT INTO payout_execution_events%');
          const pending=withTx(db,reserveRefund);
          await blockedBy(writer,'%payment_attempts%');
          await block.query('COMMIT');
          await Promise.all([worker,pending]);
        } finally {await block.query('ROLLBACK');block.release();}
        expect(fake.lookup(key)?.instruction.amountMinor).toBe(1101);
        expect(await proof()).toBeNull();
        fake.report(key,{kind:'paid',id:'paid'});
        await bridge().reconcile(founderA,id);
        await bridge().reconcile(founderA,id);
        expect(await sent()).toEqual([{attempt_id:id}]);
        expect(await query('SELECT attempt_id FROM payout_settlements')).toEqual([{attempt_id:id}]);
      });

      it.each(['risk','execution','destination','expiry','digest','unmarked'])('does not send after a late %s change',async change=>{
        const {part,id}=await mixed();
        if (change==='expiry') await query("UPDATE role_grants SET expires_at=$2 WHERE person_id=$1 AND role='FIN'",
          [founderA,new Date(+now()+1000)]);
        expect((await start()).status).toBe(202);
        if (change==='expiry') await query("UPDATE role_grants SET expires_at=NULL WHERE person_id=$1 AND role='FIN'",[founderA]);
        if (change==='execution') await bridge().hold(founderA,id,{id:randomUUID(),kind:'held',holdId:randomUUID()});
        if (change==='risk') await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',payableId:part.payableId,
          observedAt:now(),reference:randomUUID(),reason:'review'}));
        if (change==='destination') await withTx(db,tx=>recordPayoutDestination(tx,scope,{provider:'fake',environment:'test',
          destination:'fake_b',account,reference:randomUUID(),observedAt:now(),verified:true}));
        if (change==='digest') await query(`UPDATE jobs SET payload=jsonb_set(payload,'{residual,itemsDigest}',
          to_jsonb(repeat('a',64))) WHERE kind='payout.send'`);
        if (change==='unmarked') await query("UPDATE jobs SET payload=payload-'residual' WHERE kind='payout.send'");
        await tick();
        expect(await sent()).toEqual([]);
        expect(fake.lookup('payout.send:'+id)).toBeUndefined();
        expect(await proof()).toBeNull();
        expect(await query("SELECT attempts FROM jobs WHERE kind='payout.send'")).toEqual([{attempts:1}]);
      });
    });

    describe('P06-12Y · recovery chronology',()=>{
      async function dispute(side='partial') {
        const {id,part,whole}=await mixed();
        const sellerOrderId=(side==='partial'?part:whole).order;
        const [sale]=await query(`SELECT a.id,a.provider_object_id,o.completed_at
          FROM payment_attempts a JOIN seller_orders o ON o.id=a.seller_order_id
          WHERE a.seller_order_id=$1 AND a.status='succeeded' AND a.revision_settlement_id IS NULL`,[sellerOrderId]);
        const charge={...scope,account,sellerOrderId,paymentAttemptId:sale.id,chargeRef:sale.provider_object_id};
        const base={actor:founderA,disputeRef:randomUUID()};
        const open={...base,kind:'dispute',id:randomUUID(),amountMinor:100,deadline:'2027-02-15T05:00:00Z',
          reason:'synthetic',evidenceRef:randomUUID()} as const;
        const won={...base,kind:'decision',id:randomUUID(),outcome:'won',replaces:null,evidenceRef:randomUUID()} as const;
        const movement=(type:'debit'|'credit')=>({...base,kind:'balance',type,id:randomUUID(),
          amountMinor:100,balanceRef:randomUUID()} as const);
        const apply=(event:Parameters<typeof applyRecovery>[2])=>withTx(db,tx=>applyRecovery(tx,charge,event,now));
        const receipt=await check(id);
        return {id,receipt,charge,open,won,movement,apply,completedAt:sale.completed_at as Date};
      }

      it.each(['partial','whole'])('does not use a future win on the %s sale',async side=>{
        const {id,receipt,open,won,apply}=await dispute(side);
        await apply(open);
        await expect(check(id)).rejects.toThrow();
        const before=now();
        sb.clock.advance(1);
        await apply(won);
        expect(await check(id)).toEqual(receipt);
        await expect(withTx(db,tx=>recheckResidualReservation(tx,id,account,()=>before))).rejects.toThrow();
        expect(await query('SELECT 1 FROM payout_executions')).toEqual([]);
      });

      it('waits for a balance return and recognizes it only when due',async()=>{
        const {id,charge,receipt,open,won,movement,apply}=await dispute('whole');
        await apply(open);
        await apply(movement('debit'));
        await apply(won);
        await expect(check(id)).rejects.toThrow();
        const held=await db.connect();
        try {
          await held.query('BEGIN');
          await applyRecovery(held,charge,movement('credit'),()=>new Date(+now()+1));
          const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() pid');
          const pending=check(id).catch(e=>e);
          await blockedBy(pid,'%seller_orders%');
          await held.query('COMMIT');
          const result=await pending;
          sb.clock.advance(1);
          expect(await check(id)).toEqual(receipt);
          expect(result).toBeInstanceOf(Error);
        } finally {await held.query('ROLLBACK');held.release();}
      });

      it.each(['win','balance','pre-handoff'])('rejects invalid %s timing even after all timestamps pass',async mode=>{
        const {id,open,won,movement,apply,completedAt}=await dispute();
        const run=now();
        if (mode==='pre-handoff') sb.clock.set(new Date(+completedAt-1).toISOString());
        else sb.clock.advance(1);
        await apply(open);
        if (mode==='balance') await apply(movement('debit'));
        if (mode==='win') sb.clock.advance(-1);
        await apply(won);
        if (mode==='balance') {
          sb.clock.advance(-1);
          await apply(movement('credit'));
        }
        sb.clock.set(new Date(+run+2).toISOString());
        await expect(check(id)).rejects.toThrow();
      });

      it('accepts a tied win and balanced return in append order',async()=>{
        const {id,receipt,open,won,movement,apply}=await dispute();
        await apply(open);
        await apply(movement('debit'));
        await apply(won);
        await apply(movement('credit'));
        expect(await check(id)).toEqual(receipt);
      });

      it.each(['future','inverted','orphan'])('checks decision chronology at database precision, %s',async mode=>{
        const {id,receipt,open,won,apply,charge}=await dispute();
        if (mode!=='orphan') await apply(open);
        // The application clock has only millisecond precision.
        await query(`INSERT INTO payout_recovery_events(event_id,payment_attempt_id,seller_order_id,currency,
          actor_id,recorded_at,event,proof) VALUES($1,$2,$3,'USD',$4,$5::timestamptz+$6::interval,$7,'{}')`,
          [won.id,charge.paymentAttemptId,charge.sellerOrderId,founderA,now(),
            mode==='future'?'1 microsecond':'-1 microsecond',won]);
        await expect(check(id)).rejects.toThrow();
        sb.clock.advance(1);
        if (mode==='future') expect(await check(id)).toEqual(receipt);
        else await expect(check(id)).rejects.toThrow();
      });

      it.each(['partial','whole'])('requires the exact resolved charge before handoff on the %s sale',async side=>{
        const {id,charge,receipt}=await dispute(side);
        await withTx(db,async tx=>{
          for (const mode of ['future','drift','early','missing']) {
            await tx.query('SAVEPOINT original');
            await tx.query(`UPDATE payment_attempts SET resolved_at=CASE $2::text
              WHEN 'future' THEN $3::timestamptz+interval '1 microsecond'
              WHEN 'drift' THEN resolved_at+interval '1 microsecond'
              WHEN 'early' THEN dispatched_at-interval '1 microsecond'
              WHEN 'missing' THEN NULL END WHERE id=$1`,[charge.paymentAttemptId,mode,now()]);
            await tx.query('SET CONSTRAINTS ALL IMMEDIATE');
            await expect(recheckResidualReservation(tx,id,account,now)).rejects.toThrow();
            await tx.query('ROLLBACK TO original');
          }
          expect(await recheckResidualReservation(tx,id,account,now)).toEqual(receipt);
        });
      });
    });

    it('reads only the E2 remainder when the first of two sales is fully consumed',async()=>{
      const bill=await issue(await enroll());
      const first=await sell(900);
      const second=await sell(1300);
      expect(await collect(bill)).toMatchObject({status:'settled',remainingMinor:201});
      const holds=()=>query(`SELECT s.payable_id AS sale,a.amount_minor AS used,a.id
        FROM subscription_allocations a JOIN payout_signals s ON s.reference='subscription-allocation:'||a.id
        WHERE s.kind='hold' AND s.payable_id=a.payable_id
          AND NOT EXISTS (SELECT FROM payout_signals r WHERE r.hold_ref=s.reference)
        ORDER BY a.amount_minor`);
      const slices=await holds();
      expect(slices).toMatchObject([{sale:first.payableId,used:900},{sale:second.payableId,used:1099}]);
      sb.clock.set(feb);
      const batch=(await reserve())!;
      expect(await positions()).toMatchObject([{payable_id:second.payableId,amount_minor:201,
        subscription_allocation_ids:[slices[1].id]}]);
      sb.clock.set(batch.runAt.toISOString());
      expect(await check(batch.batchId)).toEqual({batchId:batch.batchId,netMinor:201,itemsDigest:expect.any(String)});
      expect(await holds()).toEqual(slices);
      expect(await query('SELECT 1 FROM payout_executions')).toEqual([]);
    });

    it('returns only the existing receipt at run time and leaves all command paths disabled',async()=>{
      const part=await sales();
      sb.clock.set(feb);
      const batch=(await reserve())!;
      const id=batch.batchId;
      const items=await positions();
      expect(items).toMatchObject([{payable_id:part.payableId,amount_minor:201,
        subscription_allocation_ids:[expect.any(String)]}]);
      const {itemsDigest}=await withTx(db,tx=>lockSources(tx,id,account,now,false));
      sb.clock.set(new Date(+batch.runAt-1).toISOString());
      await expect(check(id)).rejects.toThrow();
      sb.clock.advance(1);
      const receipt={batchId:id,netMinor:201,itemsDigest};
      expect(await check(id)).toStrictEqual(receipt);
      await expect(check(randomUUID())).rejects.toThrow();
      await expect(check(id,'other')).rejects.toThrow();
      await expect(withTx(db,tx=>lockSources(tx,id,account,now,true)))
        .rejects.toThrow('Subscription remainder dispatch disabled');
      await expect(bridge().queue(founderA,{allocationId:id,attemptId:randomUUID(),replaces:null}))
        .rejects.toThrow('Subscription remainder dispatch disabled');
      sb.clock.advance(1);
      expect(await check(id)).toStrictEqual(receipt);
      expect(await reserve()).toEqual(batch);
      expect(await positions()).toEqual(items);
      expect(await query('SELECT * FROM payout_batch_bindings')).toEqual([{batch_id:id}]);
      for (const name of ['executions','execution_commands','execution_events','settlements','recovery_events']) {
        expect(await query('SELECT 1 FROM payout_'+name)).toEqual([]);
      }
    });

    it('never binds an unbound opt-in reservation',async()=>{
      await sales();
      sb.clock.set(feb);
      const batch=(await withTx(db,tx=>schedulePayout(tx,scope,runDate,now,undefined,account,
        check=>check(),'withResiduals')))!;
      expect(batch.netMinor).toBe(201);
      sb.clock.set(batch.runAt.toISOString());
      await expect(check(batch.batchId)).rejects.toThrow('payout_subscription_changed');
      expect(await query('SELECT * FROM payout_batch_bindings')).toEqual([]);
      expect(await query('SELECT * FROM payout_executions')).toEqual([]);
    });

    it('refuses a bound whole-only batch even when it belongs to a subscriber',async()=>{
      const {command}=await freeze();
      await expect(check(command.allocationId)).rejects.toThrow('Expected partial payout reservation');
      expect(await query('SELECT 1 FROM payout_executions')).toEqual([]);
    });

    it('rejects existing execution, queued, uncertain and paid observations without making a send',async()=>{
      const {id,batch}=await mixed();
      const {itemsDigest}=await check(id);
      // Isolated store fixtures only. The bridge never creates a partial command.
      const tx=await db.connect();
      try {
        await tx.query('BEGIN');
        const read=()=>recheckResidualReservation(tx,id,account,now);
        const exec={...scope,allocationId:id,amountMinor:batch.netMinor,runAt:batch.runAt,
          itemsDigest,account,provider:'fake',environment:'test'} as const;
        await store.bind(tx,exec);
        await expect(read()).rejects.toThrow();
        const attemptId=randomUUID();
        const [{id:grantId}]=await query("SELECT id FROM role_grants WHERE person_id=$1 AND role='FIN'",[founderA]);
        const cmd={personId:founderA,grantId,allocationId:id,attemptId,destination:'fake_a',
          replaces:null,operationKey:'payout.send:'+attemptId};
        const log=await store.locked(tx,id);
        await store.reserve(tx,cmd,now());
        await expect(read()).rejects.toThrow();
        await log.append(store.sent(cmd,exec),now());
        await expect(read()).rejects.toThrow();
        await log.append({...store.identity(exec),attemptId,actor:'fake:test:'+account,id:'provider:'+randomUUID(),
          kind:'paid'},now());
        await expect(read()).rejects.toThrow();
        expect(fake.lookup(cmd.operationKey)).toBeUndefined();
      } finally {await tx.query('ROLLBACK');tx.release();}
      expect((await check(id)).itemsDigest).toBe(itemsDigest);
    });

    it('ignores only the verified slice hold, even with similar references and released fences',async()=>{
      const {part,whole,id,batch}=await mixed();
      const receipt=await check(id);
      const [{reference,reason}]=await query("SELECT reference,reason FROM payout_signals WHERE kind='hold' AND payable_id=$1",
        [part.payableId]);
      const release=(holdRef:string)=>withTx(db,tx=>recordPayoutSignal(tx,scope,
        {kind:'release',reference:randomUUID(),observedAt:now(),reason:'synthetic',holdRef}));
      for (const payableId of [part.payableId,whole.payableId,null]) {
        const other='subscription-allocation:'+randomUUID();
        await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'hold',payableId,reference:other,reason,observedAt:now()}));
        await expect(check(id)).rejects.toThrow();
        expect(await reserve()).toEqual(batch);
        await release(other);
        expect(await check(id)).toEqual(receipt);
      }
      await release(reference);
      expect(await check(id)).toEqual(receipt);
    });

    it.each(['partial','whole','reference'])('requires the same cutoff reference and full backing for %s',async mode=>{
      const {part,whole,id,batch}=await mixed();
      const payableId=mode==='whole'?whole.payableId:part.payableId;
      const amount=mode==='whole'?900:2200;
      const signal=(amountMinor:number,observedAt:Date)=>withTx(db,tx=>recordPayoutSignal(tx,scope,{
        kind:'available',reference:randomUUID(),payableId,observedAt,amountMinor}));
      expect((await check(id)).netMinor).toBe(1101);
      if (mode==='reference') await signal(amount,new Date(+batch.cutoffAt-1));
      else {
        await signal(amount-1,now());
        sb.clock.advance(1);
        await signal(amount,now());
      }
      await expect(check(id)).rejects.toThrow();
      expect(await reserve()).toEqual(batch);
    });

    it('requires fresh snapshots after source waits and takes no write locks on reservation or execution tables',async()=>{
      const {id}=await mixed();
      await withTx(db,async tx=>{
        expect((await recheckResidualReservation(tx,id,account,now)).netMinor).toBe(1101);
        const writes=await tx.query(`SELECT relation::regclass FROM pg_locks WHERE pid=pg_backend_pid()
          AND mode='RowExclusiveLock' AND relation::regclass::text LIKE 'payout_%'`);
        expect(writes.rows).toEqual([]);
      });
      await expect(withTx(db,async tx=>{
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        return recheckResidualReservation(tx,id,account,now);
      })).rejects.toThrow('Payout evidence needs a fresh snapshot');
    });

    it('compares destination time at database precision',async()=>{
      const {id}=await mixed();
      const receipt=await check(id);
      await query(`INSERT INTO payout_destinations(reference,maker_id,market_id,currency,account,destination,verified,observed_at)
        VALUES($1,$2,$3,'USD',$4,'fake_b',true,$5::timestamptz+interval '1 microsecond')`,
        [randomUUID(),makerId,marketId,account,now()]);
      await expect(check(id)).rejects.toThrow();
      sb.clock.advance(1);
      expect(await check(id)).toEqual(receipt);
    });

    it('checks the latest destination including its verification, account and observation time',async()=>{
      const {id}=await mixed();
      const receipt=await check(id);
      const dest=(verified:boolean,acct=account)=>withTx(db,tx=>recordPayoutDestination(tx,scope,{
        provider:'fake',environment:'test',account:acct,destination:'fake_b',reference:randomUUID(),
        observedAt:new Date(+now()+1),verified}));
      await dest(false);
      sb.clock.advance(1);
      await expect(check(id)).rejects.toThrow();
      await dest(true,'other');
      sb.clock.advance(1);
      await expect(check(id)).rejects.toThrow();
      await dest(true);
      await expect(check(id)).rejects.toThrow();
      sb.clock.advance(1);
      expect(await check(id)).toEqual(receipt);
    });

    it.each([true,false])('rejects a post-freeze credit on the partial sale=%s without changing the receipt',async own=>{
      const {id,part,whole}=await mixed();
      const items=await positions();
      const receipt=await check(id);
      await query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
        VALUES($1,$2,$3,'USD',1,'tier_correction',$4)`,[randomUUID(),makerId,own?part.order:whole.order,now()]);
      await expect(check(id)).rejects.toThrow();
      expect((await withTx(db,tx=>lockSources(tx,id,account,now,false))).itemsDigest).toBe(receipt.itemsDigest);
      expect(await positions()).toEqual(items);
    });

    it('accepts a sealed missing-item debit but never a standalone paid journal on its companion',async()=>{
      await sales();
      const f=await prepare(sb);
      await f.complete();
      const [{id:payableId}]=await query('SELECT id FROM payables WHERE seller_order_id=$1',[f.orderId]);
      await withTx(db,tx=>recordPayoutSignal(tx,scope,{kind:'available',reference:payableId,
        payableId,observedAt:now(),amountMinor:4160}));
      expect((await api(sb,makerA,'POST','/v1/orders/'+f.orderId+'/missing-items',
        {eventId:randomUUID(),quantity:1,lineId:f.lineId})).body.amountMinor).toBe(1120);
      await drain(sb);
      sb.clock.set(feb);
      const batch=(await reserve())!;
      sb.clock.set(batch.runAt.toISOString());
      expect((await check(batch.batchId)).netMinor).toBe(3521);
      await withTx(db,tx=>postJournal(tx,{economicEventKey:'payout-paid:'+payableId,kind:'payout_paid',
        sellerOrderId:f.orderId,currency:'USD',now:now(),postings:[
          {account:'liability:maker_payable',ownerId:makerId,amountMinor:3320},
          {account:'asset:processor_clearing',amountMinor:-3320}]}));
      await expect(check(batch.batchId)).rejects.toThrow();
    });

    it('rechecks a companion dispute after reservation',async()=>{
      const {id,whole}=await mixed();
      expect((await check(id)).netMinor).toBe(1101);
      const [{id:paymentAttemptId,provider_object_id:chargeRef}]=await query(
        "SELECT * FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",[whole.order]);
      await withTx(db,tx=>applyRecovery(tx,{...scope,account,paymentAttemptId,chargeRef,sellerOrderId:whole.order},
        {kind:'dispute',id:randomUUID(),disputeRef:randomUUID(),actor:founderA,evidenceRef:randomUUID(),
          amountMinor:100,deadline:'2027-02-15T05:00:00Z',reason:'synthetic'},now));
      await expect(check(id)).rejects.toThrow();
    });

    it.each(['partial','whole','rollback','clock'])('reads fresh evidence after waiting for a refund, %s',async mode=>{
      const {part,whole,id,batch}=await mixed();
      const receipt=await check(id);
      const sale=mode==='partial'?part:whole;
      const [{id:attemptId}]=await query("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'",
        [sale.order]);
      const held=await db.connect();
      try {
        await held.query('BEGIN');
        await requestRefund(held,{attemptId,sellerOrderId:sale.order,remedyKey:randomUUID(),
          reason:'manual_refund',currency:'USD',amountMinor:1,now:now()});
        const {rows:[{pid}]}=await held.query('SELECT pg_backend_pid() pid');
        const pending=check(id).catch(e=>e);
        await blockedBy(pid,'%payment_attempts%');
        if (mode==='clock') sb.clock.set(new Date(+batch.runAt-1).toISOString());
        await held.query(mode==='rollback'||mode==='clock'?'ROLLBACK':'COMMIT');
        if (mode==='rollback') expect(await pending).toEqual(receipt);
        else expect(await pending).toBeInstanceOf(Error);
      } finally {await held.query('ROLLBACK');held.release();}
      if (mode==='partial'||mode==='whole') {
        await drain(sb);
        expect(await query('SELECT 1 FROM refund_reservations WHERE settled_at IS NOT NULL')).toHaveLength(1);
        await expect(check(id)).rejects.toThrow();
      }
      expect(await query('SELECT 1 FROM payout_executions')).toEqual([]);
    });
  });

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
