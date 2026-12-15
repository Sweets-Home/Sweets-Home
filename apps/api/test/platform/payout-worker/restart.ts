// Run in a separate Node process, using only this Vitest run's database.
import { loadConfig } from '../../../src/config';
import { jobHandlers } from '../../../src/jobs/registry';
import { assertRunIdentity, ownRun } from '../../../src/ops/truncate';
import { FakeClock } from '../../../src/platform/clock';
import { runDueJobs } from '../../../src/platform/jobs';
import { createWorkerDeps } from '../../../src/worker-deps';

const config = loadConfig({
  APP_ENV: 'test', PAYMENT_PROVIDER: 'fake', DATABASE_URL: process.env.DATABASE_URL_TEST,
  DEV_TOKEN_SECRET: 'synthetic-payout-worker-test-only', HANDOFF_CODE_SECRET: 'synthetic-handoff',
});
const deps = await createWorkerDeps(config, new FakeClock(process.argv[2]));
try {
  await assertRunIdentity(deps.pool, ownRun());
  await runDueJobs(deps, jobHandlers);
} finally {
  await deps.pool.end();
}
