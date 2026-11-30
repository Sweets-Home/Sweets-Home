import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config';

export async function registerCors(app: FastifyInstance, config: Config): Promise<void> {
  await app.register(cors, {
    origin: config.CORS_ORIGINS.split(',').map((o) => o.trim()),
    allowedHeaders: ['authorization', 'content-type', 'idempotency-key'],
    exposedHeaders: ['idempotent-replayed', 'location'],
  });
}

export async function buildServer(deps: { config: Config }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await registerCors(app, deps.config);
  app.get('/health', async () => ({ status: 'ok', build: deps.config.BUILD_ID, environment: deps.config.APP_ENV }));
  return app;
}
