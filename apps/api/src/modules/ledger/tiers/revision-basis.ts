import { applyBps } from '@sah/domain';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { digest } from '../../../platform/idempotency';
import { RetryLater } from '../../../platform/jobs';
import { ACCOUNTS } from '../journals';

// Both readers use seller_orders o. A rejected request or failed send alone
// must not change ordinary or pre-037 qualification and invoice handling.
export const reductionExists = `(to_regprocedure('refund_dropped(uuid)') IS NOT NULL AND EXISTS (
  SELECT 1 FROM order_revisions x JOIN revision_settlements y ON y.revision_id=x.id
  WHERE x.seller_order_id=o.id AND x.delta_minor<0 AND x.state<>'activated'
    AND (y.state='succeeded' OR EXISTS (
      SELECT 1 FROM revision_settlement_links l JOIN refund_reservations rr ON rr.id=l.refund_reservation_id
      WHERE l.settlement_id=y.id AND rr.settled_at IS NOT NULL))))`;

// Keep the same distinction as P03-07's priceOnly. A change to the food or
// address requires the DL-52 Finance notice. Neither kind activates an invoice.
const names = z.array(z.string()).transform(values => values.sort());
const terms = z.object({
  portions: z.int().nullable(), description: z.string().nullable(), address: z.record(z.string(), z.unknown()).nullable(),
  lines: z.array(z.looseObject({
    unitPriceMinor: z.int().nonnegative(), quantity: z.int().positive(),
    ingredients: names, allergensDeclared: names, crossContact: names,
  })).min(1),
  totals: z.strictObject({
    productMinor: z.int().positive(), serviceFeeMinor: z.int().nonnegative(),
    deliveryMinor: z.int().nonnegative(), taxMinor: z.literal(0), totalMinor: z.int().positive(),
  }),
});

function food({ portions, description, address, lines }: z.output<typeof terms>) {
  return digest({ portions, description, address, lines: lines.map(({ unitPriceMinor: _price, ...line }) => line) });
}

// The two debit/credit legs must be those of the exact sealed journal.
// All identifiers and amount expressions here are static SQL fragments.
function pair(journal: string, debit: string, credit: string, amount: string, owner = 'NULL::uuid') {
  return `(${journal}.posting_count=2 AND EXISTS (SELECT 1 FROM postings d JOIN postings c ON c.journal_id=d.journal_id
    WHERE d.journal_id=${journal}.id AND d.currency=o.currency AND c.currency=o.currency
      AND d.account='${debit}' AND d.amount_minor=(${amount}) AND d.owner_id IS NULL
      AND c.account='${credit}' AND c.amount_minor=-(${amount}) AND c.owner_id IS NOT DISTINCT FROM ${owner}))`;
}

interface Reduction {
  base: unknown; proposed: unknown; delta: number; bps: number; before: boolean;
  agreed: boolean; refunded: boolean; reviewed: boolean;
}

/** A negative gross delta can even raise product when delivery gets cheaper.
 * Derive product from the two approved snapshots. Require the original tender,
 * obligation, completed return and service evidence to describe one movement.
 * No 037-only column is referenced on an older database. */
export async function settledReduction(tx: Tx, orderId: string, now: Date) {
  const { rows } = await tx.query<Reduction>(`
    SELECT v.base_agreement AS base,v.proposed_snapshot AS proposed,v.delta_minor AS delta,
      o.service_fee_bps AS bps,s.settled_at<o.completed_at AS before,
      (v.state='settling' AND v.base_version=coalesce(a.active_invoice_version,1)
        AND v.base_agreement->'totals'=jsonb_build_object(
          'productMinor',coalesce(i.net_product_minor,o.net_product_minor),
          'serviceFeeMinor',coalesce(i.service_fee_minor,o.service_fee_minor),
          'deliveryMinor',coalesce(i.delivery_minor,o.delivery_minor),'taxMinor',coalesce(i.tax_minor,o.tax_minor),
          'totalMinor',coalesce(i.total_minor,o.total_minor))
        AND v.created_at<=s.created_at AND s.created_at<=o.completed_at
        AND approval.actor_kind='person' AND approval.actor_id=s.actor_id AND approval.market_id=o.market_id
        AND approval.at=s.created_at AND approval.after=jsonb_build_object(
          'orderId',o.id,'version',v.version,'deltaMinor',v.delta_minor)
        AND (SELECT count(*)=2 FROM revision_votes t WHERE t.revision_id=v.id AND t.decision='approve'
          AND t.terms_digest=v.terms_digest AND t.decided_at BETWEEN v.created_at AND s.created_at
          AND t.actor_id=CASE WHEN t.party='customer' THEN o.customer_id ELSE v.actor_id END)
        AND s.operation_key='revision:'||v.id AND op.kind='order.change_settlement' AND op.subject_id=o.id
        AND op.status='succeeded' AND op.updated_at=s.settled_at
        AND op.result=jsonb_build_object('orderId',o.id,'revisionId',v.id,'version',v.version)) AS agreed,
      (s.state='succeeded' AND s.settled_at BETWEEN s.created_at AND $2 AND s.updated_at<=$2
        AND s.evidence=jsonb_build_object('reservationId',b.id) AND b.remedy_key=s.operation_key
        AND b.reason='order_change_reduction' AND b.amount_minor=-v.delta_minor AND b.settled_at=s.settled_at
        AND b.created_at BETWEEN s.created_at AND s.settled_at AND l.created_at=b.created_at
        AND p.status='succeeded' AND p.provider='fake' AND p.environment='test' AND p.resolved_at<=s.created_at
        AND p.provider_object_id IS NOT NULL AND p.amount_minor::bigint+coalesce(m.amount_minor,0)=o.total_minor
        AND NOT EXISTS (SELECT 1 FROM revision_settlement_links x WHERE x.payment_attempt_id=p.id)
        AND NOT EXISTS (SELECT 1 FROM revision_settlement_compensations x WHERE x.refund_reservation_id=b.id)
        AND j.kind='revision_reduction' AND j.economic_event_key=b.remedy_key AND j.posted_at=b.created_at
        AND ${pair('j', ACCOUNTS.revisionUnapplied, ACCOUNTS.refundObligation, 'b.amount_minor')}
        AND r.settled_at BETWEEN b.created_at AND b.settled_at AND r.provider_account=p.provider_account
        AND r.environment=p.environment AND (
          (b.amount_minor=b.credit_minor AND r.provider='credit' AND r.provider_object_id IS NULL AND s.provider_ref IS NULL)
          OR (b.amount_minor>b.credit_minor AND r.provider=p.provider AND r.provider_object_id IS NOT NULL
            AND (s.provider,s.provider_account,s.environment,s.provider_ref)
              =(r.provider,r.provider_account,r.environment,r.provider_object_id)
            AND cash.kind='refund_settled' AND cash.provider_ref=r.provider_object_id AND cash.posted_at=r.settled_at
            AND ${pair('cash', ACCOUNTS.refundObligation, ACCOUNTS.processorClearing, 'b.amount_minor-b.credit_minor')}))
        AND (b.credit_minor=0 OR (cr.kind='refund' AND cr.reservation_id=m.id AND cr.amount_minor=b.credit_minor
          AND cr.recorded_at=b.settled_at AND credit.kind='credit_tender_return' AND credit.posted_at=b.settled_at
          AND credit.economic_event_key='credit-return:'||b.id
          AND ${pair('credit', ACCOUNTS.refundObligation, ACCOUNTS.customerCredit, 'b.credit_minor', 'o.customer_id')}))
        AND proof.actor_kind='service' AND proof.actor_id IS NULL AND proof.market_id=o.market_id AND proof.at=s.settled_at
        AND proof.after=jsonb_build_object('orderId',o.id,'deltaMinor',v.delta_minor,'reservationId',b.id)) AS refunded,
      (notice.actor_kind='service' AND notice.actor_id IS NULL AND notice.market_id=o.market_id
        AND notice.at BETWEEN s.settled_at AND $2
        AND notice.after=jsonb_build_object('orderId',o.id,'amountMinor',v.delta_minor,'state','succeeded')) AS reviewed
    FROM seller_orders o JOIN order_revisions v ON v.seller_order_id=o.id
    JOIN revision_settlements s ON s.revision_id=v.id
    LEFT JOIN order_agreements a ON a.seller_order_id=o.id
    LEFT JOIN order_invoices i ON i.seller_order_id=o.id AND i.version=a.active_invoice_version
    LEFT JOIN operations op ON op.id=s.operation_id
    LEFT JOIN revision_settlement_links l ON l.settlement_id=s.id
    LEFT JOIN refund_reservations b ON b.id=l.refund_reservation_id
    LEFT JOIN payment_attempts p ON p.id=b.payment_attempt_id
    LEFT JOIN mixed_order_credit m ON m.id=p.credit_reservation_id AND m.seller_order_id=o.id
      AND m.customer_id=o.customer_id AND m.mixed_account=p.provider_account AND m.cash_due_minor=p.amount_minor
    LEFT JOIN refunds r ON r.reservation_id=b.id AND r.status='settled'
    LEFT JOIN credit_tender_returns cr ON cr.refund_reservation_id=b.id
    LEFT JOIN journals j ON j.id=s.journal_id AND j.seller_order_id=o.id AND j.currency=o.currency
    LEFT JOIN journals cash ON cash.economic_event_key='refund:'||b.id AND cash.seller_order_id=o.id AND cash.currency=o.currency
    LEFT JOIN journals credit ON credit.id=cr.journal_id AND credit.seller_order_id=o.id AND credit.currency=o.currency
    LEFT JOIN audit_events approval ON approval.subject_type='order_revision' AND approval.subject_id=v.id
      AND approval.action='order.change_agreed'
    LEFT JOIN audit_events proof ON proof.subject_type='order_revision' AND proof.subject_id=v.id
      AND proof.action='order.change_settled'
    LEFT JOIN audit_events notice ON notice.subject_type='order_revision' AND notice.subject_id=v.id
      AND notice.action='order.change_settlement_review' AND notice.reason='refunded_before_handover'
    WHERE o.id=$1 AND v.state<>'activated' AND v.delta_minor<0
      AND (s.state='succeeded' OR b.settled_at IS NOT NULL)`, [orderId, now]);
  if (rows.length !== 1) throw new RetryLater('missing or ambiguous revision reduction');
  const [row] = rows;
  const base = terms.safeParse(row.base);
  const proposal = terms.safeParse(row.proposed);
  if (!row.agreed || !row.refunded || !base.success || !proposal.success ||
      (!row.reviewed && food(base.data) !== food(proposal.data))) throw new RetryLater('unverified revision reduction');
  const { lines, totals: t } = proposal.data;
  if (lines.reduce((sum, line) => sum + line.quantity * line.unitPriceMinor, 0) !== t.productMinor ||
      applyBps(t.productMinor, row.bps) !== t.serviceFeeMinor ||
      t.totalMinor !== t.productMinor + t.serviceFeeMinor + t.deliveryMinor ||
      t.totalMinor !== base.data.totals.totalMinor + row.delta) throw new RetryLater('invalid reduction amounts');
  return { productMinor: t.productMinor, before: row.before };
}
