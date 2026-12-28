import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { withTx, type Tx } from '../../db/pool';
import { accepted, command, executeCommand, ok, query, requirePerson, type TxContext } from '../../http/command';
import { ORDER_POLICY } from '../../policy';
import type { RouteModule } from '../../routes';
import { err } from '../../platform/errors';
import type { CommandResult } from '../../platform/idempotency';
import { getOperationFor } from '../../platform/operations';
import type { AppDeps } from '../../worker-deps';
import { requireOwnMaker } from '../catalog/makers';
import { DeliveryAddress } from '../fulfillment/fulfillment';
import { locateAhead, suggestDeliveryPrice, type PricingDeps } from '../fulfillment/pricing';
import { retryPayment } from '../payments/retry';
import { readWithin } from './budget';
import { admitWithin, settleAdmissions } from './checkout';
import { getIntent, intentViewById, listIntents, recentIntents, type IntentView } from './intents';
import { cancelByCustomer } from './lifecycle';
import { acceptOrder, answerLeftover, declineOrder, listMakerQueue, makerOrderView, requireMakerOrderAccess } from './maker-actions';
import { cancelByMaker } from './maker-cancel';
import { PreviewBody, previewCheckout } from './offers';
import { registerCheckout, SubmitBody, type RegisteredCheckout } from './registration';
import { getOrder, lockOrder, type OrderRow } from './repo';
import { hexDigest, uuid } from './validation';
import { startDelivery } from './delivery';
import { registerAmendmentRoutes } from './amendments';
import { registerInquiryRoutes } from './inquiries';
import { registerMessageRoutes } from './messages';
import { registerQuoteRoutes } from './quotes';
import { orderView } from './view';

const versionBody = z.strictObject({ expectedVersion: z.number().int().positive() });
const retryBody = z.strictObject({ paymentMethodRef: z.string().trim().min(3).max(255).optional() });
const declineBody = versionBody.extend({ reason: z.string().trim().min(1).max(300) });
const pageQuery = z.strictObject({ cursor: z.string().max(80).optional(), limit: z.coerce.number().int().min(1).max(50).optional() });
const suggestionBody = z.strictObject({
  address: DeliveryAddress,
  handling: z.strictObject({
    category: z.string().trim().min(1).max(60), trays: z.number().int().min(0).max(1000), loadingMinutes: z.number().int().min(0).max(1440), specialSpace: z.boolean(),
  }).optional(),
});
const recentQuery = z.strictObject({ digest: hexDigest });

function submissionReply(view: IntentView, flags: Pick<RegisteredCheckout, 'claimedBy' | 'equivalent'>) {
  const result = { ...view, ...flags };
  if (view.status === 'processing') return { status: 202, body: result };
  if (view.status === 'complete' && !view.orders.length && !flags.equivalent) {
    return { status: 409, body: { error: { ...result, code: 'checkout_rejected', messageKey: 'errors.checkout_rejected' } } };
  }
  return { status: flags.equivalent || !view.orders.length ? 200 : 201, body: result };
}

// Historical receipts predate the maker payment projection. Allow only public
// payment fields, keeping the original command's state and timestamps.
const savedMakerOrder = z.looseObject({
  id: uuid,
  totals: z.looseObject({ totalMinor: z.int() }),
  payment: z.object({
    attempts: z.array(z.object({ attemptNo: z.int(), status: z.string(), failureCode: z.string().nullable() })),
    refunds: z.array(z.object({
      amountMinor: z.int(), status: z.string(), reason: z.string(), settledAt: z.string().nullable(),
    })),
  }),
});
const savedAcceptance = z.object({ operationId: z.string(), operationUrl: z.string(), order: savedMakerOrder });

async function makerReplay(tx: Tx, { id: orderId, totalMinor }: OrderRow, verb: string, body: unknown) {
  const envelope = verb === 'order.accept' ? savedAcceptance.parse(body) : null;
  const order = envelope?.order ?? savedMakerOrder.parse(body);
  if (order.id !== orderId) throw err.notFound('order_not_found');

  // Resolve only immutable return links for attempts already successful in the
  // snapshot. A subsequent late success cannot erase a saved failure.
  const { attempts, refunds } = order.payment;
  const successes = attempts.filter(a => a.status === 'succeeded').map(a => a.attemptNo);
  const returns = successes.length ? (await tx.query<{ attemptNo: number; reason: string; amountMinor: number }>(
    `SELECT a.attempt_no AS "attemptNo", r.reason, r.amount_minor AS "amountMinor"
     FROM payment_attempts a JOIN refund_reservations r
       ON r.payment_attempt_id = a.id AND r.seller_order_id = a.seller_order_id
       AND r.remedy_key = 'return-capture:' || a.id::text
     WHERE a.seller_order_id = $1 AND a.attempt_no = ANY($2::int[])`, [orderId, successes],
  )).rows : [];
  // Return-only reasons are distinct from funded refunds. Consume no more
  // than one saved refund per link, even when several have the same amount.
  const visibleRefunds = [...refunds];
  for (const pair of returns) {
    const index = visibleRefunds.findIndex(f => f.reason === pair.reason && f.amountMinor === pair.amountMinor);
    if (index >= 0) visibleRefunds.splice(index, 1);
  }
  const payment = {
    attempts: attempts.filter(a => !returns.some(r => r.attemptNo === a.attemptNo))
      // The price as it was bought, which is what these attempts were for. The saved totals may be those of a later change.
      .map(a => ({ ...a, providerRef: null, amountMinor: totalMinor })),
    refunds: visibleRefunds,
  };
  const receipt = { ...order, payment };
  return envelope ? { ...envelope, order: receipt } : receipt;
}

function makerCommand<S extends z.ZodTypeAny>(
  deps: AppDeps, verb: string, schema: S,
  act: (ctx: TxContext, orderId: string, body: z.infer<S>, params: Record<string, string>) => Promise<CommandResult>,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const result = await executeCommand(deps, req, verb, schema, (ctx, { params, body }) =>
      act(ctx, uuid.parse(params.orderId), body, params));
    let response = result.body;
    if (result.replayed) {
      // The idempotent command can replay without invoking the action's authority check.
      const orderId = uuid.parse((req.params as { orderId: string }).orderId);
      const personId = requirePerson(req);
      response = await withTx(deps.pool, async (tx) => {
        const order = await lockOrder(tx, orderId);
        await requireMakerOrderAccess(tx, personId, order, 'share');
        return makerReplay(tx, order, verb, result.body);
      });
    }
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed))
      .header('cache-control', 'no-store').send(response);
  };
}

export const orderRoutes: RouteModule = (app, deps) => {
  registerInquiryRoutes(app, deps);
  registerMessageRoutes(app, deps);
  registerQuoteRoutes(app, deps);
  registerAmendmentRoutes(app, deps);
  app.post('/v1/checkout/preview', async (req, reply) => {
    requirePerson(req);
    const asked = PreviewBody.safeParse(req.body ?? {}); // a bad body is refused by the command below
    const located = asked.success ? await locateAhead(deps, asked.data.sellers) : deps;
    return command(deps, 'checkout.preview', PreviewBody, async (ctx, { body }) => ok(await previewCheckout({ ...ctx, deps: located }, body)))(req, reply);
  });
  app.addHook('onClose', async () => { await settleAdmissions(); });

  app.post('/v1/checkouts', async (req, reply) => {
    const registered = await executeCommand(deps, req, 'checkout.submit', SubmitBody, (ctx, { body }) => registerCheckout(ctx, body));
    const deadline = performance.now() + ORDER_POLICY.inlineAdmissionMs;
    const { receipt, childIds, claimedBy, equivalent } = registered.body as RegisteredCheckout;
    let view = receipt;
    if (receipt.status === 'processing') {
      const finished = await admitWithin(deps, receipt.sessionId, childIds, Math.max(0, deadline - performance.now()));
      if (finished) view = await readWithin(deps.pool, deadline, (client) => intentViewById(client, receipt.sessionId)) ?? receipt;
    }
    const result = submissionReply(view, { claimedBy, equivalent });
    return reply.code(result.status).header('idempotent-replayed', String(registered.replayed))
      .header('cache-control', 'no-store').header('location', view.lookup).send(result.body);
  });

  app.get('/v1/checkout-intents', query(deps, async ({ tx, actor, now }, input) => ({
    ...(await listIntents(tx, actor.personId, pageQuery.parse(input.query))), serverNow: now,
  })));
  app.get('/v1/checkout-intents/recent', query(deps, async ({ tx, actor, now }, input) =>
    recentIntents(tx, actor.personId, recentQuery.parse(input.query).digest, now)));
  app.get('/v1/checkout-intents/:clientIntentId', query(deps, async ({ tx, actor }, { params }) =>
    getIntent(tx, actor.personId, uuid.parse(params.clientIntentId))));

  app.get('/v1/orders', query(deps, async ({ tx, actor, now }) => {
    const ids = await tx.query<{ id: string }>(
      'SELECT id FROM seller_orders WHERE customer_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50', [actor.personId],
    );
    const orders = [];
    for (const { id } of ids.rows) orders.push(await orderView(tx, await getOrder(tx, id), 'customer', now));
    return { orders };
  }));
  app.get('/v1/orders/:orderId', query(deps, async ({ tx, actor, now }, { params }) => {
    const order = await getOrder(tx, uuid.parse(params.orderId));
    if (order.customerId === actor.personId) return orderView(tx, order, 'customer', now);
    await requireMakerOrderAccess(tx, actor.personId, order);
    return makerOrderView(tx, order, now);
  }));
  app.post('/v1/orders/:orderId/cancel', command(deps, 'order.cancel', versionBody, async (ctx, { params, body }) => {
    const order = await cancelByCustomer(ctx, { orderId: uuid.parse(params.orderId), expectedVersion: body.expectedVersion });
    return ok(await orderView(ctx.tx, order, 'customer', ctx.deps.clock.now()));
  }));
  app.post('/v1/orders/:orderId/payment-retry', command(deps, 'order.payment_retry', retryBody, async (ctx, { params, body }) => {
    const { order, operationId } = await retryPayment(ctx, { orderId: uuid.parse(params.orderId), paymentMethodRef: body.paymentMethodRef });
    return accepted({ operationId, operationUrl: `/v1/operations/${operationId}`,
      order: await orderView(ctx.tx, order, 'customer', deps.clock.now()) });
  }));

  app.get('/v1/maker/orders', query(deps, async ({ tx, actor }) => {
    const maker = await requireOwnMaker(tx, actor, 'share');
    return { orders: await listMakerQueue(tx, maker.id, deps.clock.now()) };
  }));
  app.post('/v1/orders/:orderId/start-delivery', makerCommand(deps, 'delivery.start', versionBody, async (ctx, orderId, body) => {
    const order = await startDelivery(ctx, orderId, body.expectedVersion);
    return ok(await makerOrderView(ctx.tx, order, ctx.deps.clock.now()));
  }));
  /** Advice for the maker, who sets the price. Stores nothing, so it is not an idempotent command. */
  app.post('/v1/maker/delivery-price-suggestion', async (req, reply) => {
    const personId = requirePerson(req);
    const result = await suggestDeliveryPrice(deps as PricingDeps, personId, suggestionBody.parse(req.body ?? {}));
    return reply.header('cache-control', 'no-store').send(result);
  });
  app.post('/v1/orders/:orderId/accept', makerCommand(deps, 'order.accept', versionBody, async (ctx, orderId, body) => {
    const { order, operationId } = await acceptOrder(ctx, { orderId, expectedVersion: body.expectedVersion });
    return accepted({
      operationId, operationUrl: `/v1/operations/${operationId}`, order: await makerOrderView(ctx.tx, order, deps.clock.now()),
    });
  }));
  app.post('/v1/orders/:orderId/decline', makerCommand(deps, 'order.decline', declineBody, async (ctx, orderId, body) => {
    const order = await declineOrder(ctx, { orderId, ...body });
    return ok(await makerOrderView(ctx.tx, order, deps.clock.now()));
  }));
  app.post('/v1/orders/:orderId/maker-cancel', makerCommand(deps, 'order.maker_cancel', declineBody.extend({
    reason: declineBody.shape.reason.refine((reason) => !reason.includes('\0')),
    disposition: z.enum(['return_to_stock', 'waste']),
  }), async (ctx, orderId, body) => {
    const order = await cancelByMaker(ctx, { orderId, ...body });
    return ok(await makerOrderView(ctx.tx, order, deps.clock.now()));
  }));
  app.post('/v1/orders/:orderId/revisions/:revisionId/leftover', makerCommand(deps, 'order.change_leftover', z.strictObject({
    disposition: z.enum(['return_to_stock', 'waste']),
  }), async (ctx, orderId, body, params) => {
    const order = await answerLeftover(ctx, { orderId, revisionId: uuid.parse(params.revisionId), ...body });
    return ok(await makerOrderView(ctx.tx, order, ctx.deps.clock.now()));
  }));
  app.get('/v1/operations/:operationId', query(deps, async ({ tx, actor }, { params }) => {
    const id = uuid.parse(params.operationId);
    const operation = await getOperationFor(tx, id, actor.personId);
    if (operation.kind === 'order.payment') {
      const scoped = await tx.query(
        `SELECT 1 FROM operations op
         JOIN seller_orders o ON o.id = op.subject_id
         JOIN makers m ON m.id = o.maker_id
         WHERE op.id = $1 AND (o.customer_id = $2 OR
           (m.person_id = $2 AND m.market_id = o.market_id AND o.response_deadline_at IS NOT NULL AND o.status <> 'held'))`,
        [id, actor.personId],
      );
      if (!scoped.rowCount) throw err.notFound('operation_not_found');
    }
    return operation;
  }));
};
