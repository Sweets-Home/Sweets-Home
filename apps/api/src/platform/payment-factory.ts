import { isSandboxEnvironment, type Config } from '../config';
import { FakePaymentProvider } from '../modules/payments/fake-provider';
import type { PaymentProvider } from '../modules/payments/provider';
import type { Clock } from './clock';

export async function createPaymentProvider(config: Config, clock: Clock): Promise<PaymentProvider> {
  if (!isSandboxEnvironment(config.APP_ENV)) throw new Error('Only sandbox and test payment environments are supported');
  if (config.PAYMENT_PROVIDER === 'fake') return new FakePaymentProvider({ now: () => clock.now() });
  throw new Error('PAYMENT_PROVIDER=stripe is enabled by Task 16 of this plan');
}
