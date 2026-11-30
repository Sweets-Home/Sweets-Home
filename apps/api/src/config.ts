import { z } from 'zod';

const Env = z.object({
  APP_ENV: z.enum(['sandbox', 'test']),
  DATABASE_URL: z.string().min(1),
  DEV_TOKEN_SECRET: z.string().min(32),
  HANDOFF_CODE_SECRET: z.string().min(16),
  PAYMENT_PROVIDER: z.enum(['fake', 'stripe']),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  BUILD_ID: z.string().default('local'),
  // R2: browser origins are owned by this server plan; clients never edit this file.
  CORS_ORIGINS: z.string().default('http://localhost:3200,http://localhost:8081'),
});

export type Config = z.infer<typeof Env>;

export function isSandboxEnvironment(environment: unknown): environment is Config['APP_ENV'] {
  return environment === 'sandbox' || environment === 'test';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const config = Env.parse(cleaned);
  if (config.STRIPE_SECRET_KEY && !config.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    throw new Error('Only Stripe test-mode keys are permitted in this build (sk_test_...)');
  }
  if (config.PAYMENT_PROVIDER === 'stripe' && (!config.STRIPE_SECRET_KEY || !config.STRIPE_WEBHOOK_SECRET)) {
    throw new Error('PAYMENT_PROVIDER=stripe requires STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET');
  }
  return config;
}
