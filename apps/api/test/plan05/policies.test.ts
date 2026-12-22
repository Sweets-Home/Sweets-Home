import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { getMakerReadiness } from '../../src/modules/catalog/readiness';
import { governingPolicy, tierScopeLockKey } from '../../src/modules/markets/tier-policy';
import { LeaseLost, runDueJobs, type Job } from '../../src/platform/jobs';
import { FakeClock } from '../../src/platform/clock';
import { api, drain, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, seedTierPolicies } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const PILOT = SANDBOX_IDS.markets.pilot;
const LONDON = SANDBOX_IDS.markets.london;
const NOW = '2026-12-07T15:00:00.000Z'; // Monday 10:00 in New York
const NEXT_MONDAY = '2026-12-14T05:00:00.000Z';
const FOLLOWING_MONDAY = '2026-12-21T05:00:00.000Z';

describe('P05-02 scoped threshold policies', () => {
  let sb: Sandbox;
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: NOW }));
    await withTx(sb.deps.pool, seedTierPolicies);
  });
  afterEach(async () => { await sb.app.close(); });

  const clock = () => sb.deps.clock as FakeClock;
  const publish = (who: string | null, over: Record<string, unknown> = {}, opts: { idempotencyKey?: string } = {}) => api(sb, who, 'POST', '/v1/ops/tier-policies', {
    scope: 'region', scopeId: 'US-MD', thresholds: [4, 7], expectedVersion: 0, reason: 'pilot', ...over,
  }, opts);
  const grant = async (personId: string, role: string, marketId: string | null, over: { expiresAt?: string } = {}) => {
    const { rows } = await sb.deps.pool.query(
      `INSERT INTO role_grants (person_id, role, market_id, granted_at, expires_at) VALUES ($1, $2, $3, '2026-01-01', $4) RETURNING id`,
      [personId, role, marketId, over.expiresAt ?? null]);
    return rows[0].id as string;
  };
  const governs = async (marketId: string, at: string) => (await governingPolicy(sb.deps.pool, marketId, new Date(at)))?.thresholds;
  const notices = async () => (await sb.deps.pool.query(
    `SELECT n.policy_id, n.maker_id, m.kind, m.payload, m.recipient_id FROM policy_notices n JOIN notifications m ON m.id = n.notification_id ORDER BY m.created_at, n.maker_id`)).rows;

  it('starts from the approved 3 and 5 counts everywhere', async () => {
    expect(await governs(PILOT, NOW)).toEqual([3, 5]);
    expect(await governs(LONDON, NOW)).toEqual([3, 5]);
    const mine = await api(sb, P.makerA, 'GET', '/v1/maker/tier-policy');
    expect(mine.status).toBe(200);
    expect(mine.body).toMatchObject({ current: { scope: 'global', version: 1, thresholds: [3, 5] }, scheduled: [], noticeAt: null });
  });

  it('refuses thresholds that are not increasing positive whole numbers, and any attempt to set a rate', async () => {
    for (const thresholds of [[0, 5], [5, 5], [7, 4], [3.5, 5], [-1, 5], [3], [3, 5, 8], ['3', 5]]) {
      expect((await publish(P.founderA, { thresholds })).status, JSON.stringify(thresholds)).toBe(422);
    }
    for (const extra of [{ bps: 1200 }, { rates: [1600, 1500, 1400] }, { commissionBps: 0 }]) expect((await publish(P.founderA, extra)).status).toBe(422);
    expect((await publish(P.founderA, { reason: '  ' })).status).toBe(422);
    expect((await sb.deps.pool.query('SELECT count(*)::int AS n FROM tier_policies')).rows[0].n).toBe(1);
  });

  it('requires an administrator or owner whose grant covers the whole scope', async () => {
    expect((await publish(null)).status).toBe(401);
    for (const who of [P.support, P.makerA, P.buyer1]) expect((await publish(who)).status).toBe(403);
    await grant(P.support, 'ADM', PILOT);
    expect((await publish(P.support)).status).toBe(403); // a region can hold other markets
    expect((await publish(P.support, { scope: 'global', scopeId: 'global' })).status).toBe(403);
    expect((await publish(P.support, { scope: 'local_area', scopeId: LONDON })).status).toBe(403);
    expect((await api(sb, P.support, 'GET', `/v1/ops/tier-policies?scope=local_area&scopeId=${LONDON}`)).status).toBe(403);
    expect((await publish(P.support, { scope: 'local_area', scopeId: PILOT })).status).toBe(201);
    expect((await publish(P.founderA, { scope: 'local_area', scopeId: randomUUID() })).status).toBe(404);
    expect((await publish(P.founderA, { scope: 'region', scopeId: 'US-ZZ' })).status).toBe(404);
    expect((await publish(P.founderA, { scope: 'region', scopeId: 'MD' })).status).toBe(404);
  });

  it('starts next Monday by default, in the market’s own time', async () => {
    const r = await publish(P.founderA);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ version: 1, effectiveAt: NEXT_MONDAY, markets: [{ marketId: PILOT, effectiveAt: NEXT_MONDAY, effectiveLocal: '2026-12-14T00:00-05:00', previous: [3, 5] }] });
    expect(await governs(PILOT, '2026-12-14T04:59:59.999Z')).toEqual([3, 5]);
    expect(await governs(PILOT, NEXT_MONDAY)).toEqual([4, 7]);
    expect(await governs(LONDON, NEXT_MONDAY)).toEqual([3, 5]);
    expect((await publish(P.founderA, { expectedVersion: 1, effectiveAt: '2026-12-16T05:00:00.000Z' })).body.error.code).toBe('tier_policy_not_monday');
    expect((await publish(P.founderA, { expectedVersion: 1, effectiveAt: '2026-12-07T05:00:00.000Z' })).body.error.code).toBe('tier_policy_in_past');
  });

  it('applies a worldwide change at each market’s own Monday midnight', async () => {
    const r = await publish(P.founderA, { scope: 'global', scopeId: 'global', expectedVersion: 1 });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(await governs(LONDON, '2026-12-13T23:59:59.999Z')).toEqual([3, 5]);
    expect(await governs(LONDON, '2026-12-14T00:00:00.000Z')).toEqual([4, 7]);
    expect(await governs(PILOT, '2026-12-14T04:59:59.999Z')).toEqual([3, 5]);
    expect(await governs(PILOT, NEXT_MONDAY)).toEqual([4, 7]);
  });

  it('never starts a worldwide change in a market whose Monday has already begun', async () => {
    clock().set('2026-12-14T02:00:00.000Z'); // Monday in London, still Sunday in New York
    const global = { scope: 'global', scopeId: 'global', expectedVersion: 1 };
    expect((await publish(P.founderA, { ...global, effectiveAt: '2026-12-14T00:00:00.000Z' })).body.error.code).toBe('tier_policy_in_past');
    expect((await publish(P.founderA, global)).status).toBe(201);
    expect(await governs(PILOT, '2026-12-21T04:59:59.999Z')).toEqual([3, 5]);
    expect(await governs(LONDON, '2026-12-21T00:00:00.000Z')).toEqual([4, 7]);
  });

  it('keeps Monday midnight across a daylight-saving change', async () => {
    clock().set('2027-03-10T15:00:00.000Z');
    expect((await publish(P.founderA)).body.effectiveAt).toBe('2027-03-15T04:00:00.000Z');
  });

  it('resolves local area, then region, then country, then global', async () => {
    const at = { immediateException: true };
    const steps: [string, string, [number, number], number][] = [
      ['global', 'global', [10, 20], 1], ['country', 'US', [11, 21], 0], ['region', 'US-MD', [12, 22], 0], ['local_area', PILOT, [13, 23], 0],
    ];
    for (const [scope, scopeId, thresholds, expectedVersion] of steps) {
      clock().advance(1000);
      expect((await publish(P.founderA, { scope, scopeId, thresholds, expectedVersion, ...at })).status).toBe(201);
      expect(await governs(PILOT, clock().now().toISOString())).toEqual(thresholds);
    }
    expect(await governs(LONDON, clock().now().toISOString())).toEqual([10, 20]);
    clock().advance(1000);
    const overridden = await publish(P.founderA, { scope: 'region', scopeId: 'US-MD', thresholds: [2, 3], expectedVersion: 1, ...at });
    expect(overridden.body.markets).toEqual([]); // the local area keeps its own counts
    expect(await governs(PILOT, clock().now().toISOString())).toEqual([13, 23]);
  });

  it('applies an immediate exception from now on and leaves earlier times alone', async () => {
    expect((await publish(P.founderA, { immediateException: true, effectiveAt: '2026-12-07T14:59:59.000Z' })).body.error.code).toBe('tier_policy_in_past');
    const r = await publish(P.founderA, { immediateException: true });
    expect(r.body.effectiveAt).toBe(NOW);
    expect(await governs(PILOT, '2026-12-07T14:59:59.999Z')).toEqual([3, 5]);
    expect(await governs(PILOT, NOW)).toEqual([4, 7]);
  });

  it('lets one of two simultaneous edits win and tells the other what changed', async () => {
    const results = await Promise.all([publish(P.founderA), publish(P.founderB, { thresholds: [5, 9] })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = results.find((r) => r.status === 409)!;
    expect(lost.body.error).toMatchObject({ code: 'tier_policy_changed', currentVersion: 1 });
    expect((await publish(P.founderA, { expectedVersion: 1 })).body.error.code).toBe('tier_policy_time_taken');
    expect((await publish(P.founderA, { expectedVersion: 1, effectiveAt: FOLLOWING_MONDAY })).body.version).toBe(2);
  });

  it('replays a retried request and refuses the same key with other content', async () => {
    const idempotencyKey = randomUUID();
    const first = await publish(P.founderA, {}, { idempotencyKey });
    expect((await publish(P.founderA, {}, { idempotencyKey })).body).toEqual(first.body);
    expect((await publish(P.founderA, { thresholds: [5, 9] }, { idempotencyKey })).status).toBe(409);
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM tier_policies WHERE scope_type = 'region'`)).rows[0].n).toBe(1);
  });

  it('refuses a grant that is revoked or expires while the request waits', async () => {
    const revoked = await grant(P.support, 'ADM', null);
    const waitThen = async (change: () => Promise<unknown>) => {
      const blocker = await sb.deps.pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [tierScopeLockKey('region', 'US-MD')]);
        const pending = publish(P.support);
        await expect.poll(async () => (await sb.deps.pool.query(
          `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`)).rows[0].n).toBe(1);
        await change();
        await blocker.query('COMMIT');
        return await pending;
      } finally { blocker.release(); }
    };
    const first = await waitThen(() => sb.deps.pool.query(`UPDATE role_grants SET revoked_at = now(), revoked_by = $2, revoke_reason = 'test' WHERE id = $1`, [revoked, P.founderA]));
    expect(first.status).toBe(403);
    await grant(P.support, 'ADM', null, { expiresAt: '2026-12-07T15:05:00.000Z' });
    expect((await waitThen(async () => clock().set('2026-12-07T15:05:00.000Z'))).status).toBe(403);
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM tier_policies WHERE scope_type = 'region'`)).rows[0].n).toBe(0);
  });

  it('tells each affected maker once, with old and new counts and local time', async () => {
    const published = await publish(P.founderA);
    await drain(sb);
    const sent = await notices();
    expect(sent.map((n) => n.maker_id)).toEqual([C.makers.a, C.makers.b]);
    expect(sent[0]).toMatchObject({
      kind: 'tier_policy.changed', recipient_id: P.makerA,
      payload: { policyId: published.body.policyId, scope: 'region', previousThresholds: [3, 5], thresholds: [4, 7], effectiveAt: NEXT_MONDAY, effectiveLocal: '2026-12-14T00:00-05:00', timezone: 'America/New_York', agreementVersion: 'sandbox-maker-terms-v1' },
    });
    expect(JSON.stringify(sent)).not.toContain(P.founderA);

    // A second delivery of the same event, for example after a worker died before acknowledging it.
    await sb.deps.pool.query(`UPDATE jobs SET status = 'ready' WHERE kind = 'tier_policy.notify'`);
    await Promise.all([runDueJobs(sb.deps, jobHandlers), runDueJobs(sb.deps, jobHandlers)]);
    expect(await notices()).toEqual(sent);

    const mine = await api(sb, P.makerA, 'GET', '/v1/maker/tier-policy');
    expect(mine.body).toMatchObject({ current: { thresholds: [3, 5] }, scheduled: [{ policyId: published.body.policyId, thresholds: [4, 7], effectiveAt: NEXT_MONDAY, noticeAt: NOW }], noticeAt: NOW });
    expect(JSON.stringify(mine.body)).not.toContain(P.founderA);
    expect((await api(sb, P.buyer1, 'GET', '/v1/maker/tier-policy')).status).toBe(404);
    clock().set(NEXT_MONDAY);
    expect((await api(sb, P.makerA, 'GET', '/v1/maker/tier-policy')).body).toMatchObject({ current: { thresholds: [4, 7] }, scheduled: [] });
  });

  it('does not notify makers whose narrower area keeps its own counts, or makers elsewhere', async () => {
    const abroad = randomUUID();
    await sb.deps.pool.query(`INSERT INTO persons (id, display_name, email) VALUES ($1, 'Maker C (sandbox)', 'maker.c@example.test')`, [abroad]);
    const { rows: [c] } = await sb.deps.pool.query(
      `INSERT INTO makers (person_id, market_id, public_name, locality, created_at) VALUES ($1, $2, 'Maker C', 'London', now()) RETURNING id`, [abroad, LONDON]);
    await publish(P.founderA, { scope: 'local_area', scopeId: PILOT, thresholds: [2, 4] });
    await drain(sb);
    const before = (await notices()).length;
    expect(before).toBe(2);
    const world = await publish(P.founderA, { scope: 'global', scopeId: 'global', expectedVersion: 1, effectiveAt: '2026-12-21T00:00:00.000Z' });
    expect(world.body.markets.map((m: { marketId: string }) => m.marketId)).toEqual([LONDON]);
    await drain(sb);
    expect((await notices()).slice(before).map((n) => n.maker_id)).toEqual([c.id]);
  });

  it('states the counts in force before the start when several changes share one Monday', async () => {
    const region = { scope: 'region', scopeId: 'US-MD', thresholds: [4, 7] };
    const local = { scope: 'local_area', scopeId: PILOT, thresholds: [6, 9] };
    const told = async () => (await notices()).filter((n) => n.maker_id === C.makers.a).map((n) => [n.payload.previousThresholds, n.payload.thresholds]);
    const reset = async () => { await sb.app.close(); ({ sb } = await freshWorld({ clockIso: NOW })); await withTx(sb.deps.pool, seedTierPolicies); };
    for (const [first, second] of [[region, local], [local, region]]) {
      await publish(P.founderA, first);
      const r = await publish(P.founderA, second);
      if (second === local) expect(r.body.markets[0].previous).toEqual([3, 5]);
      await drain(sb);
      expect(await told()).toEqual([[[3, 5], [6, 9]]]); // only the change that reaches the maker
      await reset();
    }
    await publish(P.founderA, region);
    await drain(sb);
    clock().advance(1000);
    await publish(P.founderA, local);
    await drain(sb);
    expect(await told()).toEqual([[[3, 5], [4, 7]], [[3, 5], [6, 9]]]);
  });

  it('corrects an announced change even when the counts end up the same', async () => {
    await publish(P.founderA);
    await drain(sb);
    clock().advance(1000);
    await publish(P.founderA, { scope: 'local_area', scopeId: PILOT, thresholds: [3, 5] });
    await drain(sb);
    expect((await notices()).at(-1)!.payload).toMatchObject({ scope: 'local_area', previousThresholds: [3, 5], thresholds: [3, 5] });
  });

  it('accepts only the one worldwide scope', async () => {
    for (const scopeId of ['GLOBAL', 'world', 'US']) {
      expect((await publish(P.founderA, { scope: 'global', scopeId })).body.error?.code).toBe('tier_scope_not_found');
      expect((await api(sb, P.founderA, 'GET', `/v1/ops/tier-policies?scope=global&scopeId=${scopeId}`)).status).toBe(404);
    }
  });

  it('refuses a second version for the same Monday after the scope gains another time zone', async () => {
    expect((await publish(P.founderA, { scope: 'country', scopeId: 'US' })).status).toBe(201);
    await sb.deps.pool.query(
      `INSERT INTO markets (code, name, country, region, currency, currency_exponent, timezone, distance_unit, languages, state)
       VALUES ('US-CA-TEST', 'California (sandbox)', 'US', 'CA', 'USD', 2, 'America/Los_Angeles', 'mi', '{en}', 'preparing')`);
    expect((await publish(P.founderA, { scope: 'country', scopeId: 'US', expectedVersion: 1 })).body.error.code).toBe('tier_policy_time_taken');
  });

  it('retries a failed notice without publishing the policy again', async () => {
    await publish(P.founderA);
    await sb.deps.pool.query(`CREATE FUNCTION fail_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outage'; END $$`);
    await sb.deps.pool.query('CREATE TRIGGER fail_notice BEFORE INSERT ON policy_notices FOR EACH ROW EXECUTE FUNCTION fail_notice()');
    try {
      await runDueJobs(sb.deps, jobHandlers);
      expect(await notices()).toEqual([]);
      expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM notifications WHERE kind = 'tier_policy.changed'`)).rows[0].n).toBe(0);
    } finally {
      await sb.deps.pool.query('DROP TRIGGER fail_notice ON policy_notices');
      await sb.deps.pool.query('DROP FUNCTION fail_notice()');
    }
    clock().advance(600_000);
    await drain(sb);
    expect(await notices()).toHaveLength(2);
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM tier_policies WHERE scope_type = 'region'`)).rows[0].n).toBe(1);
  });

  it('stops a worker that lost its lease before it writes notices', async () => {
    await publish(P.founderA);
    const { rows: [row] } = await sb.deps.pool.query(`SELECT id, kind, operation_key AS "operationKey", payload FROM jobs WHERE kind = 'tier_policy.notify'`);
    const lost = { assertLease: async () => { throw new LeaseLost(); }, withLease: async () => { throw new LeaseLost(); } };
    await expect(jobHandlers['tier_policy.notify'](row as Job, sb.deps, lost)).rejects.toBeInstanceOf(LeaseLost);
    expect(await notices()).toEqual([]);
  });

  it('records the author, reason and agreement, and shows staff the history', async () => {
    const r = await publish(P.founderA, { scope: 'local_area', scopeId: PILOT });
    const { rows: [audit] } = await sb.deps.pool.query(`SELECT actor_id, reason, market_id, before, after FROM audit_events WHERE action = 'tier_policy.published'`);
    expect(audit).toMatchObject({ actor_id: P.founderA, reason: 'pilot', market_id: PILOT, before: null, after: { scope: 'local_area', version: 1, thresholds: [4, 7] } });
    const { rows: [stored] } = await sb.deps.pool.query(
      `SELECT a.version, a.body FROM tier_policies p JOIN agreement_versions a ON a.id = p.agreement_version_id WHERE p.id = $1`, [r.body.policyId]);
    expect(stored.version).toBe('sandbox-maker-terms-v1');
    expect(stored.body).toContain('may change the weekly order counts');
    const list = await api(sb, P.founderA, 'GET', `/v1/ops/tier-policies?scope=local_area&scopeId=${PILOT}`);
    expect(list.body).toMatchObject({ currentVersion: 1, policies: [{ version: 1, thresholds: [4, 7], authorId: P.founderA, reason: 'pilot' }], markets: [{ marketId: PILOT }] });
    expect((await api(sb, P.makerA, 'GET', `/v1/ops/tier-policies?scope=local_area&scopeId=${PILOT}`)).status).toBe(403);
  });

  it('keeps sandbox makers ready after the agreement adds the change right', async () => {
    for (const makerId of [C.makers.a, C.makers.b]) {
      expect(await getMakerReadiness(sb.deps.pool, makerId)).toMatchObject({ ready: true, guidanceAcknowledged: true });
    }
    await withTx(sb.deps.pool, seedTierPolicies); // repeatable
    expect((await sb.deps.pool.query('SELECT count(*)::int AS n FROM tier_policies')).rows[0].n).toBe(1);
  });
});
