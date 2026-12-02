import { z } from 'zod';
import { withTx } from '../db/pool';
import { requirePerson } from '../http/command';
import { jobHandlers } from '../jobs/registry';
import { lockActorAuthority, requireAnyRole } from '../modules/identity/actor';
import { uuid } from '../modules/orders/validation';
import { chargeMismatch } from '../modules/payments/attempts';
import { paymentActionFor } from '../modules/payments/retry';
import type { Clock } from '../platform/clock';
import { err } from '../platform/errors';
import { drainJobs } from '../platform/jobs';
import type { RouteModule } from '../routes';
import { fakeSandboxEnabled, maxAdvanceMs } from './offset-clock';

type AdvanceableClock = Clock & { advance(ms: number): void };

export const devRoutes: RouteModule = async (app, deps) => {
  const clock = deps.clock as Partial<AdvanceableClock> & Clock;
  if (!fakeSandboxEnabled(deps.config) || typeof clock.advance !== 'function') return;
  const { FakePaymentProvider } = await import('../modules/payments/fake-provider');
  if (!(deps.payments instanceof FakePaymentProvider)) return;
  const payments = deps.payments;
  const advanceClock = clock.advance.bind(clock);
  const guard = () => {
    if (!fakeSandboxEnabled(deps.config)) throw err.notFound('sandbox_control_unavailable');
  };
  const requireOperator = (personId: string) => withTx(deps.pool, async tx => {
    const { actor } = await lockActorAuthority(tx, personId, () => clock.now());
    requireAnyRole(actor, ['OWN', 'OPS'], null);
  });

  app.get('/v1/dev/clock', async (req, reply) => {
    guard();
    await requireOperator(requirePerson(req));
    return reply.header('cache-control', 'no-store').send({ now: clock.now() });
  });

  app.post('/v1/dev/clock/advance', async (req, reply) => {
    guard();
    const personId = requirePerson(req);
    const { ms } = z.strictObject({ ms: z.number().int().min(1).max(maxAdvanceMs) }).parse(req.body);
    await requireOperator(personId);
    try { advanceClock(ms); }
    catch (error) { if (error instanceof RangeError) throw err.invalid('invalid_demo_clock_advance'); throw error; }
    return reply.header('cache-control', 'no-store').send({ now: clock.now() });
  });

  app.post('/v1/dev/jobs/drain', async (req, reply) => {
    guard();
    await requireOperator(requirePerson(req));
    const processed = await drainJobs(deps, jobHandlers);
    return reply.header('cache-control', 'no-store').send({ processed });
  });

  app.post('/v1/dev/orders/:orderId/payment-action/approve', async (req, reply) => {
    guard();
    const personId = requirePerson(req);
    const { orderId } = z.strictObject({ orderId: uuid }).parse(req.params);
    const { outcome } = z.strictObject({ outcome: z.enum(['succeeded', 'failed']) }).parse(req.body);
    await withTx(deps.pool, async tx => {
      const input = { orderId, personId, clock, provider: payments };
      const before = await paymentActionFor(tx, input);
      // Only the in-memory fake reaches this handler. No provider call can leave this process.
      const snapshot = await payments.retrievePayment(before.attempt.providerObjectId).catch(() => {
        throw err.conflict('payment_action_unavailable');
      });
      const { attempt } = await paymentActionFor(tx, input);
      if (attempt.id !== before.attempt.id || chargeMismatch(attempt, snapshot)
        || (snapshot.status !== 'requires_action' && snapshot.status !== outcome)) {
        throw err.conflict('payment_action_unavailable');
      }
      payments.settleCharge(attempt.providerObjectId, outcome);
    });
    // The caller still uses /payment-action/complete; only the F4 worker applies the result.
    return reply.header('cache-control', 'no-store').send({ outcome });
  });
};
