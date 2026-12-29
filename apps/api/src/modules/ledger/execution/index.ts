import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { isSandboxEnvironment } from '../../../config';
import { withTx, type Tx } from '../../../db/pool';
import { enqueueJob, LeaseLost, RetryLater, type Job, type JobHandler, type JobLease } from '../../../platform/jobs';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority } from '../../identity/actor';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { replayPayout, type PayoutEvent } from '../payout-retry';
import {
  batch, command, FakePayoutProvider, fakeRef, reference, reportSchema,
  type ExecutionBatch, type Instruction, type PayoutCommand, type Scope,
} from './fake';
import {
  audit, bind, identity, loadAttempt, locked, requirePayout, reservation, reserve, residualClock, residualCommand, sent,
  verifyResidualSend,
} from './store';

export { FakePayoutProvider, type ExecutionBatch, type PayoutCommand } from './fake';

/** A prior server-side authorization can only narrow the current FIN grant. */
export type BoundPayoutGrant = { grantId: string; expiresAt: Date | null };

/**
 * Trusted scheduler adapter. Acquire the scheduler's source locks in this transaction
 * before reading sealed membership, net amount, eligibility, active holds, availability
 * and the verified destination. No network or caller-provided evidence here.
 */
export type LockBatch = (tx: Tx, allocationId: string) => Promise<ExecutionBatch | undefined>;
const holdInput = z.strictObject({ id: reference, kind: z.enum(['held', 'released']), holdId: reference });
const payload = command.pick({ attemptId: true }).extend({
  residual: batch.pick({ allocationId: true, itemsDigest: true }).extend({
    grantId: z.uuid(), expiresAt: z.iso.datetime().nullable(),
  }).optional(),
});
type Residual = { request: PayoutCommand; worker: boolean; clock: () => Date };
const operation = (id: string) => 'payout.send:' + id;

/** Acquire scheduler locks before the execution row. Complete in that same
 * transaction after replay accepts the paid event. Never call a provider here. */
export type PrepareSettlement = (tx: Tx, instruction: Instruction) =>
  Promise<((actorId: string) => Promise<void>) | undefined>;

/** Internal fake-only composition. No global job registration or HTTP entry point. */
export function sandboxPayouts(
  deps: AppDeps, lockBatch: LockBatch, provider: FakePayoutProvider, prepareSettlement?: PrepareSettlement,
  lockResidual?: (tx: Tx, residual: Residual) => Promise<ExecutionBatch>,
) {
  const now = () => deps.clock.now();
  function guard(scope?: Scope) {
    const account = deps.payments.account;
    requirePayout(isSandboxEnvironment(deps.config.APP_ENV) && deps.config.RESTORE_FENCE !== '1' &&
      deps.config.PAYMENT_PROVIDER === 'fake' && deps.payments.name === 'fake' && deps.payments.environment === 'test' &&
      provider instanceof FakePayoutProvider && provider.account === account && (!scope || scope.account === account),
    'Payout execution fenced');
    return reference.parse(account);
  }

  async function source(tx: Tx, allocationId: string, residual?: Residual) {
    requirePayout(!residual || lockResidual, 'No residual scheduler');
    const { eligible, held, destinationVerified, destination, schedulerExpiresAt, ...base } =
      batch.parse(residual ? await lockResidual!(tx, residual) : await lockBatch(tx, allocationId));
    requirePayout(base.allocationId === allocationId && eligible && !held && destinationVerified && base.runAt <= now(),
      'Payout source unavailable');
    const scope: Scope = { ...base, provider: 'fake', environment: 'test', account: guard() };
    return { scope, destination, schedulerExpiresAt };
  }

  async function finance(tx: Tx, personId: string, scope: Scope, grantId?: string) {
    const { actor } = await lockActorAuthority(tx, personId, now);
    const grant = selectSigningGrant(grantId ? { ...actor, grants: actor.grants.filter(g => g.id === grantId) } : actor,
      ['FIN'], scope.marketId);
    guard(scope);
    return { personId, grantId: grant.id, expiresAt: grant.expiresAt };
  }

  function deadline(scheduler: Date | null | undefined, command: Date | null) {
    return scheduler && (!command || scheduler < command) ? scheduler : command;
  }

  function requireCurrent(until: Date | null, at = now()) {
    requirePayout(!until || at < until, 'Payout authority expired');
  }

  async function enqueue(personId: string, input: PayoutCommand, original: BoundPayoutGrant | undefined, residual: boolean) {
    const request = command.parse(input);
    if (residual) requirePayout(request.replaces === null
      ? original && request.allocationId === request.attemptId
      : request.replaces === request.allocationId && request.attemptId !== request.allocationId,
    'Invalid residual command');
    guard();
    return withTx(deps.pool, async tx => {
      const clock = residual ? residualClock(now) : now;
      const { scope, destination, schedulerExpiresAt } = await source(tx, request.allocationId,
        residual ? { request, worker: false, clock } : undefined);
      await bind(tx, scope);
      const execution = await locked(tx, request.allocationId);
      requirePayout(isDeepStrictEqual(scope, execution.scope), 'Payout batch changed');
      const prior = await reservation(tx, request.attemptId);
      requirePayout(!prior || !original || prior.grantId === original.grantId, 'Payout command identity conflict');
      const { grantId, expiresAt } = await finance(tx, personId, scope, prior?.grantId ?? original?.grantId);
      const until = deadline(original?.expiresAt, deadline(schedulerExpiresAt, expiresAt));
      requireCurrent(until, clock());
      const operationKey = operation(request.attemptId);
      const record = { ...request, destination, operationKey, personId, grantId };
      if (prior) {
        requirePayout(isDeepStrictEqual(prior, record), 'Payout command identity conflict');
        if (residual) {
          const receipt = await residualCommand(tx, scope.allocationId, request.attemptId, scope.account, clock());
          requirePayout(receipt?.itemsDigest === scope.itemsDigest, 'Missing residual command');
          requireCurrent(receipt.expiresAt);
        }
        requireCurrent(until, clock());
        return operationKey;
      }
      // Validate the proposed transition without treating the queue as proof of sending.
      const { history } = execution.state();
      replayPayout(scope, [...history, sent(record, scope)]);
      const unchanged = residual && request.replaces ? verifyPriorReceipts(scope, history) : () => true;
      const at = clock();
      await reserve(tx, record, at);
      const marker = residual ? { residual: { allocationId: scope.allocationId, itemsDigest: scope.itemsDigest,
        grantId, expiresAt: until?.toISOString() ?? null } } : {};
      requirePayout(await enqueueJob(tx, { kind: 'payout.send', operationKey,
        payload: { attemptId: request.attemptId, ...marker }, now: at, dueAt: at }), 'Payout job identity conflict');
      if (residual) requirePayout(await residualCommand(tx, scope.allocationId, request.attemptId, scope.account, clock()),
        'Missing residual command');
      await finance(tx, personId, scope, grantId);
      requirePayout(unchanged(), 'Prior payout evidence changed');
      requireCurrent(until, clock());
      return operationKey;
    });
  }

  async function hold(personId: string, allocationId: string, input: z.infer<typeof holdInput>) {
    const { id, kind, holdId } = holdInput.parse(input);
    await withTx(deps.pool, async tx => {
      const execution = await locked(tx, allocationId);
      const approval = await finance(tx, personId, execution.scope);
      await execution.append({ ...identity(execution.scope), id: 'hold:' + id, kind, holdId, actor: audit(approval) }, now());
      // Inserting the event can wait beyond the original grant's deadline.
      await finance(tx, personId, execution.scope, approval.grantId);
    });
  }

  async function read(personId: string, allocationId: string) {
    return withTx(deps.pool, async tx => {
      const execution = await locked(tx, allocationId);
      await finance(tx, personId, execution.scope);
      return execution.state();
    });
  }

  function evidence(instruction: Instruction) {
    const { snapshot, unchanged } = provider.observe(instruction.operationKey);
    if (!snapshot) throw new RetryLater('Payout requires reconciliation');
    const { attemptId, account } = instruction;
    requirePayout(isDeepStrictEqual(snapshot.instruction, instruction) && snapshot.payoutRef === fakeRef(attemptId),
      'Payout evidence identity mismatch');
    const facts = new Map<string, PayoutEvent>();
    for (const raw of snapshot.reports) {
      const { id, ...fact } = reportSchema.parse(raw);
      const event = { ...identity(instruction), ...fact, id: 'provider:' + id, attemptId, actor: 'fake:test:' + account };
      requirePayout(!facts.has(id) || isDeepStrictEqual(facts.get(id), event), 'Payout evidence conflict');
      facts.set(id, event);
    }
    return { facts: [...facts.values()], unchanged };
  }

  // A rolled-back reconciliation leaves valid older facts on disk. Require the
  // full receipt chain to agree with those facts before risking another send.
  function verifyPriorReceipts(scope: Scope, history: PayoutEvent[]) {
    const checks: Array<() => boolean> = [];
    for (const event of history) {
      if (event.kind !== 'sent') continue;
      const { attemptId, destination, replaces } = event;
      const { facts, unchanged } = evidence({ ...scope, attemptId, destination, replaces, operationKey: operation(attemptId) });
      const recorded = history.filter(e => 'attemptId' in e && e.attemptId === attemptId && e.kind !== 'sent');
      requirePayout(isDeepStrictEqual(facts, recorded), 'Prior payout requires reconciliation');
      checks.push(unchanged);
    }
    return () => checks.every(current => current());
  }

  // Read-only provider lookup, always using the original durable operation key. No
  // create or resend path for an ambiguous outcome, even following a worker crash.
  async function reconcileAttempt(attemptId: string, auth: { personId: string } | { lease: JobLease; job: Job }) {
    guard();
    const withAuthority = async <T>(fn: (tx: Tx) => Promise<T>) =>
      'lease' in auth ? auth.lease.withLease(fn) : withTx(deps.pool, fn);
    // The provider lookup separates two transactions. Keep the manual
    // reviewer's original grant and deadline across both and any insert waits.
    let original: Awaited<ReturnType<typeof finance>> | undefined;
    async function authorize(tx: Tx, instruction: Instruction) {
      if ('job' in auth) return assertJob(tx, auth.job, instruction);
      const current = await finance(tx, auth.personId, instruction, original?.grantId);
      original ??= current;
      requirePayout(!original.expiresAt || now() < original.expiresAt, 'Payout authority expired');
    }
    async function check(tx: Tx) {
      const attempt = await loadAttempt(tx, attemptId);
      requirePayout(attempt.dispatched, 'Payout not yet dispatched');
      await authorize(tx, attempt.instruction);
      return attempt;
    }
    const initial = await withAuthority(check);
    const { instruction } = initial;
    const { facts, unchanged } = evidence(instruction);
    const paid = facts.some(f => f.kind === 'paid');
    const checkPrior = paid && prepareSettlement
      ? verifyPriorReceipts(initial.scope, initial.state().history.filter(e => 'attemptId' in e && e.attemptId !== attemptId))
      : () => true;
    return withAuthority(async tx => {
      const complete = paid && prepareSettlement ? await prepareSettlement(tx, instruction) : undefined;
      const execution = await check(tx);
      for (const fact of facts) await execution.append(fact, now());
      if (complete) {
        requirePayout(execution.state().settledBy === attemptId, 'Missing verified provider payment');
        const { personId, grantId } = execution.record;
        if ('job' in auth) await finance(tx, personId, execution.scope, grantId);
        await complete('personId' in auth ? auth.personId : personId);
        if ('job' in auth) await finance(tx, personId, execution.scope, grantId);
      }
      await authorize(tx, execution.instruction);
      requirePayout(unchanged() && checkPrior(), 'Payout evidence changed');
      return execution.state().attempts.find(a => a.attemptId === attemptId)!;
    });
  }

  async function assertJob(tx: Tx, job: Job, input: Instruction) {
    const data = payload.parse(job.payload);
    const { residual } = data;
    requirePayout(data.attemptId === input.attemptId && (!residual || (residual.allocationId === input.allocationId &&
      residual.itemsDigest === input.itemsDigest && lockResidual)), 'Payout job changed');
    const { rows: [claim] } = await tx.query<{ expiry: Date }>(
      `SELECT lease_expires_at AS expiry FROM jobs WHERE id=$1 AND kind='payout.send'
        AND status='leased' AND lease_token=$2 AND operation_key=$3 AND payload=$4 FOR UPDATE`,
      [job.id, job.leaseToken, input.operationKey, data],
    );
    const at = now();
    if (!claim || !(at < claim.expiry)) throw new LeaseLost();
    guard(input);
    requirePayout(job.kind === 'payout.send' && input.operationKey === job.operationKey, 'Payout authority expired');
  }

  const handler: JobHandler = async (job, runtime, lease) => {
    requirePayout(runtime === deps, 'Mismatched payout worker');
    guard();
    const { attemptId, residual } = payload.parse(job.payload);
    const clock = residual ? residualClock(now) : now;
    const { instruction, dispatched, scope, history } = await lease.withLease(async tx => {
      const attempt = await loadAttempt(tx, attemptId);
      await assertJob(tx, job, attempt.instruction);
      return { instruction: attempt.instruction, dispatched: attempt.dispatched,
        scope: attempt.scope, history: attempt.state().history };
    });
    if (!dispatched) {
      const unchanged = verifyPriorReceipts(scope, history);
      // The fake invokes this guard after its preflight. The durable send marker
      // commits before any possible acceptance. Never wait for a provider in SQL.
      let until: Date | null = null;
      await provider.dispatch(instruction, () => lease.withLease(async tx => {
        const fresh = await source(tx, instruction.allocationId,
          residual ? { request: instruction, worker: true, clock } : undefined);
        const execution = await loadAttempt(tx, attemptId);
        requirePayout(!execution.dispatched && isDeepStrictEqual(execution.instruction, instruction) &&
          isDeepStrictEqual(execution.state().history, history) && isDeepStrictEqual(execution.scope, fresh.scope) &&
          fresh.destination === instruction.destination,
        'Payout changed during dispatch');
        const { record, scope } = execution;
        const approval = await finance(tx, record.personId, scope, record.grantId);
        requirePayout(!residual || residual.grantId === approval.grantId, 'Payout command authority changed');
        until = deadline(residual?.expiresAt ? new Date(residual.expiresAt) : null,
          deadline(fresh.schedulerExpiresAt, approval.expiresAt));
        const sentAt = clock();
        requireCurrent(until, sentAt);
        if (residual) await verifyResidualSend(tx, scope, attemptId, sentAt);
        await execution.append(sent(record, scope), sentAt);
        await assertJob(tx, job, instruction);
        requirePayout(unchanged(), 'Prior payout evidence changed during dispatch');
        // After the last SQL wait either expired grant rolls back the marker.
        requireCurrent(until, clock());
      }), () => {
        // The fake also checks synchronously after COMMIT, before acceptance.
        requireCurrent(until, clock());
        return unchanged();
      });
    }
    const attempt = await reconcileAttempt(attemptId, { job, lease });
    if (attempt.status === 'sent' || (attempt.status === 'failed' && !attempt.returnRef)) {
      throw new RetryLater('Payout awaiting confirmation', 30_000);
    }
  };

  return { hold, read,
    queue: (personId: string, input: PayoutCommand, original?: BoundPayoutGrant) => enqueue(personId, input, original, false),
    queueResidual: (personId: string, input: PayoutCommand, original?: BoundPayoutGrant) => enqueue(personId, input, original, true),
    reconcile: (personId: string, attemptId: string) => reconcileAttempt(attemptId, { personId }),
    handlers: { 'payout.send': handler },
  };
}
