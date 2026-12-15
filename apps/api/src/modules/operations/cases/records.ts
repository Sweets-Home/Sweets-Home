import { addMs, isOpen, type StaffRole } from '@sah/domain';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import type { Actor, Grant } from '../../identity/actor';
import type { OrderRow } from '../../orders/repo';
import { selectSigningGrant } from '../approval-signatures';
import { hour, isNamedFounder, type Action, type CaseHeader, type CaseRole, type CaseRow, type Intake, type State } from './model';

export const caseSelect = `SELECT c.id AS "caseId", c.seller_order_id AS "orderId", c.issue, c.line_ids AS "lineIds",
  c.policy_version AS "policyVersion", c.opened_at AS "openedAt", c.handoff_at AS "handoffAt",
  c.intake_due_at AS "intakeDue", c.maker_due_at AS "makerDue", c.support_due_at AS "supportDue", e.version, e.state
  FROM support_cases c JOIN LATERAL (SELECT version, state FROM support_case_events WHERE case_id = c.id
    ORDER BY version DESC LIMIT 1) e ON true`;

export async function caseById(tx: Tx, id: string) {
  const { rows: [row] } = await tx.query<CaseRow>(`${caseSelect} WHERE c.id = $1`, [id]);
  if (!row) throw err.notFound('case_not_found');
  return row;
}

export async function makerOf(tx: Tx, order: OrderRow, lock = false) {
  const { rows: [maker] } = await tx.query<{ personId: string }>(
    `SELECT person_id AS "personId" FROM makers WHERE id = $1 AND market_id = $2 ${lock ? 'FOR SHARE' : ''}`,
    [order.makerId, order.marketId]);
  if (!maker) throw err.notFound('case_not_found');
  return maker.personId;
}

export const supportRoles: StaffRole[] = ['SUP', 'LEAD', 'OWN'];
export function viewRoles(issue: Intake['issue']): StaffRole[] {
  return issue === 'safety' ? ['COMP', 'OWN'] : [...supportRoles, 'FIN'];
}

export function party(order: OrderRow, maker: string, actorId: string) {
  if (order.customerId === actorId) return 'customer';
  if (maker === actorId) {
    if (!order.responseDeadlineAt || order.status === 'held') throw err.notFound('case_not_found');
    return 'maker';
  }
}

// The active Finance contract covers proposal review and release only.
export function financeStatuses(executionEnabled: boolean) {
  return executionEnabled ? ['awaiting_finance', 'awaiting_maker', 'awaiting_execution'] : ['awaiting_finance', 'awaiting_maker'];
}

export function viewer(order: OrderRow, maker: string, actor: Actor, row: CaseRow, executionEnabled = false): CaseRole {
  const side = party(order, maker, actor.personId);
  if (side) return side;
  for (const role of viewRoles(row.issue)) {
    if (role === 'FIN' && !financeStatuses(executionEnabled).includes(row.state.status)) continue;
    if (actor.grants.some(g => g.role === role && (!g.marketId || g.marketId === order.marketId))) return role;
  }
  throw err.notFound('case_not_found');
}

export interface Access { role: CaseRole; grant?: Grant }

export function founderGrant(actor: Actor) {
  if (isNamedFounder(actor.personId)) return actor.grants.find(g => g.role === 'OWN' && g.marketId === null);
}

export function access(order: OrderRow, maker: string, actor: Actor, issue: Intake['issue'], type: Action['type'] | 'open'): Access {
  const side = party(order, maker, actor.personId);
  if (side) {
    if (type === 'statement' || type === 'appeal' || (type === 'open' && (side === 'customer' || issue === 'safety'))
      || (side === 'maker' && (type === 'object' || type === 'accept'))) return { role: side };
    throw err.forbidden('case_role_required');
  }
  if (!actor.grants.length) throw err.notFound('case_not_found');
  if (type === 'object' || type === 'accept' || type === 'appeal') throw err.forbidden('case_party_required');
  let roles: StaffRole[] = supportRoles;
  if (type === 'open') {
    if (issue !== 'safety') throw err.forbidden('case_party_required');
    roles = ['COMP', ...supportRoles];
  } else if (type === 'review') {
    const grant = founderGrant(actor);
    if (!grant) throw err.forbidden('case_founder_required');
    return { role: grant.role, grant };
  } else if (type === 'finance_review' || type === 'release' || type === 'execute') roles = ['FIN'];
  else if (type === 'withdraw') roles = ['LEAD', 'OWN'];
  else if (type === 'assess_safety' || issue === 'safety') roles = ['COMP'];
  const grant = selectSigningGrant(actor, roles, order.marketId);
  return { role: grant.role, grant };
}

export async function openCase(tx: Tx, order: OrderRow, body: Intake, now: Date): Promise<CaseRow> {
  const lines = await tx.query('SELECT id FROM item_snapshots WHERE seller_order_id = $1 AND id = ANY($2::uuid[])',
    [order.id, body.lineIds]);
  if (lines.rowCount !== body.lineIds.length) throw err.invalid('invalid_case_lines');
  const { rows: [handoff] } = await tx.query<{ at: Date }>(
    'SELECT completed_at AS at FROM handoffs WHERE seller_order_id = $1', [order.id]);
  const safety = body.issue === 'safety';
  if (!safety && (!handoff || order.status !== 'completed' || handoff.at > now)) throw err.conflict('handoff_required');
  const hours = { missing_item: 2, opening: 12, safety: 72, visible_defect: 24, taste: null }[body.issue];
  const intakeDue = handoff && hours ? addMs(handoff.at, hours * hour) : null;
  const supportDue = addMs(now, 24 * hour);
  const makerDue = safety ? null : addMs(now, (body.timeSensitive ? 1 : 12) * hour);
  const policyVersion = 'support-v1';
  const { rows: [{ id }] } = await tx.query<{ id: string }>(
    `INSERT INTO support_cases (seller_order_id, issue, line_ids, policy_version, opened_at, handoff_at,
      intake_due_at, maker_due_at, support_due_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [order.id, body.issue, body.lineIds, policyVersion, now, handoff?.at, intakeDue, makerDue, supportDue]);
  return { caseId: id, orderId: order.id, issue: body.issue, lineIds: body.lineIds, policyVersion, openedAt: now,
    handoffAt: handoff?.at ?? null, intakeDue, makerDue, supportDue, version: 1, state: { status: safety ? 'escalated' : 'open' } };
}

export function receipt(row: CaseHeader & { version: number; state: State }) {
  return { caseId: row.caseId, version: row.version, status: row.state.status,
    late: !!row.intakeDue && !isOpen(row.openedAt, row.intakeDue) };
}

export async function appendEvent(tx: Tx, row: CaseRow, order: OrderRow, actor: Actor, authorization: Access,
  type: Action['type'] | 'open', details: object, now: Date) {
  await tx.query(
    `INSERT INTO support_case_events (case_id,version,actor_id,role,grant_id,action,at,details,state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [row.caseId, row.version, actor.personId, authorization.role, authorization.grant?.id, type, now, details, row.state]);
  await recordAudit(tx, { actorId: actor.personId, action: `case.${type}`, subjectType: 'seller_order',
    subjectId: row.orderId, marketId: order.marketId, after: receipt(row), at: now });
}
