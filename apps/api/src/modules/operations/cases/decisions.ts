import { addMs, manualRefundApprovalSlots } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import type { Actor, Grant } from '../../identity/actor';
import type { OrderRow } from '../../orders/repo';
import { selectSigningGrant } from '../approval-signatures';
import { refreshApprovalsAtAggregate, relatedRemediesMinor } from '../approval-terms';
import { assertOriginalPrices } from '../remedies';
import { lockRemedyCapture, remainingCash } from '../remedy-cash';
import { decisionAuthorities, hour, type Action, type CaseRow, type Decision, type Signer } from './model';
import { caseSelect, founderGrant, type Access } from './records';

export function signer(actor: Actor, grant: Grant, now: Date): Signer {
  const owner = founderGrant(actor);
  return { personId: actor.personId, grantId: grant.id, role: grant.role,
    marketId: grant.marketId, expiresAt: grant.expiresAt?.toISOString() ?? null,
    founder: !!owner && (!owner.expiresAt || now < owner.expiresAt), at: now.toISOString() };
}

export async function requireSigners(tx: Tx, order: OrderRow, signers: Signer[], clock: () => Date) {
  const { rows } = await tx.query<{ id: string; personId: string; role: string; marketId: string | null; granted: Date; expires: Date | null }>(
    `SELECT id, person_id AS "personId", role, market_id AS "marketId", granted_at AS granted, expires_at AS expires FROM role_grants
     WHERE id = ANY($1::uuid[]) AND revoked_at IS NULL AND (market_id IS NULL OR market_id = $2)
     ORDER BY id FOR SHARE`, [signers.map(s => s.grantId), order.marketId]);
  const now = clock();
  if (signers.some(s => !rows.some(g => g.id === s.grantId && g.personId === s.personId && g.role === s.role
    && (s.marketId === undefined || s.marketId === g.marketId) && (!s.expiresAt || now < new Date(s.expiresAt))
    && g.granted <= new Date(s.at) && new Date(s.at) <= now && (!g.expires || now < g.expires)))) throw err.conflict('case_authority_changed');
}

export async function existingRemedy(tx: Tx, row: CaseRow, remedyId: string) {
  // Check the latest attempt and both legs in one snapshot. A settled card
  // can wait on an earlier card refund before the credit is restored.
  const { rows: [result] } = await tx.query<{ amountMinor: number; settlement: string; refundId: string; retryOf: string | null }>(
    `SELECT m.amount_minor AS "amountMinor", r.id AS "refundId", r.retry_of AS "retryOf",
       CASE WHEN r.status='settled' AND rr.settled_at IS NULL THEN 'processing' ELSE r.status END AS settlement
     FROM owed_remedies m
     JOIN refund_reservations rr ON rr.id=m.reservation_id AND rr.seller_order_id=m.seller_order_id
       AND rr.amount_minor=m.amount_minor AND rr.remedy_key=m.remedy_key
     CROSS JOIN LATERAL (SELECT rr.amount_minor-rr.credit_minor AS card_minor) split
     JOIN payment_attempts p ON p.id=rr.payment_attempt_id AND p.status='succeeded'
       AND p.seller_order_id=rr.seller_order_id AND p.currency=rr.currency
     JOIN journals capture ON capture.economic_event_key='capture:'||p.id AND capture.kind='capture'
       AND capture.seller_order_id=p.seller_order_id AND capture.currency=p.currency AND capture.provider_ref=p.provider_object_id
     LEFT JOIN mixed_order_credit a ON a.id=p.credit_reservation_id AND a.seller_order_id=p.seller_order_id
       AND a.cash_due_minor=p.amount_minor AND a.mixed_account=p.provider_account AND p.provider='fake' AND p.environment='test'
     JOIN refunds first_send ON first_send.id=m.refund_id AND first_send.reservation_id=rr.id AND first_send.attempt_no=1
     JOIN LATERAL (SELECT * FROM refunds WHERE reservation_id=rr.id ORDER BY attempt_no DESC LIMIT 1) r ON true
     LEFT JOIN credit_tender_returns t ON t.refund_reservation_id=rr.id
     WHERE m.id=$1 AND m.seller_order_id=$2 AND m.line_id=ANY($3::uuid[])
       AND ((p.credit_reservation_id IS NULL AND rr.credit_minor=0) OR a.amount_minor>=rr.credit_minor)
       AND (r.provider_account,r.environment)=(p.provider_account,p.environment)

       -- Local returns have no processor attempt. A card leg must prove its
       -- own dispatch and the exact net card journal, even while credit waits.
       AND CASE WHEN split.card_minor=0 THEN
         r.provider='credit' AND r.operation_key='credit.return:'||rr.id AND r.id=m.refund_id
         AND r.provider_object_id IS NULL AND r.dispatched_at IS NULL AND r.status IN ('due','settled')
         AND r.settled_at IS NOT DISTINCT FROM rr.settled_at
       ELSE
         r.provider=p.provider AND r.operation_key='refund.send:'||r.id AND split.card_minor<=p.amount_minor
         AND (r.status NOT IN ('settled','failed') OR (r.provider_object_id<>'' AND r.dispatched_at IS NOT NULL))
         AND (r.status<>'settled' OR EXISTS (
           SELECT 1 FROM journals j JOIN postings d ON d.journal_id=j.id JOIN postings c ON c.journal_id=j.id
           WHERE j.economic_event_key='refund:'||rr.id AND j.kind='refund_settled' AND j.posted_at=r.settled_at
             AND j.seller_order_id=m.seller_order_id AND j.currency=rr.currency AND j.provider_ref=r.provider_object_id
             AND j.posting_count=2 AND d.currency=j.currency AND c.currency=j.currency
             AND d.account='liability:refund_obligation' AND d.amount_minor=split.card_minor AND d.owner_id IS NULL
             AND c.account='asset:processor_clearing' AND c.amount_minor=-split.card_minor AND c.owner_id IS NULL))
       END

       -- Only the reservation proves completion of the entire obligation.
       AND CASE WHEN rr.credit_minor=0 THEN t.id IS NULL AND rr.settled_at IS NOT DISTINCT FROM r.settled_at
         WHEN rr.settled_at IS NULL THEN t.id IS NULL
         ELSE r.status='settled' AND r.settled_at<=rr.settled_at
           AND t.kind='refund' AND t.reservation_id=a.id AND t.amount_minor=rr.credit_minor AND t.recorded_at=rr.settled_at
           AND EXISTS (
             SELECT 1 FROM journals j JOIN postings d ON d.journal_id=j.id JOIN postings c ON c.journal_id=j.id
             WHERE j.id=t.journal_id AND j.economic_event_key='credit-return:'||rr.id AND j.kind='credit_tender_return'
               AND j.seller_order_id=m.seller_order_id AND j.currency=rr.currency AND j.provider_ref IS NULL
               AND j.posted_at=t.recorded_at AND j.posting_count=2 AND d.currency=j.currency AND c.currency=j.currency
               AND d.account='liability:refund_obligation' AND d.amount_minor=t.amount_minor AND d.owner_id IS NULL
               AND c.account='liability:customer_credit' AND c.amount_minor=-t.amount_minor AND c.owner_id=a.customer_id)
       END`,
    [remedyId, row.orderId, row.lineIds]);
  if (!result) throw err.conflict('case_remedy_unverified');
  return result;
}

// Under the seller-order lock, pending case decisions also count against each other. The existing
// platform approval path cannot dispatch a maker debit. This module never reserves or sends cash.
async function debitTerms(tx: Tx, order: OrderRow, row: CaseRow, amountMinor: number,
  proposal?: { actorId: string; now: Date }) {
  if (order.status !== 'completed' || order.currency !== 'USD') throw err.conflict('case_debit_unavailable');
  const capture = await lockRemedyCapture(tx, order);
  const { rows: other } = await tx.query<CaseRow>(
    `${caseSelect} WHERE c.seller_order_id = $1 AND c.id <> $2`, [row.orderId, row.caseId]);
  let pendingMinor = 0;
  let relatedMinor = 0;
  for (const { lineIds, state: { decision } } of other) {
    if (decision?.outcome !== 'maker_debit' || decision.reversed) continue;
    if (lineIds.some(line => row.lineIds.includes(line))) throw err.conflict('case_remedy_already_pending');
    relatedMinor += decision.amountMinor;
    if (!decision.owedRemedyId) pendingMinor += decision.amountMinor;
  }
  // At dispatch the verified case obligation already consumes its own
  // line and cash. Reconstruct the signed context without that one claim.
  const own = row.state.decision?.owedRemedyId;
  const { rows: [{ lineTotal }] } = await tx.query<{ lineTotal: number }>(
    `SELECT coalesce(sum(i.net_minor + i.service_fee_minor),0) AS "lineTotal" FROM item_snapshots i
     WHERE i.seller_order_id = $1 AND i.id = ANY($2::uuid[])
       AND NOT EXISTS (SELECT 1 FROM owed_remedies m WHERE m.line_id = i.id AND m.id IS DISTINCT FROM $3::uuid)`,
    [order.id, row.lineIds, own]);
  const cash = await remainingCash(tx, order, capture, 'all') + (own ? amountMinor : 0);
  if (amountMinor > Math.min(lineTotal, cash - pendingMinor)) throw err.conflict('exceeds_refundable');
  const aggregateMinor = await relatedRemediesMinor(tx, order.id) + relatedMinor + amountMinor;
  const roles = manualRefundApprovalSlots(aggregateMinor);
  // A proposal itself can advance a linked approval revision. Sign those
  // resulting versions under the same order lock. Rechecks never refresh them.
  if (proposal) await refreshApprovalsAtAggregate(tx, order, aggregateMinor, proposal.actorId, proposal.now);
  const { rows: linked } = await tx.query(
    `SELECT a.id, a.action, v.revision, v.terms_hash FROM approval_requests a
     JOIN approval_terms_revisions v ON v.request_id=a.id AND v.revision=a.current_revision
     WHERE a.subject_id=$1 AND a.status<>'rejected'
     UNION ALL SELECT id,kind,NULL,NULL FROM owed_remedies WHERE seller_order_id=$1 AND id IS DISTINCT FROM $2::uuid
     ORDER BY id`, [order.id, own]);
  if (linked.some(r => r.action === 'manual_refund')) throw err.conflict('case_refund_overlap');
  const termsHash = digest({
    aggregateMinor, roles, linked, amountMinor, capture, currency: order.currency, maker: order.makerId,
    customer: order.customerId, market: order.marketId, order: order.id, case: row.caseId, policy: row.policyVersion,
    lines: row.lineIds, lineTotal, net: order.netProductMinor, rate: order.commissionBps, commission: order.commissionMinor,
    siblings: other.filter(r => r.state.decision?.outcome === 'maker_debit' && !r.state.decision.reversed)
      .map(r => [r.caseId, r.state.decision!.termsHash]).sort(),
  });
  return { aggregateMinor, roles, termsHash, capture };
}

export async function revalidateDebit(tx: Tx, order: OrderRow, row: CaseRow, decision: Decision, clock: () => Date) {
  const terms = await debitTerms(tx, order, row, decision.amountMinor);
  if (terms.aggregateMinor !== decision.aggregateMinor || (decision.termsHash && decision.termsHash !== terms.termsHash)
    || decision.signers.some((s, i) => !terms.roles[i]?.includes(s.role))) throw err.conflict('case_terms_changed');
  await requireSigners(tx, order, decisionAuthorities(decision), clock);
  return terms;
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
    await assertOriginalPrices(tx, order.id);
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
    await assertOriginalPrices(tx, order.id);
    const { roles, aggregateMinor, termsHash } = await debitTerms(tx, order, row, action.amountMinor,
      { actorId: actor.personId, now: clock() });
    access.grant = selectSigningGrant(actor, roles[0], order.marketId);
    access.role = access.grant.role;
    decision.amountMinor = action.amountMinor;
    decision.aggregateMinor = aggregateMinor;
    decision.termsHash = termsHash;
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
