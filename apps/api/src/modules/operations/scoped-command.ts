import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { withTx, type Tx } from '../../db/pool';
import { requirePerson } from '../../http/command';
import { DomainError, err } from '../../platform/errors';
import { runIdempotent, type CommandResult } from '../../platform/idempotency';
import type { AppDeps } from '../../worker-deps';
import type { AuthorizeStaff } from './approvals';

type Params = Record<string, string>;

export function staffCommand<S extends z.ZodTypeAny>(
  deps: AppDeps, verb: string, schema: S,
  authorize: (tx: Tx, personId: string, input: { params: Params; body: z.infer<S> },
    mode: 'initial' | 'write' | 'receipt', receipt?: CommandResult) => ReturnType<AuthorizeStaff>,
  handler: (tx: Tx, authorize: AuthorizeStaff, input: { params: Params; body: z.infer<S> }) => Promise<CommandResult>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    if (deps.config.RESTORE_FENCE === '1') throw err.unavailable('restore_fenced');
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) throw err.invalid('idempotency_key_required');
    const body = schema.parse(req.body ?? {}) as z.infer<S>;
    const params = req.params as Params;
    const input = { params, body };
    const result = await withTx(deps.pool, async (tx) => {
      const { now } = await authorize(tx, personId, input, 'initial');
      const current = () => authorize(tx, personId, input, 'write');
      const result = await runIdempotent(tx, { actorId: personId, verb, key, body: { params, body: req.body ?? {} }, now },
        () => handler(tx, current, input)).catch(async (error: unknown) => {
        if (error instanceof DomainError) await current();
        throw error;
      });
      await authorize(tx, personId, input, 'receipt', result);
      return result;
    });
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  };
}
