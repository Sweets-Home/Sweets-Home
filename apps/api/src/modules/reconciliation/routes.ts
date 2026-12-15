import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTx, type Tx } from '../../db/pool';
import { created, ok, query, requirePerson } from '../../http/command';
import { DomainError, err } from '../../platform/errors';
import { runIdempotent, type CommandResult } from '../../platform/idempotency';
import type { RouteModule } from '../../routes';
import type { AppDeps } from '../../worker-deps';
import { hasRole, lockActorAuthority, requireAnyRole, type Actor } from '../identity/actor';
import { uuid } from '../orders/validation';
import { retryFailedRefund } from '../payments/refunds';
import { moneyTrail } from './money-trail';
import { exceptionMarket, explainException, listExceptions, lockReconciliation, runReconciliation } from './reconcile';

const reasons = (max: number) => z.string().trim().min(3).max(max).refine((reason) => !reason.includes('\0'));
const marketDay = z.strictObject({ marketId: uuid, localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });
const exceptionQuery = z.strictObject({
  marketId: uuid.optional(), queue: z.enum(['unattributed']).optional(), status: z.enum(['open', 'explained', 'resolved']).default('open'),
});

type CommitCheck = (now: Date) => void;

function financeCommand<S extends z.ZodTypeAny>(
  deps: AppDeps, verb: string, param: string, schema: S,
  marketFor: (tx: Tx, id: string) => Promise<string | null>,
  handler: (ctx: { tx: Tx; actor: Actor; now: Date; beforeCommit: (check: CommitCheck) => void },
    id: string, body: z.infer<S>) => Promise<CommandResult>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) throw err.invalid('idempotency_key_required');
    const id = uuid.parse((req.params as Record<string, string>)[param]);
    const body = schema.parse(req.body ?? {}) as z.infer<S>;
    const result = await withTx(deps.pool, async (tx) => {
      const authorize = async () => {
        const marketId = await marketFor(tx, id);
        const permission = await lockActorAuthority(tx, personId, () => deps.clock.now());
        requireAnyRole(permission.actor, ['FIN'], marketId);
        return { tx, ...permission };
      };
      const checks: CommitCheck[] = [];
      const result = await runIdempotent(tx, { actorId: personId, verb, key, body: { id, body }, now: deps.clock.now() },
        async () => handler({ ...await authorize(), beforeCommit: check => checks.push(check) }, id, body)).catch(async (error: unknown) => {
        // A business error can expose state read after a lock wait.
        if (error instanceof DomainError) await authorize();
        throw error;
      });
      // A replay bypasses the handler. Check authority after all waits, including locks acquired by a fresh command.
      const { now } = await authorize();
      for (const check of checks) check(now);
      return result;
    });
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  };
}

export const reconciliationRoutes: RouteModule = (app, deps) => {
  app.post('/v1/ops/reconciliation/runs', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return runReconciliation(deps, requirePerson(req), marketDay.parse(req.body));
  });

  app.get('/v1/ops/reconciliation/exceptions', query(deps, async ({ tx, actor }, { query: params }) => {
    const { marketId, queue, status } = exceptionQuery.parse(params);
    const unattributedOnly = queue === 'unattributed' || !marketId;
    const scopedMarketId = unattributedOnly ? null : marketId;
    const exceptions = await listExceptions(tx, actor, {
      marketId: scopedMarketId,
      status,
      includeUnattributed: unattributedOnly || hasRole(actor, 'FIN', null),
    });
    const { actor: currentActor } = await lockActorAuthority(tx, actor.personId, () => deps.clock.now());
    if (scopedMarketId) requireAnyRole(currentActor, ['FIN', 'OWN'], scopedMarketId);
    if (unattributedOnly || exceptions.some((exception) => exception.marketId === null)) {
      requireAnyRole(currentActor, ['FIN'], null);
    }
    return { exceptions };
  }));

  app.get('/v1/ops/orders/:orderId/money-trail', query(deps, async ({ tx, actor }, { params }) => {
    const trail = await moneyTrail(tx, actor, uuid.parse(params.orderId));
    const { actor: currentActor } = await lockActorAuthority(tx, actor.personId, () => deps.clock.now());
    requireAnyRole(currentActor, ['OWN', 'FIN', 'OPS'], trail.marketId);
    return trail;
  }));

  app.post('/v1/ops/reconciliation/exceptions/:exceptionId/explain', financeCommand(
    deps, 'reconciliation.explain', 'exceptionId',
    z.strictObject({ explanation: reasons(1000), feeCorrectionMinor: z.number().int().min(-2_147_483_647).max(2_147_483_647).optional() }),
    async (tx, id) => {
      await lockReconciliation(tx);
      return exceptionMarket(tx, id);
    },
    async ({ tx, actor, now }, exceptionId, body) => ok(await explainException(tx, actor, { exceptionId, ...body, now })),
  ));

  app.post('/v1/ops/refunds/:refundId/retry', financeCommand(
    deps, 'refund.retry', 'refundId', z.strictObject({ reason: reasons(500) }),
    async () => null, async ({ tx, actor, now, beforeCommit }, refundId, body) =>
      created(await retryFailedRefund(tx, deps, actor, { refundId, ...body, now }, beforeCommit)),
  ));
};
