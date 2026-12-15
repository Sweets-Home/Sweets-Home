import { addMs, manualRefundApprovalSlots } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import type { Actor, Grant } from '../../identity/actor';
import type { OrderRow } from '../../orders/repo';
import { selectSigningGrant } from '../approval-signatures';
import { relatedRemediesMinor } from '../approval-terms';
import { lockRemedyCapture, remainingCash } from '../remedy-cash';
import { decisionAuthorities, hour, type Action, type CaseRow, type Decision, type Signer } from './model';
import { caseSelect, founderGrant, type Access } from './records';

export function signer(actor: Actor, grant: Grant, now: Date): Signer {
  const owner = founderGrant(actor);
  return { personId: actor.personId, grantId: grant.id, role: grant.role,
    founder: !!owner && (!owner.expiresAt || now < owner.expiresAt), at: now.toISOString() };
}

export async function requireSigners(tx: Tx, order: OrderRow, signers: Signer[], clock: () => Date) {
  const { rows } = await tx.query<{ id: string; personId: string; role: string; granted: Date; expires: Date | null }>(
    `SELECT id, person_id AS "personId", role, granted_at AS granted, expires_at AS expires FROM role_grants
     WHERE id = ANY($1::uuid[]) AND revoked_at IS NULL AND (market_id IS NULL OR market_id = $2)
     ORDER BY id FOR SHARE`, [signers.map(s => s.grantId), order.marketId]);
  const now = clock();
  if (signers.some(s => !rows.some(g => g.id === s.grantId && g.personId === s.personId && g.role === s.role
    && g.granted <= new Date(s.at) && (!g.expires || now < g.expires)))) throw err.conflict('case_authority_changed');
}

export async function existingRemedy(tx: Tx, row: CaseRow, remedyId: string) {
  const { rows: [result] } = await tx.query<{ amountMinor: number; settlement: string }>(
    `SELECT m.amount_minor AS "amountMinor", r.status AS settlement FROM owed_remedies m
     JOIN refund_reservations rr ON rr.id = m.reservation_id AND rr.seller_order_id = m.seller_order_id
       AND rr.amount_minor = m.amount_minor
     JOIN refunds r ON r.reservation_id = rr.id
     WHERE m.id = $1 AND m.seller_order_id = $2 AND m.line_id = ANY($3::uuid[])
       AND (r.status <> 'settled' OR rr.settled_at IS NOT NULL)
     ORDER BY r.attempt_no DESC LIMIT 1`, [remedyId, row.orderId, row.lineIds]);
  if (!result) throw err.conflict('case_remedy_unverified');
  return result;
}

// Under the seller-order lock, pending case decisions also count against each other. The existing
// platform approval path cannot dispatch a maker debit. This module never reserves or sends cash.
async function debitTerms(tx: Tx, order: OrderRow, row: CaseRow, amountMinor: number) {
  if (order.status !== 'completed' || order.currency !== 'USD') throw err.conflict('case_debit_unavailable');
  const capture = await lockRemedyCapture(tx, order);
  const { rows: other } = await tx.query<CaseRow>(
    `${caseSelect} WHERE c.seller_order_id = $1 AND c.id <> $2`, [row.orderId, row.caseId]);
  let pendingMinor = 0;
  for (const { lineIds, state: { decision } } of other) {
    if (decision?.outcome !== 'maker_debit' || decision.reversed) continue;
    if (lineIds.some(line => row.lineIds.includes(line))) throw err.conflict('case_remedy_already_pending');
    pendingMinor += decision.amountMinor;
  }
  const { rows: [{ lineTotal }] } = await tx.query<{ lineTotal: number }>(
    `SELECT coalesce(sum(i.net_minor + i.service_fee_minor),0) AS "lineTotal" FROM item_snapshots i
     WHERE i.seller_order_id = $1 AND i.id = ANY($2::uuid[])
       AND NOT EXISTS (SELECT 1 FROM owed_remedies m WHERE m.line_id = i.id)`, [order.id, row.lineIds]);
  const cash = await remainingCash(tx, order, capture, 'all');
  if (amountMinor > Math.min(lineTotal, cash - pendingMinor)) throw err.conflict('exceeds_refundable');
  const aggregateMinor = await relatedRemediesMinor(tx, order.id) + pendingMinor + amountMinor;
  return { aggregateMinor, roles: manualRefundApprovalSlots(aggregateMinor) };
}

export async function revalidateDebit(tx: Tx, order: OrderRow, row: CaseRow, decision: Decision, clock: () => Date) {
  const terms = await debitTerms(tx, order, row, decision.amountMinor);
  if (terms.aggregateMinor !== decision.aggregateMinor
    || decision.signers.some((s, i) => !terms.roles[i]?.includes(s.role))) throw err.conflict('case_terms_changed');
  await requireSigners(tx, order, decisionAuthorities(decision), clock);
}

function notice(row: CaseRow, decision: Decision, now: Date) {
  row.state.status = 'awaiting_maker';
  decision.objectionDeadline = addMs(now, 24 * hour).toISOString();
}

export async function decide(tx: Tx, order: OrderRow, row: CaseRow, actor: Actor, access: Access,
  action: Extract<Action, { type: 'decide' | 'finance_review' }>, clock: () => Date) {
  const state = row.state;
  if (action.type === 'finance_review') {
    const prior = state.decision;
    if (state.status !== 'awaiting_finance' || prior?.outcome !== 'maker_debit') throw err.conflict('case_not_pending');
    if (prior.signers.some(s => s.personId === actor.personId)) throw err.forbidden('case_self_review');
    await revalidateDebit(tx, order, row, prior, clock);
    const now = clock();
    prior.signers.push(signer(actor, access.grant!, now));
    notice(row, prior, now);
    return;
  }
  if (state.decision || !['open', 'assessed'].includes(state.status)) throw err.conflict('case_not_open');
  const decision: Decision = { outcome: action.outcome, amountMinor: 0, signers: [] };
  if (action.outcome === 'maker_debit') {
    if (row.issue === 'taste' || row.issue === 'safety') throw err.conflict('case_debit_unavailable');
    const { roles, aggregateMinor } = await debitTerms(tx, order, row, action.amountMinor);
    access.grant = selectSigningGrant(actor, roles[0], order.marketId);
    access.role = access.grant.role;
    decision.amountMinor = action.amountMinor;
    decision.aggregateMinor = aggregateMinor;
    if (roles.length > 1) state.status = 'awaiting_finance';
    else notice(row, decision, clock());
  } else if (action.outcome === 'owed') {
    const remedy = await existingRemedy(tx, row, action.owedRemedyId);
    decision.owedRemedyId = action.owedRemedyId;
    decision.amountMinor = remedy.amountMinor;
    state.status = 'verifying';
  } else {
    state.status = 'decided';
  }
  decision.signers.push(signer(actor, access.grant!, clock()));
  state.reviewed = true;
  state.decision = decision;
}
