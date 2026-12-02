import { z } from 'zod';
import { withTx } from '../../db/pool';
import { query, requirePerson } from '../../http/command';
import { queueHealth } from '../../ops/queue-health';
import { DomainError, err } from '../../platform/errors';
import { runIdempotent } from '../../platform/idempotency';
import type { RouteModule } from '../../routes';
import { loadActor, requireAnyRole } from '../identity/actor';
import { isAdmissionBusy, setAdmissionTimeouts, withAdmissionTransaction } from '../orders/checkout';
import { uuid } from '../orders/validation';
import { requireCurrentCheckoutOps, resolveCheckoutAttention, reviewCheckoutAttention } from './checkout-recovery';

const marketQuery = z.strictObject({ marketId: uuid });
const reason = z.string().trim().min(1).max(500);
const admit = z.strictObject({ marketId: uuid, reason: reason.optional() });
const reject = z.strictObject({ marketId: uuid, reason });

export const operationsRoutes: RouteModule = (app, deps) => {
  app.get('/v1/ops/health/queues', query(deps, async ({ tx, actor, now }) => {
    requireAnyRole(actor, ['OWN', 'FIN'], null);
    return queueHealth(tx, now);
  }));

  app.get('/v1/ops/payment-review', async (req, reply) => {
    const personId = requirePerson(req);
    const { marketId } = marketQuery.parse(req.query);
    const checkoutAttention = await withTx(deps.pool, async (tx) => {
      await requireCurrentCheckoutOps(tx, deps, personId, marketId);
      const rows = await reviewCheckoutAttention(tx, marketId);
      await requireCurrentCheckoutOps(tx, deps, personId, marketId);
      return rows;
    });
    // F7 will compose its Finance sections into this canonical route.
    return reply.header('cache-control', 'no-store').send({ checkoutAttention, unresolvedPayments: [],
      refundsNeedingAttention: [], deadJobs: [], handoffReviews: [], pendingApprovals: [], reconciliationExceptions: [] });
  });

  for (const action of ['admit', 'reject'] as const) {
    app.post(`/v1/ops/payment-review/checkout-children/:childId/${action}`, async (req, reply) => {
      const personId = requirePerson(req);
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) throw err.invalid('idempotency_key_required');
      const { childId } = z.strictObject({ childId: uuid }).parse(req.params);
      const input = (action === 'admit' ? admit : reject).parse(req.body);
      const result = await withAdmissionTransaction(deps, async (tx) => {
        await setAdmissionTimeouts(tx);
        const now = deps.clock.now();
        requireAnyRole(await loadActor(tx, personId, now), ['OPS'], input.marketId);
        const persisted = await runIdempotent(tx, {
          actorId: personId, verb: `checkout.ops_${action}`, key, body: { childId, input }, now,
        }, async () => ({
          statusCode: 200, body: await resolveCheckoutAttention(tx, deps, personId, { childId, action, ...input }),
        })).catch(async (error: unknown) => {
          if (error instanceof DomainError) await requireCurrentCheckoutOps(tx, deps, personId, input.marketId);
          throw error;
        });
        // A replay can bypass the handler. Re-check current authority after the idempotency wait, before sending anything.
        await requireCurrentCheckoutOps(tx, deps, personId, input.marketId);
        return persisted;
      }).catch((error: unknown) => {
        if (isAdmissionBusy(error)) throw err.unavailable('checkout_attention_busy');
        throw error;
      });
      return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed))
        .header('cache-control', 'no-store').send(result.body);
    });
  }
};
