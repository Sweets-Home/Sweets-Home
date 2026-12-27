import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, requireEnrollmentConsent, previewSubscriptionFunding,
  confirmSubscriptionFunding, renewalPreference,
} from '../../src/modules/payments/subscriptions';

const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const { founderA, founderB, makerA, makerB } = SANDBOX_IDS.people;
const makerId = CATALOG_IDS.makers.a;
const marketId = SANDBOX_IDS.markets.pilot;
const policy = { agreementVersion: 'sandbox-v1', quote: { taxBps: 0, ttlMs: 300_000, version: 'example-1' } };
let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;

async function setup() {
  const { sb } = await freshWorld();
  close = () => sb.app.close();
  db = sb.deps.pool;
  clock = new FakeClock(jan);
  await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
  const scope = { marketId, makerId: null, offerRef: randomUUID(), reason: 'synthetic offer' };
  const terms = {
    opensAt: jan, endsAt: '2028-01-01T05:00:00Z', qualifiesFrom: jan, qualifiesUntil: '2028-01-01T05:00:00Z',
    currency: 'USD', regularMinor: 2999, kind: 'paid', introMinor: 1999, introMonths: 3,
  };
  for (const action of ['draft','approve','publish']) {
    await withTx(db, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, clock,
      randomUUID(), { ...scope, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
  }
}

async function proposal() {
  const quote = await withTx(db, tx => subscriptionQuote(tx, makerA, clock, policy.quote, randomUUID(), { locale: 'ar' }));
  return { quote, agreementVersion: policy.agreementVersion, route: 'website', accepted: true };
}

function accept(body: unknown, key: string = randomUUID(), person: string = makerA) {
  return withTx(db, tx => acceptSubscriptionQuote(tx, person, clock, policy, key, body));
}

function preview(choice: unknown, person: string = makerA) {
  return withTx(db, tx => previewSubscriptionFunding(tx, person, clock, policy, choice));
}

function confirm(p: unknown, key: string = randomUUID(), person: string = makerA) {
  return withTx(db, tx => confirmSubscriptionFunding(tx, person, clock, policy, key, { preview: p, accepted: true }));
}

// P06-05 fixture only. The consent module never issues an invoice, settles or grants access.
async function enrolled(substituteOffer?: string) {
  const a = await accept(await proposal());
  const p = a.quote.premium!;
  const agreementId = randomUUID();
  const invoiceId = randomUUID();
  const consentId = randomUUID();
  const attemptId = randomUUID();
  const journal = randomUUID();
  const result = randomUUID();
  await withTx(db, async tx => {
    await tx.query(`INSERT INTO subscription_agreements
      (id,offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at)
      VALUES ($1,$2,'paid',$3,$4,'USD',$5,'ar',$6,$7,$8,$9)`,
      [agreementId,substituteOffer ?? p.offerId,makerId,marketId,makerA,a,p.anchor.anchorLocal,p.anchor.timezone,jan]);
    await tx.query(`INSERT INTO subscription_invoices
      (id,agreement_id,maker_id,market_id,currency,kind,amount_minor,terms,starts_at,ends_at,due_at)
      VALUES ($1,$2,$3,$4,'USD','first',1999,$5,$6,$7,$6)`, [invoiceId,agreementId,makerId,marketId,a,jan,feb]);
    await tx.query(`INSERT INTO subscription_consents
      (id,agreement_id,maker_id,actor_id,version,route,invoice_id,terms,effective_at,recorded_at)
      VALUES ($1,$2,$3,$4,1,'website',$5,$6,$7,$7)`, [consentId,agreementId,makerId,makerA,invoiceId,a,jan]);
    await tx.query(`INSERT INTO subscription_attempts
      (id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at)
      VALUES ($1,$2,$3,1,'website',1999,'USD',$4,$5)`, [attemptId,invoiceId,consentId,randomUUID(),jan]);
    await tx.query(`INSERT INTO journals(id,kind,economic_event_key,currency,posting_count,posted_at)
      VALUES ($1,'subscription_collection',$2,'USD',2,$3)`, [journal,'subscription:' + invoiceId,jan]);
    await tx.query(`INSERT INTO postings(journal_id,account,amount_minor,currency) VALUES
      ($1,'asset:processor_clearing',1999,'USD'),($1,'revenue:subscription',-1999,'USD')`, [journal]);
    await tx.query(`INSERT INTO subscription_results(id,attempt_id,outcome,journal_id,evidence_ref,decided_at)
      VALUES ($1,$2,'settled',$3,$4,$5)`, [result,attemptId,journal,randomUUID(),jan]);
    await tx.query('INSERT INTO subscription_periods(invoice_id,settlement_id) VALUES ($1,$2)', [invoiceId,result]);
  });
  return agreementId;
}

async function grace(agreementId: string, amount = 1999) {
  clock.set(feb);
  const id = randomUUID();
  await db.query(`INSERT INTO subscription_invoices
    (id,agreement_id,maker_id,market_id,currency,kind,amount_minor,terms,starts_at,ends_at,due_at)
    SELECT $1,id,maker_id,market_id,currency,'renewal',$2,terms,$3,$4,$3 FROM subscription_agreements WHERE id=$5`,
    [id,amount,feb,mar,agreementId]);
  return id;
}

describe('P06-04 maker consent', () => {
  beforeEach(setup);
  afterEach(async () => { await close(); });

  it('records exact localized website terms without granting a renewal or moving funds', async () => {
    const body = await proposal();
    const key = randomUUID();
    const a = await accept(body, key);
    expect(a).toMatchObject({ actorId: makerA, quote: body.quote, agreementVersion: 'sandbox-v1', route: 'website' });
    expect(await withTx(db, tx => requireEnrollmentConsent(tx, makerA, clock, policy, a.id))).toEqual(a);
    clock.advance(policy.quote.ttlMs);
    expect(await accept(body, key)).toEqual(a);
    await expect(withTx(db, tx => requireEnrollmentConsent(tx, makerA, clock, policy, a.id))).rejects.toMatchObject({ httpStatus: 409 });
    await expect(accept(body)).rejects.toMatchObject({ httpStatus: 409 });
    for (const table of ['agreements', 'consents', 'invoices', 'attempts']) {
      expect((await db.query('SELECT 1 FROM subscription_' + table)).rowCount).toBe(0);
    }
    expect((await db.query('SELECT 1 FROM audit_events WHERE subject_id=$1', [a.id])).rowCount).toBe(1);
    expect((await db.query('SELECT 1 FROM outbox WHERE aggregate_id=$1', [a.id])).rowCount).toBe(1);
  });

  it('refuses another maker, staff, silent enrollment, changed language, agreement and deductions', async () => {
    const body = await proposal();
    for (const who of [makerB,founderB]) await expect(accept(body, randomUUID(), who)).rejects.toMatchObject({ httpStatus: 404 });
    for (const change of [{ accepted:false }, { route:'earnings' }, { agreementVersion:'other' },
      { quote:{...body.quote, locale:'en'} }, { makerId }, { recurring:true }]) {
      await expect(accept({ ...body, ...change })).rejects.toThrow();
    }
  });

  it('never assumes recurring consent or creates a debt when the first term elapses', async () => {
    const agreementId = await enrolled();
    clock.set(feb);
    expect(await withTx(db, tx => renewalPreference(tx, agreementId, clock.now()))).toBeNull();
    await expect(preview({ agreementId, action: 'future', route: 'earnings' })).rejects.toMatchObject({ httpStatus: 409 });
    expect((await db.query('SELECT 1 FROM subscription_invoices')).rowCount).toBe(1);
  });

  it('scopes revenue consent, serializes double taps and rejects stale or substituted previews', async () => {
    const agreementId = await enrolled();
    const earnings = await preview({ agreementId, action:'future', route:'earnings' });
    const online = await preview({ agreementId, action:'future', route:'website' });
    expect(earnings).toMatchObject({ expectedVersion:1, period:{ startsAt:feb, endsAt:mar, totalMinor:1999 } });
    for (const other of [makerB,founderB]) {
      await expect(confirm(earnings, randomUUID(), other)).rejects.toMatchObject({ httpStatus:404 });
    }
    const key = randomUUID();
    const [a,b] = await Promise.all([confirm(earnings,key),confirm(earnings,key)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ version:2, route:'earnings', effectiveAt:feb });
    await expect(confirm(online,key)).rejects.toMatchObject({ httpStatus:409 });
    await expect(confirm(online)).rejects.toMatchObject({ httpStatus:409 });
    const next = await preview({ agreementId, action:'future', route:'website' });
    await expect(confirm({ ...next, period:{...next.period,totalMinor:123} })).rejects.toMatchObject({ httpStatus:409 });
    await confirm(next);
    await confirm(await preview({ agreementId, action:'revoke' }));
    expect(await withTx(db, tx => renewalPreference(tx, agreementId, new Date(feb)))).toBeNull();
    expect((await db.query('SELECT 1 FROM subscription_consents')).rowCount).toBe(4);
  });

  it('keeps future and one-off decisions separate and stops grace collection immediately on cancellation', async () => {
    const agreementId = await enrolled();
    await confirm(await preview({ agreementId, action:'future', route:'website' }));
    const invoiceId = await grace(agreementId);
    const only = { agreementId, action:'invoice', invoiceId, route:'earnings' };
    const thisBill = await preview(only);
    const further = await preview({ agreementId, action:'future', route:'earnings' });
    expect(further.period.startsAt).toBe(mar);
    expect(thisBill.period.startsAt).toBe(feb);
    await confirm(thisBill);
    await expect(confirm(further)).rejects.toMatchObject({ httpStatus:409 });
    await confirm(await preview({ agreementId, action:'cancel' }));
    await expect(preview(only)).rejects.toMatchObject({ httpStatus:409 });
    expect((await db.query('SELECT 1 FROM subscription_periods')).rowCount).toBe(1);
    expect((await db.query('SELECT 1 FROM subscription_attempts')).rowCount).toBe(1);
  });

  it('blocks a renewal with a different amount and an expired confirmation', async () => {
    const agreementId = await enrolled();
    await confirm(await preview({ agreementId, action:'future', route:'website' }));
    const invoiceId = await grace(agreementId, 2999);
    await expect(preview({ agreementId, action:'invoice', invoiceId, route:'website' })).rejects.toMatchObject({ httpStatus:409 });
    const cancel = await preview({ agreementId, action:'cancel' });
    clock.advance(72 * 3600_000);
    await expect(confirm(cancel)).rejects.toMatchObject({ httpStatus:409 });
  });
});

async function targeted(grant: boolean) {
  const ref = randomUUID();
  const scope = { marketId,makerId,offerRef:ref,reason:'synthetic targeted' };
  const common = { opensAt:jan,endsAt:feb,qualifiesFrom:jan,qualifiesUntil:feb,currency:'USD',regularMinor:2999 };
  const terms = grant ? { ...common,kind:'grant',freeMonths:1,grantStartsAt:feb,grantEndsAt:mar }
    : { ...common,kind:'paid',introMinor:1999,introMonths:3 };
  for (const action of ['draft','approve','publish']) {
    await withTx(db, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, clock,
      randomUUID(), { ...scope, action, ...(action === 'draft' ? { terms, expectedVersion:0 } : { expectedVersion:1 }) }));
  }
}

describe('P06-04 binding across enrollment and renewal', () => {
  beforeEach(setup);
  afterEach(async () => { await close(); });

  it('requires the actual published offer referenced by the maker receipt', async () => {
    const original = await proposal();
    await targeted(false);
    const agreementId = await enrolled(original.quote.premium!.offerId);
    await expect(preview({ agreementId,action:'future',route:'earnings' })).rejects.toMatchObject({ httpStatus:409 });
  });

  it('requires a fresh invoice decision after a failed claim and blocks an uncertain attempt', async () => {
    const agreementId = await enrolled();
    const pref = await confirm(await preview({ agreementId, action:'future', route:'earnings' }));
    const invoiceId = await grace(agreementId);
    const choice = { agreementId,action:'invoice',invoiceId,route:'website' };
    const stale = await preview(choice);
    const claim = randomUUID();
    await db.query(`INSERT INTO subscription_attempts
      (id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at)
      VALUES ($1,$2,$3,1,'earnings',1999,'USD',$4,$5)`, [claim,invoiceId,pref.consentId,randomUUID(),feb]);
    await expect(confirm(stale)).rejects.toMatchObject({ httpStatus:409 });
    await db.query(`INSERT INTO subscription_results(attempt_id,outcome,evidence_ref,decided_at)
      VALUES ($1,'failed',$2,$3)`, [claim,randomUUID(),feb]);
    await expect(confirm(stale)).rejects.toMatchObject({ httpStatus:409 });
    expect(await confirm(await preview(choice))).toMatchObject({ version:3, route:'website' });
  });

  it('binds a dated grant without any route for collections', async () => {
    await targeted(true);
    const body = await proposal();
    await expect(accept(body)).rejects.toMatchObject({ httpStatus:409 });
    const a = await accept({ ...body,route:'grant' });
    expect(a.quote.premium).toMatchObject({ kind:'grant',coverage:{startsAt:feb,endsAt:mar},schedule:[] });
    expect((await db.query('SELECT 1 FROM subscription_consents')).rowCount).toBe(0);
  });

  it('invalidates a preview after an agreement revision but permits cancellation', async () => {
    const agreementId = await enrolled();
    const change = { ...policy,agreementVersion:'v2' };
    const choice = { agreementId,action:'future',route:'earnings' };
    const p = await preview(choice);
    await expect(withTx(db,tx => confirmSubscriptionFunding(tx,makerA,clock,change,randomUUID(),
      {preview:p,accepted:true}))).rejects.toMatchObject({ httpStatus:409 });
    const cancellation = await withTx(db,tx => previewSubscriptionFunding(tx,makerA,clock,change,
      { agreementId,action:'cancel' }));
    expect(await withTx(db,tx => confirmSubscriptionFunding(tx,makerA,clock,change,randomUUID(),
      { preview:cancellation,accepted:true }))).toMatchObject({ version:2,route:'cancel' });
  });

  it('never carries acceptance past expiration while waiting for the maker payout lock', async () => {
    const body = await proposal();
    const lock = await db.connect();
    await lock.query('BEGIN');
    try {
      await lock.query("SELECT pg_advisory_xact_lock(hashtextextended('payout:' || $1::uuid::text, 0))", [makerId]);
      const held = accept(body).catch(e => e);
      for (let i=0; i<100; i++) {
        if ((await lock.query("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rowCount) break;
        await new Promise(resolve => setTimeout(resolve,10));
      }
      clock.advance(policy.quote.ttlMs);
      await lock.query('COMMIT');
      expect(await held).toMatchObject({ httpStatus:409 });
      expect((await db.query("SELECT 1 FROM audit_events WHERE action='subscription_quote.accepted'")).rowCount).toBe(0);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
  });
});
