import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { pilotThresholds } from '../../src/modules/operations/trust/badge';
import { recordPilotTrustPolicy } from '../../src/modules/operations/trust/policy';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import * as auditLog from '../../src/platform/audit';
import { runIdempotent } from '../../src/platform/idempotency';
import type { Sandbox } from '../../src/sandbox/driver';
import { SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { founderA: a, founderB: b, support } = SANDBOX_IDS.people;
const reason = 'Record the approved pilot criteria';
const denied = { httpStatus: 403 };

describe('P05-15F first Recommended policy', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await sb?.app.close(); });
  const record = (person: string, key: string, note = reason) =>
    recordPilotTrustPolicy(sb.deps, person, { key, reason: note });
  const counts = async () => (await sb.deps.pool.query(`SELECT
    (SELECT count(*) FROM trust_policies) AS policies,
    (SELECT count(*) FROM audit_events WHERE action='trust_policy.recorded') AS audits,
    (SELECT count(*) FROM commands WHERE verb='trust_policy.record') AS receipts`)).rows[0];
  const effects = async () => (await sb.deps.pool.query(`SELECT
    (SELECT count(*) FROM jobs) AS jobs, (SELECT count(*) FROM outbox) AS events,
    (SELECT count(*) FROM trust_snapshots) AS snapshots, (SELECT count(*) FROM role_grants) AS grants`)).rows[0];
  const none = { policies: 0, audits: 0, receipts: 0 };
  const one = { policies: 1, audits: 1, receipts: 1 };

  async function blocked(hold: (tx: Tx) => Promise<unknown>, action: () => Promise<unknown>,
    during: (tx: Tx) => unknown) {
    let result!: Promise<unknown>;
    await withTx(sb.deps.pool, async tx => {
      await hold(tx);
      result = action();
      await expect.poll(async () => (await tx.query(`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
      ) AS waiting`)).rows[0].waiting, { timeout: 5000 }).toBe(true);
      await during(tx);
    });
    return result;
  }
  const receiptLock = (key: string) => (tx: Tx) =>
    tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [a + ':trust_policy.record:' + key]);

  it('refuses incompatible runtimes, spoofed policy data and invalid reasons before connecting', async () => {
    const { deps } = sb;
    const key = randomUUID();
    const connect = vi.spyOn(deps.pool, 'connect');
    for (const runtime of [
      { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const } },
      { ...deps, config: { ...deps.config, APP_ENV: 'other' as typeof deps.config.APP_ENV } },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, payments: new FencedPaymentProvider() },
      { ...deps, payments: { name: 'fake', environment: 'test' } },
    ]) await expect(recordPilotTrustPolicy(runtime, a, { key, reason })).rejects.toThrow(/fenced/);
    for (const body of [{ key, reason, minOrders: 1 }, { key, reason, validFrom: sb.clock.now() },
      { key, reason, actorId: b }, { key, reason, version: 2 }, { key, reason: '   ' }, { key, reason: 'bad\0text' },
      { key, reason: 'x'.repeat(501) }, { key: 'short', reason }]) {
      await expect(recordPilotTrustPolicy(deps, a, body)).rejects.toThrow();
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it('requires this runner’s database and active platform OWN, including for a non-founder', async () => {
    const db = sb.deps.pool;
    const key = randomUUID();
    vi.stubEnv('TEST_RUN_ID', 'unowned');
    await expect(record(a, key)).rejects.toThrow(/run|own/i);
    vi.unstubAllEnvs();
    await db.query(`INSERT INTO role_grants(person_id,role,granted_at) VALUES($1,'ADM',$2)`, [support, sb.clock.now()]);
    await expect(record(support, key)).rejects.toMatchObject(denied);
    await db.query(`INSERT INTO role_grants(person_id,role,granted_at) VALUES($1,'OWN',$2)`,
      [support, new Date(+sb.clock.now() + 1000)]);
    await expect(record(support, key)).rejects.toMatchObject(denied);
    expect(await counts()).toEqual(none);
    sb.clock.advance(1000);
    const before = await effects();
    const result = await recordPilotTrustPolicy({ ...sb.deps, config: { ...sb.deps.config, APP_ENV: 'sandbox' } },
      support, { key, reason });
    expect(result).toMatchObject({ version: 1, replayed: false });
    expect(await effects()).toEqual(before);
    expect(await counts()).toEqual(one);
  });

  it('records server time after contention, the fixed criteria and immutable grant evidence exactly once', async () => {
    const db = sb.deps.pool;
    const before = await effects();
    const key = randomUUID();
    const first = await blocked(tx => tx.query('LOCK TABLE trust_policies IN SHARE MODE'),
      () => record(a, key), () => sb.clock.advance(5000));
    const now = sb.clock.now();
    const { rows: [row] } = await db.query(`SELECT id,version,author_id,reason,valid_from,created_at,
      min_orders,min_reviews,min_success_bps,min_rating_tenths,window_days FROM trust_policies`);
    expect(row).toEqual({ id: expect.any(String), version: 1, author_id: a, reason, valid_from: now, created_at: now,
      min_orders: 20, min_reviews: 10, min_success_bps: 9500, min_rating_tenths: 48, window_days: 90 });
    const expected = { policyId: row.id, version: 1, validFrom: now.toISOString() };
    expect(first).toEqual({ ...expected, replayed: false });
    const { rows: [grant] } = await db.query("SELECT id FROM role_grants WHERE person_id=$1 AND role='OWN'", [a]);
    const audit = await db.query(`SELECT actor_id,actor_kind,subject_type,subject_id,market_id,reason,at,after
      FROM audit_events WHERE action='trust_policy.recorded'`);
    expect(audit.rows).toEqual([{ actor_id: a, actor_kind: 'person', subject_type: 'trust_policy', subject_id: row.id,
      market_id: null, reason, at: now, after: { ...expected, grantId: grant.id, thresholds: pilotThresholds } }]);
    await expect(db.query('UPDATE trust_policies SET min_orders=1')).rejects.toThrow(/append-only/);
    await expect(db.query("UPDATE audit_events SET reason='changed' WHERE action='trust_policy.recorded'"))
      .rejects.toThrow(/append-only/);
    sb.clock.advance(1000);
    expect(await record(a, key)).toEqual({ ...expected, replayed: true });
    await expect(record(a, key, 'Changed reason')).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    await expect(record(b, key)).rejects.toMatchObject({ httpStatus: 409 });
    expect(await counts()).toEqual(one);
    expect(await effects()).toEqual(before);
  });

  it('serializes competing Owners and same-key retries without creating a second policy', async () => {
    const key = randomUUID();
    const results = await Promise.allSettled([record(a, key), record(b, key), record(a, key), record(b, key)]);
    const winners = results.filter(row => row.status === 'fulfilled').map(row => row.value);
    expect(winners.map(r => r.replayed).sort()).toEqual([false, true]);
    expect(winners[0].policyId).toBe(winners[1].policyId);
    for (const row of results) if (row.status === 'rejected') expect(row.reason).toMatchObject({ httpStatus: 409 });
    expect(await counts()).toEqual(one);
  });

  it.each(['trust_policies', 'audit_events', 'commands'])('rolls back at exact expiry during a %s wait', async table => {
    const key = randomUUID();
    await sb.deps.pool.query("UPDATE role_grants SET expires_at=$2 WHERE person_id=$1 AND role='OWN'",
      [a, new Date(+sb.clock.now() + 5000)]);
    await expect(blocked(tx => tx.query('LOCK TABLE ' + table + ' IN SHARE MODE'),
      () => record(a, key), () => sb.clock.advance(5000))).rejects.toMatchObject(denied);
    expect(await counts()).toEqual(none);
    await expect(record(b, key)).resolves.toMatchObject({ replayed: false });
  });

  it.each(['first', 'replay', 'different reason'])('rejects a replacement grant during a %s command wait', async mode => {
    const key = randomUUID();
    if (mode !== 'first') await record(a, key);
    const swap = async (tx: Tx) => {
      await tx.query(`UPDATE role_grants SET revoked_at=$2,revoked_by=$3,revoke_reason='fixture'
        WHERE person_id=$1 AND role='OWN'`, [a, sb.clock.now(), b]);
      await tx.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES($1,'OWN',$2)", [a, sb.clock.now()]);
    };
    await expect(blocked(receiptLock(key), () => record(a, key, mode === 'different reason' ? 'Changed' : reason), swap))
      .rejects.toMatchObject(denied);
    if (mode !== 'first') await expect(record(a, key)).rejects.toMatchObject(denied);
    expect(await counts()).toEqual(mode === 'first' ? none : one);
  });

  it('rolls back every write when the restore fence is raised during receipt insertion', async () => {
    await expect(blocked(tx => tx.query('LOCK TABLE commands IN SHARE MODE'), () => record(a, randomUUID()),
      () => { sb.deps.config.RESTORE_FENCE = '1'; })).rejects.toThrow(/fenced/);
    expect(await counts()).toEqual(none);
  });

  it('rejects a first publication one millisecond before the signing grant even if time recovers', async () => {
    const db = sb.deps.pool;
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES($1,'OWN',$2)", [support, sb.clock.now()]);
    const write = auditLog.recordAudit;
    vi.spyOn(auditLog, 'recordAudit').mockImplementationOnce(async (tx, entry) => {
      await write(tx, entry);
      sb.clock.advance(1);
    });
    await expect(blocked(tx => tx.query('LOCK TABLE trust_policies IN SHARE MODE'),
      () => record(support, randomUUID()), () => sb.clock.advance(-1))).rejects.toMatchObject(denied);
    expect(await counts()).toEqual(none);
  });

  it.each(['first', 'replay'])('rejects a future policy after a %s wait', async mode => {
    const key = randomUUID();
    sb.clock.advance(1000);
    if (mode === 'replay') await record(a, key);
    const hold = mode === 'first' ? (tx: Tx) => tx.query('LOCK TABLE commands IN SHARE MODE') : receiptLock(key);
    await expect(blocked(hold, () => record(a, key), () => sb.clock.advance(-1))).rejects.toMatchObject(denied);
    expect(await counts()).toEqual(mode === 'first' ? none : one);
    sb.clock.advance(1);
    await expect(record(a, key)).resolves.toMatchObject({ replayed: mode === 'replay' });
    expect(await counts()).toEqual(one);
  });

  it('rejects two first publication audits and rolls back the policy and command', async () => {
    const write = auditLog.recordAudit;
    vi.spyOn(auditLog, 'recordAudit').mockImplementationOnce(async (tx, entry) => {
      await write(tx, entry);
      await write(tx, { ...entry, actorId: b });
    });
    await expect(record(a, randomUUID())).rejects.toMatchObject(denied);
    expect(await counts()).toEqual(none);
  });

  it('rejects a duplicate from another actor committed while a retry waits for authority', async () => {
    const key = randomUUID();
    await record(a, key);
    await expect(blocked(tx => tx.query("SELECT id FROM role_grants WHERE person_id=$1 AND role='OWN' FOR UPDATE", [a]),
      () => record(a, key), tx => tx.query(`INSERT INTO audit_events(actor_id,actor_kind,action,subject_type,subject_id,after,reason,at)
        SELECT $1,actor_kind,action,subject_type,subject_id,after,reason,at FROM audit_events
        WHERE action='trust_policy.recorded'`, [b]))).rejects.toMatchObject(denied);
    expect(await counts()).toEqual({ ...one, audits: 2 });
  });

  it.each(['incomplete', 'extra', 'audit criteria', 'audit reason', 'policy criteria', 'different effective time',
    'before grant'])('rejects retained receipt evidence with %s', async mode => {
    const key = randomUUID();
    const now = sb.clock.now();
    const created = new Date(+now - (mode === 'before grant' ? 1 : 0));
    const valid = new Date(+created + (mode === 'different effective time' ? 1 : 0));
    const grantId = randomUUID();
    const body = { policyId: randomUUID(), version: 1, validFrom: valid.toISOString() };
    await withTx(sb.deps.pool, async tx => {
      await tx.query("INSERT INTO role_grants(id,person_id,role,granted_at) VALUES($1,$2,'OWN',$3)", [grantId, support, now]);
      await tx.query(`INSERT INTO trust_policies(id,version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
        window_days,valid_from,author_id,reason,created_at) VALUES($1,1,$2,10,9500,48,90,$3,$4,$5,$6)`,
      [body.policyId, mode === 'policy criteria' ? 19 : 20, valid, support, reason, created]);
      const thresholds = mode === 'audit criteria' ? { ...pilotThresholds, minReviews: 9 } : pilotThresholds;
      await auditLog.recordAudit(tx, { actorId: support, action: 'trust_policy.recorded', subjectType: 'trust_policy',
        subjectId: body.policyId, reason: mode === 'audit reason' ? 'Other reason' : reason, at: created,
        after: mode === 'incomplete' ? { grantId } : { ...body, thresholds, grantId, ...(mode === 'extra' ? { extra: 1 } : {}) } });
      await runIdempotent(tx, { actorId: support, verb: 'trust_policy.record', key, body: { reason }, now: created },
        async () => ({ statusCode: 201, body }));
    });
    sb.clock.advance(10);
    await expect(record(support, key)).rejects.toMatchObject(denied);
    expect(await counts()).toEqual(one);
  });
});
