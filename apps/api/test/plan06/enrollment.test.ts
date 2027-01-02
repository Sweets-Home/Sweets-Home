import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, grantActive, renewalPreference, type FirstCharge,
} from '../../src/modules/payments/subscriptions';

const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const { founderA, founderB, makerA, makerB } = SANDBOX_IDS.people;
const makerId = CATALOG_IDS.makers.a;
const marketId = SANDBOX_IDS.markets.pilot;
const policy = { agreementVersion: 'sandbox-v1', quote: { taxBps: 600, ttlMs: 300_000, version: 'test' } };
let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;

async function publish(grant = false) {
  const scope = { marketId, makerId: grant ? makerId : null, offerRef: randomUUID(), reason: 'synthetic' };
  const until = grant ? feb : '2028-01-01T05:00:00Z';
  const terms = {
    opensAt:jan, endsAt:until, qualifiesFrom:jan, qualifiesUntil:until,
    currency:'USD', regularMinor:2999,
    ...(grant ? { kind:'grant', freeMonths:1, grantStartsAt:feb, grantEndsAt:mar }
      : { kind:'paid', introMinor:1999, introMonths:3 }),
  };
  for (const action of ['draft','approve','publish']) {
    await withTx(db, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, clock,
      randomUUID(), { ...scope, action, ...(action === 'draft' ? { terms, expectedVersion:0 } : { expectedVersion:1 }) }));
  }
}

const quote = () => withTx(db, tx => subscriptionQuote(tx, makerA, clock, policy.quote, randomUUID(), {locale:'ar'}));
async function accept() {
  const q = await quote();
  const route = q.premium!.kind === 'paid' ? 'website' : 'grant';
  return withTx(db, tx => acceptSubscriptionQuote(tx, makerA, clock, policy, randomUUID(), {
    quote:q, agreementVersion:policy.agreementVersion, route, accepted:true,
  }));
}
const success = (r:FirstCharge) => ({ ...r, outcome:'settled', evidenceRef:randomUUID(), decidedAt:r.startedAt });
const fake = (send:(r:FirstCharge)=>Promise<unknown> = async r => success(r)) => ({
  mode:'fake' as const, charge:vi.fn(send),
});
function enroll(id:string, provider = fake(), key:string = randomUUID(), person:string = makerA) {
  return enrollSubscription(db, person, clock, policy, key, {acceptanceId:id}, provider);
}
const count = async (name:string) => (await db.query('SELECT 1 FROM subscription_' + name)).rowCount;
const active = () => withTx(db, tx => grantActive(tx,makerA,clock));

describe('P06-05 sandbox enrollment', () => {
  beforeEach(async () => {
    const { sb } = await freshWorld();
    close = () => sb.app.close();
    db = sb.deps.pool;
    clock = new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
    await publish();
  });
  afterEach(async () => { await close(); });

  it('commits one claim before the call, takes no lock over it and settles one exact taxed invoice', async () => {
    const a = await accept();
    const visible:boolean[] = [];
    let replayReturned!: () => void;
    const replay = new Promise<void>(resolve => { replayReturned = resolve; });
    const gateway = fake(async request => {
      // Observe the outbound call only once the duplicate has released its own transaction.
      await replay;
      const {rows:[row]} = await db.query(
        `SELECT pg_try_advisory_xact_lock(hashtextextended('payout:'||$1,0)) AS free
         FROM subscription_attempts WHERE id=$2 AND request_ref=$3`, [makerId,request.attemptId,request.requestRef]);
      visible.push(row?.free);
      return success(request);
    });
    const key = randomUUID();
    const pair = await Promise.all([
      enroll(a.id,gateway,key).finally(replayReturned), enroll(a.id,gateway).finally(replayReturned),
    ]);
    expect(new Set(pair.map(r => r.invoiceId)).size).toBe(1);
    expect(visible).toEqual([true]);
    const done = await enroll(a.id,gateway,key);
    expect(done.status).toBe('settled');
    expect(await enroll(a.id,gateway)).toEqual(done);
    expect(gateway.charge).toHaveBeenCalledTimes(1);
    expect(gateway.charge.mock.calls[0][0]).toMatchObject({amountMinor:2119,currency:'USD'});
    for (const name of ['agreements','invoices','consents','attempts','results','periods']) expect(await count(name)).toBe(1);
    const {rows:[row]} = await db.query(`SELECT a.terms, i.tax_minor, c.route, c.invoice_id, p.starts_at, p.ends_at
      FROM subscription_agreements a JOIN subscription_invoices i ON i.agreement_id=a.id
      JOIN subscription_consents c ON c.agreement_id=a.id JOIN subscription_periods p ON p.invoice_id=i.id`);
    expect(row).toEqual({terms:a,tax_minor:120,route:'website',invoice_id:done.invoiceId,
      starts_at:new Date(jan),ends_at:new Date(feb)});
    expect(await withTx(db, tx => renewalPreference(tx,done.agreementId,new Date(feb)))).toBeNull();
    const postings = await db.query(`SELECT account,amount_minor FROM postings p JOIN journals j ON j.id=p.journal_id
      WHERE economic_event_key=$1 ORDER BY account`, ['subscription:'+done.invoiceId]);
    expect(postings.rows.map(p => [p.account,p.amount_minor])).toEqual([
      ['asset:processor_clearing',2119],['liability:tax_payable',-120],['revenue:subscription',-1999],
    ]);
  });

  it('serializes distinct acceptances, binds keys to a maker and rejects changed terms', async () => {
    const a = await accept(), b = await accept();
    const gateway = fake();
    await expect(enroll(a.id,gateway,randomUUID(),makerB)).rejects.toMatchObject({httpStatus:404});
    await expect(enroll(a.id,gateway,randomUUID(),founderA)).rejects.toMatchObject({httpStatus:404});
    await expect(enrollSubscription(db,makerA,clock,policy,randomUUID(),{acceptanceId:a.id,amount:0},gateway))
      .rejects.toMatchObject({httpStatus:422});
    const key = randomUUID();
    const pair = await Promise.allSettled([enroll(a.id,gateway,key),enroll(b.id,gateway,key)]);
    expect(pair.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(pair.find(r => r.status==='rejected')).toMatchObject({reason:{httpStatus:409}});
    expect(await count('agreements')).toBe(1);
    expect(gateway.charge).toHaveBeenCalledTimes(1);
  });

  it('a terminal decline preserves Basic and first enrollment pricing without an implicit retry', async () => {
    const a = await accept();
    const gateway = fake(async r => ({...success(r),outcome:'failed'}));
    expect((await enroll(a.id,gateway)).status).toBe('failed');
    clock.advance(1000);
    expect((await enroll(a.id,gateway)).status).toBe('failed');
    expect(gateway.charge).toHaveBeenCalledTimes(1);
    expect(await count('periods')).toBe(0);
    expect(await quote()).toMatchObject({basic:{selectable:true},premium:{dueNow:{amountMinor:1999}}});
    expect((await enroll((await accept()).id)).status).toBe('settled');
  });

  it.each(['timeout','amount','delayed'])('holds %s for reconciliation and never calls a second time', async issue => {
    const a = await accept();
    const gateway = fake(async r => {
      if (issue === 'timeout') throw new Error('synthetic timeout');
      if (issue === 'amount') return {...success(r),amountMinor:100};
      clock.advance(60_001);
      return {...success(r),decidedAt:clock.now().toISOString()};
    });
    const first = await enroll(a.id,gateway);
    expect(first.status).toBe('reconcile');
    expect(await enroll(a.id,gateway)).toEqual(first);
    expect(gateway.charge).toHaveBeenCalledTimes(1);
    expect(await count('results')).toBe(0);
    expect(await count('exceptions')).toBe(1);
    expect(await count('periods')).toBe(0);
    expect((await quote()).premium).toBeNull();
  });

  it('records dated grant and schedules notice, preserves paid intro only with fresh opt-in', async () => {
    await publish(true);
    const a = await accept();
    const gateway = fake();
    const receipt = await enroll(a.id,gateway);
    expect(receipt.status).toBe('granted');
    expect(await active()).toBe(false);
    clock.set(feb);
    expect(await active()).toBe(true);
    expect((await quote()).premium).toBeNull();
    clock.set(mar);
    expect(await active()).toBe(false);
    expect(await enroll(a.id,gateway)).toEqual(receipt);
    expect(gateway.charge).not.toHaveBeenCalled();
    for (const name of ['consents','attempts','results']) expect(await count(name)).toBe(0);
    expect((await db.query(`SELECT payload FROM subscription_events WHERE kind='grant_ending'`)).rows)
      .toEqual([{payload:expect.objectContaining({endsAt:mar})}]);
    const b = await accept();
    expect(b.quote.premium?.dueNow.amountMinor).toBe(1999);
    expect((await enroll(b.id,gateway)).status).toBe('settled');
  });

  it('rejects grant approval expiry with no zero-dollar claim', async () => {
    await publish(true);
    const a = await accept();
    await db.query("UPDATE role_grants SET expires_at=$2 WHERE person_id=$1 AND role='OWN'", [founderB,new Date(Date.parse(jan)+1)]);
    clock.advance(2);
    await expect(enroll(a.id)).rejects.toMatchObject({httpStatus:403});
    expect(await count('agreements')).toBe(0);
  });

  it('requires refreshed terms if the payment is not claimed within a minute of acceptance', async () => {
    const a = await accept();
    clock.advance(60_001);
    await expect(enroll(a.id)).rejects.toMatchObject({httpStatus:409});
    expect(await count('attempts')).toBe(0);
  });
  it('does not post or grant when the settlement write crosses the preview cutoff', async () => {
    const a = await accept();
    const gateway = fake();
    const lock = await db.connect();
    await lock.query('BEGIN');
    try {
      await lock.query('LOCK TABLE subscription_periods IN SHARE MODE');
      const action = enroll(a.id,gateway).catch(e => e);
      let waited = false;
      for (let n=0; n<200; n++) {
        const wait = await lock.query(`SELECT 1 FROM pg_locks WHERE relation='subscription_periods'::regclass
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND NOT granted AND mode='RowExclusiveLock'`);
        if (wait.rowCount) { waited = true; break; }
        await new Promise(resolve => setTimeout(resolve,10));
      }
      clock.advance(policy.quote.ttlMs);
      await lock.query('COMMIT');
      const result = await action;
      expect(waited).toBe(true);
      expect(result).toMatchObject({status:'reconcile'});
      expect(await count('results')).toBe(0);
      expect(await count('periods')).toBe(0);
      expect((await db.query("SELECT 1 FROM journals WHERE kind='subscription_collection'")).rowCount).toBe(0);
      expect((await enroll(a.id,gateway)).status).toBe('reconcile');
      expect(gateway.charge).toHaveBeenCalledTimes(1);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });

  it('creates only one enrollment for concurrent accepted previews with distinct keys', async () => {
    const a = await accept(), b = await accept();
    const gateway = fake();
    const pair = await Promise.allSettled([enroll(a.id,gateway),enroll(b.id,gateway)]);
    expect(pair.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(pair.find(r => r.status==='rejected')).toMatchObject({reason:{httpStatus:409}});
    expect(await count('agreements')).toBe(1);
    expect(gateway.charge).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch after an approval expires while the grant write is waiting', async () => {
    await publish(true);
    const a = await accept();
    await db.query("UPDATE role_grants SET expires_at=$2 WHERE person_id=$1 AND role='OWN'", [founderB,new Date(Date.parse(jan)+1)]);
    const lock = await db.connect();
    await lock.query('BEGIN');
    try {
      await lock.query('LOCK TABLE subscription_periods IN SHARE MODE');
      const action = enroll(a.id).catch(e => e);
      let waited = false;
      for (let n=0; n<200; n++) {
        if ((await lock.query(`SELECT 1 FROM pg_locks WHERE relation='subscription_periods'::regclass
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND NOT granted`)).rowCount) {
          waited = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve,10));
      }
      clock.advance(2);
      await lock.query('COMMIT');
      const result = await action;
      expect(waited).toBe(true);
      expect(result).toMatchObject({httpStatus:403});
      expect(await count('periods')).toBe(0);
      expect(await count('agreements')).toBe(0);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });

  it('coalesces two concurrent confirmations of the same acceptance', async () => {
    const a = await accept();
    const gateway = fake();
    const pair = await Promise.all([enroll(a.id,gateway),enroll(a.id,gateway)]);
    expect(new Set(pair.map(r => r.invoiceId)).size).toBe(1);
    expect(await count('attempts')).toBe(1);
    expect(gateway.charge).toHaveBeenCalledTimes(1);
  });
});
