import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../src/config';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { createPaymentProvider } from '../../src/platform/payment-factory';

const { createStripe } = vi.hoisted(() => ({ createStripe: vi.fn() }));
vi.mock('../../src/modules/payments/stripe-provider', () => ({ StripePaymentProvider: { create: createStripe } }));

const config: Config = {
  APP_ENV: 'test', DATABASE_URL: 'postgres://unused', DEV_TOKEN_SECRET: 'fixture', HANDOFF_CODE_SECRET: 'fixture',
  PAYMENT_PROVIDER: 'fake', BUILD_ID: 'fixture', CORS_ORIGINS: '',
};
const clock = { now: () => new Date('2026-12-08T15:00:00Z') };

describe('payment provider factory', () => {
  beforeEach(() => createStripe.mockReset());

  it('keeps fake mode in process without constructing Stripe', async () => {
    await expect(createPaymentProvider(config, clock)).resolves.toBeInstanceOf(FakePaymentProvider);
    expect(createStripe).not.toHaveBeenCalled();
  });

  it('constructs the Stripe sandbox provider only with configured test credentials', async () => {
    const provider = { name: 'stripe', account: 'acct_fixture', environment: 'test' };
    createStripe.mockResolvedValueOnce(provider);
    await expect(createPaymentProvider({ ...config, PAYMENT_PROVIDER: 'stripe', APP_ENV: 'sandbox',
      STRIPE_SECRET_KEY: 'sk_test_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture' }, clock)).resolves.toBe(provider);
    expect(createStripe).toHaveBeenCalledExactlyOnceWith('sk_test_fixture', 'whsec_fixture');
  });

  it('fails closed for unsupported environments and absent or live Stripe settings', async () => {
    await expect(createPaymentProvider({ ...config, APP_ENV: 'production' } as unknown as Config, clock)).rejects.toThrow(/environments/);
    await expect(createPaymentProvider({ ...config, PAYMENT_PROVIDER: 'stripe' }, clock)).rejects.toThrow(/requires/);
    await expect(createPaymentProvider({ ...config, PAYMENT_PROVIDER: 'stripe',
      STRIPE_SECRET_KEY: 'sk_live_fixture', STRIPE_WEBHOOK_SECRET: 'whsec_fixture' }, clock)).rejects.toThrow(/test-mode/);
    expect(createStripe).not.toHaveBeenCalled();
  });
});
