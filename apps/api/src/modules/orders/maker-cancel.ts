import type { TxContext } from '../../http/command';
import { err } from '../../platform/errors';
import { cancelConfirmed } from '../payments/cancellation-effects';
import { requireMakerOrderAccess } from './maker-actions';
import { lockOrder, type OrderRow } from './repo';

export async function cancelByMaker(ctx: TxContext, input: {
  orderId: string; expectedVersion: number; reason: string; disposition: 'return_to_stock' | 'waste';
}): Promise<OrderRow> {
  const { tx, actor } = ctx;
  const order = await lockOrder(tx, input.orderId);
  await requireMakerOrderAccess(tx, actor.personId, order, 'share');
  if (order.version !== input.expectedVersion) throw err.conflict('stale_version', { version: order.version });
  if (order.status !== 'confirmed') {
    throw err.conflict('maker_cancel_not_available', { status: order.status, ...(order.status === 'completed' ? { supportAction: 'open_case' } : {}) });
  }
  return cancelConfirmed(ctx, order, { role: 'maker', reason: input.reason, disposition: input.disposition });
}
