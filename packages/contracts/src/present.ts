import type { NextAction, Order } from './schemas';

export type Tone = 'waiting' | 'action' | 'success' | 'problem';
export interface OrderPresentation {
  titleKey: string;
  detailKey: string;
  tone: Tone;
  countdown: { untilIso: string; labelKey: string } | null;
  actions: NextAction[];
  /** Announced once to assistive technology when it changes, never per second. */
  announceKey: string;
}

const closedOrderStatuses = new Set<Order['status']>(['canceled', 'declined', 'expired']);
const unresolvedPaymentStatuses = new Set(['processing', 'unknown', 'action_required']);

export function presentOrder(order: Order, viewer: 'customer' | 'maker'): OrderPresentation {
  const closed = closedOrderStatuses.has(order.status);
  const p = (titleKey: string, detailKey: string, tone: Tone, countdown: OrderPresentation['countdown'] = null): OrderPresentation =>
    ({ titleKey, detailKey, tone, countdown, actions: closed || order.cancellationRequested ? [] : order.nextActions, announceKey: titleKey });
  const d = order.deadlines;
  if (order.status === 'accepted' && order.cancellationRequested) return p('order.title.cancel_requested', 'order.detail.cancel_requested', 'waiting');
  const closedCharge = closed ? chargeStatus(order) : null;
  if (closedCharge?.key === 'charge.verifying') {
    return p(`order.title.${order.status}`, 'order.detail.closed_payment_verifying', 'waiting');
  }
  switch (order.status) {
    case 'held':
      return p('order.title.submitted', 'order.detail.free_cancel_buffer', 'waiting', { untilIso: d.bufferEndsAt, labelKey: 'countdown.free_cancel_buffer' });
    case 'maker_pending': {
      const countdown = d.responseDeadlineAt ? { untilIso: d.responseDeadlineAt, labelKey: 'countdown.maker_reply' } : null;
      return viewer === 'maker'
        ? p('order.title.new_request', 'order.detail.reply_by', 'action', countdown)
        : p('order.title.waiting_for_maker', 'order.detail.free_cancel_until_confirmed', 'waiting', countdown);
    }
    case 'accepted': {
      if (order.paymentStatus === 'definite_failure') {
        const countdown = d.retryDeadlineAt ? { untilIso: d.retryDeadlineAt, labelKey: 'countdown.retry_payment' } : null;
        return viewer === 'customer'
          ? p('order.title.payment_failed', 'order.detail.retry_window', 'action', countdown)
          : p('order.title.payment_failed_customer', 'order.detail.waiting_customer_retry', 'waiting', countdown);
      }
      if (order.paymentStatus === 'action_required') {
        const countdown = d.retryDeadlineAt ? { untilIso: d.retryDeadlineAt, labelKey: 'countdown.payment_action' } : null;
        return viewer === 'customer'
          ? p('order.title.payment_action_required', 'order.detail.payment_action_required', 'action', countdown)
          : p('order.title.payment_action_customer', 'order.detail.waiting_customer_bank_verification', 'waiting', countdown);
      }
      if (order.paymentStatus === 'unknown') return p('order.title.payment_verifying', 'order.detail.payment_verifying', 'waiting');
      return p('order.title.payment_processing', 'order.detail.payment_processing', 'waiting');
    }
    case 'confirmed':
      return viewer === 'customer'
        ? p('order.title.confirmed', 'order.detail.show_code_at_pickup', 'success')
        : p('order.title.confirmed_maker', 'order.detail.enter_code', 'action');
    case 'completed':
      return p('order.title.completed', 'order.detail.completed', 'success');
    case 'canceled': {
      if (closedCharge?.key === 'charge.refunded') return p('order.title.canceled', 'order.detail.cancel_refunded', 'problem');
      if (closedCharge?.key === 'charge.charged') {
        const hasOutstandingReturn = order.cancellationRequested || order.payment.refunds.some(({ status }) => status !== 'settled');
        if (hasOutstandingReturn && (closedCharge.amountMinor ?? 0) > 0) {
          return p('order.title.cancel_requested', 'order.detail.cancel_refund_pending', 'waiting');
        }
        return p('order.title.canceled', 'order.detail.cancel_payment_captured', 'problem');
      }
      return p('order.title.canceled', `order.cancel_reason.${order.cancelReason ?? 'unknown'}`, 'problem');
    }
    case 'declined':
      return p('order.title.declined', 'order.detail.declined', 'problem');
    case 'expired':
      return p('order.title.expired', 'order.detail.expired', 'problem');
  }
}

/** Remaining time measured on the server's clock: serverNow at fetch + device time elapsed since fetch. */
export function remainingMs(untilIso: string, serverNowIso: string, fetchedAtMs: number, deviceNowMs: number): number {
  const elapsed = Math.max(0, deviceNowMs - fetchedAtMs);
  const remaining = Date.parse(untilIso) - Date.parse(serverNowIso) - elapsed;
  return Number.isFinite(remaining) ? Math.max(0, remaining) : 0;
}

export function formatRemaining(ms: number): string {
  const s = Number.isFinite(ms) ? Math.ceil(Math.max(0, ms) / 1000) : 0;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Successful capture and settled returns remain separate from the quoted total and outstanding refunds. */
export function chargeAmounts(order: Order) {
  const successful = order.payment.attempts.filter((attempt) => attempt.status === 'succeeded');
  return {
    hasCapture: successful.length > 0,
    capturedMinor: successful.reduce((sum, attempt) => sum + attempt.amountMinor, 0),
    settledRefundMinor: order.payment.refunds.reduce((sum, refund) => refund.status === 'settled' ? sum + refund.amountMinor : sum, 0),
  };
}

/** The charge amount is net of settled returns. A fully refunded order reports the settled refund amount. */
export function chargeStatus(order: Order): { key: 'charge.not_yet' | 'charge.charged' | 'charge.refunded' | 'charge.none' | 'charge.verifying'; amountMinor: number | null } {
  const { hasCapture, capturedMinor, settledRefundMinor } = chargeAmounts(order);
  if (hasCapture) {
    return settledRefundMinor > 0 && settledRefundMinor >= capturedMinor
      ? { key: 'charge.refunded', amountMinor: settledRefundMinor }
      : { key: 'charge.charged', amountMinor: capturedMinor - settledRefundMinor };
  }
  // The expiry worker suppresses unsent attempts. Provider references may be missing or redacted on unresolved attempts.
  if (order.payment.attempts.some(({ status }) => unresolvedPaymentStatuses.has(status))
    || (order.status === 'accepted' && unresolvedPaymentStatuses.has(order.paymentStatus))) {
    return { key: 'charge.verifying', amountMinor: null };
  }
  if (closedOrderStatuses.has(order.status)) return { key: 'charge.none', amountMinor: null };
  return { key: 'charge.not_yet', amountMinor: null };
}

/** What the whole basket has actually cost: only accepted and paid makers count, less settled refunds (p.8). */
export function totalChargedMinor(orders: readonly Order[]): number {
  return orders.reduce((sum, o) => {
    const c = chargeStatus(o);
    return c.key === 'charge.charged' ? sum + (c.amountMinor ?? 0) : sum;
  }, 0);
}
