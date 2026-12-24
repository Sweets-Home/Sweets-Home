import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../src/db/pool';
import { consumeEconomicsRecheck } from '../../src/modules/ledger/tiers/recheck';
import * as trace from '../../src/modules/ledger/tiers/trace';
import { enableSandboxCommission } from '../../src/modules/payments/commission-snapshot';
import { FencedPaymentProvider } from '../../src/ops/fenced-provider';
import { api, type Sandbox } from '../../src/sandbox/driver';
import { SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { prepare } from './partial-refunds/fixture';

const { people, markets } = SANDBOX_IDS;
const fin = people.founderA;

describe('P05-12B explicit economics recheck', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { vi.restoreAllMocks(); await sb?.app.close(); });
  const consume = (id: string) => consumeEconomicsRecheck(sb.deps, id);
  const audits = async () => (await sb.deps.pool.query(`SELECT actor_kind,actor_id,subject_type,subject_id,market_id,after,reason
    FROM audit_events WHERE action='economics.rechecked'`)).rows;

  // Same missing capture as the P05-12 trace drill. No journal or approval fixture.
  async function queued() {
    const db = sb.deps.pool;
    const { orderId } = await prepare(sb, [{ unitPriceMinor: 1000, quantity: 1 }], 0, 0, 0);
    await withTx(db, tx => enableSandboxCommission(tx, sb.deps, orderId));
    await db.query("UPDATE seller_orders SET status='completed',payment_status='succeeded',completed_at=$2 WHERE id=$1",
      [orderId, sb.clock.now()]);
    const trace = await api(sb, fin, 'GET', '/v1/ops/economics/orders/' + orderId);
    expect(trace.status).toBe(200);
    const original = trace.body.reviews.find((row: { issue: string }) => row.issue === 'unreconciled_totals');
    expect(original).toMatchObject({ status: 'open', version: 1 });
    const idempotencyKey = randomUUID();
    const retry = () => api(sb, fin, 'POST', '/v1/ops/economics/reviews/' + original.id + '/recheck',
      { expectedVersion: 1, reason: 'Synthetic review evidence' }, { idempotencyKey });
    const request = await retry();
    expect(request.status).toBe(202);
    const reviewId: string = request.body.reviewId;
    const { rows: [record] } = await db.query<{ id: string; grant: string }>(`
      SELECT e.id,a.after->>'grantId' AS grant FROM outbox e JOIN audit_events a
        ON a.subject_id=e.aggregate_id AND a.action=e.event_type
      WHERE e.event_type='economics.recheck_requested' AND e.aggregate_id=$1`, [reviewId]);
    return { orderId, reviewId, eventId: record.id, grantId: record.grant, retry };
  }

  async function unchanged() {
    const { rows: [facts] } = await sb.deps.pool.query(`SELECT
      (SELECT jsonb_agg(r ORDER BY id) FROM economics_reviews r) AS reviews,
      (SELECT jsonb_agg(e ORDER BY id) FROM outbox e) AS events,
      (SELECT jsonb_agg(j ORDER BY id) FROM jobs j) AS jobs,
      (SELECT jsonb_agg(c ORDER BY actor_id,verb,idempotency_key) FROM commands c) AS commands,
      (SELECT jsonb_agg(g ORDER BY id) FROM role_grants g) AS grants,
      (SELECT count(*) FROM audit_events WHERE action<>'economics.rechecked') AS other_audits,
      (SELECT count(*) FROM correction_postings) AS corrections, (SELECT count(*) FROM journals) AS journals,
      (SELECT count(*) FROM tier_recalculations) AS recalculations, (SELECT count(*) FROM payables) AS payables`);
    return facts;
  }

  it('coalesces concurrent deliveries with one open revision, one audit and no financial effects', async () => {
    const { eventId, reviewId, grantId, retry } = await queued();
    const investigated = vi.spyOn(trace, 'investigation');
    const before = await unchanged();
    expect(before).toMatchObject({ journals: 0, corrections: 0, recalculations: 0, payables: 0 });
    const [first, again] = await Promise.all([consume(eventId), consume(eventId.toUpperCase())]);
    const expected = { reviewId: first.reviewId, version: 3, state: 'open' };
    expect([first, again]).toEqual([expected, expected]);
    expect(await consume(eventId)).toEqual(expected);
    expect(investigated).toHaveBeenCalledTimes(1);
    expect(await audits()).toEqual([{ actor_kind: 'service', actor_id: null, subject_type: 'economics_review',
      subject_id: first.reviewId, market_id: markets.pilot, after: { eventId, requestId: reviewId, version: 3, findingCount: 2 },
      reason: null }]);
    const after = await unchanged();
    expect(after.reviews).toContainEqual(expect.objectContaining({ id: first.reviewId, version: 3,
      issue: 'unreconciled_totals', action: 'investigate', actor_id: null, status: 'open' }));
    expect({ ...after, reviews: after.reviews.filter((r: { id: string }) => r.id !== first.reviewId) }).toEqual(before);
    const next = await api(sb, fin, 'POST', '/v1/ops/economics/reviews/' + first.reviewId + '/recheck',
      { expectedVersion: 3, reason: 'Follow-up evidence' });
    expect(next.status).toBe(202);
    expect(next.body.version).toBe(4);
    const { rows: [event] } = await sb.deps.pool.query('SELECT id FROM outbox WHERE aggregate_id=$1', [next.body.reviewId]);
    expect(await consume(event.id)).toMatchObject({ version: 5, state: 'open' });
    const stable = await unchanged();
    expect((await retry()).body).toEqual({ reviewId, version: 2, state: 'queued' });
    expect(await consume(eventId)).toEqual(expected);
    expect(await unchanged()).toEqual(stable);
    expect(investigated).toHaveBeenCalledTimes(2);
    await sb.deps.pool.query("UPDATE role_grants SET revoked_at=$2,revoked_by=$3,revoke_reason='fixture' WHERE id=$1",
      [grantId, sb.clock.now(), fin]);
    await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES($1,'FIN',$2,$3)",
      [fin, markets.pilot, sb.clock.now()]);
    await expect(consume(eventId)).rejects.toMatchObject({ httpStatus: 403 });
    expect(await audits()).toHaveLength(2);
  });

  it('rejects invalid runtimes and non-ID input before connecting', async () => {
    const { deps } = sb;
    const connect = vi.spyOn(deps.pool, 'connect');
    for (const worker of [
      { ...deps, config: { ...deps.config, RESTORE_FENCE: '1' as const } },
      { ...deps, config: { ...deps.config, PAYMENT_PROVIDER: 'stripe' as const } },
      { ...deps, config: { ...deps.config, APP_ENV: 'other' as typeof deps.config.APP_ENV } },
      { ...deps, payments: new FencedPaymentProvider() },
      { ...deps, payments: { ...sb.fake } as unknown as typeof deps.payments },
    ]) await expect(consumeEconomicsRecheck(worker, randomUUID())).rejects.toThrow(/fenced/);
    await expect(consume('invalid')).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it('rejects a foreign fixture and a fence raised after entry, including on redelivery', async () => {
    const { eventId } = await queued();
    const db = sb.deps.pool;
    const foreign = { connect: async () => {
      const tx = await db.connect();
      return {
        query: (sql: string, values?: unknown[]) => sql.includes('current_database()')
          ? { rows: [{ db: 'unowned_fixture' }] } : tx.query(sql, values),
        release: () => tx.release(),
      };
    } } as unknown as typeof db;
    await expect(consumeEconomicsRecheck({ ...sb.deps, pool: foreign }, eventId)).rejects.toThrow(/not this test run/);
    const fenced = () => {
      const config = { ...sb.deps.config };
      const clock = { now() { config.RESTORE_FENCE = '1'; return sb.clock.now(); } };
      return consumeEconomicsRecheck({ ...sb.deps, config, clock }, eventId);
    };
    await expect(fenced()).rejects.toThrow(/fenced/);
    expect(await audits()).toEqual([]);
    await consume(eventId);
    await expect(fenced()).rejects.toThrow(/fenced/);
    expect(await audits()).toHaveLength(1);
  });

  it('denies current out-of-market authority and self-review even with an originally signed request', async () => {
    const { eventId, orderId, grantId } = await queued();
    const db = sb.deps.pool;
    await db.query('UPDATE role_grants SET market_id=$1 WHERE id=$2', [markets.london, grantId]);
    await expect(consume(eventId)).rejects.toMatchObject({ httpStatus: 404 });
    await db.query('UPDATE role_grants SET market_id=$1 WHERE id=$2', [markets.pilot, grantId]);
    await db.query('UPDATE seller_orders SET customer_id=$1 WHERE id=$2', [fin, orderId]);
    await expect(consume(eventId)).rejects.toThrow('self_review');
    expect(await audits()).toEqual([]);
  });

  async function duringAuditWait(eventId: string, change: () => Promise<void>) {
    const db = sb.deps.pool;
    const blocker = await db.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE audit_events IN SHARE MODE');
      pending = consume(eventId).catch(error => error);
      await expect.poll(async () => !!(await blocker.query(`SELECT 1 FROM pg_locks WHERE NOT granted
        AND relation='audit_events'::regclass AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount,
      { timeout: 5000 }).toBe(true);
      await change();
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
    }
    return pending;
  }

  it('rolls back the receipt if the signer expires while waiting to write the audit', async () => {
    const { grantId, eventId } = await queued();
    await sb.deps.pool.query('UPDATE role_grants SET expires_at=$1 WHERE id=$2', [new Date(+sb.clock.now() + 1000), grantId]);
    const before = await unchanged();
    const pending = duringAuditWait(eventId, async () => { sb.clock.advance(1000); });
    expect(await pending).toMatchObject({ httpStatus: 403 });
    expect(await audits()).toEqual([]);
    expect(await unchanged()).toEqual(before);
  });

  it('rejects a second committed producer event arriving during the audit wait and rolls back', async () => {
    const { eventId } = await queued();
    let before;
    const result = await duringAuditWait(eventId, async () => {
      await sb.deps.pool.query(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
        SELECT event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at FROM outbox WHERE id=$1`,
      [eventId]);
      before = await unchanged();
    });
    expect(result).toMatchObject({ httpStatus: 409, code: 'invalid_recheck_evidence' });
    await expect(consume(eventId)).rejects.toThrow('invalid_recheck_evidence');
    expect(await audits()).toEqual([]);
    expect(await unchanged()).toEqual(before);
  });

  it('rolls back when the clock moves behind the result during the audit wait', async () => {
    const { eventId } = await queued();
    const before = await unchanged();
    sb.clock.advance(1000);
    const result = await duringAuditWait(eventId, async () => { sb.clock.advance(-1); });
    expect(result).toMatchObject({ httpStatus: 409 });
    expect(await audits()).toEqual([]);
    expect(await unchanged()).toEqual(before);
  });

  it('refuses a future receipt until its time, even when its request is already current', async () => {
    const { eventId } = await queued();
    sb.clock.advance(1000);
    const result = await consume(eventId);
    sb.clock.advance(-1);
    await expect(consume(eventId)).rejects.toMatchObject({ httpStatus: 409 });
    sb.clock.advance(1);
    expect(await consume(eventId)).toEqual(result);
    expect(await audits()).toHaveLength(1);
  });

  it.each([
    ['before the request', -1, { findingCount: 2 }],
    ['after the clock', 1, { findingCount: 2 }],
    ['missing count', 0, {}],
    ['extra field', 0, { findingCount: 2, extra: 'unexpected' }],
    ['string count', 0, { findingCount: '2' }],
    ['fractional count', 0, { findingCount: 1.5 }],
    ['impossible count', 0, { findingCount: 4 }],
  ] as const)('refuses a malformed service receipt with %s', async (_, offsetMicros, fields) => {
    const { eventId, reviewId } = await queued();
    await sb.deps.pool.query(`WITH successor AS (
      INSERT INTO economics_reviews(issue,reference,version,maker_id,market_id,status,reason,evidence_ref,action,recorded_at)
      SELECT issue,reference,version+1,maker_id,market_id,'open','authoritative_recheck',evidence_ref,'investigate',
        recorded_at + ($2::int * interval '1 microsecond') FROM economics_reviews WHERE id=$1 RETURNING *
    ) INSERT INTO audit_events(actor_kind,action,subject_type,subject_id,market_id,after,at)
      SELECT 'service','economics.rechecked','economics_review',id,market_id,$3,recorded_at FROM successor`,
    [reviewId, offsetMicros, { eventId, requestId: reviewId, version: 3, ...fields }]);
    const before = await unchanged();
    await expect(consume(eventId)).rejects.toMatchObject({ httpStatus: 409 });
    expect(await audits()).toHaveLength(1);
    expect(await unchanged()).toEqual(before);
  });

  it('refuses missing, future, altered and ambiguous producer evidence', async () => {
    const { eventId } = await queued();
    const db = sb.deps.pool;
    await expect(consume(randomUUID())).rejects.toThrow();
    sb.clock.advance(-1);
    await expect(consume(eventId)).rejects.toThrow();
    sb.clock.advance(1);
    const { rows: [e] } = await db.query('SELECT payload FROM outbox WHERE id=$1', [eventId]);
    for (const change of [{ previousReviewId: randomUUID() }, { orderId: randomUUID() }, { bps: 0 }, { version: 1 }]) {
      await db.query('UPDATE outbox SET payload=$1 WHERE id=$2', [{ ...e.payload, ...change }, eventId]);
      await expect(consume(eventId)).rejects.toThrow();
    }
    await db.query('UPDATE outbox SET payload=$1 WHERE id=$2', [e.payload, eventId]);
    const { rows: [copy] } = await db.query(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
      SELECT event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at FROM outbox WHERE id=$1 RETURNING id`,
    [eventId]);
    await expect(consume(copy.id)).rejects.toThrow();
    await expect(consume(eventId)).rejects.toThrow();
    expect(await audits()).toEqual([]);
  });

  it('refuses a superseded revision after waiting on the order and never reopens a resolved review', async () => {
    const { orderId, reviewId, eventId } = await queued();
    const db = sb.deps.pool;
    const blocker = await db.connect();
    let pending: Promise<unknown> | undefined;
    let blocked = false;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [orderId]);
      pending = consume(eventId).catch(error => error);
      for (let i = 0; i < 250 && !blocked; i++) {
        blocked = !!(await blocker.query(`SELECT 1 FROM pg_locks WHERE NOT granted
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount;
        if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
      }
      await blocker.query(`INSERT INTO economics_reviews(issue,reference,version,maker_id,market_id,status,reason,recorded_at)
        SELECT issue,reference,version+1,maker_id,market_id,'resolved','fixture',recorded_at FROM economics_reviews WHERE id=$1`,
      [reviewId]);
      await blocker.query('COMMIT');
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
    }
    expect(blocked).toBe(true);
    expect(await pending).toMatchObject({ httpStatus: 409 });
    expect(await audits()).toEqual([]);
    expect((await db.query('SELECT status FROM economics_reviews WHERE version=3')).rows).toEqual([{ status: 'resolved' }]);
  });
});
