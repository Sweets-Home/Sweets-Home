import { manualRefundApprovalSlots } from '@sah/domain';
import { isSandboxEnvironment } from '../../../config';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority, requireAnyRole, type Actor } from '../../identity/actor';
import { lockOrder, withoutDropped, type OrderRow } from '../../orders/repo';
import { getAttempt, providerMatches } from '../../payments/attempts';
import { allocateMissing } from '../partial-refunds/allocation';
import { assertOriginalPrices, postMissingObligation } from '../remedies';
import { lockRemedyCapture } from '../remedy-cash';
import { existingRemedy, requireSigners, revalidateDebit, signer } from './decisions';
import { decisionAuthorities, decisionParticipants, isNamedFounder, type CaseRow, type Decision } from './model';
import { caseById, makerOf, type Access } from './records';

// Only an installation with the actual dispatch check may create an obligation.
// Registration is server-side. Neither the HTTP command nor an environment flag can opt in.
type GuardedDeps = AppDeps & { caseRefundGuard?: typeof assertCaseRefundDispatch };
export function caseExecutionEnabled(deps: GuardedDeps) {
  return deps.caseRefundGuard === assertCaseRefundDispatch && isSandboxEnvironment(deps.config.APP_ENV)
    && deps.config.RESTORE_FENCE !== '1' && deps.config.PAYMENT_PROVIDER === 'fake'
    && deps.payments.name === 'fake' && deps.payments.environment === 'test';
}
function requireGuard(deps: GuardedDeps) {
  if (!caseExecutionEnabled(deps)) throw err.unavailable('case_execution_unavailable');
}

export async function requireExecutionAuthority(tx: Tx, order: OrderRow, row: CaseRow, decision: Decision, clock: () => Date) {
  const roles = manualRefundApprovalSlots(decision.aggregateMinor!);
  const voters = row.state.review?.votes ?? [];
  const authorities = decisionAuthorities(decision);
  if (!decision.termsHash || decision.reversed || decision.signers.length !== roles.length
    || decision.signers.some((s, i) => !roles[i].includes(s.role))
    || new Set(authorities.map(s => s.personId)).size !== authorities.length
    || !decision.objectionDeadline || (!decision.makerResponse && !decision.release)
    || (decision.release && (decision.release.role !== 'FIN' || new Date(decision.release.at) < new Date(decision.objectionDeadline)))
    || (decision.makerResponse === 'objected' && !row.state.review)
    || (row.state.review && voters.length !== (row.state.review.mode === 'independent' ? 1 : 2))
    || voters.some(v => v.outcome !== 'uphold' || !isNamedFounder(v.personId) || v.role !== 'OWN')) {
    throw err.conflict('case_authority_changed');
  }
  const maker = await makerOf(tx, order, true);
  const required = [...authorities, ...voters];
  if (required.some(s => s.personId === maker || s.personId === order.customerId)) throw err.conflict('case_authority_changed');
  await requireSigners(tx, order, required, clock);
  return required;
}

async function checkCapture(tx: Tx, deps: AppDeps, order: OrderRow, id: string) {
  const attempt = await getAttempt(tx, id);
  if (!providerMatches(attempt, deps.payments) || order.paymentStatus !== 'succeeded' || order.status !== 'completed'
    || order.currency !== 'USD' || order.taxMinor || order.totalMinor !== attempt.amountMinor
    || (await tx.query(
      `SELECT 1 WHERE manual_refund_disputed($1)
       OR NOT EXISTS (SELECT 1 FROM journals j WHERE j.seller_order_id=$2 AND j.kind='capture'
         AND j.economic_event_key='capture:'||$1::text AND j.currency='USD' AND j.provider_ref=$3)
       OR EXISTS (SELECT 1 FROM credit_movements WHERE seller_order_id=$2 AND kind='apply')
       OR EXISTS (SELECT 1 FROM payment_reconciliation_exceptions WHERE seller_order_id=$2 AND status='open')
       OR EXISTS (SELECT 1 FROM reconciliation_exceptions WHERE (seller_order_id=$2 OR payment_attempt_id=$1) AND status='open')
       OR EXISTS (SELECT 1 FROM refund_reservations r WHERE r.payment_attempt_id=$1
         AND NOT EXISTS (SELECT 1 FROM owed_remedies m WHERE m.reservation_id=r.id) ${await withoutDropped(tx, 'r.id')})`, [id, order.id, attempt.providerObjectId])).rowCount) {
    throw err.conflict('case_payment_review_required');
  }
}

/** The route has already locked the sale and the actor's current grants. */
export async function executeDebit(tx: Tx, deps: GuardedDeps, order: OrderRow, row: CaseRow, actor: Actor, access: Access) {
  const decision = row.state.decision;
  if (row.state.status !== 'awaiting_execution' || decision?.outcome !== 'maker_debit' || decision.executor
    || decision.owedRemedyId || row.issue !== 'missing_item' || row.lineIds.length !== 1) {
    throw err.conflict('case_execution_blocked');
  }
  if (access.grant?.role !== 'FIN' || decisionParticipants(decision).has(actor.personId)) {
    throw err.forbidden('case_independent_executor_required');
  }
  requireGuard(deps);
  const clock = () => deps.clock.now();
  await assertOriginalPrices(tx, order.id);
  const { capture } = await revalidateDebit(tx, order, row, decision, clock);
  await checkCapture(tx, deps, order, capture.id);
  const input = { orderId: order.id, lineId: row.lineIds[0] };
  const line = await allocateMissing(tx, deps.config, order, input);
  const makerShare = line.productMinor - line.commissionMinor;
  if (makerShare <= 0 || line.productMinor + line.serviceFeeMinor !== decision.amountMinor) {
    throw err.conflict('case_allocation_review_required');
  }
  // The payout scheduler takes the same order and payable locks. A sealed
  // allocation or a paid sale requires its own authorized recovery workflow.
  const eligible = await tx.query(
    `SELECT p.id FROM payables p WHERE p.seller_order_id=$1 AND p.maker_id=$2 AND p.status='earned'
       AND p.currency=$3 AND p.amount_minor=$4 AND p.earned_at=$5
       AND p.amount_minor + (SELECT coalesce(sum(amount_minor),0) FROM maker_adjustments
         WHERE seller_order_id=p.seller_order_id AND amount_minor<0) >= $6
       AND NOT EXISTS (SELECT 1 FROM payout_items i WHERE i.payable_id=p.id)
       AND NOT EXISTS (SELECT 1 FROM journals j WHERE j.economic_event_key='payout-paid:' || p.id::text)
       AND NOT EXISTS (SELECT 1 FROM payout_recovery_events e WHERE e.seller_order_id=$1 AND e.event->>'kind'='paid')
     FOR UPDATE OF p`, [order.id, order.makerId, order.currency, order.makerPayableMinor, order.completedAt, makerShare]);
  if (!eligible.rowCount) throw err.conflict('case_payable_review_required');
  const now = clock();
  decision.executor = signer(actor, access.grant, now);
  await requireExecutionAuthority(tx, order, row, decision, clock);
  const { owedRemedyId, journalId } = await postMissingObligation(tx, order, capture, input, actor.personId, line, now, row.caseId);
  await tx.query(
    'INSERT INTO support_case_executions(case_id, version, owed_remedy_id, journal_id) VALUES ($1,$2,$3,$4)',
    [row.caseId, row.version + 1, owedRemedyId, journalId]);
  decision.owedRemedyId = owedRemedyId;
  row.state.status = 'verifying';
}

export type CaseAuthorityCheck = (now: Date) => void;

/** Call inside the lease transaction before capture locks on every new
 * send and original-key replay. A known object is always retrievable.
 * Check the failed attempt again before replacing it on a Finance retry.
 * Register the time check for the last clock sample after any further waits. */
export async function assertCaseRefundDispatch(tx: Tx, deps: AppDeps, refund: {
  remedyKey: string; id: string; orderId: string;
}, retryActorId?: string, registerCheck?: (check: CaseAuthorityCheck) => void) {
  if (!refund.remedyKey.startsWith('case-debit:')) return;
  requireGuard(deps);
  const order = await lockOrder(tx, refund.orderId);
  const capture = await lockRemedyCapture(tx, order);
  const row = await caseById(tx, refund.remedyKey.slice('case-debit:'.length));
  const d = row.state.decision;
  if (row.orderId !== order.id || d?.outcome !== 'maker_debit' || !d.owedRemedyId || d.executor?.role !== 'FIN') {
    throw err.conflict('case_execution_blocked');
  }
  const current = await existingRemedy(tx, row, d.owedRemedyId);
  const { rows: [link] } = await tx.query<{ confirmedBy: string | null }>(
    `SELECT c.confirmed_by AS "confirmedBy" FROM support_case_executions x
     JOIN owed_remedies m ON m.id=x.owed_remedy_id
     JOIN refund_reservations rr ON rr.id=m.reservation_id JOIN refunds r ON r.reservation_id=rr.id
     LEFT JOIN case_maker_confirmations c ON c.owed_remedy_id=m.id
     WHERE x.case_id=$1 AND rr.payment_attempt_id=$2 AND rr.remedy_key=$3 AND r.id=$4
       AND rr.settled_at IS NULL AND rr.reason='manual_refund' AND m.id=$5`,
    [row.caseId, capture.id, refund.remedyKey, refund.id, d.owedRemedyId]);
  if (!link || current.refundId !== refund.id || current.amountMinor !== d.amountMinor
    || current.settlement !== (retryActorId === undefined ? 'processing' : 'failed')) {
    throw err.conflict('case_remedy_unverified');
  }
  await checkCapture(tx, deps, order, capture.id);
  const clock = () => deps.clock.now();
  if (link.confirmedBy) {
    // The same reserved line is now objectively owed. A separate dispute
    // still blocks this manual reservation, but an appeal cannot withhold it.
    const maker = await makerOf(tx, order, true);
    if (maker !== link.confirmedBy || maker === order.customerId) throw err.conflict('case_authority_changed');
    if (retryActorId !== undefined) {
      if (retryActorId === maker || retryActorId === order.customerId) throw err.forbidden('case_role_required');
      requireAnyRole((await lockActorAuthority(tx, retryActorId, clock)).actor, ['FIN'], null);
    }
    registerCheck?.(() => requireGuard(deps));
    return;
  }
  if (row.state.status !== 'verifying' || (retryActorId !== undefined && retryActorId !== d.executor.personId)) {
    throw err.conflict('case_execution_blocked');
  }
  // A reviewed failure authorizes only its direct successor. A second
  // failure needs a new review even though the reservation is unchanged.
  const failure = retryActorId === undefined ? current.retryOf : current.refundId;
  if (failure && d.retryApprovedFor !== failure) throw err.conflict('case_failure_review_required');
  await revalidateDebit(tx, order, row, d, clock);
  const required = await requireExecutionAuthority(tx, order, row, d, clock);
  if (!registerCheck) return;
  // requireSigners holds each exact grant FOR SHARE. Neither revocation nor
  // mutation can pass that lock, but the clock can cross either expiry.
  const { rows: [grants] } = await tx.query<{ expiry: Date | null }>(
    'SELECT min(expires_at) AS expiry FROM role_grants WHERE id = ANY($1::uuid[])',
    [required.map(s => s.grantId)]);
  const firstExpiry = Math.min(grants.expiry?.getTime() ?? Infinity,
    ...required.map(s => s.expiresAt ? Date.parse(s.expiresAt) : Infinity));
  const lastSignature = Math.max(...required.map(s => Date.parse(s.at)));
  registerCheck(now => {
    requireGuard(deps);
    if (!(lastSignature <= now.getTime() && now.getTime() < firstExpiry)) throw err.conflict('case_authority_changed');
  });
}
