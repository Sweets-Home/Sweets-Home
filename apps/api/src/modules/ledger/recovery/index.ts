import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import { ACCOUNTS, postJournal, type PostingInput } from '../journals';
import { lockSale, verifyEvidence } from './evidence';
import { check, eventSchema, replay, scopeSchema, type Proof, type RecoveryEvent, type RecoveryScope } from './replay';

export type { RecoveryScope };
type Command = Exclude<RecoveryEvent, { kind: 'offset' }>;
export type { Command as RecoveryEvent };

const receivable = 'asset:maker_receivable';
const offsetClearing = 'liability:payout_offset';
const suspense = 'asset:disputed_funds';
const loss = 'expense:dispute_loss';

// An extra charge can carry its own dispute history. The original capture
// remains the only source of payable, receivable and collection events.
function checkCharge(sale: Awaited<ReturnType<typeof lockSale>>, command?: RecoveryEvent) {
  if (!sale.topup) return;
  const allowed = (e: RecoveryEvent) => e.kind === 'dispute' || e.kind === 'decision' || e.kind === 'balance';
  check((!command || allowed(command)) && sale.history.every(h => allowed(h.event)),
    'Extra charges only support dispute recovery');
}

async function post(tx: Tx, scope: RecoveryScope, e: RecoveryEvent, proof: Proof, now: Date,
  before: ReturnType<typeof replay>) {
  const journal = async (key: string, kind: string, providerRef: string, postings: PostingInput[]) => {
    const result = await postJournal(tx, { economicEventKey: key, kind, providerRef, now, postings,
      sellerOrderId: scope.sellerOrderId, currency: scope.currency });
    check(result.created, 'Recovery journal already exists without its event');
    return result.journalId;
  };
  const ownerId = scope.makerId;
  switch (e.kind) {
    case 'paid': {
      const offset = proof.settlement?.offsetMinor ?? 0;
      return journal('payout-paid:' + e.payableId, 'payout_paid', e.payoutRef, [
        { account: ACCOUNTS.makerPayable, ownerId, amountMinor: e.amountMinor },
        { account: offsetClearing, ownerId, amountMinor: -offset },
        { account: ACCOUNTS.processorClearing, amountMinor: offset - e.amountMinor },
      ]);
    }
    case 'receivable': {
      // F7 already reversed both platform revenues and debited the payable.
      // Reclassify that debit. Never post another refund or maker adjustment.
      const correction = proof.correction!;
      return journal('receivable:' + correction.reservationId, 'seller_receivable', correction.refundRef, [
        { account: receivable, ownerId, amountMinor: correction.principalMinor },
        { account: ACCOUNTS.makerPayable, ownerId, amountMinor: -correction.principalMinor },
      ]);
    }
    case 'collected': {
      const claim = before.pendingClaims.find(c => c.id === e.claimId)!;
      const method = claim.kind === 'offset' ? 'offset' : claim.method;
      const recovered = method === 'offset'
        ? { account: proof.settlement ? offsetClearing : ACCOUNTS.makerPayable, ownerId, amountMinor: e.amountMinor }
        : { account: ACCOUNTS.processorClearing, amountMinor: e.amountMinor };
      return journal('recovered:' + e.claimId, 'recovery_' + method, e.balanceRef, [
        recovered, { account: receivable, ownerId, amountMinor: -e.amountMinor },
      ]);
    }
    case 'balance': {
      // Book the entire processor movement, including any overlap. Do not
      // create a second seller debit or net a disputed fee into the refund.
      const d = before.disputes.find(d => d.disputeRef === e.disputeRef)!;
      const amount = e.type === 'debit' || e.type === 'fee' ? e.amountMinor : -e.amountMinor;
      const account = e.type === 'fee' || e.type === 'fee_credit' ? 'expense:dispute_fee'
        : d.outcome === 'lost' ? loss : suspense;
      return journal('dispute-balance:' + e.balanceRef, 'dispute_' + e.type, e.balanceRef, [
        { account, amountMinor: amount },
        { account: ACCOUNTS.processorClearing, amountMinor: -amount },
      ]);
    }
    case 'decision': {
      const d = before.disputes.find(d => d.disputeRef === e.disputeRef)!;
      const amount = (d.debitMinor - d.creditMinor) * (e.outcome === 'lost' ? 1 : -1);
      if (!amount || (e.outcome === 'won' && !d.outcome)) return null;
      return journal('dispute-decision:' + e.id, 'dispute_' + e.outcome, e.evidenceRef, [
        { account: loss, amountMinor: amount }, { account: suspense, amountMinor: -amount },
      ]);
    }
    default: return null;
  }
}

/** Internal fake-only Finance import, never an HTTP body or a provider send.
 * The caller authenticates the actor and verifies external references, including
 * recourse terms, paid bank reports and conclusive collection evidence. Run in
 * withTx and abort the whole transaction on any rejection. */
async function append(tx: Tx, input: RecoveryScope, command: RecoveryEvent, clock?: () => Date) {
  const scope = scopeSchema.parse(input);
  const event = eventSchema.parse(command);
  const sale = await lockSale(tx, scope, event.actor, clock);
  checkCharge(sale, event);
  const prior = sale.history.find(h => h.event.id === event.id);
  if (prior) {
    check(isDeepStrictEqual(prior.event, event), 'Event identity conflict');
    return { created: false, journalId: prior.journalId };
  }
  if ('authorizationRef' in event) {
    // Tier corrections can consume the same authority on a different sale. Match the tier
    // writer's lock, then take a fresh READ COMMITTED snapshot after any wait.
    const ref = event.authorizationRef.toLowerCase();
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['tier-recourse:' + ref]);
    const used = await tx.query(`SELECT 1 FROM audit_events
      WHERE action='tier.posted' AND subject_type='correction_line'
        AND lower(after->>'recourseRef')=$1 LIMIT 1`, [ref]);
    check(!used.rowCount, 'Authorization already used for a tier correction');
  }
  const proof = await verifyEvidence(tx, scope, sale, event);
  const before = replay(sale.history, sale.captureMinor, sale.refunds);
  replay([...sale.history, { event, proof }], sale.captureMinor, sale.refunds);
  const journalId = await post(tx, scope, event, proof, sale.now, before);
  await tx.query(
    `INSERT INTO payout_recovery_events
       (event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof,journal_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [event.id, scope.paymentAttemptId, scope.sellerOrderId, scope.currency, event.actor, sale.now, event, proof, journalId]);
  sale.requireCurrentFinance();
  return { created: true, journalId };
}

export async function applyRecovery(tx: Tx, scope: RecoveryScope, event: Command, clock?: () => Date) {
  check((event as RecoveryEvent).kind !== 'offset', 'Offset requires a locked eligible batch');
  return append(tx, scope, event, clock);
}

export async function readRecovery(tx: Tx, input: RecoveryScope, actor: string, clock?: () => Date) {
  const scope = scopeSchema.parse(input);
  const sale = await lockSale(tx, scope, actor, clock);
  checkCharge(sale);
  const { history, captureMinor, refunds } = sale;
  return { scope, history, refunds, ...replay(history, captureMinor, refunds) };
}

/** Supply from the scheduler's locked batch, in its transaction. The caller
 * persists the deduction and reference atomically. No funds count as received
 * before an independent collected event identifies this claim. */
export async function reserveOffset(tx: Tx, scope: RecoveryScope,
  command: Omit<Extract<RecoveryEvent, { kind: 'offset' }>, 'kind' | 'batchId' | 'availableMinor'>,
  batch: { batchId: string; makerId: string; marketId: string; currency: string; availableMinor: number }, clock?: () => Date) {
  check(batch.makerId === scope.makerId && batch.marketId === scope.marketId && batch.currency === scope.currency,
    'Offset batch scope mismatch');
  await append(tx, scope, { ...command, kind: 'offset', batchId: batch.batchId, availableMinor: batch.availableMinor }, clock);
  return { reference: command.id, amountMinor: command.amountMinor };
}
