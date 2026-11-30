import type { Config } from './config';
import { createPool } from './db/pool';
import type { PaymentProvider } from './modules/payments/provider';
import { systemClock, type Clock } from './platform/clock';
import type { Deps } from './platform/deps';
import { createPaymentProvider } from './platform/payment-factory';

export type AppDeps = Deps<PaymentProvider>;

/** Both entrypoints use the same validated provider and clock wiring. */
export async function createWorkerDeps(config: Config, clock: Clock = systemClock): Promise<AppDeps> {
  const payments = await createPaymentProvider(config, clock);
  return { config, clock, payments, pool: createPool(config.DATABASE_URL) };
}
