import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { moderateReview, moderationAuthority } from '../../src/modules/operations/reviews/moderation';
import { meetsThresholds, pilotThresholds } from '../../src/modules/operations/trust/badge';
import { queueTrustEvent, queueTrustRefresh, scheduleTrustSweep, trustHandlers } from '../../src/modules/operations/trust/refresh';
import { drainJobs, runDueJobs } from '../../src/platform/jobs';
import { api, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets } = SANDBOX_IDS;
const { a, b } = CATALOG_IDS.makers;
const scope = (makerId: string = a) => ({ makerId, marketId: markets.pilot });
const day = 86_400_000;
const at = (delta = 0) => new Date(Date.parse('2026-12-07T15:00:00Z') + delta);
const handlers = { ...jobHandlers, ...trustHandlers };
const passing = { eligibleOrders: 20, pointUnits: 190000, verifiedReviews: 10, ratingSum: 48 };
const noBadge = { recommended: false, verifiedReviewCount: null };

it('uses exact products before display rounding, including a one-unit miss and 4.79 stars', () => {
  expect(pilotThresholds).toEqual({ minOrders: 20, minReviews: 10, minSuccessBps: 9500, minRatingTenths: 48, windowDays: 90 });
  expect(meetsThresholds(passing, pilotThresholds)).toEqual([]);
  for (const [change, reason] of [
    [{ eligibleOrders: 19, pointUnits: 190000 }, 'insufficient_orders'],
    [{ verifiedReviews: 9, ratingSum: 45 }, 'insufficient_reviews'],
    [{ ratingSum: 47 }, 'low_rating'],
    [{ verifiedReviews: 100, ratingSum: 479 }, 'low_rating'],
    [{ pointUnits: 189999 }, 'low_success'],
  ] as const) expect(meetsThresholds({ ...passing, ...change }, pilotThresholds)).toEqual([reason]);
});

describe('P05-15 Recommended projections', () => {
  let sb: Sandbox;
  let db: Pool;
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: at().toISOString() }));
    db = sb.deps.pool;
  });
  afterEach(async () => { await sb?.app.close(); });
  const mine = (actor: string | null = p.makerA) => api(sb, actor, 'GET', '/v1/maker/trust');
  const visible = (maker: string = a) => api(sb, null, 'GET', '/v1/makers/' + maker + '/trust');
  const queue = (maker: string = a) => withTx(db, tx => queueTrustRefresh(tx, scope(maker), sb.clock.now()));
  const drain = () => drainJobs(sb.deps, handlers);
  const snapshots = async () => (await db.query('SELECT * FROM trust_snapshots WHERE maker_id=$1 ORDER BY input_version', [a])).rows;

  async function policy(version = 1, when = at(-day)) {
    await db.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
      window_days,valid_from,author_id,reason,created_at) VALUES($1,20,10,$2,48,90,$3,$4,'synthetic rule',$5)`,
    [version, version === 1 ? 9500 : 9501, when, p.founderA, at(-day)]);
  }

  // Distinct synthetic orders. Published reviews use a separate cohort from the decisions.
  async function cohort(makerId: string = a, orders = 20, wins = 19, stars = [5,5,5,5,5,5,5,5,4,4], measured = at()) {
    const { rows } = await db.query(`WITH sessions AS (
      INSERT INTO checkout_sessions(customer_id,market_id,client_intent_id,body_digest,payment_method_ref,
        basket_digest,basket_contents_digest,status,created_at)
      SELECT $1,$2,gen_random_uuid(),'fixture','fake',repeat('a',64),repeat('b',64),'complete',$4
      FROM generate_series(1,$5::int) RETURNING *
    ) INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,
      net_product_minor,service_fee_minor,total_minor,service_fee_bps,commission_bps,commission_minor,maker_payable_minor,
      pricing_policy_version,terms,buffer_ends_at,created_at,confirmed_at,completed_at,terminal_at)
      SELECT gen_random_uuid(),id,market_id,$3,customer_id,'completed','succeeded','USD',
        100,6,106,600,1600,16,84,'fixture','{}',$4,$4,$4,$4,$4 FROM sessions RETURNING id`,
    [p.buyer1, markets.pilot, makerId, measured, orders + stars.length]);
    const ids = rows.map(row => row.id);
    await db.query(`INSERT INTO fulfillment_decisions(seller_order_id,version,maker_id,market_id,currency,producer,
      producer_event_id,clock_basis,responsibility,outcome,eligible,point_units,rule_version,measured_at,decided_at,recorded_at)
      SELECT id,1,$2,$3,'USD','fixture',gen_random_uuid()::text,'original',
      CASE WHEN n<=$4 THEN 'none' ELSE 'maker' END,CASE WHEN n<=$4 THEN 'complete' ELSE 'maker_failure' END,
      true,CASE WHEN n<=$4 THEN 10000 ELSE 0 END,'D5',$5,$5,$5
      FROM unnest($1::uuid[]) WITH ORDINALITY AS f(id,n)`, [ids.slice(0, orders), makerId, markets.pilot, wins, measured]);
    await db.query(`WITH ratings AS (
      INSERT INTO verified_reviews(seller_order_id,customer_id,maker_id,market_id,version,stars,taste,state,submitted_at,updated_at)
      SELECT id,$2,$3,$4,1,stars,'private fixture','published',$5,$5
      FROM unnest($1::uuid[],$6::smallint[]) AS f(id,stars) RETURNING *
    ) INSERT INTO review_versions(review_id,version,stars,taste,state,actor_id,at)
      SELECT id,version,stars,taste,state,customer_id,submitted_at FROM ratings`,
    [ids.slice(orders), p.buyer1, makerId, markets.pilot, measured, stars]);
    return ids;
  }

  async function trigger(type: string, aggregate: string, id: string, version: number) {
    const { rows: [event] } = await db.query(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,
      market_id,payload,occurred_at) VALUES($1,$2,$3,$4,$5,'{}',$6) RETURNING id`,
    [type, aggregate, id, version, markets.pilot, sb.clock.now()]);
    return withTx(db, tx => queueTrustEvent(tx, event.id, sb.clock.now()));
  }

  it('keeps the projection cold until refreshed and returns identical exact thresholds for Basic and Premium', async () => {
    expect((await visible()).body).toEqual(noBadge);
    expect((await mine()).body).toMatchObject({ recommended: false, reasons: ['policy_unavailable'] });
    expect((await mine(null)).status).toBe(401);
    for (const person of [p.founderA, p.buyer1]) expect((await mine(person)).status).toBe(403);
    expect((await api(sb, p.makerB, 'GET', '/v1/maker/trust?makerId=' + a)).status).toBe(422);
    expect((await visible(randomUUID())).status).toBe(404);
    expect((await visible('invalid')).status).toBe(422);
    await policy();
    for (const maker of [a, b]) {
      await db.query(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,plan,effective_from,recorded_at)
        VALUES('fixture',$1,'fixture',1,$2,$3,$4,$4)`, [randomUUID(), maker, maker === a ? 'basic' : 'premium', at(-day)]);
      await cohort(maker);
      expect(await queue(maker)).toBe(true);
      expect(await queue(maker)).toBe(false);
      expect((await visible(maker)).body).toEqual(noBadge);
    }
    await drain();
    for (const [maker, person] of [[a, p.makerA], [b, p.makerB]]) {
      const read = await mine(person);
      expect(read.body).toMatchObject({ ...passing, successBps: 9500, recommended: true, reasons: [],
        windowStartsAt: at(-90 * day).toISOString(), asOf: at().toISOString(), nextExpiryAt: at(90 * day).toISOString() });
      const summary = await visible(maker);
      expect(summary.headers['cache-control']).toBe('no-store');
      expect(summary.body).toEqual({ recommended: true, verifiedReviewCount: 10 });
    }
    expect(await queue()).toBe(false);
    expect(await snapshots()).toHaveLength(1);
  });

  it('distinguishes empty from measured zero, short samples, low ratings and policy changes', async () => {
    await policy();
    await queue();
    await drain();
    expect((await mine()).body).toMatchObject({ successBps: null, eligibleOrders: 0, verifiedReviews: 0,
      reasons: ['insufficient_orders', 'insufficient_reviews'] });
    await cohort(a, 19, 19, Array(9).fill(5));
    await cohort(b, 20, 0, [5,5,5,5,5,5,5,4,4,4]);
    await queue();
    await queue(b);
    await drain();
    expect((await mine()).body).toMatchObject({ eligibleOrders: 19, verifiedReviews: 9, reasons: ['insufficient_orders','insufficient_reviews'] });
    expect((await mine(p.makerB)).body).toMatchObject({ eligibleOrders: 20, successBps: 0, ratingSum: 47, reasons: ['low_success','low_rating'] });
    await cohort(a, 1, 0, [3]);
    await queue();
    await drain();
    expect((await visible()).body.recommended).toBe(true);
    await policy(2, at(1));
    sb.clock.advance(1);
    expect((await visible()).body).toEqual(noBadge);
    await queue();
    await drain();
    expect((await mine()).body).toMatchObject({ ...passing, reasons: ['low_success'], recommended: false });
  });

  it('invalidates an approved snapshot on same-clock appeals and moderation and discards an obsolete job', async () => {
    await policy();
    const orders = await cohort();
    await trigger('order.completed','seller_order',orders[0],1);
    await drain();
    expect((await visible()).body.recommended).toBe(true);
    await db.query(`INSERT INTO fulfillment_decisions(seller_order_id,version,maker_id,market_id,currency,producer,
      producer_event_id,clock_basis,responsibility,outcome,eligible,point_units,rule_version,measured_at,decided_at,recorded_at)
      SELECT seller_order_id,2,maker_id,market_id,currency,producer,gen_random_uuid()::text,clock_basis,'maker',
        'one_missing_item',true,7500,rule_version,measured_at,decided_at,recorded_at
      FROM fulfillment_decisions WHERE seller_order_id=$1`, [orders[0]]);
    expect((await visible()).body).toEqual(noBadge);
    expect(await trigger('fulfillment.score_changed','fulfillment',orders[0],2)).toBe(true);
    const { rows: [rating] } = await db.query('SELECT id FROM verified_reviews WHERE seller_order_id=$1', [orders[20]]);
    await withTx(db, tx => moderateReview(tx, rating.id, () => moderationAuthority(tx, rating.id, p.founderA, sb.clock, false),
      { action: 'hide', reasonCode: 'privacy', expectedVersion: 1 }));
    const { rows: [changed] } = await db.query(`SELECT id FROM outbox WHERE event_type='review.rating_changed'
      AND aggregate_id=$1 AND aggregate_version=2`, [rating.id]);
    expect(await withTx(db, tx => queueTrustEvent(tx, changed.id, sb.clock.now()))).toBe(true);
    await drain();
    expect((await mine()).body).toMatchObject({ verifiedReviews: 9, ratingSum: 43, pointUnits: 187500,
      recommended: false, reasons: ['insufficient_reviews','low_success'] });
    expect(await snapshots()).toHaveLength(2);
    expect((await db.query("SELECT count(*) AS n FROM jobs WHERE kind='trust.refresh' AND status='done'")).rows[0].n).toBe(3);
    expect((await db.query("SELECT count(*) AS n FROM audit_events WHERE action='trust.refreshed'")).rows[0].n).toBe(2);
  });

  it('checks the current store, market, suspension and read identity before disclosing either projection', async () => {
    await policy();
    await cohort();
    await queue();
    await drain();
    expect((await visible()).body.recommended).toBe(true);
    await db.query("UPDATE makers SET status='draft',version=version+1 WHERE id=$1", [a]);
    expect((await visible()).status).toBe(404);
    expect((await mine()).body).toMatchObject({ recommended: false, reasons: expect.arrayContaining(['inactive_store']) });
    await queue();
    await drain();
    await db.query("UPDATE makers SET status='active',version=version+1 WHERE id=$1", [a]);
    expect((await visible()).body).toEqual(noBadge);
    await queue();
    await drain();
    const { rows: [restriction] } = await db.query(`WITH request AS (
      INSERT INTO governance_requests(subject_key,proposed_by,grant_id,market_id,subject_person_id,terms,proposed_at)
      SELECT $1,$2,id,$3,$4,'{"action":"suspend","reason":"private evidence"}',$5 FROM role_grants
      WHERE person_id=$2 AND role='OWN' RETURNING id
    ) INSERT INTO governance_events(request_id,phase,kind,terms_hash,payload,occurred_at)
      SELECT id,'initial','execution',repeat('a',64),'{"status":"suspended"}',$5 FROM request RETURNING request_id`,
    ['suspend:' + a, p.founderA, markets.pilot, p.makerA, at()]);
    // Fail closed even during a disagreement between the governance record and store row.
    expect((await visible()).status).toBe(404);
    await db.query("UPDATE makers SET status='restricted',suspension_request_id=$2,version=version+1 WHERE id=$1",
      [a, restriction.request_id]);
    await queue();
    await drain();
    expect((await snapshots()).at(-1)).toMatchObject({ restricted: true, recommended: false, restriction_ref: restriction.request_id });
    const result = await mine();
    expect(result.body).toMatchObject({ recommended: false, reasons: ['restricted'] });
    expect(JSON.stringify(result.body)).not.toContain(restriction.request_id);
    expect(JSON.stringify(result.body)).not.toContain('private');
    expect((await mine(p.makerB)).body).toMatchObject({ recommended: false, reasons: ['refresh_pending'] });
    await db.query("UPDATE markets SET browsing_enabled=false,version=version+1 WHERE id=$1", [markets.pilot]);
    expect((await visible(b)).status).toBe(404);
    expect((await db.query("SELECT count(*) AS n FROM jobs WHERE kind='trust.refresh'")).rows[0].n).toBe(4);
  });

  it('ages out ratings and decisions at their own open boundary and refreshes daily without events', async () => {
    await policy();
    await cohort(a, 20, 19, [], at(-88 * day));
    await cohort(a, 0, 0, [5,5,5,5,5,5,5,5,4,4], at(-89 * day));
    await withTx(db, tx => scheduleTrustSweep(tx, at(), at()));
    await drain();
    expect((await mine()).body).toMatchObject({ ...passing, recommended: true, nextExpiryAt: at(day).toISOString() });
    sb.clock.advance(day - 1);
    expect((await visible()).body.recommended).toBe(true);
    sb.clock.advance(1);
    expect((await visible()).body).toEqual(noBadge);
    await drain();
    expect((await mine()).body).toMatchObject({ verifiedReviews: 0, eligibleOrders: 20, reasons: ['insufficient_reviews'],
      nextExpiryAt: at(2 * day).toISOString() });
    sb.clock.advance(day);
    await drain();
    expect((await mine()).body).toMatchObject({ eligibleOrders: 0, successBps: null });
    sb.clock.advance(day);
    await drain();
    expect(await snapshots()).toHaveLength(4);
  });

  it('does not turn a settled refund or open dispute into a scoring or tier decision', async () => {
    await policy();
    const orders = await cohort();
    await queue();
    await drain();
    await db.query(`WITH payment AS (
      INSERT INTO payment_attempts(seller_order_id,attempt_no,operation_key,provider,provider_account,environment,
        customer_ref,payment_method_ref,amount_minor,currency,status,created_at,updated_at)
      VALUES($1,1,'fixture','fake','fake','test','fixture','fake',106,'USD','succeeded',$2,$2) RETURNING id
    ), reservation AS (
      INSERT INTO refund_reservations(remedy_key,seller_order_id,payment_attempt_id,amount_minor,currency,reason,created_at,settled_at)
      SELECT 'fixture',$1,id,106,'USD','synthetic refund',$2,$2 FROM payment RETURNING id
    ) INSERT INTO refunds(id,reservation_id,attempt_no,operation_key,provider,provider_account,environment,status,created_at,updated_at,settled_at)
      SELECT gen_random_uuid(),id,1,'fixture','fake','fake','test','settled',$2,$2,$2 FROM reservation`, [orders[0], at()]);
    await db.query(`INSERT INTO support_cases(seller_order_id,issue,line_ids,policy_version,opened_at,handoff_at,support_due_at)
      VALUES($1,'taste',ARRAY[gen_random_uuid()],'fixture',$2,$2,$3)`, [orders[1], at(), at(day)]);
    expect((await visible()).body.recommended).toBe(true);
    sb.clock.advance(day);
    await queue();
    await drain();
    expect((await mine()).body).toMatchObject({ ...passing, recommended: true });
    expect((await db.query('SELECT count(*) AS n FROM journals')).rows[0].n).toBe(0);
    expect((await db.query('SELECT count(*) AS n FROM week_members')).rows[0].n).toBe(0);
  });

  it('keeps the daily schedule after a midday refresh and wakes early for a between-sweep expiry', async () => {
    await policy();
    await cohort(a, 20, 19, [], at(-88.5 * day));
    await withTx(db, tx => scheduleTrustSweep(tx, at(), at()));
    await drain();
    sb.clock.advance(day / 2);
    await cohort(a, 0, 0, [5,5,5,5,5,5,5,5,4,4], sb.clock.now());
    await queue();
    await drain();
    expect((await visible()).body.recommended).toBe(true);
    sb.clock.advance(day / 2);
    await drain();
    expect((await mine()).body.asOf).toBe(at(day).toISOString());
    sb.clock.advance(day / 2);
    expect((await visible()).body).toEqual(noBadge);
    await drain();
    expect((await mine()).body).toMatchObject({ eligibleOrders: 0, verifiedReviews: 10, reasons: ['insufficient_orders'] });
  });

  it('rechecks lease expiry after a real maker lock wait and permits only the replacement worker to publish', async () => {
    await policy();
    await cohort();
    await queue();
    const holder = await db.connect();
    const observer = await db.connect();
    let pending: Promise<number> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM makers WHERE id=$1 FOR UPDATE', [a]);
      pending = runDueJobs(sb.deps, handlers);
      const end = Date.now() + 5000;
      let blocked = false;
      while (!blocked && Date.now() < end) {
        blocked = (await observer.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%FROM makers%') blocked`)).rows[0].blocked;
        if (!blocked) await delay(10);
      }
      expect(blocked).toBe(true);
      sb.clock.advance(60_000);
      await holder.query('COMMIT');
      await pending;
      expect((await observer.query('SELECT count(*) AS n FROM trust_snapshots')).rows[0].n).toBe(0);
      await drain();
      expect((await observer.query('SELECT count(*) AS n FROM trust_snapshots')).rows[0].n).toBe(1);
      expect((await visible()).body.recommended).toBe(true);
    } finally {
      await holder.query('ROLLBACK');
      await pending;
      holder.release();
      observer.release();
    }
  });
});
