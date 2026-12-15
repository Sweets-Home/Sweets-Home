import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isSandboxEnvironment } from '../../../config';
import { withTx, type Tx } from '../../../db/pool';
import { enqueueJob, LeaseLost, RetryLater, type Job, type JobHandler, type JobLease } from '../../../platform/jobs';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority } from '../../identity/actor';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { replayPayout } from '../payout-retry';
import {
  batch, command, FakePayoutProvider, fakeRef, reference, reportSchema,
  type ExecutionBatch, type Instruction, type PayoutCommand, type Scope,
} from './fake';
import { audit, bind, identity, loadAttempt, locked, requirePayout, reservation, reserve, sent } from './store';

export { FakePayoutProvider, type ExecutionBatch, type PayoutCommand } from './fake';

/**
 * Trusted scheduler adapter. Acquire the scheduler's source locks in this transaction
 * before reading sealed membership, net amount, eligibility, active holds, availability
 * and the verified destination. No network or caller-provided evidence here.
 */
export type LockBatch = (tx: Tx, allocationId: string) => Promise<ExecutionBatch | undefined>;
const holdInput = z.strictObject({ id: reference, kind: z.enum(['held', 'released']), holdId: reference });
const payload = command.pick({ attemptId: true });
const operation = (id: string) => 'payout.send:' + id;

/** Internal fake-only composition. No global job registration or HTTP entry point. */
export function sandboxPayouts(deps: AppDeps, lockBatch: LockBatch, provider: FakePayoutProvider) {
  const now = () => deps.clock.now();
  function guard(scope?: Scope) {
    const account = deps.payments.account;
    requirePayout(isSandboxEnvironment(deps.config.APP_ENV) && deps.config.RESTORE_FENCE !== '1' &&
      deps.config.PAYMENT_PROVIDER === 'fake' && deps.payments.name === 'fake' && deps.payments.environment === 'test' &&
      provider instanceof FakePayoutProvider && provider.account === account && (!scope || scope.account === account),
    'Payout execution fenced');
    return reference.parse(account);
  }

  async function source(tx: Tx, allocationId: string) {
    const { eligible, held, destinationVerified, destination, ...base } = batch.parse(await lockBatch(tx, allocationId));
    requirePayout(base.allocationId === allocationId && eligible && !held && destinationVerified && base.runAt <= now(),
      'Payout source unavailable');
    const scope: Scope = { ...base, provider: 'fake', environment: 'test', account: guard() };
    return { scope, destination };
  }

  async function finance(tx: Tx, personId: string, scope: Scope, grantId?: string) {
    const { actor } = await lockActorAuthority(tx, personId, now);
    const grant = selectSigningGrant(grantId ? { ...actor, grants: actor.grants.filter(g => g.id === grantId) } : actor,
      ['FIN'], scope.marketId);
    guard(scope);
    return { personId, grantId: grant.id, expiresAt: grant.expiresAt };
  }

  async function queue(personId: string, input: PayoutCommand) {
    const request = command.parse(input);
    guard();
    return withTx(deps.pool, async tx => {
      const { scope, destination } = await source(tx, request.allocationId);
      await bind(tx, scope);
      const execution = await locked(tx, request.allocationId);
      requirePayout(isDeepStrictEqual(scope, execution.scope), 'Payout batch changed');
      const prior = await reservation(tx, request.attemptId);
      const { grantId } = await finance(tx, personId, scope, prior?.grantId);
      const operationKey = operation(request.attemptId);
      const record = { ...request, destination, operationKey, personId, grantId };
      if (prior) {
        requirePayout(isDeepStrictEqual(prior, record), 'Payout command identity conflict');
        return operationKey;
      }
      // Validate the proposed transition without treating the queue as proof of sending.
      replayPayout(scope, [...execution.state().history, sent(record, scope)]);
      const at = now();
      await reserve(tx, record, at);
      requirePayout(await enqueueJob(tx, { kind: 'payout.send', operationKey,
        payload: { attemptId: request.attemptId }, now: at, dueAt: at }), 'Payout job identity conflict');
      return operationKey;
    });
  }

  async function hold(personId: string, allocationId: string, input: z.infer<typeof holdInput>) {
    const { id, kind, holdId } = holdInput.parse(input);
    await withTx(deps.pool, async tx => {
      const execution = await locked(tx, allocationId);
      const approval = await finance(tx, personId, execution.scope);
      await execution.append({ ...identity(execution.scope), id: 'hold:' + id, kind, holdId, actor: audit(approval) }, now());
    });
  }

  async function read(personId: string, allocationId: string) {
    return withTx(deps.pool, async tx => {
      const execution = await locked(tx, allocationId);
      await finance(tx, personId, execution.scope);
      return execution.state();
    });
  }

  // Read-only provider lookup, always using the original durable operation key. No
  // create or resend path for an ambiguous outcome, even following a worker crash.
  async function reconcileAttempt(attemptId: string, auth: { personId: string } | { lease: JobLease; job: Job }) {
    guard();
    const withAuthority = async <T>(fn: (tx: Tx) => Promise<T>) =>
      'lease' in auth ? auth.lease.withLease(fn) : withTx(deps.pool, fn);
    async function check(tx: Tx) {
      const attempt = await loadAttempt(tx, attemptId);
      requirePayout(attempt.dispatched, 'Payout not yet dispatched');
      guard(attempt.scope);
      if ('personId' in auth) await finance(tx, auth.personId, attempt.scope);
      else await assertJob(tx, auth.job, attempt.instruction);
      return attempt;
    }
    const { instruction } = await withAuthority(check);
    const snapshot = provider.lookup(instruction.operationKey);
    if (!snapshot) throw new RetryLater('Payout requires reconciliation');
    requirePayout(isDeepStrictEqual(snapshot.instruction, instruction) && snapshot.payoutRef === fakeRef(attemptId),
      'Payout evidence identity mismatch');
    return withAuthority(async tx => {
      const execution = await check(tx);
      const actor = 'fake:test:' + instruction.account;
      for (const raw of snapshot.reports) {
        const { id, ...fact } = reportSchema.parse(raw);
        await execution.append({ ...identity(instruction), ...fact, id: 'provider:' + id, attemptId, actor }, now());
      }
      if ('job' in auth) await assertJob(tx, auth.job, instruction);
      return execution.state().attempts.find(a => a.attemptId === attemptId)!;
    });
  }

  async function assertJob(tx: Tx, job: Job, input: Instruction, expiresAt?: Date | null) {
    const { rows: [claim] } = await tx.query<{ expiry: Date }>(
      `SELECT lease_expires_at AS expiry FROM jobs WHERE id=$1 AND kind='payout.send'
        AND status='leased' AND lease_token=$2 AND operation_key=$3 AND payload=$4 FOR UPDATE`,
      [job.id, job.leaseToken, input.operationKey, { attemptId: input.attemptId }],
    );
    const at = now();
    if (!claim || !(at < claim.expiry)) throw new LeaseLost();
    guard(input);
    requirePayout(job.kind === 'payout.send' && input.operationKey === job.operationKey &&
      (!expiresAt || at < expiresAt), 'Payout authority expired');
  }

  const handler: JobHandler = async (job, runtime, lease) => {
    requirePayout(runtime === deps, 'Mismatched payout worker');
    guard();
    const { attemptId } = payload.parse(job.payload);
    const { instruction, dispatched } = await lease.withLease(async tx => {
      const attempt = await loadAttempt(tx, attemptId);
      await assertJob(tx, job, attempt.instruction);
      return attempt;
    });
    if (!dispatched) {
      // The fake invokes this guard after its preflight. The durable send marker
      // commits before any possible acceptance. Never wait for a provider in SQL.
      await provider.dispatch(instruction, () => lease.withLease(async tx => {
        const fresh = await source(tx, instruction.allocationId);
        const execution = await loadAttempt(tx, attemptId);
        requirePayout(!execution.dispatched && isDeepStrictEqual(execution.instruction, instruction) &&
          isDeepStrictEqual(execution.scope, fresh.scope) && fresh.destination === instruction.destination,
        'Payout changed during dispatch');
        const { record, scope } = execution;
        const approval = await finance(tx, record.personId, scope, record.grantId);
        await execution.append(sent(record, scope), now());
        // Re-sample after all lock waits, including the event insert.
        await assertJob(tx, job, instruction, approval.expiresAt);
      }));
    }
    const attempt = await reconcileAttempt(attemptId, { job, lease });
    if (attempt.status === 'sent' || (attempt.status === 'failed' && !attempt.returnRef)) {
      throw new RetryLater('Payout awaiting confirmation', 30_000);
    }
  };

  return { queue, hold, read,
    reconcile: (personId: string, attemptId: string) => reconcileAttempt(attemptId, { personId }),
    handlers: { 'payout.send': handler },
  };
}
