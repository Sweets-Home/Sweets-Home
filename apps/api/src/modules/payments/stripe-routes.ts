import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTx, type Queryable } from '../../db/pool';
import { verifyDevToken } from '../../http/auth';
import { requirePerson } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import type { AppDeps } from '../../worker-deps';
import { ProviderUnavailableError } from './provider';

const start = z.strictObject({}).optional();
const complete = z.strictObject({ setupId: z.string().regex(/^seti_[A-Za-z0-9_]+$/).max(200) });

async function customerMapping(db: Queryable, personId: string, lock = false) {
  const { rows: [mapping] } = await db.query<{ provider: string; customerRef: string }>(
    `SELECT provider, customer_ref AS "customerRef" FROM payment_customers WHERE person_id = $1${lock ? ' FOR UPDATE' : ''}`, [personId]);
  if (mapping && mapping.provider !== 'stripe') throw err.conflict('payment_setup_provider_mismatch');
  return mapping;
}

async function requirePersonRow(db: Queryable, personId: string, lock = false) {
  const { rows: [person] } = await db.query<{ email: string }>(
    `SELECT email FROM persons WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [personId]);
  if (!person) throw err.unauthenticated();
  return person;
}

// Auth ran on request entry. If an external response or a lock took time,
// verify the same buyer's credential again before applying or returning it.
export async function recheckStripeBuyer(req: FastifyRequest, deps: AppDeps, personId: string) {
  const token = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? '')?.[1];
  try {
    if (token && await verifyDevToken(deps.config.DEV_TOKEN_SECRET, token, deps.clock.now()) === personId) return;
  } catch {
    // Return the same error for missing, expired and invalid credentials.
  }
  throw err.unauthenticated();
}

async function readSetup<T>(work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (error instanceof ProviderUnavailableError) throw err.unavailable('payment_setup_unavailable');
    throw error;
  }
}

/** Stripe owns durable SetupIntent, customer and attached-card association. */
export const stripeSetupRoutes: RouteModule = (app, deps) => {
  app.post('/v1/payment-methods/setup', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    start.parse(req.body);
    const person = await requirePersonRow(deps.pool, personId);
    const before = await customerMapping(deps.pool, personId);
    const setup = await readSetup(() => deps.payments.createPaymentSetup(before?.customerRef ?? null, person.email));
    await withTx(deps.pool, async (tx) => {
      await requirePersonRow(tx, personId, true);
      const current = await customerMapping(tx, personId, true);
      await recheckStripeBuyer(req, deps, personId);
      if ((before && before.customerRef !== current?.customerRef) || (current && current.customerRef !== setup.customerRef)) {
        throw err.conflict('payment_setup_customer_changed');
      }
      if (!current) {
        const claimed = await tx.query(`INSERT INTO payment_customers (person_id, provider, customer_ref, created_at)
          VALUES ($1, 'stripe', $2, $3) ON CONFLICT DO NOTHING`, [personId, setup.customerRef, deps.clock.now()]);
        await recheckStripeBuyer(req, deps, personId);
        if (!claimed.rowCount) throw err.conflict('payment_setup_customer_changed');
      }
    });
    await recheckStripeBuyer(req, deps, personId);
    return { provider: 'stripe', ...setup };
  });

  app.post('/v1/payment-methods/complete', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const { setupId } = complete.parse(req.body);
    const before = await customerMapping(deps.pool, personId);
    if (!before) throw err.conflict('payment_setup_not_started');
    const method = await readSetup(() => deps.payments.completePaymentSetup(setupId, before.customerRef));
    await withTx(deps.pool, async (tx) => {
      await requirePersonRow(tx, personId, true);
      const current = await customerMapping(tx, personId, true);
      await recheckStripeBuyer(req, deps, personId);
      if (current?.customerRef !== before.customerRef) throw err.conflict('payment_setup_customer_changed');
      await tx.query(`INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [personId, method.paymentMethodRef]);
      await tx.query(`UPDATE payment_customers SET default_payment_method_ref = $2 WHERE person_id = $1`,
        [personId, method.paymentMethodRef]);
      await recheckStripeBuyer(req, deps, personId);
    });
    await recheckStripeBuyer(req, deps, personId);
    return method;
  });
};
