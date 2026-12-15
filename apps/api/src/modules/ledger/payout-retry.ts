import { isDeepStrictEqual } from 'node:util';

type Allocation = Readonly<{ allocationId: string; currency: string; amountMinor: number }>;
type Evidence = Allocation & Readonly<{ id: string; actor: string }>;
type AttemptEvidence = Evidence & Readonly<{ attemptId: string }>;

export type PayoutEvent =
  | (Evidence & Readonly<{ kind: 'held' | 'released'; holdId: string }>)
  | (AttemptEvidence & Readonly<{ kind: 'sent'; destination: string; replaces: string | null }>)
  | (AttemptEvidence & Readonly<{ kind: 'failed' | 'paid' }>)
  | (AttemptEvidence & Readonly<{ kind: 'returned'; balanceRef: string }>)
  | (AttemptEvidence & Readonly<{ kind: 'destinationVerified'; destination: string }>);

type Attempt = {
  attemptId: string;
  replaces: string | null;
  destination: string;
  status: 'sent' | 'failed' | 'paid';
  returnRef: string | null;
};

function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

function reference(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

/**
 * Replay one allocation's ordered, authenticated facts. Never initiates a transfer.
 * A caller must serialize append and independently establish authority, provider
 * authenticity, initial eligibility and uniqueness of references across allocations.
 */
export function replayPayout(allocation: Allocation, events: readonly PayoutEvent[]) {
  const { allocationId, amountMinor, currency } = allocation;
  requireFact(reference(allocationId) && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency),
    'Invalid allocation identity');
  requireFact(Number.isSafeInteger(amountMinor) && amountMinor > 0, 'Invalid allocation amount');
  const history = new Map<string, PayoutEvent>();
  const attempts: Attempt[] = [];
  const attemptIds = new Set<string>();
  const returns = new Set<string>();
  const holds = new Set<string>();
  const usedHolds = new Set<string>();
  let verifiedDestination: string | null = null;
  const restored = () => {
    const last = attempts.at(-1);
    return last?.status === 'failed' && last.returnRef !== null;
  };
  const retryable = () => restored() && !holds.size && verifiedDestination !== null;

  for (const event of events) {
    requireFact(event.allocationId === allocationId && event.currency === currency &&
      event.amountMinor === amountMinor, 'Allocation mismatch');
    requireFact(reference(event.actor) && reference(event.id), 'Missing audit identity');
    const prior = history.get(event.id);
    if (prior) {
      requireFact(isDeepStrictEqual(prior, event), 'Event identity conflict');
      continue;
    }
    history.set(event.id, event);
    const last = attempts.at(-1);
    if (event.kind === 'held' || event.kind === 'released') {
      requireFact(reference(event.holdId), 'Missing hold identity');
      if (event.kind === 'held') {
        requireFact(!usedHolds.has(event.holdId), 'Hold already recorded');
        usedHolds.add(event.holdId);
        holds.add(event.holdId);
      } else {
        requireFact(holds.delete(event.holdId), 'Unknown or closed hold');
      }
      continue;
    }
    requireFact('attemptId' in event && reference(event.attemptId), 'Missing payout identity');
    if (event.kind === 'sent') {
      requireFact(!holds.size && reference(event.destination) && !attemptIds.has(event.attemptId),
        'Held funds, missing destination or duplicate payout');
      if (last) {
        requireFact(retryable() && event.replaces === last.attemptId && event.destination === verifiedDestination,
          'Replacement lacks verified failure, return or destination');
      } else {
        requireFact(event.replaces === null, 'Missing original payout');
      }
      attempts.push({ attemptId: event.attemptId, replaces: event.replaces,
        destination: event.destination, status: 'sent', returnRef: null });
      attemptIds.add(event.attemptId);
      verifiedDestination = null;
      continue;
    }
    requireFact(last && event.attemptId === last.attemptId, 'Unknown or stale payout');
    switch (event.kind) {
      case 'failed':
        requireFact(last.status === 'sent', 'Conflicting payout outcome');
        last.status = 'failed';
        break;
      case 'returned':
        requireFact(last.status !== 'paid' && !last.returnRef && reference(event.balanceRef) &&
          !returns.has(event.balanceRef), 'Invalid or duplicate return');
        last.returnRef = event.balanceRef;
        returns.add(event.balanceRef);
        break;
      case 'destinationVerified':
        requireFact(restored() && reference(event.destination), 'Review requires confirmed return and failure');
        verifiedDestination = event.destination;
        break;
      case 'paid':
        requireFact(last.status === 'sent' && !last.returnRef, 'Conflicting settlement');
        last.status = 'paid';
        break;
      default:
        throw new Error('Unsupported payout event');
    }
  }
  const last = attempts.at(-1);
  return {
    history: [...history.values()], attempts, activeHolds: [...holds],
    settledBy: last?.status === 'paid' ? last.attemptId : null,
    availableMinor: !holds.size && (!last || restored()) ? amountMinor : 0,
    netOutflowMinor: last && !last.returnRef ? amountMinor : 0,
    retryAllowed: retryable(),
  };
}
