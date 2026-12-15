import { addMs, isOpen } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import type { AppDeps } from '../../../worker-deps';
import { err } from '../../../platform/errors';
import type { Actor } from '../../identity/actor';
import type { OrderRow } from '../../orders/repo';
import { executeDebit } from './execution';
import { reviewDue } from './deadlines';
import { decide, existingRemedy, requireSigners, revalidateDebit, signer } from './decisions';
import { decisionParticipants, hour, type Action, type CaseRow, type Decision } from './model';
import type { Access } from './records';

async function assess(tx: Tx, order: OrderRow, row: CaseRow, action: Extract<Action, { type: 'assess_safety' }>) {
  if (row.issue !== 'safety' || !['escalated', 'assessed'].includes(row.state.status)) throw err.conflict('case_not_escalated');
  // A stock item can span many batches. Preserve an explicit batch reference and the investigator's
  // affected-order list instead of inventing batch membership from the current stock balance.
  const ids = action.scope === 'batch' ? action.affectedOrderIds : null;
  const { rows: affectedOrders } = await tx.query<{ orderId: string; status: string }>(
    `SELECT o.id AS "orderId", o.status FROM seller_orders o
     WHERE o.maker_id = $1 AND o.market_id = $2 AND ($3::uuid[] IS NULL OR o.id = ANY($3))
       AND ($4 = 'store' OR EXISTS (
         SELECT 1 FROM item_snapshots i JOIN item_snapshots source ON source.listing_id = i.listing_id
         WHERE i.seller_order_id = o.id AND source.id = ANY($5::uuid[])))
     ORDER BY o.id`, [order.makerId, order.marketId, ids, action.scope, row.lineIds]);
  if (!affectedOrders.some(o => o.orderId === order.id) || (ids && ids.length !== affectedOrders.length)) {
    throw err.invalid('invalid_affected_orders');
  }
  row.state.status = 'assessed';
  row.state.reviewed = true;
  return { ...action, affectedOrders };
}

async function challenge(tx: Tx, order: OrderRow, row: CaseRow, decision: Decision, now: Date) {
  const founders = decisionParticipants(decision, true);
  const dueAt = row.issue === 'safety' ? addMs(now, 24 * hour) : await reviewDue(tx, order.marketId, now);
  row.state.review = {
    mode: founders.size > 1 ? 'joint_reconsideration' : 'independent', dueAt: dueAt.toISOString(), votes: [],
  };
  row.state.status = 'under_review';
}

async function review(tx: Tx, order: OrderRow, row: CaseRow, actor: Actor, access: Access, decision: Decision,
  action: Extract<Action, { type: 'review' }>, clock: () => Date) {
  const { state } = row;
  const pending = state.review;
  if (state.status !== 'under_review' || !pending) throw err.conflict('case_not_under_review');
  const joint = pending.mode === 'joint_reconsideration';
  const involved = decisionParticipants(decision, joint);
  if (joint !== involved.has(actor.personId)) throw err.forbidden('case_independent_review_required');
  // An old vote by an additional Owner cannot complete a joint review.
  if (joint && pending.votes.some(v => !involved.has(v.personId) || v.role !== 'OWN')) {
    throw err.conflict('case_authority_changed');
  }
  const own = pending.votes.find(v => v.personId === actor.personId);
  if (own?.outcome === action.outcome && own.grantId === access.grant?.id) throw err.conflict('duplicate_case_vote');
  pending.votes = pending.votes.filter(v => v.personId !== actor.personId);
  pending.votes.push({ ...signer(actor, access.grant!, clock()), outcome: action.outcome });
  if (joint && (pending.votes.length !== 2 || pending.votes.some(v => v.outcome !== action.outcome))) return;
  await requireSigners(tx, order, pending.votes, clock);
  decision.priorReviewers = [...new Set([...(decision.priorReviewers ?? []), ...pending.votes.map(v => v.personId)])];
  // Each review refers to the original ruling. Keep a reversal in effect until a complete
  // review upholds that ruling. The earlier revisions and the original obligation survive.
  decision.reversed = action.outcome === 'reverse';
  if (decision.reversed) {
    // Supersede the finding only. Never undo a paid refund or create a replacement on an appeal.
    state.status = 'reversed';
  } else if (decision.outcome === 'maker_debit' && decision.owedRemedyId) {
    // Review can restore a finding. The adjudicated obligation is already
    // reserved, so it never returns to awaiting_execution.
    const linked = await existingRemedy(tx, row, decision.owedRemedyId);
    if (linked.settlement === 'failed' && linked.refundId === pending.failedAttemptId) {
      decision.retryApprovedFor = linked.refundId;
    }
    state.status = 'verifying';
  } else if (decision.outcome === 'maker_debit') {
    await revalidateDebit(tx, order, row, decision, clock);
    state.status = decision.makerResponse || decision.release ? 'awaiting_execution' : 'awaiting_maker';
  } else {
    state.status = decision.outcome === 'owed' ? 'verifying' : 'decided';
  }
}

async function reopen(tx: Tx, row: CaseRow, decision: Decision, action: Extract<Action, { type: 'reopen' }>) {
  const previous = await tx.query<{ ref: string }>(
    `SELECT a->>'reference' AS ref FROM support_case_events e,
       jsonb_array_elements(e.details->'evidence') a WHERE e.case_id = $1`, [row.caseId]);
  const fresh = action.evidence?.some(e => !previous.rows.some(p => p.ref === e.reference));
  const linked = decision.owedRemedyId && await existingRemedy(tx, row, decision.owedRemedyId);
  if (linked && linked.settlement === 'failed') return linked.refundId;
  if (!fresh) throw err.conflict('new_evidence_or_payment_failure_required');
}

export async function applyAction(tx: Tx, order: OrderRow, row: CaseRow, actor: Actor, access: Access,
  action: Action, clock: () => Date, deps: AppDeps): Promise<object> {
  if (row.version !== action.expectedVersion) throw err.conflict('stale_case', { version: row.version });
  const { state } = row;
  const decision = state.decision;
  if (action.type === 'statement') {
    if (state.status === 'closed') throw err.conflict('case_closed');
    if (access.role === 'maker') state.makerReplied = true;
    if (access.grant && row.issue !== 'safety') state.reviewed = true;
    // New information invalidates an incomplete joint review.
    if (state.review && state.status === 'under_review') state.review.votes = [];
  } else if (action.type === 'assess_safety') {
    return assess(tx, order, row, action);
  } else if (action.type === 'decide' || action.type === 'finance_review') {
    await decide(tx, order, row, actor, access, action, clock);
  } else if (!decision) {
    throw err.conflict('case_decision_required');
  } else if (action.type === 'execute') {
    await executeDebit(tx, deps, order, row, actor, access);
  } else if (action.type === 'withdraw') {
    // Withdrawal is limited to incomplete proposals. Once the maker is notified the review path is mandatory.
    if (state.status !== 'awaiting_finance') throw err.conflict('case_proposal_not_pending');
    delete state.decision;
    state.status = 'open';
  } else if (action.type === 'release') {
    if (state.status !== 'awaiting_maker' || !decision.objectionDeadline || decision.makerResponse
      || isOpen(clock(), new Date(decision.objectionDeadline))) throw err.conflict('case_release_blocked');
    if (decisionParticipants(decision).has(actor.personId)) {
      throw err.forbidden('case_self_review');
    }
    // This records readiness only. No execution authority, reservation or ledger entry is created.
    await revalidateDebit(tx, order, row, decision, clock);
    decision.release = signer(actor, access.grant!, clock());
    state.status = 'awaiting_execution';
  } else if (action.type === 'object' || action.type === 'accept') {
    const mayObject = action.type === 'object' && state.status === 'under_review';
    if ((state.status !== 'awaiting_maker' && !mayObject) || !decision.objectionDeadline || decision.makerResponse
      || decision.reversed || !isOpen(clock(), new Date(decision.objectionDeadline))) {
      throw err.conflict('case_objection_window_closed');
    }
    if (action.type === 'object') {
      decision.makerResponse = 'objected';
      await challenge(tx, order, row, decision, clock());
    } else {
      await revalidateDebit(tx, order, row, decision, clock);
      if (!isOpen(clock(), new Date(decision.objectionDeadline))) throw err.conflict('case_objection_window_closed');
      decision.makerResponse = 'accepted';
      state.status = 'awaiting_execution';
    }
  } else if (action.type === 'reopen' || action.type === 'appeal') {
    if (['awaiting_finance', 'under_review'].includes(state.status)) throw err.conflict('case_not_appealable');
    const failedAttemptId = action.type === 'reopen' ? await reopen(tx, row, decision, action) : undefined;
    await challenge(tx, order, row, decision, clock());
    if (failedAttemptId) state.review!.failedAttemptId = failedAttemptId;
  } else if (action.type === 'review') {
    await review(tx, order, row, actor, access, decision, action, clock);
  } else if (action.type === 'close') {
    if (!['decided', 'verifying', 'reversed'].includes(state.status)) throw err.conflict('case_not_resolved');
    if (decision.owedRemedyId && (await existingRemedy(tx, row, decision.owedRemedyId)).settlement !== 'settled') {
      throw err.conflict('case_remedy_unverified');
    }
    state.status = 'closed';
  }
  return action;
}
