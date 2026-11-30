import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { isSandboxEnvironment, type Config } from './config';
import { registerAuth } from './http/auth';
import { registerErrorHandler } from './http/errors';
import { healthRoutes } from './http/health';
import { routeModules } from './routes';
import type { AppDeps } from './worker-deps';

export async function registerCors(app: FastifyInstance, config: Config): Promise<void> {
  await app.register(cors, {
    origin: config.CORS_ORIGINS.split(',').map((o) => o.trim()),
    methods: ['GET', 'HEAD', 'POST', 'PUT'],
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key'],
    exposedHeaders: ['idempotent-replayed', 'location'],
  });
}

/** A config-only call supports the existing database-free health probes. */
export async function buildServer(deps: AppDeps | { config: Config }): Promise<FastifyInstance> {
  if (!isSandboxEnvironment(deps.config.APP_ENV)) throw new Error('Only sandbox and test server environments are supported');
  const app = Fastify({ logger: false });
  try {
    await registerCors(app, deps.config);
    registerErrorHandler(app);
    if ('pool' in deps) {
      registerAuth(app, deps);
      for (const register of routeModules) await register(app, deps);
    } else {
      healthRoutes(app, deps);
    }
  } catch (error) {
    await app.close();
    throw error;
  }
  return app;
}
