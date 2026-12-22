import { z } from 'zod';
import { PAYMENT_POLICY } from '../../policy';
import { LeaseLost, RetryLater, type Job, type JobHandler, type JobLease } from '../../platform/jobs';
import type { AppDeps } from '../../worker-deps';
import { getAttempt, markAttemptUnknown, prepareAttempt, transmitAndApply } from './attempts';

// The platform checks the claim and locks the job before invoking the callback. A wait on
// another row or a publication lock can outlive the lease. Check again in the SAME transaction
// after all local work, including the dispatch marker, before allowing this callback to commit.
export function chargeLease(job: Job, deps: AppDeps, lease: JobLease): JobLease {
  return {
    assertLease: () => lease.assertLease(),
    withLease: write => lease.withLease(async tx => {
      const result = await write(tx);
      const { rows: [claim] } = await tx.query<{ expiry: Date }>(`
        SELECT lease_expires_at AS expiry FROM jobs
        WHERE id=$1 AND status='leased' AND lease_token=$2 AND kind=$3 AND operation_key=$4 AND payload=$5::jsonb`,
      [job.id, job.leaseToken, job.kind, job.operationKey, JSON.stringify(job.payload)]);
      if (!claim || !(deps.clock.now() < claim.expiry)) throw new LeaseLost();
      return result;
    }),
  };
}

const startPayload = z.strictObject({
  orderId: z.uuid(), attemptNo: z.number().int().positive(), operationId: z.uuid(), resolutionId: z.uuid().optional(),
  predecessorId: z.uuid().nullable(), paymentMethodRef: z.string().trim().min(1).max(255).nullish(),
});

export const handlePaymentStart: JobHandler = async (job, jobDeps, claim) => {
  const deps = jobDeps as AppDeps;
  const lease = chargeLease(job, deps, claim);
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

export const handlePaymentReconcile: JobHandler = async (job, jobDeps, claim) => {
  const deps = jobDeps as AppDeps;
  const lease = chargeLease(job, deps, claim);
  const attempt = await getAttempt(deps.pool, z.uuid().parse(job.payload.attemptId));
  const reviewRead = job.operationKey === `payment.commission_review:${attempt.id}`;
  if (!reviewRead && !['reconcile', 'cancel', 'action_complete'].some(kind => job.operationKey === `payment.${kind}:${attempt.id}`)) {
    throw new Error('payment reconciliation job identity does not match its attempt');
  }
  const result = await transmitAndApply(deps, attempt, lease, reviewRead);
  if (job.operationKey === `payment.action_complete:${attempt.id}`) return; // its ordinary reconciliation job owns polling
  if (result === 'unknown' || result === 'pending' || result === 'action_required' || result === 'mismatch') {
    throw new RetryLater('original payment outcome unresolved', PAYMENT_POLICY.reconcileFirstDelayMs);
  }
};
