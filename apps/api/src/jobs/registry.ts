import type { JobHandler } from '../platform/jobs';
import { handleCheckoutAdmit } from '../modules/orders/checkout';
import { handleReleaseBuffer } from '../modules/orders/lifecycle';
import { handleResponseExpiry } from '../modules/orders/maker-actions';
import { handleProviderEvent } from '../modules/payments/events';
import { handlePaymentReconcile, handlePaymentStart } from '../modules/payments/jobs';
import { handleRefundSend } from '../modules/payments/refunds';
import { handleRetryExpiry } from '../modules/payments/retry';
import { handleApprovalExecution } from '../modules/operations/approvals';
import { handleCaseDeadline } from '../modules/operations/cases/deadlines';
import { handlePayoutSend } from '../platform/payout-worker';
import { handleTierPolicyNotices } from '../modules/markets/tier-policy';
import { handleInquiryReplyDeadline } from '../modules/orders/inquiries';
import { handleChangeExpiry, handleExtrasRelease } from '../modules/orders/amendments';

/** Job kind -> handler. Each module task adds its entries here. */
export const jobHandlers: Record<string, JobHandler> = {
  'order.release_buffer': handleReleaseBuffer,
  'checkout.admit': handleCheckoutAdmit,
  'order.response_expiry': handleResponseExpiry,
  'payment.start': handlePaymentStart,
  'payment.reconcile': handlePaymentReconcile,
  'provider_event.process': handleProviderEvent,
  'refund.send': handleRefundSend,
  'order.retry_expiry': handleRetryExpiry,
  'approval.execute': handleApprovalExecution,
  'case.deadline': handleCaseDeadline,
  'payout.send': handlePayoutSend,
  'tier_policy.notify': handleTierPolicyNotices,
  'inquiry.reply_deadline': handleInquiryReplyDeadline,
  'order.change_expiry': handleChangeExpiry,
  'order.change_extras_release': handleExtrasRelease,
};

import { handleQualification } from '../modules/ledger/tiers/events';
import { handleWeekClose } from '../modules/ledger/tiers/close';
import { trustHandlers } from '../modules/operations/trust/refresh';
import { fakeSandboxEnabled } from '../sandbox/offset-clock';

function sandboxProjection(handler: JobHandler): JobHandler {
  return async (job, deps, lease) => {
    if (!fakeSandboxEnabled(deps.config)) throw new Error('Projection execution fenced');
    // Load only after the restore check. The restore adapter also advertises fake/test.
    const { FakePaymentProvider } = await import('../modules/payments/fake-provider');
    if (!(deps.payments instanceof FakePaymentProvider)) throw new Error('Projection execution fenced');
    await handler(job, deps, lease);
  };
}

// Registration only. Every worker must know these kinds before any producer starts.
Object.assign(jobHandlers, {
  'tier.qualify': sandboxProjection(handleQualification),
  'tier.close': sandboxProjection(handleWeekClose),
  'trust.refresh': sandboxProjection(trustHandlers['trust.refresh']),
  'trust.sweep': sandboxProjection(trustHandlers['trust.sweep']),
});

import { handleRevisionReview, handleRevisionSettle } from '../modules/payments/revision-jobs';

Object.assign(jobHandlers, { 'revision.settle': handleRevisionSettle, 'revision.review': handleRevisionReview });

import { handleRevisionBacklog } from '../modules/payments/revision-jobs';

Object.assign(jobHandlers, { 'revision.backlog': handleRevisionBacklog });

import { handleWindowExpiry } from '../modules/orders/reschedule';

Object.assign(jobHandlers, { 'order.window_expiry': handleWindowExpiry });

import { subscriptionHandlers } from '../platform/subscriptions';

Object.assign(jobHandlers, subscriptionHandlers);

import { handleFoodExpiry, handleWait } from '../modules/handoff/wait-jobs';

Object.assign(jobHandlers, { 'handoff.wait': handleWait, 'handoff.food_expiry': handleFoodExpiry });
