import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { api, type ApiResponse, type Sandbox } from '../../src/sandbox/driver';
import { SANDBOX_IDS, seedTierPolicies } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: { support, founderA }, markets: { pilot, london } } = SANDBOX_IDS;
const expiresAt = '2026-12-07T15:05:00.000Z';
const path = '/v1/ops/tier-policies';
const region = { scope: 'region', scopeId: 'US-MD' };
const local = { scope: 'local_area', scopeId: pilot };
const denied = { status: 403, body: { error: { code: 'missing_grant' } } };

describe('P05-02S policy authority at receipt time', () => {
  let sb: Sandbox;
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
    await withTx(sb.deps.pool, seedTierPolicies);
  });
  afterEach(async () => { await sb.app.close(); });

  const grant = async (market: string | null = null, until: string | null = expiresAt) => {
    const { rows } = await sb.deps.pool.query(
      `INSERT INTO role_grants (person_id, role, market_id, granted_at, expires_at)
       VALUES ($1, 'ADM', $2, '2026-01-01', $3) RETURNING id`, [support, market, until]);
    return rows[0].id as string;
  };
  const publish = (idempotencyKey: string, changes: Record<string, unknown> = {}) =>
    api(sb, support, 'POST', path, { ...region, thresholds: [4, 7], expectedVersion: 0, reason: 'pilot', ...changes }, { idempotencyKey });
  const history = () => api(sb, support, 'GET', path + '?scope=region&scopeId=US-MD');
  const expire = () => sb.clock.set(expiresAt);
  const commandLock = (key: string) => (tx: Tx) =>
    tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [support + ':tier_policy.publish:' + key]);

  // Release the blocker and finish the request even if polling or the simulated change fails.
  async function waitForLock(hold: (tx: Tx) => Promise<unknown>, start: () => Promise<ApiResponse>,
    change: (tx: Tx) => void | Promise<unknown> = expire) {
    let pending: Promise<ApiResponse> | undefined;
    try {
      await withTx(sb.deps.pool, async tx => {
        await tx.query("SET LOCAL lock_timeout = '2s'");
        await hold(tx);
        pending = start();
        await expect.poll(async () => (await tx.query(
          `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`,
        )).rows[0].waiting, { timeout: 5000 }).toBe(true);
        await change(tx);
      });
    } finally {
      await pending;
    }
    return pending!;
  }

  async function checkWrites(count: number) {
    const { rows } = await sb.deps.pool.query(`SELECT
      (SELECT count(*) FROM tier_policies WHERE author_id=$1) AS policies,
      (SELECT count(*) FROM commands WHERE actor_id=$1 AND verb='tier_policy.publish') AS receipts,
      (SELECT count(*) FROM audit_events WHERE actor_id=$1 AND action='tier_policy.published') AS audits,
      (SELECT count(*) FROM outbox WHERE event_type='tier_policy.published') AS events,
      (SELECT count(*) FROM jobs WHERE kind='tier_policy.notify') AS jobs`, [support]);
    expect(rows[0]).toEqual({ policies: count, receipts: count, audits: count, events: count, jobs: count });
  }

  it.each(['tier_policies', 'commands'])('rolls back everything if authority expires at the %s insert', async table => {
    await grant();
    const key = randomUUID();
    const result = await waitForLock(tx => tx.query('LOCK TABLE ' + table + ' IN SHARE MODE'), () => publish(key));
    expect(result).toMatchObject(denied);
    await checkWrites(0);
    await grant(null, null);
    expect((await publish(key)).status).toBe(201);
    await checkWrites(1);
  });

  it('denies the original regional receipt and history after platform expiry even with a local grant', async () => {
    await grant();
    await grant(pilot, null);
    const key = randomUUID();
    expect((await publish(key)).status).toBe(201);
    expire();
    expect(await publish(key)).toMatchObject(denied);
    expect(await history()).toMatchObject(denied);
    expect((await publish(randomUUID(), local)).status).toBe(201);
    await checkWrites(2);
  });

  it('rechecks revocation during a replay waiting for the original command key', async () => {
    const grantId = await grant(pilot);
    const key = randomUUID();
    expect((await publish(key, local)).status).toBe(201);
    const replay = await waitForLock(commandLock(key), () => publish(key, local), tx =>
      tx.query(`UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='pilot' WHERE id=$3`,
        [sb.clock.now(), founderA, grantId]));
    expect(replay).toMatchObject(denied);
    await checkWrites(1);
  });

  it('withholds key reuse details if the grant expires during the command wait', async () => {
    await grant();
    const key = randomUUID();
    expect((await publish(key)).status).toBe(201);
    expect(await waitForLock(commandLock(key), () => publish(key, { reason: 'changed' }))).toMatchObject(denied);
    await checkWrites(1);
  });

  it.each(['history', 'conflict'])('withholds %s after expiry while reading the policy table', async operation => {
    await grant();
    const result = await waitForLock(tx => tx.query('LOCK TABLE tier_policies IN ACCESS EXCLUSIVE MODE'),
      operation === 'history' ? history : () => publish(randomUUID(), { expectedVersion: 1 }));
    expect(result).toMatchObject(denied);
    await checkWrites(0);
  });

  it('keeps valid retries exactly once and scoped, including simultaneous requests', async () => {
    await grant(pilot);
    const key = randomUUID();
    const results = await Promise.all([publish(key, local), publish(key, local)]);
    expect(results.map(r => r.status)).toEqual([201, 201]);
    expect(results.map(r => r.headers['idempotent-replayed']).sort()).toEqual(['false', 'true']);
    expect(results[0].body).toEqual(results[1].body);
    expect(await publish(key, { ...local, reason: 'changed' })).toMatchObject({
      status: 409, body: { error: { code: 'idempotency_key_reused' } },
    });
    expect(await publish(key, { ...local, scopeId: london })).toMatchObject(denied);
    expect(await publish(key)).toMatchObject(denied);
    await checkWrites(1);
  });
});
