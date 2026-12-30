import { isSandboxEnvironment } from '../config';
import { withTx, type Pool, type Queryable, type Tx } from '../db/pool';
import { fakeSandboxEnabled } from '../sandbox/offset-clock';
import type { Deps } from './deps';
import { allowedSubscriptionKinds, subscriptionHandlers } from './subscriptions';

export interface Job {
  id: string;
  kind: string;
  operationKey: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  dueAt: Date;
  /** Set by claimJobs. Finishing, failing or renewing requires the current token, so a worker that lost its lease cannot overwrite a newer claim (A11). */
  leaseToken?: string;
}

export interface JobLease {
  /** External-effect preflight only. Follow it with a provider operation keyed by job.operationKey, never the lease token.
   * This short check does not guard a later local SQL write; use withLease for that write. */
  assertLease(): Promise<void>;
  /** Local writes only: ownership re-check and callback share the same locked PostgreSQL transaction.
   * Never call an external provider inside this transaction. */
  withLease<T>(write: (tx: Tx) => Promise<T>): Promise<T>;
}

export type JobHandler = (job: Job, deps: Deps, lease: JobLease) => Promise<void>;

export class LeaseLost extends Error {
  readonly code = 'lease_lost';
  constructor() { super('job lease is no longer owned'); this.name = 'LeaseLost'; }
}

async function assertLeaseInTransaction(tx: Tx, job: Job, now: Date): Promise<void> {
  if (!job.leaseToken) throw new LeaseLost();
  const result = await tx.query(
    `SELECT id FROM jobs WHERE id = $1 AND status = 'leased' AND lease_token = $2
     AND lease_expires_at > $3 FOR UPDATE`,
    [job.id, job.leaseToken, now],
  );
  if (result.rowCount !== 1) throw new LeaseLost();
}

function leaseFor(deps: Deps, job: Job): JobLease {
  const withLease = <T>(write: (tx: Tx) => Promise<T>): Promise<T> => withTx(deps.pool, async tx => {
    await assertLeaseInTransaction(tx, job, deps.clock.now());
    return write(tx);
  });
  return { withLease, assertLease: () => withLease(async () => undefined) };
}

/** Throw from a handler to retry later without treating it as a crash. */
export class RetryLater extends Error {
  constructor(reason: string, readonly delayMs?: number) { super(reason); }
}

/** Jobs that call providers, including webhook processing, which re-reads payment state from the provider. A fenced worker (restore drill) never claims them. */
export const EXTERNAL_EFFECT_JOB_KINDS = ['payment.start', 'payment.reconcile', 'refund.send', 'provider_event.process', 'payout.send'] as const;

// Only audited local database jobs are eligible on a restored copy. Future job kinds are held by default.
const RESTORE_LOCAL_JOB_KINDS = ['order.release_buffer', 'checkout.admit', 'order.response_expiry', 'order.retry_expiry'] as const;

const PROJECTION_JOB_KINDS = ['tier.qualify', 'tier.close', 'trust.refresh', 'trust.sweep'] as const;

async function excludedProjections(deps: Deps, handlers: Record<string, JobHandler>): Promise<readonly string[]> {
  if (!fakeSandboxEnabled(deps.config)) return PROJECTION_JOB_KINDS;
  const missing = PROJECTION_JOB_KINDS.filter(kind => !Object.hasOwn(handlers, kind) || typeof handlers[kind] !== 'function');
  if (missing.length === PROJECTION_JOB_KINDS.length) return missing;
  // Match the registry's execution guard. Restore must never load this adapter.
  const { FakePaymentProvider } = await import('../modules/payments/fake-provider');
  return deps.payments instanceof FakePaymentProvider ? missing : PROJECTION_JOB_KINDS;
}

const JOB_COLUMNS = `id, kind, operation_key AS "operationKey", payload, attempts, max_attempts AS "maxAttempts", due_at AS "dueAt", lease_token AS "leaseToken"`;

export async function enqueueJob(db: Queryable, input: {
  kind: string; operationKey: string; payload: Record<string, unknown>; dueAt: Date; now: Date; maxAttempts?: number;
}): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO jobs (kind, operation_key, payload, status, due_at, max_attempts, created_at, updated_at)
     VALUES ($1, $2, $3, 'ready', $4, $5, $6, $6) ON CONFLICT (operation_key) DO NOTHING`,
    [input.kind, input.operationKey, JSON.stringify(input.payload), input.dueAt, input.maxAttempts ?? 8, input.now],
  );
  return r.rowCount === 1;
}

export async function claimJobs(pool: Pool, input: {
  now: Date; limit?: number; leaseMs?: number; excludeKinds?: readonly string[]; includeKinds?: readonly string[];
  allowCaseRefunds?: boolean;
}): Promise<Job[]> {
  return claimEligible(pool, input, []);
}

// Only runBatch can supply a verified registry and worker capability. This also
// holds future subscription kinds and expired leases on older registries.
async function claimEligible(pool: Pool, input: Parameters<typeof claimJobs>[1], subscriptions: readonly string[]): Promise<Job[]> {
  const leaseUntil = new Date(input.now.getTime() + (input.leaseMs ?? 60_000));
  const r = await pool.query<Job>(
    `UPDATE jobs SET status = 'leased', lease_expires_at = $2, lease_token = gen_random_uuid(), attempts = attempts + 1, updated_at = $1
     WHERE id IN (
       SELECT id FROM jobs
       WHERE ((status = 'ready' AND due_at <= $1) OR (status = 'leased' AND lease_expires_at <= $1))
         AND NOT (kind = ANY($4::text[]))
         AND ($5::text[] IS NULL OR kind = ANY($5::text[]))
         AND (kind NOT LIKE 'subscription.%' OR kind = ANY($7::text[]))
         AND ($6::boolean OR kind <> 'refund.send' OR NOT EXISTS (
           SELECT 1 FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id
           WHERE r.operation_key IN (jobs.operation_key, 'refund.send:' || (jobs.payload->>'refundId'))
             AND rr.remedy_key LIKE 'case-debit:%'
         ))
       ORDER BY due_at, id
       LIMIT $3
       FOR UPDATE SKIP LOCKED)
     RETURNING ${JOB_COLUMNS}`,
    [input.now, leaseUntil, input.limit ?? 10, input.excludeKinds ?? [], input.includeKinds ?? null,
      input.allowCaseRefunds ?? false, subscriptions],
  );
  return r.rows.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
}

/** Only the current claim holder may finish the job. Zero rows means another worker reclaimed it: report, never overwrite (A11). */
export async function completeJob(db: Queryable, job: Pick<Job, 'id' | 'leaseToken'>, now: Date): Promise<boolean> {
  const r = await db.query(
    `UPDATE jobs SET status = 'done', lease_expires_at = NULL, lease_token = NULL, updated_at = $3 WHERE id = $1 AND status = 'leased' AND lease_token = $2`,
    [job.id, job.leaseToken ?? null, now]);
  return r.rowCount === 1;
}

export async function failJob(db: Queryable, job: Job, input: { now: Date; error: unknown; random?: () => number }): Promise<boolean> {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  if (job.attempts >= job.maxAttempts) {
    const r = await db.query(
      `UPDATE jobs SET status = 'dead', lease_expires_at = NULL, lease_token = NULL, last_error = $3, updated_at = $4 WHERE id = $1 AND status = 'leased' AND lease_token = $2`,
      [job.id, job.leaseToken ?? null, message, input.now]);
    return r.rowCount === 1;
  }
  const backoff = Math.min(2 ** job.attempts * 1000, 300_000) * (1 + 0.2 * (input.random ?? Math.random)());
  const delay = input.error instanceof RetryLater && input.error.delayMs !== undefined ? input.error.delayMs : backoff;
  const r = await db.query(
    `UPDATE jobs SET status = 'ready', lease_expires_at = NULL, lease_token = NULL, due_at = $3, last_error = $4, updated_at = $5 WHERE id = $1 AND status = 'leased' AND lease_token = $2`,
    [job.id, job.leaseToken ?? null, new Date(input.now.getTime() + delay), message, input.now],
  );
  return r.rowCount === 1;
}

/** Long-running handlers extend their own lease; a worker that already lost it gets false and must stop. */
export async function renewLease(db: Queryable, job: Pick<Job, 'id' | 'leaseToken'>, input: { now: Date; leaseMs: number }): Promise<boolean> {
  const r = await db.query(
    `UPDATE jobs SET lease_expires_at = $3, updated_at = $4 WHERE id = $1 AND status = 'leased' AND lease_token = $2 AND lease_expires_at > $4`,
    [job.id, job.leaseToken ?? null, new Date(input.now.getTime() + input.leaseMs), input.now]);
  return r.rowCount === 1;
}

export async function runDueJobs(deps: Deps, handlers: Record<string, JobHandler>, opts: { limit?: number; fenced?: boolean } = {}): Promise<number> {
  return runBatch(deps, handlers, opts, false);
}

async function runBatch(deps: Deps, handlers: Record<string, JobHandler>,
  opts: { limit?: number; fenced?: boolean }, drain: boolean): Promise<number> {
  // Only fake sandbox workers can dispatch payouts. Filter before LIMIT and lease acquisition
  // so other workers neither spend a payout attempt nor crowd out unrelated jobs.
  const fakeSandbox = deps.config.PAYMENT_PROVIDER === 'fake' && isSandboxEnvironment(deps.config.APP_ENV);
  // Only an isolated, hand-built test driver drains without a worker policy.
  // This exercises missing-guard rejection in the handler. Every runtime
  // (including HTTP drains) supplies a policy, even with the feature off.
  const driver = drain && deps.config.APP_ENV === 'test' && deps.config.SANDBOX_CASE_REFUNDS === undefined
    && !('canClaimCaseRefunds' in deps);
  const excluded = opts.fenced ? EXTERNAL_EFFECT_JOB_KINDS : fakeSandbox ? [] : ['payout.send'];
  // A provider-only fence still permits local projections on a compatible worker.
  const projections = await excludedProjections(deps, handlers);
  const subscriptions = opts.fenced ? [] : await allowedSubscriptionKinds(deps, handlers);
  const jobs = await claimEligible(deps.pool, {
    now: deps.clock.now(),
    limit: opts.limit ?? 20,
    excludeKinds: [...excluded, ...projections],
    includeKinds: deps.config.RESTORE_FENCE === '1' ? RESTORE_LOCAL_JOB_KINDS : undefined,
    allowCaseRefunds: fakeSandbox && (deps.canClaimCaseRefunds?.() ?? driver),
  }, subscriptions);
  for (const job of jobs) {
    // A11: a batch can outlive a lease. Confirm this worker still owns the job before doing anything with it.
    if (!(await renewLease(deps.pool, job, { now: deps.clock.now(), leaseMs: 60_000 }))) continue;
    try {
      // Never invoke a registry replacement installed during a lease wait.
      const handler = job.kind.startsWith('subscription.') ? subscriptionHandlers[job.kind] : handlers[job.kind];
      if (!handler) throw new Error(`no handler registered for job kind ${job.kind}`);
      await handler(job, deps, leaseFor(deps, job));
      // false: the lease expired and another worker owns this job now. Its outcome stays with that worker (A11).
      await completeJob(deps.pool, job, deps.clock.now());
    } catch (error) {
      if (error instanceof LeaseLost) continue; // The replacement owner controls the outcome; do not requeue its job.
      await failJob(deps.pool, job, { now: deps.clock.now(), error });
    }
  }
  return jobs.length;
}

export async function drainJobs(deps: Deps, handlers: Record<string, JobHandler>, opts: { maxRounds?: number; fenced?: boolean } = {}): Promise<number> {
  let total = 0;
  for (let round = 0; round < (opts.maxRounds ?? 25); round += 1) {
    const processed = await runBatch(deps, handlers, { fenced: opts.fenced }, true);
    total += processed;
    if (processed === 0) break;
  }
  return total;
}
