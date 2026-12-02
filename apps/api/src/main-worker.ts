import { loadConfig } from './config';
import { createWorkerDeps, runJobWorker } from './worker-deps';

const deps = await createWorkerDeps(loadConfig());
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  console.log(`worker started${deps.config.RESTORE_FENCE === '1' ? ' (restore fenced)' : ''}`);
  await runJobWorker(deps, controller.signal);
} finally {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  await deps.pool.end();
}
