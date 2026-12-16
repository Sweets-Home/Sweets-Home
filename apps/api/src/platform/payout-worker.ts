import { fakeSandboxEnabled } from '../sandbox/offset-clock';
import type { AppDeps } from '../worker-deps';
import type { JobHandler } from './jobs';

// The same worker can look up its receipt on later polls. Another runtime,
// even on the same account, must reconcile from its own evidence.
const handlers = new WeakMap<AppDeps, JobHandler>();

export const handlePayoutSend: JobHandler = async (job, runtime, lease) => {
  if (!fakeSandboxEnabled(runtime.config)) throw new Error('Payout execution fenced');

  // Keep the provider modules out of the restore and Stripe startup paths.
  const [{ FakePaymentProvider }, { FakePayoutProvider }, { sandboxBatchPayouts }] = await Promise.all([
    import('../modules/payments/fake-provider'),
    import('../modules/ledger/execution/fake'),
    import('../modules/ledger/execution/bridge'),
  ]);
  // The restore adapter also advertises a fake test account.
  if (!(runtime.payments instanceof FakePaymentProvider)) throw new Error('Payout execution fenced');

  const deps = runtime as AppDeps;
  let handler = handlers.get(deps);
  if (!handler) {
    const provider = new FakePayoutProvider(runtime.payments.account);
    handler = sandboxBatchPayouts(deps, provider).handlers['payout.send'];
    handlers.set(deps, handler);
  }
  await handler(job, deps, lease);
};
