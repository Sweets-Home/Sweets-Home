import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { withTx, type Tx } from '../db/pool';
import type { AppDeps } from '../worker-deps';
import { err } from '../platform/errors';
import { runIdempotent, type CommandResult } from '../platform/idempotency';
import { loadActor, type Actor } from '../modules/identity/actor';

export interface TxContext { tx: Tx; actor: Actor; deps: AppDeps; now: Date }
export interface PublicContext { tx: Tx; deps: AppDeps; now: Date; personId: string | null }
type Params = Record<string, string>;
type Query = Record<string, string | undefined>;

export const ok = (body: unknown): CommandResult => ({ statusCode: 200, body });
export const created = (body: unknown): CommandResult => ({ statusCode: 201, body });
export const accepted = (body: unknown): CommandResult => ({ statusCode: 202, body });

export function requirePerson(req: FastifyRequest): string {
  if (!req.personId) throw err.unauthenticated();
  return req.personId;
}

/**
 * Opt-in for routes whose body holds text that must not be kept in any form, such as a message that may carry a phone number.
 * The receipt digests what this returns instead of the raw body. Routes that do not pass it digest the raw body, byte for byte as before.
 */
export interface CommandOptions<S extends z.ZodTypeAny> { digestBody?: (body: z.infer<S>) => unknown }

/** Authenticated, idempotent write in one transaction. */
export function command<S extends z.ZodTypeAny>(
  deps: AppDeps, verb: string, schema: S,
  handler: (ctx: TxContext, input: { params: Params; body: z.infer<S> }) => Promise<CommandResult>,
  options: CommandOptions<S> = {},
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const result = await executeCommand(deps, req, verb, schema, handler, options);
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  };
}

/** The idempotent transaction on its own, for routes that do more work after it commits (checkout admission, Task 8). */
export async function executeCommand<S extends z.ZodTypeAny>(
  deps: AppDeps, req: FastifyRequest, verb: string, schema: S,
  handler: (ctx: TxContext, input: { params: Params; body: z.infer<S> }) => Promise<CommandResult>,
  options: CommandOptions<S> = {},
): Promise<CommandResult & { replayed: boolean }> {
  const personId = requirePerson(req);
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) {
    throw err.invalid('idempotency_key_required');
  }
  const requestBody = req.body ?? {};
  const body = schema.parse(requestBody) as z.infer<S>;
  const params = req.params as Params;
  return withTx(deps.pool, async (tx) => {
    return runIdempotent(tx, { actorId: personId, verb, key, body: { params, body: options.digestBody ? options.digestBody(body) : requestBody }, now: deps.clock.now() }, async () => {
      const now = deps.clock.now();
      const actor = await loadActor(tx, personId, now);
      return handler({ tx, actor, deps, now }, { params, body });
    });
  });
}

/** Authenticated read. */
export function query(deps: AppDeps, handler: (ctx: TxContext, input: { params: Params; query: Query }) => Promise<unknown>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const personId = requirePerson(req);
    const body = await withTx(deps.pool, async (tx) => {
      const now = deps.clock.now();
      const actor = await loadActor(tx, personId, now);
      return handler({ tx, actor, deps, now }, { params: req.params as Params, query: req.query as Query });
    });
    return reply.header('cache-control', 'no-store').send(body);
  };
}

/** Anonymous-allowed read (guest discovery). Never return private data from these handlers. */
export function publicQuery(deps: AppDeps, handler: (ctx: PublicContext, input: { params: Params; query: Query }) => Promise<unknown>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const body = await withTx(deps.pool, (tx) => handler({ tx, deps, now: deps.clock.now(), personId: req.personId },
      { params: req.params as Params, query: req.query as Query }));
    return reply.send(body);
  };
}
