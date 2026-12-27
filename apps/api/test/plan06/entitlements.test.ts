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

async function enroll(grant = false, outcome = 'settled') {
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

  it('does not replace synthetic fixture history even when it is Basic',async () => {
    makerId = CATALOG_IDS.makers.a;
    await db.query(`INSERT INTO entitlement_facts
      (source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
      VALUES ('fixture','synthetic','test',1,$1,'basic',$2,$2)`,[makerId,jan]);
    expect(await project()).toMatchObject({status:'review'});
    expect((await db.query('SELECT 1 FROM entitlement_facts WHERE maker_id=$1',[makerId])).rowCount).toBe(1);
  });
});
