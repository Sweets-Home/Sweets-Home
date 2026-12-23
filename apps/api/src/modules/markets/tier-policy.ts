import { localTimeWithOffset } from '@sah/domain';
import type { Queryable, Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import type { Clock } from '../../platform/clock';
import { err } from '../../platform/errors';
import { enqueueJob, LeaseLost, renewLease, type JobHandler } from '../../platform/jobs';
import { notifyOnce } from '../../platform/notifications';
import { appendOutbox } from '../../platform/outbox';
import { loadActor, lockActorAuthority, requireAnyRole, type Actor } from '../identity/actor';
import type { AuthorizeStaff } from '../operations/approvals';

export const TIER_SCOPES = ['local_area', 'region', 'country', 'global'] as const; // most specific first (D3)
export type TierScope = (typeof TIER_SCOPES)[number];
export type Thresholds = [number, number];

/** A policy as it applies in one market, with the instant it starts there. */
export interface AppliedPolicy {
  policyId: string; scope: TierScope; version: number; thresholds: Thresholds; effectiveAt: Date; timezone: string;
}

const ADMINISTRATORS = ['ADM', 'OWN'] as const;
const NOTICE_BATCH = 200;

// Which markets a scope covers. A local area is one market. A region is written with its country, for example US-MD.
const COVERS = `(CASE p.scope_type WHEN 'global' THEN p.scope_id = 'global' WHEN 'country' THEN p.scope_id = m.country
  WHEN 'region' THEN p.scope_id = m.country || '-' || m.region ELSE p.scope_id = m.id::text END)`;
// A scheduled change starts at each market's own Monday midnight. An immediate exception is one instant everywhere.
const STARTS = `(CASE WHEN p.immediate_exception THEN p.effective_at
  ELSE (p.effective_at AT TIME ZONE p.timezone) AT TIME ZONE m.timezone END)`;

/** Every policy that covers the market, oldest start first. */
async function marketPolicies(db: Queryable, marketId: string): Promise<AppliedPolicy[]> {
  const { rows } = await db.query<AppliedPolicy>(
    `SELECT p.id AS "policyId", p.scope_type AS scope, p.version, ARRAY[p.first_threshold, p.second_threshold] AS thresholds,
       ${STARTS} AS "effectiveAt", m.timezone
     FROM tier_policies p JOIN markets m ON ${COVERS} WHERE m.id = $1 ORDER BY "effectiveAt", p.version`, [marketId]);
  return rows;
}

/** The narrowest scope that has started wins; inside one scope, the latest start wins. */
function pick(policies: AppliedPolicy[], at: Date): AppliedPolicy | null {
  for (const scope of TIER_SCOPES) {
    const started = policies.filter((p) => p.scope === scope && p.effectiveAt <= at);
    if (started.length) return started[started.length - 1];
  }
  return null;
}

/**
 * The policy in force in a market at an instant. Confirmed orders keep the policy they recorded; use this for new decisions.
 * Null means no policy was ever published, which callers must treat as missing configuration.
 */
export async function governingPolicy(db: Queryable, marketId: string, at: Date): Promise<AppliedPolicy | null> {
  return pick(await marketPolicies(db, marketId), at);
}

/** The policy and the counts in force just before it starts (not those of another change starting then), or null where a narrower scope keeps its own counts. */
function changeFrom(policies: AppliedPolicy[], policyId: string): { policy: AppliedPolicy; previous: Thresholds | null } | null {
  const policy = policies.find((p) => p.policyId === policyId);
  if (!policy || pick(policies, policy.effectiveAt)?.policyId !== policyId) return null;
  return { policy, previous: pick(policies.filter((p) => p.effectiveAt < policy.effectiveAt), policy.effectiveAt)?.thresholds ?? null };
}

interface ScopeMarket { marketId: string; name: string; timezone: string }
async function scopeMarkets(db: Queryable, scope: TierScope, scopeId: string): Promise<ScopeMarket[]> {
  const { rows } = await db.query<ScopeMarket>(
    `SELECT m.id AS "marketId", m.name, m.timezone FROM markets m
     JOIN (SELECT $1::text AS scope_type, $2::text AS scope_id) p ON ${COVERS} ORDER BY m.id`, [scope, scopeId]);
  return rows;
}

/** A grant for one market covers only that local area. Wider scopes need a platform grant, since markets can join them. */
function requireScope(actor: Actor, scope: TierScope, scopeId: string): void {
  requireAnyRole(actor, ADMINISTRATORS, scope === 'local_area' ? scopeId : null);
}

/** Do not pin grants ahead of the command or scope locks. Recheck at the write, error and receipt boundaries. */
export async function policyAuthority(tx: Tx, personId: string, scope: TierScope, scopeId: string, clock: Clock, initial = false) {
  const now = clock.now();
  const access = initial ? { actor: await loadActor(tx, personId, now), now }
    : await lockActorAuthority(tx, personId, () => clock.now());
  requireScope(access.actor, scope, scopeId);
  return access;
}

export const tierScopeLockKey = (scope: TierScope, scopeId: string) => `tier-policy:${scope}:${scopeId}`;

/** Scheduled changes start on a Monday that is still ahead in every covered market. */
async function startOf(tx: Tx, markets: ScopeMarket[], input: { effectiveAt?: Date; immediateException: boolean }, now: Date) {
  const zones = [...new Set(markets.map((m) => m.timezone))];
  const timezone = zones.length === 1 ? zones[0] : 'UTC'; // only a label for the local Monday when markets differ
  if (input.immediateException) {
    const effectiveAt = input.effectiveAt ?? now;
    if (effectiveAt < now) throw err.invalid('tier_policy_in_past');
    return { effectiveAt, timezone };
  }
  const { rows: [r] } = await tx.query<{ effectiveAt: Date; monday: boolean; ahead: boolean }>(
    `WITH chosen AS (
       SELECT COALESCE($1::timestamptz AT TIME ZONE $2,
         (SELECT max(date_trunc('week', $3::timestamptz AT TIME ZONE z)) + INTERVAL '7 days' FROM unnest($4::text[]) AS z)) AS local)
     SELECT local AT TIME ZONE $2 AS "effectiveAt", local = date_trunc('week', local) AS monday,
       (SELECT bool_and(local AT TIME ZONE z > $3::timestamptz) FROM unnest($4::text[]) AS z) AS ahead FROM chosen`,
    [input.effectiveAt ?? null, timezone, now, zones]);
  if (!r.monday) throw err.invalid('tier_policy_not_monday', { timezone });
  if (!r.ahead) throw err.invalid('tier_policy_in_past');
  return { effectiveAt: r.effectiveAt, timezone };
}

export interface PublishInput {
  scope: TierScope; scopeId: string; thresholds: Thresholds; effectiveAt?: Date; immediateException: boolean;
  expectedVersion: number; reason: string;
}

/** Publishes one immutable version. Commission rates are not part of a policy and cannot be set here. */
export async function publishTierPolicy(tx: Tx, authorize: AuthorizeStaff, input: PublishInput) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [tierScopeLockKey(input.scope, input.scopeId)]);
  const { actor, now } = await authorize();
  requireScope(actor, input.scope, input.scopeId);

  const markets = await scopeMarkets(tx, input.scope, input.scopeId);
  if (!markets.length) throw err.notFound('tier_scope_not_found');
  const { rows: [latest] } = await tx.query<{ id: string; version: number; thresholds: Thresholds }>(
    `SELECT id, version, ARRAY[first_threshold, second_threshold] AS thresholds FROM tier_policies
     WHERE scope_type = $1 AND scope_id = $2 ORDER BY version DESC LIMIT 1`, [input.scope, input.scopeId]);
  const currentVersion = latest?.version ?? 0;
  if (currentVersion !== input.expectedVersion) throw err.conflict('tier_policy_changed', { currentVersion });

  const { effectiveAt, timezone } = await startOf(tx, markets, input, now);
  // The label's zone can change as markets join a scope, so scheduled starts are compared by local date.
  const taken = await tx.query(
    `SELECT 1 FROM tier_policies WHERE scope_type = $1 AND scope_id = $2 AND (effective_at = $3::timestamptz
       OR (NOT immediate_exception AND NOT $5 AND effective_at AT TIME ZONE timezone = $3::timestamptz AT TIME ZONE $4))`,
    [input.scope, input.scopeId, effectiveAt, timezone, input.immediateException]);
  if (taken.rowCount) throw err.conflict('tier_policy_time_taken', { currentVersion });

  const marketId = input.scope === 'local_area' ? input.scopeId : null;
  const version = currentVersion + 1;
  // A wider policy covers several agreements, so each maker's notice records the agreement of its own market.
  const { rows: [{ id: policyId }] } = await tx.query<{ id: string }>(
    `INSERT INTO tier_policies (scope_type, scope_id, version, first_threshold, second_threshold, effective_at, timezone,
       immediate_exception, author_id, reason, agreement_version_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
       (SELECT id FROM agreement_versions WHERE market_id = $11 ORDER BY published_at DESC, id DESC LIMIT 1), $12) RETURNING id`,
    [input.scope, input.scopeId, version, ...input.thresholds, effectiveAt, timezone, input.immediateException,
      actor.personId, input.reason, marketId, now]);

  const after = { scope: input.scope, scopeId: input.scopeId, version, thresholds: input.thresholds, effectiveAt, timezone, immediateException: input.immediateException };
  await recordAudit(tx, {
    actorId: actor.personId, action: 'tier_policy.published', subjectType: 'tier_policy', subjectId: policyId, marketId,
    before: latest && { policyId: latest.id, version: latest.version, thresholds: latest.thresholds }, after, reason: input.reason, at: now,
  });
  await appendOutbox(tx, {
    eventType: 'tier_policy.published', aggregateType: 'tier_policy', aggregateId: policyId, aggregateVersion: version, marketId,
    payload: after, occurredAt: now,
  });
  await enqueueJob(tx, { kind: 'tier_policy.notify', operationKey: `tier_policy.notify:${policyId}`, payload: { policyId }, dueAt: now, now });

  const affected = [];
  for (const market of markets) {
    const change = changeFrom(await marketPolicies(tx, market.marketId), policyId);
    if (change) affected.push({ ...market, effectiveAt: change.policy.effectiveAt, effectiveLocal: localTimeWithOffset(change.policy.effectiveAt, market.timezone), previous: change.previous });
  }
  return { policyId, version, effectiveAt, timezone, markets: affected };
}

/** History for the people who may change this scope, with the markets a change would reach. */
export async function listTierPolicies(tx: Tx, actor: Actor, scope: TierScope, scopeId: string, clock: Clock) {
  requireScope(actor, scope, scopeId);
  const markets = await scopeMarkets(tx, scope, scopeId);
  const { rows: policies } = await tx.query<{ version: number }>(
    `SELECT id AS "policyId", version, ARRAY[first_threshold, second_threshold] AS thresholds, effective_at AS "effectiveAt", timezone,
       immediate_exception AS "immediateException", author_id AS "authorId", reason, created_at AS "createdAt"
     FROM tier_policies WHERE scope_type = $1 AND scope_id = $2 ORDER BY version DESC LIMIT 100`, [scope, scopeId]);
  await policyAuthority(tx, actor.personId, scope, scopeId, clock);
  if (!markets.length) throw err.notFound('tier_scope_not_found');
  return { scope, scopeId, currentVersion: policies[0]?.version ?? 0, policies, markets };
}

/** What governs this maker's market now and each later change that will reach it. Authors are not disclosed. */
export async function makerTierPolicy(db: Queryable, maker: { id: string; marketId: string }, now: Date) {
  const policies = await marketPolicies(db, maker.marketId);
  const { rows } = await db.query<{ policyId: string; noticeAt: Date }>(
    `SELECT policy_id AS "policyId", min(created_at) AS "noticeAt" FROM policy_notices WHERE maker_id = $1 GROUP BY policy_id`, [maker.id]);
  const noticed = new Map(rows.map((r) => [r.policyId, r.noticeAt]));
  const shown = (p: AppliedPolicy) => ({ ...p, effectiveLocal: localTimeWithOffset(p.effectiveAt, p.timezone), noticeAt: noticed.get(p.policyId) ?? null });

  const current = pick(policies, now);
  const scheduled: AppliedPolicy[] = [];
  for (const policy of policies.filter((p) => p.effectiveAt > now)) {
    const next = pick(policies, policy.effectiveAt);
    if (next === policy && next.policyId !== (scheduled.at(-1) ?? current)?.policyId) scheduled.push(next);
  }
  const upcoming = scheduled.map(shown);
  const inForce = current && shown(current);
  return { current: inForce, scheduled: upcoming, noticeAt: (upcoming[0] ?? inForce)?.noticeAt ?? null };
}

/**
 * One notice per affected maker, however often the event is delivered. Batches commit separately, so a retry continues with
 * the makers still waiting and never touches the policy.
 */
export const handleTierPolicyNotices: JobHandler = async (job, deps, lease) => {
  const policyId = String(job.payload.policyId);
  const { rows: [policy] } = await deps.pool.query<{ scope: TierScope; scopeId: string }>(
    'SELECT scope_type AS scope, scope_id AS "scopeId" FROM tier_policies WHERE id = $1', [policyId]);
  if (!policy) throw new Error('tier policy for notice not found');
  for (const market of await scopeMarkets(deps.pool, policy.scope, policy.scopeId)) {
    let written: number;
    do {
      written = await lease.withLease(async (tx) => {
        const change = changeFrom(await marketPolicies(tx, market.marketId), policyId);
        if (!change) return 0;
        const { rows: makers } = await tx.query<{ id: string; personId: string; agreementVersion: string | null }>(
          `SELECT k.id, k.person_id AS "personId",
             (SELECT a.version FROM agreement_versions a WHERE a.market_id = k.market_id ORDER BY a.published_at DESC, a.id DESC LIMIT 1) AS "agreementVersion"
           FROM makers k WHERE k.market_id = $1
             AND NOT EXISTS (SELECT 1 FROM policy_notices n WHERE n.policy_id = $2 AND n.maker_id = k.id AND n.channel = 'in_app')
           ORDER BY k.id LIMIT ${NOTICE_BATCH}`, [market.marketId, policyId]);
        const now = deps.clock.now();
        for (const maker of makers) {
          const notificationId = await notifyOnce(tx, {
            recipientId: maker.personId, eventKey: `tier_policy:${policyId}`, kind: 'tier_policy.changed', now,
            payload: {
              policyId, scope: policy.scope, previousThresholds: change.previous, thresholds: change.policy.thresholds,
              effectiveAt: change.policy.effectiveAt, effectiveLocal: localTimeWithOffset(change.policy.effectiveAt, market.timezone),
              timezone: market.timezone, agreementVersion: maker.agreementVersion,
            },
          });
          await tx.query(
            `INSERT INTO policy_notices (policy_id, maker_id, channel, notification_id, created_at) VALUES ($1, $2, 'in_app', $3, $4)
             ON CONFLICT (policy_id, maker_id, channel) DO NOTHING`, [policyId, maker.id, notificationId, now]);
        }
        return makers.length;
      });
      if (written === NOTICE_BATCH && !(await renewLease(deps.pool, job, { now: deps.clock.now(), leaseMs: 60_000 }))) throw new LeaseLost();
    } while (written === NOTICE_BATCH);
  }
};
