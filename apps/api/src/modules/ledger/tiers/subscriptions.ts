import { withTx, type Tx } from '../../../db/pool';
import { RetryLater } from '../../../platform/jobs';
import type { AppDeps } from '../../../worker-deps';
import { projectSubscriptionEntitlements } from '../../orders/subscription-entitlements';
import { uuid } from '../../orders/validation';
import { requireCommissionFixture } from '../../payments/commission-snapshot';
import { lockPayoutScope } from '../payouts/inputs';
import { reprice } from './recompute';
import { subscriptionHeld, subscriptionWeeks } from './subscription-evidence';

// A persisted notification is only a wake-up. Resolve its scope from the invoice,
// then rebuild from all durable terms, settlements, cancellations and grant evidence.
export async function projectSubscriptionBenefits(tx: Tx, deps: AppDeps, eventId: string) {
  await requireCommissionFixture(tx, deps);
  const { rows } = await tx.query<{ makerId: string }>(`
    SELECT i.maker_id AS "makerId" FROM outbox o
    JOIN subscription_events e ON (o.aggregate_type='subscription_event' AND o.aggregate_id=e.id)
      OR (o.aggregate_type='subscription_invoice' AND o.aggregate_id=e.invoice_id
        AND e.source='subscription.renewal' AND e.kind='renewal_issued')
    JOIN subscription_invoices i ON i.id=e.invoice_id AND i.agreement_id=e.agreement_id AND i.market_id=o.market_id
    JOIN audit_events a ON a.subject_type='subscription_invoice' AND a.subject_id=i.id
      AND a.action=o.event_type AND a.at=e.recorded_at AND a.market_id=i.market_id
    WHERE o.id=$1 AND o.occurred_at<=$2 AND o.occurred_at=e.recorded_at AND o.aggregate_version=1
      AND NOT EXISTS (SELECT FROM outbox d WHERE d.aggregate_type=o.aggregate_type AND d.aggregate_id=o.aggregate_id
        AND d.aggregate_version=o.aggregate_version AND d.id<>o.id)
      AND e.source IN ('subscription.enroll','subscription.renewal','subscription.website',
        'subscription.grace','subscription.earnings')
      AND o.event_type=CASE WHEN e.source IN ('subscription.enroll','subscription.renewal')
        THEN 'subscription.'||e.kind ELSE e.source||'.'||e.kind END
      AND (a.after->>'eventId'=e.id::text OR (e.source='subscription.renewal' AND a.after=e.payload))
      AND o.payload=jsonb_build_object('invoiceId',i.id)
        || CASE WHEN e.source='subscription.earnings' THEN '{}'::jsonb ELSE jsonb_build_object('agreementId',i.agreement_id) END
        || CASE WHEN e.source IN ('subscription.website','subscription.grace') THEN jsonb_build_object('eventId',e.id)
          ELSE '{}'::jsonb END
    FOR SHARE OF o`, [uuid.parse(eventId), deps.clock.now()]);
  if (rows.length !== 1) throw new RetryLater('missing or conflicting subscription event');
  const { makerId } = rows[0];
  const result = await projectSubscriptionEntitlements(tx, makerId, deps.clock, true);
  if (result.status !== 'projected' || await subscriptionHeld(tx, makerId, deps.clock.now())) {
    return { status: 'review' } as const;
  }
  return result;
}

/** Process a committed projection in separate short transactions, one closed local
 * Monday at a time. A crash can resume at the first missing receipt. No job is registered. */
export async function recheckSubscriptionBenefits(deps: AppDeps, raw: string) {
  const eventId = uuid.parse(raw);
  const scope = await withTx(deps.pool, async tx => {
    await requireCommissionFixture(tx, deps);
    return subscriptionWeeks(tx, eventId, deps.clock.now());
  });
  const results = [];
  for (const localStart of scope.weeks) {
    results.push(await withTx(deps.pool, async tx => {
      await requireCommissionFixture(tx, deps);
      await lockPayoutScope(tx, scope);
      const key = { makerId: scope.makerId, localStart };
      return { localStart, ...await reprice(tx, key, eventId, deps.clock) };
    }));
  }
  return results;
}
