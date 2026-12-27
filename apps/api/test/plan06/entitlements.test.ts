import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { createMakerDraft } from '../../src/modules/catalog/makers';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import {
  acceptSubscriptionQuote, enrollSubscription, confirmSubscriptionFunding, previewSubscriptionFunding,
} from '../../src/modules/payments/subscriptions';
import { entitlementAt } from '../../src/modules/orders/plan-facts';
import { projectSubscriptionEntitlements } from '../../src/modules/orders/subscription-entitlements';

const { founderA, founderB, buyer1: actor } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const policy = { agreementVersion:'v1', quote:{ taxBps:0, ttlMs:120_000, version:'test' } };
const created = '2026-12-10T05:00:00Z';
const jan = '2027-01-01T05:00:00Z';
const feb = '2027-02-01T05:00:00Z';
const mar = '2027-03-01T05:00:00Z';
const end = '2027-02-04T05:00:00Z';
let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;
let makerId: string;

function provision(enabled = true) {
  return withTx(db, tx => createMakerDraft(tx, { personId:actor, grants:[] }, {
    marketId, publicName:'Synthetic', locality:'Pilot', kitchenType:null, now:new Date(created),
  }, enabled ? { subscriptionEntitlements:true } : undefined));
}

async function acceptance(grant = false) {
  const scope = { marketId, makerId:grant ? makerId : null, offerRef:randomUUID(), reason:'synthetic' };
  const until = grant ? feb : '2028-01-01T05:00:00Z';
  const terms = { opensAt:jan, endsAt:until, qualifiesFrom:jan, qualifiesUntil:until,
    currency:'USD', regularMinor:2999, ...(grant
      ? { kind:'grant', freeMonths:1, grantStartsAt:feb, grantEndsAt:mar }
      : { kind:'paid', introMinor:1999, introMonths:3 }) };
  for (const action of ['draft','approve','publish']) {
    await withTx(db, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, clock,
      randomUUID(), { ...scope, action, ...(action === 'draft' ? { terms, expectedVersion:0 } : { expectedVersion:1 }) }));
  }
  const q = await withTx(db, tx => subscriptionQuote(tx, actor, clock, policy.quote, randomUUID()));
  const a = await withTx(db, tx => acceptSubscriptionQuote(tx, actor, clock, policy, randomUUID(),
    { quote:q, agreementVersion:policy.agreementVersion, route:grant ? 'grant' : 'website', accepted:true }));
  return a;
}

async function enroll(grant = false, outcome = 'settled') {
  const a = await acceptance(grant);
  return enrollSubscription(db, actor, clock, policy, randomUUID(), { acceptanceId:a.id }, {
    mode:'fake', charge:async r => ({ ...r, outcome, evidenceRef:randomUUID(), decidedAt:r.startedAt }),
  });
}

function project() {
  return withTx(db, tx => projectSubscriptionEntitlements(tx,makerId,clock,true));
}
async function check(at: string, before: string, after: string, known = clock.now()) {
  for (const ms of [-1,0,1]) {
    const time = new Date(Date.parse(at)+ms);
    expect(await entitlementAt(db,makerId,time,known)).toMatchObject({ status:'resolved', plan:ms < 0 ? before : after });
  }
}

async function choose(agreementId:string, cancel=false) {
  const p = await withTx(db, tx => previewSubscriptionFunding(tx,actor,clock,policy,
    cancel ? { agreementId,action:'cancel' } : { agreementId,action:'future',route:'website' }));
  await withTx(db, tx => confirmSubscriptionFunding(tx,actor,clock,policy,randomUUID(),{preview:p,accepted:true}));
}
async function bill(agreementId:string) {
  clock.set(feb);
  await db.query(`INSERT INTO subscription_invoices
    (agreement_id,maker_id,market_id,currency,kind,amount_minor,terms,starts_at,ends_at,due_at,recorded_at)
    SELECT id,maker_id,market_id,currency,'renewal',1999,terms,$2,$3,$2,$2 FROM subscription_agreements WHERE id=$1`,
    [agreementId,feb,mar]);
}

describe('P06-06 effective subscription facts', () => {
  beforeEach(async () => {
    const { sb } = await freshWorld();
    db = sb.deps.pool;
    close = () => sb.app.close();
    clock = new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
  });
  afterEach(async () => { await close(); });

  it('keeps missing evidence under review and does nothing by default',async () => {
    makerId = await provision(false);
    expect(await project()).toMatchObject({status:'review'});
    expect(await withTx(db,tx=>projectSubscriptionEntitlements(tx,makerId,clock))).toEqual({status:'disabled'});
    expect(await entitlementAt(db,makerId,clock.now())).toMatchObject({status:'review',reason:'missing_entitlement'});
  });

  it('splits explicit Basic once under concurrent delivery and retains pre-publication knowledge',async () => {
    makerId = await provision();
    expect((await enroll()).status).toBe('settled');
    clock.advance(100);
    const results = await Promise.all([project(),project()]);
    expect(results.map(r => r.status==='projected' ? r.written : -1).sort()).toEqual([0,3]);
    await check(jan,'basic','premium');
    await check(feb,'premium','basic');
    expect(await entitlementAt(db,makerId,new Date(jan))).toMatchObject({status:'resolved',plan:'basic'});
    expect((await db.query("SELECT * FROM outbox WHERE event_type='subscription.entitlement_recheck_requested'")).rowCount).toBe(1);
    expect((await db.query("SELECT * FROM entitlement_facts WHERE maker_id=$1",[makerId])).rowCount).toBe(4);
  });

  it('uses grant dates and rolls a late reviewed closure forward without rewriting history',async () => {
    makerId = await provision();
    const grant = await enroll(true);
    expect(await project()).toMatchObject({status:'projected',recheck:false});
    await check(feb,'basic','premium');
    await check(mar,'premium','basic');
    const cut = '2027-02-15T05:00:00Z';
    clock.set(mar);
    await db.query(`INSERT INTO subscription_closures(period_id,closed_at,reviewer_id,reason,evidence_ref,recorded_at)
      SELECT id,$2,$3,'reviewed',$4,$5 FROM subscription_periods WHERE invoice_id=$1`,
      [grant.invoiceId,cut,founderB,randomUUID(),clock.now()]);
    expect(await project()).toMatchObject({status:'projected',recheck:true});
    await check(cut,'premium','basic');
    await check(cut,'premium','premium',new Date(cut));
    expect(await project()).toMatchObject({status:'projected',written:0,recheck:false});
  });

  it.each(['failed','unknown'])('does not grant access on %s',async outcome => {
    makerId = await provision();
    await enroll(false,outcome);
    expect(await project()).toMatchObject({status:'projected',written:0});
    await check(jan,'basic','basic');
  });

  it('uses an opted-in unpaid invoice until its exclusive deadline, with earlier cancellation',async () => {
    makerId = await provision();
    const {agreementId} = await enroll();
    await project();
    await choose(agreementId);
    await bill(agreementId);
    expect(await project()).toMatchObject({status:'projected'});
    await check(feb,'premium','premium');
    await check(end,'premium','basic');
    const cut = '2027-02-02T05:00:00Z';
    clock.set(cut);
    await choose(agreementId,true);
    expect(await project()).toMatchObject({status:'projected'});
    await check(cut,'premium','basic');
    await check(end,'basic','basic');
  });

  it('does not infer grace from an invoice alone',async () => {
    makerId = await provision();
    const {agreementId} = await enroll();
    await project();
    await bill(agreementId);
    expect(await project()).toMatchObject({status:'review'});
    await check(feb,'premium','basic');
  });

  it.each(['missing','foreign','mismatch'])('rejects %s grant evidence without modifying the timeline',async scenario => {
    makerId = await provision();
    const a = await acceptance(true);
    const p = a.quote.premium!;
    const agreement = randomUUID();
    await db.query(`INSERT INTO subscription_agreements
      (id,offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at,recorded_at)
      VALUES ($1,$2,'grant',$3,$4,'USD',$5,$6,$7,$8,$9,$10,$10)`,
      [agreement,p.offerId,makerId,marketId,actor,a.quote.locale,a,p.anchor.anchorLocal,p.anchor.timezone,a.acceptedAt]);
    if (scenario!=='missing') {
      const invoice = randomUUID();
      await db.query(`INSERT INTO subscription_invoices
        (id,agreement_id,maker_id,market_id,currency,kind,amount_minor,terms,starts_at,ends_at,due_at,recorded_at)
        VALUES ($1,$2,$3,$4,'USD','grant',0,$5,$6,$7,$6,$8)`,[invoice,agreement,makerId,marketId,a,feb,mar,jan]);
      await db.query('INSERT INTO subscription_periods(invoice_id,recorded_at) VALUES ($1,$2)',[invoice,jan]);
      await db.query(`INSERT INTO subscription_events
        (source,event_ref,agreement_id,invoice_id,actor_id,kind,payload,occurred_at,recorded_at)
        VALUES ($1,$2,$3,$4,$5,'granted',$6,$7,$7)`,[scenario==='foreign' ? 'unrelated' : 'subscription.enroll',
        'granted:'+invoice,agreement,invoice,actor,{acceptanceId:a.id,issuerId:founderB,approverId:founderA},jan]);
    }
    expect(await project()).toMatchObject({status:'review'});
    expect((await db.query("SELECT * FROM entitlement_facts WHERE maker_id=$1",[makerId])).rowCount).toBe(1);
  });

  it('does not replace a recorded decision with a correction at the same clock instant',async () => {
    makerId = await provision();
    const grant = await enroll(true);
    clock.set(mar);
    await project();
    await db.query(`INSERT INTO subscription_closures(period_id,closed_at,reviewer_id,reason,evidence_ref,recorded_at)
      SELECT id,$2,$3,'reviewed',$4,$5 FROM subscription_periods WHERE invoice_id=$1`,
      [grant.invoiceId,'2027-02-15T05:00:00Z',founderB,randomUUID(),clock.now()]);
    expect(await project()).toMatchObject({status:'review'});
    await check('2027-02-16T05:00:00Z','premium','premium');
    clock.advance(1);
    expect(await project()).toMatchObject({status:'projected',recheck:true});
    await check('2027-02-16T05:00:00Z','basic','basic');
  });

  it('uses settled renewal evidence after grace without a duplicate or coverage gap',async () => {
    makerId = await provision();
    const {agreementId} = await enroll();
    await choose(agreementId);
    await bill(agreementId);
    await project();
    clock.set('2027-02-02T05:00:00Z');
    const {rows:[invoice]} = await db.query("SELECT id FROM subscription_invoices WHERE agreement_id=$1 AND kind='renewal'",[agreementId]);
    const preview = await withTx(db,tx=>previewSubscriptionFunding(tx,actor,clock,policy,
      {agreementId,action:'invoice',route:'website',invoiceId:invoice.id}));
    const consent = await withTx(db,tx=>confirmSubscriptionFunding(tx,actor,clock,policy,randomUUID(),{preview,accepted:true}));
    const attempt = randomUUID();
    const journal = randomUUID();
    const result = randomUUID();
    const now = clock.now();
    await withTx(db,async tx=>{
      await tx.query(`INSERT INTO subscription_attempts
        (id,invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
        VALUES ($1,$2,$3,1,'website',1999,'USD',$4,$5,$5)`, [attempt,invoice.id,consent.consentId,randomUUID(),now]);
      await tx.query(`INSERT INTO journals(id,kind,economic_event_key,currency,posting_count,posted_at)
        VALUES ($1,'subscription_collection',$2,'USD',2,$3)`, [journal,'subscription:' + invoice.id,now]);
      await tx.query(`INSERT INTO postings(journal_id,account,amount_minor,currency) VALUES
        ($1,'asset:processor_clearing',1999,'USD'),($1,'revenue:subscription',-1999,'USD')`, [journal]);
      await tx.query(`INSERT INTO subscription_results(id,attempt_id,outcome,journal_id,evidence_ref,decided_at,recorded_at)
        VALUES ($1,$2,'settled',$3,$4,$5,$5)`, [result,attempt,journal,randomUUID(),now]);
      await tx.query('INSERT INTO subscription_periods(invoice_id,settlement_id,recorded_at) VALUES ($1,$2,$3)', [invoice.id,result,now]);
    });
    expect(await project()).toMatchObject({status:'projected'});
    await check(now.toISOString(),'premium','premium');
    await check(end,'premium','premium');
    await check(mar,'premium','basic');
    expect(await entitlementAt(db,makerId,new Date(end),new Date(feb))).toMatchObject({plan:'basic'});
    expect(await project()).toMatchObject({status:'projected',written:0});
  });

  it('does not replace synthetic fixture history even when it is Basic',async () => {
    makerId = CATALOG_IDS.makers.a;
    await db.query(`INSERT INTO entitlement_facts
      (source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
      VALUES ('fixture','synthetic','test',1,$1,'basic',$2,$2)`,[makerId,jan]);
    expect(await project()).toMatchObject({status:'review'});
    expect((await db.query('SELECT 1 FROM entitlement_facts WHERE maker_id=$1',[makerId])).rowCount).toBe(1);
  });
});
