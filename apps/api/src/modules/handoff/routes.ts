import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTx } from '../../db/pool';
import { ok, query, requirePerson } from '../../http/command';
import { DomainError, err } from '../../platform/errors';
import { runIdempotent, type CommandResult } from '../../platform/idempotency';
import type { RouteModule } from '../../routes';
import type { AppDeps } from '../../worker-deps';
import { loadActor } from '../identity/actor';
import { getOrder, makerPersonId } from '../orders/repo';
import { uuid } from '../orders/validation';
import { handoffCodeFor, submissionFingerprint } from './code';
import {
  authorizeHandoff, canHandoff, completeHandoffByReview, confirmHandoff, requestHandoffReview, requireDistinctCodeParties,
  submitHandoffCode, type AuthorizedHandoff, type HandoffAccess,
} from './handoff';

const orderParams = z.strictObject({ orderId: uuid });
const reviewReason = z.string().trim().regex(/^[^\u0000]{3,500}$/u);
const reviewEvidence = z.string().trim().regex(/^[^\u0000]{1,1000}$/u);

function handoffCommand<S extends z.ZodTypeAny>(
  deps: AppDeps, verb: string, access: HandoffAccess, schema: S,
  act: (ctx: AuthorizedHandoff, body: z.infer<S>) => Promise<CommandResult>,
  fingerprint?: (orderId: string, body: z.infer<S>) => string,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) throw err.invalid('idempotency_key_required');
    const { orderId } = orderParams.parse(req.params);
    const body = schema.parse(req.body ?? {}) as z.infer<S>;
    const commandBody = { orderId, body: fingerprint ? fingerprint(orderId, body) : body };
    const result = await withTx(deps.pool, async (tx) => {
      const now = deps.clock.now();
      await loadActor(tx, personId, now);
      const authorize = () => authorizeHandoff(tx, deps, personId, orderId, access);
      const recorded = await runIdempotent(tx, { actorId: personId, verb, key, body: commandBody, now },
        async () => act(await authorize(), body)).catch(async (error: unknown) => {
        if (error instanceof DomainError && error.code === 'idempotency_key_reused') await authorize();
        throw error;
      });
      // A stored result bypasses the handler. Verify eligibility after both possible lock waits.
      if (recorded.replayed) await authorize();
      return recorded;
    });
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  };
}

export const handoffRoutes: RouteModule = (app, deps) => {
  const { HANDOFF_CODE_SECRET: secret } = deps.config;
  app.get('/v1/orders/:orderId/handoff-code', query(deps, async ({ tx, actor }, { params }) => {
    const order = await getOrder(tx, uuid.parse(params.orderId));
    if (order.customerId !== actor.personId) throw err.notFound('order_not_found');
    if (!canHandoff(order)) throw err.conflict('code_not_available', { status: order.status });
    requireDistinctCodeParties(order.customerId, await makerPersonId(tx, order.makerId));
    return { code: handoffCodeFor(secret, order.id) };
  }));

  app.post('/v1/orders/:orderId/handoffs/code', handoffCommand(deps, 'handoff.code', 'maker',
    z.strictObject({ code: z.string().min(4).max(12).transform((code) => code.trim()) }),
    (ctx, { code }) => submitHandoffCode(ctx, code, secret),
    (orderId, { code }) => submissionFingerprint(secret, orderId, code)));

  app.post('/v1/orders/:orderId/handoffs/confirm', handoffCommand(deps, 'handoff.confirm', 'party',
    z.strictObject({}), async (ctx) => ok(await confirmHandoff(ctx))));

  app.post('/v1/orders/:orderId/handoffs/review-request', handoffCommand(deps, 'handoff.review_request', 'party',
    z.strictObject({ reason: reviewReason }),
    async (ctx, { reason }) => ok(await requestHandoffReview(ctx, reason))));

  app.post('/v1/ops/orders/:orderId/handoffs/complete-review', handoffCommand(deps, 'handoff.complete_review', 'reviewer',
    z.strictObject({ evidenceNote: reviewEvidence }),
    async (ctx, { evidenceNote }) => ok(await completeHandoffByReview(ctx, evidenceNote))));
};
