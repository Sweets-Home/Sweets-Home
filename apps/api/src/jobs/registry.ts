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
