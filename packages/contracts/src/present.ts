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

export function presentOrder(order: Order, viewer: 'customer' | 'maker'): OrderPresentation {
  const p = (titleKey: string, detailKey: string, tone: Tone, countdown: OrderPresentation['countdown'] = null): OrderPresentation =>
    ({ titleKey, detailKey, tone, countdown, actions: order.nextActions, announceKey: titleKey });
  const d = order.deadlines;
  if (order.status === 'accepted' && order.cancellationRequested) return p('order.title.cancel_requested', 'order.detail.cancel_requested', 'waiting');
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
          : p('order.title.payment_action_customer', 'order.detail.waiting_customer_retry', 'waiting', countdown);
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
      const charge = chargeStatus(order);
      if (charge.key === 'charge.refunded') return p('order.title.canceled', 'order.detail.cancel_refunded', 'problem');
      if (charge.key === 'charge.charged') {
        const hasOutstandingReturn = order.cancellationRequested || order.payment.refunds.some(({ status }) => status !== 'settled');
        if (hasOutstandingReturn && (charge.amountMinor ?? 0) > 0) {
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

/** What this one seller order has actually cost the customer. Nothing is charged before that maker accepts. */
export function chargeStatus(order: Order): { key: 'charge.not_yet' | 'charge.charged' | 'charge.refunded' | 'charge.none'; amountMinor: number | null } {
  const successful = order.payment.attempts.filter((attempt) => attempt.status === 'succeeded');
  const chargedMinor = successful.reduce((sum, attempt) => sum + attempt.amountMinor, 0);
  const refundedMinor = order.payment.refunds.filter((r) => r.status === 'settled').reduce((s, r) => s + r.amountMinor, 0);
  if (refundedMinor > 0 && refundedMinor >= chargedMinor && successful.length > 0) {
    return { key: 'charge.refunded', amountMinor: refundedMinor };
  }
  if (successful.length > 0) return { key: 'charge.charged', amountMinor: chargedMinor - refundedMinor };
  if (order.status === 'canceled' || order.status === 'declined' || order.status === 'expired') return { key: 'charge.none', amountMinor: null };
  return { key: 'charge.not_yet', amountMinor: null };
}

/** What the whole basket has actually cost: only accepted and paid makers count, less settled refunds (p.8). */
export function totalChargedMinor(orders: readonly Order[]): number {
  return orders.reduce((sum, o) => {
    const c = chargeStatus(o);
    return c.key === 'charge.charged' ? sum + (c.amountMinor ?? 0) : sum;
  }, 0);
}
