import { randomUUID } from 'node:crypto';
import { localDayRange } from '@sah/domain';
import { fixtureMoneyTrail, MoneyTrail, PaymentReview, ReconciliationRun, Timeline, type Market, type Me, type Order } from '@sah/contracts';
import { z } from 'zod';
import { sandboxMarketId, sandboxOutsideMarketId } from './sandbox-config';
import { hasStaffRole, staffRoles } from './staff-access';

const sample = fixtureMoneyTrail();
const outsideOrderId = 'ops-outside-order';
const date = '2026-12-07T15:00:00.000Z';
const outsideMarket: Market = {
  id: sandboxOutsideMarketId, code: 'GB-SANDBOX', name: 'London fixture', timezone: 'Europe/London',
  currency: 'GBP', currencyExponent: 2, languages: ['en', 'ar'], checkoutEnabled: true,
};
const pilotReview = {
  unresolvedPayments: [{ id: 'payment-md-review', sellerOrderId: 'ops-payment-review', status: 'unknown', since: date }],
  refundsNeedingAttention: [{ id: 'refund-md-review' }],
  deadJobs: [{ id: 'job-md-review', kind: 'order.response_expiry' }],
  handoffReviews: [{ sellerOrderId: 'ops-handoff-review' }],
  pendingApprovals: [{ id: 'approval-md-review' }],
};
const marketException = { id: 'exception-md-provider', kind: 'missing_provider', marketId: sandboxMarketId };
const unattributed = { id: 'exception-unattributed', kind: 'unmatched_provider', marketId: null };
const headers = { 'cache-control': 'no-store' };
const json = (value: unknown, status = 200) => Response.json(value, { status, headers });
const fail = (code: string, status: number) => json({ error: { code } }, status);
const Day = z.object({ marketId: z.string(), localDate: z.iso.date() });
const Reason = z.object({ reason: z.string().trim().min(1).max(500) });

/** Development-only scope checks and projections over synthetic order and market state. */
export function createSandboxOps(options: {
  market: () => Market;
  setCheckoutEnabled: (enabled: boolean) => Market;
  order: (id: string) => Order | undefined;
  now: () => number;
}) {
  let secondary = outsideMarket;
  function marketFor(id: string | null) {
    if (id === sandboxMarketId) return options.market();
    return id === secondary.id ? secondary : undefined;
  }

  return (url: URL, path: string, method: string, body: unknown, grants: Me['grants']): Response | undefined => {
    const clock = options.now();
    const permitted = (roles: Parameters<typeof hasStaffRole>[1], marketId: string | null) => hasStaffRole(grants, roles, marketId, clock);
    const globalFinance = permitted(staffRoles.reconciliation, null);
    const marketAction = path.match(/^\/v1\/ops\/markets\/([^/]+)\/(pause|resume)$/);
    if (method === 'POST' && marketAction) {
      const [, marketId, action] = marketAction;
      if (!permitted(staffRoles.marketControls, marketId)) return fail('missing_grant', 403);
      const market = marketFor(marketId);
      if (!market) return fail('market_not_found', 404);
      if (!Reason.safeParse(body).success) return fail('invalid_reason', 422);
      const enabled = action === 'resume';
      if (marketId === sandboxMarketId) return json(options.setCheckoutEnabled(enabled));
      secondary = { ...secondary, checkoutEnabled: enabled };
      return json(secondary);
    }

    if (method === 'GET' && path === '/v1/ops/payment-review') {
      const marketId = url.searchParams.get('marketId');
      const view = url.searchParams.get('view');
      if (!marketId) return fail('invalid_market', 422);
      if (view !== null && view !== 'finance') return fail('invalid_request', 422);
      const roles = view === 'finance' ? staffRoles.financeReview : staffRoles.checkoutAttention;
      if (!permitted(roles, marketId)) return fail('missing_grant', 403);
      if (!marketFor(marketId)) return fail('market_not_found', 404);
      const pilot = marketId === sandboxMarketId;
      const showGlobalJobs = permitted(staffRoles.platformJobs, null);
      return json(PaymentReview.parse({
        unresolvedPayments: pilot ? pilotReview.unresolvedPayments : [],
        refundsNeedingAttention: pilot ? pilotReview.refundsNeedingAttention : [],
        deadJobs: [...(pilot ? pilotReview.deadJobs : []), ...(showGlobalJobs ? [{ id: 'job-platform-review', kind: 'provider_event.process' }] : [])],
        handoffReviews: pilot ? pilotReview.handoffReviews : [],
        pendingApprovals: pilot ? pilotReview.pendingApprovals : [],
        reconciliationExceptions: [
          ...(pilot && permitted(staffRoles.reconciliation, marketId) ? [marketException] : []),
          ...(globalFinance ? [unattributed] : []),
        ],
      }));
    }

    if (method === 'POST' && path === '/v1/ops/reconciliation/runs') {
      const parsed = Day.safeParse(body);
      if (!parsed.success) return fail('invalid_business_day', 422);
      const { marketId, localDate } = parsed.data;
      if (!permitted(staffRoles.reconciliation, marketId)) return fail('missing_grant', 403);
      const market = marketFor(marketId);
      if (!market) return fail('market_not_found', 404);
      const { from, to } = localDayRange(localDate, market.timezone);
      const pilot = marketId === sandboxMarketId;
      return json(ReconciliationRun.parse({
        runId: randomUUID(), marketId, localDate, timeZone: market.timezone,
        rangeFrom: from.toISOString(), rangeTo: to.toISOString(),
        imported: false, matched: pilot && localDate === sample.reconciliationRuns[0].localDate ? sample.providerTransactions.length : 0,
        openExceptions: [...(pilot ? [marketException] : []), ...(globalFinance ? [unattributed] : [])],
      }));
    }

    const lookup = path.match(/^\/v1\/ops\/orders\/([^/]+)\/(timeline|money-trail)$/);
    if (method !== 'GET' || !lookup) return undefined;
    const [, orderId, kind] = lookup;
    const outside = orderId === outsideOrderId;
    const marketId = outside ? sandboxOutsideMarketId : sandboxMarketId;
    const roles = kind === 'timeline' ? staffRoles.timeline : staffRoles.moneyTrail;
    if (!permitted(roles, marketId)) return fail('missing_grant', 403);
    const order = options.order(orderId);
    const seeded = orderId === sample.orderId;
    if (!order && !seeded && !outside) return fail('order_not_found', 404);
    if (kind === 'money-trail') {
      if (seeded) return json(MoneyTrail.parse(sample));
      return json(MoneyTrail.parse({
        orderId, marketId, status: order?.status ?? 'held', totalMinor: order?.totals.totalMinor ?? 1850,
        charges: order?.payment.attempts.map((attempt) => ({
          providerObjectId: attempt.providerRef, amountMinor: attempt.amountMinor, status: attempt.status,
        })) ?? [],
        refunds: order?.payment.refunds.map((refund) => ({
          providerRefundId: null, amountMinor: refund.amountMinor, status: refund.status,
        })) ?? [],
        providerTransactions: [], reconciliationRuns: [], openExceptions: [],
        ...(outside ? { journals: [], makerPayable: null, adjustments: [] } : {}),
      }));
    }
    return json(Timeline.parse({
      orderId, marketId, status: order?.status ?? (seeded ? sample.status : 'held'),
      paymentStatus: order?.paymentStatus ?? (seeded ? 'succeeded' : 'none'),
      entries: [
        ...(order ? [{ source: 'outbox', type: 'order.submitted', at: order.createdAt }] : []),
        ...(order?.confirmedAt ? [{ source: 'outbox', type: 'order.confirmed', at: order.confirmedAt }] : []),
        ...(order?.completedAt ? [{ source: 'outbox', type: 'order.completed', at: order.completedAt }] : []),
        ...(seeded ? sample.journals!.map((entry) => ({ source: 'journal', type: entry.kind, at: entry.postedAt })) : []),
      ],
    }));
  };
}
