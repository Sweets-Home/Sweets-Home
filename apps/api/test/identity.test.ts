import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config';
import { createPool } from '../src/db/pool';
import { issueDevToken, verifyDevToken } from '../src/http/auth';
import { hasRole } from '../src/modules/identity/actor';
import { assertCheckoutOpen } from '../src/modules/markets/markets';
import { FakePaymentProvider } from '../src/modules/payments/fake-provider';
import { FakeClock } from '../src/platform/clock';
import { createPaymentProvider } from '../src/platform/payment-factory';
import { api, tokenFor, type Sandbox } from '../src/sandbox/driver';
import { SANDBOX_IDS } from '../src/sandbox/seed';
import { buildServer } from '../src/server';
import { freshSandbox } from './helpers/sandbox';

const fixtureConfig = loadConfig({
  APP_ENV: 'test',
  DATABASE_URL: 'postgres://fixture:fixture@localhost/unused',
  DEV_TOKEN_SECRET: 'synthetic-local-test-secret-0123456789',
  HANDOFF_CODE_SECRET: 'synthetic-handoff-0123456789',
  PAYMENT_PROVIDER: 'fake',
  CORS_ORIGINS: 'https://fixture.example',
});

describe('identity HTTP unit', () => {
  const pool = createPool(fixtureConfig.DATABASE_URL);
  const clock = new FakeClock();
  let app: Awaited<ReturnType<typeof buildServer>>;

  beforeEach(async () => {
    const deps = { pool, config: fixtureConfig, clock, payments: new FakePaymentProvider() };
    app = await buildServer(deps);
  });

  afterEach(async () => { await app.close(); });
  afterAll(async () => { await pool.end(); });

  it('rejects requests without a bearer before accessing identity storage', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/me' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: { code: 'unauthenticated', messageKey: 'errors.unauthenticated' } });
    expect(pool.totalCount).toBe(0);
  });

  it('rejects an invalid bearer before accessing identity storage', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer not-a-token' } });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
    expect(pool.totalCount).toBe(0);
  });

  it('rejects configuration outside the sandbox before registering persona routes', async () => {
    const config = { ...fixtureConfig, APP_ENV: 'production' } as unknown as Config;
    await expect(buildServer({ config, pool, clock, payments: new FakePaymentProvider() })).rejects.toThrow(/sandbox/i);
    expect(pool.totalCount).toBe(0);
  });

  it('uses the explicit sandbox clock for token validity, with expiration at equality', async () => {
    const now = new Date('2026-12-07T15:00:00.000Z');
    const person = SANDBOX_IDS.people.buyer1;
    const token = await issueDevToken(fixtureConfig.DEV_TOKEN_SECRET, person, now);
    await expect(verifyDevToken(fixtureConfig.DEV_TOKEN_SECRET, token, now)).resolves.toBe(person);
    await expect(verifyDevToken(fixtureConfig.DEV_TOKEN_SECRET, token, new Date(now.getTime() - 1000))).rejects.toThrow();
    await expect(verifyDevToken(fixtureConfig.DEV_TOKEN_SECRET, token, new Date(now.getTime() + 8 * 3600_000))).rejects.toThrow();
    await expect(verifyDevToken(fixtureConfig.HANDOFF_CODE_SECRET, token, now)).rejects.toThrow();
  });

  it('keeps CORS allowlisting and exposes idempotent replay to the browser', async () => {
    const headers = {
      origin: 'https://fixture.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization, content-type, idempotency-key',
    };
    const preflight = await app.inject({ method: 'OPTIONS', url: '/v1/ops/grants', headers });
    expect(preflight.headers['access-control-allow-origin']).toBe(headers.origin);
    expect(preflight.headers['access-control-allow-headers']).toContain('idempotency-key');
    const response = await app.inject({ method: 'GET', url: '/v1/me', headers: { origin: headers.origin } });
    expect(response.headers['access-control-expose-headers']).toContain('idempotent-replayed');
  });

  it('creates only the integrated fake provider and refuses Stripe startup', async () => {
    await expect(createPaymentProvider(fixtureConfig, clock)).resolves.toBeInstanceOf(FakePaymentProvider);
    await expect(createPaymentProvider({ ...fixtureConfig, PAYMENT_PROVIDER: 'stripe' }, clock)).rejects.toThrow(/Stripe/i);
  });
});

describe('identity and command PostgreSQL', () => {
  const { people, markets } = SANDBOX_IDS;
  const pause = `/v1/ops/markets/${markets.pilot}/pause`;
  const resume = `/v1/ops/markets/${markets.pilot}/resume`;
  const grantPath = '/v1/ops/grants';
  let sb: Sandbox;

  beforeEach(async () => { ({ sb } = await freshSandbox()); });
  afterEach(async () => { await sb?.app.close(); });

  it('lists and authenticates only seeded personas without creating users or issuing owner roles', async () => {
    const unlisted = 'b4e6b99a-f258-4d1c-8ea7-77d15babb3a8';
    await sb.deps.pool.query('INSERT INTO persons (id, display_name, email) VALUES ($1, $2, $3)',
      [unlisted, 'Unlisted synthetic account', 'unlisted@example.test']);
    const listed = await api(sb, null, 'GET', '/v1/dev/personas');
    expect(listed.status).toBe(200);
    expect(listed.body.personas.map((entry: { id: string }) => entry.id).sort()).toEqual(Object.values(people).sort());
    expect((await api(sb, null, 'POST', '/v1/dev/sessions', { personId: unlisted })).status).toBe(404);
    const signedIn = await api(sb, null, 'POST', '/v1/dev/sessions', { personId: people.buyer1 });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers['cache-control']).toBe('no-store');
    const me = await sb.app.inject({
      method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${signedIn.body.token}` },
    });
    expect(me.json()).toMatchObject({ personId: people.buyer1, grants: [] });
  });

  it('adds a scoped role to the same identity without treating roles as different people', async () => {
    const before = await api(sb, people.support, 'GET', '/v1/me');
    expect(before.body.grants).toEqual([{ role: 'SUP', marketId: markets.pilot, expiresAt: null }]);
    const result = await api(sb, people.founderA, 'POST', grantPath, {
      personId: people.support, role: 'LEAD', marketId: markets.pilot, expiresAt: null,
    });
    expect(result.status).toBe(201);
    const after = await api(sb, people.support, 'GET', '/v1/me');
    expect(after.body).toMatchObject({
      personId: before.body.personId,
      grants: [{ role: 'LEAD', marketId: markets.pilot, expiresAt: null },
        { role: 'SUP', marketId: markets.pilot, expiresAt: null }],
    });
    const saved = await sb.deps.pool.query('SELECT granted_by, market_id FROM role_grants WHERE id = $1', [result.body.grantId]);
    expect(saved.rows).toEqual([{ granted_by: people.founderA, market_id: markets.pilot }]);
  });

  it('prevents self-grants, owner changes and cross-scope or elevated administrator delegation', async () => {
    const assign = (actor: string, personId: string, role: string, marketId: string | null) =>
      api(sb, actor, 'POST', grantPath, { personId, role, marketId, expiresAt: null });
    expect((await assign(people.founderA, people.founderA, 'COMP', null)).body.error.code).toBe('self_grant_forbidden');
    expect((await assign(people.founderA, people.buyer1, 'OWN', null)).body.error.code).toBe('owner_grant_requires_approval');
    expect((await assign(people.founderA, people.support, 'ADM', markets.pilot)).status).toBe(201);
    expect((await assign(people.support, people.buyer1, 'OPS', markets.pilot)).status).toBe(201);
    for (const [role, market] of [['OPS', markets.london], ['OPS', null], ['FIN', markets.pilot], ['ADM', markets.pilot]] as const) {
      expect((await assign(people.support, people.buyer1, role, market)).status).toBe(403);
    }
    expect((await api(sb, people.buyer1, 'POST', `/v1/ops/markets/${markets.london}/pause`, { reason: 'wrong scope' })).status).toBe(403);
  });

  it('requires the two-founder flow to grant or revoke Finance and Owner permissions', async () => {
    for (const role of ['FIN', 'OWN']) {
      expect((await api(sb, people.founderA, 'POST', grantPath, {
        personId: people.support, role, marketId: null, expiresAt: null,
      })).status).toBe(403);
      const { rows: [grant] } = await sb.deps.pool.query(
        'SELECT id FROM role_grants WHERE person_id=$1 AND role=$2', [people.founderA, role],
      );
      expect((await api(sb, people.founderB, 'POST', `${grantPath}/${grant.id}/revoke`, { reason: 'single signer' })).status)
        .toBe(403);
      expect((await sb.deps.pool.query('SELECT revoked_at FROM role_grants WHERE id=$1', [grant.id])).rows)
        .toEqual([{ revoked_at: null }]);
    }
  });

  it('expires authority at the deadline and stops honouring a revoked grant immediately', async () => {
    const at = '2026-12-07T16:00:00.000Z';
    const role = { personId: people.support, role: 'OPS', marketId: markets.pilot, expiresAt: at };
    const initial = await api(sb, people.founderA, 'POST', grantPath, role);
    expect(initial.status).toBe(201);
    expect((await api(sb, people.support, 'POST', pause, { reason: 'drill' })).status).toBe(200);
    expect((await api(sb, people.support, 'POST', resume, { reason: 'drill' })).status).toBe(200);
    sb.clock.set(at);
    expect((await api(sb, people.support, 'POST', pause, { reason: 'expired' })).status).toBe(403);
    const nextRole = { ...role, expiresAt: null };
    const key = { idempotencyKey: 'add-support-ops-exactly-once' };
    const next = await api(sb, people.founderA, 'POST', grantPath, nextRole, key);
    expect(next.status).toBe(201);
    const revoke = await api(sb, people.founderB, 'POST', `${grantPath}/${next.body.grantId}/revoke`, { reason: 'coverage changed' });
    expect(revoke.body).toEqual({ grantId: next.body.grantId, revoked: true });
    const replay = await api(sb, people.founderA, 'POST', grantPath, nextRole, key);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(next.body);
    expect((await api(sb, people.support, 'POST', pause, { reason: 'revoked' })).status).toBe(403);
    const saved = await sb.deps.pool.query('SELECT revoked_by, revoke_reason, revoked_at FROM role_grants WHERE id = $1', [next.body.grantId]);
    expect(saved.rows).toEqual([{ revoked_by: people.founderB, revoke_reason: 'coverage changed', revoked_at: new Date(at) }]);
  });

  it('rechecks authority after a market lock wait when the actor grant is concurrently revoked', async () => {
    const issued = await api(sb, people.founderA, 'POST', grantPath, {
      personId: people.support, role: 'OPS', marketId: markets.pilot, expiresAt: null,
    });
    expect(issued.status).toBe(201);
    const blocker = await sb.deps.pool.connect();
    let paused: ReturnType<typeof api> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM markets WHERE id = $1 FOR UPDATE', [markets.pilot]);
      paused = api(sb, people.support, 'POST', pause, { reason: 'must wait' });
      await vi.waitFor(async () => {
        const { rows } = await sb.deps.pool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'
               AND query LIKE '%FROM markets WHERE id = $1 FOR UPDATE%') AS waiting`,
        );
        expect(rows[0].waiting).toBe(true);
      }, { timeout: 5000, interval: 20 });
      const revoked = await api(sb, people.founderB, 'POST', `${grantPath}/${issued.body.grantId}/revoke`, { reason: 'concurrent closeout' });
      expect(revoked.status).toBe(200);
    } finally {
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
      // Wait for the request even if an assertion failed, so the next test can safely reset.
      await paused?.catch(() => undefined);
    }
    const result = await paused;
    expect(result?.status).toBe(403);
    expect(result?.body).toMatchObject({ error: { code: 'missing_grant' } });
    expect((await api(sb, null, 'GET', `/v1/markets/${markets.pilot}`)).body).toMatchObject({
      checkoutEnabled: true, state: 'active', version: 1,
    });
  });

  it('pauses new checkout only, retains browsing and records a single audited outbox transition', async () => {
    expect((await api(sb, people.support, 'POST', pause, { reason: 'coverage ended' })).status).toBe(403);
    const body = { reason: 'coverage ended' };
    const before = await api(sb, null, 'GET', `/v1/markets/${markets.pilot}`);
    expect(() => assertCheckoutOpen(before.body)).not.toThrow();
    const first = await api(sb, people.founderB, 'POST', pause, body, { idempotencyKey: 'pause-once-key' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ state: 'paused', checkoutEnabled: false, browsingEnabled: true, version: 2 });
    expect(() => assertCheckoutOpen(first.body)).toThrow('market_paused');
    const replay = await api(sb, people.founderB, 'POST', pause, body, { idempotencyKey: 'pause-once-key' });
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    const conflict = await api(sb, people.founderB, 'POST', pause, { reason: 'changed reason' }, { idempotencyKey: 'pause-once-key' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('idempotency_key_reused');
    const visible = await api(sb, null, 'GET', `/v1/markets/${markets.pilot}`);
    expect(visible.body).toEqual(first.body);
    const audit = await sb.deps.pool.query('SELECT action, reason, actor_id FROM audit_events WHERE subject_id = $1', [markets.pilot]);
    expect(audit.rows).toEqual([{ action: 'market.paused', reason: body.reason, actor_id: people.founderB }]);
    const outbox = await sb.deps.pool.query('SELECT event_type, aggregate_version FROM outbox WHERE aggregate_id = $1', [markets.pilot]);
    expect(outbox.rows).toEqual([{ event_type: 'market.checkout_changed', aggregate_version: 2 }]);
  });

  it('rejects missing idempotency keys, malformed target IDs and client-supplied authority', async () => {
    const noKey = await sb.app.inject({
      method: 'POST', url: pause, payload: { reason: 'drill' },
      headers: { authorization: `Bearer ${await tokenFor(sb, people.founderB)}` },
    });
    expect(noKey.statusCode).toBe(422);
    expect(noKey.json().error.code).toBe('idempotency_key_required');
    expect((await api(sb, people.founderB, 'POST', '/v1/ops/markets/invalid/pause', { reason: 'drill' })).status).toBe(422);
    expect((await api(sb, people.support, 'POST', pause, { reason: 'drill', actorId: people.founderB })).status).toBe(422);
    expect((await api(sb, people.founderB, 'POST', `/v1/ops/markets/${markets.london}/resume`, { reason: 'drill' })).status).toBe(409);
    expect(hasRole({ personId: people.support, grants: [{ id: 'scoped', role: 'SUP', marketId: markets.pilot, expiresAt: null }] },
      'SUP', null)).toBe(false);
  });
});
