import { z } from 'zod';
import { withTx, type Tx } from '../../db/pool';
import { ok, query, requirePerson } from '../../http/command';
import { queueHealth } from '../../ops/queue-health';
import { DomainError, err } from '../../platform/errors';
import { runIdempotent } from '../../platform/idempotency';
import type { RouteModule } from '../../routes';
import { loadActor, lockActorAuthority, requireAnyRole } from '../identity/actor';
import { isAdmissionBusy, setAdmissionTimeouts, withAdmissionTransaction } from '../orders/checkout';
import { requireMakerOrderAccess } from '../orders/maker-actions';
import { getOrder, lockOrder } from '../orders/repo';
import { uuid } from '../orders/validation';
import { approvalScope, decideApproval, proposalRoles, proposeApproval, requireApprovalScope, verifyDecisionReceipt } from './approvals';
import { requireCurrentCheckoutOps, resolveCheckoutAttention } from './checkout-recovery';
import { reviewPaymentOperations } from './inbox';
import { jobAdminRoles, requeueDeadJob } from './jobs-admin';
import { confirmMissingItem } from './remedies';
import { staffCommand } from './scoped-command';
import { orderTimeline, timelineRoles } from './timeline';

const marketQuery = z.strictObject({ marketId: uuid, view: z.literal('finance').optional() });
const reason = z.string().trim().min(1).max(500);
const admit = z.strictObject({ marketId: uuid, reason: reason.optional() });
const customerReason = z.string().trim().min(1).superRefine((value, context) => {
  if (value.length > 500) {
    context.addIssue({ code: 'too_big', origin: 'string', maximum: 500, inclusive: true });
    return;
  }

  // In Unicode mode, this range matches unpaired surrogate halves and leaves paired characters intact.
  if (value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
    context.addIssue({ code: 'custom' });
  }
});
const reject = z.strictObject({ marketId: uuid, reason, customerReason: customerReason.optional() });
const staffReason = z.string().trim().min(3).max(500).refine((value) => !value.includes('\0'));
const proposeBody = z.strictObject({ orderId: uuid, amountMinor: z.number().int().positive().max(2_147_483_647), reason: staffReason });
const decisions = z.strictObject({
  termsHash: z.string().min(1).max(128).refine((value) => !value.includes('\0')),
  decision: z.enum(['approve', 'reject']),
});

export const operationsRoutes: RouteModule = (app, deps) => {
  const unlocked = async (tx: Tx, personId: string) => {
    const now = deps.clock.now();
    return { actor: await loadActor(tx, personId, now), now };
  };
  const current = (tx: Tx, personId: string) => lockActorAuthority(tx, personId, () => deps.clock.now());
  const permission = (tx: Tx, personId: string, initial: boolean) => initial ? unlocked(tx, personId) : current(tx, personId);

  app.get('/v1/ops/health/queues', query(deps, async ({ tx, actor, now }) => {
    requireAnyRole(actor, ['OWN', 'FIN'], null);
    return queueHealth(tx, now);
  }));

  app.get('/v1/ops/payment-review', async (req, reply) => {
    const personId = requirePerson(req);
    const { marketId, view } = marketQuery.parse(req.query);
    const body = await withTx(deps.pool, async (tx) => {
      const { actor, now } = await unlocked(tx, personId);
      const review = await reviewPaymentOperations(tx, actor, marketId, now, view);
      review.authorize((await current(tx, personId)).actor);
      return review.body;
    });
    return reply.header('cache-control', 'no-store').send(body);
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

  app.get('/v1/ops/orders/:orderId/timeline', query(deps, async ({ tx, actor }, { params }) => {
    const timeline = await orderTimeline(tx, actor, uuid.parse(params.orderId));
    requireAnyRole((await current(tx, actor.personId)).actor, timelineRoles, timeline.marketId);
    return timeline;
  }));

  for (const [path, action] of [['manual-refunds', 'manual_refund'], ['goodwill-credits', 'goodwill_credit']] as const) {
    app.post(`/v1/ops/approvals/${path}`, staffCommand(deps, `approval.propose_${action}`, proposeBody,
      async (tx, personId, { body }, mode) => {
        const order = await getOrder(tx, body.orderId);
        const granted = await permission(tx, personId, mode === 'initial');
        requireAnyRole(granted.actor, proposalRoles, order.marketId);
        return granted;
      },
      (tx, authorize, { body }) => proposeApproval(tx, authorize, { ...body, action })));
  }

  app.post('/v1/ops/approvals/:requestId/decisions', staffCommand(deps, 'approval.decide', decisions,
    async (tx, personId, { params, body }, mode, receipt) => {
      const requestId = uuid.parse(params.requestId);
      const target = await approvalScope(tx, requestId);
      if (mode === 'receipt' && receipt?.statusCode === 200) {
        requireApprovalScope((await unlocked(tx, personId)).actor, target.marketId);
        return verifyDecisionReceipt(tx, personId, target.marketId, requestId, body.termsHash, () => current(tx, personId));
      }
      const granted = await permission(tx, personId, mode === 'initial');
      requireApprovalScope(granted.actor, target.marketId);
      return granted;
    },
    (tx, authorize, { params, body }) => decideApproval(tx, authorize, { requestId: uuid.parse(params.requestId), ...body })));

  app.post('/v1/orders/:orderId/missing-items', staffCommand(deps, 'remedy.missing_item', z.strictObject({ lineId: uuid }),
    async (tx, personId, { params }, mode) => {
      const orderId = uuid.parse(params.orderId);
      const order = await (mode === 'initial' ? getOrder(tx, orderId) : lockOrder(tx, orderId));
      await requireMakerOrderAccess(tx, personId, order, mode === 'initial' ? undefined : 'share');
      return unlocked(tx, personId);
    },
    async (tx, authorize, { params, body }) => {
      const orderId = uuid.parse(params.orderId);
      const { actor } = await authorize();
      return ok(await confirmMissingItem(tx, actor.personId, () => deps.clock.now(), { orderId, ...body }));
    }));

  app.post('/v1/ops/jobs/:jobId/requeue', staffCommand(deps, 'job.requeue', z.strictObject({ reason: staffReason }),
    async (tx, personId, { params }, mode) => {
      uuid.parse(params.jobId);
      const granted = await permission(tx, personId, mode === 'initial');
      requireAnyRole(granted.actor, jobAdminRoles, null);
      return granted;
    },
    async (tx, authorize, { params, body }) => ok(await requeueDeadJob(tx, authorize, { jobId: uuid.parse(params.jobId), ...body }))));
};
