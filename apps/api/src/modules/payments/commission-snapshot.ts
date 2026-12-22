import { rateFor } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { assertRunIdentity, ownRun } from '../../ops/truncate';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { RetryLater } from '../../platform/jobs';
import type { AppDeps } from '../../worker-deps';
import { ACCOUNTS } from '../ledger/journals';
import { lockPair } from '../ledger/tiers/qualification';
import { keyAt, weekScope } from '../ledger/tiers/weeks';
import { TIER_SCOPES } from '../markets/tier-policy';
import { requireSandbox } from '../operations/credit/scope';
import { acquisitionYearAt, entitlementAt } from '../orders/plan-facts';
import { lockOrder, type ConfirmationDecision, type OrderRow, type writeConfirmationSplit } from '../orders/repo';
import type { AttemptRow } from './attempts';

type FixtureDeps = Pick<AppDeps, 'config' | 'payments' | 'clock'>;

// Only a runner-owned sandbox may opt in. A restarted worker must prove ownership again.
export async function requireCommissionFixture(tx: Tx, deps?: FixtureDeps, attempt?: AttemptRow) {
  if (!deps) throw err.unavailable('commission_fixture_required');
  requireSandbox(deps);
  if (attempt && (attempt.provider !== 'fake' || attempt.environment !== 'test' || attempt.account !== deps.payments.account)) {
    throw err.conflict('commission_account_mismatch');
  }
  await assertRunIdentity(tx, ownRun());
}

const enrollment = `actor_kind='service' AND subject_type='seller_order' AND action='fixture.commission_enabled'`;

// These fields are read under the attempt lock, never supplied by a caller or a job payload.
export const commissionFlags = `EXISTS (SELECT 1 FROM audit_events WHERE ${enrollment}
  AND subject_id=payment_attempts.seller_order_id) AS "commissionEnabled",
  EXISTS (SELECT 1 FROM audit_events WHERE actor_kind='service' AND subject_type='payment_attempt'
    AND subject_id=payment_attempts.id AND action='commission.capture_review') AS "commissionReview"`;

/** Internal fixture entry only. Enrollment follows this order across retries, workers and webhooks. */
export async function enableSandboxCommission(tx: Tx, deps: FixtureDeps, orderId: string) {
  await requireCommissionFixture(tx, deps);
  // A pooled client in autocommit would release the order before we could mark it.
  await tx.query('SAVEPOINT commission_enrollment');
  const order = await lockOrder(tx, orderId);
  if (!['held', 'maker_pending', 'accepted'].includes(order.status) || order.cancelRequestedAt
    || (await tx.query('SELECT 1 FROM payment_attempts WHERE seller_order_id=$1', [order.id])).rowCount) {
    throw err.conflict('commission_enrollment_closed');
  }
  if (!(await tx.query(`SELECT 1 FROM audit_events WHERE ${enrollment} AND subject_id=$1`, [order.id])).rowCount) {
    await recordAudit(tx, { actorId: null, subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId,
      action: 'fixture.commission_enabled', at: deps.clock.now() });
  }
  await tx.query('RELEASE SAVEPOINT commission_enrollment');
}

export async function checkUncaptured(tx: Tx, orderId: string) {
  const existing = await tx.query(`SELECT 1 WHERE EXISTS (
      SELECT 1 FROM journals WHERE seller_order_id=$1 AND kind IN ('capture','capture_to_return'))
    OR EXISTS (SELECT 1 FROM payables WHERE seller_order_id=$1)
    OR EXISTS (SELECT 1 FROM commission_snapshots WHERE seller_order_id=$1)
    OR EXISTS (SELECT 1 FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded')`, [orderId]);
  if (existing.rowCount) throw err.conflict('commission_capture_conflict');
}

// Fixture entitlement writers append revisions without a shared per-maker lock. Serialize publication
// with this short local decision only. Never hold database locks across a provider call.
export async function lockCommissionFacts(tx: Tx, order: OrderRow) {
  await lockPair(tx, order);
  await tx.query('LOCK TABLE entitlement_facts, tier_policies IN SHARE MODE');
}

// Match the CX-2 writer and week admission at SQL precision. Future publications cannot be backdated.
async function policyAt(tx: Tx, order: OrderRow, at: Date) {
  const week = await weekScope(tx, await keyAt(tx, order.makerId, at));
  const { rows: [policy] } = await tx.query<{ id: string }>(`
    SELECT p.id FROM markets m JOIN tier_policies p ON p.scope_id=CASE p.scope_type
      WHEN 'local_area' THEN m.id::text WHEN 'region' THEN m.country||'-'||m.region
      WHEN 'country' THEN m.country WHEN 'global' THEN 'global' END
    CROSS JOIN LATERAL (SELECT CASE WHEN p.immediate_exception THEN p.effective_at
      ELSE (p.effective_at AT TIME ZONE p.timezone) AT TIME ZONE $2 END AS starts) t
    WHERE m.id=$1 AND p.created_at<=$3 AND t.starts<=$3
    ORDER BY array_position($4::text[],p.scope_type),t.starts DESC,p.version DESC LIMIT 1`,
  [week.marketId, week.timezone, at, TIER_SCOPES]);
  if (!policy || week.currency !== order.currency) throw new RetryLater('commission policy unavailable');
  return policy.id;
}

// A missing milestone is valid on the very first acquired purchase. A paid handoff that has not
// been projected yet could change the anniversary, including one from a merged account.
async function checkProjection(tx: Tx, acquisitionId: string, maker: string, at: Date, firstOrderId: string | null) {
  const { rows: [proof] } = await tx.query<{ missing: boolean; first: string | null }>(`
    WITH completed AS (
      SELECT o.id,o.completed_at,q.completed_at AS projected,v.id AS verified,q.counts,q.reason
      FROM acquisition_accounts a JOIN seller_orders o ON o.customer_id=a.customer_id AND o.maker_id=$2
      JOIN commission_snapshots s ON s.seller_order_id=o.id AND s.source='acquired'
      LEFT JOIN qualification_current c ON c.seller_order_id=o.id
      LEFT JOIN qualification_events q ON q.id=c.event_id AND q.recorded_at<=$3
      LEFT JOIN qualification_events v ON v.seller_order_id=o.id AND v.producer='verified_completion' AND v.recorded_at<=$3
      WHERE a.acquisition_id=$1 AND o.status='completed' AND o.payment_status='succeeded' AND o.completed_at<=$3
    ) SELECT EXISTS (SELECT 1 FROM completed WHERE projected IS DISTINCT FROM completed_at OR (counts AND verified IS NULL)) AS missing,
      (SELECT id FROM completed WHERE verified IS NOT NULL AND (counts OR reason IN ('full_product_refund','qualifying_reversal'))
        ORDER BY completed_at,id LIMIT 1) AS first`, [acquisitionId, maker, at]);
  if (proof.missing || proof.first !== firstOrderId) throw new RetryLater('commission projection incomplete');
}

/** The preflight is advisory only. Resolve again at the verified, locked confirmation instant. */
export async function resolveConfirmedSplit(tx: Tx, order: OrderRow, attemptId: string, at: Date) {
  const current = await lockPair(tx, order);
  const plan = await entitlementAt(tx, order.makerId, at);
  if (plan.status !== 'resolved') throw new RetryLater(plan.reason);
  const policyId = await policyAt(tx, order, at);
  const common = { attemptId, at, policyId, entitlementId: plan.id, plan: plan.plan };
  const basisMinor = order.netProductMinor;
  // A correction already recorded after this instant makes current membership unsafe even for marketplace.
  const changed = await tx.query(`SELECT 1 FROM acquisition_accounts a
    JOIN acquisition_events e ON e.acquisition_id=a.acquisition_id
    WHERE a.customer_id=$1 AND e.at>$2 LIMIT 1`, [order.customerId, at]);
  if (changed.rowCount) throw new RetryLater('commission acquisition changed');
  let decision: ConfirmationDecision;
  let commissionMinor: number;
  if (current?.makerId === order.makerId) {
    const year = await acquisitionYearAt(tx, { acquisitionId: current.id, makerId: order.makerId, customerId: order.customerId }, at);
    if (year.status !== 'resolved' || year.acquisitionVersion !== current.version) throw new RetryLater('commission acquisition unavailable');
    await checkProjection(tx, current.id, order.makerId, at, year.firstOrderId);
    const rate = rateFor({ pair: true, year: year.year, plan: plan.plan, productMinor: basisMinor });
    if (rate.bps !== 800 && rate.bps !== 1000) throw err.conflict('commission_rate_invalid');
    decision = { ...common, source: 'acquired', acquisitionId: current.id, acquisitionVersion: current.version,
      milestoneId: year.milestoneId, bps: rate.bps };
    commissionMinor = rate.commissionMinor;
  } else {
    const rate = rateFor({ pair: false, plan: plan.plan, productMinor: basisMinor, eligibleMarketplaceBps: { basic: null, premium: null } });
    if (rate.bps !== 1600) throw err.conflict('commission_rate_invalid');
    decision = { ...common, source: 'marketplace', bps: rate.bps };
    commissionMinor = rate.commissionMinor;
  }
  return { ...decision, basisMinor, commissionMinor, makerMinor: basisMinor - commissionMinor + order.deliveryMinor };
}

type Split = Awaited<ReturnType<typeof resolveConfirmedSplit>>;
type Written = Awaited<ReturnType<typeof writeConfirmationSplit>>;

/** Verify the persisted lines, actual postings and new payable before committing the shared transaction. */
export async function checkCaptureAgreement(tx: Tx, split: Split, written: Written, attempt: AttemptRow, journalId: string) {
  const { order, snapshotId, lines } = written;
  if (split.basisMinor !== order.netProductMinor || split.commissionMinor !== order.commissionMinor
    || split.makerMinor !== order.makerPayableMinor
    || order.totalMinor !== split.makerMinor + split.commissionMinor + order.serviceFeeMinor + order.taxMinor) {
    throw err.conflict('commission_order_mismatch');
  }
  const match = await tx.query(`
    SELECT 1 FROM commission_snapshots s JOIN payables p ON p.seller_order_id=s.seller_order_id
    JOIN journals j ON j.seller_order_id=s.seller_order_id AND j.id=$3
    WHERE s.id=$1 AND s.seller_order_id=$2 AND s.currency=p.currency AND p.currency=j.currency AND j.kind='capture'
      AND NOT EXISTS (SELECT 1 FROM journals other WHERE other.seller_order_id=s.seller_order_id AND other.id<>j.id
        AND other.kind IN ('capture','capture_to_return'))
      AND p.status='pending' AND p.maker_id=s.maker_id AND p.amount_minor=s.maker_payable_minor
      AND (s.basis_minor,s.commission_minor,$4::int)=(SELECT sum(basis_minor),sum(commission_minor),count(*)
        FROM commission_snapshot_lines WHERE snapshot_id=s.id)
      AND ($5::int,$6::int,$7::int,-s.maker_payable_minor,-s.commission_minor,0)=(
        SELECT sum(amount_minor) FILTER (WHERE amount_minor>0),
          coalesce(sum(amount_minor) FILTER (WHERE account=$8 AND owner_id IS NULL),0),
          coalesce(sum(amount_minor) FILTER (WHERE account='liability:platform_purchase_credit' AND owner_id=s.customer_id),0),
          coalesce(sum(amount_minor) FILTER (WHERE account=$9 AND owner_id=s.maker_id),0),
          coalesce(sum(amount_minor) FILTER (WHERE account=$10 AND owner_id IS NULL),0),sum(amount_minor)
        FROM postings WHERE journal_id=j.id)`,
  [snapshotId, order.id, journalId, lines.length, order.totalMinor, attempt.amountMinor, order.totalMinor - attempt.amountMinor,
    ACCOUNTS.processorClearing, ACCOUNTS.makerPayable, ACCOUNTS.commissionRevenue]);
  if (!match.rowCount) throw err.conflict('commission_capture_mismatch');
}
