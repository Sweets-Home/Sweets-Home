import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { err } from '../../../platform/errors';
import { commandKey, subscriptionRoute as route, type SubscriptionCall } from '../../../platform/subscriptions/access';
import type { RouteModule } from '../../../routes';
import { subscriptionOfferCommand } from '../../markets/subscription-offers';
import { readSubscriptionOfferCatalog } from '../../markets/subscription-offers/catalog';
import { hexDigest, uuid } from '../../orders/validation';
import { exceptionView, explanationView, historyView, reconciliationView } from './index';

function pathId(req: FastifyRequest, name: string): string {
  const id = uuid.safeParse((req.params as Record<string, string>)[name]);
  if (!id.success) throw err.notFound();
  return id.data;
}
const maker = (req: FastifyRequest) => ({ marketId: pathId(req, 'marketId'), makerId: pathId(req, 'makerId') });

// A missing scope must not silently become the widest one.
const scoped = z.union([z.literal('null').transform(() => null), uuid]);
const catalog = z.strictObject({ role: z.enum(['ADM', 'OWN']), marketId: scoped, makerId: scoped })
  .refine(q => !q.makerId || !!q.marketId);
const exceptions = z.strictObject({
  marketId: uuid, makerId: uuid, cursor: hexDigest.optional(),
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.int().max(50)).optional(),
});
const audience = { marketId: uuid.nullable(), makerId: uuid.nullable() };
// The offer command validates everything else. These settle which route may carry it.
const draft = z.looseObject({ action: z.literal('draft'), ...audience });
const decision = z.looseObject({ action: z.enum(['approve', 'reject', 'publish', 'retire']), ...audience });

async function offer({ tx, personId, deps, req }: SubscriptionCall, schema: typeof draft | typeof decision, role: 'ADM' | 'OWN', offerId?: string) {
  const key = commandKey(req);
  const { marketId, makerId } = schema.parse(req.body ?? {});
  const result = await subscriptionOfferCommand(tx, personId, deps.clock, key, req.body);
  const receipt = result.body as { offerId: string };
  // The command addresses a reference and version. Refuse, and roll back, if that is not the row in the path.
  if (offerId && receipt.offerId !== offerId) throw err.notFound();
  return { statusCode: result.statusCode, body: { owner: { actorId: personId, role, marketId, makerId }, receipt } };
}

const offers = '/v1/ops/subscription-offers';
const subscription = '/v1/ops/markets/:marketId/makers/:makerId/subscription';

export const staffSubscriptionRoutes: RouteModule = (app, deps) => {
  app.get(offers, route(deps, async ({ tx, personId, req }) => ({
    body: await readSubscriptionOfferCatalog(tx, personId, deps.clock, catalog.parse(req.query)),
  })));
  app.post(offers, route(deps, call => offer(call, draft, 'ADM')));
  app.post(`${offers}/:offerId/decisions`, route(deps, call => offer(call, decision, 'OWN', pathId(call.req, 'offerId'))));

  app.get('/v1/ops/subscription-exceptions', route(deps, async ({ tx, personId, req }) => {
    const { marketId, makerId, ...page } = exceptions.parse(req.query);
    return { body: await exceptionView(tx, personId, deps.clock, { marketId, makerId }, page) };
  }));
  app.get(`${subscription}/invoices/:invoiceId`, route(deps, async ({ tx, personId, req }) => ({
    body: await reconciliationView(tx, personId, deps.clock, maker(req), pathId(req, 'invoiceId')),
  })));
  app.post(`${subscription}/investigations`, route(deps, async ({ tx, personId, req }) => ({
    statusCode: 201, body: await explanationView(tx, personId, deps.clock, maker(req), commandKey(req), req.body),
  })));
  app.get(`${subscription}/history`, route(deps, async ({ tx, personId, req }) => ({
    body: await historyView(tx, personId, deps.clock, maker(req)),
  })));
};
