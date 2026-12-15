import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { enqueueJob } from '../../../platform/jobs';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority } from '../../identity/actor';
import { ACCOUNTS, postJournal, safeMinor } from '../../ledger/journals';
import { lockOrder, makerPersonId } from '../../orders/repo';
import { uuid } from '../../orders/validation';
import { selectSigningGrant } from '../approval-signatures';
import { marketFields, marketScope, requireMarket, requireSandbox } from './scope';

export { automationEligibility, reviewAutomation, type Rule } from './automation';

const base = { ...marketFields, id: uuid, orderId: uuid };
const commandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('reserve'), amountMinor: z.int().positive().max(2147483647),
    tender: z.literal('mixed').optional() }),
  z.strictObject({ ...base, kind: z.enum(['apply', 'release', 'refund']), reservationId: uuid }),
]);
export type CreditCommand = z.infer<typeof commandSchema>;

interface Movement {
  id: string;
  kind: CreditCommand['kind'];
  reservationId: string | null;
  actorId: string;
  financeGrantId: string | null;
  amountMinor: number;
  cashDueMinor: number;
  journalId: string | null;
}

// Only completed, platform-funded F7 awards count. Authorizations and cash
// refunds are not spendable. One statement supplies a consistent balance.
async function totals(tx: Tx, customerId: string, marketId: string) {
  const { rows: [row] } = await tx.query<{ issued: string; held: string; spent: string }>(
    `SELECT (SELECT COALESCE(sum(c.amount_minor),0)::text FROM customer_credits c
        JOIN approval_requests a ON a.id=c.source_request_id AND a.action='goodwill_credit'
          AND a.status='approved' AND a.executed_at IS NOT NULL AND a.amount_minor=c.amount_minor
          AND a.market_id=c.market_id AND a.subject_id=c.seller_order_id AND a.currency=c.currency
        JOIN journals j ON j.economic_event_key='goodwill:' || a.id::text AND j.kind='goodwill_credit'
          AND j.seller_order_id=c.seller_order_id AND j.currency=c.currency
        WHERE c.customer_id=$1 AND c.market_id=$2 AND c.currency='USD'
          AND EXISTS (SELECT 1 FROM postings p WHERE p.journal_id=j.id AND p.owner_id=c.customer_id
            AND p.account=$3 AND p.amount_minor=-c.amount_minor)) AS issued,
      (COALESCE(sum(CASE kind WHEN 'reserve' THEN amount_minor WHEN 'release' THEN -amount_minor
        WHEN 'apply' THEN -amount_minor ELSE 0 END),0) - COALESCE(sum(returns.released),0))::text AS held,
      (COALESCE(sum(CASE kind WHEN 'apply' THEN amount_minor WHEN 'refund' THEN -amount_minor ELSE 0 END),0)
        - COALESCE(sum(returns.restored),0))::text AS spent
     FROM credit_movements c LEFT JOIN LATERAL (
       SELECT sum(t.amount_minor) FILTER (WHERE t.kind='release') AS released,
              sum(t.amount_minor) FILTER (WHERE t.kind<>'release') AS restored
       FROM credit_tender_returns t WHERE t.reservation_id=c.id
     ) returns ON true WHERE customer_id=$1 AND market_id=$2 AND currency='USD'`,
    [customerId, marketId, ACCOUNTS.customerCredit]);
  const issuedMinor = safeMinor(row.issued);
  const heldMinor = safeMinor(row.held);
  const spentMinor = safeMinor(row.spent);
  const availableMinor = issuedMinor - heldMinor - spentMinor;
  if (Math.min(availableMinor, heldMinor, spentMinor) < 0) throw err.conflict('credit_balance_inconsistent');
  return { currency: 'USD', issuedMinor, heldMinor, spentMinor, availableMinor };
}

/** personId always comes from the authenticated principal. No beneficiary override. */
export async function creditBalance(tx: Tx, deps: AppDeps, personId: string, input: z.infer<typeof marketScope>) {
  requireSandbox(deps);
  const { marketId } = marketScope.parse(input);
  await requireMarket(tx, marketId);
  return totals(tx, uuid.parse(personId), marketId);
}

const columns = `id,kind,reservation_id AS "reservationId",actor_id AS "actorId",
  finance_grant_id AS "financeGrantId",amount_minor AS "amountMinor",cash_due_minor AS "cashDueMinor",
  journal_id AS "journalId"`;

/** Internal checkout integration. Execute in withTx and roll back every
 * rejection. Only the buyer reserves/releases. A separate market FIN records
 * application or restores legacy holds on verified pre-charge cancellation.
 * Explicit mixed purchases unwind through order closure and refund settlement.
 */
export async function moveCredit(tx: Tx, deps: AppDeps, personId: string, input: CreditCommand): Promise<Movement> {
  requireSandbox(deps);
  const cmd = commandSchema.parse(input);
  const actorId = uuid.parse(personId);
  const order = await lockOrder(tx, cmd.orderId);
  if (order.marketId !== cmd.marketId || order.currency !== cmd.currency) throw err.notFound('credit_order_not_found');
  const buyer = order.customerId;
  const finance = cmd.kind === 'apply' || cmd.kind === 'refund';
  if (finance ? actorId === buyer || actorId === await makerPersonId(tx, order.makerId) : actorId !== buyer) {
    throw err.notFound('credit_order_not_found');
  }
  await requireMarket(tx, order.marketId, cmd.kind === 'reserve' || cmd.kind === 'apply');
  // Different orders belonging to this customer compete for the same wallet.
  // Read movements and totals in separate statements after this wait.
  await tx.query('SELECT 1 FROM persons WHERE id=$1 FOR NO KEY UPDATE', [buyer]);
  const clock = () => deps.clock.now();
  const { actor, now } = await lockActorAuthority(tx, actorId, clock);
  const grant = finance ? selectSigningGrant(actor, ['FIN'], order.marketId) : null;
  const { rows } = await tx.query<Movement & { mixedAccount: string | null; returned: boolean }>(
    `SELECT ${columns}, mixed_account AS "mixedAccount",
      EXISTS (SELECT 1 FROM credit_tender_returns t WHERE t.reservation_id=m.id) AS returned FROM credit_movements m
    WHERE seller_order_id=$1 AND customer_id=$2 AND market_id=$3 AND currency=$4`,
    [order.id, buyer, order.marketId, order.currency]);

  const account = cmd.kind === 'reserve' && cmd.tender === 'mixed' ? deps.payments.account : null;
  const prior = rows.find(m => m.id === cmd.id);
  if (prior) {
    const { mixedAccount, returned: _, ...receipt } = prior;
    if (prior.actorId !== actorId || prior.financeGrantId !== (grant?.id ?? null) || prior.kind !== cmd.kind
      || mixedAccount !== account
      || rows.some(m => m.id === prior.reservationId && m.mixedAccount && m.mixedAccount !== deps.payments.account)
      || (cmd.kind === 'reserve' ? cmd.amountMinor !== prior.amountMinor : cmd.reservationId !== prior.reservationId)) {
      throw err.conflict('credit_event_conflict');
    }
    if (grant?.expiresAt && clock() >= grant.expiresAt) throw err.forbidden('missing_grant');
    return receipt;
  }
  const active = rows.find(m => m.kind === 'reserve' && !m.returned
    && !rows.some(x => x.reservationId === m.id && (x.kind === 'release' || x.kind === 'refund')));
  const applied = rows.some(m => m.kind === 'apply' && m.reservationId === active?.id);
  const attempts = await tx.query('SELECT 1 FROM payment_attempts WHERE seller_order_id=$1 LIMIT 1', [order.id]);
  if (attempts.rowCount) throw err.conflict('credit_payment_started');
  let amountMinor: number;
  if (cmd.kind === 'reserve') {
    if (active || !['held','maker_pending'].includes(order.status) || order.paymentStatus !== 'none'
      || order.cancelRequestedAt || cmd.amountMinor > order.totalMinor
      || (cmd.tender && (!account || cmd.amountMinor === order.totalMinor))) throw err.conflict('credit_not_reservable');
    if (cmd.amountMinor > (await totals(tx, buyer, order.marketId)).availableMinor) throw err.conflict('insufficient_credit');
    amountMinor = cmd.amountMinor;
  } else {
    if (!active || active.id !== cmd.reservationId || applied !== (cmd.kind === 'refund')) {
      throw err.conflict('credit_reservation_unavailable');
    }
    if (active.mixedAccount && (active.mixedAccount !== deps.payments.account || cmd.kind === 'refund')) {
      throw err.conflict('credit_reservation_unavailable');
    }
    if (cmd.kind === 'apply' && (order.status !== 'accepted' || order.paymentStatus !== 'processing'
      || order.cancelRequestedAt || !order.paymentOperationId)) throw err.conflict('credit_application_not_ready');
    if (cmd.kind === 'refund' && order.status !== 'canceled') throw err.conflict('credit_refund_not_due');
    amountMinor = active.amountMinor;
  }

  let journalId: string | null = null;
  if (finance) {
    const signed = cmd.kind === 'apply' ? amountMinor : -amountMinor;
    const journal = await postJournal(tx, {
      economicEventKey: 'credit-' + cmd.kind + ':' + order.id, kind: 'credit_' + cmd.kind,
      sellerOrderId: order.id, currency: order.currency, now,
      postings: [
        { account: ACCOUNTS.customerCredit, ownerId: buyer, amountMinor: signed },
        { account: 'liability:platform_purchase_credit', ownerId: buyer, amountMinor: -signed },
      ],
    });
    if (!journal.created) throw err.conflict('credit_journal_conflict');
    journalId = journal.journalId;
  }
  // Acceptance may already have run its first worker. Resolve a mixed
  // election under the order lock, and designate exactly one dispatch job.
  const resume = active?.mixedAccount && order.status === 'accepted' && !order.cancelRequestedAt
    ? order.paymentOperationId : null;
  const { rows: [movement] } = await tx.query<Movement>(
    `INSERT INTO credit_movements (id,kind,reservation_id,customer_id,seller_order_id,market_id,currency,
       amount_minor,cash_due_minor,actor_id,finance_grant_id,journal_id,recorded_at,mixed_account,resume_operation_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING ${columns}`,
    [cmd.id, cmd.kind, cmd.kind === 'reserve' ? null : cmd.reservationId, buyer, order.id, order.marketId,
      order.currency, amountMinor, order.status === 'canceled' ? 0 : order.totalMinor - (cmd.kind === 'release' ? 0 : amountMinor),
      actorId, grant?.id, journalId, now, account, resume]);
  if (resume && !await enqueueJob(tx, { kind: 'payment.start', operationKey: `payment.start:${order.id}:1:${cmd.id}`,
    payload: { orderId: order.id, attemptNo: 1, predecessorId: null, operationId: resume, resolutionId: cmd.id },
    dueAt: now, now })) throw err.conflict('credit_resume_conflict');
  await recordAudit(tx, { actorId, action: 'credit.' + cmd.kind, subjectType: 'seller_order', subjectId: order.id,
    marketId: order.marketId, after: { id: movement.id, amountMinor, journalId }, at: now });
  if (grant?.expiresAt && clock() >= grant.expiresAt) throw err.forbidden('missing_grant');
  return movement;
}
