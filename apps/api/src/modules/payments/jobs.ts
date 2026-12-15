import { z } from 'zod';
import { PAYMENT_POLICY } from '../../policy';
import { RetryLater, type JobHandler } from '../../platform/jobs';
import type { AppDeps } from '../../worker-deps';
import { getAttempt, markAttemptUnknown, prepareAttempt, transmitAndApply } from './attempts';

const startPayload = z.strictObject({
  orderId: z.uuid(), attemptNo: z.number().int().positive(), operationId: z.uuid(), resolutionId: z.uuid().optional(),
  predecessorId: z.uuid().nullable(), paymentMethodRef: z.string().trim().min(1).max(255).nullish(),
});

export const handlePaymentStart: JobHandler = async (job, jobDeps, lease) => {
  const deps = jobDeps as AppDeps;
  const input = startPayload.parse(job.payload);
  const suffix = input.resolutionId ? ':' + input.resolutionId : '';
  if (job.operationKey !== `payment.start:${input.orderId}:${input.attemptNo}${suffix}`) throw new Error('payment job identity does not match its order');
  const attempt = await lease.withLease(tx => prepareAttempt(tx, { ...input, now: deps.clock.now() }, deps));
  if (!attempt) return;
  const result = await transmitAndApply(deps, attempt, lease);
  if (result === 'mismatch') {
    await lease.withLease(tx => markAttemptUnknown(tx, { attemptId: attempt.id, error: 'provider_identity_mismatch', now: deps.clock.now() }));
  }
};

export const handlePaymentReconcile: JobHandler = async (job, jobDeps, lease) => {
  const deps = jobDeps as AppDeps;
  const attempt = await getAttempt(deps.pool, z.uuid().parse(job.payload.attemptId));
  const result = await transmitAndApply(deps, attempt, lease);
  if (job.operationKey === `payment.action_complete:${attempt.id}`) return; // its ordinary reconciliation job owns polling
  if (result === 'unknown' || result === 'pending' || result === 'action_required' || result === 'mismatch') {
    throw new RetryLater('original payment outcome unresolved', PAYMENT_POLICY.reconcileFirstDelayMs);
  }
};
