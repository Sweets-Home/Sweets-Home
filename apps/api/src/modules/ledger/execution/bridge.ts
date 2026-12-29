import { isDeepStrictEqual } from 'node:util';
import { isSandboxEnvironment } from '../../../config';
import { withTx, type Tx } from '../../../db/pool';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority } from '../../identity/actor';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { schedulePayout, type PayoutScope } from '../payouts';
import { bindBatch, dispatchBatch, dispatchResidualBatch, lockSources, offsetSource } from '../payouts/batch';
import { lockPayoutScope } from '../payouts/inputs';
import { verifyDispatchEvidence, verifyResidualReservation, verifyWindow } from '../payouts/subscription-cycle';
import { applyRecovery, reserveOffset, type RecoveryScope } from '../recovery';
import { fakeRef, FakePayoutProvider, type PayoutCommand } from './fake';
import { sandboxPayouts, type BoundPayoutGrant, type PrepareSettlement } from './index';
import { requirePayout, residualCommand } from './store';

export { recordPayoutDestination } from '../payouts/batch';
export interface ScheduledOffset {
  scope: RecoveryScope;
  id: string;
  authorizationRef: string;
  refundId: string;
  amountMinor: number;
}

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

  async function authorize(tx: Tx, personId: string, marketId: string, original?: BoundPayoutGrant) {
    requirePayout(isSandboxEnvironment(deps.config.APP_ENV) && deps.config.RESTORE_FENCE !== '1' &&
      deps.config.PAYMENT_PROVIDER === 'fake' && deps.payments.name === 'fake' && deps.payments.environment === 'test' &&
      provider instanceof FakePayoutProvider && provider.account === account && deps.payments.account === account,
    'Payout scheduling fenced');
    const { actor, now } = await lockActorAuthority(tx, personId, clock);
    requirePayout(!original?.expiresAt || now < original.expiresAt, 'Payout authority expired');
    return selectSigningGrant(original ? { ...actor, grants: actor.grants.filter(g => g.id === original.grantId) } : actor,
      ['FIN'], marketId);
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

  return { ...operations, schedule: schedule.bind(null, 'whole'),
    scheduleWithResiduals: schedule.bind(null, 'withResiduals'), start, replaceResidual };
}
