import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { makerTrust } from '../../src/modules/operations/trust/badge';
import { recordPilotTrustPolicy } from '../../src/modules/operations/trust/policy';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { relayProjections } from '../../src/platform/projection-relay';
import { scheduleProjectionWeeks } from '../../src/platform/projection-weeks';
import { accept, api, checkoutOne, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedTierPolicies } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people, markets } = SANDBOX_IDS;
const makerId = CATALOG_IDS.makers.a;
const localStart = '2026-12-07';
const cutoff = '2026-12-14T05:00:00.000Z';
const none = { qualifications: 0, weekChanges: 0, trustRefreshes: 0 };

describe('P05-20R completed order through the registered projection workers', () => {
  let sb: Sandbox;
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: '2026-12-14T04:50:00.000Z' }));
  });
  afterEach(async () => { await sb?.app.close(); });
  const rows = async (sql: string, params: unknown[] = []) => (await sb.deps.pool.query(sql, params)).rows;
  const relay = (eventIds: string[]) => relayProjections(sb.deps, { eventIds, qualificationLimit: 10 });
  const current = () => rows(`SELECT q.seller_order_id,q.producer_event_id,q.counts,q.reason,q.retained_product_minor
    FROM qualification_current c JOIN qualification_events q ON q.id=c.event_id`);
  const close = () => scheduleProjectionWeeks(sb.deps, { makerIds: [makerId], localStart });
  const weeks = () => rows(`SELECT version,state,qualifying_count,local_start::text AS monday,ends_at,maker_id
    FROM maker_weeks ORDER BY version`);
  const jobs = () => rows(`SELECT id,kind,operation_key,status,attempts FROM jobs
    WHERE kind LIKE 'tier.%' OR kind LIKE 'trust.%' ORDER BY operation_key`);
  const snapshots = () => rows(`SELECT id,policy_id,maker_id,market_id,input_version,verified_reviews,star_sum,recommended
    FROM trust_snapshots ORDER BY input_version`);

  async function event(type: string, aggregate: string, version?: number) {
    const found = await rows(`SELECT id FROM outbox WHERE event_type=$1 AND aggregate_id=$2
      AND ($3::int IS NULL OR aggregate_version=$3)`, [type, aggregate, version]);
    expect(found).toHaveLength(1);
    return found[0].id as string;
  }

  async function checkout() {
    await withTx(sb.deps.pool, seedTierPolicies);
    await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
      VALUES('fixture',gen_random_uuid(),'integrated',1,$1,'basic',$2,$2)`, [makerId, sb.clock.now()]);
    await setupPayment(sb, people.buyer1);
    const order = await checkoutOne(sb, people.buyer1,
      { makerId, listingVersionId: CATALOG_IDS.versions.maamoul, expectedTotalMinor: 1908 });
    expect(order.status).toBe(201);
    const id: string = order.body.orders[0].sellerOrderId;
    await withTx(sb.deps.pool, tx => enableSandboxCommission(tx, sb.deps, id));
    await releaseToMaker(sb);
    expect((await accept(sb, people.makerA, id)).status).toBe(202);
    await drain(sb);
    return id;
  }

  async function refund(orderId: string) {
    const request = await api(sb, people.support, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId, amountMinor: 1908, reason: 'Synthetic full return after close' });
    expect(request.status).toBe(201);
    const { requestId, termsHash } = request.body;
    const decision = await api(sb, people.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
      { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
    const settled = await rows(`SELECT r.id,b.amount_minor FROM refunds r JOIN refund_reservations b ON b.id=r.reservation_id
      WHERE b.seller_order_id=$1 AND b.remedy_key=$2 AND r.status='settled' AND r.settled_at=b.settled_at`,
    [orderId, 'manual-refund:' + requestId]);
    expect(settled).toMatchObject([{ amount_minor: 1908 }]);
    return event('refund.settled', settled[0].id);
  }

  // Compare committed identities and values. A duplicate must not replace an
  // earlier version or shift an amount while keeping the same row count.
  async function receipts() {
    return {
      jobs: await jobs(), current: await current(), weeks: await weeks(), trust: await snapshots(),
      events: await rows('SELECT id FROM outbox ORDER BY id'),
      audits: await rows('SELECT id FROM audit_events ORDER BY id'),
      history: await rows('SELECT id,producer_event_id,counts,retained_product_minor FROM qualification_events ORDER BY id'),
      members: await rows('SELECT week_id,seller_order_id,qualification_event_id FROM week_members ORDER BY week_id'),
      refunds: await rows('SELECT id,reservation_id,status FROM refunds ORDER BY id'),
      ledger: await rows('SELECT id,journal_id,account,amount_minor FROM postings ORDER BY id'),
    };
  }

  it('corrects the original closed week once and preserves review evidence across repeat deliveries', async () => {
    const policy = await recordPilotTrustPolicy(sb.deps, people.founderA,
      { key: 'integrated-pilot-policy', reason: 'Test the approved pilot eligibility criteria' });
    const id = await checkout();
    const confirmed = await event('order.confirmed', id);
    expect(await current()).toEqual([]);
    expect(await jobs()).toEqual([]);
    expect(await relay([confirmed])).toEqual({ ...none, qualifications: 1 });
    await drain(sb);
    expect(await current()).toEqual([{ seller_order_id: id, producer_event_id: confirmed, counts: false,
      reason: 'unfulfilled', retained_product_minor: 1800 }]);

    sb.clock.advance(1000);
    const path = '/v1/orders/' + id;
    const handoff = await api(sb, people.buyer1, 'GET', path + '/handoff-code');
    expect(handoff.status).toBe(200);
    expect((await api(sb, people.makerA, 'POST', path + '/handoffs/code', { code: handoff.body.code })).status).toBe(200);
    const completed = await event('order.completed', id);
    expect(await relay([completed, completed])).toEqual({ ...none, qualifications: 1, trustRefreshes: 1 });
    expect(await relay([confirmed, completed])).toEqual(none);
    await drain(sb);
    const counted = [{ seller_order_id: id, producer_event_id: completed, counts: true,
      reason: 'completed', retained_product_minor: 1800 }];
    expect(await current()).toEqual(counted);
    const added = await event('qualification.changed', id, 1);
    expect(await relay([added])).toEqual({ ...none, weekChanges: 1 });
    await drain(sb);
    const original = { maker_id: makerId, monday: localStart, ends_at: new Date(cutoff), qualifying_count: 1 };
    const provisional = { ...original, version: 1, state: 'provisional' };
    expect(await weeks()).toEqual([provisional]);

    const scope = { makerId, marketId: markets.pilot };
    const store = { maker_id: makerId, market_id: markets.pilot, policy_id: policy.policyId, recommended: false };
    const empty = { ...store, input_version: 1, verified_reviews: 0, star_sum: 0 };
    expect(await snapshots()).toMatchObject([empty]);
    const review = await api(sb, people.buyer1, 'POST', path + '/review', { stars: 4 });
    expect(review.status).toBe(201);
    const rated = await event('review.rating_changed', review.body.reviewId);
    expect(await relay([rated])).toEqual({ ...none, trustRefreshes: 1 });
    await drain(sb);
    const trust = await snapshots();
    expect(trust).toMatchObject([empty, { ...store, input_version: 2, verified_reviews: 1, star_sum: 4 }]);

    // The provisional close already queued exactly one local Monday job.
    sb.clock.set(cutoff);
    expect(await close()).toEqual({ queued: 0 });
    await drain(sb);
    const closed = { ...original, version: 2, state: 'closed' };
    expect(await weeks()).toEqual([provisional, closed]);
    sb.clock.advance(1000);
    const returned = await refund(id);
    expect(await current()).toEqual(counted);
    expect(await relay([returned])).toEqual({ ...none, qualifications: 1 });
    await drain(sb);
    expect(await current()).toEqual([{ seller_order_id: id, producer_event_id: returned, counts: false,
      reason: 'full_product_refund', retained_product_minor: 0 }]);
    const removed = await event('qualification.changed', id, 2);
    expect(await relay([removed, added])).toEqual({ ...none, weekChanges: 1 });
    await drain(sb);
    expect(await weeks()).toEqual([provisional, closed, { ...closed, version: 3, qualifying_count: 0 }]);
    expect(await rows(`SELECT w.version,m.seller_order_id FROM week_members m
      JOIN maker_weeks w ON w.id=m.week_id ORDER BY w.version`))
      .toEqual([{ version: 1, seller_order_id: id }, { version: 2, seller_order_id: id }]);
    expect(await rows(`SELECT payload->>'delta' AS delta FROM outbox WHERE event_type='qualification.changed'
      ORDER BY aggregate_version`)).toEqual([{ delta: '1' }, { delta: '-1' }]);
    expect(await rows(`SELECT w.version FROM outbox e JOIN maker_weeks w ON w.id=e.aggregate_id
      WHERE e.event_type='tier.week_closed' ORDER BY w.version`)).toEqual([{ version: 2 }, { version: 3 }]);
    expect(await snapshots()).toEqual(trust);
    expect(await withTx(sb.deps.pool, tx => makerTrust(tx, scope, sb.clock.now())))
      .toMatchObject({ recommended: false, verifiedReviews: 1, ratingSum: 4 });

    const saved = await receipts();
    expect(saved.history).toHaveLength(3);
    expect(saved.refunds).toHaveLength(1);
    expect(saved.ledger.length).toBeGreaterThan(0);
    const expected = ['tier.change:' + added, 'tier.change:' + removed, 'tier.close:' + makerId + ':' + localStart,
      ...[confirmed, completed, returned].map(source => 'tier.qualify:' + source)];
    expect(saved.jobs.filter(j => j.kind.startsWith('tier.')).map(j => j.operation_key)).toEqual(expected.sort());
    expect(saved.jobs.filter(j => j.kind.startsWith('trust.')).map(j => j.kind)).toEqual(['trust.refresh', 'trust.refresh']);
    expect(saved.jobs.every(j => j.status === 'done' && j.attempts === 1)).toBe(true);
    const ids = [confirmed, completed, added, rated, returned, removed];
    for (const replay of [ids, [...ids].reverse()]) {
      expect(await relay(replay)).toEqual(none);
      expect(await close()).toEqual({ queued: 0 });
      expect(await drain(sb)).toBe(0);
      expect(await receipts()).toEqual(saved);
    }
  });
});
