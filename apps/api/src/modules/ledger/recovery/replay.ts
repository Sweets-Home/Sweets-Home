import { z } from 'zod';
import { safeMinor } from '../journals';

const ref = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,199}$/);
const uuid = z.uuid().lowercase();
const amount = z.int().positive();
const audit = { id: ref, actor: uuid };
const debt = { ...audit, refundId: uuid };
const claim = { ...debt, authorizationRef: ref, amountMinor: amount };
const dispute = { ...audit, disputeRef: ref, evidenceRef: ref };

export const scopeSchema = z.strictObject({
  sellerOrderId: uuid, makerId: uuid, marketId: uuid, paymentAttemptId: uuid,
  account: ref, chargeRef: ref, currency: z.string().regex(/^[A-Z]{3}$/),
});
export type RecoveryScope = z.infer<typeof scopeSchema>;

export const eventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...audit, kind: z.literal('paid'), payableId: uuid, allocationRef: ref,
    payoutRef: ref, paidAt: z.iso.datetime(), amountMinor: amount, payoutMinor: amount }),
  z.strictObject({ ...debt, kind: z.literal('receivable') }),
  z.strictObject({ ...debt, kind: z.enum(['held', 'released']), holdId: ref }),
  z.strictObject({ ...claim, kind: z.literal('authorized'), method: z.enum(['direct', 'reversal', 'offset']) }),
  z.strictObject({ ...claim, kind: z.literal('reserved'), method: z.enum(['direct', 'reversal']) }),
  z.strictObject({ ...claim, kind: z.literal('offset'), batchId: uuid, availableMinor: amount }),
  z.strictObject({ ...audit, kind: z.literal('collected'), claimId: ref, amountMinor: amount, balanceRef: ref }),
  z.strictObject({ ...audit, kind: z.literal('failed'), claimId: ref, evidenceRef: ref }),
  z.strictObject({ ...dispute, kind: z.literal('dispute'), amountMinor: amount, deadline: z.iso.datetime(), reason: ref }),
  z.strictObject({ ...audit, kind: z.literal('balance'), disputeRef: ref, balanceRef: ref,
    type: z.enum(['debit','credit','fee','fee_credit']), amountMinor: amount }),
  z.strictObject({ ...dispute, kind: z.literal('decision'), outcome: z.enum(['won','lost']), replaces: ref.nullable() }),
]);

export type RecoveryEvent = z.infer<typeof eventSchema>;
type Of<K extends RecoveryEvent['kind']> = Extract<RecoveryEvent, { kind: K }>;
export interface RefundProof {
  refundId: string; reservationId: string; refundRef: string; amountMinor: number; settlementJournalId: string;
}
export interface Proof {
  settlement?: { batchId: string; offsetMinor: number; saleMinor?: number };
  refundProof?: RefundProof[];
  correction?: RefundProof & { principalMinor: number; adjustmentJournalId: string };
}
export interface Fact {
  event: RecoveryEvent;
  proof: Proof;
}

type Debt = {
  refundId: string; principalMinor: number; remainingMinor: number; collectedMinor: number; reservedMinor: number;
  holds: string[];
};
type Dispute = Of<'dispute'> & {
  refundProof: RefundProof[]; debitMinor: number; creditMinor: number; feeMinor: number;
  outcome: 'won' | 'lost' | null; decisionId: string | null;
};

export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

function add(a: number, b: number) {
  return safeMinor(BigInt(a) + BigInt(b));
}

/** Fold immutable facts in the order established under the capture lock.
 * A claim survives a restart. Only confirmed collection consumes the debt,
 * and a verified failure frees the capacity without recycling authorization.
 */
export function replay(facts: Fact[], captureMinor: number, refunds: RefundProof[]) {
  const priorNetMinor = captureMinor - refunds.reduce((sum, r) => add(sum, r.amountMinor), 0);
  check(priorNetMinor >= 0, 'Settled refunds exceed capture');
  let paidMinor = 0;
  let correctedProceedsMinor = 0;
  let platformReversalMinor = 0;
  const debts = new Map<string, Debt>();
  const authorizations = new Map<string, Of<'authorized'>>();
  const claims = new Map<string, Of<'reserved' | 'offset'>>();
  const usedHolds = new Set<string>();
  const disputes = new Map<string, Dispute>();

  for (const { event: e, proof } of facts) {
    switch (e.kind) {
      case 'paid':
        check(!paidMinor, 'Payout already recorded');
        paidMinor = e.amountMinor;
        // A cross-sale charge or credit changes the transfer, never the
        // principal recoverable on this sale. Only verifyPaid sets this proof.
        correctedProceedsMinor = proof.settlement?.saleMinor ?? e.amountMinor;
        break;
      case 'receivable': {
        const r = proof.correction;
        check(r && paidMinor && r.refundId === e.refundId && !debts.has(e.refundId), 'Missing or duplicate paid correction');
        check(r.principalMinor > 0 && r.principalMinor <= correctedProceedsMinor, 'Correction exceeds paid sale');
        correctedProceedsMinor -= r.principalMinor;
        platformReversalMinor += r.amountMinor - r.principalMinor;
        debts.set(e.refundId, { refundId: e.refundId, principalMinor: r.principalMinor, remainingMinor: r.principalMinor,
          reservedMinor: 0, collectedMinor: 0, holds: [] });
        break;
      }
      case 'held':
      case 'released': {
        const d = debts.get(e.refundId);
        check(d, 'Unknown debt');
        if (e.kind === 'held') {
          check(!usedHolds.has(e.holdId), 'Duplicate hold');
          usedHolds.add(e.holdId);
          d.holds.push(e.holdId);
        } else {
          check(d.holds.includes(e.holdId), 'Unknown hold');
          d.holds.splice(d.holds.indexOf(e.holdId), 1);
        }
        break;
      }
      case 'authorized': {
        const d = debts.get(e.refundId);
        check(d && e.amountMinor <= d.remainingMinor, 'Authorization exceeds debt');
        authorizations.set(e.authorizationRef, e);
        break;
      }
      case 'reserved':
      case 'offset': {
        const d = debts.get(e.refundId);
        const a = authorizations.get(e.authorizationRef);
        check(d && a && a.refundId === e.refundId && a.method === (e.kind === 'offset' ? 'offset' : e.method)
          && e.amountMinor <= a.amountMinor, 'Missing or mismatched recovery authorization');
        check(!d.holds.length, 'Recovery is held');
        check(e.kind !== 'offset' || e.amountMinor <= e.availableMinor, 'Offset exceeds available batch');
        check(e.amountMinor <= d.remainingMinor - d.reservedMinor, 'Recovery exceeds debt cap');
        d.reservedMinor += e.amountMinor;
        authorizations.delete(e.authorizationRef);
        claims.set(e.id, e);
        break;
      }
      case 'failed':
      case 'collected': {
        const claim = claims.get(e.claimId);
        check(claim, 'Unknown or resolved claim');
        const d = debts.get(claim.refundId)!;
        d.reservedMinor -= claim.amountMinor;
        if (e.kind === 'collected') {
          check(e.amountMinor === claim.amountMinor, 'Collection differs from claim');
          d.remainingMinor -= e.amountMinor;
          d.collectedMinor += e.amountMinor;
        }
        claims.delete(e.claimId);
        break;
      }
      case 'dispute':
        check(!disputes.has(e.disputeRef) && e.amountMinor <= captureMinor, 'Duplicate or oversized dispute');
        disputes.set(e.disputeRef, { ...e, refundProof: proof.refundProof!, debitMinor: 0, creditMinor: 0, feeMinor: 0,
          outcome: null, decisionId: null });
        break;
      case 'balance':
      case 'decision': {
        const d = disputes.get(e.disputeRef);
        check(d, 'Unknown dispute');
        if (e.kind === 'decision') {
          check(e.replaces === d.decisionId && d.outcome !== e.outcome, 'Stale dispute decision');
          d.decisionId = e.id;
          d.outcome = e.outcome;
        } else if (e.type === 'debit') d.debitMinor = add(d.debitMinor, e.amountMinor);
        else if (e.type === 'credit') d.creditMinor = add(d.creditMinor, e.amountMinor);
        else d.feeMinor = add(d.feeMinor, e.type === 'fee' ? e.amountMinor : -e.amountMinor);
        break;
      }
    }
  }
  return {
    paidMinor, correctedProceedsMinor, platformReversalMinor, priorNetMinor,
    debts: [...debts.values()], pendingClaims: [...claims.values()],
    disputes: [...disputes.values()].map(d => {
      const net = d.debitMinor - d.creditMinor;
      const expected = d.outcome === 'lost' ? Math.min(priorNetMinor, d.amountMinor) : 0;
      return { ...d, overlapMinor: Math.max(0, d.amountMinor - priorNetMinor),
        unreconciledMinor: add(net, -expected), owner: 'FIN' as const };
    }),
  };
}
