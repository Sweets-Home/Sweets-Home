-- A subscription deduction does not authorize a payout. Keep 041's refusal
-- unless this event is part of the exact 042 reservation and 023 settlement.
-- 042 also locks the payable, checks the order and excludes later allocations.
CREATE OR REPLACE FUNCTION subscription_check_paid_import() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source_payable uuid := (NEW.event->>'payableId')::uuid;
BEGIN
  PERFORM lock_subscription_payout_source(source_payable);
  IF EXISTS (SELECT FROM subscription_allocations WHERE payable_id=source_payable)
     AND NOT EXISTS (
       SELECT FROM payout_items i JOIN payout_settlement_lines l USING(batch_id,payable_id)
       JOIN payout_settlements s USING(batch_id)
       WHERE i.payable_id=source_payable AND i.subscription_allocation_ids IS NOT NULL
         AND l.event_id=NEW.event_id AND s.payout_ref=NEW.event->>'payoutRef'
     ) THEN
    RAISE EXCEPTION 'payable already allocated to subscription' USING ERRCODE='23514';
  END IF;
  -- All 021 references use this prefix. A standalone event must not join
  -- a sealed residual group before, during or after its reconciliation.
  IF starts_with(NEW.event->>'payoutRef','fake_payout:') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('subscription:paid:'||(NEW.event->>'payoutRef'),0));
    IF EXISTS (
      SELECT FROM payout_settlements s JOIN payout_items i ON i.batch_id=s.batch_id
      WHERE s.payout_ref=NEW.event->>'payoutRef' AND i.subscription_allocation_ids IS NOT NULL
        AND NOT EXISTS (SELECT FROM payout_settlement_lines l WHERE l.batch_id=s.batch_id
          AND l.event_id=NEW.event_id AND l.payable_id=source_payable)
    ) THEN
      RAISE EXCEPTION 'paid import outside residual payout' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Match the unprefixed fake reference format used in execution/fake.ts.
CREATE FUNCTION subscription_payout_reference(ref text, prefix text DEFAULT '')
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(starts_with(ref,prefix)
    AND length(ref)-length(prefix) BETWEEN 1 AND 200
    AND substr(ref,length(prefix)+1) !~ '^[[:space:]]|[[:space:]]$',false)
$$;

-- Check the immutable command and fake observations, including a replacement's
-- prior failure, return and reviewed destination. The current dispatch and
-- reconciliation authorization checks in the application still apply.
CREATE FUNCTION subscription_execution_matches(b payout_batches, s payout_settlements, acct text)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  e payout_execution_events%ROWTYPE;
  c payout_execution_commands%ROWTYPE;
  current_attempt uuid;
  kind text;
  fact jsonb;
  verified text;
  failed boolean := false;
  returned boolean := false;
  paid boolean := false;
  holds text[] := '{}';
  used_holds text[] := '{}';
  hold_ref text;
  verified_at timestamptz;
  prior_at timestamptz := b.run_at;
BEGIN
  IF EXISTS (
    SELECT FROM payout_execution_commands cmd WHERE cmd.allocation_id=b.id AND NOT EXISTS (
      SELECT FROM payout_execution_events ev WHERE ev.attempt_id=cmd.attempt_id AND ev.event->>'kind'='sent'
    )
  ) THEN RETURN false; END IF;
  FOR e IN SELECT * FROM payout_execution_events WHERE allocation_id=b.id ORDER BY ordinal LOOP
    kind := e.event->>'kind';
    fact := jsonb_build_object('allocationId',b.id,'amountMinor',b.net_minor,'currency',b.currency);
    IF kind IS NULL OR e.recorded_at<prior_at THEN RETURN false; END IF;
    IF kind IN ('held','released') THEN
      hold_ref := e.event->>'holdId';
      IF NOT subscription_payout_reference(hold_ref) OR NOT subscription_payout_reference(e.event->>'id','hold:')
         OR e.event IS DISTINCT FROM fact || jsonb_build_object('id',e.event->>'id','actor',e.event->>'actor',
           'kind',kind,'holdId',hold_ref)
         OR NOT EXISTS (
           SELECT FROM role_grants g WHERE 'FIN:'||g.person_id||':'||g.id=e.event->>'actor'
             AND g.role='FIN' AND (g.market_id IS NULL OR g.market_id=b.market_id)
             AND g.granted_at<=e.recorded_at AND (g.expires_at IS NULL OR g.expires_at>e.recorded_at)
             AND (g.revoked_at IS NULL OR g.revoked_at>e.recorded_at)
         ) THEN RETURN false; END IF;
      IF kind='held' AND NOT (hold_ref=ANY(used_holds)) THEN
        holds := array_append(holds,hold_ref);
        used_holds := array_append(used_holds,hold_ref);
      ELSIF kind='released' AND hold_ref=ANY(holds) THEN
        holds := array_remove(holds,hold_ref);
      ELSE
        RETURN false;
      END IF;
      prior_at := e.recorded_at;
      CONTINUE;
    END IF;

    fact := fact || jsonb_build_object('kind',kind,'attemptId',e.attempt_id);
    IF paid OR e.attempt_id IS NULL THEN RETURN false; END IF;
    IF kind='sent' THEN
      SELECT cmd.* INTO c FROM payout_execution_commands cmd JOIN role_grants g ON g.id=cmd.grant_id
      WHERE cmd.attempt_id=e.attempt_id AND cmd.allocation_id=b.id
        AND cmd.queued_at BETWEEN b.run_at AND e.recorded_at
        AND g.person_id=cmd.person_id AND g.role='FIN' AND (g.market_id IS NULL OR g.market_id=b.market_id)
        AND g.granted_at<=cmd.queued_at AND (g.expires_at IS NULL OR g.expires_at>e.recorded_at)
        AND (g.revoked_at IS NULL OR g.revoked_at>e.recorded_at);
      IF NOT FOUND OR NOT subscription_payout_reference(c.destination)
         OR cardinality(holds)>0 OR c.replaces IS DISTINCT FROM current_attempt
         OR (current_attempt IS NOT NULL AND (c.destination IS DISTINCT FROM verified OR c.queued_at<verified_at)) THEN RETURN false; END IF;
      current_attempt := e.attempt_id;
      failed := false;
      returned := false;
      verified := NULL;
      fact := fact || jsonb_build_object('actor','FIN:'||c.person_id||':'||c.grant_id,'id',c.operation_key,
        'destination',c.destination,'replaces',c.replaces);
    ELSE
      IF e.attempt_id IS DISTINCT FROM current_attempt OR NOT subscription_payout_reference(e.event->>'id','provider:')
         OR jsonb_typeof(e.event->'id') IS DISTINCT FROM 'string' THEN RETURN false; END IF;
      fact := fact || jsonb_build_object('actor','fake:test:'||acct,'id',e.event->>'id');
      IF kind='paid' AND NOT (failed OR returned) THEN
        paid := e.ordinal=s.paid_event AND e.recorded_at=s.observed_at
          AND e.attempt_id=s.attempt_id AND e.payout_ref=s.payout_ref;
        IF NOT paid THEN RETURN false; END IF;
      ELSIF kind='failed' AND NOT failed THEN
        failed := true;
      ELSIF kind='returned' AND NOT returned AND subscription_payout_reference(e.event->>'balanceRef') THEN
        returned := true;
        fact := fact || jsonb_build_object('balanceRef',e.event->>'balanceRef');
      ELSIF kind='destinationVerified' AND failed AND returned THEN
        verified := e.event->>'destination';
        verified_at := e.recorded_at;
        IF NOT subscription_payout_reference(verified) THEN RETURN false; END IF;
        fact := fact || jsonb_build_object('destination',verified);
      ELSE
        RETURN false;
      END IF;
    END IF;
    IF e.event IS DISTINCT FROM fact THEN RETURN false; END IF;
    prior_at := e.recorded_at;
  END LOOP;
  RETURN paid;
END $$;

-- Finance authority is evaluated at each receipt's own timestamp. A later
-- revocation must not invalidate an earlier, properly authorized action.
CREATE FUNCTION subscription_finance_at(person uuid, market uuid, observed timestamptz)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM role_grants g WHERE g.person_id=person AND g.role='FIN'
      AND (g.market_id IS NULL OR g.market_id=market)
      AND g.granted_at<=observed AND (g.expires_at IS NULL OR g.expires_at>observed)
      AND (g.revoked_at IS NULL OR g.revoked_at>observed)
  )
$$;

-- A missing item becomes a receivable only when the refund follows the
-- original payout. Finance may import that payout later, so compare its
-- effective time with the refund and its receipt sequence with the debt.
CREATE FUNCTION subscription_post_payout_debt_matches(
  debt payout_recovery_events, rr refund_reservations, adj maker_adjustments, acct text
) RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT FROM payout_recovery_events paid
    JOIN payables p ON p.seller_order_id=debt.seller_order_id AND p.id::text=paid.event->>'payableId'
      AND p.maker_id=adj.maker_id AND p.currency=debt.currency AND p.status='earned'
    JOIN payout_recovery_groups g ON g.payout_ref=paid.event->>'payoutRef'
      AND g.maker_id=p.maker_id AND g.currency=p.currency AND g.account=acct
    JOIN seller_orders o ON o.id=p.seller_order_id AND o.market_id=g.market_id
    JOIN journals j ON j.id=paid.journal_id AND j.seller_order_id=o.id AND j.currency=g.currency
      AND j.kind='payout_paid' AND j.economic_event_key='payout-paid:'||p.id AND j.provider_ref=g.payout_ref
    JOIN postings proceeds ON proceeds.journal_id=j.id AND proceeds.owner_id=p.maker_id
      AND proceeds.account='liability:maker_payable' AND proceeds.amount_minor>=-adj.amount_minor::bigint
    WHERE paid.payment_attempt_id=debt.payment_attempt_id AND paid.event->>'kind'='paid'
      AND paid.sequence<debt.sequence AND paid.recorded_at<=debt.recorded_at
      AND paid.event->'amountMinor'=to_jsonb(proceeds.amount_minor)
      AND paid.event->'payoutMinor'=to_jsonb(g.amount_minor)
      AND g.paid_at BETWEEN p.eligible_at AND paid.recorded_at
      AND g.paid_at<rr.created_at AND g.paid_at<rr.settled_at
      AND CASE WHEN pg_input_is_valid(paid.event->>'paidAt','timestamptz')
        THEN (paid.event->>'paidAt')::timestamptz=g.paid_at ELSE false END
  ) AND EXISTS (
    SELECT FROM owed_remedies remedy
    JOIN item_snapshots item ON item.id=remedy.line_id AND item.seller_order_id=remedy.seller_order_id
    JOIN journals j ON j.id=adj.journal_id AND j.kind='missing_item_refund'
      AND j.economic_event_key=remedy.remedy_key AND j.seller_order_id=remedy.seller_order_id AND j.currency=rr.currency
    WHERE remedy.reservation_id=rr.id AND remedy.seller_order_id=rr.seller_order_id
      AND remedy.remedy_key=rr.remedy_key AND remedy.kind='missing_item' AND remedy.amount_minor=rr.amount_minor
      AND item.net_minor::bigint+item.service_fee_minor=rr.amount_minor
      AND item.net_minor::bigint-item.commission_minor=-adj.amount_minor::bigint
      AND -adj.amount_minor::bigint BETWEEN 1 AND rr.amount_minor
  )
$$;

-- An offset must close the same immutable claim, in the same fake account.
-- Both journal legs are required even when one paid line has zero cash.
CREATE FUNCTION subscription_offset_matches(b payout_batches, s payout_settlements, acct text)
RETURNS boolean LANGUAGE sql AS $$
  SELECT EXISTS (
    SELECT FROM payout_recovery_events claim
    JOIN payment_attempts a ON a.id=claim.payment_attempt_id
    JOIN seller_orders o ON o.id=a.seller_order_id
    JOIN payout_recovery_events auth ON auth.payment_attempt_id=a.id AND auth.event->>'kind'='authorized'
      AND auth.event->>'authorizationRef'=claim.event->>'authorizationRef'
      AND auth.sequence<claim.sequence AND auth.recorded_at<=claim.recorded_at
    JOIN payout_recovery_events debt ON debt.payment_attempt_id=a.id AND debt.event->>'kind'='receivable'
      AND debt.event->>'refundId'=claim.event->>'refundId'
      AND debt.sequence<auth.sequence AND debt.recorded_at<=auth.recorded_at
    JOIN refunds f ON f.id::text=debt.event->>'refundId' AND f.status='settled'
      AND f.provider='fake' AND f.environment='test' AND f.provider_account=acct
    JOIN refund_reservations rr ON rr.id=f.reservation_id AND rr.payment_attempt_id=a.id
      AND rr.reason='missing_item' AND rr.settled_at=f.settled_at AND rr.settled_at<=debt.recorded_at
    JOIN maker_adjustments adj ON adj.adjustment_key=rr.remedy_key AND adj.seller_order_id=o.id
      AND adj.maker_id=b.maker_id AND adj.currency=b.currency AND adj.reason='missing_item'
    JOIN journals refund ON refund.economic_event_key='refund:'||rr.id AND refund.kind='refund_settled'
      AND refund.seller_order_id=o.id AND refund.currency=b.currency AND refund.provider_ref=f.provider_object_id
    JOIN journals receivable ON receivable.id=debt.journal_id AND receivable.kind='seller_receivable'
      AND receivable.economic_event_key='receivable:'||rr.id AND receivable.provider_ref=f.provider_object_id
      AND receivable.seller_order_id=o.id AND receivable.currency=b.currency
      AND receivable.posted_at=debt.recorded_at AND receivable.posting_count=2
    -- The original journal books the entire principal even for a partial collection.
    JOIN postings principal ON principal.journal_id=receivable.id AND principal.owner_id=b.maker_id
      AND principal.account='asset:maker_receivable' AND principal.amount_minor=-adj.amount_minor::bigint
    JOIN postings payable ON payable.journal_id=receivable.id AND payable.owner_id=b.maker_id
      AND payable.account='liability:maker_payable' AND payable.amount_minor=adj.amount_minor
    JOIN payout_recovery_events r ON r.event->>'claimId'=claim.event_id AND r.payment_attempt_id=a.id
      AND r.sequence>claim.sequence
    JOIN journals j ON j.id=r.journal_id AND j.seller_order_id=o.id AND j.currency=b.currency
    JOIN postings debit ON debit.journal_id=j.id AND debit.owner_id=b.maker_id
      AND debit.account='liability:payout_offset' AND debit.amount_minor=b.offset_minor
    JOIN postings credit ON credit.journal_id=j.id AND credit.owner_id=b.maker_id
      AND credit.account='asset:maker_receivable' AND credit.amount_minor=-b.offset_minor
    WHERE claim.event_id=b.offset_ref AND claim.recorded_at<=b.scheduled_at
      AND a.status='succeeded' AND a.amount_minor=o.total_minor
      AND subscription_post_payout_debt_matches(debt,rr,adj,acct)
      AND subscription_finance_at(debt.actor_id,b.market_id,debt.recorded_at)
      AND subscription_finance_at(auth.actor_id,b.market_id,auth.recorded_at)
      AND subscription_finance_at(claim.actor_id,b.market_id,claim.recorded_at)
      AND subscription_finance_at(r.actor_id,b.market_id,r.recorded_at)
      AND debt.event=jsonb_build_object('id',debt.event_id,'actor',debt.actor_id,'kind','receivable','refundId',f.id)
      AND debt.proof=jsonb_build_object('correction',jsonb_build_object(
        'refundId',f.id,'reservationId',rr.id,'refundRef',f.provider_object_id,'amountMinor',rr.amount_minor,
        'settlementJournalId',refund.id,'principalMinor',-adj.amount_minor::bigint,'adjustmentJournalId',adj.journal_id))
      AND auth.event->>'authorizationRef' ~ '^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,199}$'
      AND auth.event=jsonb_build_object('id',auth.event_id,'actor',auth.actor_id,'kind','authorized',
        'method','offset','refundId',f.id,'authorizationRef',auth.event->>'authorizationRef',
        'amountMinor',auth.event->'amountMinor')
      AND CASE WHEN jsonb_typeof(auth.event->'amountMinor')='number' THEN
        (auth.event->>'amountMinor')::numeric BETWEEN b.offset_minor AND -adj.amount_minor::bigint
        AND trunc((auth.event->>'amountMinor')::numeric)=(auth.event->>'amountMinor')::numeric
        ELSE false END
      AND auth.proof='{}' AND claim.proof='{}'
      AND claim.event=jsonb_build_object('id',claim.event_id,'actor',claim.actor_id,'kind','offset',
        'batchId',b.id,'refundId',f.id,'authorizationRef',auth.event->>'authorizationRef',
        'amountMinor',b.offset_minor,'availableMinor',b.net_minor+b.offset_minor)
      AND (o.maker_id,o.market_id,o.currency)=(b.maker_id,b.market_id,b.currency)
      AND a.provider='fake' AND a.environment='test' AND a.provider_account=acct
      AND r.event_id='collection:'||b.id AND r.recorded_at>=s.observed_at
      AND r.event=jsonb_build_object('id',r.event_id,'actor',r.actor_id,'kind','collected',
        'claimId',b.offset_ref,'balanceRef','offset:'||s.payout_ref,'amountMinor',b.offset_minor)
      AND r.proof=jsonb_build_object('settlement',jsonb_build_object('batchId',b.id,'offsetMinor',b.offset_minor))
      AND j.kind='recovery_offset' AND j.provider_ref='offset:'||s.payout_ref AND j.posting_count=2
      AND j.economic_event_key='recovered:'||b.offset_ref AND j.posted_at=r.recorded_at
  )
$$;

-- No cross-sale carry on a partially consumed batch. Verify reductions and
-- posted tier corrections on the same sale before adding signed positions.
CREATE FUNCTION subscription_adjustments_match(b payout_batches, acct text)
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

-- 023 still checks group, attempt, every member and aggregate totals.
-- Recompute each position, as two altered proceeds can cancel in the sum.
-- Run on the settlement even if a recovery event is mislabeled.
CREATE FUNCTION check_subscription_settlement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  b payout_batches%ROWTYPE;
  acct text;
  line record;
  remaining bigint;
  share bigint;
BEGIN
  SELECT * INTO STRICT b FROM payout_batches WHERE id=NEW.batch_id;
  -- Even SET CONSTRAINTS IMMEDIATE must see the complete reservation.
  IF (SELECT count(*) FROM payout_items WHERE batch_id=b.id)<>b.item_count THEN
    RAISE EXCEPTION 'incomplete payout reservation' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (SELECT FROM payout_items WHERE batch_id=b.id AND subscription_allocation_ids IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  PERFORM allocation_id FROM payout_executions WHERE allocation_id=b.id FOR NO KEY UPDATE;
  IF EXISTS (
    SELECT FROM payout_recovery_events r
    WHERE r.event->>'payoutRef'=NEW.payout_ref AND r.event->>'kind'='paid'
      AND NOT EXISTS (SELECT FROM payout_settlement_lines l WHERE l.batch_id=b.id AND l.event_id=r.event_id)
  ) THEN
    RAISE EXCEPTION 'additional payment on residual payout' USING ERRCODE='23514';
  END IF;
  SELECT x.account INTO acct FROM payout_executions x JOIN payout_subscription_checks k
    ON k.batch_id=x.allocation_id AND k.account=x.account
  WHERE x.allocation_id=b.id AND x.run_at=b.run_at AND date_trunc('milliseconds',NEW.observed_at)=NEW.observed_at;
  IF NOT FOUND OR NOT subscription_execution_matches(b,NEW::payout_settlements,acct) THEN
    RAISE EXCEPTION 'unverified subscription payout execution' USING ERRCODE='23514';
  END IF;
  IF (b.offset_minor>0 AND NOT subscription_offset_matches(b,NEW::payout_settlements,acct))
     OR NOT subscription_adjustments_match(b,acct) THEN
    RAISE EXCEPTION 'unverified subscription payout correction' USING ERRCODE='23514';
  END IF;

  remaining := b.offset_minor;
  FOR line IN
    SELECT p.id,p.seller_order_id,i.amount_minor::bigint+coalesce(d.delta,0) AS proceeds
    FROM payout_items i JOIN payables p ON p.id=i.payable_id
    LEFT JOIN (
      SELECT a.seller_order_id,sum(k.amount_minor) AS delta
      FROM payout_items k JOIN maker_adjustments a ON a.id=k.adjustment_id
      WHERE k.batch_id=b.id GROUP BY a.seller_order_id
    ) d USING(seller_order_id)
    WHERE i.batch_id=b.id ORDER BY i.position
  LOOP
    share := least(remaining,line.proceeds);
    remaining := remaining-share;
    IF NOT EXISTS (
      SELECT FROM payout_settlement_lines l
      JOIN payout_recovery_events r ON r.event_id=l.event_id AND r.seller_order_id=line.seller_order_id
      JOIN seller_orders o ON o.id=r.seller_order_id
      JOIN payment_attempts a ON a.id=r.payment_attempt_id
      JOIN journals capture ON capture.economic_event_key='capture:'||a.id AND capture.kind='capture'
        AND capture.seller_order_id=o.id AND capture.currency=b.currency AND capture.provider_ref=a.provider_object_id
      JOIN journals j ON j.id=r.journal_id AND j.seller_order_id=o.id AND j.currency=b.currency
      WHERE l.batch_id=b.id AND l.payable_id=line.id AND l.event_id='settlement:'||line.id
        AND l.proceeds_minor=line.proceeds AND l.offset_minor=share
        AND (o.maker_id,o.market_id,o.currency)=(b.maker_id,b.market_id,b.currency)
        AND o.status='completed' AND o.payment_status='succeeded' AND a.status='succeeded'
        AND capture.posted_at<=o.completed_at AND a.amount_minor=o.total_minor AND a.currency=b.currency AND a.provider='fake'
        AND a.environment='test' AND a.provider_account=acct
        AND r.recorded_at>=NEW.observed_at AND subscription_finance_at(r.actor_id,b.market_id,r.recorded_at)
        AND r.event=jsonb_build_object('kind','paid','id',r.event_id,'actor',r.actor_id,
          'payableId',line.id,'allocationRef',b.id||':'||line.id,'payoutRef',NEW.payout_ref,
          'paidAt',to_char(NEW.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'payoutMinor',b.net_minor,'amountMinor',line.proceeds)
        AND r.proof=jsonb_build_object('settlement',jsonb_build_object('batchId',b.id,'offsetMinor',share))
        AND j.kind='payout_paid' AND j.economic_event_key='payout-paid:'||line.id
        AND j.provider_ref=NEW.payout_ref AND j.posted_at=r.recorded_at
        -- 007 enforces the declared count, currency and balance at commit.
        AND j.posting_count=1+(share>0)::int+(line.proceeds>share)::int
        AND EXISTS (SELECT FROM postings p WHERE p.journal_id=j.id AND p.account='liability:maker_payable'
          AND p.owner_id=b.maker_id AND p.amount_minor=line.proceeds)
        AND (share=0 OR EXISTS (SELECT FROM postings p WHERE p.journal_id=j.id AND p.account='liability:payout_offset'
          AND p.owner_id=b.maker_id AND p.amount_minor=-share))
        AND (share=line.proceeds OR EXISTS (SELECT FROM postings p WHERE p.journal_id=j.id
          AND p.account='asset:processor_clearing' AND p.owner_id IS NULL AND p.amount_minor=share-line.proceeds))
    ) THEN
      RAISE EXCEPTION 'unverified subscription payout line' USING ERRCODE='23514';
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER subscription_settlement_complete AFTER INSERT ON payout_settlements
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_subscription_settlement();

-- Serialize any competing late attempt with the settlement check. A command
-- or attempt fact cannot be appended to an already settled residual payout.
-- Finance hold metadata can still be recorded and full batches are unchanged.
CREATE FUNCTION check_subscription_attempt_open() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM payout_items WHERE batch_id=NEW.allocation_id AND subscription_allocation_ids IS NOT NULL) THEN
    IF current_setting('transaction_isolation') NOT IN ('read committed','read uncommitted') THEN
      RAISE EXCEPTION 'residual payout needs a fresh read after execution lock' USING ERRCODE='25000';
    END IF;
    PERFORM allocation_id FROM payout_executions WHERE allocation_id=NEW.allocation_id FOR NO KEY UPDATE;
    IF EXISTS (SELECT FROM payout_settlements WHERE batch_id=NEW.allocation_id) THEN
      RAISE EXCEPTION 'subscription payout already settled' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER subscription_attempt_open BEFORE INSERT ON payout_execution_commands
  FOR EACH ROW EXECUTE FUNCTION check_subscription_attempt_open();
CREATE TRIGGER subscription_attempt_result_open BEFORE INSERT ON payout_execution_events
  FOR EACH ROW WHEN (NEW.attempt_id IS NOT NULL OR coalesce(NEW.event->>'kind','') NOT IN ('held','released')) EXECUTE FUNCTION check_subscription_attempt_open();
