import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { lockSale } from '../../src/modules/ledger/recovery/evidence';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { apply } from '../../src/modules/ledger/tiers/post';
import { reprice } from '../../src/modules/ledger/tiers/recompute';
import { automationEligibility, reviewAutomation, type Rule } from '../../src/modules/operations/credit';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { applyRefundSnapshot, requestRefund } from '../../src/modules/payments/refunds';
import { accept, api, checkoutOne, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as catalog, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot: marketId } } = SANDBOX_IDS;
const makerId = catalog.makers.a;
const scope = { makerId, marketId, currency: 'USD' };
const rule: Rule = { marketId, currency: 'USD', id: 'synthetic', revision: 1, action: 'goodwill_credit',
  criteriaDigest: 'f'.repeat(64), maxMinor: 1500 };

describe('P05-11D dropped revision refunds', () => {
  let sb: Sandbox;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const now = () => sb.clock.now();
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: '2026-12-08T15:00Z' }));
    await setupPayment(sb, p.buyer1);
  });
  afterEach(async () => { await sb?.app.close(); });

  async function attention() {
    const result = await api(sb, p.founderA, 'GET', '/v1/ops/payment-review?marketId=' + marketId + '&view=finance');
    expect(result.status).toBe(200);
    return result.body.refundsNeedingAttention;
  }

  // Two boxes, then an agreed reduction to one box or an equal discount on both.
  // Both approvals and the original handoff go through the normal order API.
  async function sale(kind: 'less food' | 'discount' | 'pending' = 'less food', tier = false) {
    const listingVersionId = catalog.versions.maamoul;
    const checkout = await checkoutOne(sb, p.buyer1, { makerId, listingVersionId, quantity: 2, expectedTotalMinor: 3816 });
    expect(checkout.status).toBe(201);
    const id: string = checkout.body.orders[0].sellerOrderId;
    if (tier) await run(tx => enableSandboxCommission(tx, sb.deps, id));
    await releaseToMaker(sb);
    expect((await accept(sb, p.makerA, id)).status).toBe(202);
    await drain(sb);
    const path = '/v1/orders/' + id;
    const change = await api(sb, p.buyer1, 'POST', path + '/changes', { expectedVersion: 1, note: 'Synthetic change' });
    expect(change.status).toBe(201);
    const revision = await api(sb, p.makerA, 'POST', path + '/revisions', {
      expectedVersion: 1, changeId: change.body.changeId, deltaMinor: -1908,
      ...(kind === 'discount' ? {} : { lines: [{ listingVersionId, quantity: 1 }] }),
    });
    expect(revision.status).toBe(201);
    for (const person of [p.buyer1, p.makerA]) {
      expect((await api(sb, person, 'POST', path + '/revisions/' + revision.body.revisionId + '/votes',
        { expectedVersion: revision.body.version, decision: 'approve' })).status).toBe(200);
    }
    sb.fake.scriptRefunds(kind === 'pending' ? 'pending' : 'fail');
    await drain(sb);
    const [refund] = await rows(`SELECT r.id,r.provider_object_id AS ref,rr.id AS reservation,a.id AS attempt,
      a.provider_object_id AS charge FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id
      JOIN payment_attempts a ON a.id=rr.payment_attempt_id WHERE rr.seller_order_id=$1`, [id]);
    if (kind !== 'pending') expect(await attention()).toMatchObject([{ id: refund.id, status: 'failed' }]);
    const { code } = (await api(sb, p.buyer1, 'GET', path + '/handoff-code')).body;
    expect((await api(sb, p.makerA, 'POST', path + '/handoffs/code', { code })).status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT refund_dropped(id) AS dropped,settled_at FROM refund_reservations WHERE id=$1',
      [refund.reservation])).toEqual([{ dropped: kind === 'less food', settled_at: null }]);
    return { id, refund };
  }

  async function assessment(id: string) {
    for (const person of [p.founderA, p.founderB]) await run(tx => reviewAutomation(tx, sb.deps, person, rule, 'approve'));
    return run(tx => automationEligibility(tx, sb.deps, p.support, { rule, orderId: id, amountMinor: 100 }));
  }

  it('removes the dropped failure from Finance, then restores attention if the provider reports payment', async () => {
    const { id, refund, post } = await correction('less food');
    expect(await attention()).toEqual([]);
    const snapshot = { ...await sb.fake.retrieveRefund(refund.ref), status: 'succeeded' as const };
    expect(await run(tx => applyRefundSnapshot(tx, { snapshot, now: now() }))).toBe('mismatch');
    expect(await rows('SELECT refund_dropped($1) AS dropped', [refund.reservation])).toEqual([{ dropped: false }]);
    expect(await attention()).toMatchObject([{ id: refund.id, sellerOrderId: id, status: 'failed' }]);
    expect(await assessment(id)).toEqual({ eligible: false, executionEnabled: false });
    expect(await post()).toMatchObject({ created: false, state: 'finance_review' });
  });

  it('allows advice without granting credit and keeps an unrelated outstanding refund visible', async () => {
    const { id, refund } = await sale();
    expect(await assessment(id)).toEqual({ eligible: true, executionEnabled: false, aggregateMinor: 100 });
    sb.fake.scriptRefunds('fail');
    const other = await run(tx => requestRefund(tx, { sellerOrderId: id, attemptId: refund.attempt, amountMinor: 200,
      currency: 'USD', remedyKey: 'synthetic:' + id, reason: 'manual_refund', now: now() }));
    await drain(sb);
    expect(await attention()).toMatchObject([{ id: other.refundId, status: 'failed' }]);
    expect(await assessment(id)).toEqual({ eligible: false, executionEnabled: false });
  });

  it('recovery uses verified settlements only and still rejects an unsupported settlement marker', async () => {
    const { id, refund } = await sale();
    const evidence = () => run(tx => lockSale(tx, { ...scope, sellerOrderId: id, paymentAttemptId: refund.attempt,
      chargeRef: refund.charge, account: sb.fake.account }, p.founderA, now));
    expect((await evidence()).refunds).toEqual([]);
    const other = await run(tx => requestRefund(tx, { sellerOrderId: id, attemptId: refund.attempt, amountMinor: 200,
      currency: 'USD', remedyKey: 'synthetic:' + id, reason: 'manual_refund', now: now() }));
    await drain(sb);
    expect((await evidence()).refunds).toMatchObject([{ refundId: other.refundId, amountMinor: 200 }]);
    await sb.deps.pool.query('UPDATE refund_reservations SET settled_at=$2 WHERE id=$1', [refund.reservation, now()]);
    await expect(evidence()).rejects.toThrow('Incomplete refund settlement evidence');
  });

  // One synthetic Premium order qualifies for the first tier. The signed
  // correction uses the original two-box sale when the reduction was dropped.
  async function correction(kind: 'less food' | 'discount' | 'pending') {
    const origin = new Date('2026-11-02T05:00Z');
    await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('global','global',1,1,2,$1,'America/New_York',false,$2,'fixture',$1)`, [origin, p.founderA]);
    await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,
      maker_id,plan,effective_from,recorded_at) VALUES('fixture',gen_random_uuid(),'plan',1,$1,'premium',$2,$2)`,
    [makerId, origin]);
    const { id, refund } = await sale(kind, true);
    const [event] = await rows("SELECT id FROM outbox WHERE event_type='order.completed' AND aggregate_id=$1", [id]);
    await run(tx => projectQualification(tx, sb.clock, event.id));
    sb.clock.set('2026-12-14T15:00Z');
    const key = { makerId, localStart: '2026-12-07' };
    const week = await run(tx => calculateWeek(tx, key, sb.clock));
    const [close] = await rows("SELECT id FROM outbox WHERE event_type='tier.week_closed' AND aggregate_id=$1", [week.id]);
    const batch = await run(tx => reprice(tx, key, close.id, sb.clock));
    const [line] = await rows(`SELECT l.*,r.input_version FROM correction_lines l JOIN tier_recalculations r
      ON r.id=l.recalculation_id WHERE seller_order_id=$1 AND r.id=$2`, [id, batch.recalculationId]);
    const [grant] = await rows("SELECT id FROM role_grants WHERE role='FIN' AND person_id=$1", [p.founderA]);
    const authorizationId = randomUUID();
    const proof = { ...scope, orderId: id, inputVersion: line.input_version, grantId: grant.id,
      applicationId: line.replacement_application_id, makerDeltaMinor: line.maker_delta_minor,
      expiresAt: '2027-01-01T00:00:00.000Z', recourseRef: null, offsetLimitMinor: 0 };
    await rows(`INSERT INTO audit_events(id,actor_id,actor_kind,action,subject_type,subject_id,market_id,after,at)
      VALUES($1,$2,'person','fixture.tier_authorized','correction_line',$3,$4,$5,$6)`,
    [authorizationId, p.founderA, line.id, marketId, proof, now()]);
    const post = () => run(tx => apply(tx, sb.deps, { ...scope, lineId: line.id, actorId: p.founderA,
      authorizationId, inputVersion: line.input_version }));
    return { id, refund, post };
  }

  it('posts the authorized tier correction exactly once after a confirmed drop', async () => {
    const { post } = await correction('less food');
    const first = await post();
    expect(first).toMatchObject({ created: true, state: 'awaiting_next_payout', makerDeltaMinor: 72 });
    expect(await post()).toEqual({ ...first, created: false });
    expect(await rows('SELECT count(*) AS n FROM correction_postings')).toEqual([{ n: 1 }]);
  });

  it.each(['discount', 'pending'] as const)('retains attention and both holds for a %s reduction', async kind => {
    const { id, refund, post } = await correction(kind);
    expect(await attention()).toMatchObject([{ id: refund.id, status: kind === 'pending' ? 'processing' : 'failed' }]);
    expect(await assessment(id)).toEqual({ eligible: false, executionEnabled: false });
    expect(await post()).toMatchObject({ created: false, state: 'finance_review' });
    expect(await rows('SELECT correction_line_id FROM correction_postings')).toEqual([]);
  });
});
