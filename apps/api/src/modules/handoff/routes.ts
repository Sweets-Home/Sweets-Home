import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTx } from '../../db/pool';
import { command, ok, query, requirePerson, type TxContext } from '../../http/command';
import { DomainError, err } from '../../platform/errors';
import { digest, runIdempotent, type CommandResult } from '../../platform/idempotency';
import type { RouteModule } from '../../routes';
import type { AppDeps } from '../../worker-deps';
import { loadActor } from '../identity/actor';
import { listHandoffReviews } from '../operations/inbox';
import { getOrder, makerPersonId } from '../orders/repo';
import { uuid } from '../orders/validation';
import { handoffCodeFor, submissionFingerprint } from './code';
import {
  authorizeHandoff, canHandoff, confirmHandoff, requestHandoffReview, requireDistinctCodeParties,
  submitHandoffCode, type AuthorizedHandoff, type HandoffAccess,
} from './handoff';
import {
  completeReview, handoffView, inspectPhoto, partyPhoto, readPhoto, recheckSupport, setDoorPermission, submitPhoto, supportEvidence, supportPhoto, type Inspected,
} from './proof';

const orderParams = z.strictObject({ orderId: uuid });
const reviewReason = z.string().trim().regex(/^[^\u0000]{3,500}$/u);
const reviewEvidence = z.string().trim().regex(/^[^\u0000]{1,1000}$/u);
const version = z.number().int().positive().max(2_147_483_647);
const doorPermission = z.strictObject({ expectedVersion: version, allow: z.boolean(), destinationVersion: version });
const photo = z.strictObject({
  expectedVersion: version, mediaId: uuid, permissionId: uuid.optional(),
  location: z.strictObject({
    latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracyMeters: z.number().min(0).max(1_000_000).optional(),
  }).optional(),
});
const marketQuery = z.strictObject({ marketId: uuid });
const supportQuery = z.strictObject({ purpose: z.string().trim().regex(/^[^\u0000]{1,200}$/u).optional(), supportCaseId: uuid.optional() });

/** A door photo carries no location, so none is collected that is not needed. A photo for review must say where it was taken. */
function requirePhotoShape({ permissionId, location }: z.infer<typeof photo>) {
  if (permissionId && location) throw err.invalid('location_not_needed');
  if (!permissionId && !location) throw err.invalid('arrival_location_required');
}

/** One short transaction for a signed-in person, with their grants as they are now. */
const asPerson = <T>(deps: AppDeps, personId: string, work: (ctx: TxContext) => Promise<T>) => withTx(deps.pool, async (tx) => {
  const now = deps.clock.now();
  return work({ tx, actor: await loadActor(tx, personId, now), deps, now });
});

/** Sends a private picture. Access is decided, and logged where it must be, in a transaction that ends before the store is asked. */
function photoRead(
  deps: AppDeps, find: (ctx: TxContext, orderId: string, proofId: string, query: unknown) => Promise<string>,
  recheck?: (ctx: TxContext, orderId: string, query: unknown) => Promise<void>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const { orderId, proofId } = z.strictObject({ orderId: uuid, proofId: uuid }).parse(req.params);
    const picture = await readPhoto(deps, await asPerson(deps, personId, (ctx) => find(ctx, orderId, proofId, req.query)));
    if (recheck) await asPerson(deps, personId, (ctx) => recheck(ctx, orderId, req.query));
    return reply.header('x-content-type-options', 'nosniff').type(picture.contentType).send(Buffer.from(picture.bytes));
  };
}

function handoffCommand<S extends z.ZodTypeAny, Prepared = undefined>(
  deps: AppDeps, verb: string, access: HandoffAccess, schema: S,
  act: (ctx: AuthorizedHandoff, body: z.infer<S>, prepared: Prepared) => Promise<CommandResult>,
  fingerprint?: (orderId: string, body: z.infer<S>) => string,
  /** Slow work that must finish before the transaction opens. */
  prepare?: (personId: string, orderId: string, body: z.infer<S>) => Promise<Prepared>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) throw err.invalid('idempotency_key_required');
    const { orderId } = orderParams.parse(req.params);
    const body = schema.parse(req.body ?? {}) as z.infer<S>;
    const commandBody = { orderId, body: fingerprint ? fingerprint(orderId, body) : body };
    const prepared = await prepare?.(personId, orderId, body) as Prepared;
    const result = await withTx(deps.pool, async (tx) => {
      const now = deps.clock.now();
      await loadActor(tx, personId, now);
      const authorize = () => authorizeHandoff(tx, deps, personId, orderId, access);
      const recorded = await runIdempotent(tx, { actorId: personId, verb, key, body: commandBody, now },
        async () => act(await authorize(), body, prepared)).catch(async (error: unknown) => {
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
    async (ctx, { evidenceNote }) => ok(await completeReview(ctx, evidenceNote))));

  app.post('/v1/orders/:orderId/door-permission', command(deps, 'handoff.door_permission', doorPermission,
    async (ctx, { params, body }) => ok(await setDoorPermission(ctx, uuid.parse(params.orderId), body))));

  app.post('/v1/orders/:orderId/handoffs/photo', handoffCommand<typeof photo, Inspected>(deps, 'handoff.photo', 'maker', photo,
    async (ctx, body, facts) => ok(await submitPhoto(ctx, body, facts)),
    // Keyed, so the receipt cannot be used to test a guess at the location.
    (orderId, body) => submissionFingerprint(secret, orderId, digest(body)),
    async (personId, orderId, body) => {
      requirePhotoShape(body);
      return inspectPhoto(deps, personId, orderId, body.mediaId);
    }));

  app.get('/v1/orders/:orderId/handoffs', query(deps, (ctx, { params }) => handoffView(ctx, uuid.parse(params.orderId))));
  app.get('/v1/orders/:orderId/handoffs/proofs/:proofId/photo', photoRead(deps, partyPhoto));
  app.get('/v1/ops/handoff-reviews', query(deps, ({ tx, actor }, { query: q }) =>
    listHandoffReviews(tx, actor, marketQuery.parse(q).marketId, () => deps.clock.now())));
  app.get('/v1/ops/orders/:orderId/handoffs/evidence', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const { orderId } = orderParams.parse(req.params);
    const q = supportQuery.parse(req.query);
    const evidence = await asPerson(deps, personId, (ctx) => supportEvidence(ctx, orderId, q));
    // The view is on record by now. The location leaves only if the person may still see it.
    await asPerson(deps, personId, (ctx) => recheckSupport(ctx, orderId, q));
    return reply.send(evidence);
  });
  app.get('/v1/ops/orders/:orderId/handoffs/proofs/:proofId/photo', photoRead(deps, (ctx, orderId, proofId, q) =>
    supportPhoto(ctx, orderId, proofId, supportQuery.parse(q)),
  (ctx, orderId, q) => recheckSupport(ctx, orderId, supportQuery.parse(q))));
};
