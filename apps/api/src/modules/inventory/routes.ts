import { z } from 'zod';
import { command, ok, publicQuery, query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { discover, getPublicListing } from './discovery';
import { addStock, getStockForMaker, MAX_BATCH_ADD_QUANTITY } from './stock';

const uuid = z.uuid().transform((value) => value.toLowerCase());
const discoveryQuery = z.strictObject({ marketId: uuid, q: z.string().trim().max(120).optional() });
const batch = z.strictObject({
  quantity: z.number().int().min(1).max(MAX_BATCH_ADD_QUANTITY),
  reason: z.string().trim().min(1).max(200),
});

export const inventoryRoutes: RouteModule = (app, deps) => {
  app.get('/v1/discovery', publicQuery(deps, async ({ tx }, input) => discover(tx, discoveryQuery.parse(input.query))));

  app.get('/v1/listings/:listingId', publicQuery(deps,
    async ({ tx }, { params }) => getPublicListing(tx, uuid.parse(params.listingId))));

  app.post('/v1/listings/:listingId/stock', command(deps, 'stock.add', batch,
    async ({ tx, actor, now }, { params, body }) => ok(await addStock(tx, actor, {
      listingId: uuid.parse(params.listingId), ...body, now,
    }))));

  app.get('/v1/listings/:listingId/stock', query(deps,
    async ({ tx, actor }, { params }) => getStockForMaker(tx, actor, uuid.parse(params.listingId))));
};
