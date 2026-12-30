import type { Queryable } from '../../db/pool';
import { requireAnyRole, type Actor } from '../identity/actor';
import { ACCOUNTS, safeMinor } from '../ledger/journals';
import { getOrder } from '../orders/repo';
import { currentObservationSelect } from './observations';

export async function moneyTrail(db: Queryable, actor: Actor, orderId: string) {
  const order = await getOrder(db, orderId);
  requireAnyRole(actor, ['OWN', 'FIN', 'OPS'], order.marketId);

  const charges = (await db.query(
    `SELECT a.id AS "attemptId", a.attempt_no AS "attemptNo", a.provider, a.provider_account AS account, a.environment,
       a.provider_object_id AS "providerObjectId", a.amount_minor AS "amountMinor", a.currency,
       a.fee_minor AS "originalFeeMinor",
       (a.fee_minor + COALESCE((SELECT sum(p.amount_minor) FROM reconciliation_exceptions e
         JOIN postings p ON p.journal_id = e.correction_journal_id WHERE e.payment_attempt_id = a.id AND p.account = $2), 0))::bigint AS "feeMinor",
       a.status
     FROM payment_attempts a WHERE a.seller_order_id = $1 ORDER BY a.attempt_no`,
    [orderId, ACCOUNTS.processingExpense],
  )).rows;
  const refunds = (await db.query(
    `SELECT r.id AS "refundId", rr.id AS "reservationId", rr.payment_attempt_id AS "chargeAttemptId", r.retry_of AS "retryOf",
       r.attempt_no AS "attemptNo", r.provider, r.provider_account AS account, r.environment, r.provider_object_id AS "providerRefundId",
       rr.amount_minor-rr.credit_minor AS "amountMinor", rr.credit_minor AS "creditMinor",
       rr.amount_minor AS "obligationMinor", rr.currency, r.status, rr.reason
     FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id
     WHERE rr.seller_order_id = $1 ORDER BY rr.created_at, rr.id, r.attempt_no`, [orderId],
  )).rows;
  const providerTransactions = (await db.query(
    `${currentObservationSelect}
     LEFT JOIN payment_attempts a ON a.id = m.payment_attempt_id AND a.provider = m.provider AND a.provider_account = m.provider_account
       AND a.environment = m.environment AND a.currency = m.currency AND a.provider_object_id = o.object_id AND o.kind = 'charge'
     LEFT JOIN refunds r ON r.id = m.refund_attempt_id AND r.provider = m.provider AND r.provider_account = m.provider_account
       AND r.environment = m.environment AND r.provider_object_id = o.object_id AND o.kind = 'refund'
     LEFT JOIN refund_reservations rr ON rr.id = r.reservation_id AND rr.currency = m.currency
     WHERE a.seller_order_id = $1 OR rr.seller_order_id = $1
     ORDER BY o.provider_created_at, m.provider, m.provider_account, m.environment, m.currency, m.transaction_id`, [orderId],
  )).rows;
  const journals = (await db.query(
    `SELECT j.id AS "journalId", j.kind, j.economic_event_key AS "economicEventKey", j.provider_ref AS "providerRef",
       j.currency, j.memo, j.posted_at AS "postedAt", COALESCE((
         SELECT json_agg(json_build_object('account', p.account, 'ownerId', p.owner_id, 'amountMinor', p.amount_minor)
           ORDER BY p.account, p.owner_id, p.amount_minor, p.id)
         FROM postings p WHERE p.journal_id = j.id
       ), '[]'::json) AS postings
     FROM journals j WHERE j.seller_order_id = $1 ORDER BY j.posted_at, j.id`, [orderId],
  )).rows;
  const makerPayable = (await db.query(
    `SELECT maker_id AS "makerId", currency, status, amount_minor AS "amountMinor", eligible_at AS "eligibleAt",
       earned_at AS "earnedAt", reversed_at AS "reversedAt" FROM payables WHERE seller_order_id = $1`, [orderId],
  )).rows[0] ?? null;
  const adjustments = (await db.query(
    `SELECT id, journal_id AS "journalId", currency, amount_minor AS "amountMinor", reason, created_at AS "createdAt"
     FROM maker_adjustments WHERE seller_order_id = $1 ORDER BY created_at, id`, [orderId],
  )).rows;
  const reconciliationRuns = (await db.query(
    `SELECT r.id AS "runId", r.local_date::text AS "localDate", r.finished_at AS "finishedAt",
       r.provider, r.provider_account AS account, r.environment,
       json_agg(json_build_object('observationId', o.id, 'transactionId', m.transaction_id, 'kind', o.kind,
         'currency', m.currency, 'outcome', x.outcome, 'matchedAt', x.matched_at) ORDER BY m.currency, m.transaction_id) AS matches
     FROM reconciliation_matches x JOIN reconciliation_runs r ON r.id = x.run_id
     JOIN provider_balance_movements m ON m.id = x.movement_id AND m.provider = r.provider
       AND m.provider_account = r.provider_account AND m.environment = r.environment
     JOIN provider_balance_observations o ON o.movement_id = m.id AND o.id = x.observation_id
     WHERE x.seller_order_id = $1 AND r.market_id = $2 GROUP BY r.id ORDER BY r.finished_at, r.id`, [orderId, order.marketId],
  )).rows;
  const openExceptions = (await db.query(
    `SELECT id, kind, status FROM reconciliation_exceptions
     WHERE status = 'open' AND seller_order_id = $1 AND market_id = $2 ORDER BY opened_at, id`, [orderId, order.marketId],
  )).rows;
  return {
    orderId, marketId: order.marketId, status: order.status, totalMinor: order.totalMinor,
    charges, refunds: refunds.map(({ creditMinor, obligationMinor, ...row }) =>
      creditMinor ? { ...row, creditMinor, obligationMinor } : row),
    providerTransactions, journals, makerPayable, adjustments, reconciliationRuns, openExceptions,
  };
}

const five = (t: string) => `(${t}."productMinor",${t}."serviceFeeMinor",${t}."deliveryMinor",${t}."taxMinor",${t}."totalMinor")`;
const invoice = (i: string) => `(${i}.net_product_minor,${i}.service_fee_minor,${i}.delivery_minor,${i}.tax_minor,${i}.total_minor)`;
const agreedTotals = (side: string, name: string) => `CROSS JOIN LATERAL jsonb_to_record(v.${side}->'totals')
    AS ${name}("productMinor" bigint,"serviceFeeMinor" bigint,"deliveryMinor" bigint,"taxMinor" bigint,"totalMinor" bigint)`;
export const orderChangeReason = 'order_change';
/**
 * SQL for the agreed price changes whose money is final and posted, one row each: the difference of the two agreed prices, split as the
 * order itself was (P03-FIX-6). The writer, P03-08, follows the contract in docs/delivery/handoffs/P03-FIX-6.md, and a posting that
 * differs in any way is not listed here. So it explains no commission, is flagged by the trail and is never paid out. The order, its
 * payment and its commission record keep their original figures.
 */
export const appliedChanges = `(
  SELECT o.id AS order_id,v.id AS revision_id,v.version,j.id AS journal_id,a.id AS adjustment_id,j.posted_at AS applied_at,
    CASE v.state WHEN 'activated' THEN 'activated' ELSE 'price_only' END AS outcome,
    d.product,d.delivery,d.commission,m.maker
  FROM order_revisions v
  JOIN revision_settlements s ON s.revision_id=v.id AND s.state='succeeded' AND s.currency=v.currency AND s.amount_minor=v.delta_minor
  JOIN seller_orders o ON o.id=v.seller_order_id AND o.currency=v.currency
  JOIN journals j ON j.economic_event_key='revision-applied:'||v.id AND j.kind='revision_applied' AND j.seller_order_id=o.id
    AND j.currency=o.currency AND j.provider_ref IS NULL AND j.posted_at>=s.settled_at
  LEFT JOIN maker_adjustments a ON a.adjustment_key=j.economic_event_key
  ${agreedTotals('base_agreement', 'was')}
  ${agreedTotals('proposed_snapshot', 'now')}
  CROSS JOIN LATERAL (SELECT now."productMinor"-was."productMinor" AS product,now."serviceFeeMinor"-was."serviceFeeMinor" AS fee,
    now."deliveryMinor"-was."deliveryMinor" AS delivery,now."taxMinor"-was."taxMinor" AS tax,
    (now."productMinor"*o.commission_bps+5000)/10000-(was."productMinor"*o.commission_bps+5000)/10000 AS commission) d
  CROSS JOIN LATERAL (SELECT d.product-d.commission+d.delivery AS maker) m
  WHERE v.delta_minor=now."totalMinor"-was."totalMinor" AND v.delta_minor=d.product+d.fee+d.delivery+d.tax
    -- The price it started from is the one that was in force.
    AND CASE v.base_version WHEN 1 THEN ${invoice('o')}=${five('was')}
      ELSE EXISTS (SELECT 1 FROM order_invoices i WHERE i.seller_order_id=o.id AND i.version=v.base_version AND ${invoice('i')}=${five('was')}) END
    -- New terms have their invoice. An agreed price that is owed without new terms never becomes activated.
    AND CASE v.state WHEN 'activated' THEN EXISTS (SELECT 1 FROM order_invoices i WHERE i.revision_id=v.id AND ${invoice('i')}=${five('now')})
      WHEN 'settling' THEN v.delta_minor<0 AND (o.status='completed' OR (o.status='canceled'
        -- Any other cancellation already counts a part of the discount, or all of it, in what it returns.
        AND o.cancel_reason IN ('customer_delivery_cancel_after_dispatch','customer_pickup_cancel'))) ELSE false END
    -- The money itself moved.
    AND (v.delta_minor=0 OR EXISTS (SELECT 1 FROM journals c WHERE c.id=s.journal_id AND c.seller_order_id=o.id
      AND c.kind=CASE WHEN v.delta_minor>0 THEN 'revision_topup' ELSE 'revision_reduction' END))
    -- Nothing of this change's own money is left over or used twice. A cancellation takes from the change that was still open.
    AND 0=(SELECT coalesce(sum(p.amount_minor),0) FROM journals c JOIN postings p ON p.journal_id=c.id AND p.account='${ACCOUNTS.revisionUnapplied}'
      WHERE c.seller_order_id=o.id AND (c.economic_event_key IN ('revision:'||v.id,'revision-dropped:'||v.id,'revision-applied:'||v.id)
        OR (v.state='settling' AND c.economic_event_key='customer-delivery-cancel:'||o.id)
        OR EXISTS (SELECT 1 FROM revision_settlement_links l WHERE l.settlement_id=s.id
          AND c.economic_event_key IN ('capture:'||l.payment_attempt_id,'revision-return:'||l.payment_attempt_id))))
    -- Exactly these lines, and the maker's own record of the difference.
    AND j.posting_count>0 AND j.posting_count=(SELECT count(*) FROM postings p WHERE p.journal_id=j.id)
    AND j.posting_count=num_nonnulls(nullif(v.delta_minor,0),nullif(m.maker,0),nullif(d.commission,0),nullif(d.fee,0),nullif(d.tax,0))
    AND NOT EXISTS (
      SELECT line.account,line.owner,line.amount FROM (VALUES ('${ACCOUNTS.revisionUnapplied}',NULL::uuid,v.delta_minor::bigint),
        ('${ACCOUNTS.makerPayable}',o.maker_id,-m.maker),('${ACCOUNTS.commissionRevenue}',NULL,-d.commission),
        ('${ACCOUNTS.serviceFeeRevenue}',NULL,-d.fee),('${ACCOUNTS.taxPayable}',NULL,-d.tax)) line(account,owner,amount) WHERE line.amount<>0
      EXCEPT SELECT p.account,p.owner_id,p.amount_minor::bigint FROM postings p WHERE p.journal_id=j.id)
    AND CASE m.maker WHEN 0 THEN a.id IS NULL ELSE coalesce(a.journal_id=j.id AND a.reason='${orderChangeReason}' AND a.amount_minor=m.maker
      AND a.seller_order_id=o.id AND a.maker_id=o.maker_id AND a.currency=o.currency AND a.created_at=j.posted_at,false) END
)`;

/** Internal IDs only. A later posting, allocation or settlement may have the
 * very same recorded time. Capture membership in one PostgreSQL statement. */
export interface EvidenceIds {
  orderId: string; snapshotId: string | null; qualificationId: string | null;
  adjustments: string[]; posted: string[]; settled: string[];
  journals: string[]; lines: string[]; batches: string[]; paid: string[]; holds: string[];
}

export async function evidenceIds(db: Queryable, makerId: string, orderIds: string[], weekId: string | null = null) {
  const { rows } = await db.query<EvidenceIds>(`
    WITH cutoff AS (
      SELECT w.id,min(later.calculated_at) AS revised FROM maker_weeks w LEFT JOIN maker_weeks later
        ON later.maker_id=w.maker_id AND later.local_start=w.local_start AND later.version>w.version
      WHERE w.id=$4 AND w.maker_id=$1 GROUP BY w.id
    )
    SELECT o.id AS "orderId",s.id AS "snapshotId",
      CASE WHEN cut.id IS NULL THEN q.event_id ELSE coalesce(a.event,wm.qualification_event_id) END AS "qualificationId",
      ARRAY(SELECT j.id FROM journals j WHERE j.seller_order_id=o.id
        AND (cut.revised IS NULL OR j.posted_at<=cut.revised)
        AND (cut.revised IS NULL OR j.kind<>'tier_correction' OR EXISTS (
          SELECT 1 FROM correction_postings cp JOIN correction_lines l ON l.id=cp.correction_line_id
          JOIN benefit_applications v ON v.id=l.replacement_application_id WHERE cp.journal_id=j.id AND v.version<=a.version))
        AND (j.kind IN ('capture','tier_correction','missing_item_refund','revision_applied') OR EXISTS (SELECT 1 FROM postings p WHERE p.journal_id=j.id AND p.account=$3))
        ORDER BY j.id) AS journals,
      ARRAY(SELECT x.id FROM maker_adjustments x WHERE x.seller_order_id=o.id
        AND (cut.revised IS NULL OR x.created_at<=cut.revised)
        AND (cut.revised IS NULL OR x.reason<>'tier_correction' OR NOT EXISTS (
          SELECT 1 FROM correction_lines l JOIN benefit_applications v ON v.id=l.replacement_application_id
          WHERE x.adjustment_key='tier-correction:'||l.id AND (a.version IS NULL OR v.version>a.version)))
        ORDER BY x.id) AS adjustments,
      ARRAY(SELECT cp.correction_line_id FROM correction_postings cp JOIN correction_lines l ON l.id=cp.correction_line_id
        JOIN benefit_applications v ON v.id=l.replacement_application_id
        WHERE l.seller_order_id=o.id AND (cut.revised IS NULL OR (cp.posted_at<=cut.revised AND v.version<=a.version))
        ORDER BY cp.correction_line_id) AS posted,
      ARRAY(SELECT b.id FROM refund_reservations b JOIN payment_attempts pa ON pa.id=b.payment_attempt_id
        JOIN refunds f ON f.reservation_id=b.id AND f.status='settled' AND f.settled_at<=b.settled_at
          AND f.environment='test' AND f.provider='fake' AND f.provider_account=pa.provider_account
        JOIN journals j ON j.economic_event_key='refund:'||b.id AND j.kind='refund_settled'
          AND j.seller_order_id=o.id AND j.currency=o.currency AND j.provider_ref=f.provider_object_id
        WHERE b.seller_order_id=o.id AND b.currency=o.currency AND b.settled_at IS NOT NULL
          AND (cut.revised IS NULL OR (b.settled_at<=cut.revised AND j.posted_at<=cut.revised))
        ORDER BY b.id) AS settled,
      ARRAY(SELECT l.id FROM correction_lines l JOIN benefit_applications v ON v.id=l.replacement_application_id
        WHERE l.seller_order_id=o.id AND (cut.revised IS NULL OR v.version<=a.version) ORDER BY l.id) AS lines,
      ARRAY(SELECT r.reference FROM economics_reviews r WHERE r.maker_id=o.maker_id AND r.market_id=o.market_id
        AND r.status<>'resolved' AND (cut.revised IS NULL OR r.recorded_at<=cut.revised)
        AND ((r.reference=o.id::text AND r.issue IN ('ambiguous_source','disputed_allocation','unreconciled_totals'))
          OR (r.issue='tier_posting' AND EXISTS (SELECT 1 FROM correction_lines t
            WHERE t.id::text=r.reference AND t.seller_order_id=o.id)))
        AND NOT EXISTS (SELECT 1 FROM economics_reviews later WHERE later.issue=r.issue AND later.reference=r.reference
          AND later.version>r.version AND (cut.revised IS NULL OR later.recorded_at<=cut.revised)) ORDER BY r.id) AS holds,
      b.batches,b.paid
    FROM seller_orders o LEFT JOIN commission_snapshots s ON s.seller_order_id=o.id AND s.maker_id=o.maker_id
      AND s.market_id=o.market_id AND s.currency=o.currency AND s.customer_id=o.customer_id
    LEFT JOIN qualification_current q ON q.seller_order_id=o.id
    LEFT JOIN cutoff cut ON true
    LEFT JOIN week_members wm ON wm.week_id=cut.id AND wm.seller_order_id=o.id
    LEFT JOIN LATERAL (SELECT v.version,(e.after->>'qualificationEventId')::uuid AS event FROM benefit_applications v
      JOIN correction_lines l ON l.replacement_application_id=v.id AND l.seller_order_id=o.id
      JOIN audit_events e ON e.subject_id=l.id AND e.subject_type='correction_line' AND e.action='tier.correction_planned'
        AND e.market_id=o.market_id AND e.actor_kind='service' AND e.after->>'replacementApplicationId'=v.id::text
        AND e.after->'replacementRules'=v.candidates
      WHERE v.seller_order_id=o.id AND v.candidates->0->>'benefitWeekId'=cut.id::text ORDER BY v.version DESC LIMIT 1) a ON true
    CROSS JOIN LATERAL (SELECT coalesce(array_agg(DISTINCT i.batch_id),'{}') AS batches,
        coalesce(array_agg(DISTINCT ps.batch_id) FILTER (WHERE ps.batch_id IS NOT NULL),'{}') AS paid
      FROM maker_adjustments a JOIN payout_items i ON i.adjustment_id=a.id
      JOIN payout_batches pb ON pb.id=i.batch_id AND (cut.revised IS NULL OR pb.scheduled_at<=cut.revised)
      LEFT JOIN payout_settlements ps ON ps.batch_id=i.batch_id AND (cut.revised IS NULL OR ps.observed_at<=cut.revised)
      WHERE a.seller_order_id=o.id AND a.reason='tier_correction') b
    WHERE o.maker_id=$1 AND o.id=ANY($2::uuid[]) ORDER BY o.id`, [makerId, orderIds, ACCOUNTS.commissionRevenue, weekId]);
  return rows;
}

export interface TierJournal {
  journalId: string; kind: string; providerRef: string | null; commissionMinor: number;
  verified: boolean; makerMinor: number;
}

// Deliberately independent of the original display price. Never let an
// unlinked balanced journal explain a sale's corrected commission.
export async function tierJournalTrail(db: Queryable, ids: EvidenceIds, account: string) {
  const { rows } = await db.query<TierJournal>(`
    SELECT j.id AS "journalId", j.kind, j.provider_ref AS "providerRef",
      t.commission AS "commissionMinor",t.maker AS "makerMinor",
      (t.balanced AND j.currency=o.currency AND CASE j.kind
        WHEN 'capture' THEN EXISTS (
          SELECT 1 FROM payment_attempts a JOIN commission_snapshots s ON s.seller_order_id=o.id
          WHERE a.seller_order_id=o.id AND a.provider='fake' AND a.environment='test' AND a.provider_account=$5
            AND a.provider_object_id=j.provider_ref AND j.economic_event_key='capture:'||a.id
            AND a.status='succeeded' AND a.currency=o.currency AND s.id=$6
            AND s.commission_minor=t.commission AND s.maker_payable_minor=t.maker)
        WHEN 'tier_correction' THEN EXISTS (
          SELECT 1 FROM correction_postings p JOIN correction_lines l ON l.id=p.correction_line_id
          JOIN maker_adjustments a ON a.id=p.adjustment_id AND a.journal_id=j.id AND a.reason='tier_correction'
          WHERE p.journal_id=j.id AND a.seller_order_id=o.id AND a.maker_id=o.maker_id AND a.currency=o.currency
            AND l.id=ANY($7::uuid[]) AND l.id=ANY($9::uuid[]) AND a.id=ANY($10::uuid[])
            AND a.amount_minor=t.maker AND l.seller_order_id=o.id AND l.maker_delta_minor=t.maker
            AND l.commission_delta_minor=t.commission AND j.economic_event_key='tier-correction:'||l.id
            AND j.economic_event_key=a.adjustment_key AND j.posting_count=2)
        WHEN 'missing_item_refund' THEN EXISTS (
          SELECT 1 FROM owed_remedies r JOIN item_snapshots i ON i.id=r.line_id AND i.seller_order_id=o.id
          JOIN refund_reservations b ON b.id=r.reservation_id AND b.seller_order_id=o.id AND b.id=ANY($8::uuid[])
            AND b.remedy_key=r.remedy_key AND b.amount_minor=r.amount_minor AND b.currency=o.currency
          JOIN maker_adjustments a ON a.id=ANY($10::uuid[]) AND a.journal_id=j.id AND a.reason='missing_item'
            AND a.adjustment_key=r.remedy_key AND a.amount_minor=t.maker AND a.seller_order_id=o.id
          WHERE r.seller_order_id=o.id AND r.remedy_key=j.economic_event_key AND r.kind='missing_item'
            AND coalesce(r.commission_minor,i.commission_minor)=-t.commission)
        WHEN 'revision_applied' THEN EXISTS (SELECT 1 FROM ${appliedChanges} x WHERE x.order_id=o.id AND x.journal_id=j.id
          AND (x.adjustment_id IS NULL OR x.adjustment_id=ANY($10::uuid[])))
        ELSE false END) AS verified
    FROM journals j JOIN seller_orders o ON o.id=j.seller_order_id
    CROSS JOIN LATERAL (SELECT coalesce(-sum(p.amount_minor) FILTER (WHERE p.account=$3 AND p.owner_id IS NULL),0)::bigint AS commission,
        coalesce(-sum(p.amount_minor) FILTER (WHERE p.account=$4 AND p.owner_id=o.maker_id),0)::bigint AS maker,
        count(*)=j.posting_count AND sum(p.amount_minor)=0 AS balanced FROM postings p WHERE p.journal_id=j.id) t
    WHERE o.id=$1 AND j.id=ANY($2::uuid[]) ORDER BY j.posted_at,j.id`,
  [ids.orderId, ids.journals, ACCOUNTS.commissionRevenue, ACCOUNTS.makerPayable, account, ids.snapshotId, ids.lines,
    ids.settled, ids.posted, ids.adjustments]);

  // The statement includes adjustments even when the posting bridge or the
  // journal is absent. Walk all sale-linked IDs independently of that bridge.
  const { rows: adjustments } = await db.query<{ adjustmentId: string; journalId: string | null; verified: boolean }>(`
    SELECT a.id AS "adjustmentId",a.journal_id AS "journalId",coalesce(
      a.maker_id=o.maker_id AND a.currency=o.currency AND j.economic_event_key=a.adjustment_key
      AND j.seller_order_id=o.id AND j.currency=o.currency AND EXISTS (
        SELECT 1 FROM postings t WHERE t.journal_id=j.id AND t.account=$3 AND t.owner_id=o.maker_id
          AND t.amount_minor=-a.amount_minor::bigint)
      AND CASE a.reason
        WHEN 'tier_correction' THEN j.kind='tier_correction' AND j.id=ANY($4::uuid[]) AND EXISTS (
          SELECT 1 FROM correction_postings p JOIN correction_lines l ON l.id=p.correction_line_id
          WHERE p.adjustment_id=a.id AND p.journal_id=j.id AND p.correction_line_id=ANY($5::uuid[])
            AND l.seller_order_id=o.id AND l.maker_delta_minor=a.amount_minor AND a.adjustment_key='tier-correction:'||l.id)
        WHEN 'missing_item' THEN j.kind='missing_item_refund' AND j.id=ANY($4::uuid[]) AND EXISTS (
          SELECT 1 FROM owed_remedies m WHERE m.remedy_key=a.adjustment_key AND m.seller_order_id=o.id AND m.kind='missing_item')
        WHEN '${orderChangeReason}' THEN j.id=ANY($4::uuid[]) AND EXISTS (
          SELECT 1 FROM ${appliedChanges} x WHERE x.order_id=o.id AND x.journal_id=j.id AND x.adjustment_id=a.id)
        WHEN 'processor_cost_correction' THEN j.kind='maker_processor_cost'
        WHEN 'unrecovered_processor_cost' THEN j.kind='maker_processor_cost'
        WHEN 'customer_late_cancel_retained' THEN j.kind='customer_delivery_cancel'
        ELSE false END,false) AS verified
    FROM maker_adjustments a JOIN seller_orders o ON o.id=a.seller_order_id LEFT JOIN journals j ON j.id=a.journal_id
    WHERE a.seller_order_id=$1 AND a.id=ANY($2::uuid[]) ORDER BY a.id`,
  [ids.orderId, ids.adjustments, ACCOUNTS.makerPayable, ids.journals, ids.posted]);
  const disputed = adjustments.length !== ids.adjustments.length || adjustments.some(a => !a.verified);
  const reconciled = !disputed && rows.length === ids.journals.length && rows.filter(r => r.kind === 'capture').length === 1 &&
    rows.every(r => r.verified);
  return { journals: rows, adjustments, disputed, correctedCommissionMinor: reconciled
    ? safeMinor(rows.reduce((n, r) => n + BigInt(r.commissionMinor), 0n)) : null };
}
