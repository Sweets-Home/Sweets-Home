import { DomainError, err } from '../../../platform/errors';
import { subscriptionRoute, subscriptionVisit, type SubscriptionCall } from '../../../platform/subscriptions/access';
import { makerSubscriptionNotices } from '../../../platform/subscriptions/notice-history';
import type { RouteModule } from '../../../routes';
import type { AppDeps } from '../../../worker-deps';
import { makerInvoiceDetail, makerSubscriptionOverview } from '../../ledger/subscription-statement';
import { uuid } from './acceptance';
import { confirm, enroll, payWebsite, preview, quote } from './commands';

const reconciling = new Set(['refresh_subscription_consent', 'payout_evidence_mismatch']);

/** A read has nothing to refresh. Say that the record is being checked, without saying which part. */
function read(deps: AppDeps, view: (call: SubscriptionCall) => Promise<object>) {
  return subscriptionRoute(deps, async call => {
    try {
      const body = await view(call);
      // Version one sells one currency. Other markets have no plan to show.
      if ('owner' in body && (body.owner as { currency: string }).currency !== 'USD') return { body: { outcome: 'disabled' } };
      return { body };
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      if (error.code === 'unsupported_subscription_currency') return { body: { outcome: 'disabled' } };
      if (reconciling.has(error.code)) return { body: { outcome: 'reconcile' } };
      throw error;
    }
  });
}

const root = '/v1/maker/subscription';

export const makerSubscriptionRoutes: RouteModule = (app, deps) => {
  const overview = (scope: 'summary' | 'statement') => read(deps, ({ tx, personId, deps: d }) =>
    makerSubscriptionOverview(tx, personId, d.clock, d.subscriptionWorker.policy, d.payments.account, scope));
  app.get(root, overview('summary'));
  app.get(`${root}/statement`, overview('statement'));
  app.get(`${root}/invoices/:invoiceId`, read(deps, ({ tx, personId, deps: d, req }) => {
    const id = uuid.safeParse((req.params as { invoiceId: string }).invoiceId);
    if (!id.success) throw err.notFound();
    return makerInvoiceDetail(tx, personId, d.clock, d.subscriptionWorker.policy, d.payments.account, id.data);
  }));
  app.get(`${root}/notices`, read(deps, ({ tx, personId, deps: d }) => makerSubscriptionNotices(tx, personId, d.clock)));

  app.post(`${root}/quotes`, subscriptionRoute(deps, quote));
  app.post(`${root}/enrollments`, subscriptionVisit(deps, enroll));
  app.post('/v1/plan/renewal-preference/preview', subscriptionRoute(deps, preview));
  app.post('/v1/plan/renewal-preference', subscriptionRoute(deps, call => confirm(call, ['future', 'invoice', 'revoke'])));
  // Cancelling has its own path, so it can never be reached by editing a route change.
  app.post(`${root}/cancellations`, subscriptionRoute(deps, call => confirm(call, ['cancel'])));
  app.post('/v1/renewal-invoices/:invoiceId/web-payment', subscriptionVisit(deps, payWebsite));
};
