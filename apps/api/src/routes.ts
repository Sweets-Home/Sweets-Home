import type { FastifyInstance } from 'fastify';
import type { AppDeps } from './worker-deps';
import { healthRoutes } from './http/health';
import { identityRoutes } from './modules/identity/routes';
import { marketRoutes } from './modules/markets/routes';
import { catalogRoutes } from './modules/catalog/routes';
import { inventoryRoutes } from './modules/inventory/routes';
import { orderRoutes } from './modules/orders/routes';
import { paymentRoutes } from './modules/payments/routes';
import { operationsRoutes } from './modules/operations/routes';
import { ledgerRoutes } from './modules/ledger/routes';
import { handoffRoutes } from './modules/handoff/routes';
import { reconciliationRoutes } from './modules/reconciliation/routes';
import { devRoutes } from './sandbox/dev-routes';
import { accountRoutes } from './modules/identity/accounts';
import { fulfillmentRoutes } from './modules/fulfillment/fulfillment';
import { caseRoutes } from './modules/operations/cases/routes';
import { payoutRunRoutes } from './modules/ledger/run/routes';
import { referralRoutes } from './modules/identity/referral-routes';
import { revisionSettlementRoutes } from './modules/payments/revision-jobs';
import { invoiceRoutes } from './modules/orders/invoices';
import { windowRoutes } from './modules/orders/reschedule';
import { supportCancelRoutes } from './modules/orders/support-cancel';
import { staffSubscriptionRoutes } from './modules/operations/subscriptions/routes';
import { makerSubscriptionRoutes } from './modules/payments/subscriptions/routes';

export type RouteModule = (app: FastifyInstance, deps: AppDeps) => Promise<void> | void;

/** Each module task appends its route module here. */
export const routeModules: RouteModule[] = [
  healthRoutes,
  identityRoutes,
  marketRoutes,
  catalogRoutes,
  inventoryRoutes,
  paymentRoutes,
  orderRoutes,
  operationsRoutes,
  ledgerRoutes,
  handoffRoutes,
  reconciliationRoutes,
  devRoutes,
  accountRoutes,
  fulfillmentRoutes,
  caseRoutes,
  payoutRunRoutes,
  referralRoutes,
  revisionSettlementRoutes,
  invoiceRoutes,
  windowRoutes,
  supportCancelRoutes,
  staffSubscriptionRoutes,
  makerSubscriptionRoutes,
];
