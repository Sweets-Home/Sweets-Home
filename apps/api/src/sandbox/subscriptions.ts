import { randomUUID } from 'node:crypto';
import type { Tx } from '../db/pool';
import { jobHandlers } from '../jobs/registry';
import { provisionBasic } from '../modules/orders/subscription-entitlements/facts';
import { recordAudit } from '../platform/audit';
import { drainJobs } from '../platform/jobs';
import { queueSubscriptionSweep, requireWorker } from '../platform/subscriptions';
import type { AppDeps } from '../worker-deps';
import { CATALOG_IDS, SANDBOX_IDS, seedTierPolicies, seedWorld } from './seed';
import { OffsetClock } from './offset-clock';

/** Synthetic terms for an isolated run. Nothing here is an approved price, tax rate or agreement. */
export const subscriptionPolicy = {
  agreementVersion: 'sandbox-plan-v1', quote: { version: 'sandbox-quote-v1', ttlMs: 10 * 60_000, taxBps: 0 },
};

/** Stands still between explicit steps, for tests that compare exact instants. Enrollment does not need it. */
export const steppedClock = (start: string) => new OffsetClock(new Date(start), () => 0);

/** The ordinary synthetic world, plus both makers' recorded Basic plan and one offer Admin. */
export async function seedSubscriptionWorld(tx: Tx): Promise<void> {
  await seedWorld(tx);
  await seedTierPolicies(tx);
  const { people } = SANDBOX_IDS;
  const marketId = SANDBOX_IDS.markets.pilot;
  for (const [makerId, actorId] of [[CATALOG_IDS.makers.a, people.makerA], [CATALOG_IDS.makers.b, people.makerB]]) {
    const { rows: [{ at }] } = await tx.query<{ at: Date }>('SELECT created_at AS at FROM makers WHERE id=$1', [makerId]);
    await recordAudit(tx, { actorId, action: 'maker.draft_created', subjectType: 'maker', subjectId: makerId, marketId, at });
    await provisionBasic(tx, makerId, marketId, at);
  }
  await tx.query(`INSERT INTO role_grants(person_id,role,granted_at) SELECT person_id,'ADM',min(granted_at)
    FROM role_grants WHERE person_id=$1 GROUP BY person_id`, [people.founderA]);
}

/**
 * The only hook that turns subscriptions on. It is never called by a server or
 * worker start, and it refuses unless this run owns the database and the
 * provider is the fake. Returns the matching off switch and job pass.
 */
export async function enableIsolatedSubscriptions(deps: AppDeps) {
  const { FakeSubscriptionGateway } = await import('../modules/payments/fake-provider');
  const worker = { version: 'sandbox-v1' as const, policy: subscriptionPolicy, gateway: new FakeSubscriptionGateway(deps.clock) };
  await requireWorker({ ...deps, subscriptionWorker: worker }, deps.pool);
  deps.subscriptionWorker = worker;
  return {
    disable() { deps.subscriptionWorker = undefined; },
    enable() { deps.subscriptionWorker = worker; },
    /** One complete pass over due subscription work. */
    async work() {
      await queueSubscriptionSweep(deps, randomUUID(), 25);
      return drainJobs(deps, jobHandlers, { maxRounds: 60 });
    },
  };
}
