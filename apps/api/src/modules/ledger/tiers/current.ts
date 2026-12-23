import type { Tx } from '../../../db/pool';
import { RetryLater } from '../../../platform/jobs';
import { beneficiaries } from './beneficiaries';
import { allocate } from './benefits';
import { classify, lockOrder } from './qualification';

export interface TierTarget {
  orderId: string;
  benefitWeek: string;
  // Only a new posting must be this exact application. A payout can include
  // earlier posted differences as well as the current correction.
  applicationId?: string;
}

/** Receipt replay already holds the chronological week locks. A benefit
 * consumes its own Monday and the previous one. Include acquired orders,
 * earlier settlements and later exclusions, even across a maker move.
 * Callers lock this set and their own sales together in UUID order. */
export async function cohortOrders(tx: Tx, makerId: string, targets: TierTarget[]) {
  if (!targets.length) return [];
  const { rows } = await tx.query<{ id: string }>(`
    WITH dates AS (SELECT unnest($2::date[]) AS monday),
    spans AS (
      SELECT DISTINCT w.starts_at,w.ends_at FROM maker_weeks w JOIN dates d
        ON w.local_start IN (d.monday,d.monday-7)
      WHERE w.maker_id=$1 AND w.state='closed'
    )
    SELECT o.id FROM commission_snapshots s JOIN seller_orders o ON o.id=s.seller_order_id
    WHERE s.maker_id=$1 AND o.maker_id=$1 AND EXISTS (SELECT 1 FROM spans w
      WHERE o.completed_at>=w.starts_at AND o.completed_at<w.ends_at)`,
  [makerId, [...new Set(targets.map(t => t.benefitWeek))]]);
  return rows.map(row => row.id);
}

/** Read committed evidence after every sale and capture lock wait. Historical
 * receipts prove what was calculated then. They cannot prove that the current
 * order facts, close, award and planned correction still agree. */
export async function currentTier(tx: Tx, makerId: string, targets: TierTarget[], cohort: string[], now: () => Date) {
  if (!targets.length) return true;
  await tx.query('LOCK TABLE entitlement_facts, order_agreements, qualification_current IN SHARE MODE');
  const at = now();
  const locked = new Set(cohort);
  const clock = { now: () => at };
  const { rows } = await tx.query<{ orderId: string; applicationId: string; basis: number }>(`
    SELECT DISTINCT ON (l.seller_order_id) l.seller_order_id AS "orderId",
      l.replacement_application_id AS "applicationId",l.retained_basis_minor AS basis
    FROM correction_lines l JOIN benefit_applications a ON a.id=l.replacement_application_id
    WHERE l.maker_id=$1 AND l.seller_order_id=ANY($2::uuid[]) AND l.created_at<=$3
    ORDER BY l.seller_order_id,a.version DESC`, [makerId, targets.map(t => t.orderId), at]);
  const planned = new Map(rows.map(row => [row.orderId, row]));
  const verified = new Set<string>();
  // Probe the production allocator once per beneficiary Monday. Discard all
  // tentative applications and audits, retaining the locks taken above.
  await tx.query('SAVEPOINT tier_probe');
  try {
    for (const localStart of new Set(targets.map(t => t.benefitWeek))) {
      const key = { makerId, localStart };
      const { current, carry } = await beneficiaries(tx, key, clock, false);
      const sales = carry?.facts?.plan === 'basic' ? [...carry.orders, ...current.orders] : current.orders;
      for (const sale of sales) {
        if (!locked.has(sale.orderId)) return false;
        if (verified.has(sale.orderId)) continue;
        const facts = await classify(tx, await lockOrder(tx, sale.orderId), at);
        if (facts.counts !== sale.counts || facts.source !== sale.source || facts.reason !== sale.reason
          || facts.retainedProductMinor !== sale.retainedBasisMinor) return false;
        verified.add(sale.orderId);
      }
      const probe = await allocate(tx, key, clock);
      const applications = new Map(probe.applications.map(a => [a.orderId, a]));
      for (const target of targets) {
        if (target.benefitWeek !== localStart) continue;
        const actual = applications.get(target.orderId);
        const line = planned.get(target.orderId);
        if (!actual || !line || actual.applicationId !== line.applicationId || actual.retainedBasisMinor !== line.basis
          || (target.applicationId && target.applicationId !== actual.applicationId)) return false;
      }
    }
    return true;
  } catch (error) {
    if (error instanceof RetryLater) return false;
    throw error;
  } finally {
    await tx.query('ROLLBACK TO SAVEPOINT tier_probe');
    await tx.query('RELEASE SAVEPOINT tier_probe');
  }
}
