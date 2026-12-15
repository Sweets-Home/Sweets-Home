import { goodwillApprovalSlots, manualRefundApprovalSlots, type StaffRole } from '@sah/domain';
import { isDeepStrictEqual } from 'node:util';
import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { recordAudit } from '../../platform/audit';
import { digest } from '../../platform/idempotency';
import { caseContext } from './credit/cases';
import { safeMinor } from '../ledger/journals';
import type { OrderRow } from '../orders/repo';

export type RemedyAction = 'manual_refund' | 'goodwill_credit';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected';

interface MaterialTerms {
  action: RemedyAction;
  orderId: string;
  amountMinor: number;
  reason: string;
  aggregateMinor: number;
  currency: string;
  payeeId: string;
  funding: 'platform';
}

export interface ApprovalRequest {
  id: string;
  orderId: string;
  marketId: string;
  action: RemedyAction;
  amountMinor: number;
  reason: string;
  status: ApprovalStatus;
  executedAt: Date | null;
  revision: number;
  termsHash: string;
  aggregateMinor: number;
  requiredSlots: StaffRole[][];
  terms: MaterialTerms;
}

const approvalSelect = `SELECT r.id, r.subject_id AS "orderId", r.market_id AS "marketId", r.action,
  r.amount_minor AS "amountMinor", r.reason, r.status, r.executed_at AS "executedAt", v.revision,
  v.terms_hash AS "termsHash", v.aggregate_minor AS "aggregateMinor", v.required_slots AS "requiredSlots", v.terms
  FROM approval_requests r JOIN approval_terms_revisions v ON v.request_id = r.id AND v.revision = r.current_revision`;

export async function approvalById(tx: Tx, requestId: string) {
  return (await tx.query<ApprovalRequest>(`${approvalSelect} WHERE r.id = $1 FOR UPDATE OF r`, [requestId])).rows[0];
}

/** Base shared with CASE. Each whole or partial owed award is one row.
 * CASE adds sibling decisions and the current proposal itself. */
export async function relatedRemediesMinor(db: Queryable, orderId: string): Promise<number> {
  const { rows: [{ total }] } = await db.query<{ total: string }>(
    `SELECT (COALESCE((SELECT sum(amount_minor) FROM owed_remedies WHERE seller_order_id = $1), 0)
      + COALESCE((SELECT sum(amount_minor) FROM approval_requests WHERE subject_id = $1 AND status IN ('pending', 'approved')), 0))::text AS total`,
    [orderId],
  );
  // Once executed, the same missing line appears in both owed_remedies and
  // caseContext. Deduct that overlap only while the finding is active. A
  // later reversal cannot remove a reserved or paid customer obligation.
  const { rows: [{ overlap }] } = await db.query<{ overlap: string }>(
    `SELECT coalesce(sum((e.state->'decision'->>'amountMinor')::bigint),0)::text AS overlap
     FROM support_cases c JOIN support_case_executions x ON x.case_id=c.id
     JOIN LATERAL (SELECT state FROM support_case_events WHERE case_id=c.id ORDER BY version DESC LIMIT 1) e ON true
     WHERE c.seller_order_id=$1 AND NOT coalesce((e.state->'decision'->>'reversed')::boolean,false)`, [orderId]);
  return safeMinor(BigInt(total) - BigInt(overlap));
}

// Automation already has a case snapshot for the active-issue check.
export const nonCaseRemediesMinor = relatedRemediesMinor;

async function withCaseDebits(db: Queryable, orderId: string, base: number) {
  const { debitMinor } = await caseContext(db, orderId);
  return safeMinor(BigInt(base) + BigInt(debitMinor));
}

/** F7 proposal, decision and execution authority includes current case debits. */
export async function allRelatedRemediesMinor(db: Queryable, orderId: string) {
  return withCaseDebits(db, orderId, await relatedRemediesMinor(db, orderId));
}

export function approvalTerms(order: OrderRow, request: Pick<ApprovalRequest, 'action' | 'amountMinor' | 'reason'>, aggregateMinor: number, revision: number) {
  const terms: MaterialTerms = {
    action: request.action, orderId: order.id, amountMinor: request.amountMinor, reason: request.reason,
    aggregateMinor, currency: order.currency, payeeId: order.customerId, funding: 'platform',
  };
  const requiredSlots = (request.action === 'manual_refund' ? manualRefundApprovalSlots : goodwillApprovalSlots)(aggregateMinor);
  const tier = aggregateMinor > 25000 ? 4 : aggregateMinor > 7500 ? 3 : aggregateMinor > 1500 ? 2 : 1;
  return { revision, terms, termsHash: digest({ revision, ...terms }), aggregateMinor, requiredSlots, tier };
}

export async function insertTerms(tx: Tx, requestId: string, terms: ReturnType<typeof approvalTerms>, now: Date) {
  // Platform refunds have no line scope. The order lock serializes this
  // check with case execution. Goodwill is separately funded and unaffected.
  if (terms.revision === 1 && terms.terms.action === 'manual_refund' && (await tx.query(
    `SELECT 1 FROM support_cases c
     JOIN LATERAL (SELECT state FROM support_case_events WHERE case_id=c.id ORDER BY version DESC LIMIT 1) e ON true
     WHERE c.seller_order_id=$1 AND e.state->'decision'->>'outcome'='maker_debit'
       AND (e.state->'decision' ? 'owedRemedyId' OR NOT coalesce((e.state->'decision'->>'reversed')::boolean,false))`,
    [terms.terms.orderId])).rowCount) throw err.conflict('case_refund_overlap');
  await tx.query(
    `INSERT INTO approval_terms_revisions (request_id, revision, terms_hash, aggregate_minor, tier, required_slots, terms, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [requestId, terms.revision, terms.termsHash, terms.aggregateMinor, terms.tier,
      JSON.stringify(terms.requiredSlots), JSON.stringify(terms.terms), now],
  );
}

/** The caller holds the order and request locks. Term changes reopen an approved but unexecuted request. */
export async function refreshApprovalTerms(
  tx: Tx, order: OrderRow, request: ApprovalRequest, aggregateMinor: number, actorId: string | null, now: Date,
): Promise<ApprovalRequest> {
  const current = approvalTerms(order, request, aggregateMinor, request.revision);
  // Stored hashes cover the economic terms only. A policy change also requires fresh signatures.
  if (request.termsHash === current.termsHash && isDeepStrictEqual(request.requiredSlots, current.requiredSlots)) return request;
  return advanceApprovalRevision(tx, order, request, aggregateMinor, actorId, now, 'material_terms_changed');
}

export async function advanceApprovalRevision(
  tx: Tx, order: OrderRow, request: ApprovalRequest, aggregateMinor: number, actorId: string | null, now: Date,
  reason: 'material_terms_changed' | 'signing_grant_invalidated',
): Promise<ApprovalRequest> {
  const next = approvalTerms(order, request, aggregateMinor, request.revision + 1);
  await insertTerms(tx, request.id, next, now);
  await tx.query("UPDATE approval_requests SET current_revision = $2, status = 'pending', decided_at = NULL WHERE id = $1",
    [request.id, next.revision]);
  await recordAudit(tx, {
    actorId, action: 'approval.terms_revised', subjectType: 'seller_order', subjectId: order.id, marketId: order.marketId,
    after: { requestId: request.id, revision: next.revision, aggregateMinor }, reason, at: now,
  });
  return { ...request, revision: next.revision, termsHash: next.termsHash, aggregateMinor,
    requiredSlots: next.requiredSlots, terms: next.terms, status: 'pending' };
}

/** The owed-remedy path supplies the base from relatedRemediesMinor. */
export async function refreshRelatedApprovals(tx: Tx, order: OrderRow, baseMinor: number, actorId: string | null, now: Date) {
  const aggregateMinor = await withCaseDebits(tx, order.id, baseMinor);
  await refreshApprovalsAtAggregate(tx, order, aggregateMinor, actorId, now);
}

/** F7 callers pass an aggregate that already includes active case debits. */
export async function refreshApprovalsAtAggregate(tx: Tx, order: OrderRow, aggregateMinor: number, actorId: string | null, now: Date) {
  const { rows } = await tx.query<ApprovalRequest>(
    `${approvalSelect} WHERE r.subject_id = $1 AND r.executed_at IS NULL AND r.status IN ('pending', 'approved')
     ORDER BY r.id FOR UPDATE OF r`, [order.id],
  );
  for (const request of rows) await refreshApprovalTerms(tx, order, request, aggregateMinor, actorId, now);
}
