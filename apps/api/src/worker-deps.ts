import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { setTimeout as sleep } from 'node:timers/promises';
import { caseRefundDeployment, isSandboxEnvironment, type Config } from './config';
import { createPool, type Queryable } from './db/pool';
import { jobHandlers } from './jobs/registry';
import type { assertCaseRefundDispatch } from './modules/operations/cases/execution';
import type { RescheduleRule } from './modules/orders/reschedule';
import type { PaymentProvider } from './modules/payments/provider';
import { queueRevisionBacklog } from './modules/payments/revision-jobs';
import { FencedPaymentProvider } from './ops/fenced-provider';
import { systemClock, type Clock } from './platform/clock';
import type { Deps } from './platform/deps';
import { runDueJobs } from './platform/jobs';

export type AppDeps = Deps<PaymentProvider> & {
  caseRefundGuard?: typeof assertCaseRefundDispatch;
  /** The market's rule for the right to cancel for free after a refused new time. Without it, the rule Ahmed Salah chose applies (P03-11). */
  rescheduleRule?: (db: Queryable, marketId: string) => RescheduleRule | Promise<RescheduleRule>;
};

const restorePoll = channel('sah.restore.worker_poll');

/** Choose the fence before importing the provider factory, including its transitive provider modules. */
export async function createWorkerDeps(config: Config, clock: Clock = systemClock): Promise<AppDeps> {
  if (!isSandboxEnvironment(config.APP_ENV)) throw new Error('Only sandbox and test payment environments are supported');
  const guarded = caseRefundDeployment(config);
  const payments = config.RESTORE_FENCE === '1'
    ? new FencedPaymentProvider()
    : await (await import('./platform/payment-factory')).createPaymentProvider(config, clock);
  const cases = guarded ? await import('./modules/operations/cases/execution') : undefined;
  const deps: AppDeps = {
    config, clock, payments, pool: createPool(config.DATABASE_URL),
    caseRefundGuard: cases?.assertCaseRefundDispatch,
    canClaimCaseRefunds() {
      return !!cases && this.config.SANDBOX_CASE_REFUNDS === 'guard-v1' && cases.caseExecutionEnabled(this);
    },
  };
  return deps;
}

export async function runJobWorker(deps: AppDeps, signal: AbortSignal): Promise<void> {
  // Paid order changes that did not take effect yet (P03-08). A restored copy must not act on them.
  if (deps.config.RESTORE_FENCE !== '1') {
    const now = deps.clock.now();
    await queueRevisionBacklog(deps.pool, now, `${now.toISOString()}:${randomUUID()}`);
  }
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
