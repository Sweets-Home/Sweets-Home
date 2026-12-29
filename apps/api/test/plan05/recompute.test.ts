import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { handoffCodeFor } from '../../src/modules/handoff/code';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { allocate } from '../../src/modules/ledger/tiers/benefits';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { reprice } from '../../src/modules/ledger/tiers/recompute';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { recordAudit } from '../../src/platform/audit';
import { accept, api, checkoutOne, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { prepare } from '../payments/partial-refunds/fixture';

const { people: p, markets: { pilot } } = SANDBOX_IDS;
const makerId = CATALOG_IDS.makers.a;
const zone = 'America/New_York';
const key = { makerId, localStart: '2026-12-07' };
const previous = { makerId, localStart: '2026-11-30' };
const following = { makerId, localStart: '2026-12-14' };
const origin = new Date('2026-11-02T05:00:00Z');
const start = new Date('2026-12-07T05:00:00Z');
const end = new Date('2026-12-14T05:00:00Z');
const plus = (d: Date, ms: number) => new Date(+d + ms);
const day = 86_400_000;
const before = plus(start, -7 * day);

describe('P05-10 historical tier corrections', () => {
  let sb: Sandbox;
  let db: Pool;
  let initial: string;
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const close = (week = key) => withTx(db, tx => calculateWeek(tx, week, sb.clock));
  const apply = (event: string, week = key) => withTx(db, tx => reprice(tx, week, event, sb.clock));
  const lines = () => rows('SELECT * FROM correction_lines ORDER BY created_at,seller_order_id');
  const moveClock = (at: Date) => sb.clock.set(at.toISOString());
  const enable = (id: string) => withTx(db, tx => enableSandboxCommission(tx, sb.deps, id));
  const project = (id: string) => withTx(db, tx => projectQualification(tx, sb.clock, id));

  async function policy(scope: string, id: string, at: Date, first = 3, second = 5, version = 1, immediate = false) {
    const [row] = await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'fixture',$10) RETURNING id`,
    [scope, id, version, first, second, at, zone, immediate, p.founderA, immediate ? at : origin]);
    return row.id as string;
  }
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: end.toISOString() }));
    db = sb.deps.pool;
    initial = await policy('global', 'global', origin);
  });
  afterEach(async () => { await sb?.app.close(); });

  async function pair() {
    return withTx(db, async tx => {
      const { rows: [acquisition] } = await tx.query(`WITH link AS (
        INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
        VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
      ), claimant AS (
        INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
        SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
        RETURNING id,link_id
      ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM claimant RETURNING id`, [makerId, p.makerA, origin, p.buyer2]);
      await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
        VALUES($1,1,'acquired',$2,$3,$4)`, [acquisition.id, makerId, p.buyer2, origin]);
      await tx.query('INSERT INTO acquisition_accounts VALUES($1,$2,1)', [acquisition.id, p.buyer2]);
      return acquisition.id as string;
    });
  }

  async function fact(plan: 'basic' | 'premium', from = origin, until: Date | null = null,
    ref: string = randomUUID(), revision = 1, known = origin) {
    const [row] = await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,effective_to,recorded_at) VALUES('fixture',gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ref, revision, makerId, plan, from, until, known]);
    return row.id as string;
  }

  async function event(id: string, name = 'qualification.changed') {
    const [e] = await rows(`SELECT id FROM outbox WHERE aggregate_id=$1 AND event_type=$2 ORDER BY aggregate_version DESC`, [id, name]);
    return e.id as string;
  }
  async function closed(week = key) {
    return event((await close(week)).id, 'tier.week_closed');
  }

  async function referrals(count: number) {
    await pair();
    await setupPayment(sb, p.buyer2);
    const ids: string[] = [];
    for (let i = 0; i < count; ++i) {
      const sale = await checkoutOne(sb, p.buyer2, { makerId, listingVersionId: CATALOG_IDS.versions.maamoul, expectedTotalMinor: 1908 });
      expect(sale.status).toBe(201);
      const id = sale.body.orders[0].sellerOrderId as string;
      await enable(id);
      await releaseToMaker(sb);
      expect((await accept(sb, p.makerA, id)).status).toBe(202);
      await drain(sb);
      const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
      expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
      await project(await event(id, 'order.completed'));
      ids.push(id);
      sb.clock.advance(60 * 60_000); // A separate purchase beyond the duplicate basket window.
    }
    return ids;
  }

  async function market(items: Parameters<typeof prepare>[1] = [{ unitPriceMinor: 10000, quantity: 1 }], discount = 0) {
    const f = await prepare(sb, items, discount);
    await enable(f.orderId);
    await f.complete();
    await project(await event(f.orderId, 'order.completed'));
    return f;
  }

  async function setup(plan: 'basic' | 'premium') {
    await fact(plan);
    moveClock(plus(plan === 'basic' ? before : start, day));
    const ids = await referrals(plan === 'basic' ? 5 : 4);
    if (plan === 'basic') moveClock(plus(start, day));
    return ids;
  }

  async function ruling(id: string, finding: string, version: number) {
    sb.clock.advance(1000);
    const at = sb.clock.now();
    const after = { schemaVersion: 1, makerId, actorId: p.founderA, finding, evidenceRef: randomUUID(), version };
    await recordAudit(db, { action: 'qualification.adjudicated', actorId: p.founderA,
      subjectType: 'seller_order', subjectId: id, marketId: pilot, after, reason: finding, at });
    const [e] = await rows(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
      VALUES('qualification.adjudicated','qualification_case',$1,$2,$3,$4,$5) RETURNING id`, [id, version, pilot, after, at]);
    await project(e.id);
    return event(id);
  }

  async function missing(id: string, quantity: number) {
    sb.clock.advance(1000);
    const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [id]);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/missing-items',
      { lineId: line.id, eventId: randomUUID(), quantity })).status).toBe(200);
  }
  async function settle(id: string) {
    await drain(sb);
    const [refund] = await rows('SELECT refund_id FROM owed_remedies WHERE seller_order_id=$1 ORDER BY created_at DESC', [id]);
    await project(await event(refund.refund_id, 'refund.settled'));
    return event(id);
  }

  it.each([['basic', 100, 1400], ['premium', 200, 1200]] as const)(
    'replays %s 5→4→5 against the original interval and policy despite a later move', async (plan, diff, bps) => {
      const [lost] = await setup(plan);
      const { orderId } = await market();
      moveClock(end);
      const week = plan === 'basic' ? previous : key;
      if (plan === 'basic') await close(previous);
      await close();
      const opened = await closed(week);
      await withTx(db, tx => allocate(tx, key, sb.clock));
      const journals = await rows('SELECT id FROM journals ORDER BY id');
      const initialCredit = plan === 'basic' ? 200 : 400;
      expect(await apply(opened, week)).toMatchObject({ plan, afterCount: 5, deltaCommissionMinor: -initialCredit,
        makerDeltaMinor: initialCredit, retainedMarketplaceMinor: 10000 });
      const [old] = await lines();
      expect(old).toMatchObject({ seller_order_id: orderId, original_application_id: null, previous_bps: 1600,
        target_bps: bps, recognized_commission_minor: 1600, prior_adjustment_minor: 0 });
      const [next] = await rows(`INSERT INTO markets(code,name,country,region,currency,currency_exponent,timezone,
        distance_unit,languages,state) VALUES('US-EAST','Fixture','US','NY','USD',2,$1,'mi','{en}','active') RETURNING id`, [zone]);
      await recordAudit(db, { actorId: p.founderA, action: 'fixture.maker_market_changed', subjectType: 'maker',
        subjectId: makerId, marketId: next.id, before: { marketId: pilot }, after: { marketId: next.id }, at: end });
      await policy('local_area', next.id, end, 20, 50, 1, true);
      const reversal = await ruling(lost, 'erroneous_completion', 1);
      const concurrent = await Promise.all([apply(reversal, week), apply(reversal, week)]);
      expect(concurrent.map(x => x.replay).sort()).toEqual([false, true]);
      expect(concurrent.find(x => !x.replay)).toMatchObject({ plan, beforeCount: 5, afterCount: 4,
        retainedMarketplaceMinor: 10000, deltaCommissionMinor: diff, makerDeltaMinor: -diff });
      expect((await lines())[1]).toMatchObject({ original_application_id: old.replacement_application_id, previous_bps: bps,
        target_bps: bps + diff, prior_adjustment_minor: -initialCredit, commission_delta_minor: diff });
      const restored = await ruling(lost, 'cleared', 2);
      await close(week); // A close worker may already have advanced the version.
      expect(await apply(restored, week)).toMatchObject({ beforeCount: 4, afterCount: 5,
        deltaCommissionMinor: -diff, makerDeltaMinor: diff });
      expect(await apply(reversal, week)).toMatchObject({ replay: true, deltaCommissionMinor: 0, makerDeltaMinor: 0 });
      expect(await rows('SELECT * FROM tier_recalculations')).toHaveLength(3);
      expect(await lines()).toHaveLength(3);
      expect(await rows('SELECT DISTINCT policy_id FROM tier_benefits')).toEqual([{ policy_id: initial }]);
      expect(await rows('SELECT id FROM journals ORDER BY id')).toEqual(journals);
      expect(await rows('SELECT * FROM correction_postings')).toHaveLength(0);
    });

  it('allocates 3 × 1010 per sale and unwinds exactly 33 cents on a settled acquired return', async () => {
    const [lost] = await setup('basic');
    for (let i = 0; i < 3; ++i) await market([{ unitPriceMinor: 1010, quantity: 1 }]);
    moveClock(end);
    const trigger = await closed(previous);
    const adjacent = await closed();
    await Promise.all([apply(trigger, previous), apply(adjacent)]);
    expect((await lines()).map(l => l.commission_delta_minor)).toEqual([-21, -21, -21]);
    await missing(lost, 1);
    const removal = await settle(lost);
    expect(await apply(removal, previous)).toMatchObject({ deltaCommissionMinor: 33, makerDeltaMinor: -33 });
    expect((await lines()).slice(3).map(l => l.commission_delta_minor)).toEqual([11, 11, 11]);
    expect(await apply(await closed(previous), previous)).toMatchObject({ deltaCommissionMinor: 0 });
    expect(await lines()).toHaveLength(6);
  });

  it('uses settled retained cents and prior credits once across partial then full refund with unchanged partial week', async () => {
    await setup('premium');
    const { orderId } = await market([{ unitPriceMinor: 1000, quantity: 4, productTaxMinor: 240 }]);
    moveClock(end);
    expect(await apply(await closed())).toMatchObject({ makerDeltaMinor: 160 });
    const [first] = await lines();
    // Independent fixture representing a posted P05-11 line. No production posting entry point is called.
    await withTx(db, async tx => {
      const now = sb.clock.now();
      const j = await postJournal(tx, { economicEventKey: first.id, kind: 'tier_fixture', sellerOrderId: orderId,
        currency: 'USD', now, postings: [{ account: ACCOUNTS.commissionRevenue, amountMinor: 160 },
          { account: ACCOUNTS.makerPayable, ownerId: makerId, amountMinor: -160 }] });
      const { rows: [a] } = await tx.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,
        currency,amount_minor,reason,journal_id,created_at) VALUES($1,$2,$3,'USD',160,'fixture',$4,$5) RETURNING id`,
      [first.id, makerId, orderId, j.journalId, now]);
      await tx.query('INSERT INTO correction_postings VALUES($1,$2,$3,$4)', [first.id, a.id, j.journalId, now]);
    });
    await missing(orderId, 1);
    await expect(apply(await event(orderId))).rejects.toThrow(/settle|ledger|remedy/);
    expect(await lines()).toHaveLength(1);
    const partial = await settle(orderId);
    expect(await rows('SELECT amount_minor,product_tax_minor FROM owed_remedies WHERE seller_order_id=$1', [orderId]))
      .toEqual([{ amount_minor: 1120, product_tax_minor: 60 }]);
    expect(await apply(partial)).toMatchObject({ beforeCount: 5, afterCount: 5,
      retainedMarketplaceMinor: 3000, deltaCommissionMinor: 40, makerDeltaMinor: -40 });
    expect((await lines())[1]).toMatchObject({ recognized_commission_minor: 480,
      prior_adjustment_minor: -160, target_commission_minor: 360 });
    expect(await rows('SELECT * FROM maker_weeks')).toHaveLength(1);
    await missing(orderId, 3);
    expect(await apply(await settle(orderId))).toMatchObject({ beforeCount: 5, afterCount: 4,
      retainedMarketplaceMinor: 0, deltaCommissionMinor: 120, makerDeltaMinor: -120 });
    expect((await lines())[2]).toMatchObject({ retained_basis_minor: 0, prior_adjustment_minor: -120, target_commission_minor: 0 });
    expect(await apply(partial)).toMatchObject({ replay: true, makerDeltaMinor: 0 });
    expect(await lines()).toHaveLength(3);
  });
  it('prices the initial Basic application after a partial refund and leaves unrelated future sales untouched', async () => {
    await setup('basic');
    const { orderId } = await market([{ unitPriceMinor: 1000, quantity: 4 }]);
    await missing(orderId, 1);
    const partial = await settle(orderId);
    moveClock(end);
    await close(previous);
    await close();
    await market();
    moveClock(plus(end, 8 * day));
    await close(following);
    await expect(apply(partial, previous)).rejects.toThrow(/trigger/);
    await expect(apply(await event(orderId, 'order.completed'))).rejects.toThrow(/trigger/);
    expect(await apply(partial)).toMatchObject({ retainedMarketplaceMinor: 3000, makerDeltaMinor: 60 });
    expect(await lines()).toMatchObject([{ seller_order_id: orderId, recognized_commission_minor: 480,
      prior_adjustment_minor: 0, target_commission_minor: 420 }]);
    expect(await rows('SELECT seller_order_id FROM benefit_applications')).toEqual([{ seller_order_id: orderId }]);
  });

  it.each([['basic', 100], ['premium', 200]] as const)(
    'takes an executed full referral return and concurrent %s close exactly once', async (plan, expected) => {
      const [lost] = await setup(plan);
      const { orderId } = await market();
      moveClock(end);
      const week = plan === 'basic' ? previous : key;
      if (plan === 'basic') await close(previous);
      await close();
      await apply(await closed(week), week);
      await missing(lost, 1);
      const removal = await settle(lost);
      const [result] = await Promise.all([apply(removal, week), close(week)]);
      expect(result).toMatchObject({ plan, beforeCount: 5, afterCount: 4, retainedMarketplaceMinor: 10000,
        deltaCommissionMinor: expected, makerDeltaMinor: -expected });
      const trigger = await closed(week);
      await Promise.all([apply(removal, week), apply(trigger, week)]);
      expect((await lines()).map(l => l.seller_order_id)).toEqual([orderId, orderId]);
    });

  it('revokes a retained beneficiary once without altering the preceding Basic count', async () => {
    await setup('basic');
    const { orderId } = await market([{ unitPriceMinor: 1000, quantity: 4 }]);
    moveClock(end);
    const first = await closed(previous);
    await close();
    expect(await apply(first, previous)).toMatchObject({ makerDeltaMinor: 80 });
    await missing(orderId, 1);
    const partial = await settle(orderId);
    expect(await apply(partial)).toMatchObject({ beforeCount: 1, afterCount: 1,
      retainedMarketplaceMinor: 3000, makerDeltaMinor: -20 });
    const removed = await ruling(orderId, 'record_only', 1);
    expect(await apply(removed)).toMatchObject({ beforeCount: 1, afterCount: 0, makerDeltaMinor: -60 });
    expect(await apply(removed)).toMatchObject({ replay: true, makerDeltaMinor: 0 });
    expect((await lines())[2]).toMatchObject({ target_bps: 1600, prior_adjustment_minor: -60,
      reason: 'beneficiary_ineligible', target_commission_minor: 480 });
    expect((await close(previous)).count).toBe(5);
  });

  it('follows a changed Basic membership when a later partial return arrives first', async () => {
    await fact('basic');
    moveClock(plus(before, day));
    const [lost] = await referrals(4);
    const qualifying = await market([{ unitPriceMinor: 1000, quantity: 4 }]);
    moveClock(plus(start, day));
    const beneficiary = await market();
    moveClock(end);
    const initialEvent = await closed(previous);
    await close();
    expect(await apply(initialEvent, previous)).toMatchObject({ makerDeltaMinor: 200 });
    const changed = await ruling(lost, 'record_only', 1);
    await close(previous);
    await missing(qualifying.orderId, 1);
    const partial = await settle(qualifying.orderId);
    expect(await apply(partial, previous)).toMatchObject({ beforeCount: 5, afterCount: 4, makerDeltaMinor: -100 });
    expect(await apply(changed, previous)).toMatchObject({ makerDeltaMinor: 0 });
    expect((await lines()).map(l => l.seller_order_id)).toEqual([beneficiary.orderId, beneficiary.orderId]);
  });

  it('keeps the lower Premium rate when a tied Basic award is reduced', async () => {
    await fact('basic', origin, start);
    await fact('premium', start);
    moveClock(plus(before, day));
    const [lost] = await referrals(5);
    moveClock(plus(start, day));
    for (let i = 0; i < 3; ++i) await market();
    moveClock(end);
    const earned = await closed(previous);
    await close();
    expect(await apply(earned, previous)).toMatchObject({ makerDeltaMinor: 600 });
    const reversal = await ruling(lost, 'record_only', 1);
    expect(await apply(reversal, previous)).toMatchObject({ beforeCount: 5, afterCount: 4, makerDeltaMinor: 0 });
    const revisions = await rows(`SELECT c.commission_delta_minor,c.prior_adjustment_minor,a.candidates
      FROM correction_lines c JOIN benefit_applications a ON a.id=c.replacement_application_id
      WHERE a.version=2`);
    expect(revisions).toHaveLength(3);
    for (const line of revisions) {
      expect(line).toMatchObject({ commission_delta_minor: 0, prior_adjustment_minor: -200,
        candidates: [{ source: 'basic', bps: 1500, reason: 'higher_rate' },
          { source: 'premium', bps: 1400, reason: 'selected' }] });
    }
  });

  it('checks discounted product cents by line and rejects unmatched commission journals atomically', async () => {
    await setup('premium');
    const { orderId } = await market([{ unitPriceMinor: 2500, quantity: 1 }, { unitPriceMinor: 1500, quantity: 1 }], 333);
    moveClock(end);
    const trigger = await closed();
    expect(await apply(trigger)).toMatchObject({ retainedMarketplaceMinor: 3667, makerDeltaMinor: 147 });
    const [evidence] = await rows(`SELECT after FROM audit_events WHERE action='tier.correction_planned'`);
    expect(evidence.after.allocations.map((a: { targetMinor: number }) => a.targetMinor).sort()).toEqual([165, 275]);
    await withTx(db, tx => postJournal(tx, { economicEventKey: randomUUID(), kind: 'unverified', sellerOrderId: orderId,
      currency: 'USD', now: sb.clock.now(), postings: [{ account: ACCOUNTS.commissionRevenue, amountMinor: 1 },
        { account: ACCOUNTS.makerPayable, ownerId: makerId, amountMinor: -1 }] }));
    const removal = await ruling(orderId, 'proven_fake', 1);
    await withTx(db, async tx => {
      await expect(reprice(tx, key, removal, sb.clock)).rejects.toThrow(/ledger/);
      // Even a caller catching the hold and committing its outer transaction cannot leak half a batch.
      expect((await tx.query('SELECT * FROM tier_recalculations')).rowCount).toBe(1);
    });
    for (const name of ['maker_weeks', 'tier_recalculations', 'benefit_applications', 'correction_lines']) {
      expect(await rows('SELECT * FROM ' + name)).toHaveLength(1);
    }
  });

  it('rejects an isolated version gap, a changed close and a conflicting receipt', async () => {
    await fact('premium');
    moveClock(plus(start, day));
    const { orderId } = await market();
    moveClock(end);
    const closeId = await closed();
    const id = await event(orderId);
    await db.query('UPDATE outbox SET aggregate_version=999 WHERE id=$1', [id]);
    await expect(apply(id)).rejects.toThrow(/trigger/);
    await db.query('UPDATE outbox SET aggregate_version=1 WHERE id=$1', [id]);
    await apply(id);
    await apply(closeId);
    await db.query('UPDATE outbox SET occurred_at=occurred_at+interval \'1 microsecond\' WHERE id=$1', [closeId]);
    sb.clock.advance(1);
    await expect(apply(closeId)).rejects.toThrow(/trigger/);
    await db.query(`INSERT INTO tier_recalculations(qualifying_week_id,maker_id,currency,trigger_event,input_version,created_at)
      SELECT qualifying_week_id,maker_id,currency,trigger_event,input_version+1,created_at
      FROM tier_recalculations WHERE trigger_event=$1`, [id]);
    await expect(apply(id)).rejects.toThrow(/receipt/);
  });

  async function qaAmended(changed: boolean) {
    await fact('premium');
    moveClock(plus(start, day));
    const f = await prepare(sb, [{ unitPriceMinor: 4000, quantity: 1 }]);
    const id = f.orderId;
    await enable(id);
    expect((await accept(sb, p.makerA, id)).status).toBe(202);
    await drain(sb);
    sb.clock.advance(60100);
    const eventAt = sb.clock.now();
    const at = (n: number) => plus(eventAt, n);
    const details = JSON.stringify([{ lineId: f.lineId, quantity: 1, netMinor: 4000 }]);
    const [first] = await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at)
      VALUES($1,$2,$3,$4,1,$6::jsonb,'USD',4000,240,800,0,5040,0,$5,$5) RETURNING id`,
    [id, makerId, pilot, p.buyer1, at(-300), details]);
    const [revision] = await rows(`INSERT INTO order_revisions(seller_order_id,maker_id,market_id,customer_id,version,
      base_version,base_agreement,proposed_snapshot,currency,delta_minor,terms_digest,policy_version,deadline_at,
      state,actor_id,created_at,resolved_at)
      SELECT $1,$2,$3,$4,2,1,terms,terms,'USD',0,repeat('d',64),'fixture',$5::timestamptz,'activated',$6::uuid,$7::timestamptz,$8::timestamptz
      FROM (SELECT jsonb_build_object('lines','[]'::jsonb,'address',o.terms->'fulfillment'->'address','totals',jsonb_build_object('productMinor',o.net_product_minor,
        'serviceFeeMinor',o.service_fee_minor,'deliveryMinor',o.delivery_minor,'taxMinor',o.tax_minor,'totalMinor',o.total_minor)) AS terms FROM seller_orders o WHERE o.id=$1) agreed RETURNING id`,
    [id, makerId, pilot, p.buyer1, at(-5), p.makerA, at(-20), at(-10)]);
    await db.query(`INSERT INTO revision_settlements(revision_id,seller_order_id,market_id,currency,amount_minor,
      operation_key,state,created_at,updated_at,settled_at)
      VALUES($1,$2,$3,'USD',0,gen_random_uuid(),'succeeded',$4,$4,$4)`, [revision.id, id, pilot, at(-10)]);
    await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at,
      revision_id,previous_invoice_id,original_invoice_id,old_total_minor,customer_approved_by,maker_approved_by)
      VALUES($1,$2,$3,$4,2,$9::jsonb,'USD',4000,240,800,0,5040,0,$5,$5,$6,$7,$7,5040,$4,$8) RETURNING id`,
    [id, makerId, pilot, p.buyer1, at(-10), revision.id, first.id, p.makerA, changed ? JSON.stringify([{ lineId: randomUUID(), quantity: 1, netMinor: 4000 }]) : details]);
    await db.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
      VALUES($1,$2,$3,$4,2,$5,$5)`, [id, makerId, pilot, p.buyer1, at(-10)]);
    const [o] = await rows("SELECT version FROM seller_orders WHERE id=$1", [id]);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/start-delivery', { expectedVersion: o.version })).status).toBe(200);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
    await project(await event(id, 'order.completed'));
    if (!changed) await referrals(2);
    moveClock(end);
    return await closed();
  }

  it('QA accepts identical active invoice with matching real marketplace capture under concurrent triggers', async () => {
    const e = await qaAmended(false);
    const results = await Promise.all([apply(e), apply(e)]);
    expect(results.map(r => r.replay).sort()).toEqual([false, true]);
    expect(await lines()).toMatchObject([{ retained_basis_minor: 4000, recognized_commission_minor: 640, target_commission_minor: 560, maker_delta_minor: 80 }]);
  });

  it('QA holds a changed amendment even when invoice totals match', async () => {
    const e = await qaAmended(true);
    await expect(apply(e)).rejects.toThrow(/amended/);
    expect(await lines()).toHaveLength(0);
    expect(await rows('SELECT * FROM tier_recalculations')).toHaveLength(0);
  });

  it('QA conflicting producer payload for previously accepted event must fail closed', async () => {
    await fact('premium');
    moveClock(plus(start, day));
    const { orderId } = await market();
    moveClock(end);
    await close();
    const id = await event(orderId);
    await apply(id);
    await rows(`UPDATE outbox SET payload=jsonb_set(payload,'{after,retainedProductMinor}','1234'::jsonb) WHERE id=$1`, [id]);
    const outcome = await apply(id).then(r => r.replay ? 'silent-replay' : 'new', () => 'held');
    expect(outcome).toBe('held');
  });

  it('QA first use of a mismatched qualification before image and input version must fail closed', async () => {
    await fact('premium');
    moveClock(plus(start, day));
    const { orderId } = await market();
    moveClock(end);
    await close();
    const id = await event(orderId);
    await rows(`UPDATE outbox SET aggregate_version=999,payload=jsonb_set(payload,'{before}','{"counts":true,"retainedProductMinor":42}'::jsonb) WHERE id=$1`, [id]);
    const outcome = await apply(id).then(() => 'accepted', () => 'held');
    expect({ outcome, rows: await rows('SELECT input_version FROM tier_recalculations') }).toEqual({ outcome: 'held', rows: [] });
  });

  it('QA F10 discount and legacy initial partial refund diverge by a cent from line subtraction', async () => {
    await fact('premium');
    moveClock(plus(start, day));
    await referrals(2);
    const f = await market([{ unitPriceMinor: 2500, quantity: 1 }, { unitPriceMinor: 1500, quantity: 1 }], 333);
    moveClock(end);
    expect(await apply(await closed())).toMatchObject({ makerDeltaMinor: 74 });
    sb.clock.advance(1000);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + f.orderId + '/missing-items',
      { lineId: f.lineId, eventId: randomUUID(), quantity: 1 })).status).toBe(200);
    const e = await settle(f.orderId);
    expect(await apply(e)).toMatchObject({ retainedMarketplaceMinor: 1375, deltaCommissionMinor: 47, makerDeltaMinor: -47 });
    expect((await lines())[1]).toMatchObject({ recognized_commission_minor: 220, target_commission_minor: 193, prior_adjustment_minor: -74 });
  });

  it.each(['basic', 'premium'] as const)('QA carry after %s entitlement correction delivered with a basis-only change', async first => {
    await fact(first, origin, start, 'old');
    await fact('basic', start, null, 'new');
    moveClock(plus(before, day));
    await referrals(4);
    const q = await market([{ unitPriceMinor: 1000, quantity: 4 }]);
    moveClock(plus(start, day));
    const b = await market();
    moveClock(end);
    const e = await closed(previous);
    await close();
    expect(await apply(e, previous)).toMatchObject({ makerDeltaMinor: first === 'basic' ? 200 : 160 });
    sb.clock.advance(100);
    await fact(first === 'basic' ? 'premium' : 'basic', origin, start, 'old', 2, sb.clock.now());
    await missing(q.orderId, 1);
    const partial = await settle(q.orderId);
    const rep = await apply(partial, previous);
    const history = await rows('SELECT seller_order_id, SUM(maker_delta_minor) AS credit FROM correction_lines GROUP BY seller_order_id');
    const amount = (id: string) => Number(history.find(h => h.seller_order_id === id)?.credit ?? 0);
    expect({ net: rep.makerDeltaMinor, qualifier: amount(q.orderId), next: amount(b.orderId) }).toEqual(first === 'basic' ?
      { net: -80, qualifier: 120, next: 0 } : { net: 40, qualifier: 0, next: 200 });
  });
});
