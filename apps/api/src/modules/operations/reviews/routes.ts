import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { created, ok, publicQuery, query } from '../../../http/command';
import type { RouteModule } from '../../../routes';
import { loadActor } from '../../identity/actor';
import { uuid } from '../../orders/validation';
import { staffCommand } from '../scoped-command';
import { moderateReview, moderationAuthority, moderationBody, moderationHistory, reportBody, reportReview } from './moderation';
import { editBody, publicReviews, purchase, purchaserReceipt, reviewBody, saveReview } from './service';

const page = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).max(2_147_483_647).default(0),
});
type Params = { params: Record<string, string> };

export const reviewRoutes: RouteModule = (app, deps) => {
  async function signedIn(tx: Tx, personId: string) {
    const now = deps.clock.now();
    return { actor: await loadActor(tx, personId, now), now };
  }
  async function purchaser(tx: Tx, personId: string, { params }: Params, mode: 'initial' | 'write' | 'receipt') {
    await purchase(tx, uuid.parse(params.orderId), personId, mode !== 'initial');
    return signedIn(tx, personId);
  }

  app.post('/v1/orders/:orderId/review', staffCommand(deps, 'review.submit', reviewBody, purchaser,
    async (tx, permit, { params, body }) => {
      const { actor } = await permit();
      return created(await saveReview(tx, uuid.parse(params.orderId), actor.personId, deps.clock, body));
    }));
  app.put('/v1/orders/:orderId/review', staffCommand(deps, 'review.edit', editBody, purchaser,
    async (tx, permit, { params, body }) => {
      const { actor } = await permit();
      return ok(await saveReview(tx, uuid.parse(params.orderId), actor.personId, deps.clock, body, body.expectedVersion));
    }));
  app.get('/v1/orders/:orderId/review', query(deps, ({ tx, actor }, { params }) =>
    purchaserReceipt(tx, actor.personId, uuid.parse(params.orderId))));

  app.get('/v1/makers/:makerId/reviews', { onRequest: async (_, reply) => { reply.header('cache-control', 'no-store'); } },
    publicQuery(deps, ({ tx }, { params, query }) => {
      const { limit, offset } = page.parse(query);
      return publicReviews(tx, uuid.parse(params.makerId), limit, offset);
    }));
  app.post('/v1/reviews/:reviewId/report', staffCommand(deps, 'review.report', reportBody, signedIn,
    async (tx, permit, { params, body }) => {
      const { actor } = await permit();
      return created(await reportReview(tx, uuid.parse(params.reviewId), actor.personId, deps.clock, body));
    }));

  // The pilot permits OPS moderation only in the unfenced, fake-payment sandbox.
  const { APP_ENV, PAYMENT_PROVIDER, RESTORE_FENCE } = deps.config;
  if (APP_ENV !== 'sandbox' || PAYMENT_PROVIDER !== 'fake' || RESTORE_FENCE === '1') return;
  app.post('/v1/ops/reviews/:reviewId/moderate', staffCommand(deps, 'review.moderate', moderationBody,
    (tx, actorId, { params }, mode, receipt) =>
      moderationAuthority(tx, uuid.parse(params.reviewId), actorId, deps.clock, mode === 'initial', receipt),
    async (tx, permit, { params, body }) => ok(await moderateReview(tx, uuid.parse(params.reviewId), permit, body))));
  app.get('/v1/ops/reviews/:reviewId/history', query(deps, ({ tx, actor }, { params }) =>
    moderationHistory(tx, uuid.parse(params.reviewId), actor, deps.clock)));
};
