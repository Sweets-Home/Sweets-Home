import { channel } from 'node:diagnostics_channel';
import { loadConfig } from './config';
import { buildServer } from './server';
import { fakeSandboxEnabled, sandboxClock } from './sandbox/offset-clock';
import { createWorkerDeps, runJobWorker } from './worker-deps';

const config = loadConfig();
const embeddedDemo = fakeSandboxEnabled(config) && process.env.RUN_WORKER_IN_PROCESS !== 'false';
const embeddedWorker = config.RESTORE_FENCE === '1' || embeddedDemo;
const deps = await createWorkerDeps(config, sandboxClock(config, embeddedDemo));
const app = await buildServer(deps).catch(async (error: unknown) => {
  await deps.pool.end();
  throw error;
});
const controller = new AbortController();
let worker: Promise<void> | undefined;
const stop = () => {
  void app.close().catch((error: unknown) => {
    app.log.error(error);
    process.exitCode = 1;
  });
};
app.addHook('onClose', async () => {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  controller.abort();
  await worker;
  await deps.pool.end();
});
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  const host = deps.caseRefundGuard ? process.env.HOST || '127.0.0.1'
    : process.env.HOST ?? (embeddedDemo ? '127.0.0.1' : '0.0.0.0');
  const address = await app.listen({ port: Number(process.env.PORT ?? 3000), host });
  if (config.RESTORE_FENCE === '1') channel('sah.restore.http_listening').publish(address);
  if (embeddedWorker) {
    worker = runJobWorker(deps, controller.signal).catch((error: unknown) => {
      console.error('embedded worker failed', error);
      process.exitCode = 1;
      stop();
    });
  }
} catch (error) {
  await app.close();
  throw error;
}
