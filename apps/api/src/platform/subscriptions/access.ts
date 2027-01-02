import type { FastifyReply, FastifyRequest } from 'fastify';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import { requirePerson } from '../../http/command';
import type { Deps } from '../deps';
import { err } from '../errors';
import { requireWorker, type Worker } from './index';

const fenced = /^(?:subscription execution fenced$|no run owner: |refusing to reset )/;

/**
 * The routes use the worker's own admission check, so a screen can never be on
 * while its jobs are fenced. Anything but a clear refusal, such as a lost
 * database connection, stays an error instead of reading as "turned off".
 * Pass the pool, because a refusal can abort an open transaction.
 */
export async function subscriptionAccess(deps: Deps, db: Queryable): Promise<Worker | null> {
  try {
    return await requireWorker(deps, db);
  } catch (error) {
    if (error instanceof Error && !('code' in error) && fenced.test(error.message)) return null;
    throw error;
  }
}

export interface SubscriptionCall { tx: Tx; personId: string; deps: Worker; req: FastifyRequest }

/** Sign-in first, then the sandbox switch, and only then any input or data. */
export function subscriptionRoute(deps: Deps, handler: (call: SubscriptionCall) => Promise<{ statusCode?: number; body: unknown }>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const worker = await subscriptionAccess(deps, deps.pool);
    if (!worker) return reply.send({ outcome: 'disabled' });
    const { statusCode = 200, body } = await withTx(deps.pool, tx => handler({ tx, personId, deps: worker, req }));
    return reply.code(statusCode).send(body);
  };
}

export function commandKey(req: FastifyRequest): string {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) throw err.invalid('idempotency_key_required');
  return key;
}
