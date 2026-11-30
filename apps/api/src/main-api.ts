import { loadConfig } from './config';
import { buildServer } from './server';
import { createWorkerDeps } from './worker-deps';

const deps = await createWorkerDeps(loadConfig());
const app = await buildServer(deps).catch(async (error: unknown) => {
  await deps.pool.end();
  throw error;
});
const stop = () => {
  void app.close().catch((error: unknown) => {
    app.log.error(error);
    process.exitCode = 1;
  });
};
app.addHook('onClose', async () => {
  process.off('SIGINT', stop);
  process.off('SIGTERM', stop);
  await deps.pool.end();
});
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  await app.listen({ port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? '0.0.0.0' });
} catch (error) {
  await app.close();
  throw error;
}
