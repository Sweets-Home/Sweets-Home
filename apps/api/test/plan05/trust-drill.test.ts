import { randomUUID } from 'node:crypto';
import { basketDigest } from '@sah/domain';
import { afterEach, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { calculateWeek } from '../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../src/modules/ledger/tiers/events';
import { recordOutcome } from '../../src/modules/operations/trust/outcomes';
import { queueTrustEvent, trustHandlers } from '../../src/modules/operations/trust/refresh';
import { score } from '../../src/modules/operations/trust/score';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { drainJobs } from '../../src/platform/jobs';
import { accept, api, createSandbox, drain, releaseToMaker, setupPayment, type ApiResponse, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as catalog, PRIVATE_PICKUP_MARKER, SANDBOX_IDS, seedTierPolicies } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot: marketId } } = SANDBOX_IDS;
const makerId = catalog.makers.a;
const hour = 3_600_000;
const day = 24 * hour;
const scope = { makerId, marketId };
let sb: Sandbox;
let pilot: Sandbox;
afterEach(async () => { await pilot?.app.close(); await sb?.app.close(); });

async function body(result: Promise<ApiResponse>, status = 200) {
  const response = await result;
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body;
}

// The schedule comes from the buyer's accepted offer. Only policy and entitlement
// configuration are fixtures. Checkout, payment, admission and handoff use the API.
async function pickup() {
  const now = sb.clock.now();
  const db = sb.deps.pool;
  await withTx(db, seedTierPolicies);
  await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
    VALUES('fixture',gen_random_uuid(),'trust-drill',1,$1,'basic',$2,$2)`, [makerId, now]);
  await db.query(`INSERT INTO preorder_policies(market_id,version,effective_at,manual_response_minutes,reply_close_margin_minutes,
    payment_cutoff,max_unpaid_total,max_unpaid_per_maker,author_id,reason,created_at)
    VALUES($1,1,$2,120,10,'latest_preparation_start',3,1,$3,'sandbox fixture',$2)`, [marketId, now, p.founderA]);
  await setupPayment(sb, p.buyer1);
  await body(api(sb, p.makerA, 'PUT', '/v1/maker/calendar', { zone: 'America/New_York', expectedVersion: 0,
    weeklyHours: { tue: [{ start: '09:00', end: '13:00', limitUnits: 6 }] }, leadMinutes: 120, cutoffRule: {} }));
  const listing = '/v1/listings/' + catalog.listings.brownies;
  const revised = await body(api(sb, p.makerA, 'PUT', listing, { title: 'Brownie tray for pickup' }));
  const option = { optionKey: 'tray', label: 'Tray', priceMinor: 2000, workUnits: 1, methods: ['pickup'],
    orderTypes: ['preorder'], ingredients: ['flour', 'cocoa'], allergensDeclared: ['wheat'],
    crossContact: ['sesame'], allergenInfoComplete: true, enabled: true };
  await body(api(sb, p.makerA, 'PUT', listing + '/options', { expectedVersion: revised.version, options: [option] }));
  await body(api(sb, p.makerA, 'POST', listing + '/publish', {}));
  const { rows: [version] } = await db.query(`SELECT v.id FROM listing_versions v JOIN listings l
    ON l.id=v.listing_id AND l.published_version=v.version WHERE l.id=$1`, [catalog.listings.brownies]);
  const { slots } = await body(api(sb, p.buyer1, 'GET', listing + '/slots?date=2026-12-08'));
  const seller = { makerId, kind: 'preorder', slotId: slots[0].id,
    lines: [{ listingVersionId: version.id, quantity: 1, optionKey: option.optionKey }] };
  const { offers } = await body(api(sb, p.buyer1, 'POST', '/v1/checkout/preview', { marketId, sellers: [seller] }));
  expect(offers).toMatchObject([{ totalMinor: 2120, slotId: seller.slotId }]);
  const checkout = await body(api(sb, p.buyer1, 'POST', '/v1/checkouts', { marketId, clientIntentId: randomUUID(),
    basketDigest: basketDigest(offers), offers: [{ offerId: offers[0].offerId, digest: offers[0].digest }] }), 201);
  const id: string = checkout.orders[0].sellerOrderId;
  await withTx(db, tx => enableSandboxCommission(tx, sb.deps, id));
  await releaseToMaker(sb);
  expect((await accept(sb, p.makerA, id)).status).toBe(202);
  await drain(sb);
  sb.clock.set('2026-12-08T15:00:00.000Z');
  const { code } = await body(api(sb, p.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code'));
  expect(await body(api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })))
    .toMatchObject({ status: 'completed', method: 'code', alreadyCompleted: false });
  return id;
}

// The only adjudicator input is a versioned synthetic finding. recordOutcome
// checks the actual order, its original receiving window and the matching handoff.
async function adjudicate(id: string, evidence: string) {
  const receipt = await withTx(sb.deps.pool, tx => recordOutcome(tx, sb.clock, {
    schemaVersion: 1, eventId: randomUUID(), sellerOrderId: id, version: 1, decidedAt: sb.clock.now().toISOString(),
    evidenceRefs: [evidence], responsibility: 'none',
    finding: { kind: 'delivered', provenMissing: 0, meaningful: true, materialDelay: false, replacement: 'none' },
  }));
  expect(receipt).toEqual({ version: 1, outcome: 'complete', eligible: true, pointUnits: 10000, replayed: false });
}

// Synthetic previous-week history supplies the other 19 orders. Real decisions
// and ten real review submissions put this store just inside D5 once pickup succeeds.
async function history() {
  const db = sb.deps.pool;
  const measured = new Date('2026-12-06T15:00:00.000Z');
  const { rows } = await db.query<{ id: string }>(`WITH sessions AS (
    INSERT INTO checkout_sessions(customer_id,market_id,client_intent_id,body_digest,payment_method_ref,
      basket_digest,basket_contents_digest,status,created_at)
    SELECT $1,$2,gen_random_uuid(),'fixture','fake',repeat('a',64),repeat('b',64),'complete',$4::timestamptz-interval '2 hours'
    FROM generate_series(1,19) RETURNING *
  ), orders AS (
    INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,net_product_minor,
      service_fee_minor,total_minor,service_fee_bps,commission_bps,commission_minor,maker_payable_minor,
      pricing_policy_version,terms,buffer_ends_at,created_at,confirmed_at,completed_at,terminal_at)
    SELECT gen_random_uuid(),id,market_id,$3,customer_id,'completed','succeeded','USD',100,6,106,600,1600,16,84,
      'fixture','{}',created_at,created_at,created_at,$4,$4 FROM sessions RETURNING *
  ), windows AS (
    INSERT INTO order_schedule_terms(seller_order_id,maker_id,market_id,policy_version,receiving_starts_at,
      receiving_ends_at,snapshot,created_at)
    SELECT id,maker_id,market_id,'fixture',completed_at-interval '1 hour',completed_at+interval '1 hour','{}',created_at FROM orders
  ) INSERT INTO handoffs(seller_order_id,method,actor_id,completed_at)
    SELECT id,'code',$5,completed_at FROM orders RETURNING seller_order_id AS id`,
  [p.buyer2, marketId, makerId, measured, p.makerA]);
  for (const { id } of rows) await adjudicate(id, randomUUID());
  for (const { id } of rows.slice(0, 10)) {
    await body(api(sb, p.buyer2, 'POST', '/v1/orders/' + id + '/review', { stars: 5 }), 201);
  }
  return rows[10].id;
}

async function event(type: string, id: string, version?: number) {
  const { rows } = await sb.deps.pool.query(`SELECT id FROM outbox WHERE event_type=$1 AND aggregate_id=$2
    AND ($3::int IS NULL OR aggregate_version=$3)`, [type, id, version ?? null]);
  expect(rows).toHaveLength(1);
  return rows[0].id as string;
}

async function refresh(eventId: string) {
  const enqueue = () => withTx(sb.deps.pool, tx => queueTrustEvent(tx, eventId, sb.clock.now()));
  expect(await enqueue()).toBe(true);
  await drainJobs(sb.deps, { ...jobHandlers, ...trustHandlers });
  expect(await enqueue()).toBe(false);
}

async function stableFacts(orderId: string) {
  const db = sb.deps.pool;
  const result = await score(db, scope, sb.clock.now());
  expect(result).toMatchObject({ eligible: 20, pointUnits: 200000, successBps: 10000 });
  expect(result.effective.filter(r => r.sellerOrderId === orderId)).toMatchObject([
    { version: 1, outcome: 'complete', pointUnits: 10000, eligible: true, clockBasis: 'original' },
  ]);
  const week = await withTx(db, tx => calculateWeek(tx, { makerId, localStart: '2026-12-07' }, sb.clock));
  expect(week).toMatchObject({ state: 'closed', count: 1, marketplace: 1, acquired: 0 });
  const statement = await body(api(sb, p.makerA, 'GET', '/v1/maker/statement'));
  expect(statement).toMatchObject({ currency: 'USD', lines: [{ sellerOrderId: orderId, commissionMinor: 320,
    productNetMinor: 2000, makerPayableMinor: 1680, payableStatus: 'earned' }], adjustments: [],
    totals: { earnedMinor: 1680, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 1680 } });
  const { rows: [facts] } = await db.query(`SELECT
    (SELECT jsonb_agg(j ORDER BY id) FROM journals j) AS journals,
    (SELECT jsonb_agg(p ORDER BY id) FROM postings p) AS postings,
    (SELECT jsonb_agg(p ORDER BY id) FROM payables p) AS payables,
    (SELECT jsonb_agg(c ORDER BY id) FROM commission_snapshots c) AS snapshots,
    (SELECT jsonb_agg(q ORDER BY event_id) FROM qualification_current q) AS qualified,
    (SELECT jsonb_agg(w ORDER BY seller_order_id) FROM week_members w) AS members,
    (SELECT count(*) FROM refunds) AS refunds, (SELECT count(*) FROM refund_reservations) AS reservations`);
  expect(facts).toMatchObject({ snapshots: [{ seller_order_id: orderId, commission_minor: 320 }],
    qualified: [{ seller_order_id: orderId, counts: true }], members: [{ seller_order_id: orderId, week_id: week.id }],
    refunds: 0, reservations: 0 });
  expect(facts.journals).toContainEqual(expect.objectContaining({ kind: 'capture', seller_order_id: orderId }));
  return { facts, week, statement, decisions: result.effective };
}

it('E4 keeps an on-time preorder earned and qualified while only its verified taste rating changes discovery', async () => {
  ({ sb } = await freshWorld());
  const db = sb.deps.pool;
  pilot = await createSandbox({ pool: db, clock: sb.clock, fake: sb.fake, config: { ...sb.deps.config, APP_ENV: 'sandbox' } });
  await db.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
    window_days,valid_from,author_id,reason,created_at) VALUES(1,20,10,9500,48,90,$1,$2,'drill policy',$1)`,
  [sb.clock.now(), p.founderA]);
  const expiredOrder = await history();
  const orderId = await pickup();
  const completion = await event('order.completed', orderId);
  await withTx(db, tx => projectQualification(tx, sb.clock, completion));
  await adjudicate(orderId, completion);
  const { rows: [decision] } = await db.query(`SELECT window_starts_at,window_ends_at,measured_at
    FROM fulfillment_decisions WHERE seller_order_id=$1`, [orderId]);
  expect(decision).toEqual({ window_starts_at: new Date('2026-12-08T14:00Z'),
    window_ends_at: new Date('2026-12-08T18:00Z'), measured_at: sb.clock.now() });
  sb.clock.advance(13 * day);
  const before = await stableFacts(orderId);
  const unchanged = async () => expect(await stableFacts(orderId)).toEqual(before);
  const path = '/v1/orders/' + orderId + '/review';
  const trust = '/v1/makers/' + makerId + '/trust';
  const reviews = '/v1/makers/' + makerId + '/reviews';
  const discovery = '/v1/discovery?marketId=' + marketId + '&q=maamoul';
  const listing = async (actor: string | null = null) => {
    const result = await body(api(sb, actor, 'GET', discovery));
    expect(result.listings).toMatchObject([{ listingId: catalog.listings.maamoul }]);
    return result.listings[0];
  };
  const cold = await listing();
  expect(cold).not.toHaveProperty('recommended');
  const opinion = { stars: 1, taste: 'Too sweet for me' };
  const edited = { stars: 1, taste: 'The icing was too sweet' };
  const note = 'Check a reported privacy concern';
  const published = async (recommended: boolean) => {
    const count = recommended ? 10 : 11;
    const ratingSum = recommended ? 50 : 51;
    const mine = await body(api(sb, p.makerA, 'GET', '/v1/maker/trust'));
    expect(mine).toMatchObject({ eligibleOrders: 20, pointUnits: 200000, successBps: 10000, recommended,
      verifiedReviews: count, ratingSum, reasons: recommended ? [] : ['low_rating'] });
    const summary = await body(api(sb, null, 'GET', trust));
    expect(summary).toEqual({ recommended, verifiedReviewCount: count });
    const visible = await listing();
    expect(visible).toEqual(recommended ? { ...cold, recommended: true, verifiedReviewCount: 10 } : cold);
    expect(await listing(p.support)).toEqual(visible);
    const list = await body(api(sb, null, 'GET', reviews));
    expect(list).toMatchObject({ count, starSum: ratingSum });
    for (const hidden of [p.buyer1, p.buyer2, p.makerA, orderId, completion, PRIVATE_PICKUP_MARKER, note, 'drill policy']) {
      expect(JSON.stringify([summary, visible, list])).not.toContain(hidden);
    }
    await unchanged();
    return list.reviews;
  };

  await refresh(await event('fulfillment.score_changed', orderId, 1));
  await published(true);
  const submit = () => api(sb, p.buyer1, 'POST', path, opinion, { idempotencyKey: 'taste-one-star' });
  const { reviewId } = await body(submit(), 201);
  expect((await submit()).headers['idempotent-replayed']).toBe('true');
  expect((await api(sb, p.buyer1, 'POST', path, { stars: 5 })).status).toBe(409);
  expect((await api(sb, p.buyer2, 'POST', path, { stars: 5 })).status).toBe(404);
  // A separate, previously unreviewed purchase reached day 15 on the same clock.
  expect(await body(api(sb, p.buyer2, 'POST', '/v1/orders/' + expiredOrder + '/review', { stars: 2 }), 409))
    .toMatchObject({ error: { code: 'review_submission_closed' } });
  expect(await listing()).toEqual(cold);
  expect(await body(api(sb, null, 'GET', trust))).toEqual({ recommended: false, verifiedReviewCount: null });
  await refresh(await event('review.rating_changed', reviewId, 1));
  expect((await published(false))[0]).toMatchObject({ reviewId, ...opinion, verified: true, version: 1 });

  sb.clock.advance(47 * hour);
  await body(api(sb, p.buyer1, 'PUT', path, { ...edited, expectedVersion: 1 }));
  await refresh(await event('review.rating_changed', reviewId, 2));
  expect((await published(false))[0]).toMatchObject({ reviewId, ...edited, version: 2 });
  sb.clock.advance(2 * hour);
  expect(await body(api(sb, p.buyer1, 'PUT', path, { expectedVersion: 2, stars: 5 }), 409))
    .toMatchObject({ error: { code: 'review_edit_closed' } });
  const reported = sb.clock.now();
  const report = await body(api(sb, p.makerA, 'POST', '/v1/reviews/' + reviewId + '/report',
    { expectedVersion: 2, reasonCode: 'privacy' }), 201);
  expect(report.dueAt).toBe(new Date(+reported + 48 * hour).toISOString());
  expect((await published(false))[0]).toMatchObject({ reviewId, ...edited });
  sb.clock.advance(3 * hour);
  const ops = '/v1/ops/reviews/' + reviewId;
  await body(api(pilot, p.founderA, 'POST', ops + '/moderate',
    { expectedVersion: 2, action: 'hide', reasonCode: 'privacy', note }));
  await refresh(await event('review.rating_changed', reviewId, 3));
  const hidden = await published(true);
  expect(JSON.stringify(hidden)).not.toContain(edited.taste);
  expect(JSON.stringify(hidden)).not.toContain(reviewId);
  expect((await api(pilot, p.support, 'GET', ops + '/history')).status).toBe(404);
  sb.clock.advance(hour);
  await body(api(pilot, p.founderA, 'POST', ops + '/moderate',
    { expectedVersion: 3, action: 'reinstate', reasonCode: 'cleared' }));
  expect(await listing()).toEqual(cold);
  await refresh(await event('review.rating_changed', reviewId, 4));
  expect((await published(false))[0]).toMatchObject({ reviewId, ...edited, version: 4 });
  const detail = await body(api(pilot, p.founderA, 'GET', ops + '/history'));
  expect(detail.versions).toMatchObject([
    { version: 1, ...opinion }, { version: 2, ...edited }, { version: 3, state: 'hidden' },
    { version: 4, ...edited, state: 'published' },
  ]);
  expect(detail.events).toMatchObject([
    { action: 'report', at: reported.toISOString(), turnaroundMs: 3 * hour, overdue: false },
    { action: 'hide', actorId: p.founderA, note }, { action: 'reinstate', reasonCode: 'cleared' },
  ]);
  expect((await db.query('SELECT id FROM verified_reviews WHERE seller_order_id=$1', [orderId])).rows).toEqual([{ id: reviewId }]);
  expect(sb.fake.calls.createCharge).toHaveLength(1);
  expect(sb.fake.calls.createRefund).toHaveLength(0);
}, 90_000);
