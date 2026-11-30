import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config';
import { jobHandlers } from './jobs/registry';
import { runDueJobs } from './platform/jobs';
import { createWorkerDeps } from './worker-deps';

const deps = await createWorkerDeps(loadConfig());
const fenced = process.env.WORKER_FENCED === 'true';
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  console.log(`worker started${fenced ? ' (fenced: no provider calls)' : ''}`);
  while (!controller.signal.aborted) {
    const processed = await runDueJobs(deps, jobHandlers, { fenced });
    if (processed === 0 && !controller.signal.aborted) {
      await sleep(1000, undefined, { signal: controller.signal });
    }
  }
} catch (error) {
  if (!(controller.signal.aborted && error instanceof Error && error.name === 'AbortError')) throw error;
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  await deps.pool.end();
}
