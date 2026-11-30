import { mergeIntents } from './checkout-once';
import type { CheckoutRejection, CheckoutResult, OrderStatus } from './schemas';

export type CheckoutHistory = Readonly<Record<string, CheckoutResult>>;

export type CheckoutMakerPresentation =
  | { kind: 'order'; makerId: string; orderId: string; status: OrderStatus; totalMinor: number; chargedMinor: number }
  | (CheckoutRejection & { kind: 'rejected'; chargedMinor: 0; labelKey: 'result.rejected' })
  | { kind: 'pending'; makerId: string | null; chargedMinor: 0; labelKey: 'orders.maker_pending' }
  | { kind: 'needs_attention'; makerId: string; chargedMinor: 0; labelKey: 'orders.maker_needs_attention' };

export interface CheckoutPresentation {
  clientIntentId: string;
  status: CheckoutResult['status'];
  claimedBy?: string;
  makers: CheckoutMakerPresentation[];
  totalChargedMinor: number;
}

/** Use with a functional state update so independent revision replies do not replace each other. */
export function applyCheckoutResult(history: CheckoutHistory, result: CheckoutResult): CheckoutHistory {
  const previous = Object.hasOwn(history, result.clientIntentId) ? history[result.clientIntentId] : undefined;
  if (previous && result.status === 'processing' && previous.status !== 'processing') return history;
  if (previous?.status === 'complete' && result.status === 'needs_attention') return history;
  return { ...history, [result.clientIntentId]: result };
}

export function presentCheckoutResult(result: CheckoutResult): CheckoutPresentation {
  return {
    clientIntentId: result.clientIntentId,
    status: result.status,
    ...(result.claimedBy && { claimedBy: result.claimedBy }),
    makers: [
      ...result.orders.map((order) => ({
        kind: 'order' as const, makerId: order.makerId, orderId: order.sellerOrderId,
        status: order.currentStatus ?? order.status, totalMinor: order.totalMinor, chargedMinor: order.chargedMinor,
      })),
      ...result.rejected.map((entry) => ({ ...entry, kind: 'rejected' as const, chargedMinor: 0 as const, labelKey: 'result.rejected' as const })),
      ...result.pendingMakers.map((makerId) => ({ makerId, kind: 'pending' as const, chargedMinor: 0 as const, labelKey: 'orders.maker_pending' as const })),
      ...(result.needsAttention ?? []).map((entry) => ({
        ...entry, kind: 'needs_attention' as const, labelKey: 'orders.maker_needs_attention' as const,
      })),
    ],
    totalChargedMinor: result.orders.reduce((sum, order) => sum + order.chargedMinor, 0),
  };
}

export function presentCheckoutHistory(history: CheckoutHistory, clientIntentId: string): CheckoutPresentation | null {
  if (!Object.hasOwn(history, clientIntentId)) return null;
  const others = Object.values(history).filter((result) => result.clientIntentId !== clientIntentId);
  return presentCheckoutResult(mergeIntents([history[clientIntentId], ...others]));
}
