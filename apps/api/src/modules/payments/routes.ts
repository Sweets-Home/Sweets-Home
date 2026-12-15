import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isSandboxEnvironment } from '../../config';
import { withTx } from '../../db/pool';
import { accepted, command, requirePerson } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import { chargeMismatch } from './attempts';
import { recordProviderEvent } from './events';
import type { PaymentActionRead, ProviderEvent } from './provider';
import { nudgePaymentAction, paymentActionFor } from './retry';

const complete = z.strictObject({ setupId: z.string().min(3).max(200) });

const fakeSetupRoutes: RouteModule = (app, deps) => {
  const providerInstanceId = randomUUID();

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
      const customerRef = existing?.customerRef ?? `cus_fake_${randomUUID()}`;
      const result = await deps.payments.createPaymentSetup(customerRef, person.email);
      if (result.customerRef !== customerRef) throw new Error('Unexpected fake customer reference');
      const now = deps.clock.now();
      await tx.query(
        `INSERT INTO payment_customers (person_id, provider, customer_ref, created_at)
         VALUES ($1, 'fake', $2, $3) ON CONFLICT (person_id) DO NOTHING`,
        [personId, customerRef, now],
      );
      const setupId = `seti_fake_${randomUUID()}`;
      await tx.query(
        `INSERT INTO fake_payment_setups (id, person_id, provider_instance_id, provider_setup_id, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [setupId, personId, providerInstanceId, result.setupId, now],
      );
      return { customerRef, setupId, clientSecret: result.clientSecret };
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
      const setup = (await tx.query<{ providerSetupId: string }>(
        `SELECT provider_setup_id AS "providerSetupId" FROM fake_payment_setups
         WHERE id = $1 AND person_id = $2 AND provider_instance_id = $3`,
        [setupId, personId, providerInstanceId],
      )).rows[0];
      if (!setup) throw err.invalid('payment_setup_not_owned');
      let method: Awaited<ReturnType<typeof deps.payments.completePaymentSetup>>;
      try {
        method = await deps.payments.completePaymentSetup(setup.providerSetupId, customer.customerRef);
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

export const paymentRoutes: RouteModule = async (app, deps) => {
  if (!isSandboxEnvironment(deps.config.APP_ENV) || deps.config.PAYMENT_PROVIDER !== deps.payments.name
    || deps.payments.environment !== 'test') return;
  // Restored and fake processes must not resolve any Stripe module at startup.
  if (deps.payments.name === 'stripe' && deps.config.RESTORE_FENCE === '1') return;
  const stripe = deps.payments.name === 'stripe' ? await import('./stripe-routes') : undefined;
  if (stripe) await stripe.stripeSetupRoutes(app, deps);
  else await fakeSetupRoutes(app, deps);

  app.get<{ Params: { orderId: string } }>('/v1/orders/:orderId/payment-action', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const input = { orderId: z.uuid().parse(req.params.orderId), personId, clock: deps.clock, provider: deps.payments };
    const before = await withTx(deps.pool, tx => paymentActionFor(tx, input));
    const attempt = before.attempt;
    const action: PaymentActionRead | undefined = attempt.provider === 'stripe' ? {
      kind: 'buyer_payment_action', provider: attempt.provider, account: attempt.account, environment: attempt.environment,
      providerObjectId: attempt.providerObjectId, attemptId: attempt.id, sellerOrderId: attempt.sellerOrderId,
      operationId: attempt.operationId, operationKey: attempt.operationKey, customerRef: attempt.customerRef,
      paymentMethodRef: attempt.paymentMethodRef, amountMinor: attempt.amountMinor, currency: attempt.currency,
      recordedAuthentication: attempt.status === 'action_required' && attempt.failureCode === 'authentication_required',
    } : undefined;
    let snapshot;
    try {
      snapshot = action ? await deps.payments.retrievePayment(attempt.providerObjectId, action)
        : await deps.payments.retrievePayment(attempt.providerObjectId);
    } catch {
      throw err.conflict('payment_action_unavailable');
    }
    const after = await withTx(deps.pool, tx => paymentActionFor(tx, input));
    const changed = action ? !isDeepStrictEqual(after, before) : after.attempt.id !== attempt.id;
    if (changed || chargeMismatch(after.attempt, snapshot)
        || snapshot.status !== 'requires_action' || !snapshot.clientSecret) {
      throw err.conflict('payment_action_unavailable');
    }
    if (action) {
      if (!stripe) throw err.conflict('payment_action_unavailable');
      await stripe.recheckStripeBuyer(req, deps, personId);
      if (!(deps.clock.now() < after.until)) throw err.conflict('payment_action_unavailable');
    }
    return { provider: deps.payments.name, clientSecret: snapshot.clientSecret,
      paymentMethodRef: after.attempt.paymentMethodRef, until: after.until };
  });

  app.post('/v1/orders/:orderId/payment-action/complete', command(deps, 'order.payment_action_complete', z.strictObject({}),
    async (ctx, { params }) => accepted(await nudgePaymentAction(ctx, z.uuid().parse(params.orderId)))));

  await app.register(async scoped => {
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    scoped.post<{ Params: { provider: string } }>('/v1/provider-events/:provider', async (req, reply) => {
      if (req.params.provider !== deps.payments.name) throw err.notFound('unknown_provider');
      let event: ProviderEvent;
      try {
        if (!Buffer.isBuffer(req.body)) throw new Error('expected raw JSON body');
        event = deps.payments.verifyEvent(req.body, req.headers);
      } catch {
        return reply.code(400).send({ error: { code: 'invalid_signature', messageKey: 'errors.invalid_signature' } });
      }
      if (event.account !== deps.payments.account || event.environment !== deps.payments.environment) {
        return reply.code(400).send({ error: { code: 'unexpected_account', messageKey: 'errors.unexpected_account' } });
      }
      const result = await withTx(deps.pool, tx => recordProviderEvent(tx, deps.payments.name, event, deps.clock.now()));
      return reply.header('cache-control', 'no-store').code(200).send({ received: true, ...result });
    });
  });
};
