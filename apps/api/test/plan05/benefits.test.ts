import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAKER_RATE_SCHEDULE_VERSION } from '@sah/domain';
import { withTx, type Pool } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import { recordPayoutCycle, recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { allocate, previewBenefits } from '../../src/modules/ledger/tiers/benefits';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { entitlementAt } from '../../src/modules/orders/plan-facts';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { runDueJobs } from '../../src/platform/jobs';
import type { Sandbox } from '../../src/sandbox/driver';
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

describe('P05-09 benefit history for actual marketplace sales', () => {
  let sb: Sandbox;
  let db: Pool;
  let initial: string;
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const close = (week = key) => withTx(db, tx => calculateWeek(tx, week, sb.clock));
  const apply = (week = key) => withTx(db, tx => allocate(tx, week, sb.clock));
  const preview = () => withTx(db, tx => previewBenefits(tx, key, sb.clock));
  const history = (id: string) => rows('SELECT * FROM benefit_applications WHERE seller_order_id=$1 ORDER BY version', [id]);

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
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM claimant RETURNING id`, [makerId, p.makerA, origin, p.buyer1]);
      await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
        VALUES($1,1,'acquired',$2,$3,$4)`, [acquisition.id, makerId, p.buyer1, origin]);
      await tx.query('INSERT INTO acquisition_accounts VALUES($1,$2,1)', [acquisition.id, p.buyer1]);
      return acquisition.id as string;
    });
  }

  // Synthetic P05-06 confirmation and P05-07 current proofs use the real scoped foreign keys.
  async function sale(completed: Date, policyId: string | null = initial, acquisition?: string, market = String(pilot), delivery = 0) {
    const id = randomUUID();
    const confirmed = plus(completed, delivery ? -60_000 : -1);
    const plan = await entitlementAt(db, makerId, confirmed);
    if (plan.status !== 'resolved') throw new Error('fixture needs an active plan');
    await withTx(db, async tx => {
      await tx.query(`WITH session AS (
        INSERT INTO checkout_sessions(customer_id,market_id,client_intent_id,body_digest,payment_method_ref,
          basket_digest,basket_contents_digest,status,created_at)
        VALUES($1,$2,gen_random_uuid(),'fixture','fake',repeat('a',64),repeat('b',64),'complete',$3) RETURNING id
      ) INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,
        net_product_minor,service_fee_minor,delivery_minor,total_minor,service_fee_bps,commission_bps,commission_minor,
        maker_payable_minor,pricing_policy_version,terms,buffer_ends_at,created_at,confirmed_at,completed_at,terminal_at)
        SELECT $4,id,$2,$5,$1,'completed','succeeded','USD',1000,60,$9,1060+$9,600,$6,$7,1000-$7+$9,
          'fixture','{}',$3,$3,$3,$8,$8 FROM session`,
      [acquisition ? p.buyer1 : p.buyer2, market, confirmed, id, makerId, acquisition ? 800 : 1600, acquisition ? 80 : 160, completed, delivery]);
      await tx.query(`WITH line AS (
        INSERT INTO item_snapshots(id,seller_order_id,listing_id,listing_version_id,stock_item_id,title,quantity,
          unit_price_minor,gross_minor,discount_minor,net_minor,service_fee_minor,commission_minor,ingredients,
          allergens_declared,cross_contact)
        SELECT gen_random_uuid(),$1,s.listing_id,v.id,s.id,'fixture',1,1000,1000,0,1000,60,$2,'{}','{}','{}'
        FROM stock_items s JOIN listing_versions v ON v.listing_id=s.listing_id WHERE s.maker_id=$3 LIMIT 1 RETURNING id
      ), snapshot AS (
        INSERT INTO commission_snapshots(seller_order_id,maker_id,market_id,customer_id,currency,source,acquisition_id,
          acquisition_version,policy_id,rate_schedule_version,applied_bps,basis_minor,commission_minor,delivery_minor,
          maker_payable_minor,estimate_bps,estimate_commission_minor,decided_at,recorded_at,entitlement_id,plan)
        SELECT id,maker_id,market_id,customer_id,currency,$4,$5,CASE WHEN $5::uuid IS NOT NULL THEN 1 END,
          $6,$7,commission_bps,1000,commission_minor,delivery_minor,maker_payable_minor,1600,160,confirmed_at,confirmed_at,$8,$9
        FROM seller_orders WHERE id=$1 RETURNING id
      ) INSERT INTO commission_snapshot_lines SELECT s.id,l.id,1000,$2 FROM snapshot s,line l`,
      [id, acquisition ? 80 : 160, makerId, acquisition ? 'acquired' : 'marketplace', acquisition ?? null, policyId,
        MAKER_RATE_SCHEDULE_VERSION, plan.id, plan.plan]);
    });
    await qualify(id, true, 1000, completed);
    return id;
  }


  async function qualify(id: string, counts: boolean, retained = counts ? 1000 : 0, recorded = sb.clock.now()) {
    await withTx(db, async tx => {
      const { rows: [proof] } = await tx.query(`INSERT INTO qualification_events(producer,producer_event_id,payload_digest,
        source_revision,seller_order_id,maker_id,market_id,currency,counts,retained_product_minor,reason,
        completed_at,occurred_at,recorded_at)
        SELECT 'outbox',gen_random_uuid(),repeat('a',64),1,id,maker_id,market_id,currency,$2,$3,
          CASE WHEN $2 THEN 'completed' ELSE 'full_product_refund' END,completed_at,$4,$4 FROM seller_orders WHERE id=$1
        RETURNING id`, [id, counts, retained, recorded]);
      await tx.query(`INSERT INTO qualification_current(seller_order_id,event_id,counts,updated_at) VALUES($1,$2,$3,$4)
        ON CONFLICT (seller_order_id) DO UPDATE SET event_id=$2,counts=$3,updated_at=$4`, [id, proof.id, counts, recorded]);
    });
  }

  async function fact(plan: 'basic' | 'premium', from = origin, until: Date | null = null,
    ref: string = randomUUID(), revision = 1, known = origin) {
    const [row] = await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,effective_to,recorded_at) VALUES('fixture',gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [ref, revision, makerId, plan, from, until, known]);
    return row.id as string;
  }

  async function sales(at: Date, n: number, acquisition?: string) {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await sale(plus(at, (i + 1) * 1000), initial, acquisition));
    return ids;
  }

  it('carries three marketplace plus two referrals into next week once, even across a Monday policy change', async () => {
    const basic = await fact('basic');
    await sales(before, 3);
    const referrals = await sales(before, 2, await pair());
    const earned = await close(previous);
    const nextPolicy = await policy('global', 'global', start, 4, 7, 2);
    const buyer = await sale(plus(start, day), nextPolicy);
    await close();
    await Promise.all([apply(), apply()]);
    const [app] = await history(buyer);
    expect(app).toMatchObject({ version: 1, original_bps: 1600, applied_bps: 1400, retained_basis_minor: 1000 });
    expect(app.candidates).toMatchObject([
      { source: 'basic', qualifyingWeekId: earned.id, policyId: initial, entitlementId: basic, reason: 'selected' },
      { source: 'premium', policyId: nextPolicy, reason: 'no_premium' },
    ]);
    expect(await rows('SELECT * FROM tier_benefits')).toMatchObject([{ id: app.benefit_id, starts_at: start, ends_at: end, bps: 1400 }]);
    expect(await rows('SELECT seller_order_id FROM benefit_applications')).toEqual([{ seller_order_id: buyer }]);
    for (const referral of referrals) {
      expect(await history(referral)).toHaveLength(0);
      expect(await rows('SELECT applied_bps FROM commission_snapshots WHERE seller_order_id=$1', [referral])).toEqual([{ applied_bps: 800 }]);
    }
    expect(await apply()).toMatchObject({ applications: [{ orderId: buyer, source: 'basic', bps: 1400, created: false }] });
    expect(await history(buyer)).toHaveLength(1);
  });

  it.each([3, 6])('gives Premium day %i activation to earlier eligible sales and preserves distinct policy groups', async n => {
    const activation = plus(start, n * day + 1000);
    await fact('basic', origin, activation);
    const grant = await fact('premium', activation, null, 'grant');
    const [first] = await sales(start, 2);
    const next = await policy('global', 'global', plus(start, 2 * day), 4, 7, 2, true);
    const last = await sale(plus(start, 5 * day), next);
    const link = await pair();
    await sale(plus(start, 4 * day), next, link);
    await sale(plus(end, -1), next, link);
    const week = await close();
    await apply();
    expect(await history(first)).toMatchObject([{ applied_bps: 1200 }]);
    expect(await history(last)).toMatchObject([{ applied_bps: 1400 }]);
    expect(await rows('SELECT * FROM tier_benefits ORDER BY bps')).toMatchObject([
      { qualifying_week_id: week.id, entitlement_id: grant, policy_id: initial, starts_at: start, ends_at: end, bps: 1200 },
      { qualifying_week_id: week.id, entitlement_id: grant, policy_id: next, starts_at: start, ends_at: end, bps: 1400 },
    ]);
    await apply();
    expect(await rows('SELECT id FROM benefit_applications')).toHaveLength(3);
  });

  it.each([[1, 1500], [3, 1400], [5, 1200]])('chooses the lower rate once with a 15 percent carry and %i sales', async (n, bps) => {
    await fact('basic', origin, start);
    await fact('premium', start);
    await sales(before, 3);
    const [id] = await sales(start, n);
    await close(previous);
    await close();
    await apply();
    const [app] = await history(id);
    expect(app.applied_bps).toBe(bps);
    expect(app.candidates.map((c: { reason: string }) => c.reason)).toEqual(n === 1 ? ['selected', 'higher_rate'] : ['higher_rate', 'selected']);
    expect(app.candidates.filter((c: { benefitId: string }) => c.benefitId === app.benefit_id)).toHaveLength(1);
  });

  it('retains a 14% tie and re-evaluates both links under late corrections and concurrent replays', async () => {
    await fact('basic', origin, start);
    await fact('premium', start);
    const prior = await sales(before, 5);
    const current = await sales(start, 3);
    await close(previous);
    await close();
    await apply();
    const [first] = await history(current[0]);
    expect(first.candidates).toMatchObject([{ bps: 1400, reason: 'selected' }, { bps: 1400, reason: 'tie' }]);
    expect(new Set(first.candidates.map((c: { benefitId: string }) => c.benefitId)).size).toBe(2);
    await qualify(prior[0], false);
    await expect(apply()).rejects.toThrow(/stale/);
    await close(previous);
    await Promise.all([apply(), apply()]);
    expect(await history(current[0])).toMatchObject([first, { version: 2, previous_version: 1, applied_bps: 1400,
      candidates: [{ bps: 1500, reason: 'higher_rate' }, { bps: 1400, reason: 'selected' }] }]);
    await qualify(current[2], false);
    await close();
    await apply();
    expect((await history(current[0])).at(-1)).toMatchObject({ version: 3, applied_bps: 1500 });
    expect((await history(current[2])).at(-1)).toMatchObject({ applied_bps: 1600, retained_basis_minor: 0, benefit_id: null });
    expect(await rows('SELECT id FROM journals')).toHaveLength(0);
  });

  it('previews crossing thresholds but never awards provisional volume', async () => {
    await fact('premium');
    sb.clock.set(plus(start, day).toISOString());
    const [id] = await sales(start, 2);
    await close();
    expect(await preview()).toMatchObject({ applications: [{ orderId: expect.any(String), bps: 1600 }, { bps: 1600 }] });
    await sale(plus(start, 5000));
    expect((await preview()).applications.find(a => a.orderId === id)?.bps).toBe(1400);
    await expect(apply()).rejects.toThrow(/closed/);
    expect(await rows('SELECT id FROM benefit_applications')).toHaveLength(0);
    expect(await rows('SELECT id FROM tier_benefits')).toHaveLength(0);
    sb.clock.set(end.toISOString());
    await close();
    await apply();
    expect(await history(id)).toMatchObject([{ applied_bps: 1400 }]);
  });

  it('previews Premium at the exact activation instant without borrowing a future grant', async () => {
    const instant = plus(start, 3 * day);
    await fact('basic', origin, instant);
    await fact('premium', instant);
    await sales(start, 3);
    sb.clock.set(plus(instant, -1).toISOString());
    expect((await preview()).applications.map(a => a.bps)).toEqual([1600, 1600, 1600]);
    sb.clock.set(instant.toISOString());
    expect((await preview()).applications.map(a => a.bps)).toEqual([1400, 1400, 1400]);
    expect(await rows('SELECT id FROM tier_benefits')).toHaveLength(0);
  });

  it('holds an ambiguous Basic carry if neither historical group matches the new terms', async () => {
    await fact('basic');
    await sales(before, 2);
    const immediate = await policy('global', 'global', plus(before, 2 * day), 4, 7, 2, true);
    await sale(plus(before, 3 * day), immediate);
    const later = await policy('global', 'global', start, 6, 8, 3);
    await sale(plus(start, day), later);
    await close(previous);
    await close();
    await expect(apply()).rejects.toThrow(/ambiguous historical benefit policy/);
    expect(await rows('SELECT id FROM benefit_applications')).toHaveLength(0);
    expect(await rows('SELECT id FROM tier_benefits')).toHaveLength(0);
  });

  it('keeps Premium through Sunday after three days of grace and uses Basic timing after downgrade', async () => {
    const renewal = plus(start, day), expiry = plus(renewal, 3 * day);
    await fact('premium', origin, renewal, 'grant');
    const grace = await fact('premium', renewal, expiry, 'grace');
    await fact('basic', expiry);
    const [early] = await sales(start, 2);
    const late = await sale(plus(end, -1));
    await close();
    await apply();
    expect(await history(early)).toMatchObject([{ applied_bps: 1400 }]);
    expect((await history(late))[0].candidates[1].entitlementIds).toContain(grace);
    sb.clock.set(plus(end, 7 * day).toISOString());
    const [next] = await sales(end, 3);
    await close(following);
    await apply(following);
    expect(await history(next)).toMatchObject([{ applied_bps: 1600, candidates: [
      { reason: 'premium_week' }, { reason: 'no_premium' },
    ] }]);
    const later = { makerId, localStart: '2026-12-21' };
    sb.clock.set(plus(end, 14 * day).toISOString());
    const [laterId] = await sales(plus(end, 7 * day), 1);
    await close(later);
    await apply(later);
    expect(await history(laterId)).toMatchObject([{ applied_bps: 1500 }]);
  });

  it('holds an unclosed earlier week and excludes an absent one only with complete evidence', async () => {
    await fact('basic');
    await sales(before, 3);
    await sales(start, 1);
    await close();
    await expect(apply()).rejects.toThrow(/closed/);
    expect(await rows('SELECT id FROM benefit_applications')).toHaveLength(0);
    await close(previous);
    await apply();
    expect(await rows('SELECT applied_bps FROM benefit_applications')).toEqual([{ applied_bps: 1500 }]);
  });

  it('stops on gaps or conflicting entitlement history without overwriting previously earned evidence', async () => {
    await fact('basic', origin, null, 'account');
    const [id] = await sales(start, 3);
    await close();
    await apply();
    const first = await history(id);
    expect(first[0].candidates[0].reason).toBe('no_prior_week');
    await fact('basic', origin, plus(start, day), 'account', 2, end);
    await expect(apply()).rejects.toThrow(/entitlement/);
    await fact('premium', start, end, 'ambiguous', 1, end);
    await expect(apply()).rejects.toThrow(/entitlement/);
    expect(await history(id)).toEqual(first);
  });

  it('uses corrected entitlement revisions, excludes a next-Monday activation and changes retained basis once', async () => {
    await fact('basic', origin, end, 'initial');
    await fact('premium', end, null, 'new');
    const [id] = await sales(start, 5);
    await close();
    await apply();
    const [old] = await history(id);
    expect(old.applied_bps).toBe(1600);
    const lastHour = plus(end, -3600000);
    await fact('basic', origin, lastHour, 'initial', 2, end);
    await fact('premium', lastHour, null, 'new', 2, end);
    await apply();
    await apply();
    await qualify(id, true, 750);
    await Promise.all([apply(), apply()]);
    await qualify(id, true, 750);
    await apply();
    expect(await history(id)).toMatchObject([old, { applied_bps: 1200, retained_basis_minor: 1000 },
      { version: 3, applied_bps: 1200, retained_basis_minor: 750 }]);
    await expect(rows("UPDATE benefit_applications SET retained_basis_minor=0")).rejects.toThrow(/append-only/);
    await expect(rows("DELETE FROM tier_benefits")).rejects.toThrow(/append-only/);
  });

  it('revises a real previously paid beneficiary on loss and restoration of a qualifying sale without touching settlement', async () => {
    await fact('basic');
    const qualifying = await sales(before, 5);
    const scope = { marketId: pilot, makerId, currency: 'USD' };
    sb.clock.set('2026-12-07T15:00:00Z');
    const fake = new FakePayoutProvider(sb.fake.account);
    const service = sandboxBatchPayouts(sb.deps, fake);
    await withTx(db, async tx => {
      await recordPayoutDestination(tx, scope, { provider: 'fake', environment: 'test', account: sb.fake.account,
        destination: 'fake_a', verified: true, observedAt: sb.clock.now(), reference: randomUUID() });
      await recordPayoutCycle(tx, scope, { version: 'v1', plan: 'basic', cadence: 'fortnightly', anchor: '2026-12-16',
        effectiveAt: new Date('2026-12-01T05:00Z'), cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 });
    });
    const f = await prepare(sb, [{ unitPriceMinor: 10_000, quantity: 1 }], 0, 0, 0);
    await withTx(db, tx => enableSandboxCommission(tx, sb.deps, f.orderId));
    await f.complete();
    const [event] = await rows("SELECT id FROM outbox WHERE aggregate_id=$1 AND event_type='order.completed'", [f.orderId]);
    await withTx(db, tx => projectQualification(tx, sb.clock, event.id));
    sb.clock.set('2026-12-14T15:00Z');
    await close(previous);
    await close();
    await apply();
    const [payable] = await rows('SELECT * FROM payables WHERE seller_order_id=$1', [f.orderId]);
    await withTx(db, tx => recordPayoutSignal(tx, scope, { kind: 'available', payableId: payable.id, reference: randomUUID(),
      amountMinor: payable.amount_minor, observedAt: sb.clock.now() }));
    sb.clock.set('2026-12-16T06:00Z');
    const batch = await service.schedule(p.founderA, scope, '2026-12-16');
    const attemptId = randomUUID();
    sb.clock.set('2026-12-16T14:00Z');
    await service.queue(p.founderA, { allocationId: batch!.batchId, attemptId, replaces: null });
    sb.clock.advance(300001);
    await runDueJobs(sb.deps, service.handlers);
    fake.report('payout.send:' + attemptId, { kind: 'paid', id: 'settlement' });
    sb.clock.advance(300001);
    await runDueJobs(sb.deps, service.handlers);
    const settled = await rows('SELECT * FROM payout_settlement_lines');
    expect(settled).toMatchObject([{ payable_id: payable.id, proceeds_minor: 8400 }]);
    const journals = await rows('SELECT * FROM journals ORDER BY id');
    for (const counts of [false, true]) {
      sb.clock.advance(1);
      await qualify(qualifying[0], counts);
      await close(previous);
      await Promise.all([apply(), apply()]);
    }
    expect((await history(f.orderId)).map(x => [x.applied_bps, x.retained_basis_minor])).toEqual([
      [1400, 10000], [1500, 10000], [1400, 10000],
    ]);
    expect(await rows('SELECT * FROM payout_settlement_lines')).toEqual(settled);
    expect(await rows('SELECT * FROM journals ORDER BY id')).toEqual(journals);
    expect(await rows('SELECT * FROM payables')).toEqual([payable]);
  });

  it('holds a correction one cent above an unamended sale without replacing the last application', async () => {
    await fact('premium');
    const [id] = await sales(start, 3);
    await close();
    await apply();
    const original = await history(id);
    expect(original).toMatchObject([{ retained_basis_minor: 1000 }]);
    await qualify(id, true, 1001);
    await expect(apply()).rejects.toThrow(/beneficiary evidence/);
    await expect(preview()).rejects.toThrow(/beneficiary evidence/);
    expect(await history(id)).toEqual(original);
  });

  // Move 530 cents of delivery into 500 cents of product and 30 cents of buyer fee.
  // Both versions keep the same total and the same original sale.
  async function amend(id: string, completed: Date, late = false) {
    const at = (offset: number) => plus(completed, offset);
    const [first] = await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at)
      VALUES($1,$2,$3,$4,1,'[]','USD',1000,60,530,0,1590,0,$5,$5) RETURNING id`,
    [id, makerId, pilot, p.buyer2, at(-300)]);
    const [revision] = await rows(`INSERT INTO order_revisions(seller_order_id,maker_id,market_id,customer_id,version,
      base_version,base_agreement,proposed_snapshot,currency,delta_minor,terms_digest,policy_version,deadline_at,
      state,actor_id,created_at,resolved_at)
      VALUES($1,$2,$3,$4,2,1,'{}','{}','USD',0,repeat('d',64),'fixture',$5,'activated',$6,$7,$8) RETURNING id`,
    [id, makerId, pilot, p.buyer2, at(-5), p.makerA, at(-20), at(-10)]);
    await db.query(`INSERT INTO revision_settlements(revision_id,seller_order_id,market_id,currency,amount_minor,
      operation_key,state,created_at,updated_at,settled_at)
      VALUES($1,$2,$3,'USD',0,gen_random_uuid(),'succeeded',$4,$4,$4)`, [revision.id, id, pilot, at(late ? 1 : -10)]);
    await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at,
      revision_id,previous_invoice_id,original_invoice_id,old_total_minor,customer_approved_by,maker_approved_by)
      VALUES($1,$2,$3,$4,2,'[]','USD',1500,90,0,0,1590,0,$5,$5,$6,$7,$7,1590,$4,$8) RETURNING id`,
    [id, makerId, pilot, p.buyer2, at(-10), revision.id, first.id, p.makerA]);
    await db.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
      VALUES($1,$2,$3,$4,2,$5,$5)`, [id, makerId, pilot, p.buyer2, at(-10)]);
  }

  it('allows the verified active invoice to raise the retained limit and holds one cent above that', async () => {
    await fact('premium');
    const completed = plus(start, day);
    const id = await sale(completed, initial, undefined, pilot, 530);
    await amend(id, completed);
    await qualify(id, true, 1500);
    await sales(start, 2);
    await close();
    await apply();
    const amended = await history(id);
    expect(amended).toMatchObject([{ retained_basis_minor: 1500, applied_bps: 1400 }]);
    await qualify(id, true, 1501);
    await expect(apply()).rejects.toThrow(/beneficiary evidence/);
    expect(await history(id)).toEqual(amended);
  });

  it('holds an active invoice settled after completion even when the projected basis fits the original sale', async () => {
    await fact('premium');
    const completed = plus(start, day);
    const id = await sale(completed, initial, undefined, pilot, 530);
    await amend(id, completed, true);
    await close();
    await expect(apply()).rejects.toThrow(/beneficiary evidence/);
    expect(await history(id)).toEqual([]);
  });
});
