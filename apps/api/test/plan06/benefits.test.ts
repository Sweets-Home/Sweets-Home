import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { postedTier, tierReceipts } from '../../src/modules/ledger/tiers/post';
import { lockPayoutScope } from '../../src/modules/ledger/payouts/inputs';
import { allocate } from '../../src/modules/ledger/tiers/benefits';
import { projectSubscriptionBenefits, recheckSubscriptionBenefits } from '../../src/modules/ledger/tiers/subscriptions';
import { entitlementAt } from '../../src/modules/orders/plan-facts';
import {
  confirmSubscriptionFunding, materializeRenewal, paySubscriptionWebsite, previewSubscriptionFunding,
  reconcileSubscriptionWebsite, runSubscriptionGrace, type WebsiteGateway,
} from '../../src/modules/payments/subscriptions';
import { SANDBOX_IDS } from '../../src/sandbox/seed';
import type { Sandbox } from '../../src/sandbox/driver';
import { freshSandbox } from '../helpers/sandbox';
import { makerId, policy, seed, world } from './benefits/world';

const first = '2026-11-30', week = '2026-12-07', next = '2026-12-14';
const request = 'subscription.entitlement_recheck_requested';

describe('P06-13 · subscription benefits on confirmed sales', () => {
  let sb: Sandbox;
  let w: ReturnType<typeof world>;
  beforeEach(async () => {
    ({ sb } = await freshSandbox());
    await withTx(sb.deps.pool, seed);
    w = world(sb);
  });
  afterEach(async () => { await sb.app.close(); });
  const project = (eventId: string) => w.tx(c => projectSubscriptionBenefits(c, sb.deps, eventId));
  const recheck = (eventId: string) => recheckSubscriptionBenefits(sb.deps, eventId);
  const snapshots = () => w.rows('SELECT * FROM commission_snapshots ORDER BY seller_order_id');

  it.each([
    ['Thursday', '2026-12-10T18:00:00Z', false],
    ['Sunday', '2026-12-14T04:59:00Z', true],
  ] as const)('replays %s activation across two closed weeks, preserving receipts and the lower rate once',
    async (_day, at, overlap) => {
      if (overlap) {
        sb.clock.set('2026-12-01T15:00:00Z');
        await w.five();
        sb.clock.set('2026-12-07T15:00:00Z');
        await w.close(first);
      }
      const { marketplace, acquired } = await w.five();
      sb.clock.set(at);
      const activation = await w.enroll();
      sb.clock.set('2026-12-14T15:00:00Z');
      const initial = await w.close(week);
      expect(await w.price(week, initial)).toMatchObject({ plan: 'basic', afterCount: 5,
        makerDeltaMinor: overlap ? 600 : 0 });
      const [order] = marketplace;
      if (overlap) expect(await w.post(await w.command(order))).toMatchObject({ created: true, makerDeltaMinor: 200 });
      const [old] = await w.lines(order);
      const later = await w.sale();
      await w.sale();
      await w.sale();
      sb.clock.set('2026-12-21T15:00:00Z');
      await w.close(next);
      const before = await snapshots();
      const journals = await w.rows('SELECT id FROM journals ORDER BY id');
      expect(await project(activation)).toMatchObject({ status: 'projected', recheck: true });
      expect(await project(activation)).toMatchObject({ status: 'projected', written: 0, recheck: false });
      const id = await w.event(request);
      expect(await w.rows('SELECT id FROM outbox WHERE event_type=$1', [request])).toHaveLength(1);
      const attempts = await Promise.all([recheck(id), recheck(id)]);
      for (const label of [week, next]) {
        const received = attempts.flat().filter(r => r.localStart === label);
        expect(received.map(r => r.replay).sort()).toEqual([false, true]);
        expect(new Set(received.map(r => r.recalculationId)).size).toBe(1);
      }
      expect(await w.rows('SELECT id FROM tier_recalculations WHERE trigger_event=$1', [id])).toHaveLength(2);
      expect(await w.rows('SELECT id FROM journals ORDER BY id')).toEqual(journals);
      expect(await snapshots()).toEqual(before);
      expect(before.filter(s => acquired.includes(s.seller_order_id)).map(s => s.applied_bps)).toEqual([800, 800]);
      expect(await w.rows('SELECT id FROM benefit_applications WHERE seller_order_id=ANY($1)', [acquired])).toEqual([]);
      for (const sale of marketplace) {
        const history = await w.lines(sale);
        expect(history).toHaveLength(overlap ? 2 : 1);
        expect(history.at(-1)).toMatchObject({ trigger_event: id, previous_bps: overlap ? 1400 : 1600,
          recognized_commission_minor: 1600, prior_adjustment_minor: overlap ? -200 : 0,
          target_bps: 1200, target_commission_minor: 1200, maker_delta_minor: overlap ? 200 : 400 });
        expect(history.reduce((n, line) => n + line.maker_delta_minor, 0)).toBe(400);
      }
      if (overlap) expect((await w.lines(order))[1].original_application_id).toBe(old.replacement_application_id);
      const current = await w.command(order);
      const firstPost = await w.post(current);
      expect(firstPost).toMatchObject({ created: true, makerDeltaMinor: overlap ? 200 : 400 });
      expect((await w.lines(later)).at(-1)).toMatchObject({ target_bps: 1400, maker_delta_minor: 200 });
      const nextPost = await w.post(await w.command(later));
      await w.tx(async tx => {
        await lockPayoutScope(tx, current);
        const receipts = await tierReceipts(tx, current, null, () => sb.clock.now());
        expect(receipts.verified.size).toBe(overlap ? 3 : 2);
        for (const posting of [firstPost, nextPost]) {
          const verified = await postedTier(tx, current, posting.adjustmentId!, sb.fake.account, sb.clock.now(), receipts.verified);
          expect(verified.journalId).toBe(posting.journalId);
        }
      });
      await expect(w.price(first, id)).rejects.toThrow();
      const refund = await w.refund(acquired[0]);
      expect(await w.price(week, refund)).toMatchObject({ beforeCount: 5, afterCount: 4, makerDeltaMinor: -600 });
      const adjusted = await w.lines(order);
      expect(adjusted.at(-1)).toMatchObject({ target_bps: 1400, maker_delta_minor: -200 });
      const replay = await recheck(id);
      expect(replay).toHaveLength(2);
      for (const prior of attempts[0]) {
        expect(replay).toContainEqual(expect.objectContaining({ localStart: prior.localStart,
          recalculationId: prior.recalculationId, replay: true }));
      }
      expect(await w.lines(order)).toEqual(adjusted);
      expect(await snapshots()).toEqual(before);
      await w.rows(`UPDATE outbox SET payload=jsonb_set(payload,'{factIds}',(payload->'factIds')-0) WHERE id=$1`, [id]);
      await expect(recheck(id)).rejects.toThrow(/entitlement/);
      await expect(w.price(week, id)).rejects.toThrow(/entitlement/);
    });

  it('requires a durable event and leaves an unresolved first payment on Basic without a financial recheck', async () => {
    const { marketplace } = await w.five();
    sb.clock.set('2026-12-10T15:00:00Z');
    const claim = await w.enroll(true);
    await expect(project(randomUUID())).rejects.toThrow(/subscription/);
    expect(await project(claim)).toMatchObject({ status: 'review' });
    sb.clock.set('2026-12-14T15:00:00Z');
    expect(await entitlementAt(sb.deps.pool, makerId, sb.clock.now())).toMatchObject({ plan: 'basic' });
    expect(await w.price(week, await w.close(week))).toMatchObject({ plan: 'basic', makerDeltaMinor: 0 });
    expect(await w.rows('SELECT id FROM outbox WHERE event_type=$1', [request])).toEqual([]);
    expect(await w.lines(marketplace[0])).toEqual([]);
    expect(await w.rows("SELECT id FROM subscription_exceptions WHERE state='open'")).toHaveLength(1);
  });

  it('restores a closed week from an on-time payment verified after unpaid grace without rewriting confirmations', async () => {
    const { clock, deps } = sb;
    const actor = SANDBOX_IDS.people.makerA;
    clock.set('2026-12-13T18:00:00Z');
    expect(await project(await w.enroll())).toMatchObject({ status: 'projected' });
    const [{ id: agreementId }] = await w.rows('SELECT id FROM subscription_agreements');
    const fund = async (choice: object) => {
      const preview = await w.tx(c => previewSubscriptionFunding(c, actor, clock, policy,
        { ...choice, agreementId, route: 'website' }));
      return w.tx(c => confirmSubscriptionFunding(c, actor, clock, policy, randomUUID(), { preview, accepted: true }));
    };
    await fund({ action: 'future' });
    clock.set('2027-01-13T18:00:00Z');
    const invoice = await w.tx(c => materializeRenewal(c, agreementId, clock.now(), clock, policy));
    if (invoice.status !== 'issued') throw Error(invoice.status);
    const { invoiceId } = invoice;
    expect(await project(await w.event('subscription.renewal_issued'))).toMatchObject({ status: 'projected' });
    const { consentId } = await fund({ action: 'invoice', invoiceId });
    clock.advance(3_600_000);
    let proof: unknown;
    const gateway: WebsiteGateway = {
      mode: 'fake', account: 'fake-subscriptions',
      charge: async input => {
        proof = { ...input, outcome: 'settled', evidenceRef: 'fake:' + randomUUID(), decidedAt: clock.now().toISOString() };
        throw Error('lost response');
      },
      lookup: async () => proof,
    };
    const claim = await paySubscriptionWebsite(deps.pool, actor, clock, policy, randomUUID(), { invoiceId, consentId }, gateway);
    expect(claim.status).toBe('pending');
    clock.set('2027-01-16T17:59:59.999Z');
    expect(await entitlementAt(deps.pool, makerId, clock.now())).toMatchObject({ plan: 'premium' });
    clock.advance(1);
    expect(await w.tx(c => runSubscriptionGrace(c, invoiceId, clock, policy, sb.fake.account)))
      .toMatchObject({ status: 'pending', plan: 'basic' });
    expect(await project(await w.event('subscription.grace.fallback'))).toMatchObject({ status: 'review' });
    clock.set('2027-01-19T15:00:00Z');
    const { marketplace: [order] } = await w.five();
    const original = await snapshots();
    expect(original.map(s => s.plan)).toEqual(Array(5).fill('basic'));
    clock.set('2027-01-25T15:00:00Z');
    const monday = '2027-01-18';
    expect(await w.price(monday, await w.close(monday))).toMatchObject({ plan: 'basic', makerDeltaMinor: 0 });
    expect((await reconcileSubscriptionWebsite(deps.pool, claim.attemptId, clock, gateway)).status).toBe('settled');
    expect(await project(await w.event('subscription.website.correction'))).toMatchObject({ status: 'projected', recheck: true });
    const id = await w.event(request);
    expect(await recheck(id)).toMatchObject([{ localStart: monday, plan: 'premium', makerDeltaMinor: 1200 }]);
    expect(await snapshots()).toEqual(original);
    const instant = original[0].decided_at;
    expect(await entitlementAt(deps.pool, makerId, instant)).toMatchObject({ plan: 'basic' });
    expect(await entitlementAt(deps.pool, makerId, instant, clock.now())).toMatchObject({ plan: 'premium' });
    expect(await w.lines(order)).toMatchObject([{ target_bps: 1200, maker_delta_minor: 400 }]);
  });

  it('retains earned application evidence for closed weeks preceding on-time enrollment', async () => {
    sb.clock.set('2026-12-01T15:00:00Z');
    await w.five();
    sb.clock.set('2026-12-07T15:00:00Z');
    await w.close(first);
    const order = await w.sale();
    sb.clock.set('2026-12-14T15:00:00Z');
    await w.price(week, await w.close(week));
    const credit = await w.command(order);
    sb.clock.set('2026-12-16T15:00:00Z');
    expect(await project(await w.enroll())).toMatchObject({ status: 'projected', recheck: false });
    const probe = await w.tx(c => allocate(c, { makerId, localStart: week }, sb.clock));
    expect(probe.applications).toMatchObject([{ orderId: order, bps: 1400, created: false }]);
    expect(await w.post(credit)).toMatchObject({ created: true, makerDeltaMinor: 200 });
  });

  it.each(['premium', 'basic'] as const)(
    'preserves the anniversary and uses historical %s corrections, Finance and recourse on a full product refund',
    async plan => {
      const premium = plan === 'premium';
      sb.clock.set('2026-12-13T15:00:00Z');
      const anchor = await w.referral();
      if (premium) {
        sb.clock.set('2027-11-14T18:00:00Z');
        expect(await project(await w.enroll())).toMatchObject({ status: 'projected' });
      }
      sb.clock.set('2027-12-12T15:00:00Z');
      const yearOne = await w.referral();
      sb.clock.set('2027-12-13T17:00:00Z');
      await w.close('2027-12-06');
      const before = await w.referral();
      sb.clock.set('2027-12-14T18:00:00Z'); // Tuesday, exclusive paid term end.
      const after = await w.referral();
      const other = await w.sale();
      await w.sale();
      let beneficiary = await w.sale();
      sb.clock.set('2027-12-20T15:00:00Z');
      const monday = '2027-12-13';
      const trigger = await w.close(monday);
      if (!premium) {
        beneficiary = await w.sale();
        sb.clock.set('2027-12-27T15:00:00Z');
        await w.close('2027-12-20');
      }
      const original = await snapshots();
      const snapshot = (id: string) => original.find(s => s.seller_order_id === id);
      expect(snapshot(yearOne)).toMatchObject({ source: 'acquired', applied_bps: 800 });
      expect(snapshot(before)).toMatchObject({ source: 'acquired', plan, applied_bps: premium ? 800 : 1000 });
      expect(snapshot(after)).toMatchObject({ source: 'acquired', plan: 'basic', applied_bps: 1000,
        milestone_id: snapshot(before).milestone_id });
      const [milestone] = await w.rows('SELECT * FROM acquisition_milestones');
      expect(milestone.seller_order_id).toBe(anchor);
      expect(milestone.anniversary_at > snapshot(yearOne).decided_at).toBe(true);
      expect(milestone.anniversary_at < snapshot(before).decided_at).toBe(true);
      expect(await w.price(monday, trigger)).toMatchObject({ plan, afterCount: 5 });
      const credit = premium ? 400 : 200;
      expect(await w.post(await w.command(beneficiary))).toMatchObject({ created: true, makerDeltaMinor: credit });
      if (premium) await w.post(await w.command(other));
      const change = await w.refund(after);
      const delta = premium ? 200 : 100;
      const target = premium ? 1400 : 1500;
      expect(await w.price(monday, change)).toMatchObject({ plan, beforeCount: 5, afterCount: 4,
        makerDeltaMinor: -delta * (premium ? 3 : 1) });
      expect(await w.price(monday, trigger)).toMatchObject({ replay: true });
      const [prior, correction] = await w.lines(beneficiary);
      expect(correction).toMatchObject({ original_application_id: prior.replacement_application_id,
        previous_bps: 1600 - credit, target_bps: target, target_commission_minor: target,
        prior_adjustment_minor: -credit, maker_delta_minor: -delta });
      expect(await snapshots()).toEqual(original);
      expect(await w.rows('SELECT * FROM acquisition_milestones')).toEqual([milestone]);
      expect(await w.rows("SELECT id FROM qualification_events WHERE reason='full_product_refund' AND NOT counts"))
        .toHaveLength(1);
      const recourse = randomUUID();
      const debit = await w.command(beneficiary, delta, recourse);
      await expect(w.post({ ...debit, authorizationId: randomUUID() })).rejects.toThrow(/authorization/);
      expect(await w.post(await w.command(beneficiary, delta - 1, recourse))).toMatchObject({ state: 'finance_review' });
      expect(await w.rows('SELECT correction_line_id FROM correction_postings WHERE correction_line_id=$1', [correction.id])).toEqual([]);
      expect(await w.post(debit)).toMatchObject({ created: true, makerDeltaMinor: -delta });
      expect(await w.post(debit)).toMatchObject({ created: false });
      expect(await w.rows(`SELECT status,reason FROM economics_reviews WHERE reference=$1 ORDER BY version`, [correction.id]))
        .toEqual([{ status: 'open', reason: 'insufficient_offset' }, { status: 'resolved', reason: 'posting_verified' }]);
      if (premium) {
        const duplicate = await w.command(other, delta, recourse);
        expect(await w.post(duplicate)).toMatchObject({ state: 'finance_review' });
        expect(await w.rows('SELECT status,reason FROM economics_reviews WHERE reference=$1', [duplicate.lineId]))
          .toEqual([{ status: 'open', reason: 'recourse_conflict' }]);
        expect(await w.rows('SELECT * FROM correction_postings WHERE correction_line_id=$1', [duplicate.lineId])).toEqual([]);
      }
      expect(await w.rows(`SELECT (-sum(amount_minor))::int AS total FROM postings p JOIN journals j ON j.id=p.journal_id
        WHERE j.seller_order_id=$1 AND account='revenue:commission'`, [beneficiary])).toEqual([{ total: target }]);
    });
});
