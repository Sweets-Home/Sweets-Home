import { isSandboxEnvironment, type Config } from '../config';
import { FakePaymentProvider } from '../modules/payments/fake-provider';
import type { PaymentProvider } from '../modules/payments/provider';
import type { Clock } from './clock';

export async function createPaymentProvider(config: Config, clock: Clock): Promise<PaymentProvider> {
  if (!isSandboxEnvironment(config.APP_ENV)) throw new Error('Only sandbox and test payment environments are supported');
  if (config.PAYMENT_PROVIDER === 'fake') return new FakePaymentProvider({ now: () => clock.now() });
  const { STRIPE_SECRET_KEY: secretKey, STRIPE_WEBHOOK_SECRET: webhookSecret } = config;
  if (!secretKey || !webhookSecret) throw new Error('PAYMENT_PROVIDER=stripe requires both Stripe credentials');
  if (!secretKey.startsWith('sk_test_')) throw new Error('Only Stripe test-mode keys are permitted');
  const { StripePaymentProvider } = await import('../modules/payments/stripe-provider');
  return StripePaymentProvider.create(secretKey, webhookSecret);
}
