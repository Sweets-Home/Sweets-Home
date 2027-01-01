import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isSandboxEnvironment } from '../../../config';
import { withTx, type Tx } from '../../../db/pool';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority } from '../../identity/actor';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { schedulePayout, type PayoutScope } from '../payouts';
import { bindBatch, dispatchBatch, dispatchResidualBatch, lockSources, offsetSource } from '../payouts/batch';
import { previewStandaloneRetained, recheckStandaloneRetained } from '../payouts/eligibility';
import { lockPayoutScope, scopeArgs } from '../payouts/inputs';
import { verifyDispatchEvidence, verifyResidualReservation, verifyWindow } from '../payouts/subscription-cycle';
import { applyRecovery, reserveOffset, type RecoveryScope } from '../recovery';
import { fakeRef, FakePayoutProvider, type PayoutCommand } from './fake';
import { sandboxPayouts, type BoundPayoutGrant, type PrepareSettlement } from './index';
import { requirePayout, residualClock, residualCommand } from './store';

export { recordPayoutDestination } from '../payouts/batch';
export interface ScheduledOffset {
  scope: RecoveryScope;
  id: string;
  authorizationRef: string;
  refundId: string;
  amountMinor: number;
}

type RetainedReview = Readonly<{
  source: NonNullable<Awaited<ReturnType<typeof previewStandaloneRetained>>>;
  authority: Readonly<{ personId: string; grantId: string; marketId: string | null; expiresAt: number | null }>;
  destinationRef: string;
  offset?: Readonly<ScheduledOffset>;
  netMinor?: number;
}>;

function settlement(clock: () => Date): PrepareSettlement {
  return async (tx, instruction) => {
    const { allocationId: batchId, attemptId, account } = instruction;
    const payoutRef = fakeRef(attemptId);
    await lockPayoutScope(tx, instruction);
    // Wait for competing imports before reading their result. A replay needs
    // no new evidence about the maker's present eligibility to receive money.
    const { rows: [prior] } = await tx.query(
      'SELECT attempt_id,payout_ref FROM payout_settlements WHERE batch_id=$1', [batchId]);
    if (prior) {
      requirePayout(prior.attempt_id === attemptId && prior.payout_ref === payoutRef, 'Payout already settled');
      return;
    }
    const { b, itemsDigest, lines, offset } = await lockSources(tx, batchId, account, clock, false);
    requirePayout(instruction.itemsDigest === itemsDigest && b.makerId === instruction.makerId &&
      b.marketId === instruction.marketId && b.currency === instruction.currency &&
      b.netMinor === instruction.amountMinor && +b.runAt === +instruction.runAt,
    'Settlement differs from authorized payout');

    return async actor => {
      const { rows: [payment] } = await tx.query<{ at: Date }>(
        `INSERT INTO payout_settlements(batch_id,attempt_id,payout_ref,paid_event,observed_at)
         SELECT allocation_id,attempt_id,payout_ref,ordinal,recorded_at
         FROM payout_execution_events WHERE allocation_id=$1 AND attempt_id=$2 AND payout_ref=$3
           AND event->>'kind'='paid' AND recorded_at>=$4 RETURNING observed_at AS at`,
        [batchId, attemptId, payoutRef, b.runAt]);
      requirePayout(payment, 'Missing paid event');
      // Apply the one authorized deduction in sealed payable order. The
      // original missing-item adjustment was already posted by the remedy.
      let remaining = b.offsetMinor;
      for (const line of lines) {
        const share = Math.min(remaining, line.proceedsMinor);
        remaining -= share;
        const id = 'settlement:' + line.payableId;
        await tx.query(
          `INSERT INTO payout_settlement_lines(batch_id,payable_id,event_id,proceeds_minor,offset_minor)
           VALUES ($1,$2,$3,$4,$5)`, [batchId, line.payableId, id, line.proceedsMinor, share]);
        const event = await applyRecovery(tx, line.scope, {
          kind: 'paid', id, actor, payableId: line.payableId, paidAt: payment.at.toISOString(),
          allocationRef: batchId + ':' + line.payableId, payoutRef, payoutMinor: b.netMinor,
          amountMinor: line.proceedsMinor,
        }, clock);
        requirePayout(event.created && event.journalId, 'Duplicate payout import');
      }
      requirePayout(remaining === 0, 'Unallocated offset');
      if (offset && b.offsetRef) {
        const collection = await applyRecovery(tx, offset.scope, {
          kind: 'collected', id: 'collection:' + batchId, actor, amountMinor: b.offsetMinor,
          claimId: b.offsetRef, balanceRef: 'offset:' + payoutRef,
        }, clock);
        requirePayout(collection.created && collection.journalId, 'Duplicate offset');
      }
    };
  };
}

/** Server-only composition. The fake payment is evidence of provider
 * settlement, never an assertion that a bank statement has been matched. */
export function sandboxBatchPayouts(deps: AppDeps, provider: FakePayoutProvider) {
  const clock = () => deps.clock.now();
  const account = deps.payments.account;
  const { queueResidual, ...operations } = sandboxPayouts(deps, async (tx, id) => {
    await verifyDispatchEvidence(tx,id,account,deps.clock);
    const batch=await dispatchBatch(tx, id, account, clock);
    await verifyWindow(tx,id,account);
    return batch;
  }, provider, settlement(clock), async (tx, { request, worker, clock: current }) => {
    const { allocationId: id, attemptId, replaces } = request;
    const { rows: [scope] } = await tx.query<PayoutScope>(`
      SELECT maker_id AS "makerId",market_id AS "marketId",currency FROM payout_batches WHERE id=$1`, [id]);
    requirePayout(scope, 'Unknown payout batch');
    await lockPayoutScope(tx, scope);
    // A replacement must prove the original command before proposing a
    // successor. The worker must instead prove its own exact queued job.
    const pending = await residualCommand(tx, id, worker ? attemptId : replaces ?? attemptId, account, current());
    if (worker || replaces) requirePayout(pending && pending.replaces === (worker ? replaces : null),
      'Missing residual command');
    return dispatchResidualBatch(tx, id, account, current, pending);
  });

  function verifyRuntime() {
    requirePayout(isSandboxEnvironment(deps.config.APP_ENV) && deps.config.RESTORE_FENCE !== '1' &&
      deps.config.PAYMENT_PROVIDER === 'fake' && deps.payments.name === 'fake' && deps.payments.environment === 'test' &&
      provider instanceof FakePayoutProvider && provider.account === account && deps.payments.account === account,
    'Payout scheduling fenced');
  }

  async function authorize(tx: Tx, personId: string, marketId: string, original?: BoundPayoutGrant, current = clock) {
    verifyRuntime();
    const { actor, now } = await lockActorAuthority(tx, personId, current);
    requirePayout(!original?.expiresAt || now < original.expiresAt, 'Payout authority expired');
    return selectSigningGrant(original ? { ...actor, grants: actor.grants.filter(g => g.id === original.grantId) } : actor,
      ['FIN'], marketId);
  }

  // Use the caller's transaction so the maker, grant and sources stay locked
  // together. The old review can only narrow what Finance may read now.
  async function consultRetained(tx: Tx, personId: string, input: PayoutScope, runDate: string,
    expected: RetainedReview | null, requested?: ScheduledOffset) {
    // Bind the request before any wait. Only the freshly checked proof can
    // deduct a debit, never the proposed amount or a previous review alone.
    const offset = requested && Object.freeze({
      scope: Object.freeze({ ...requested.scope }), id: requested.id, authorizationRef: requested.authorizationRef,
      refundId: requested.refundId, amountMinor: requested.amountMinor,
    });
    if (expected && !isDeepStrictEqual(expected.offset, offset)) return null;
    const { makerId, marketId, currency } = input;
    const scope = { makerId, marketId, currency };
    if (expected) {
      const prior = expected.source.proposal;
      if (expected.authority.personId !== personId || prior.makerId !== makerId || prior.marketId !== marketId ||
          prior.currency !== currency || prior.account !== account || prior.runDate !== runDate) return null;
    }
    const current = residualClock(clock);
    current();
    await lockPayoutScope(tx, scope);
    const original = expected?.authority;
    const grant = await authorize(tx, personId, marketId, original && {
      grantId: original.grantId, expiresAt: original.expiresAt === null ? null : new Date(original.expiresAt),
    }, current);
    const authority = Object.freeze({ personId, grantId: grant.id, marketId: grant.marketId,
      expiresAt: grant.expiresAt?.getTime() ?? null });
    if (original && !isDeepStrictEqual(authority, original)) return null;

    const request = offset && {
      batchId: expected?.source.proposal.recovery?.event.batchId ?? randomUUID(), authority, scope: offset.scope,
      command: { id: offset.id, authorizationRef: offset.authorizationRef, refundId: offset.refundId,
        amountMinor: offset.amountMinor, actor: personId },
    };
    const source = expected
      ? await recheckStandaloneRetained(tx, scope, runDate, current, account, expected.source, request)
      : await previewStandaloneRetained(tx, scope, runDate, current, account, request);
    if (!source || (expected && expected.netMinor !== source.proposal.recovery?.netMinor)) return null;

    // The reference identifies an immutable observation. Never fall back to
    // an older verified address when the latest evidence is unavailable.
    const { rows: [dest] } = await tx.query<{ reference: string; account: string; verified: boolean; at: Date }>(
      `SELECT reference,account,verified,observed_at AS at FROM payout_destinations
       WHERE maker_id=$1 AND market_id=$2 AND currency=$3 ORDER BY observed_at DESC LIMIT 1`, scopeArgs(scope));
    if (!dest?.verified || dest.account !== account || !(dest.at.getTime() <= source.observedAt) ||
        (expected && expected.destinationRef !== dest.reference)) return null;

    await authorize(tx, personId, marketId, { grantId: grant.id, expiresAt: grant.expiresAt }, current);
    verifyRuntime();
    const at = current().getTime();
    if (at > source.proposal.runAt || (authority.expiresAt !== null && at >= authority.expiresAt)) return null;
    return Object.freeze({ source, authority, destinationRef: dest.reference,
      ...(offset && source.proposal.recovery ? { offset, netMinor: source.proposal.recovery.netMinor } : {}) });
  }

  function previewRetained(tx: Tx, personId: string, scope: PayoutScope, runDate: string, offset?: ScheduledOffset) {
    return consultRetained(tx, personId, scope, runDate, null, offset);
  }

  async function recheckRetained(tx: Tx, personId: string, scope: PayoutScope, runDate: string,
    expected: RetainedReview, offset?: ScheduledOffset) {
    return expected ? consultRetained(tx, personId, scope, runDate, structuredClone(expected), offset) : null;
  }

  async function schedule(mode: 'whole' | 'withResiduals', personId: string, scope: PayoutScope, runDate: string, offset?: ScheduledOffset,
    original?: BoundPayoutGrant) {
    return withTx(deps.pool, async tx => {
      await lockPayoutScope(tx, scope);
      const grant = await authorize(tx, personId, scope.marketId, original);
      let finalCheck:(()=>void)|undefined;
      const batch = await schedulePayout(tx, scope, runDate, clock, offset ? async (c, input) => {
        requirePayout(offset.scope.account === account, 'Wrong offset account');
        const { id, authorizationRef, amountMinor, refundId } = offset;
        return reserveOffset(c, offset.scope, { id, authorizationRef, amountMinor, refundId, actor: personId }, input, clock);
      } : undefined, account,check=>{finalCheck=check;},mode);
      if (batch) {
        if (mode === 'withResiduals') {
          const id = batch.batchId;
          const pending = !finalCheck && original ? await residualCommand(tx, id, id, account, clock()) : undefined;
          await verifyResidualReservation(tx, id, account, !!finalCheck, pending);
          if (pending) {
            const sealed = await lockSources(tx, id, account, clock, false);
            requirePayout(sealed.itemsDigest === pending.itemsDigest, 'Changed residual payout items');
          }
        } else await verifyWindow(tx,batch.batchId,account);
        const stored = await offsetSource(tx, { ...scope, ...batch }, account);
        const expected = stored && { scope: stored.scope, id: batch.offsetRef, authorizationRef: stored.authorizationRef,
          amountMinor: batch.offsetMinor, refundId: stored.refundId };
        requirePayout(isDeepStrictEqual(offset, expected) && (!stored || stored.actor === personId),
          'Changed payout offset reservation');
        if (mode === 'whole' || finalCheck) await bindBatch(tx, batch.batchId);
      }
      await authorize(tx, personId, scope.marketId, original ?? { grantId: grant.id, expiresAt: grant.expiresAt });
      finalCheck?.();
      return batch;
    });
  }

  // Only the Finance run binds an initial partial command. Its immutable
  // membership selects the path. Generic queue and schedule stay whole only.
  async function start(personId: string, id: string, original: BoundPayoutGrant) {
    const partial = await deps.pool.query(
      'SELECT FROM payout_items WHERE batch_id=$1 AND subscription_allocation_ids IS NOT NULL LIMIT 1', [id]);
    const queue = partial.rowCount ? queueResidual : operations.queue;
    return queue(personId, { allocationId: id, attemptId: id, replaces: null }, original);
  }

  async function replaceResidual(personId: string, input: PayoutCommand) {
    requirePayout(input.replaces === input.allocationId, 'Invalid residual replacement');
    return queueResidual(personId, input);
  }

  return { ...operations, previewRetained, recheckRetained, schedule: schedule.bind(null, 'whole'),
    scheduleWithResiduals: schedule.bind(null, 'withResiduals'), start, replaceResidual };
}
