import { channel } from 'node:diagnostics_channel';
import { setTimeout as sleep } from 'node:timers/promises';
import { isSandboxEnvironment, type Config } from './config';
import { createPool } from './db/pool';
import { jobHandlers } from './jobs/registry';
import type { PaymentProvider } from './modules/payments/provider';
import { FencedPaymentProvider } from './ops/fenced-provider';
import { systemClock, type Clock } from './platform/clock';
import type { Deps } from './platform/deps';
import { runDueJobs } from './platform/jobs';

export type AppDeps = Deps<PaymentProvider>;

const restorePoll = channel('sah.restore.worker_poll');

/** Choose the fence before importing the provider factory, including its transitive provider modules. */
export async function createWorkerDeps(config: Config, clock: Clock = systemClock): Promise<AppDeps> {
  if (!isSandboxEnvironment(config.APP_ENV)) throw new Error('Only sandbox and test payment environments are supported');
  const payments = config.RESTORE_FENCE === '1'
    ? new FencedPaymentProvider()
    : await (await import('./platform/payment-factory')).createPaymentProvider(config, clock);
  return { config, clock, payments, pool: createPool(config.DATABASE_URL) };
}

export async function runJobWorker(deps: AppDeps, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const processed = await runDueJobs(deps, jobHandlers);
    if (deps.config.RESTORE_FENCE === '1') restorePoll.publish(processed);
    if (processed === 0 && !signal.aborted) {
      await sleep(1000, undefined, { signal }).catch((error: unknown) => {
        if (!(signal.aborted && error instanceof Error && error.name === 'AbortError')) throw error;
      });
    }
  }
}
