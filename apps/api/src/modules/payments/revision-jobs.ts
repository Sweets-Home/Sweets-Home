import { isDeepStrictEqual } from 'node:util';
import { addMs } from '@sah/domain';
import { z } from 'zod';
import { withTx, type Queryable } from '../../db/pool';
import { accepted, command, query, requirePerson } from '../../http/command';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler, type JobLease } from '../../platform/jobs';
import type { RouteModule } from '../../routes';
import type { AppDeps } from '../../worker-deps';
import { revisionsReady } from '../orders/repo';
import { chargeMismatch, getAttempt, markAttemptUnknown, mayBlockKey, transmitAndApply, type AttemptRow } from './attempts';
import { chargeLease } from './jobs';
import type { PaymentActionRead } from './provider';
import { advanceSettlement, changePaymentAction, completeChangePaymentAction, payDifference, queueSettlement, readSettlement, reviewSettlement } from './revision-settlement';

// P03-07 · The worker and the routes of a change's settlement. What may happen is decided in revision-settlement.ts.

/** A result that does not match what was sent is unknown, never a success and never a reason to charge again. */
async function send(deps: AppDeps, attempt: AttemptRow, lease: JobLease) {
  if (await transmitAndApply(deps, attempt, lease) !== 'mismatch') return;
  await lease.withLease((tx) => markAttemptUnknown(tx, { attemptId: attempt.id, error: 'provider_identity_mismatch', now: deps.clock.now() }));
}

const settlePayload = z.strictObject({ orderId: z.uuid(), settlementId: z.uuid() });
export const handleRevisionSettle: JobHandler = async (job, jobDeps, claim) => {
  const deps = jobDeps as AppDeps;
  const lease = chargeLease(job, deps, claim);
  const { settlementId } = settlePayload.parse(job.payload);
  const attempt = await lease.withLease((tx) => advanceSettlement(tx, deps, settlementId));
  if (attempt) await send(deps, attempt, lease);
};

const reviewPayload = settlePayload.extend({ attemptId: z.uuid().optional(), reservationId: z.uuid().optional() });
/** Between two more looks after Finance has been told. The job's number of tries and the provider's memory of the key both end them. */
const REVIEW_AGAIN_MS = 60 * 60_000;
/** One look, and then a person. A payment that never arrived can still be closed for most of a day, for example after an outage at the bank. */
export const handleRevisionReview: JobHandler = async (job, jobDeps, claim) => {
  const deps = jobDeps as AppDeps;
  const lease = chargeLease(job, deps, claim);
  const { settlementId, attemptId, reservationId } = reviewPayload.parse(job.payload);
  if (attemptId) await send(deps, await getAttempt(deps.pool, attemptId), lease);
  await lease.withLease((tx) => reviewSettlement(tx, settlementId, attemptId ? { attemptId } : { reservationId: z.uuid().parse(reservationId) }, deps.clock));
  if (!attemptId || job.attempts >= job.maxAttempts) return;
  const attempt = await getAttempt(deps.pool, attemptId);
  if (attempt.status === 'unknown' && mayBlockKey(attempt, deps.payments.createReplayWindowMs, addMs(deps.clock.now(), REVIEW_AGAIN_MS))) {
    throw new RetryLater('extra payment not found yet', REVIEW_AGAIN_MS);
  }
};

/**
 * Changes that are paid and did not take effect: settled before P03-08 was installed, or stopped by a fault. Every worker asks for this when
 * it starts. It only wakes them; each one is decided in its own job, as always, so asking twice or from several workers changes nothing.
 */
export const queueRevisionBacklog = (db: Queryable, now: Date, run: string, batch = 100, after: string | null = null) =>
  enqueueJob(db, { kind: 'revision.backlog', operationKey: `revision.backlog:${run}:${after ?? 'start'}`, payload: { run, batch, after }, dueAt: now, now });

const backlogPayload = z.strictObject({ run: z.string().min(1), batch: z.int().min(1).max(1000), after: z.uuid().nullable() });
export const handleRevisionBacklog: JobHandler = async (job, deps, lease) => {
  const { run, batch, after } = backlogPayload.parse(job.payload);
  await lease.withLease(async (tx) => {
    if (!await revisionsReady(tx)) return;
    const now = deps.clock.now();
    const { rows } = await tx.query<{ id: string; orderId: string }>(
      `SELECT s.id, s.seller_order_id AS "orderId" FROM revision_settlements s JOIN order_revisions r ON r.id = s.revision_id
       WHERE s.state = 'succeeded' AND r.state = 'settling' AND ($1::uuid IS NULL OR s.id > $1)
         AND NOT EXISTS (SELECT 1 FROM journals j WHERE j.economic_event_key = 'revision-applied:' || r.id) ORDER BY s.id LIMIT $2`, [after, batch]);
    for (const settlement of rows) await queueSettlement(tx, settlement, `backlog:${run}`, now, now);
    if (rows.length === batch) await queueRevisionBacklog(tx, now, run, batch, rows[batch - 1].id);
  });
};

const PayBody = z.strictObject({ expectedVersion: z.int().positive(), paymentMethodRef: z.string().trim().min(1).max(255) });
const at = '/v1/orders/:orderId/revisions/:revisionId';
const ids = (params: unknown) => z.object({ orderId: z.uuid(), revisionId: z.uuid() }).parse(params);

export const revisionSettlementRoutes: RouteModule = (app, deps) => {
  app.get(`${at}/settlement`, query(deps, (ctx, { params }) => {
    const { orderId, revisionId } = ids(params);
    return readSettlement(ctx, orderId, revisionId);
  }));
  app.post(`${at}/payment`, command(deps, 'order.change_pay', PayBody, async (ctx, { params, body }) => {
    const { orderId, revisionId } = ids(params);
    return payDifference(ctx, orderId, revisionId, body);
  }));
  app.post(`${at}/payment-action/complete`, command(deps, 'order.change_pay_action', z.strictObject({}), async (ctx, { params }) => {
    const { orderId, revisionId } = ids(params);
    return accepted(await completeChangePaymentAction(ctx, orderId, revisionId));
  }));
  // The same checks as the order's own bank step in payments/routes.ts. The secret is never stored.
  app.get(`${at}/payment-action`, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    const input = { ...ids(req.params), personId, clock: deps.clock, provider: deps.payments };
    const before = await withTx(deps.pool, (tx) => changePaymentAction(tx, input));
    const { attempt } = before;
    const action: PaymentActionRead | undefined = attempt.provider === 'stripe' ? {
      kind: 'buyer_payment_action', provider: attempt.provider, account: attempt.account, environment: attempt.environment, providerObjectId: attempt.providerObjectId,
      attemptId: attempt.id, sellerOrderId: attempt.sellerOrderId, operationId: attempt.operationId, operationKey: attempt.operationKey, customerRef: attempt.customerRef,
      paymentMethodRef: attempt.paymentMethodRef, amountMinor: attempt.amountMinor, currency: attempt.currency,
      recordedAuthentication: attempt.failureCode === 'authentication_required',
    } : undefined;
    let snapshot;
    try { snapshot = await deps.payments.retrievePayment(attempt.providerObjectId, action); }
    catch { throw err.conflict('payment_action_unavailable'); }
    const after = await withTx(deps.pool, (tx) => changePaymentAction(tx, input));
    if (!isDeepStrictEqual(after, before) || chargeMismatch(attempt, snapshot) || snapshot.status !== 'requires_action' || !snapshot.clientSecret) {
      throw err.conflict('payment_action_unavailable');
    }
    if (action) {
      // Loaded only where Stripe is the provider, so a fake or restored process never resolves it.
      await (await import('./stripe-routes')).recheckStripeBuyer(req, deps, personId);
      if (!(deps.clock.now() < after.until)) throw err.conflict('payment_action_unavailable');
    }
    return { provider: deps.payments.name, clientSecret: snapshot.clientSecret, paymentMethodRef: attempt.paymentMethodRef, until: after.until };
  });
};
