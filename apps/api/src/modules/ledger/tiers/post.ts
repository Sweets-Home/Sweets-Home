import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { RetryLater } from '../../../platform/jobs';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority } from '../../identity/actor';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { uuid } from '../../orders/validation';
import { requireCommissionFixture } from '../../payments/commission-snapshot';
import { ACCOUNTS, postJournal } from '../journals';
import { lockPayoutScope, type PayoutScope } from '../payouts/inputs';
import { check } from '../recovery/replay';
import { allocate } from './benefits';
import { classify, lockOrder } from './qualification';
import { reprice } from './recompute';

const request = z.strictObject({
  lineId: uuid, actorId: uuid, authorizationId: uuid, inputVersion: z.int().positive(),
  makerId: uuid, marketId: uuid, currency: z.string().regex(/^[A-Z]{3}$/),
});
type Request = z.infer<typeof request>;
const key = (id: string) => 'tier-correction:' + id;
export const tierReason = 'tier_correction';

interface Line extends PayoutScope {
  id: string; orderId: string; inputVersion: number; applicationId: string; version: number;
  trigger: string; batchId: string; localStart: string; benefitWeek: string;
  plan: 'premium' | 'basic'; amount: number; basis: number; recognized: number; prior: number;
  created: Date; payableId: string;
}

async function correction(tx: Tx, id: string) {
  const { rows } = await tx.query<Line>(`
    SELECT l.id,l.maker_id AS "makerId",l.currency,l.seller_order_id AS "orderId",o.market_id AS "marketId",
      r.input_version AS "inputVersion",r.trigger_event AS trigger,r.id AS "batchId",w.local_start::text AS "localStart",
      a.id AS "applicationId",a.version,a.candidates->0->>'benefitWeek' AS "benefitWeek",
      coalesce(b.plan,prior.plan) AS plan,l.maker_delta_minor AS amount,l.retained_basis_minor AS basis,
      l.recognized_commission_minor AS recognized,l.prior_adjustment_minor AS prior,l.created_at AS created,
      p.id AS "payableId"
    FROM correction_lines l JOIN tier_recalculations r ON r.id=l.recalculation_id
    JOIN maker_weeks w ON w.id=r.qualifying_week_id AND w.state='closed'
    JOIN seller_orders o ON o.id=l.seller_order_id AND o.maker_id=l.maker_id AND o.currency=l.currency
    JOIN payables p ON p.seller_order_id=o.id AND p.maker_id=l.maker_id AND p.currency=l.currency
    JOIN benefit_applications a ON a.id=l.replacement_application_id AND a.source='marketplace'
    LEFT JOIN tier_benefits b ON b.id=a.benefit_id
    LEFT JOIN benefit_applications old ON old.id=l.original_application_id
    LEFT JOIN tier_benefits prior ON prior.id=old.benefit_id
    JOIN audit_events e ON e.subject_id=l.id AND e.subject_type='correction_line'
      AND e.action='tier.correction_planned' AND e.actor_kind='service' AND e.market_id=o.market_id AND e.at=l.created_at
      AND e.after->>'orderId'=o.id::text AND e.after->>'recalculationId'=r.id::text
      AND e.after->>'replacementApplicationId'=a.id::text AND e.after->'replacementRules'=a.candidates
      AND (e.after->>'originalApplicationId') IS NOT DISTINCT FROM l.original_application_id::text
      AND e.after->'delta'=to_jsonb(l.commission_delta_minor) AND e.after->'target'=to_jsonb(l.target_commission_minor)
      AND e.after->'previous'=to_jsonb(l.prior_adjustment_minor) AND e.after->'recognized'=to_jsonb(l.recognized_commission_minor)
    WHERE l.id=$1 FOR UPDATE OF l`, [id]);
  check(rows.length === 1, 'Missing or ambiguous tier correction');
  return rows[0];
}

const proof = z.strictObject({
  makerId: uuid, marketId: uuid, orderId: uuid, currency: z.string(), inputVersion: z.int().positive(),
  grantId: uuid, applicationId: uuid, makerDeltaMinor: z.int(), expiresAt: z.iso.datetime(),
  recourseRef: uuid.nullable(), offsetLimitMinor: z.int().nonnegative(),
});

// Trusted fixture evidence only. No route or worker grants recourse, and a
// refund recovery authorization can never stand in for a tier authorization.
async function approval(tx: Tx, l: Line, id: string, actor: string, at: Date, live: boolean, reserve = false) {
  const { rows: [record] } = await tx.query<{ after: unknown; decision: Date; expiry: Date | null; revoked: Date | null }>(`
    SELECT e.after,e.at AS decision,g.expires_at AS expiry,g.revoked_at AS revoked
    FROM audit_events e JOIN role_grants g ON g.id::text=e.after->>'grantId'
      AND g.person_id=e.actor_id AND g.role='FIN' AND (g.market_id IS NULL OR g.market_id=e.market_id)
      AND g.granted_at<=e.at
    JOIN makers m ON m.id=$5 AND m.person_id<>e.actor_id
    JOIN seller_orders o ON o.id=$6 AND o.customer_id<>e.actor_id
    WHERE e.id=$1 AND e.action='fixture.tier_authorized' AND e.subject_type='correction_line' AND e.subject_id=$2
      AND e.actor_id=$3 AND e.actor_kind='person' AND e.market_id=$4 FOR SHARE OF g`,
  [id, l.id, actor, l.marketId, l.makerId, l.orderId]);
  const parsed = proof.safeParse(record?.after);
  check(record && parsed.success, 'Missing tier authorization');
  const a = parsed.data;
  const deadline = new Date(Math.min(Date.parse(a.expiresAt), record.expiry?.getTime() ?? Infinity));
  check(a.orderId === l.orderId && a.currency === l.currency && a.marketId === l.marketId && a.makerId === l.makerId
    && a.inputVersion === l.inputVersion && a.applicationId === l.applicationId && a.makerDeltaMinor === l.amount
    && (l.amount < 0 || (a.recourseRef === null && a.offsetLimitMinor === 0))
    && record.decision >= l.created && record.decision <= at && record.decision < deadline
    && (!record.revoked || (!live && record.revoked > at)), 'Invalid tier authorization');
  let hold: string | null = null;
  if (l.amount < 0) {
    if (!a.recourseRef || a.offsetLimitMinor < -l.amount) hold = 'insufficient_offset';
    else if (live) {
      // Different maker locks must never race to consume one recourse permission.
      if (reserve) await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-recourse:' + a.recourseRef]);
      const used = await tx.query(`SELECT 1 FROM audit_events WHERE action='tier.posted' AND subject_id<>$1
          AND lower(after->>'recourseRef')=$2
        UNION ALL SELECT 1 FROM payout_recovery_events WHERE lower(event->>'authorizationRef')=$2
          OR (seller_order_id=$3 AND event->>'kind' IN ('receivable','reserved','offset','collected'))`,
      [l.id, a.recourseRef, l.orderId]);
      if (used.rowCount) hold = 'recourse_conflict';
    }
  }
  if (at >= deadline) hold = 'approval_expired';
  return { deadline, grantId: a.grantId, recourseRef: a.recourseRef, hold };
}

// A paid import has its own scoped, verified recovery group. For a sealed batch
// require its exact completed settlement as well. A failed or uncertain send
// remains reserved, including while a replacement is awaiting confirmation.
export async function payableStage(tx: Tx, scope: PayoutScope, payableId: string, account: string, batchId: string | null) {
  const { rows: [p] } = await tx.query<{ batch: string | null; recorded: boolean; verified: boolean }>(`
    SELECT i.batch_id AS batch,j.id IS NOT NULL AS recorded,
      g.payout_ref IS NOT NULL AND (i.batch_id IS NULL OR (s.batch_id IS NOT NULL AND sl.event_id=e.event_id)) AS verified
    FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id
    LEFT JOIN payout_items i ON i.payable_id=p.id
    LEFT JOIN journals j ON j.economic_event_key='payout-paid:'||p.id
    LEFT JOIN payout_recovery_events e ON e.journal_id=j.id AND e.seller_order_id=o.id AND e.currency=p.currency
      AND e.event->>'kind'='paid' AND e.event->>'payableId'=p.id::text AND e.event->>'payoutRef'=j.provider_ref
      AND j.seller_order_id=o.id AND j.currency=p.currency AND j.kind='payout_paid'
    LEFT JOIN payout_recovery_groups g ON g.payout_ref=j.provider_ref AND e.event_id IS NOT NULL
      AND g.maker_id=$2 AND g.market_id=$3 AND g.currency=$4 AND g.account=$5
    LEFT JOIN payout_settlements s ON s.batch_id=i.batch_id AND s.payout_ref=g.payout_ref
    LEFT JOIN payout_settlement_lines sl ON sl.batch_id=s.batch_id AND sl.payable_id=p.id
    WHERE p.id=$1 AND p.maker_id=$2 AND o.market_id=$3 AND p.currency=$4`,
  [payableId, scope.makerId, scope.marketId, scope.currency, account]);
  if (p?.verified) return 'paid';
  if (p && !p.recorded && (!p.batch || p.batch === batchId)) return 'open';
  return 'uncertain';
}

// The payout-scope lock pins the assignment set. Verify each original receipt
// once, before locking sales. Ascending Mondays keep P05-10's W-1, W, W+1
// advisory locks in order across multiple weeks. Successful replays retain the
// outbox row locks through allocation or dispatch. An absent receipt never
// authorizes a recalculation here: the selector requires its append-only row.
export async function tierReceipts(tx: Tx, scope: PayoutScope, batchId: string | null, clock: () => Date) {
  const { rows } = await tx.query<{ id: string; trigger: string; monday: string }>(`
    SELECT DISTINCT r.id,r.trigger_event AS trigger,w.local_start::text AS monday
    FROM maker_adjustments a JOIN correction_postings p ON p.adjustment_id=a.id
    JOIN correction_lines l ON l.id=p.correction_line_id
    JOIN tier_recalculations r ON r.id=l.recalculation_id AND r.maker_id=a.maker_id AND r.currency=a.currency
    JOIN maker_weeks w ON w.id=r.qualifying_week_id
    JOIN seller_orders o ON o.id=a.seller_order_id AND o.market_id=$2
    LEFT JOIN payout_items i ON i.adjustment_id=a.id
    WHERE a.maker_id=$1 AND a.currency=$3 AND a.reason='tier_correction'
      AND i.batch_id IS NOT DISTINCT FROM $4::uuid ORDER BY monday,r.id`,
  [scope.makerId, scope.marketId, scope.currency, batchId]);
  const verified = new Set<string>();
  for (const r of rows) {
    try {
      const receipt = await reprice(tx, { makerId: scope.makerId, localStart: r.monday }, r.trigger, { now: clock });
      if (receipt.replay && receipt.recalculationId === r.id) verified.add(r.id);
    } catch (error) {
      // Invalid producer evidence makes the affected source ineligible. The
      // caller holds its preview or rejects a send. Never absorb a SQL error.
      if (!(error instanceof RetryLater)) throw error;
    }
  }
  return verified;
}

interface Posted {
  lineId: string; id: string; journalId: string; actor: string; approval: string; posted: Date;
  batch: string | null; amount: number; orderId: string; account: string;
}

// Verify the actual sealed double entry. An adjustment key, journal kind or
// matching amount on one leg alone is insufficient authority to send it.
export async function postedTier(tx: Tx, scope: PayoutScope, id: string, account: string, at: Date,
  receipts: ReadonlySet<string> | null) {
  const live = receipts !== null;
  const { rows } = await tx.query<Posted>(`
    SELECT a.id,c.correction_line_id AS "lineId",c.journal_id AS "journalId",e.actor_id AS actor,
      e.after->>'authorizationId' AS approval,c.posted_at AS posted,i.batch_id AS batch,a.amount_minor AS amount,
      a.seller_order_id AS "orderId",e.after->>'account' AS account
    FROM maker_adjustments a JOIN correction_postings c ON c.adjustment_id=a.id AND c.journal_id=a.journal_id
    JOIN seller_orders o ON o.id=a.seller_order_id AND o.market_id=$3
    JOIN journals j ON j.id=a.journal_id AND j.kind='tier_correction' AND j.economic_event_key=a.adjustment_key
      AND j.posted_at=a.created_at AND j.currency=a.currency AND j.seller_order_id=o.id AND j.posting_count=2
    JOIN postings m ON m.journal_id=j.id AND m.account=$5 AND m.owner_id=a.maker_id AND m.amount_minor=-a.amount_minor::bigint
    JOIN postings p ON p.journal_id=j.id AND p.account=$6 AND p.owner_id IS NULL AND p.amount_minor=a.amount_minor
    JOIN audit_events e ON e.subject_id=c.correction_line_id AND e.action='tier.posted' AND e.subject_type='correction_line'
      AND e.actor_kind='person' AND e.market_id=o.market_id AND e.at=c.posted_at
      AND e.after->>'adjustmentId'=a.id::text AND e.after->>'journalId'=j.id::text
    LEFT JOIN payout_items i ON i.adjustment_id=a.id
    WHERE a.id=$1 AND a.maker_id=$2 AND a.currency=$4 AND a.reason='tier_correction'
      AND a.adjustment_key='tier-correction:'||c.correction_line_id AND c.posted_at=a.created_at
    FOR SHARE OF a,c,j,m,p`, [id, scope.makerId, scope.marketId, scope.currency, ACCOUNTS.makerPayable, ACCOUNTS.commissionRevenue]);
  const [r] = rows;
  check(rows.length === 1 && r.account === account && r.posted <= at, 'Unverified tier posting');
  const l = await correction(tx, r.lineId);
  check(r.amount === l.amount && r.orderId === l.orderId && r.posted >= l.created, 'Tier source mismatch');
  // Already-dispatched outcomes must still reconcile from the sealed posting.
  if (live) check(receipts.has(l.batchId), 'Unverified original tier calculation receipt');
  const auth = await approval(tx, l, r.approval, r.actor, live ? at : r.posted, live);
  check(!auth.hold, 'Tier authorization expired or held');
  return { ...r, deadline: auth.deadline };
}

async function readiness(tx: Tx, l: Line, account: string, now: Date) {
  const { rows: [p] } = await tx.query<{ valid: boolean; earlier: boolean; held: boolean }>(`
    SELECT p.status='earned' AND p.earned_at=o.completed_at AND p.amount_minor=o.maker_payable_minor
      AND p.maker_id=o.maker_id AND p.currency=o.currency AND o.status='completed' AND o.payment_status='succeeded'
      AND EXISTS (SELECT 1 FROM payment_attempts t JOIN journals j ON j.economic_event_key='capture:'||t.id
        WHERE t.seller_order_id=o.id AND t.provider='fake' AND t.environment='test' AND t.provider_account=$2
          AND t.status='succeeded' AND j.kind='capture' AND j.provider_ref=t.provider_object_id AND j.seller_order_id=o.id)
      AND EXISTS (SELECT 1 FROM audit_events e WHERE e.action='tier.correction_planned' AND e.subject_id=$6
        AND e.after->'journalIds'=(SELECT jsonb_agg(j.id ORDER BY j.id) FROM journals j
          WHERE j.seller_order_id=o.id AND (j.kind IN ('capture','missing_item_refund') OR EXISTS
            (SELECT 1 FROM postings t WHERE t.journal_id=j.id AND t.account='revenue:commission'))
          AND NOT EXISTS (SELECT 1 FROM correction_postings cp WHERE cp.journal_id=j.id)))
      AND $3::int=(SELECT -coalesce(sum(t.amount_minor),0) FROM journals j JOIN postings t ON t.journal_id=j.id
        WHERE j.seller_order_id=o.id AND j.currency=o.currency AND t.account='revenue:commission') AS valid,
      EXISTS (SELECT 1 FROM correction_lines c JOIN benefit_applications a ON a.id=c.replacement_application_id
        WHERE c.seller_order_id=o.id AND a.version<$4 AND c.maker_delta_minor<>0
          AND NOT EXISTS (SELECT 1 FROM correction_postings v WHERE v.correction_line_id=c.id)) AS earlier,
      (EXISTS (SELECT 1 FROM payout_signals h WHERE h.maker_id=o.maker_id AND h.market_id=o.market_id AND h.currency=o.currency
          AND (h.payable_id IS NULL OR h.payable_id=p.id) AND h.kind='hold'
          AND NOT EXISTS (SELECT 1 FROM payout_signals r WHERE r.hold_ref=h.reference AND r.observed_at<=$5))
        OR EXISTS (SELECT 1 FROM reconciliation_exceptions WHERE seller_order_id=o.id AND status='open')
        OR EXISTS (SELECT 1 FROM payment_reconciliation_exceptions WHERE seller_order_id=o.id AND status='open')
        OR EXISTS (SELECT 1 FROM payment_attempts t WHERE t.seller_order_id=o.id AND manual_refund_disputed(t.id))
        OR EXISTS (SELECT 1 FROM refund_reservations b WHERE b.seller_order_id=o.id AND b.settled_at IS NULL)
        OR EXISTS (SELECT 1 FROM maker_adjustments a JOIN payout_items i ON i.adjustment_id=a.id
          WHERE a.seller_order_id=o.id AND NOT EXISTS (SELECT 1 FROM payout_settlements s WHERE s.batch_id=i.batch_id))) AS held
    FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id WHERE p.id=$1 FOR UPDATE OF p`,
  [l.payableId, account, l.recognized + l.prior, l.version, now, l.id]);
  check(!p.earlier, 'Missing prior tier posting');
  check(p.valid, 'Stale tier ledger evidence');
  return !p.held && await payableStage(tx, l, l.payableId, account, null) !== 'uncertain';
}

async function review(tx: Tx, l: Line, actor: string, now: Date, reason: string | null) {
  const open = reason !== null;
  const { rows: [prior] } = await tx.query<{ version: number; status: string }>(`
    SELECT version,status FROM economics_reviews WHERE issue='tier_posting' AND reference=$1
    ORDER BY version DESC LIMIT 1`, [l.id]);
  if (open ? prior?.status === 'open' : prior?.status !== 'open') return;
  await tx.query(`INSERT INTO economics_reviews(issue,reference,version,maker_id,market_id,status,reason,actor_id,recorded_at)
    VALUES('tier_posting',$1,$2,$3,$4,$5,$6,$7,$8)`, [l.id, (prior?.version ?? 0) + 1, l.makerId, l.marketId,
    open ? 'open' : 'resolved', reason ?? 'posting_verified', actor, now]);
}

async function post(tx: Tx, deps: AppDeps, input: Request) {
  const clock = () => deps.clock.now();
  const market = await lockPayoutScope(tx, input);
  const { actor } = await lockActorAuthority(tx, input.actorId, clock);
  const grant = selectSigningGrant(actor, ['FIN'], input.marketId);
  const l = await correction(tx, input.lineId);
  check(l.makerId === input.makerId && l.marketId === input.marketId && l.currency === input.currency
    && input.inputVersion === l.inputVersion && l.created <= clock(), 'Invalid tier scope or version');
  // Revalidate the original producer fingerprint and receipt under P05-10's
  // chronological week locks. A missing receipt must never authorize new work.
  const receipt = await reprice(tx, { makerId: l.makerId, localStart: l.localStart }, l.trigger, deps.clock);
  check(receipt.replay && receipt.recalculationId === l.batchId, 'Invalid tier calculation receipt');
  const order = await lockOrder(tx, l.orderId);
  const account = deps.payments.account;
  await tx.query('SELECT id FROM payment_attempts WHERE seller_order_id=$1 ORDER BY id FOR UPDATE', [l.orderId]);
  const auth = await approval(tx, l, input.authorizationId, input.actorId, clock(), true, true);
  const current = async () => {
    await requireCommissionFixture(tx, deps);
    check(auth.grantId === grant.id && (!grant.expiresAt || clock() < grant.expiresAt), 'Tier Finance grant expired');
  };
  const result = { plan: l.plan, makerDeltaMinor: l.amount, created: false,
    journalId: null as string | null, adjustmentId: null as string | null };
  const { rows: [prior] } = await tx.query('SELECT adjustment_id FROM correction_postings WHERE correction_line_id=$1', [l.id]);
  if (prior) {
    const existing = await postedTier(tx, input, prior.adjustment_id, account, clock(), new Set([receipt.recalculationId]));
    check(existing.actor === input.actorId && existing.approval === input.authorizationId, 'Tier authorization changed');
    await current();
    check(clock() < auth.deadline, 'Tier authorization expired');
    return { ...result, journalId: existing.journalId, adjustmentId: existing.id, state: existing.batch ? 'allocated' : 'awaiting_next_payout' };
  }
  // Probe the same historical allocator without leaving any new applications.
  await tx.query('LOCK TABLE entitlement_facts, order_agreements, qualification_current IN SHARE MODE');
  await tx.query('SAVEPOINT tier_probe');
  const probe = await allocate(tx, { makerId: l.makerId, localStart: l.benefitWeek }, deps.clock);
  const sale = probe.applications.find(a => a.orderId === l.orderId);
  check(sale?.applicationId === l.applicationId && sale.version === l.version, 'stale tier application');
  await tx.query('ROLLBACK TO SAVEPOINT tier_probe');
  await tx.query('RELEASE SAVEPOINT tier_probe');
  const facts = await classify(tx, order, clock());
  // A marketplace order can still count even after losing all eligible
  // discounts. Its new application then returns to the original rate.
  const projected = await tx.query(`SELECT 1 FROM qualification_current c JOIN qualification_events q ON q.id=c.event_id
    WHERE c.seller_order_id=$1 AND q.counts=$2 AND q.reason=$3 AND q.retained_product_minor=$4`,
  [l.orderId, facts.counts, facts.reason, l.basis]);
  check(projected.rowCount && facts.retainedProductMinor === l.basis && facts.source === 'marketplace',
    'stale tier qualification');
  const ready = await readiness(tx, l, account, clock());
  const hold = async (reason: string) => {
    await review(tx, l, actor.personId, clock(), reason);
    await current();
    return { ...result, state: 'finance_review' };
  };
  if (!l.amount) {
    await current();
    return { ...result, state: 'zero' };
  }
  if (clock() >= auth.deadline) return hold('approval_expired');
  if (auth.hold) return hold(auth.hold);
  if (!ready || !market.enabled) return hold('pending_payout_or_hold');
  await tx.query('SAVEPOINT tier_effect');
  const at = clock();
  const j = await postJournal(tx, { economicEventKey: key(l.id), kind: tierReason, sellerOrderId: l.orderId,
    currency: l.currency, now: at, postings: [
      { account: ACCOUNTS.makerPayable, ownerId: l.makerId, amountMinor: -l.amount },
      { account: ACCOUNTS.commissionRevenue, amountMinor: l.amount },
    ] });
  check(j.created, 'Tier journal missing its correction link');
  const { rows: [a] } = await tx.query<{ id: string }>(`
    INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [key(l.id), l.makerId, l.orderId, l.currency, l.amount, tierReason, j.journalId, at]);
  await tx.query(`INSERT INTO correction_postings(correction_line_id,adjustment_id,journal_id,posted_at)
    VALUES($1,$2,$3,$4)`, [l.id, a.id, j.journalId, at]);
  await recordAudit(tx, { actorId: actor.personId, action: 'tier.posted', subjectType: 'correction_line',
    subjectId: l.id, marketId: l.marketId, at, after: { ...input, account, adjustmentId: a.id, journalId: j.journalId,
      recourseRef: auth.recourseRef, grantId: grant.id, makerDeltaMinor: l.amount, applicationId: l.applicationId } });
  await review(tx, l, actor.personId, at, null);
  await current();
  if (clock() >= auth.deadline) {
    await tx.query('ROLLBACK TO SAVEPOINT tier_effect');
    return hold('approval_expired');
  }
  return { ...result, created: true, journalId: j.journalId, adjustmentId: a.id, state: 'awaiting_next_payout' };
}

/** Authorized, isolated fake-provider fixture only. Never calls a payment or payout provider. */
export async function apply(tx: Tx, deps: AppDeps, raw: Request) {
  await requireCommissionFixture(tx, deps);
  const input = request.parse(raw);
  await tx.query('SAVEPOINT tier_post');
  try {
    return await post(tx, deps, input);
  } catch (error) {
    await tx.query('ROLLBACK TO SAVEPOINT tier_post');
    throw error;
  } finally {
    await tx.query('RELEASE SAVEPOINT tier_post');
  }
}
