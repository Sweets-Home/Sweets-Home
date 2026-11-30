import type { FastifyInstance } from 'fastify';
import type { Config } from '../config';

export function healthRoutes(app: FastifyInstance, deps: { config: Config }): void {
  app.get('/health', async () => ({ status: 'ok', build: deps.config.BUILD_ID, environment: deps.config.APP_ENV }));
}
