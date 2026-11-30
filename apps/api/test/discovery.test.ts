import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Discovery, PublicListing } from '@sah/contracts';
import { withTx } from '../src/db/pool';
import { reserveStock } from '../src/modules/inventory/stock';
import { api, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, SANDBOX_IDS, STOCK_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const { people, markets } = SANDBOX_IDS;
const { listings, versions, makers } = CATALOG_IDS;
const discoveryPath = (marketId: string = markets.pilot) => `/v1/discovery?marketId=${marketId}`;
const listingPath = (listingId: string) => `/v1/listings/${listingId}`;

describe('guest discovery with owned PostgreSQL', () => {
  let sb: Sandbox;

  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });

  it('lists available products before held stock and exposes only the public contract', async () => {
    await withTx(sb.deps.pool, (tx) => reserveStock(tx, {
      sellerOrderId: randomUUID(), items: [{ stockItemId: STOCK_IDS.brownies, quantity: 1 }], now: sb.clock.now(),
    }));
    const response = await api(sb, null, 'GET', discoveryPath());
    expect(response.status).toBe(200);
    const body = Discovery.parse(response.body);
    expect(body.market).toMatchObject({ id: markets.pilot, checkoutEnabled: true, currency: 'USD', timezone: 'America/New_York' });
    expect(body.listings.map((listing) => [listing.title, listing.available])).toEqual([
      ['Date maamoul box', 5], ['Ghorayeba box', 3], ['Brownie tray', 0],
    ]);
    expect(body.listings[0]).toMatchObject({
      maker: { publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
      allergensDeclared: ['wheat', 'milk'], crossContact: ['sesame'], methods: ['pickup'],
    });
    expect(Object.keys(response.body.listings[0]).sort()).toEqual(Object.keys(body.listings[0]).sort());
    expect(Object.keys(response.body.listings[0].maker).sort()).toEqual(['id', 'locality', 'publicName']);
    const detail = await api(sb, null, 'GET', listingPath(listings.brownies));
    expect(PublicListing.parse(detail.body)).toMatchObject({ versionId: versions.brownies, available: 0 });
    const output = JSON.stringify([response.body, detail.body]);
    for (const privateValue of [PRIVATE_PICKUP_MARKER, '1 Synthetic Way', people.makerA, 'pickupInstructions', 'kitchenAddress',
      'sellerOrderId', 'providerStatus', 'maker.a@example.test']) expect(output).not.toContain(privateValue);
  });

  it('keeps browsing while checkout is paused and leaves a different market empty', async () => {
    const result = await api(sb, people.founderB, 'POST', `/v1/ops/markets/${markets.pilot}/pause`, { reason: 'Synthetic drill' });
    expect(result.status).toBe(200);
    const paused = await api(sb, null, 'GET', discoveryPath());
    expect(paused.body.market.checkoutEnabled).toBe(false);
    expect(paused.body.listings).toHaveLength(3);
    expect((await api(sb, null, 'GET', listingPath(listings.maamoul))).status).toBe(200);
    const london = await api(sb, null, 'GET', discoveryPath(markets.london));
    expect(london.status).toBe(200);
    expect(london.body.listings).toEqual([]);
  });

  it('uses pinned publication for search and details while the owner edits a new draft', async () => {
    const draft = await api(sb, people.makerA, 'PUT', listingPath(listings.maamoul), {
      title: 'Unpublished fixture name', priceMinor: 2900, allergensDeclared: ['wheat', 'milk', 'sesame'],
    });
    expect(draft.status).toBe(200);
    const res = await api(sb, null, 'GET', `${discoveryPath()}&q=MAAMOUL`);
    expect(res.body.listings.map((entry: { listingId: string }) => entry.listingId)).toEqual([listings.maamoul]);
    expect((await api(sb, null, 'GET', `${discoveryPath()}&q=Unpublished`)).body.listings).toEqual([]);
    expect((await api(sb, null, 'GET', `${discoveryPath()}&q=%25`)).body.listings).toEqual([]);
    const detail = await api(sb, null, 'GET', listingPath(listings.maamoul));
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      versionId: versions.maamoul, priceMinor: 1800, available: 5,
      ingredients: ['semolina', 'dates', 'butter', 'orange blossom water'], allergensDeclared: ['wheat', 'milk'],
    });
  });

  it('hides excluded listings, restricted makers, nonlaunch states and browsing-disabled markets from both reads', async () => {
    await sb.deps.pool.query("UPDATE listings SET status = 'restricted' WHERE id = $1", [listings.brownies]);
    await sb.deps.pool.query("UPDATE makers SET status = 'restricted' WHERE id = $1", [makers.b]);
    expect((await api(sb, null, 'GET', discoveryPath())).body.listings.map((row: { listingId: string }) => row.listingId))
      .toEqual([listings.maamoul]);
    expect((await api(sb, null, 'GET', listingPath(listings.brownies))).status).toBe(404);
    expect((await api(sb, null, 'GET', listingPath(listings.ghorayeba))).status).toBe(404);

    await sb.deps.pool.query("UPDATE markets SET state = 'preparing' WHERE id = $1", [markets.pilot]);
    expect((await api(sb, null, 'GET', discoveryPath())).body.listings).toEqual([]);
    expect((await api(sb, null, 'GET', listingPath(listings.maamoul))).status).toBe(404);

    await sb.deps.pool.query("UPDATE markets SET state = 'active', browsing_enabled = false WHERE id = $1", [markets.pilot]);
    expect((await api(sb, null, 'GET', discoveryPath())).body.listings).toEqual([]);
    expect((await api(sb, null, 'GET', listingPath(listings.maamoul))).status).toBe(404);
    expect((await api(sb, null, 'GET', discoveryPath(randomUUID()))).status).toBe(404);
  });
});
