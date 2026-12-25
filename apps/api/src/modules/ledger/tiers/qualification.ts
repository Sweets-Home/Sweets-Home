import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { RetryLater } from '../../../platform/jobs';
import { ACCOUNTS } from '../journals';
import { reductionExists, settledReduction } from './revision-basis';

interface Order {
  id: string; makerId: string; customerId: string; marketId: string; currency: string;
  status: string; version: number; completedAt: Date | null; confirmedAt: Date | null;
  paymentStatus: string;
}

interface Pair { id: string; version: number; makerId: string; customerId: string }

async function readOrder(tx: Tx, id: string, lock: boolean) {
  const { rows: [order] } = await tx.query<Order>(`
    SELECT id,maker_id AS "makerId",customer_id AS "customerId",market_id AS "marketId",currency,
      status,version,completed_at AS "completedAt",confirmed_at AS "confirmedAt",payment_status AS "paymentStatus"
    FROM seller_orders WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  if (!order) throw new RetryLater('missing qualification order');
  return order;
}

export function lockOrder(tx: Tx, id: string) {
  return readOrder(tx, id, true);
}

// The beneficiary reader already holds the qualification projection lock.
// Do not acquire the seller order behind it in the opposite order to projection.
export async function readBeneficiaryQualification(tx: Tx, id: string, now: Date) {
  return classify(tx, await readOrder(tx, id, false), now);
}

async function currentPair(tx: Tx, account: string) {
  const { rows } = await tx.query<Pair>(`
    SELECT a.acquisition_id AS id,e.version,e.maker_id AS "makerId",e.customer_id AS "customerId"
    FROM acquisition_accounts a JOIN LATERAL (
      SELECT * FROM acquisition_events WHERE acquisition_id=a.acquisition_id ORDER BY version DESC LIMIT 1
    ) e ON e.maker_id IS NOT NULL WHERE a.customer_id=$1`, [account]);
  if (rows.length > 1) throw new RetryLater('ambiguous acquisition');
  return rows[0];
}

// P05-04 corrections lock the holder. A retired account can belong to that holder after a merge.
// Recheck membership after waiting, without acquiring another account lock out of order.
export async function lockPair(tx: Tx, order: Order) {
  const original = await currentPair(tx, order.customerId);
  const holder = original?.customerId ?? order.customerId;
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['plan05-acquisition:' + holder]);
  const pair = await currentPair(tx, order.customerId);
  if (pair && pair.customerId !== holder) throw new RetryLater('acquisition changed during projection');
  if (pair) await tx.query('SELECT id FROM customer_acquisitions WHERE id=$1 FOR UPDATE', [pair.id]);
  return pair;
}

// There is no public fraud command. A sandbox adjudicator must supply independent, immutable
// audit evidence. A normal case event, payment dispute or unverified outbox payload is insufficient.
const ruling = z.strictObject({
  schemaVersion: z.literal(1), makerId: z.guid(), actorId: z.guid(), version: z.int().positive(),
  evidenceRef: z.string().trim().min(1).max(256),
  finding: z.enum(['proven_fake', 'artificial_split', 'record_only', 'erroneous_completion', 'qualifying_reversal', 'cleared']),
});

async function decision(tx: Tx, order: Order, now: Date) {
  const { rows } = await tx.query(`
    SELECT e.id,e.aggregate_version AS version,e.payload,a.id AS evidence FROM outbox e
    LEFT JOIN audit_events a ON a.subject_type='seller_order' AND a.subject_id=e.aggregate_id
      AND a.action=e.event_type AND a.market_id=e.market_id AND a.actor_id::text=e.payload->>'actorId'
      AND a.after=e.payload AND a.reason=e.payload->>'finding' AND a.at=e.occurred_at
    WHERE e.aggregate_type='qualification_case' AND e.aggregate_id=$1 AND e.event_type='qualification.adjudicated'
      AND e.market_id=$2 AND e.occurred_at<=$3 ORDER BY e.aggregate_version,e.id`, [order.id, order.marketId, now]);
  let result;
  for (const [index, row] of rows.entries()) {
    if (row.version !== index + 1) throw new RetryLater('qualification decision gap or duplicate');
    const parsed = ruling.safeParse(row.payload);
    if (!row.evidence || !parsed.success || parsed.data.makerId !== order.makerId || parsed.data.version !== row.version) {
      throw new RetryLater('missing qualification decision evidence');
    }
    result = { finding: parsed.data.finding, ref: row.evidence as string };
  }
  return result;
}

interface Facts {
  source: 'acquired' | 'marketplace' | null; timezone: string; paid: boolean; handedOver: boolean; noShow: boolean;
  basis: number; invoiceValid: boolean; invoiceVersion: number; reduction: boolean;
}

async function readFacts(tx: Tx, order: Order) {
  const { rows: [facts] } = await tx.query<Facts>(`
    SELECT s.source,m.timezone,COALESCE(i.net_product_minor,o.net_product_minor) AS basis,
      COALESCE(i.version,1) AS "invoiceVersion",
      ${reductionExists} AS reduction,
      (i.id IS NULL OR (i.version=1 AND i.net_product_minor=o.net_product_minor AND i.total_minor=o.total_minor)
        OR (v.state='activated' AND rs.state='succeeded' AND rs.settled_at<=o.completed_at
          AND v.resolved_at<=o.completed_at AND i.issued_at<=o.completed_at)) AS "invoiceValid",
      EXISTS (SELECT 1 FROM payment_attempts p
        LEFT JOIN mixed_order_credit c ON c.id=p.credit_reservation_id AND c.seller_order_id=o.id
          AND c.customer_id=o.customer_id AND c.mixed_account=p.provider_account AND c.cash_due_minor=p.amount_minor
        WHERE p.seller_order_id=o.id AND p.currency=o.currency AND p.status='succeeded'
          AND p.provider_object_id IS NOT NULL AND p.resolved_at<=o.completed_at
          AND p.amount_minor::bigint+COALESCE(c.amount_minor,0)=o.total_minor
          AND NOT EXISTS (SELECT 1 FROM revision_settlement_links l WHERE l.payment_attempt_id=p.id)
          AND NOT EXISTS (SELECT 1 FROM journals j WHERE j.economic_event_key='capture:'||p.id
            AND j.kind='capture_to_return')) AS paid,
      EXISTS (SELECT 1 FROM handoffs h WHERE h.seller_order_id=o.id AND h.completed_at=o.completed_at) AS "handedOver",
      COALESCE((SELECT outcome='verified_no_show' FROM fulfillment_decisions
        WHERE seller_order_id=o.id ORDER BY version DESC LIMIT 1),false) AS "noShow"
    FROM seller_orders o JOIN markets m ON m.id=o.market_id
    LEFT JOIN commission_snapshots s ON s.seller_order_id=o.id
    LEFT JOIN order_agreements a ON a.seller_order_id=o.id
    LEFT JOIN order_invoices i ON i.seller_order_id=o.id AND i.version=a.active_invoice_version
    LEFT JOIN order_revisions v ON v.id=i.revision_id
    LEFT JOIN revision_settlements rs ON rs.revision_id=v.id
    WHERE o.id=$1`, [order.id]);
  if (order.confirmedAt && !facts.source) throw new RetryLater('missing commission snapshot');
  if (order.completedAt && !facts.invoiceValid) throw new RetryLater('unverified active invoice');
  return facts;
}

// A manual platform-funded refund has no product allocation. Only a proven return of
// the entire original single-tender capture establishes zero retained product.
// Count its linked reductions once. A returned top-up has a different capture.
async function fullyReturned(tx: Tx, order: Order) {
  const { rows: [proof] } = await tx.query<{ complete: boolean }>(`
    SELECT COUNT(DISTINCT p.id)=1 AND SUM(b.amount_minor)=o.total_minor
      AND BOOL_AND(p.status='succeeded' AND p.provider='fake' AND p.environment='test'
        AND p.currency=o.currency AND b.currency=o.currency AND p.credit_reservation_id IS NULL
        AND p.amount_minor=o.total_minor AND b.credit_minor=0
        AND p.resolved_at IS NOT NULL AND p.resolved_at<=o.completed_at
        AND capture.id IS NOT NULL AND settlement.id IS NOT NULL
        AND EXISTS (SELECT 1 FROM postings x WHERE x.journal_id=capture.id
          AND x.account=$2 AND x.amount_minor=p.amount_minor)
        AND EXISTS (SELECT 1 FROM postings x WHERE x.journal_id=settlement.id
          AND x.account=$2 AND x.amount_minor=-b.amount_minor)) AS complete
    FROM seller_orders o JOIN refund_reservations b ON b.seller_order_id=o.id
    JOIN payment_attempts p ON p.id=b.payment_attempt_id
    LEFT JOIN refunds r ON r.reservation_id=b.id AND r.status='settled' AND r.settled_at=b.settled_at
      AND r.provider=p.provider AND r.provider_account=p.provider_account AND r.environment=p.environment
    LEFT JOIN journals capture ON capture.economic_event_key='capture:'||p.id AND capture.kind='capture'
      AND capture.seller_order_id=o.id AND capture.currency=o.currency AND capture.provider_ref=p.provider_object_id
    LEFT JOIN journals settlement ON settlement.economic_event_key='refund:'||b.id AND settlement.kind='refund_settled'
      AND settlement.seller_order_id=o.id AND settlement.currency=o.currency AND settlement.provider_ref=r.provider_object_id
    WHERE o.id=$1 AND b.settled_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations x
        WHERE x.refund_reservation_id=b.id AND x.payment_attempt_id=p.id)
    GROUP BY o.id`, [order.id, ACCOUNTS.processorClearing]);
  return !!proof?.complete;
}

async function refunds(tx: Tx, order: Order, facts: Facts) {
  // Count an obligation once, even after retries. Invoice deltas are already in the active invoice.
  // A cancellation can span multiple reservations. Use its product component once on full execution.
  const { rows } = await tx.query<{ product: number | null; manual: boolean; before: boolean }>(`
    WITH settled AS (
      SELECT b.id,b.amount_minor,b.settled_at,b.remedy_key,b.reason FROM refund_reservations b
      JOIN refunds r ON r.reservation_id=b.id AND r.status='settled' AND r.settled_at<=b.settled_at
      WHERE b.seller_order_id=$1 AND b.currency=$2 AND b.settled_at IS NOT NULL
    )
    SELECT CASE WHEN m.amount_minor=b.amount_minor THEN COALESCE(m.product_minor,i.net_minor) END AS product,
      m.id IS NULL AND a.id IS NOT NULL AS manual,
      b.settled_at<(SELECT completed_at FROM seller_orders WHERE id=$1) AS before
    FROM settled b LEFT JOIN owed_remedies m ON m.reservation_id=b.id AND m.seller_order_id=$1
      LEFT JOIN item_snapshots i ON i.id=m.line_id AND i.seller_order_id=$1
      LEFT JOIN approval_requests a ON b.remedy_key='manual-refund:'||a.id AND b.reason='manual_refund'
        AND a.action='manual_refund' AND a.status='approved' AND a.executed_at<=b.settled_at
        AND a.subject_id=$1 AND a.currency=$2 AND a.market_id=$3 AND a.amount_minor=b.amount_minor
    WHERE NOT EXISTS (SELECT 1 FROM cancel_decision_refunds c WHERE c.refund_reservation_id=b.id)
      AND NOT EXISTS (SELECT 1 FROM revision_settlement_links l WHERE l.refund_reservation_id=b.id)
      AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations c WHERE c.refund_reservation_id=b.id)
    UNION ALL
    SELECT CASE WHEN SUM(b.amount_minor)=d.refund_total_minor THEN d.product_minor END, false,
      MAX(b.settled_at)<(SELECT completed_at FROM seller_orders WHERE id=$1)
    FROM settled b JOIN cancel_decision_refunds c ON c.refund_reservation_id=b.id
      JOIN cancel_decisions d ON d.id=c.decision_id GROUP BY d.id`, [order.id, order.currency, order.marketId]);
  let total = 0, atCompletion = 0, manual = false;
  for (const row of rows) {
    if (row.manual && !row.before) {
      manual = true;
      continue;
    }
    if (row.product === null) throw new RetryLater('missing refund product allocation');
    total += row.product;
    // Projection convention for DL-46: the verified handoff precedes a settlement at the exact same instant.
    if (row.before) atCompletion += row.product;
  }
  if (manual) {
    if (facts.invoiceVersion !== 1 || total > facts.basis || !await fullyReturned(tx, order)) {
      throw new RetryLater('missing refund product allocation');
    }
    total = facts.basis;
  }
  return { total, atCompletion };
}

/** Re-read committed business facts under the seller-order lock. Event delivery order has no authority. */
export async function classify(tx: Tx, order: Order, now: Date) {
  const facts = await readFacts(tx, order);
  const outcome = await decision(tx, order, now);
  const { completedAt, confirmedAt } = order;
  const failure = facts.noShow ? 'verified_no_show'
    : ['canceled', 'expired', 'declined'].includes(order.status) ? order.status
    : !completedAt || !confirmedAt || order.status !== 'completed' || !facts.handedOver
      || completedAt < confirmedAt || completedAt > now ? 'unfulfilled'
    : order.paymentStatus !== 'succeeded' || !facts.paid ? 'unpaid' : null;
  // Linked refunds are already excluded from ordinary remedies. Apply the
  // approved product total once, independently of the signed gross change.
  const change = !failure && facts.reduction ? await settledReduction(tx, order.id, now) : null;
  const basis = change?.productMinor ?? facts.basis;
  const refund = failure ? { total: 0, atCompletion: 0 } : await refunds(tx, order, { ...facts, basis });
  const retainedProductMinor = basis - refund.total;
  const originalProductMinor = (change?.before ? basis : facts.basis) - refund.atCompletion;
  if (retainedProductMinor < 0) throw new RetryLater('refund exceeds product basis');
  const excluded = outcome && outcome.finding !== 'cleared' ? outcome.finding : null;
  const reason = failure ?? excluded ?? (retainedProductMinor === 0 ? 'full_product_refund'
    : refund.total > 0 || basis < facts.basis ? 'partial_product_retained' : 'completed');
  return {
    counts: !failure && !excluded && retainedProductMinor > 0, reason, completedAt,
    retainedProductMinor, timezone: facts.timezone, source: facts.source, invoiceVersion: facts.invoiceVersion,
    decisionRef: outcome?.ref, originalProductMinor,
    anchorEligible: !failure && (!excluded || excluded === 'qualifying_reversal') && originalProductMinor > 0,
  };
}

// The completion fact is distinct from current volume: a later refund cannot erase the paid handoff.
// The proof audit freezes the original zone even when this order becomes the first only after an appeal.
export async function reconcileMilestone(tx: Tx, pair: Pair, ref: string, now: Date) {
  const { rows: [prior] } = await tx.query(`SELECT * FROM acquisition_milestones
    WHERE acquisition_id=$1 ORDER BY version DESC LIMIT 1`, [pair.id]);
  if (prior?.state === 'disputed') return; // A projection cannot resolve a manual review.
  const { rows: [first] } = await tx.query(`
    SELECT q.id,q.seller_order_id,o.customer_id,q.market_id,a.after->>'timezone' AS timezone
    FROM acquisition_accounts ac JOIN seller_orders o ON o.customer_id=ac.customer_id AND o.maker_id=$2
    JOIN commission_snapshots s ON s.seller_order_id=o.id AND s.source='acquired'
    JOIN qualification_current c ON c.seller_order_id=o.id
    JOIN qualification_events cur ON cur.id=c.event_id
    JOIN qualification_events q ON q.seller_order_id=o.id AND q.producer='verified_completion'
    JOIN audit_events a ON a.subject_type='qualification_event' AND a.subject_id=q.id AND a.action='qualification.verified'
    WHERE ac.acquisition_id=$1 AND (cur.counts OR cur.reason IN ('full_product_refund','qualifying_reversal'))
    ORDER BY q.completed_at,q.seller_order_id LIMIT 1`, [pair.id, pair.makerId]);
  if (!first && (!prior || prior.state === 'voided')) return;
  if (first && prior?.state === 'effective' && first.id === prior.qualification_event_id) return;
  const proof = first?.id ?? prior.qualification_event_id;
  await tx.query(`INSERT INTO acquisition_milestones(acquisition_id,version,acquisition_version,customer_id,maker_id,
      market_id,seller_order_id,qualification_event_id,anchor_at,timezone,anniversary_at,state,decision_ref,recorded_at)
    SELECT $1,$2,$3,$4,q.maker_id,q.market_id,q.seller_order_id,q.id,q.completed_at,$5,
      ((q.completed_at AT TIME ZONE $5)+interval '1 year') AT TIME ZONE $5,$6,$7,$8
    FROM qualification_events q WHERE q.id=$9`, [pair.id, (prior?.version ?? 0) + 1,
    first ? pair.version : prior.acquisition_version, first?.customer_id ?? prior.customer_id,
    first?.timezone ?? prior.timezone, first ? 'effective' : 'voided', ref, now, proof]);
}
