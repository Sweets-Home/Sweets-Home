import { z } from 'zod';
import { isSandboxEnvironment } from '../../config';
import { withTx } from '../../db/pool';
import { requirePerson } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';

const complete = z.strictObject({ setupId: z.string().min(3).max(200) });

/** The O4 setup path uses only the in-process fake test port. */
export const paymentRoutes: RouteModule = (app, deps) => {
  if (!isSandboxEnvironment(deps.config.APP_ENV) || deps.config.PAYMENT_PROVIDER !== 'fake' || deps.payments.name !== 'fake') return;

  app.post('/v1/payment-methods/setup', async (req, reply) => {
    const personId = requirePerson(req);
    const setup = await withTx(deps.pool, async (tx) => {
      // Only the in-process fake is called here. The lock binds concurrent setups to one buyer customer ID.
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`fake-setup:${personId}`]);
      const person = (await tx.query<{ email: string }>('SELECT email FROM persons WHERE id = $1', [personId])).rows[0];
      if (!person) throw err.unauthenticated();
      const existing = (await tx.query<{ customerRef: string }>(
        "SELECT customer_ref AS \"customerRef\" FROM payment_customers WHERE person_id = $1 AND provider = 'fake'", [personId],
      )).rows[0];
      const result = await deps.payments.createPaymentSetup(existing?.customerRef ?? null, person.email);
      await tx.query(
        `INSERT INTO payment_customers (person_id, provider, customer_ref, created_at)
         VALUES ($1, 'fake', $2, $3) ON CONFLICT (person_id) DO NOTHING`,
        [personId, result.customerRef, deps.clock.now()],
      );
      return result;
    });
    return reply.header('cache-control', 'no-store').send({ provider: 'fake', ...setup });
  });

  app.post('/v1/payment-methods/complete', async (req, reply) => {
    const personId = requirePerson(req);
    const { setupId } = complete.parse(req.body);
    const result = await withTx(deps.pool, async (tx) => {
      const customer = (await tx.query<{ customerRef: string }>(
        `SELECT customer_ref AS "customerRef" FROM payment_customers WHERE person_id = $1 AND provider = 'fake' FOR UPDATE`, [personId],
      )).rows[0];
      if (!customer) throw err.conflict('payment_setup_not_started');
      let method: Awaited<ReturnType<typeof deps.payments.completePaymentSetup>>;
      try {
        method = await deps.payments.completePaymentSetup(setupId, customer.customerRef);
      } catch {
        throw err.invalid('payment_setup_not_owned');
      }
      await tx.query(
        'INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [personId, method.paymentMethodRef],
      );
      await tx.query('UPDATE payment_customers SET default_payment_method_ref = $2 WHERE person_id = $1', [personId, method.paymentMethodRef]);
      return method;
    });
    return reply.header('cache-control', 'no-store').send(result);
  });
};
