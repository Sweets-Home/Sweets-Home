import { z } from 'zod';

const Env = z.object({
  APP_ENV: z.enum(['sandbox', 'test']),
  DATABASE_URL: z.string().min(1),
  DEV_TOKEN_SECRET: z.string().min(32),
  HANDOFF_CODE_SECRET: z.string().min(16),
  PAYMENT_PROVIDER: z.enum(['fake', 'stripe']),
  SANDBOX_CASE_REFUNDS: z.enum(['off', 'guard-v1']).optional(),
  RESTORE_FENCE: z.enum(['0', '1']).optional(),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  BUILD_ID: z.string().default('local'),
  // R2: browser origins are owned by this server plan; clients never edit this file.
  CORS_ORIGINS: z.string().default('http://localhost:3200,http://localhost:8081'),
  // The public website, used to build maker share links. An origin only, and HTTPS except on this computer.
  WEB_ORIGIN: z.url({ protocol: /^https?$/ }).refine((v) => URL.canParse(v) && new URL(v).origin === v
    && (v.startsWith('https://') || ['localhost', '127.0.0.1'].includes(new URL(v).hostname)) && !v.includes('*')).optional(),
});

export type Config = z.infer<typeof Env>;

export function isSandboxEnvironment(environment: unknown): environment is Config['APP_ENV'] {
  return environment === 'sandbox' || environment === 'test';
}

/** Both entrypoints must opt into the same guarded deployment. Never infer
 * compatibility from a fake payment setting or an HTTP command alone. */
export function caseRefundDeployment(config: Config): boolean {
  if (config.RESTORE_FENCE === '1' || config.SANDBOX_CASE_REFUNDS !== 'guard-v1') return false;
  const local = URL.canParse(config.DATABASE_URL) ? new URL(config.DATABASE_URL) : undefined;
  if (!isSandboxEnvironment(config.APP_ENV) || config.PAYMENT_PROVIDER !== 'fake'
    || !local || !['postgres:', 'postgresql:'].includes(local.protocol)
    || !['localhost', '127.0.0.1', '[::1]'].includes(local.hostname) || local.search || local.hash) {
    throw new Error('Guarded case refunds require a local fake sandbox');
  }
  // pg reads the decoded path after the leading slash and can default a missing name.
  if (!decodeURI(local.pathname.slice(1)).trim()) {
    throw new Error('Guarded case refunds require an explicit local database name');
  }
  return true;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ''));
  const config = Env.parse(cleaned);
  if (config.STRIPE_SECRET_KEY && !config.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    throw new Error('Only Stripe test-mode keys are permitted in this build (sk_test_...)');
  }
  // Older deployments used a worker-only flag. Honor it as the same full fence in both processes.
  if (cleaned.WORKER_FENCED === 'true') config.RESTORE_FENCE = '1';
  if (config.RESTORE_FENCE === '1') {
    delete config.STRIPE_SECRET_KEY;
    delete config.STRIPE_WEBHOOK_SECRET;
    delete config.SANDBOX_CASE_REFUNDS;
    return config;
  }
  if (caseRefundDeployment(config) && cleaned.HOST && !['127.0.0.1', 'localhost', '::1'].includes(cleaned.HOST)) {
    throw new Error('Guarded case refunds require a loopback API host');
  }
  if (config.PAYMENT_PROVIDER === 'stripe' && (!config.STRIPE_SECRET_KEY || !config.STRIPE_WEBHOOK_SECRET)) {
    throw new Error('PAYMENT_PROVIDER=stripe requires STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET');
  }
  return config;
}
