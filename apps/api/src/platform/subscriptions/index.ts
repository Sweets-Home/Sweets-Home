import { z } from 'zod';
import type { Queryable } from '../../db/pool';
import type { FakeSubscriptionGateway } from '../../modules/payments/fake-provider';
import type { ConsentPolicy } from '../../modules/payments/subscriptions';
import { assertRunIdentity, ownRun } from '../../ops/truncate';
import { fakeSandboxEnabled } from '../../sandbox/offset-clock';
import type { AppDeps } from '../../worker-deps';
import type { Deps } from '../deps';
import type { JobHandler } from '../jobs';

export interface SubscriptionWorker {
  version: 'sandbox-v1';
  policy: ConsentPolicy;
  gateway: FakeSubscriptionGateway;
}

export type Worker = AppDeps & { subscriptionWorker: SubscriptionWorker };

const policy = z.strictObject({
  agreementVersion: z.string().trim().min(1).max(100),
  quote: z.strictObject({
    version: z.string().trim().min(1).max(100), ttlMs: z.int().positive(), taxBps: z.int().min(0).max(10000),
  }),
});

// A restored worker may import the registry. It must never load even a fake adapter.
export async function requireWorker(deps: Deps, db: Queryable): Promise<Worker> {
  const runtime = deps.subscriptionWorker;
  if (!fakeSandboxEnabled(deps.config) || runtime?.version !== 'sandbox-v1' || !policy.safeParse(runtime.policy).success) {
    throw Error('subscription execution fenced');
  }
  await assertRunIdentity(db, ownRun());
  const { FakePaymentProvider, FakeSubscriptionGateway } = await import('../../modules/payments/fake-provider');
  if (!(deps.payments instanceof FakePaymentProvider) || deps.payments.name !== 'fake' ||
      deps.payments.environment !== 'test' || !(runtime.gateway instanceof FakeSubscriptionGateway) ||
      runtime.gateway.mode !== 'fake' || runtime.gateway.account !== 'fake-subscriptions' ||
      typeof runtime.gateway.lookup !== 'function' || !fakeSandboxEnabled(deps.config)) {
    throw Error('subscription execution fenced');
  }
  return { ...deps, payments: deps.payments, subscriptionWorker: runtime };
}

const kinds = [
  'subscription.sweep', 'subscription.candidates', 'subscription.event', 'subscription.due',
  'subscription.eligibility', 'subscription.deadline', 'subscription.grant_end', 'subscription.reconcile',
  'subscription.projection', 'subscription.recheck', 'subscription.notice', 'subscription.term_end',
] as const;
export type Kind = typeof kinds[number];

function guarded(kind: Kind): JobHandler {
  return async (job, deps, lease) => {
    if (job.kind !== kind) throw Error('wrong subscription handler');
    const worker = await requireWorker(deps, deps.pool);
    const { execute } = await import('./handlers');
    await execute(worker, kind, job, lease);
  };
}

/** Append this whole map once the shared registry is available. Registration cannot start work. */
export const subscriptionHandlers: Readonly<Record<string, JobHandler>> = Object.freeze(
  Object.fromEntries(kinds.map(kind => [kind, guarded(kind)])),
);

export async function allowedSubscriptionKinds(deps: Deps, handlers: Record<string, JobHandler>) {
  if (!fakeSandboxEnabled(deps.config) || !deps.subscriptionWorker ||
      !kinds.every(k => Object.getOwnPropertyDescriptor(handlers, k)?.value === subscriptionHandlers[k])) return [];
  try {
    await requireWorker(deps, deps.pool);
    return kinds;
  } catch {
    // Missing ownership or capability must not prevent food work on the same queue.
    return [];
  }
}

/** Only the explicit sandbox driver starts a new pass. Reuse the run ID after a lost response. */
export async function queueSubscriptionSweep(deps: Deps, runId: string, limit = 25) {
  const worker = await requireWorker(deps, deps.pool);
  const { startSweep } = await import('./schedule');
  return startSweep(worker, runId, limit);
}

/** Call after a synthetic payout signal commits. The reference is never copied into a job. */
export async function queueSubscriptionEligibility(deps: Deps, reference: string) {
  const worker = await requireWorker(deps, deps.pool);
  const { onSignal } = await import('./schedule');
  return onSignal(worker, reference);
}
