import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { created, ok } from '../../../http/command';
import type { Clock } from '../../../platform/clock';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import { notify } from '../../../platform/notifications';
import { SANDBOX_IDS } from '../../../sandbox/seed';
import { uuid } from '../../orders/validation';
import { recordPayoutCycle, recordPayoutSignal, recordSubscriptionCycle, type PayoutScope } from '../payouts';
import { lockPayoutScope, scopeArgs } from '../payouts/inputs';

const instant = z.iso.datetime({ offset: true, precision: 3 }).transform(value => new Date(value));
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const reason = z.string().trim().min(3).max(500).refine(value => !value.includes('\0'));
export const cycle = z.strictObject({
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/),
  effectiveAt: instant, anchor: z.iso.date(), plan: z.enum(['basic', 'premium']),
  cadence: z.enum(['weekly', 'fortnightly']), cutoffDaysBefore: z.int().min(0).max(13),
  cutoffTime: time, runTime: time, minimumMinor: z.int().positive(),
});
export const safeguard = z.strictObject({
  payableId: uuid, risk: z.literal('imminent_financial_risk'), evidenceRef: uuid, reason, reviewAt: instant,
});
export const release = z.strictObject({ reason });

type Target = PayoutScope & { makerPersonId: string };
export type Key = Pick<Target, 'marketId' | 'makerId'>;
export type Authority = { actorId: string; grantId: string; now: Date };

export async function target(tx: Tx, key: Key) {
  const { rows: [row] } = await tx.query<{ currency: string; makerPersonId: string }>(
    `SELECT m.currency, k.person_id AS "makerPersonId" FROM makers k JOIN markets m ON m.id=k.market_id
     WHERE k.id=$1 AND m.id=$2`, [key.makerId, key.marketId]);
  if (!row) throw err.notFound('maker_not_found');
  return { ...key, ...row };
}

export async function lockTarget(tx: Tx, key: Key) {
  const initial = await target(tx, key);
  const market = await lockPayoutScope(tx, initial);
  const scope = await target(tx, key);
  return { scope, market };
}

interface Hold {
  holdId: string; payableId: string; raisedBy: string; risk: string; evidenceRef: string;
  reason: string; reviewAt: Date; createdAt: Date; releasedAt: Date | null;
}

export async function safeguards(tx: Tx, scope: PayoutScope, id?: string) {
  return (await tx.query<Hold>(
    `SELECT h.id AS "holdId", h.payable_id AS "payableId", h.actor_id AS "raisedBy", h.risk,
       h.evidence_ref AS "evidenceRef", h.reason, h.review_at AS "reviewAt", h.at AS "createdAt",
       r.at AS "releasedAt", r.actor_id AS "reviewedBy", r.reason AS "reviewReason"
     FROM finance_desk_actions h LEFT JOIN finance_desk_actions r ON r.hold_id=h.id
     WHERE h.maker_id=$1 AND h.market_id=$2 AND h.currency=$3 AND h.kind='hold'
       AND ($4::uuid IS NULL OR h.id=$4) ORDER BY h.at, h.id`, [...scopeArgs(scope), id ?? null])).rows;
}

export async function review(tx: Tx, scope: Target, holdId: string, personId: string) {
  const [hold] = await safeguards(tx, scope, holdId);
  if (!hold) throw err.notFound('safeguard_not_found');
  const ownOrder = await tx.query(
    'SELECT 1 FROM payables p JOIN seller_orders o ON o.id=p.seller_order_id WHERE p.id=$1 AND o.customer_id=$2',
    [hold.payableId, personId]);
  if (hold.raisedBy === personId || scope.makerPersonId === personId || ownOrder.rowCount) {
    throw err.forbidden('independent_review_required');
  }
  return hold;
}

export async function setCycle(tx: Tx, scope: Target, body: z.infer<typeof cycle>, auth: Authority, clock: Clock) {
  const { actorId, grantId, now } = auth;
  if (body.effectiveAt < now) throw err.invalid('payout_backdated_cycle');
  if ((await tx.query(
    'SELECT 1 FROM payout_cycles WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND version=$4',
    [...scopeArgs(scope), body.version])).rowCount) throw err.conflict('payout_cycle_conflict');
  try {
    // lockTarget already holds the maker's payout lock. Inspect history under that
    // lock so an expired agreement still requires the subscription-aware calendar.
    // Preserve explicit sandbox calendars for makers who have never enrolled.
    const history = await tx.query(
      'SELECT 1 FROM subscription_agreements WHERE maker_id=$1 LIMIT 1', [scope.makerId]);
    if (history.rowCount) await recordSubscriptionCycle(tx, scope, body, clock);
    else await recordPayoutCycle(tx, scope, body);
  } catch (error) {
    if (error instanceof RangeError) throw err.invalid('payout_invalid_cycle');
    throw error;
  }
  const actionId = randomUUID();
  await tx.query(
    `INSERT INTO finance_desk_actions (id,kind,maker_id,market_id,currency,actor_id,grant_id,at,version)
     VALUES ($1,'cycle',$2,$3,$4,$5,$6,$7,$8)`, [actionId, ...scopeArgs(scope), actorId, grantId, now, body.version]);
  await recordAudit(tx, { actorId, subjectType: 'maker', subjectId: scope.makerId,
    marketId: scope.marketId, action: 'payout.cycle', after: { actionId, grantId, ...body }, at: now });
  return created({ actionId, version: body.version });
}

// The scheduler lock precedes the order, payable and execution. A separate statement
// sees any send marker or paid import committed while those locks were pending.
async function lockUnsent(tx: Tx, scope: Target, payableId: string, actorId: string, kind: 'hold' | 'release') {
  const { rows: [order] } = await tx.query<{ customerId: string }>(
    `SELECT o.customer_id AS "customerId" FROM seller_orders o JOIN payables p ON p.seller_order_id=o.id
     WHERE o.maker_id=$1 AND o.market_id=$2 AND o.currency=$3 AND p.id=$4 AND p.maker_id=$1 AND p.currency=$3
     FOR UPDATE OF o`, [...scopeArgs(scope), payableId]);
  if (!order) throw err.notFound('payable_not_found');
  if (order.customerId === actorId) throw err.forbidden('independent_review_required');
  const { rows: [payable] } = await tx.query<{ status: string; amount: number }>(
    'SELECT status, amount_minor AS amount FROM payables WHERE id=$1 FOR UPDATE', [payableId]);
  // Cancellation ends the payable, but an existing hold still needs a recorded review.
  if ((kind === 'hold' && payable.status === 'reversed') || !payable.amount) throw err.conflict('payable_inactive');
  await tx.query(
    `SELECT e.allocation_id FROM payout_items i JOIN payout_executions e ON i.batch_id=e.allocation_id
     WHERE i.payable_id=$1 FOR UPDATE OF e`, [payableId]);
  if ((await tx.query(
    `SELECT 1 FROM payout_items i JOIN payout_execution_events e ON e.allocation_id=i.batch_id
       WHERE i.payable_id=$1 AND e.event->>'kind' IN ('sent','paid')
     UNION ALL SELECT 1 FROM journals WHERE economic_event_key='payout-paid:' || $1::uuid::text
     UNION ALL SELECT 1 FROM payout_recovery_events WHERE event->>'kind'='paid' AND event->>'payableId'=$1::uuid::text`,
    [payableId])).rowCount) throw err.conflict('payout_already_sent');
  return order.customerId;
}

export async function changeHold(
  tx: Tx, scope: Target, body: z.infer<typeof safeguard> | (z.infer<typeof release> & { holdId: string }),
  actorId: string, authorize: () => Promise<Authority>,
) {
  const hold = 'holdId' in body ? await review(tx, scope, body.holdId, actorId) : null;
  if (hold?.releasedAt) throw err.conflict('payout_hold_not_active');
  const risk = 'risk' in body ? body : null;
  const payableId = risk?.payableId ?? hold!.payableId;
  const kind = risk ? 'hold' : 'release';
  const buyerId = await lockUnsent(tx, scope, payableId, actorId, kind);
  if (risk && (await tx.query(
    `SELECT 1 FROM finance_desk_actions WHERE payable_id=$1 AND evidence_ref=$2`,
    [payableId, risk.evidenceRef])).rowCount) throw err.conflict('duplicate_payout_evidence');
  const { grantId, now } = await authorize();
  if (risk && risk.reviewAt <= now) throw err.invalid('payout_review_time_required');
  const id = randomUUID();
  const reference = 'desk:' + id;
  await recordPayoutSignal(tx, scope, risk
    ? { kind: 'hold', reference, payableId, reason: 'financial_hold', reviewAt: risk.reviewAt, observedAt: now }
    : { kind: 'release', reference, holdRef: 'desk:' + hold!.holdId, reason: 'independent_review', observedAt: now });
  await tx.query(
    `INSERT INTO finance_desk_actions (id,kind,maker_id,market_id,currency,actor_id,grant_id,at,
       payable_id,signal_ref,hold_id,risk,evidence_ref,reason,review_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [id, kind, ...scopeArgs(scope), actorId, grantId, now, payableId, reference, hold?.holdId ?? null,
      risk?.risk ?? null, risk?.evidenceRef ?? null, body.reason, risk?.reviewAt ?? null]);
  const holdId = hold?.holdId ?? id;
  const action = 'payout.' + kind;
  await recordAudit(tx, { actorId, subjectType: 'payable', subjectId: payableId, marketId: scope.marketId,
    action, at: now, after: { grantId, actionId: id, holdId } });
  await notify(tx, { recipientId: scope.makerPersonId, eventKey: action + ':' + digest(id),
    kind: action, payload: { payableId }, now });
  if (risk) {
    const { founderA, founderB } = SANDBOX_IDS.people;
    const { rows } = await tx.query<{ id: string }>(
      `SELECT DISTINCT person_id AS id FROM role_grants WHERE person_id=ANY($1::uuid[])
         AND role='OWN' AND market_id IS NULL AND granted_at<=$2 AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at>$2)`, [[founderA, founderB], now]);
    for (const { id: recipientId } of rows) {
      if (![actorId, scope.makerPersonId, buyerId].includes(recipientId)) {
        await notify(tx, { recipientId, eventKey: action + ':' + id, kind: 'payout.review',
          payload: { makerId: scope.makerId, marketId: scope.marketId, holdId }, now });
      }
    }
  }
  return (risk ? created : ok)({ actionId: id, holdId });
}
