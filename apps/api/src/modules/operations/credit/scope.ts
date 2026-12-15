import { z } from 'zod';
import { isSandboxEnvironment } from '../../../config';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import type { AppDeps } from '../../../worker-deps';
import { uuid } from '../../orders/validation';

export const marketFields = { marketId: uuid, currency: z.literal('USD') };
export const marketScope = z.strictObject(marketFields);

export function requireSandbox(deps: Pick<AppDeps, 'config' | 'payments'>) {
  if (!isSandboxEnvironment(deps.config.APP_ENV) || deps.config.PAYMENT_PROVIDER !== 'fake'
    || deps.payments.name !== 'fake' || deps.payments.environment !== 'test'
    || deps.config.RESTORE_FENCE === '1') throw err.unavailable('credit_unavailable');
}

export async function requireMarket(tx: Tx, marketId: string, purchase = false) {
  const result = await tx.query(
    `SELECT 1 FROM markets WHERE id=$1 AND currency='USD'
       AND (NOT $2::boolean OR (state='active' AND checkout_enabled)) FOR SHARE`, [marketId, purchase]);
  if (!result.rowCount) throw err.notFound('credit_market_unavailable');
}
