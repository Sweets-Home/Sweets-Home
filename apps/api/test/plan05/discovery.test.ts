import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { discover } from '../../src/modules/inventory/discovery';
import { holdSlotUnits } from '../../src/modules/inventory/slots';
import { queueTrustRefresh, trustHandlers } from '../../src/modules/operations/trust/refresh';
import { drainJobs } from '../../src/platform/jobs';
import { api, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot, london } } = SANDBOX_IDS;
const { makers: { a, b }, listings: { brownies, maamoul, ghorayeba } } = CATALOG_IDS;
const day = 86_400_000;
const badge = { recommended: true, verifiedReviewCount: 10 };
const ids = (rows: { listingId: string }[]) => rows.map(row => row.listingId);

describe('P05-16 public discovery', () => {
  let sb: Sandbox;
  let db: Pool;
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
  });
  afterEach(async () => { await sb?.app.close(); });
  const search = (filter = '', person: string | null = null) =>
    api(sb, person, 'GET', '/v1/discovery?marketId=' + pilot + filter);
  const listings = async (filter = '') => (await search(filter)).body.listings;

  // Use the actual D5 projector and its service audit, never a fabricated badge.
  async function recommend(makerId: string = b) {
    const now = sb.clock.now();
    await db.query(`INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
      window_days,valid_from,author_id,reason,created_at) VALUES(1,20,10,9500,48,90,$1,$2,'private policy note',$1)
      ON CONFLICT DO NOTHING`, [now, p.founderA]);
    const { rows } = await db.query(`WITH sessions AS (
      INSERT INTO checkout_sessions(customer_id,market_id,client_intent_id,body_digest,payment_method_ref,
        basket_digest,basket_contents_digest,status,created_at)
      SELECT $1,$2,gen_random_uuid(),'fixture','fake',repeat('a',64),repeat('b',64),'complete',$4
      FROM generate_series(1,20) RETURNING *
    ) INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,
      net_product_minor,service_fee_minor,total_minor,service_fee_bps,commission_bps,commission_minor,maker_payable_minor,
      pricing_policy_version,terms,buffer_ends_at,created_at,confirmed_at,completed_at,terminal_at)
      SELECT gen_random_uuid(),id,market_id,$3,customer_id,'completed','succeeded','USD',
        100,6,106,600,1600,16,84,'fixture','{}',$4,$4,$4,$4,$4 FROM sessions RETURNING id`,
    [p.buyer1, pilot, makerId, now]);
    const orders = rows.map(row => row.id);
    await db.query(`INSERT INTO fulfillment_decisions(seller_order_id,version,maker_id,market_id,currency,producer,
      producer_event_id,clock_basis,responsibility,outcome,eligible,point_units,rule_version,measured_at,decided_at,recorded_at)
      SELECT id,1,$2,$3,'USD','fixture',gen_random_uuid()::text,'original','none','complete',true,10000,'D5',$4,$4,$4
      FROM unnest($1::uuid[]) AS f(id)`, [orders, makerId, pilot, now]);
    await db.query(`WITH ratings AS (
      INSERT INTO verified_reviews(seller_order_id,customer_id,maker_id,market_id,version,stars,taste,state,submitted_at,updated_at)
      SELECT id,$2,$3,$4,1,5,'private review note','published',$5,$5 FROM unnest($1::uuid[]) AS f(id) RETURNING *
    ) INSERT INTO review_versions(review_id,version,stars,taste,state,actor_id,at)
      SELECT id,version,stars,taste,state,customer_id,submitted_at FROM ratings`,
    [orders.slice(0,10), p.buyer1, makerId, pilot, now]);
    await withTx(db, tx => queueTrustRefresh(tx, { makerId, marketId: pilot }, now));
    await drainJobs(sb.deps, trustHandlers);
    expect((await api(sb, null, 'GET', '/v1/makers/' + makerId + '/trust')).body).toEqual(badge);
    return orders[0];
  }

  it('exposes only the public signal and preserves literal relevance, market and identity boundaries', async () => {
    const cold = await search();
    expect(ids(cold.body.listings)).toEqual([brownies, maamoul, ghorayeba]);
    const order = await recommend();
    const response = await search();
    expect(ids(response.body.listings)).toEqual([ghorayeba, brownies, maamoul]);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.listings[0]).toEqual({ ...cold.body.listings[2], ...badge });
    expect((await search('', p.buyer1)).body).toEqual(response.body);
    expect((await search('', p.founderA)).body).toEqual(response.body);
    expect(ids(await listings('&q=MAAMOUL'))).toEqual([maamoul]);
    expect(await listings('&q=%25')).toEqual([]);
    expect((await api(sb, null, 'GET', '/v1/discovery?marketId=' + london)).body.listings).toEqual([]);
    const body = JSON.stringify(response.body);
    for (const hidden of [p.buyer1, p.makerB, order, PRIVATE_PICKUP_MARKER, 'private review note', 'private policy note',
      'evidence', 'reasons', 'source', 'inputVersion', 'personId']) expect(body).not.toContain(hidden);
    expect((await search('&customerId=' + p.buyer1)).status).toBe(422);
  });

  it('ranks before limiting, breaks equal title ties by ID and rechecks expiry between requests', async () => {
    await db.query(`WITH added AS (
      INSERT INTO listings(maker_id,market_id,status,current_version,published_version,created_at)
      SELECT $1,$2,'active',1,1,$3 FROM generate_series(1,110) RETURNING id
    ), versions AS (
      INSERT INTO listing_versions(listing_id,version,title,description,price_minor,currency,portion,
        allergens_declared,cross_contact,allergen_info_complete,storage,created_by,created_at)
      SELECT id,1,'AAA','Fixture',100,'USD','one','{}','{}',true,'cold',$4,$3 FROM added RETURNING listing_id
    ) INSERT INTO stock_items(listing_id,maker_id,on_hand,updated_at) SELECT listing_id,$1,1,$3 FROM versions`,
    [a, pilot, sb.clock.now(), p.makerA]);
    const firstPage = await listings();
    expect(firstPage).toHaveLength(100);
    expect(ids(firstPage)).not.toContain(ghorayeba);
    await recommend();
    const promoted = await listings();
    expect(promoted).toHaveLength(100);
    expect(ids(promoted)).toEqual([ghorayeba, ...ids(firstPage).slice(0, 99)]);
    expect(ids(promoted).slice(1)).toEqual(ids(promoted).slice(1).sort());
    expect(ids(await listings('&limit=2&offset=1'))).toEqual(ids(firstPage).slice(0, 2));
    sb.clock.advance(day - 1);
    expect((await listings('&limit=1'))[0]).toMatchObject(badge);
    sb.clock.advance(1);
    expect(await listings()).toEqual(firstPage);
  });

  it('keeps sold-out, inactive, restricted and paused results out of promotion', async () => {
    await recommend();
    await db.query('UPDATE stock_items SET held=on_hand WHERE listing_id=$1', [ghorayeba]);
    const soldOut = await listings();
    expect(ids(soldOut)).toEqual([brownies, maamoul, ghorayeba]);
    expect(soldOut[2].available).toBe(0);
    expect(soldOut[2]).not.toHaveProperty('recommended');
    await db.query('UPDATE stock_items SET held=0 WHERE listing_id=$1', [ghorayeba]);
    expect((await listings())[0]).toMatchObject(badge);
    await db.query("UPDATE markets SET state='paused',checkout_enabled=false WHERE id=$1", [pilot]);
    expect(ids(await listings())).toEqual([brownies, maamoul, ghorayeba]);
    await db.query("UPDATE markets SET state='active',checkout_enabled=true WHERE id=$1", [pilot]);
    for (const status of ['restricted','draft']) {
      await db.query('UPDATE makers SET status=$1 WHERE id=$2', [status, b]);
      expect(ids(await listings())).toEqual([brownies, maamoul]);
    }
  });

  it('offers only feasible ZIP deliveries and lists pickup alternatives separately without guessing circle coverage', async () => {
    await recommend();
    const filter = '&method=delivery&region=MD&postalCode=21236';
    await db.query(`INSERT INTO maker_delivery_settings(maker_id,enabled,listing_ids,postal_codes,fee_minor,eta_minutes)
      VALUES($1,true,ARRAY[$2::uuid],'{21236}',100,15),($3,true,ARRAY[$4::uuid],'{21128}',100,15)`,
    [a, maamoul, b, ghorayeba]);
    const pickup = (await search(filter)).body;
    expect(ids(pickup.listings)).toEqual([maamoul]);
    expect(ids(pickup.alternatives)).toContain(ghorayeba);
    expect(ids(await listings('&method=delivery&region=VA&postalCode=21236'))).toEqual([]);
    expect(ids(await listings('&method=delivery'))).toEqual([]);
    await db.query("UPDATE maker_delivery_settings SET postal_codes='{21236}' WHERE maker_id=$1", [b]);
    expect(ids(await listings(filter))).toEqual([ghorayeba, maamoul]);
    await db.query(`INSERT INTO delivery_zones(maker_id,market_id,revision,dispatch_latitude,dispatch_longitude,
      diameter,diameter_unit,boundary_policy,actor_id,created_at) VALUES($1,$2,1,39,-76,10,'mi','inclusive',$3,$4)`,
    [b, pilot, p.makerB, sb.clock.now()]);
    expect(ids(await listings(filter))).toEqual([maamoul]);
    expect(ids(await listings('&method=pickup&quantity=4'))).toEqual([maamoul]);
  });

  it('checks local dated hours, blackouts, shared work and the requested instant without creating slots', async () => {
    const order = await recommend();
    const date = '2026-12-08';
    const filter = '&date=' + date + '&time=10:30&method=pickup';
    for (const [maker, person] of [[a, p.makerA], [b, p.makerB]]) {
      await db.query(`INSERT INTO maker_calendars(maker_id,market_id,zone,weekly_hours,lead_minutes,actor_id,created_at,updated_at)
        VALUES($1,$2,'America/New_York','{"tue":[{"start":"10:00","end":"11:00","limitUnits":4}]}',0,$3,$4,$4)`,
      [maker, pilot, person, sb.clock.now()]);
    }
    await db.query(`INSERT INTO listing_options(listing_id,listing_version_id,maker_id,market_id,option_key,label,price_minor,
      currency,disclosure_version,allergens_declared,cross_contact,allergen_info_complete,enabled,methods,order_types,work_units,
      actor_id,created_at)
      SELECT l.id,v.id,l.maker_id,l.market_id,'box','box',1500,'USD',1,'{}','{}',true,true,'{pickup}','{preorder}',2,
        v.created_by,v.created_at FROM listings l JOIN listing_versions v ON v.listing_id=l.id WHERE l.id=ANY($1)`,
    [[maamoul, ghorayeba]]);
    expect(ids(await listings(filter))).toEqual([ghorayeba, maamoul]);
    expect((await listings(filter))[0].available).toBe(2);
    expect((await db.query('SELECT count(*) AS n FROM capacity_slots')).rows[0].n).toBe(0);
    expect(await listings('&date=' + date + '&time=11:00')).toEqual([]);
    await db.query('UPDATE maker_calendars SET blackout_dates=ARRAY[$1::date] WHERE maker_id=$2', [date, b]);
    expect(ids(await listings(filter))).toEqual([maamoul]);
    await db.query("UPDATE maker_calendars SET blackout_dates='{}' WHERE maker_id=$1", [b]);
    const { rows: [slot] } = await db.query(`INSERT INTO capacity_slots(maker_id,market_id,resource,starts_at,ends_at,limit_units,created_at,updated_at)
      VALUES($1,$2,'work','2026-12-08 15:00Z','2026-12-08 16:00Z',4,$3,$3) RETURNING id`, [b, pilot, sb.clock.now()]);
    await withTx(db, tx => holdSlotUnits(tx, { sellerOrderId: order, slotId: slot.id, units: 3, actorId: p.buyer1,
      expiresAt: null, now: sb.clock.now() }));
    expect(ids(await listings(filter))).toEqual([maamoul]);
    expect((await search('&time=10:30')).status).toBe(422);
    expect((await search('&date=2026-02-30')).status).toBe(422);
  });

  it('returns no matches for valid dates far outside the supported calendar horizon', async () => {
    for (const date of ['9999-12-31', '0001-01-01']) {
      const result = await search('&date=' + date);
      expect(result.status).toBe(200);
      expect(result.body.listings).toEqual([]);
    }
  });

  it('drops the signal immediately after a new source version and recovers normal browsing on trust failure', async () => {
    const cold = await listings();
    const order = await recommend();
    expect((await listings())[0]).toMatchObject(badge);
    await withTx(db, async tx => {
      await tx.query('CREATE TEMP TABLE trust_snapshots(unavailable boolean) ON COMMIT DROP');
      const fallback = await discover(tx, { marketId: pilot }, sb.clock.now());
      expect(fallback.listings).toEqual(cold);
      expect((await tx.query('SELECT 1')).rowCount).toBe(1);
    });
    await db.query(`INSERT INTO fulfillment_decisions(seller_order_id,version,maker_id,market_id,currency,producer,
      producer_event_id,clock_basis,responsibility,outcome,eligible,point_units,rule_version,measured_at,decided_at,recorded_at)
      SELECT seller_order_id,2,maker_id,market_id,currency,producer,gen_random_uuid()::text,'original','unresolved',
        'pending_review',false,NULL,rule_version,measured_at,decided_at,recorded_at
      FROM fulfillment_decisions WHERE seller_order_id=$1`, [order]);
    expect(await listings()).toEqual(cold);
  });
});
