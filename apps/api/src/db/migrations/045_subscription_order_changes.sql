-- P06-12T. Extend 043's proof for an already frozen subscription batch.
-- The caller still verifies execution, every sale, the offset and the total.
SET LOCAL lock_timeout = '5s';

-- Cash only. The money behind a revision must be the linked top-up or
-- the settled refund of this order's original charge on the same account.
CREATE FUNCTION subscription_change_funded(
  s revision_settlements, acct text, sealed_at timestamptz, sale payout_items
)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM seller_orders o
    JOIN payment_attempts original ON original.seller_order_id=o.id AND original.revision_settlement_id IS NULL
      AND original.status='succeeded' AND original.credit_reservation_id IS NULL
      AND original.amount_minor=o.total_minor AND original.currency=o.currency
      AND (original.provider,original.environment,original.provider_account)=('fake','test',acct)
    JOIN payment_customers customer ON customer.person_id=o.customer_id AND customer.provider='fake'
      AND customer.customer_ref=original.customer_ref
    JOIN journals capture ON capture.economic_event_key='capture:'||original.id AND capture.kind='capture'
      AND capture.seller_order_id=o.id AND capture.currency=o.currency AND capture.provider_ref=original.provider_object_id
      AND capture.posted_at=o.confirmed_at AND original.resolved_at=o.confirmed_at
      AND original.dispatched_at BETWEEN original.created_at AND original.resolved_at
      AND btrim(original.provider_object_id)<>''
    JOIN revision_settlement_links link ON link.settlement_id=s.id AND link.created_at BETWEEN s.created_at AND s.settled_at
    JOIN journals money ON money.id=s.journal_id AND money.seller_order_id=o.id AND money.currency=o.currency
    WHERE o.id=s.seller_order_id AND s.state='succeeded' AND s.settled_at<=sealed_at
      AND (s.provider,s.environment,s.provider_account)=('fake','test',acct) AND btrim(s.provider_ref)<>''
      -- A top-up or late capture to return is not the original sale. Exactly
      -- one capture journal must establish that sale, even before settlement.
      AND NOT EXISTS (SELECT FROM journals other WHERE other.seller_order_id=o.id
        AND other.kind='capture' AND other.id<>capture.id)
      AND NOT EXISTS (
        SELECT FROM payout_settlement_lines l JOIN payout_recovery_events e ON e.event_id=l.event_id
        WHERE l.batch_id=sale.batch_id AND l.payable_id=sale.payable_id
          AND e.payment_attempt_id IS DISTINCT FROM original.id)
      -- Mirror postCaptureJournal on the cash path. The ledger omits zeros.
      AND capture.posting_count=num_nonnulls(nullif(o.total_minor,0),nullif(o.maker_payable_minor,0),
        nullif(o.commission_minor,0),nullif(o.service_fee_minor,0),nullif(o.tax_minor,0))
      AND NOT EXISTS (
        SELECT line.* FROM (VALUES
          ('asset:processor_clearing',NULL::uuid,o.total_minor::bigint),
          ('liability:maker_payable',o.maker_id,-o.maker_payable_minor::bigint),
          ('revenue:commission',NULL,-o.commission_minor::bigint),
          ('revenue:service_fee',NULL,-o.service_fee_minor::bigint),
          ('liability:tax_payable',NULL,-o.tax_minor::bigint)
        ) line(account,owner,amount) WHERE line.amount<>0
        EXCEPT ALL SELECT p.account,p.owner_id,p.amount_minor FROM postings p
          WHERE p.journal_id=capture.id AND p.currency=o.currency)
      AND money.posting_count=2
      -- Leave ambiguous or disputed funding for review. New facts after the
      -- freeze belong to recovery and cannot alter this sealed allocation.
      AND NOT EXISTS (SELECT FROM revision_settlement_links other WHERE other.settlement_id=s.id AND other.id<>link.id)
      AND NOT EXISTS (SELECT FROM payout_recovery_events e WHERE e.payment_attempt_id IN (original.id,link.payment_attempt_id)
        AND e.event->>'kind'='dispute' AND e.recorded_at<=sealed_at)
      AND (
        (s.amount_minor>0 AND EXISTS (
          SELECT FROM payment_attempts extra
          WHERE extra.id=link.payment_attempt_id AND extra.revision_settlement_id=s.id
            AND extra.operation_id=s.operation_id AND extra.seller_order_id=o.id AND extra.customer_ref=original.customer_ref
            AND extra.status='succeeded' AND extra.amount_minor=s.amount_minor AND extra.currency=s.currency
            AND (extra.provider,extra.environment,extra.provider_account,extra.provider_object_id)
              =(s.provider,s.environment,s.provider_account,s.provider_ref)
            AND s.evidence->>'attemptId'=extra.id::text AND NOT (s.evidence ? 'reservationId')
            AND extra.created_at=link.created_at
            AND extra.dispatched_at BETWEEN extra.created_at AND s.settled_at AND extra.resolved_at=s.settled_at
            AND NOT EXISTS (SELECT FROM refund_reservations r WHERE r.payment_attempt_id=extra.id AND r.created_at<=sealed_at)
            AND money.kind='revision_topup' AND money.economic_event_key='capture:'||extra.id
            AND money.posted_at=s.settled_at AND money.provider_ref=s.provider_ref
            AND NOT EXISTS (
              VALUES ('asset:processor_clearing',s.amount_minor::bigint),('liability:revision_unapplied',-s.amount_minor::bigint)
              EXCEPT SELECT p.account,p.amount_minor FROM postings p
                WHERE p.journal_id=money.id AND p.owner_id IS NULL AND p.currency=o.currency)
        )) OR
        (s.amount_minor<0 AND EXISTS (
          SELECT FROM refund_reservations rr
          JOIN refunds f ON f.reservation_id=rr.id AND f.status='settled' AND f.settled_at=rr.settled_at
            AND (f.provider,f.environment,f.provider_account,f.provider_object_id)
              =(s.provider,s.environment,s.provider_account,s.provider_ref)
          JOIN journals j ON j.economic_event_key='refund:'||rr.id AND j.kind='refund_settled'
            AND j.seller_order_id=o.id AND j.currency=o.currency AND j.provider_ref=f.provider_object_id
          WHERE rr.id=link.refund_reservation_id AND rr.payment_attempt_id=original.id
            AND s.evidence->>'reservationId'=rr.id::text AND NOT (s.evidence ? 'attemptId')
            AND rr.remedy_key='revision:'||s.revision_id
            AND rr.reason='order_change_reduction' AND rr.amount_minor=-s.amount_minor::bigint AND rr.credit_minor=0
            AND rr.created_at=link.created_at AND rr.settled_at=s.settled_at
            AND f.created_at BETWEEN rr.created_at AND f.dispatched_at AND f.dispatched_at<=f.settled_at
            AND money.kind='revision_reduction' AND money.economic_event_key=rr.remedy_key
            AND money.posted_at=rr.created_at AND money.provider_ref IS NULL
            AND j.posted_at=f.settled_at AND j.posting_count=2 AND NOT EXISTS (
              VALUES (money.id,'liability:revision_unapplied',rr.amount_minor::bigint),
                     (money.id,'liability:refund_obligation',-rr.amount_minor::bigint),
                     (j.id,'liability:refund_obligation',rr.amount_minor::bigint),
                     (j.id,'asset:processor_clearing',-rr.amount_minor::bigint)
              EXCEPT SELECT p.journal_id,p.account,p.amount_minor FROM postings p
                WHERE p.journal_id IN (money.id,j.id) AND p.owner_id IS NULL AND p.currency=o.currency)
        ))
      )
  )
$$;

-- Reconstruct appliedChanges from typed invoice amounts. Migration 028
-- binds both invoice links and the original to this order, both votes to
-- this revision's digest, and the settled amount to its signed delta.
CREATE FUNCTION subscription_order_change_matches(
  b payout_batches, acct text, a maker_adjustments, sale payout_items
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id
    JOIN payout_signals funds ON funds.reference=sale.availability_ref AND funds.payable_id=p.id
    JOIN order_revisions v ON v.seller_order_id=o.id AND a.adjustment_key='revision-applied:'||v.id
    JOIN revision_settlements s ON s.revision_id=v.id
    JOIN order_invoices i ON i.revision_id=v.id
    JOIN order_invoices prev ON prev.id=i.previous_invoice_id AND prev.version=v.base_version
    JOIN order_invoices orig ON orig.id=i.original_invoice_id
    JOIN order_agreements g ON g.seller_order_id=o.id AND g.active_invoice_version>=i.version
    JOIN revision_votes buyer ON buyer.revision_id=v.id AND buyer.party='customer'
      AND buyer.decision='approve' AND buyer.actor_id=i.customer_approved_by
    JOIN revision_votes maker ON maker.revision_id=v.id AND maker.party='maker'
      AND maker.decision='approve' AND maker.actor_id=i.maker_approved_by
    JOIN journals j ON j.id=a.journal_id AND j.kind='revision_applied' AND j.provider_ref IS NULL
      AND j.currency=o.currency AND j.posted_at=a.created_at
    CROSS JOIN LATERAL (SELECT i.net_product_minor::bigint-prev.net_product_minor AS product,
      i.delivery_minor::bigint-prev.delivery_minor AS delivery,i.service_fee_minor::bigint-prev.service_fee_minor AS fee,
      i.tax_minor::bigint-prev.tax_minor AS tax,
      (i.net_product_minor::bigint*o.commission_bps+5000)/10000
        -(prev.net_product_minor::bigint*o.commission_bps+5000)/10000 AS commission) d
    CROSS JOIN LATERAL (SELECT p.amount_minor::bigint+greatest(0,(
        SELECT sum(k.amount_minor) FROM payout_items k JOIN maker_adjustments adj ON adj.id=k.adjustment_id
        WHERE k.batch_id=b.id AND adj.seller_order_id=o.id AND adj.reason='order_change')) AS required_minor) coverage
    WHERE p.id=sale.payable_id AND o.id=a.seller_order_id AND o.status='completed' AND o.payment_status='succeeded'
      AND (o.maker_id,o.market_id,o.currency)=(b.maker_id,b.market_id,b.currency)
      AND v.state='activated' AND v.created_at BETWEEN o.confirmed_at AND s.created_at
      AND buyer.decided_at BETWEEN v.created_at AND s.created_at AND maker.decided_at BETWEEN v.created_at AND s.created_at
      AND prev.issued_at<=v.created_at AND i.issued_at BETWEEN s.settled_at AND o.completed_at
      AND i.issued_at=v.resolved_at AND i.issued_at=j.posted_at AND i.created_at=i.issued_at
      AND g.created_at<=i.issued_at AND g.updated_at>=i.issued_at
      AND (orig.net_product_minor,orig.service_fee_minor,orig.delivery_minor,orig.tax_minor,orig.total_minor)
        =(o.net_product_minor,o.service_fee_minor,o.delivery_minor,o.tax_minor,o.total_minor)
      AND v.base_agreement->'totals' @> jsonb_build_object('productMinor',prev.net_product_minor,
        'serviceFeeMinor',prev.service_fee_minor,'deliveryMinor',prev.delivery_minor,'taxMinor',prev.tax_minor,'totalMinor',prev.total_minor)
      AND v.proposed_snapshot->'totals' @> jsonb_build_object('productMinor',i.net_product_minor,
        'serviceFeeMinor',i.service_fee_minor,'deliveryMinor',i.delivery_minor,'taxMinor',i.tax_minor,'totalMinor',i.total_minor)
      AND v.delta_minor=d.product+d.fee+d.delivery+d.tax AND a.amount_minor=d.product-d.commission+d.delivery
      -- 007 enforces the declared count and currency at commit. Include
      -- every nonzero signed line, including the maker's own liability.
      AND j.posting_count=2+num_nonnulls(nullif(d.commission,0),nullif(d.fee,0),nullif(d.tax,0))
      AND NOT EXISTS (
        SELECT line.* FROM (VALUES ('liability:revision_unapplied',NULL::uuid,v.delta_minor::bigint),
          ('liability:maker_payable',o.maker_id,-a.amount_minor::bigint),('revenue:commission',NULL,-d.commission),
          ('revenue:service_fee',NULL,-d.fee),('liability:tax_payable',NULL,-d.tax)) line(account,owner,amount)
        WHERE line.amount<>0
        EXCEPT SELECT t.account,t.owner_id,t.amount_minor FROM postings t WHERE t.journal_id=j.id)
      AND subscription_change_funded(s,acct,b.scheduled_at,sale)
      AND 0=(SELECT coalesce(sum(t.amount_minor),0) FROM journals c JOIN postings t ON t.journal_id=c.id
        WHERE c.seller_order_id=o.id AND t.account='liability:revision_unapplied' AND c.posted_at<=b.scheduled_at
          AND (c.economic_event_key IN ('revision:'||v.id,'revision-dropped:'||v.id,a.adjustment_key)
            OR EXISTS (SELECT FROM revision_settlement_links l WHERE l.settlement_id=s.id
              AND c.economic_event_key IN ('capture:'||l.payment_attempt_id,'revision-return:'||l.payment_attempt_id))))
      -- Match the scheduler's last pre-cutoff signal, including all signed
      -- price changes on this sale. No interrupted backing before the seal.
      AND (a.amount_minor<0 OR a.created_at<b.cutoff_at AND funds.observed_at>=j.posted_at)
      AND funds.amount_minor>=coverage.required_minor
      AND NOT EXISTS (
        SELECT FROM payout_signals later WHERE later.payable_id=p.id AND later.kind IN ('available','unavailable')
          AND (later.maker_id,later.market_id,later.currency)=(b.maker_id,b.market_id,b.currency)
          AND later.observed_at>funds.observed_at AND later.observed_at<=b.scheduled_at
          AND (later.observed_at<b.cutoff_at OR later.kind='unavailable' OR later.amount_minor<coverage.required_minor))
  )
$$;

-- Preserve the signed omission check and both original 043 branches.
CREATE OR REPLACE FUNCTION subscription_adjustments_match(b payout_batches, acct text)
RETURNS boolean LANGUAGE sql AS $$
  -- A sealed total alone cannot prove that an existing debit was included.
  SELECT NOT EXISTS (
    SELECT FROM payout_items i JOIN payables p ON p.id=i.payable_id
    JOIN maker_adjustments a ON a.seller_order_id=p.seller_order_id
    WHERE i.batch_id=b.id AND a.amount_minor<>0 AND a.created_at<=b.scheduled_at
      AND (a.amount_minor<0 OR a.created_at<b.cutoff_at)
      AND NOT EXISTS (SELECT FROM payout_items adj WHERE adj.batch_id=b.id AND adj.adjustment_id=a.id)
  ) AND NOT EXISTS (
    SELECT FROM payout_items i JOIN maker_adjustments a ON a.id=i.adjustment_id
    WHERE i.batch_id=b.id AND NOT EXISTS (
      SELECT FROM payout_items same_sale JOIN payables p ON p.id=same_sale.payable_id
      JOIN journals j ON j.id=a.journal_id AND j.seller_order_id=p.seller_order_id
      JOIN postings m ON m.journal_id=j.id AND m.account='liability:maker_payable'
        AND m.owner_id=b.maker_id AND m.amount_minor=-i.amount_minor::bigint
      WHERE same_sale.batch_id=b.id AND p.seller_order_id=a.seller_order_id
        AND j.economic_event_key=a.adjustment_key AND a.created_at<=b.scheduled_at
        AND (
          (a.reason='order_change' AND subscription_order_change_matches(b,acct,a,same_sale)) OR
          (a.reason='missing_item' AND j.kind='missing_item_refund' AND i.amount_minor<0 AND EXISTS (
            SELECT FROM owed_remedies remedy JOIN refund_reservations rr ON rr.id=remedy.reservation_id
            JOIN refunds f ON f.reservation_id=rr.id AND f.status='settled' AND f.settled_at=rr.settled_at
            WHERE remedy.remedy_key=a.adjustment_key AND remedy.seller_order_id=p.seller_order_id
              AND remedy.kind='missing_item' AND remedy.product_minor-remedy.commission_minor=-i.amount_minor::bigint
              AND rr.seller_order_id=p.seller_order_id AND rr.reason='missing_item' AND rr.amount_minor=remedy.amount_minor
              AND rr.settled_at<=b.scheduled_at AND f.provider='fake' AND f.environment='test' AND f.provider_account=acct
          )) OR
          (a.reason='tier_correction' AND j.kind='tier_correction' AND j.posted_at=a.created_at
           AND j.posting_count=2 AND a.created_at<b.cutoff_at AND EXISTS (
            SELECT FROM correction_postings cp JOIN audit_events e ON e.subject_id=cp.correction_line_id
            JOIN postings fee ON fee.journal_id=j.id AND fee.account='revenue:commission'
              AND fee.owner_id IS NULL AND fee.amount_minor=i.amount_minor
            WHERE cp.adjustment_id=a.id AND cp.journal_id=j.id AND cp.posted_at=a.created_at
              AND a.adjustment_key='tier-correction:'||cp.correction_line_id
              AND e.action='tier.posted' AND e.subject_type='correction_line' AND e.market_id=b.market_id
              AND e.at=cp.posted_at AND e.after->>'account'=acct AND e.after->>'adjustmentId'=a.id::text
              AND e.after->>'journalId'=j.id::text
          ))
        )
    )
  )
$$;
