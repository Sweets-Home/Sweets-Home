import { z } from 'zod';
import { withTx, type Tx } from '../../../db/pool';
import { accepted, ok, requirePerson } from '../../../http/command';
import { recordAudit } from '../../../platform/audit';
import { DomainError, err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import type { RouteModule } from '../../../routes';
import { fakeSandboxEnabled } from '../../../sandbox/offset-clock';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority } from '../../identity/actor';
import { uuid } from '../../orders/validation';
import { inspectPayout, type PayoutScope } from '../payouts';

const request = z.strictObject({
  makerId: uuid,
  runDate: z.iso.date().refine(date => !date.startsWith('0000-')),
  action: z.enum(['schedule', 'start']),
});
type Input = z.infer<typeof request>;
type Binding = { scope: PayoutScope; grantId: string; expiresAt: string | null; account: string };

function checkRuntime(deps: AppDeps, account: string) {
  if (!fakeSandboxEnabled(deps.config) || deps.payments.name !== 'fake' || deps.payments.environment !== 'test'
    || !account || account !== deps.payments.account) throw err.unavailable('payout_run_unavailable');
}

async function authorize(tx: Tx, deps: AppDeps, personId: string, makerId: string, prior?: Binding): Promise<Binding> {
  const { rows: [maker] } = await tx.query<{ marketId: string }>(
    `SELECT k.market_id AS "marketId" FROM makers k JOIN markets m ON m.id=k.market_id
     WHERE k.id=$1 AND m.currency='USD' AND m.currency_exponent=2 FOR SHARE OF k,m`, [makerId]);
  const { actor, now } = await lockActorAuthority(tx, personId, () => deps.clock.now());
  const grant = maker && actor.grants.find(g => g.role === 'FIN' && (!g.marketId || g.marketId === maker.marketId)
    && (!prior || g.id === prior.grantId));
  if (!grant || (prior && (prior.scope.marketId !== maker.marketId || prior.scope.makerId !== makerId))
    || (prior?.expiresAt && !(now < new Date(prior.expiresAt)))) {
    throw err.notFound('payout_run_not_found');
  }
  const account = prior?.account ?? deps.payments.account;
  checkRuntime(deps, account);
  const expiresAt = prior ? prior.expiresAt : grant.expiresAt?.toISOString() ?? null;
  return { scope: { makerId, marketId: maker.marketId, currency: 'USD' }, grantId: grant.id, expiresAt, account };
}

// The bridge commits schedule and queue separately. Bind the caller's key
// before either commit so a lost reply cannot retarget the next request.
// Release this connection before entering the bridge, even under contention.
async function bindRequest(deps: AppDeps, personId: string, key: string, input: Input) {
  return withTx(deps.pool, async tx => {
    const current = (prior?: Binding) => authorize(tx, deps, personId, input.makerId, prior);
    const result = await runIdempotent(tx, {
      actorId: personId, verb: 'payout.run.request', key, body: input, now: deps.clock.now(),
    }, async () => ok(await current())).catch(async (error: unknown) => {
      if (error instanceof DomainError) await current();
      throw error;
    });
    return current(result.body as Binding);
  });
}

async function requireDue(deps: AppDeps, scope: PayoutScope, runDate: string) {
  const { rows: [sealed] } = await deps.pool.query<{ runAt: Date }>(
    `SELECT run_at AS "runAt" FROM payout_batches
       WHERE maker_id=$1 AND market_id=$2 AND currency=$3 AND run_date=$4`,
    [scope.makerId, scope.marketId, scope.currency, runDate]);
  // An early start must not silently reserve a future batch. At the exact
  // run instant both bridge windows are open. Later starts need a prior seal.
  const { runAt } = sealed ?? await withTx(deps.pool, tx =>
    inspectPayout(tx, scope, runDate, () => deps.clock.now(), deps.payments.account));
  if (deps.clock.now() < runAt) throw err.conflict('payout_not_due');
}

async function startOrSchedule(deps: AppDeps, personId: string, binding: Binding, input: Input) {
  const { scope, account } = binding;
  const [{ FakePayoutProvider }, { sandboxBatchPayouts }] = await Promise.all([
    import('../execution/fake'), import('../execution/bridge'),
  ]);
  const bridge = sandboxBatchPayouts(deps, new FakePayoutProvider(account));
  const original = { grantId: binding.grantId, expiresAt: binding.expiresAt ? new Date(binding.expiresAt) : null };
  if (input.action === 'start') await requireDue(deps, scope, input.runDate);
  const batch = await bridge.schedule(personId, scope, input.runDate, undefined, original);
  if (!batch || batch.offsetRef || batch.offsetMinor) throw err.conflict('payout_not_eligible');

  // One server-generated UUID per sealed batch. The initial operation is
  // payout.send:<batch UUID> regardless of HTTP keys. No replacement path.
  const attemptId = batch.batchId;
  if (input.action === 'start') {
    if (deps.clock.now() < batch.runAt) throw err.conflict('payout_not_due');
    const queued = await deps.pool.query(
      'SELECT 1 FROM payout_execution_commands WHERE allocation_id=$1 AND replaces IS NULL', [batch.batchId]);
    if (!queued.rowCount) await bridge.queue(personId, { allocationId: batch.batchId, attemptId, replaces: null }, original);
  }

  return withTx(deps.pool, async tx => {
    // Distinct HTTP keys for the same operation converge on one immutable
    // receipt and one audit event. A receipt describes the command only.
    const result = await runIdempotent(tx, {
      actorId: personId, verb: 'payout.run.' + input.action, key: batch.batchId, body: { input, binding }, now: deps.clock.now(),
    }, async () => {
      const receipt = { ...scope, batchId: batch.batchId, runDate: batch.runDate, netMinor: batch.netMinor,
        cutoffAt: batch.cutoffAt.toISOString(), scheduledAt: batch.scheduledAt.toISOString(), runAt: batch.runAt.toISOString() };
      let queuedAt: Date | undefined;
      if (input.action === 'start') {
        const { rows: [proof] } = await tx.query<{ queuedAt: Date }>(
          `SELECT c.queued_at AS "queuedAt" FROM payout_execution_commands c
           JOIN payout_executions e ON e.allocation_id=c.allocation_id
           WHERE c.allocation_id=$1 AND c.attempt_id=$1 AND c.replaces IS NULL
             AND c.person_id=$2 AND c.grant_id=$3 AND e.account=$4 AND e.amount_minor=$5
             AND e.maker_id=$6 AND e.market_id=$7 AND e.currency='USD' AND e.run_at=$8`,
          [batch.batchId, personId, binding.grantId, account, batch.netMinor, scope.makerId, scope.marketId, batch.runAt]);
        if (!proof) throw err.conflict('payout_run_conflict');
        queuedAt = proof.queuedAt;
      }
      const state = queuedAt ? 'queued' : 'scheduled';
      await recordAudit(tx, { actorId: personId, action: 'payout.' + state, subjectType: 'payout_batch',
        subjectId: batch.batchId, marketId: scope.marketId, after: { ...receipt, grantId: binding.grantId }, at: deps.clock.now() });
      return queuedAt ? accepted({ ...receipt, state, attemptId, queuedAt: queuedAt.toISOString() }) : ok({ ...receipt, state });
    });
    await authorize(tx, deps, personId, input.makerId, binding);
    return result;
  });
}

export const payoutRunRoutes: RouteModule = (app, deps) => {
  app.post('/v1/ops/payout-runs', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const personId = requirePerson(req);
    checkRuntime(deps, deps.payments.account);
    const { FakePaymentProvider } = await import('../../payments/fake-provider');
    if (!(deps.payments instanceof FakePaymentProvider)) throw err.unavailable('payout_run_unavailable');
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 200 || key.includes(',')) {
      throw err.invalid('idempotency_key_required');
    }
    z.strictObject({}).parse(req.query);
    const input = request.parse(req.body);
    const binding = await bindRequest(deps, personId, key, input);
    const result = await startOrSchedule(deps, personId, binding, input).catch(async (error: unknown) => {
      // A blocked source lookup or rejected queue must not disclose a
      // private business result after the actor loses access.
      await withTx(deps.pool, tx => authorize(tx, deps, personId, input.makerId, binding));
      if (error instanceof DomainError) throw error;
      if (error instanceof Error && !('code' in error)) throw err.conflict('payout_review_required');
      throw err.unavailable('payout_run_unavailable');
    });
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  });
};
