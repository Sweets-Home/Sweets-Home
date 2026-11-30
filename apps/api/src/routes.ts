import type { FastifyInstance } from 'fastify';
import type { AppDeps } from './worker-deps';
import { healthRoutes } from './http/health';
import { identityRoutes } from './modules/identity/routes';
import { marketRoutes } from './modules/markets/routes';
import { catalogRoutes } from './modules/catalog/routes';
import { inventoryRoutes } from './modules/inventory/routes';

export type RouteModule = (app: FastifyInstance, deps: AppDeps) => Promise<void> | void;

/** Each module task appends its route module here. */
export const routeModules: RouteModule[] = [
  healthRoutes,
  identityRoutes,
  marketRoutes,
  catalogRoutes,
  inventoryRoutes,
];
