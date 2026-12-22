import { z } from 'zod';
import { command, ok, publicQuery } from '../../http/command';
import type { RouteModule } from '../../routes';
import { getMarket, setMarketCheckout } from './markets';
import { tierPolicyRoutes } from './tier-routes';

const reasonSchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });
const uuid = z.uuid().transform((id) => id.toLowerCase());

export const marketRoutes: RouteModule = (app, deps) => {
  app.get('/v1/markets/:marketId', publicQuery(deps, async ({ tx }, { params }) => getMarket(tx, uuid.parse(params.marketId))));

  app.post('/v1/ops/markets/:marketId/pause', command(deps, 'market.pause', reasonSchema,
    async ({ tx, actor, now }, { params, body }) => ok(await setMarketCheckout(tx, actor, {
      marketId: uuid.parse(params.marketId), open: false, reason: body.reason, now, clock: deps.clock,
    }))));

  app.post('/v1/ops/markets/:marketId/resume', command(deps, 'market.resume', reasonSchema,
    async ({ tx, actor, now }, { params, body }) => ok(await setMarketCheckout(tx, actor, {
      marketId: uuid.parse(params.marketId), open: true, reason: body.reason, now, clock: deps.clock,
    }))));

  tierPolicyRoutes(app, deps);
};
