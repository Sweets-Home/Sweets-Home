import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { appliedChanges, orderChangeReason } from '../../reconciliation/money-trail';
import { safeMinor } from '../journals';
import { inspectOffset, type RecoveryScope } from '../recovery';
import { scopeSchema } from '../recovery/replay';
import { currentTier } from '../tiers/current';
import { payableStage, postedTier, tierReason, tierReceipts } from '../tiers/post';
import { payoutWindow } from './calendar';
import { cancellationPositions } from './cancellation-positions';
import { refundedChangeIds } from './cancelled-changes';
import { reconcileRetained } from './retained-proceeds';
import { lockPayoutScope, scopeArgs, type CycleVersion, type PayoutScope } from './inputs';

export type PayoutMode = 'whole' | 'withResiduals';

interface Payable {
  subscriptionAllocationIds?: string[];
  payableId: string;
  orderId: string;
  amountMinor: number;
  status: 'pending' | 'reversed' | 'earned';
  eligibleAt: Date | null;
  captured: boolean;
  handoff: boolean;
  exception: boolean;
  availabilityRef: string | null;
  fundsAt: Date | null;
  fundsMinor: number | null;
}
interface Hold { reference: string; reason: string; reviewAt: Date | null }
interface Adjustment {
  adjustmentId: string;
  orderId: string | null;
  amountMinor: number;
  reason: string;
  journalKind: string | null;
  backed: boolean;
  settledMissingItem: boolean;
  settledOrderChange: boolean;
  createdAt: Date;
}

export function isSaleAdjustment(a: Adjustment, now: Date) {
  return a.backed && a.createdAt <= now && (a.reason === orderChangeReason ? a.settledOrderChange
    : a.amountMinor < 0 && a.reason === 'missing_item' && a.journalKind === 'missing_item_refund');
}

/** What verified price changes add to a sale that is paid out together with them. */
export function changeMinor(orderId: string, adjustments: Adjustment[], now: Date) {
  return safeMinor(adjustments.filter(a => a.orderId === orderId && a.reason === orderChangeReason && isSaleAdjustment(a, now))
    .reduce((sum, a) => sum + BigInt(a.amountMinor), 0n));
}

interface Capture {
  orderId: string; paymentAttemptId: string; chargeRef: string; blocked: boolean;
}

/** Use the same capture and liability checks before sealing and before send.
 * The standalone scheduler carries journaled adjustments while refunds are
 * pending. Scheduling for a provider account and sending require settlement. */
export async function payoutCaptures(tx: Tx, scope: PayoutScope, orderIds: string[], account: string | null) {
  const { rows: captures } = await tx.query<Capture>(
    `SELECT o.id AS "orderId", a.id AS "paymentAttemptId", a.provider_object_id AS "chargeRef",
       (manual_refund_disputed(a.id)
        -- Keep the original capture as the payout identity. A dispute on
        -- any linked extra charge holds that same sale and its adjustments.
        OR EXISTS (
          SELECT FROM payment_attempts extra JOIN revision_settlement_links l ON l.payment_attempt_id=extra.id
          WHERE extra.seller_order_id=o.id AND manual_refund_disputed(extra.id))
        OR EXISTS (
          SELECT 1 FROM support_cases c JOIN LATERAL (
            SELECT state FROM support_case_events WHERE case_id=c.id ORDER BY version DESC LIMIT 1
          ) e ON true WHERE c.seller_order_id=o.id AND (e.state->'decision'->>'outcome'='maker_debit'
            AND NOT coalesce((e.state->'decision'->>'reversed')::boolean,false)))
        OR ($2::text IS NOT NULL AND EXISTS (
          SELECT 1 FROM refund_reservations r WHERE r.payment_attempt_id=a.id AND r.settled_at IS NULL
            -- The refund of an agreed reduction that failed and is no longer owed: its obligation was reversed (P03-07).
            AND NOT EXISTS (SELECT 1 FROM revision_settlement_links l JOIN revision_settlements s ON s.id=l.settlement_id AND s.state='failed'
              JOIN journals d ON d.economic_event_key='revision-dropped:' || s.revision_id AND d.kind='revision_reduction_dropped'
              WHERE l.refund_reservation_id=r.id)))) AS blocked
     FROM seller_orders o JOIN payment_attempts a ON a.seller_order_id=o.id
     JOIN payment_customers c ON c.person_id=o.customer_id AND c.provider='fake' AND c.customer_ref=a.customer_ref
     JOIN journals j ON j.economic_event_key='capture:' || a.id::text AND j.kind='capture'
       AND j.provider_ref=a.provider_object_id AND j.currency=o.currency AND j.seller_order_id=o.id
     WHERE o.id=ANY($1::uuid[]) AND a.status='succeeded' AND a.provider='fake' AND a.environment='test'
       AND ($2::text IS NULL OR a.provider_account=$2) AND a.amount_minor=o.total_minor AND a.currency=o.currency
       AND (o.maker_id,o.market_id,o.currency)=($3,$4,$5)`, [orderIds, account, ...scopeArgs(scope)]);
  return captures;
}

async function unpaidOrders(tx: Tx, scope: PayoutScope, cohort: string[], mode: PayoutMode) {
  // P05-10 locks each marketplace sale before planning a difference. Include
  // earlier paid sales in the same ascending lock order even when there is no
  // adjustment yet. Include the cohort under these same ordered locks.
  // A sale locked only for its weekly contribution is never a payout source.
  const { rows } = await tx.query<{ id: string; candidate: boolean }>(
    `SELECT o.id,p.id IS NOT NULL AND c.candidate AS candidate FROM seller_orders o
     LEFT JOIN payables p ON p.seller_order_id=o.id AND p.maker_id=$1 AND p.currency=$3
       AND o.market_id=$2 AND o.currency=$3
     CROSS JOIN LATERAL (SELECT NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.payable_id=p.id)
         OR EXISTS (SELECT 1 FROM maker_adjustments a WHERE a.seller_order_id=o.id AND a.reason IN ('tier_correction','${orderChangeReason}')
           AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.adjustment_id=a.id)) AS candidate) c
     WHERE o.maker_id=$1 AND (o.id=ANY($4::uuid[]) OR (p.id IS NOT NULL AND ($5 OR c.candidate OR EXISTS (
       SELECT 1 FROM commission_snapshots s WHERE s.seller_order_id=o.id AND s.source='marketplace'))))
     ORDER BY o.id FOR UPDATE OF o`, [...scopeArgs(scope), cohort, mode === 'withResiduals'],
  );
  // The residual reader also checks earlier paid sales. Take their locks in
  // the same order up front, without making those sales candidates again.
  const candidates = new Set(rows.filter(r => r.candidate).map(r => r.id));
  const ids = mode === 'withResiduals' ? rows.map(r => r.id) : [...candidates];
  await tx.query('SELECT id FROM payment_attempts WHERE seller_order_id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [[...ids, ...cohort]]);
  // A paid import can commit while the first SELECT waits for the sale lock.
  // Keep its original payable out of the run. Only an unallocated, proven
  // tier or price difference is eligible to follow a verified earlier settlement.
  const { rows: unpaid } = await tx.query<{ orderId: string; historical: boolean }>(
    `SELECT p.seller_order_id AS "orderId",
       (EXISTS (SELECT 1 FROM journals j WHERE j.economic_event_key='payout-paid:' || p.id::text)
        OR EXISTS (SELECT 1 FROM payout_items i WHERE i.payable_id=p.id)) AS historical
     FROM payables p WHERE p.seller_order_id=ANY($1::uuid[]) ORDER BY p.id FOR UPDATE OF p`, [ids],
  );
  return { ids: unpaid.filter(p => candidates.has(p.orderId)).map(p => p.orderId), historical: new Set(unpaid.filter(p => p.historical).map(p => p.orderId)) };
}

// The desk includes frozen positions that are absent from a new proposal.
// Both reads use the locked sales and their own observation time.
export const chargeTimeline = `
  -- manual_refund_disputed checks outcomes and balances over all history.
  -- Before relying on a win or credit, prove every fact was already due
  -- and came after its own charge and opening. Sequence breaks clock ties.
  SELECT a.seller_order_id, a.status='succeeded' AND a.dispatched_at BETWEEN a.created_at AND a.resolved_at
      AND a.resolved_at=j.posted_at AND j.provider_ref=a.provider_object_id
      AND a.resolved_at<=o.completed_at AND o.completed_at<=o.as_of
      AND CASE WHEN a.revision_settlement_id IS NULL THEN j.kind='capture' AND a.resolved_at=o.confirmed_at
        ELSE j.kind='revision_topup' AND a.created_at>=o.confirmed_at END AS funded,
    e.sequence IS NULL OR (
      btrim(e.event->>'disputeRef')<>'' AND first_value(e.event->>'kind') OVER (
        PARTITION BY a.id,e.event->>'disputeRef' ORDER BY e.sequence)='dispute'
      AND e.recorded_at BETWEEN lag(e.recorded_at,1,o.completed_at) OVER (
        PARTITION BY a.id ORDER BY e.sequence) AND o.as_of
      AND (e.journal_id IS NULL OR movement.posted_at=e.recorded_at)
    ) AS timely
  FROM payment_attempts a JOIN charge_sales o ON o.id=a.seller_order_id
  LEFT JOIN journals j ON j.economic_event_key='capture:'||a.id AND j.seller_order_id=o.id
  LEFT JOIN payout_recovery_events e ON e.payment_attempt_id=a.id AND e.event->>'kind' IN ('dispute','balance','decision')
  LEFT JOIN journals movement ON movement.id=e.journal_id
  -- For a frozen partial also prove the underlying charges without disputes.
  WHERE e.sequence IS NOT NULL OR (o.verify_all AND a.status='succeeded')`;

export async function sources(
  tx: Tx, scope: PayoutScope, orderIds: string[], now: Date, cutoffAt: Date, batchId: string | null = null,
  verifyAllCharges = false,
) {
  const args = scopeArgs(scope);
  const { rows: payables } = await tx.query<Payable>(
    `WITH charge_sales AS (
      SELECT id,confirmed_at,completed_at,$6::timestamptz AS as_of,$7::boolean AS verify_all
      FROM seller_orders WHERE id=ANY($4::uuid[])
    ), timeline AS (${chargeTimeline})
    SELECT p.id AS "payableId", p.seller_order_id AS "orderId", p.status,
       p.amount_minor AS "amountMinor", p.eligible_at AS "eligibleAt",
       EXISTS (SELECT 1 FROM journals j JOIN postings t ON t.journal_id=j.id
         WHERE j.seller_order_id=p.seller_order_id AND j.kind='capture' AND j.currency=p.currency
           AND t.owner_id=p.maker_id AND t.account='liability:maker_payable' AND t.amount_minor=-p.amount_minor) AS captured,
       EXISTS (SELECT 1 FROM handoffs h JOIN seller_orders o ON o.id=h.seller_order_id
         WHERE h.seller_order_id=p.seller_order_id AND h.completed_at=p.earned_at AND o.completed_at=h.completed_at
           AND o.status='completed' AND o.payment_status='succeeded') AS handoff,
       (EXISTS (SELECT 1 FROM reconciliation_exceptions e WHERE e.seller_order_id=p.seller_order_id AND e.status='open')
        OR (p.status='earned' AND p.seller_order_id IN (
          SELECT seller_order_id FROM timeline WHERE (funded AND timely) IS NOT TRUE))
        OR EXISTS (SELECT 1 FROM payment_reconciliation_exceptions e
          WHERE e.seller_order_id=p.seller_order_id AND e.status='open')
        -- What the maker earns is not final while an agreed change waits for its money or its new terms (P03-07). An agreed
        -- price without new terms stays in this state, and is final as soon as its difference is posted (P03-FIX-6).
        OR EXISTS (SELECT 1 FROM order_revisions r WHERE r.seller_order_id=p.seller_order_id AND r.state='settling'
          AND NOT EXISTS (SELECT 1 FROM ${appliedChanges} x WHERE x.revision_id=r.id))) AS exception,
       CASE WHEN s.kind='available' THEN s.reference END AS "availabilityRef",
       LEAST(s.amount_minor, later.floor_minor) AS "fundsMinor", s.observed_at AS "fundsAt"
     FROM payables p LEFT JOIN LATERAL (
       SELECT * FROM payout_signals s WHERE s.payable_id=p.id AND s.kind IN ('available','unavailable')
         AND s.maker_id=$1 AND s.market_id=$2 AND s.currency=$3 AND s.observed_at<$5
       ORDER BY observed_at DESC LIMIT 1
     ) s ON true LEFT JOIN LATERAL (
       -- Keep the last pre-cutoff reference. Later observations can reduce its
       -- backing but cannot introduce new funds or restore interrupted coverage.
       SELECT min(CASE WHEN r.kind='available' THEN r.amount_minor ELSE 0 END) AS floor_minor
       FROM payout_signals r WHERE r.payable_id=p.id AND r.kind IN ('available','unavailable')
         AND r.maker_id=$1 AND r.market_id=$2 AND r.currency=$3 AND r.observed_at>=$5
     ) later ON true WHERE p.seller_order_id=ANY($4::uuid[]) ORDER BY p.id`,
    [...args, orderIds, cutoffAt, now, verifyAllCharges],
  );
  const { rows: holds } = await tx.query<Hold & { payableId: string | null }>(
    `SELECT h.payable_id AS "payableId", h.reference, h.reason, h.review_at AS "reviewAt" FROM payout_signals h
     WHERE h.maker_id=$1 AND h.market_id=$2 AND h.currency=$3 AND h.kind='hold'
       AND NOT EXISTS (SELECT 1 FROM payout_signals r WHERE r.hold_ref=h.reference AND r.observed_at<=$4)
     ORDER BY h.reference`, [...args, now],
  );
  const { rows: adjustments } = await tx.query<Adjustment>(
    `SELECT a.id AS "adjustmentId", a.seller_order_id AS "orderId", a.amount_minor AS "amountMinor",
       a.reason, a.created_at AS "createdAt", j.kind AS "journalKind",
       EXISTS (SELECT 1 FROM postings p WHERE p.journal_id=j.id AND p.owner_id=a.maker_id
         AND p.account='liability:maker_payable' AND p.amount_minor=-a.amount_minor::bigint
         AND j.economic_event_key=a.adjustment_key) AS backed,
       EXISTS (SELECT 1 FROM owed_remedies m
         JOIN refund_reservations r ON r.id=m.reservation_id AND r.seller_order_id=m.seller_order_id
         WHERE m.remedy_key=a.adjustment_key AND a.seller_order_id=m.seller_order_id AND m.kind='missing_item'
           AND m.product_minor-m.commission_minor=-a.amount_minor::bigint AND r.amount_minor=m.amount_minor
           AND r.settled_at IS NOT NULL AND r.reason='missing_item') AS "settledMissingItem",
       (a.reason='${orderChangeReason}' AND EXISTS (SELECT 1 FROM ${appliedChanges} x WHERE x.order_id=a.seller_order_id AND x.adjustment_id=a.id
         AND x.journal_id=j.id)) AS "settledOrderChange"
     FROM maker_adjustments a LEFT JOIN journals j ON j.id=a.journal_id
     WHERE a.maker_id=$1 AND a.currency=$2 AND a.amount_minor<>0
       AND (a.seller_order_id IS NULL OR a.seller_order_id=ANY($3::uuid[]))
       AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.adjustment_id=a.id AND i.batch_id IS DISTINCT FROM $4)
     ORDER BY a.id`, [scope.makerId, scope.currency, orderIds, batchId],
  );
  return { payables, holds, adjustments };
}

// Both callers hold the scope, sales, attempts and payables. Only exclude
// verified pairs from new allocations. Statement history and frozen batches
// still read every original adjustment.
export async function allocationSources(
  tx: Tx, scope: PayoutScope, ids: string[], now: Date, cutoff: Date, account: string | null,
) {
  const source = await sources(tx, scope, ids, now, cutoff);
  const captures = await payoutCaptures(tx, scope, ids, account);
  const reversed = new Set(source.adjustments.filter(a => a.reason === 'order_change_reversed').map(a => a.orderId));
  if (!reversed.size) return { ...source, captures };
  // A standalone simulation has no destination. It can only discard a
  // cash-neutral reversal if all observed original charges agree on one
  // account. Never infer a send authority or a signed credit from it.
  if (account === null) {
    const { rows } = await tx.query<{ account: string }>(
      'SELECT DISTINCT provider_account AS account FROM payment_attempts WHERE id=ANY($1::uuid[])',
      [captures.map(c => c.paymentAttemptId)]);
    if (rows.length !== 1) return { ...source, captures };
    account = rows[0].account;
  }
  if (!account?.trim()) return { ...source, captures };
  const candidates = source.payables.flatMap(p => {
    if (p.status !== 'reversed' || !reversed.has(p.orderId) || !p.captured || p.exception ||
        source.holds.some(h => !h.payableId || h.payableId === p.payableId)) return [];
    const attempts = captures.filter(c => c.orderId === p.orderId);
    return attempts.length === 1 && !attempts[0].blocked ? attempts : [];
  });
  const neutral = await refundedChangeIds(tx, scope, candidates, now, account);
  return { ...source, captures, adjustments: source.adjustments.filter(a => !neutral.has(a.adjustmentId)) };
}

/** `changeMinor` is what a price change adds. The money for an increase must be there too. */
export function classify(p: Payable, held: boolean, enabled: boolean, cutoffAt: Date, now: Date, changeMinor = 0) {
  if (p.status !== 'earned' || !p.eligibleAt || !p.amountMinor) return { state: 'pending', reason: 'not_earned' };
  if (held) return { state: 'held', reason: 'financial_hold' };
  if (!enabled) return { state: 'held', reason: 'destination_unverified' };
  if (!p.captured || !p.handoff || p.exception) return { state: 'held', reason: 'reconciliation' };
  if (p.eligibleAt >= cutoffAt || p.eligibleAt > now) return { state: 'pending', reason: 'eligibility_window' };
  if (!p.availabilityRef || !p.fundsAt || p.fundsAt >= cutoffAt || p.fundsAt > now ||
      p.fundsMinor === null || p.fundsMinor < p.amountMinor + Math.max(0, changeMinor)) return { state: 'pending', reason: 'provider_unavailable' };
  return { state: 'available', reason: null };
}

export async function inspectPayout(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, account: string | null = null,
) {
  return inspectLockedPayout(tx, scope, runDate, clock, await lockPayoutScope(tx, scope), account);
}

/** Internal preview shared by the explicit Finance run and the statement algorithm. */
export async function inspectSubscriptionPayout(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, account: string,
) {
  return inspectLockedPayout(tx, scope, runDate, clock, await lockPayoutScope(tx, scope), account, 'withResiduals');
}

type Preview = Awaited<ReturnType<typeof payoutCandidates>>;

// Renewal checks may wait on other records. Confirm the exact positions
// afterwards, including the absence of allocations on every whole companion.
async function matchesPositions(tx: Tx, scope: PayoutScope, available: Payable[], at: Date) {
  const invalid = await tx.query(`
    SELECT FROM jsonb_to_recordset($4::jsonb) AS item(id uuid,amount int,ids uuid[])
    LEFT JOIN payables p ON p.id=item.id AND p.maker_id=$1 AND p.currency=$3
    LEFT JOIN seller_orders o ON o.id=p.seller_order_id AND o.market_id=$2
    CROSS JOIN LATERAL (
      SELECT array_agg(a.id ORDER BY a.offset_minor) AS ids,coalesce(sum(a.amount_minor),0) AS used
      FROM subscription_allocations a WHERE a.payable_id=item.id
    ) slices
    WHERE o.id IS NULL OR item.ids IS DISTINCT FROM slices.ids
      -- A fully released allocation fence needs review before a new run.
      -- A partial release never restores any of the consumed slices.
      OR (item.ids IS NOT NULL AND NOT EXISTS (
        SELECT FROM payout_signals h WHERE h.payable_id=p.id AND h.kind='hold'
          AND h.reference IN (SELECT 'subscription-allocation:'||id FROM unnest(item.ids) id)
          AND NOT EXISTS (SELECT FROM payout_signals r WHERE r.hold_ref=h.reference AND r.observed_at<=$5)))
      OR item.amount<=0 OR item.amount+slices.used<>p.amount_minor
      OR EXISTS (SELECT FROM payout_items i WHERE i.payable_id=item.id)
      OR subscription_source_already_paid(item.id)
    LIMIT 1`, [...scopeArgs(scope), JSON.stringify(available.map(p => ({
      id: p.payableId, amount: p.amountMinor, ids: p.subscriptionAllocationIds,
    }))), at]);
  return !invalid.rowCount;
}

/** Evaluate the subscription guard once per proposal. Previews finish here.
 * The scheduler checks the returned window after offset work and again at commit. */
export async function payoutDecision(
  tx: Tx, scope: PayoutScope, clock: () => Date, account: string | null, view: Preview,
  purpose: 'preview' | 'reservation',
) {
  // The earnings reader uses the sale helpers in this module. Load its caller
  // only when evaluating a proposal so module initialization stays acyclic.
  const { allocationWindow, checkWindow, unallocated } = await import('./subscription-cycle');
  const partial = view.available.some(p => p.subscriptionAllocationIds);
  if (!partial && !await unallocated(tx, view.available.map(p => p.payableId))) return null;
  const costIds = view.adjustments.filter(a => a.reason === 'unrecovered_processor_cost').map(a => a.adjustmentId);
  const whole = !partial && !view.requiresReview && view.available.length && costIds.length
    ? { cutoffAt: view.cutoffAt, costIds } : undefined;
  const window = await allocationWindow(tx, scope, view.cycle, { now: clock }, account, whole);
  if (partial && (!account || !window || !await matchesPositions(tx, scope, view.available, view.now))) return null;
  if (window && purpose === 'preview') checkWindow(window, clock());
  return window;
}

/** For statement callers that already hold the maker payout lock. */
export async function inspectLockedPayout(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, market: { timezone: string; enabled: boolean },
  account: string | null = null, mode: PayoutMode = 'whole',
): Promise<Preview> {
  const view = await payoutCandidates(tx, scope, runDate, clock, market, account, mode);
  if (!(mode === 'withResiduals' && view.requiresReview) &&
      await payoutDecision(tx, scope, clock, account, view, 'preview')) return view;
  // Renewal priority needs Finance review. Only a real hold has a release action.
  return { ...view, requiresReview: true, available: [], adjustments: [], availableMinor: 0,
    lines: view.lines.map(line => line.state === 'available' ? { ...line, state: 'held', reason: 'reconciliation' } : line) };
}

// Import the earnings reader lazily because it uses the sale helpers above.
async function residualCandidates(tx: Tx, scope: PayoutScope, account: string | null, clock: () => Date, cutoff: Date) {
  if (!account?.trim()) return null;
  const { rows } = await tx.query<{ id: string }>(
    'SELECT DISTINCT payable_id AS id FROM subscription_allocations WHERE maker_id=$1 AND market_id=$2 AND currency=$3',
    scopeArgs(scope));
  if (!rows.length) return undefined;
  const { subscriptionPayoutResiduals, fence } = await import('./subscription-earnings');
  const proof = await subscriptionPayoutResiduals(tx, scope, { now: clock }, account, cutoff);
  if (!proof) return null;
  const fences = new Map<string, string>();
  for (const item of proof.items) {
    for (const id of item.subscriptionAllocationIds) fences.set(fence(id), item.payableId);
  }
  return { used: new Set(rows.map(r => r.id)), fences, items: new Map(proof.items.map(i => [i.payableId, i])) };
}

// Before a batch exists, project only the scope, dates and sale reference
// needed by 045. Its payout_items sum is empty here, so both callers must
// classify the full original payable with its net price changes first.
export async function validResidualSales(
  tx: Tx, scope: PayoutScope, sales: Pick<Payable, 'payableId' | 'orderId' | 'availabilityRef'>[],
  adjustments: Adjustment[], account: string, now: Date, cutoff: Date,
) {
  const orders = new Set(sales.map(p => p.orderId));
  if (adjustments.some(a => !a.orderId || !orders.has(a.orderId) || !isSaleAdjustment(a, now) ||
      (a.reason !== orderChangeReason && !a.settledMissingItem))) return false;
  // Check every correction, including a prior claim omitted by sources().
  const invalid = await tx.query(`
    SELECT FROM unnest($1::uuid[],$2::text[]) item(payable_id,availability_ref)
    JOIN payables p ON p.id=item.payable_id
    CROSS JOIN jsonb_populate_record(NULL::payout_batches,$3::jsonb) b
    WHERE NOT EXISTS (SELECT FROM payout_signals s WHERE s.payable_id=p.id AND s.reference=item.availability_ref
      AND s.observed_at>=p.created_at)
    OR EXISTS (SELECT FROM subscription_allocations x JOIN subscription_results r ON r.id=x.settlement_id
      WHERE x.payable_id=p.id AND r.recorded_at<r.decided_at)
    OR EXISTS (
      SELECT FROM maker_adjustments a WHERE a.seller_order_id=p.seller_order_id AND a.amount_minor<>0
        AND (NOT (a.id=ANY($4::uuid[])) OR a.created_at>b.scheduled_at OR NOT (
          (a.reason='order_change' AND subscription_order_change_matches(b,$5,a,
            jsonb_populate_record(NULL::payout_items,to_jsonb(item)))) OR
          (a.reason='missing_item' AND EXISTS (
            SELECT FROM owed_remedies m JOIN refund_reservations rr ON rr.id=m.reservation_id
            JOIN refunds f ON f.reservation_id=rr.id AND f.status='settled' AND f.settled_at=rr.settled_at
            WHERE m.remedy_key=a.adjustment_key AND m.seller_order_id=p.seller_order_id AND m.kind='missing_item'
              AND m.product_minor-m.commission_minor=-a.amount_minor::bigint
              AND rr.seller_order_id=p.seller_order_id AND rr.reason='missing_item' AND rr.amount_minor=m.amount_minor
              AND rr.settled_at<=b.scheduled_at AND f.provider='fake' AND f.environment='test' AND f.provider_account=$5
          ))
        ))) LIMIT 1`, [sales.map(p => p.payableId), sales.map(p => p.availabilityRef),
    { maker_id: scope.makerId, market_id: scope.marketId, currency: scope.currency, scheduled_at: now, cutoff_at: cutoff },
    adjustments.map(a => a.adjustmentId), account]);
  return !invalid.rowCount;
}

async function validCombination(
  tx: Tx, scope: PayoutScope, available: Payable[], adjustments: Adjustment[],
  proof: NonNullable<Awaited<ReturnType<typeof residualCandidates>>>, account: string, now: Date, cutoff: Date,
) {
  const byId = new Map(available.map(p => [p.payableId, p]));
  for (const item of proof.items.values()) {
    const p = byId.get(item.payableId);
    if (!p || p.orderId !== item.orderId || p.availabilityRef !== item.availabilityRef) return false;
    const own = adjustments.filter(a => a.orderId === item.orderId);
    if (own.length !== item.adjustments.length || own.some((a, i) =>
      a.adjustmentId !== item.adjustments[i].adjustmentId || a.amountMinor !== item.adjustments[i].amountMinor)) return false;
  }
  return validResidualSales(tx, scope, available, adjustments, account, now, cutoff);
}

/** Unapproved sources for the scheduler's window, minimum and review checks.
 * Never expose them as a preview or reserve them without payoutDecision. */
export async function payoutCandidates(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, market: { timezone: string; enabled: boolean },
  account: string | null = null, mode: PayoutMode = 'whole',
) {
  return (await readPayoutCandidates(tx, scope, runDate, clock, market, account, mode)).view;
}

async function readPayoutCandidates(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, market: { timezone: string; enabled: boolean },
  account: string | null, mode: PayoutMode,
) {
  const { verified: receipts, targets, cohort } = await tierReceipts(tx, scope, null, clock);
  const { ids, historical } = await unpaidOrders(tx, scope, cohort, mode);
  const fresh = await currentTier(tx, scope.makerId, targets, cohort, clock);
  const now = clock();
  const { rows: [cycle] } = await tx.query<CycleVersion & { timezone: string }>(
    `SELECT version, effective_at AS "effectiveAt", timezone, plan, cadence, anchor::text,
       cutoff_days_before AS "cutoffDaysBefore", cutoff_time AS "cutoffTime", run_time AS "runTime",
       minimum_minor AS "minimumMinor" FROM payout_cycles
     WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND effective_at<=$4 ORDER BY effective_at DESC LIMIT 1`,
    [...scopeArgs(scope), now],
  );
  if (!cycle || cycle.timezone !== market.timezone) throw err.conflict('payout_cycle_required');
  const window = payoutWindow(cycle.timezone, cycle, runDate);
  const remainders = mode === 'withResiduals'
    ? await residualCandidates(tx, scope, account, clock, window.cutoffAt) : undefined;
  const source = await allocationSources(tx, scope, ids, now, window.cutoffAt, account);
  const { payables, holds, captures } = source;
  const { signed, excluded, deferred, pendingReductionCredits } = await cancellationPositions(tx, scope, source, account, now, window.cutoffAt);
  const adjustments = source.adjustments.filter(a => !excluded.has(a.adjustmentId));
  const all = payables.map(p => {
    const matches = captures.filter(c => c.orderId === p.orderId);
    const blocked = matches.some(c => c.blocked) || (account !== null && matches.length !== 1);
    const part = remainders?.items.get(p.payableId);
    const relevant = holds.filter(h => !h.payableId || (h.payableId === p.payableId &&
      remainders?.fences.get(h.reference) !== p.payableId))
      .map(({ reference, reason, reviewAt }) => ({ reference, reason, reviewAt }));
    // Verify full backing first. A released allocation hold must never turn
    // a fully used or ineligible sale back into a whole payable.
    const source = { ...p, exception: p.exception || blocked || (!!remainders?.used.has(p.payableId) && !part) };
    const state = classify(source, relevant.length > 0, market.enabled, window.cutoffAt, now,
      historical.has(p.orderId) ? 0 : changeMinor(p.orderId, adjustments, now));
    return { ...source, holds: relevant, ...state, ...(part ? {
      amountMinor: part.amountMinor, subscriptionAllocationIds: part.subscriptionAllocationIds,
    } : {}) };
  });
  const lines = all.filter(line => !historical.has(line.orderId));
  const byOrder = new Map(all.map(line => [line.orderId, line]));
  const reviewAdjustments: Adjustment[] = [];
  // Fresh statement after sale waits. A debit exists as soon as P05-10 commits,
  // even when Finance has not reviewed it. An earlier never-posted credit
  // unwound on the same sale has not increased any payable. A later credit or
  // an unrelated sale cannot hide an earlier deficit. Keep explicit holds.
  const pendingDebit = await tx.query(`WITH pending AS (
      SELECT l.id,l.maker_delta_minor AS amount,
        sum(l.maker_delta_minor) OVER (PARTITION BY l.seller_order_id ORDER BY a.version) AS balance
      FROM correction_lines l JOIN seller_orders o ON o.id=l.seller_order_id
      JOIN benefit_applications a ON a.id=l.replacement_application_id
      WHERE l.maker_id=$1 AND o.market_id=$2 AND l.currency=$3
        AND NOT EXISTS (SELECT 1 FROM correction_postings p WHERE p.correction_line_id=l.id)
    ) SELECT 1 FROM pending p WHERE p.amount<0 AND (p.balance<0 OR EXISTS (
      SELECT 1 FROM economics_reviews r WHERE r.issue='tier_posting' AND r.maker_id=$1 AND r.market_id=$2
        AND r.reference=p.id::text AND r.status<>'resolved'
        AND NOT EXISTS (SELECT 1 FROM economics_reviews later
          WHERE later.issue=r.issue AND later.reference=r.reference AND later.version>r.version)
    )) LIMIT 1`, scopeArgs(scope));
  const verified = new Set<string>();
  const deadlines: Date[] = [];
  for (const a of adjustments) {
    if (a.reason !== tierReason) continue;
    const line = a.orderId && byOrder.get(a.orderId);
    if (!fresh || !account || !line || !a.backed || a.journalKind !== tierReason || a.createdAt > now) {
      reviewAdjustments.push(a);
      continue;
    }
    try {
      const source = await postedTier(tx, scope, a.adjustmentId, account, now, receipts);
      const stage = await payableStage(tx, scope, line.payableId, account, null);
      if (source.batch || source.amount !== a.amountMinor || source.orderId !== line.orderId
        || stage !== (historical.has(line.orderId) ? 'paid' : 'open')) {
        reviewAdjustments.push(a);
        continue;
      }
      if (line.state !== 'available' || a.createdAt >= window.cutoffAt) {
        if (a.amountMinor < 0 && historical.has(line.orderId)) reviewAdjustments.push(a);
        if (line.state === 'available' && !historical.has(line.orderId)) {
          line.state = 'held';
          line.reason = 'adjustment_review';
        }
        continue;
      }
      verified.add(a.adjustmentId);
      deadlines.push(source.deadline);
    } catch (error) {
      // Missing, expired or inconsistent tier evidence is a Finance hold.
      // Database errors still abort the transaction.
      if (!(error instanceof Error) || 'code' in error) throw error;
      reviewAdjustments.push(a);
    }
  }
  // A price change posted after the sale was paid out travels to the next run like a tier difference (P03-FIX-6).
  for (const a of adjustments) {
    if (a.reason !== orderChangeReason || !a.orderId || !historical.has(a.orderId)) continue;
    const line = byOrder.get(a.orderId);
    if (!account || !line || line.status !== 'earned' || !isSaleAdjustment(a, now)
      || await payableStage(tx, scope, line.payableId, account, null) !== 'paid') reviewAdjustments.push(a);
    else if (line.state === 'available' && a.createdAt < window.cutoffAt) verified.add(a.adjustmentId);
    else if (a.amountMinor < 0) reviewAdjustments.push(a);
  }
  const candidates = adjustments.filter(a => {
    if (signed.has(a.adjustmentId)) return true;
    if (a.reason === 'customer_late_cancel_retained' ||
        (account !== null && a.reason === 'unrecovered_processor_cost')) {
      reviewAdjustments.push(a);
      return false;
    }
    if (a.reason === tierReason) return verified.has(a.adjustmentId);
    if (a.orderId && historical.has(a.orderId)) return verified.has(a.adjustmentId);
    const line = a.orderId && byOrder.get(a.orderId);
    if (line && line.status === 'earned' && isSaleAdjustment(a, now)) {
      if (line.state !== 'available') return false;
      if (account === null || a.settledMissingItem || a.reason === orderChangeReason) return true;
    }
    // A change of a sale that is not handed over yet waits with it.
    if (line && line.status === 'pending' && a.reason === orderChangeReason && isSaleAdjustment(a, now)) return false;
    // Preserve the standalone cost simulation while the refund is pending.
    // Its unbound reservation cannot enter the provider bridge.
    if (account === null && line && line.status === 'reversed' && a.backed && a.createdAt <= now &&
        a.journalKind === 'maker_processor_cost' &&
        ['unrecovered_processor_cost', 'processor_cost_correction'].includes(a.reason)) {
      return !line.holds.length && !line.exception && (a.amountMinor < 0 || a.createdAt < window.cutoffAt);
    }
    // Never silently omit a debit or seal an allocation with unmatched evidence.
    if (a.amountMinor < 0 || a.reason === orderChangeReason || a.reason === 'order_change_reversed' ||
        (account !== null && (!line || line.state === 'available'))) reviewAdjustments.push(a);
    return false;
  });

  if (account !== null) {
    for (const line of lines) {
      if (line.state !== 'available') continue;
      const corrections = candidates.filter(a => a.orderId === line.orderId);
      const proceeds = corrections.reduce((sum, a) => sum + BigInt(a.amountMinor), BigInt(line.amountMinor));
      if (proceeds > 0n) continue;
      // A fully reversed sale and its corrections stay together outside any
      // send. An excess debit needs Finance review before reserving offsets.
      line.state = 'held';
      line.reason = proceeds === 0n ? 'no_proceeds' : 'adjustment_review';
      if (proceeds < 0n || corrections.some(a => a.reason === tierReason && a.amountMinor < 0)) {
        reviewAdjustments.push(...corrections);
      }
    }
  }
  const available = lines.filter(line => line.state === 'available');
  const included = account === null ? candidates : candidates.filter(a => {
    // An adjustment cannot be a payout by itself. Keep mandatory debits
    // visible below the minimum. Positive proceeds await an earned companion.
    if (signed.has(a.adjustmentId)) return available.length > 0 || a.reason === 'unrecovered_processor_cost';
    return a.orderId && byOrder.get(a.orderId)?.state === 'available' && (!historical.has(a.orderId) || available.length > 0);
  });
  // Partial batches support same-sale missing items and funded price changes. No
  // cross-sale carry, tier correction or unsigned companion may join it.
  const unsupported = remainders === null || (!!remainders?.items.size &&
    !await validCombination(tx, scope, available, included, remainders, account!, now, window.cutoffAt));
  const total = [...available, ...included].reduce((sum, item) => sum + BigInt(item.amountMinor), 0n);
  // Retained proceeds have their own capture, settled price changes and
  // continuous backing. They cannot subsidize an unrelated unbacked credit.
  const retained = included.reduce((sum, a) => signed.has(a.adjustmentId) && a.reason !== 'unrecovered_processor_cost'
    ? sum + BigInt(a.amountMinor) : sum, 0n);
  const backed = available.reduce((sum, p) => sum + BigInt(p.fundsMinor!), retained);
  // The bridge must preserve at least one cent per settled whole sale.
  const tooSmall = signed.size > 0 && total > 0n && total < BigInt(available.length);
  const view = { cycle, ...window, now, lines, available, deferred, pendingReductionCredits, adjustments: included, availableMinor: safeMinor(total),
    reviewAdjustments, requiresReview: unsupported || tooSmall || !!pendingDebit.rowCount || reviewAdjustments.length > 0 || total > backed ||
      deadlines.some(expiry => expiry <= clock()) ||
      (included.some(a => a.amountMinor < 0 && (a.reason === tierReason || (a.orderId !== null && historical.has(a.orderId)))) &&
        total < BigInt(available.length)) };
  return { view, signed, adjustments };
}

/** Internal, read-only calculation for the sandbox. No payable, reservation,
 * destination verification, offset or authority to send is produced here. */
export async function inspectStandaloneRetained(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, account: string | null,
) {
  const read = await readStandaloneRetained(tx, scope, runDate, clock, account);
  return read && read.value;
}

type RetainedOffset = Pick<Parameters<typeof inspectOffset>[3], 'batchId' | 'authority'> & {
  scope: RecoveryScope; command: Parameters<typeof inspectOffset>[2];
};

// The residual reader already locked the scope, orders and attempts. Read
// every outstanding debit before consulting recovery. Never filter the query
// by an ID supplied by the caller, which could hide a second unpaid debit.
async function retainedDeduction(
  tx: Tx, scope: PayoutScope, view: Preview, account: string, availableMinor: number,
  clock: () => Date, request?: RetainedOffset,
) {
  const { rows } = await tx.query<{ id: string; orderId: string; amount: number; eligible: boolean }>(`
    SELECT a.id, o.id AS "orderId", a.amount_minor AS amount,
      (a.reason='missing_item' AND a.created_at<$4 AND p.status='earned' AND subscription_source_already_paid(p.id)
       AND NOT EXISTS (SELECT FROM payout_signals h WHERE h.kind='hold' AND h.payable_id=p.id
         AND NOT EXISTS (SELECT FROM payout_signals r WHERE r.hold_ref=h.reference AND r.observed_at<=$5))
       AND NOT EXISTS (SELECT FROM reconciliation_exceptions e WHERE e.seller_order_id=o.id AND e.status='open')
       AND NOT EXISTS (SELECT FROM payment_reconciliation_exceptions e WHERE e.seller_order_id=o.id AND e.status='open')
      ) AS eligible
    FROM maker_adjustments a JOIN seller_orders o ON o.id=a.seller_order_id
    LEFT JOIN payables p ON p.seller_order_id=o.id
    WHERE a.maker_id=$1 AND o.market_id=$2 AND a.currency=$3 AND a.amount_minor<0
      AND NOT EXISTS (SELECT FROM payout_items i WHERE i.adjustment_id=a.id)
      AND (p.id IS NULL OR subscription_source_already_paid(p.id)
        OR EXISTS (SELECT FROM payout_items i WHERE i.payable_id=p.id))
    LIMIT 2`, [...scopeArgs(scope), view.cutoffAt, view.now]);
  if (!request) return rows.length ? null : {};
  const { scope: sale, command, batchId, authority } = request;
  const [debit] = rows;
  if (rows.length !== 1 || !debit.eligible || debit.orderId !== sale.sellerOrderId ||
      sale.account !== account || -debit.amount !== command.amountMinor ||
      availableMinor - command.amountMinor < view.cycle.minimumMinor) return null;
  const captures = await payoutCaptures(tx, scope, [debit.orderId], account);
  if (captures.length !== 1 || captures[0].blocked || captures[0].paymentAttemptId !== sale.paymentAttemptId) return null;
  const recovery = await inspectOffset(tx, sale, command, {
    ...scope, account, authority, batchId, availableMinor, minimumMinor: view.cycle.minimumMinor, runAt: +view.runAt,
  }, clock);
  if (recovery.adjustmentId !== debit.id || recovery.correction.principalMinor !== recovery.event.amountMinor) return null;
  return { recovery };
}

async function readStandaloneRetained(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, account: string | null, request?: RetainedOffset,
) {
  if (!account || !scopeSchema.shape.account.safeParse(account).success) return null;
  const market = await lockPayoutScope(tx, scope);
  if (!market.enabled) return null;
  const { view, signed, adjustments } = await readPayoutCandidates(tx, scope, runDate, clock, market, account, 'withResiduals');
  if (view.requiresReview || view.available.length || view.now < view.cutoffAt || view.now > view.runAt) return null;

  // Only cancellationPositions can sign a retained order, all its settled
  // changes and each mandatory fee. Never add the ordinary preview's fees again.
  const positions = adjustments.filter(a => signed.has(a.adjustmentId))
    .map(({ adjustmentId, orderId, reason, amountMinor }) => ({ adjustmentId, orderId, reason, amountMinor }));
  const proof = reconcileRetained(positions, signed);
  if (!proof || proof.amountMinor < view.cycle.minimumMinor) return null;

  // Check the paid sale as well as the retained sources for Finance holds.
  const orderIds = positions.map(a => a.orderId);
  if (request) orderIds.push(request.scope.sellerOrderId);
  const blocked = await tx.query(`
    SELECT FROM markets WHERE id=$2 AND state<>'active'
    UNION ALL SELECT FROM payout_batches WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND run_date=$4
    UNION ALL SELECT FROM finance_desk_actions h JOIN payables p ON p.id=h.payable_id
      WHERE h.kind='hold' AND p.seller_order_id=ANY($5::uuid[])
        AND (h.at>=$6 OR NOT EXISTS (SELECT FROM finance_desk_actions r WHERE r.hold_id=h.id AND r.kind='release'
          AND r.at BETWEEN h.at AND $7))
    LIMIT 1`, [...scopeArgs(scope), runDate, orderIds, view.cutoffAt, view.now]);
  if (blocked.rowCount) return null;

  // Keep the existing allocation proof and due-renewal priority. A calendar
  // or coverage change through the run requires a fresh decision.
  const window = await payoutDecision(tx, scope, clock, account, view, 'preview');
  if (!window || window.until <= view.runAt.getTime()) return null;
  const deduction = await retainedDeduction(tx, scope, view, account, proof.amountMinor, clock, request);
  if (!deduction) return null;
  const observedAt = clock().getTime();
  if (observedAt > view.runAt.getTime()) return null;
  return { deduction, value: { amountMinor: proof.amountMinor, positions }, account, observedAt, window,
    cycle: view.cycle, cutoffAt: view.cutoffAt.getTime(), runAt: view.runAt.getTime() };
}

/** Server-only snapshot. Keep the observation separate so an unchanged
 * proposal can still be checked later in the same window. */
export async function previewStandaloneRetained(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, account: string | null, request?: RetainedOffset,
) {
  const { makerId, marketId, currency } = scope;
  const read = await readStandaloneRetained(tx, { makerId, marketId, currency }, runDate, clock, account,
    request && structuredClone(request));
  if (!read || !Number.isFinite(read.observedAt) || read.observedAt < read.window.observed) return null;
  const { value, cycle, cutoffAt, runAt, observedAt } = read;
  const proposal = Object.freeze({
    ...read.deduction,
    makerId, marketId, currency, account: read.account, runDate, cutoffAt, runAt,
    cycle: Object.freeze({ ...cycle, effectiveAt: cycle.effectiveAt.getTime() }),
    amountMinor: value.amountMinor, positions: Object.freeze(value.positions.map(p => Object.freeze(p))),
  });
  return Object.freeze({ observedAt, proposal });
}

type RetainedPreview = NonNullable<Awaited<ReturnType<typeof previewStandaloneRetained>>>;

/** Re-read under the caller's transaction locks. A matching total alone
 * cannot identify the orders, price changes or fee shares. This is a read,
 * never a durable claim or permission to send. */
export async function recheckStandaloneRetained(
  tx: Tx, scope: PayoutScope, runDate: string, clock: () => Date, account: string | null, expected: RetainedPreview,
  request?: RetainedOffset,
) {
  const { observedAt, proposal } = structuredClone(expected);
  // A mismatched request must not lock a different maker or resolve a
  // different calendar using the original observation.
  if (scope.makerId !== proposal.makerId || scope.marketId !== proposal.marketId || scope.currency !== proposal.currency ||
      account !== proposal.account || runDate !== proposal.runDate) return null;
  if (!Number.isFinite(observedAt) || observedAt < proposal.cutoffAt || observedAt > proposal.runAt ||
      !(observedAt <= clock().getTime())) return null;
  const fresh = await previewStandaloneRetained(tx, scope, runDate, clock, account, request);
  return fresh && fresh.observedAt >= observedAt && isDeepStrictEqual(fresh.proposal, proposal) ? fresh : null;
}
