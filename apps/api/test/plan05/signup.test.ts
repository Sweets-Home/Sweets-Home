import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { api, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { acquisitionSource, reviewAcquisition, setSyntheticSignupVerifier } from '../../src/modules/identity/acquisition';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const DAY = 86_400_000;
const password = 'Synthetic-password-123';
const email = 'signup@example.test';

describe('P05-04 signup attribution', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb.app.close(); });

  const signup = (referralContextId?: string, address = email, extra: Record<string, unknown> = {}) =>
    api(sb, null, 'POST', '/v1/auth/signup', { email: address, password, displayName: 'Synthetic', referralContextId, ...extra });
  const login = (referralContextId?: string, pass = password) =>
    api(sb, null, 'POST', '/v1/auth/login', { email, password: pass, referralContextId });
  const context = async (maker = P.makerA as string) => {
    const link = await api(sb, maker, 'POST', '/v1/maker/referral-links', { purpose: 'storefront' });
    const linkToken = new URL(link.body.shareUrl).pathname.split('/').at(-1);
    const result = await api(sb, null, 'POST', '/v1/referrals/resolve', { linkToken });
    expect(result.status).toBe(200);
    return result.body.contextId as string;
  };
  const rows = async (sql: string, params: unknown[] = []) => (await sb.deps.pool.query(sql, params)).rows;

  it('keeps ordinary signup available without server proof, ignores forged contexts and rejects client identity claims', async () => {
    const token = await context();
    expect((await signup(token, email, { verifiedIdentity: randomUUID() })).status).toBe(422);
    expect((await signup(token, email, { makerId: C.makers.b })).status).toBe(422);
    expect((await signup('malformed')).status).toBe(422);
    const result = await signup(token);
    expect(result.status).toBe(201);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(Object.keys(result.body).sort()).toEqual(['displayName', 'expiresAt', 'personId', 'token']);
    expect((await signup('sah_ref_' + 'f'.repeat(64), 'other@example.test')).status).toBe(201);
    expect(await rows('SELECT state FROM referral_contexts')).toEqual([{ state: 'discarded' }]);
    expect(await rows('SELECT id FROM customer_acquisitions')).toEqual([]);
  });

  it('discards on successful login only, including recovery of a lost response', async () => {
    const first = await signup();
    const pending = await context();
    expect((await login(pending, 'wrong')).status).toBe(401);
    expect(await rows('SELECT state FROM referral_contexts')).toEqual([{ state: 'open' }]);
    const recovered = await login(pending);
    expect(recovered.status).toBe(200);
    expect(recovered.body.personId).toBe(first.body.personId);
    expect(await rows('SELECT state FROM referral_contexts')).toEqual([{ state: 'discarded' }]);
    expect(await rows('SELECT id FROM customer_acquisitions')).toEqual([]);
  });

  // Simulates independent server confirmation, including context ownership across devices.
  const verify = (contexts: string[], subjectId: string = randomUUID(), account = email, existing = false) => {
    setSyntheticSignupVerifier(sb.deps, () => ({ subjectId, account, existing, contexts }));
    return subjectId;
  };
  const source = (customerId: string, makerId: string) => acquisitionSource(sb.deps.pool, customerId, makerId);
  const register = async (maker: string, account: string) => {
    const token = await context(maker);
    verify([token], randomUUID(), account);
    const result = await signup(token, account);
    expect(result.status).toBe(201);
    return result.body.personId as string;
  };
  const barrier = async <T>(block: (tx: Tx) => Promise<unknown>, start: () => Promise<T>, n = 1,
    afterWait?: (tx: Tx) => Promise<void>) => {
    let pending!: Promise<T>;
    await withTx(sb.deps.pool, async (tx) => {
      await block(tx);
      const [{ pid }] = (await tx.query('SELECT pg_backend_pid() AS pid')).rows;
      pending = start();
      // An independent observer sees new connections, even when the holder already read pg_stat_activity.
      await expect.poll(async () => (await sb.deps.pool.query(
        `SELECT count(*) AS n FROM pg_stat_activity
         WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`, [pid])).rows[0].n,
        { timeout: 15_000 }).toBe(n);
      await afterWait?.(tx);
    });
    return pending;
  };

  it('binds the first valid server claim across devices even if the later link signs up first', async () => {
    const first = await context();
    sb.clock.advance(1000);
    const later = await context(P.makerB);
    const subject = verify([later, first]);
    const results = await barrier((tx) => tx.query('LOCK TABLE persons IN SHARE MODE'),
      () => Promise.all([signup(later), signup(first, email.toUpperCase())]), 2);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    const reader = await sb.deps.pool.connect();
    try {
      const committed = (await reader.query('SELECT * FROM customer_acquisitions')).rows;
      expect(committed).toHaveLength(1);
      const [pair] = committed;
      expect(pair.maker_id).toBe(C.makers.a);
      expect(pair.identity_digest).toMatch(/^[a-f0-9]{64}$/);
      expect((await reader.query('SELECT state FROM referral_contexts ORDER BY created_at')).rows)
        .toEqual([{ state: 'consumed' }, { state: 'discarded' }]);
      expect((await reader.query('SELECT kind,version,customer_id FROM acquisition_events')).rows)
        .toEqual([{ kind: 'acquired', version: 1, customer_id: pair.customer_id }]);
      expect((await reader.query('SELECT person_id FROM customer_credentials')).rows).toEqual([{ person_id: pair.customer_id }]);
      expect((await reader.query('SELECT person_id FROM customer_sessions')).rows).toEqual([{ person_id: pair.customer_id }]);
      for (const table of ['customer_acquisitions','acquisition_events','audit_events']) {
        const stored = JSON.stringify((await reader.query('SELECT * FROM ' + table)).rows);
        for (const raw of [subject, email, first, later]) expect(stored).not.toContain(raw);
      }
      expect(await source(pair.customer_id, C.makers.a)).toEqual({ source: 'acquired', acquisitionId: pair.id });
      expect(await source(pair.customer_id, C.makers.b)).toEqual({ source: 'marketplace' });
      expect(await source(P.buyer1, C.makers.a)).toEqual({ source: 'marketplace' });
    } finally { reader.release(); }
  });

  it('retains the first eligible claim when the submitted later link was revoked', async () => {
    const first = await context(P.makerA);
    sb.clock.advance(1000);
    const later = await context(P.makerB);
    verify([later, first]);
    const [link] = await rows('SELECT id FROM maker_links WHERE maker_id=$1', [C.makers.b]);
    const revoked = await api(sb, P.makerB, 'POST', `/v1/maker/referral-links/${link.id}/revoke`, { reason: 'Replaced poster' });
    expect(revoked.status).toBe(200);
    const result = await signup(later);
    expect(result.status).toBe(201);
    expect(await source(result.body.personId, C.makers.a)).toMatchObject({ source: 'acquired' });
    expect(await source(result.body.personId, C.makers.b)).toEqual({ source: 'marketplace' });
    expect(await rows('SELECT state FROM referral_contexts ORDER BY created_at'))
      .toEqual([{ state: 'consumed' }, { state: 'discarded' }]);
  });

  it('never starts a pair from account recovery, an authenticated visit or a first purchase', async () => {
    const pending = await context();
    const person = await register(P.makerA, email);
    const original = await source(person, C.makers.a);
    expect(original.source).toBe('acquired');
    expect((await login(pending)).body.personId).toBe(person);
    const later = await context(P.makerB);
    const issued = await api(sb, P.makerB, 'POST', '/v1/maker/referral-links', { purpose: 'storefront' });
    const signedIn = await api(sb, person, 'POST', '/v1/referrals/resolve', {
      linkToken: new URL(issued.body.shareUrl).pathname.split('/').at(-1), contextId: later,
    });
    expect(signedIn.body.contextId).toBeNull();
    const item = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908 };
    await setupPayment(sb, P.buyer1);
    await placeConfirmedOrder(sb, P.buyer1, item);
    expect(await source(P.buyer1, C.makers.a)).toEqual({ source: 'marketplace' });
    await setupPayment(sb, person);
    await placeConfirmedOrder(sb, person, item);
    expect(await source(person, C.makers.a)).toEqual(original);
    await placeConfirmedOrder(sb, person, { ...item, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
    expect(await source(person, C.makers.a)).toEqual(original);
    expect(await source(person, C.makers.b)).toEqual({ source: 'marketplace' });
    expect(await rows('SELECT kind FROM acquisition_events')).toEqual([{ kind: 'acquired' }]);
    expect(await rows('SELECT id FROM acquisition_milestones')).toEqual([]);
  });

  it.each([false, true])('remembers a verified subject on recreation, with initial referral %s', async hadReferral => {
    const first = hadReferral ? await context() : undefined;
    const subject = verify(first ? [first] : []);
    expect((await signup(first)).status).toBe(201);
    const later = await context(P.makerB);
    verify([later], subject, 'again@example.test');
    const next = await signup(later, 'again@example.test');
    expect(next.status).toBe(201);
    expect(await source(next.body.personId, C.makers.b)).toEqual({ source: 'marketplace' });
    expect(await rows('SELECT id FROM customer_acquisitions')).toHaveLength(hadReferral ? 1 : 0);
    expect(await rows("SELECT id FROM referral_contexts WHERE state='open'")).toEqual([]);
  });

  it('declines an existing identity, mismatched proof, wrong session, signed-in signup or forged token', async () => {
    const token = await context();
    verify([token], randomUUID(), email, true);
    expect((await signup(token)).status).toBe(201);
    const second = await context();
    verify([second]);
    expect((await signup(second, 'other@example.test')).status).toBe(201);
    const third = await context();
    verify([second], randomUUID(), 'third@example.test');
    expect((await signup(third, 'third@example.test')).status).toBe(201);
    const signed = await context();
    verify([signed], randomUUID(), 'fourth@example.test');
    expect((await api(sb, P.buyer1, 'POST', '/v1/auth/signup', { email: 'fourth@example.test', displayName: 'Test', password, referralContextId: signed })).status).toBe(201);
    const forged = 'sah_ref_' + '1'.repeat(64);
    verify([forged], randomUUID(), 'fifth@example.test');
    expect((await signup(forged, 'fifth@example.test')).status).toBe(201);
    expect(await rows('SELECT id FROM customer_acquisitions')).toEqual([]);
  });

  it.each(['expired','revoked','restricted'])('revalidates after the maker lock wait when %s', async condition => {
    const token = await context();
    verify([token]);
    const result = await barrier(tx => tx.query('SELECT 1 FROM makers WHERE id=$1 FOR UPDATE', [C.makers.a]),
      () => signup(token), 1, async tx => {
        if (condition === 'expired') sb.clock.advance(30 * DAY);
        if (condition === 'restricted') await tx.query("UPDATE makers SET status='restricted' WHERE id=$1", [C.makers.a]);
        if (condition === 'revoked') await tx.query("UPDATE maker_links SET status='revoked',revoked_at=$1", [sb.clock.now()]);
      });
    expect(result).toMatchObject({ status: 201 });
    expect(await rows('SELECT id FROM customer_acquisitions')).toEqual([]);
    expect(await rows("SELECT id FROM referral_contexts WHERE state='open'")).toEqual([]);
  });

  it('rolls back the entire signup on a session failure and allows an ordinary retry', async () => {
    const token = await context();
    verify([token]);
    await rows('CREATE TRIGGER refuse_session BEFORE INSERT ON customer_sessions FOR EACH ROW EXECUTE FUNCTION forbid_mutation()');
    try { expect((await signup(token)).status).toBe(500); }
    finally { await rows('DROP TRIGGER refuse_session ON customer_sessions'); }
    expect(await rows('SELECT id FROM persons WHERE email=$1', [email])).toEqual([]);
    expect(await rows('SELECT state FROM referral_contexts')).toEqual([{ state: 'open' }]);
    expect(await rows('SELECT id FROM customer_acquisitions')).toEqual([]);
    expect((await signup(token)).status).toBe(201);
    expect(await rows('SELECT maker_id FROM customer_acquisitions')).toEqual([{ maker_id: C.makers.a }]);
  });

  const review = (input: object, actorId: string = P.founderA, key: string = randomUUID()) =>
    reviewAcquisition(sb.deps, actorId, key, { reason: 'Synthetic review', evidenceRef: 'case-01', ...input });

  it('requires current platform owner authority, evidence and matching versions for internal corrections', async () => {
    const customerId = await register(P.makerA, email);
    const input = { kind: 'correct', customerId, makerId: C.makers.b, expectedVersion: 1 };
    await expect(review(input, P.support)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(review({ ...input, evidenceRef: ' ' })).rejects.toThrow();
    await expect(review({ ...input, reason: '' })).rejects.toThrow();
    await expect(review({ ...input, makerId: randomUUID() })).rejects.toMatchObject({ httpStatus: 404 });
    const key = randomUUID();
    const changed = await review(input, P.founderA, key);
    expect(await review(input, P.founderA, key)).toMatchObject({ body: changed.body, replayed: true });
    await expect(review({ ...input, reason: 'changed' }, P.founderA, key)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(review(input)).rejects.toMatchObject({ httpStatus: 409 });
    expect(await source(customerId, C.makers.a)).toEqual({ source: 'marketplace' });
    expect((await source(customerId, C.makers.b)).source).toBe('acquired');
    expect(await rows('SELECT maker_id FROM customer_acquisitions')).toEqual([{ maker_id: C.makers.a }]);
    expect(await rows('SELECT kind, previous_version, actor_id, evidence_ref FROM acquisition_events WHERE version=2'))
      .toEqual([{ kind: 'corrected', previous_version: 1, actor_id: P.founderA, evidence_ref: 'case-01' }]);
    expect(await rows("SELECT id FROM audit_events WHERE action='acquisition.corrected'")).toHaveLength(1);
  });

  it('rechecks the owner grant after waiting for an account lock', async () => {
    const customerId = await register(P.makerA, email);
    await expect(barrier(tx => tx.query("SELECT pg_advisory_xact_lock(hashtextextended('plan05-acquisition:' || $1,0))", [customerId]),
      () => review({ kind: 'correct', customerId, makerId: C.makers.b, expectedVersion: 1 }), 1,
      async tx => { await tx.query("UPDATE role_grants SET revoked_at=$2,revoked_by=$1,revoke_reason='fixture' WHERE person_id=$1 AND role='OWN'", [P.founderA, sb.clock.now()]); }))
      .rejects.toMatchObject({ httpStatus: 403 });
    expect(await rows('SELECT kind FROM acquisition_events')).toEqual([{ kind: 'acquired' }]);
  });

  it.each([
    { wait: 'pair lookup', lock: 'LOCK TABLE acquisition_events IN ACCESS EXCLUSIVE MODE', expectedVersion: 1 },
    { wait: 'protected conflict', lock: 'LOCK TABLE acquisition_events IN ACCESS EXCLUSIVE MODE', expectedVersion: 0 },
    { wait: 'receipt insert', lock: 'LOCK TABLE commands IN SHARE MODE', expectedVersion: 1 },
  ])('refuses a correction on grant expiry during the $wait', async ({ lock, expectedVersion }) => {
    const customerId = await register(P.makerA, email);
    await rows("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OWN'",
      [new Date(sb.clock.now().getTime() + 1), P.founderA]);
    const request = { kind: 'correct', customerId, makerId: C.makers.b, expectedVersion };
    await expect(barrier(tx => tx.query(lock), () => review(request), 1, async () => { sb.clock.advance(1); }))
      .rejects.toMatchObject({ httpStatus: 403 });
    expect(await rows('SELECT kind FROM acquisition_events')).toEqual([{ kind: 'acquired' }]);
    expect(await rows("SELECT id FROM audit_events WHERE action='acquisition.corrected'")).toEqual([]);
    expect(await rows("SELECT actor_id FROM commands WHERE verb='acquisition.review'")).toEqual([]);
    expect((await source(customerId, C.makers.a)).source).toBe('acquired');
  });

  it('rechecks owner authority after waiting to replay a correction', async () => {
    const customerId = await register(P.makerA, email);
    const key = randomUUID();
    const replay = () => review({ kind: 'correct', customerId, makerId: C.makers.b, expectedVersion: 1 }, P.founderA, key);
    expect((await replay()).statusCode).toBe(200);
    await rows("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OWN'",
      [new Date(sb.clock.now().getTime() + 1), P.founderA]);
    await expect(barrier(tx => tx.query('LOCK TABLE commands IN ACCESS EXCLUSIVE MODE'), replay, 1,
      async () => { sb.clock.advance(1); })).rejects.toMatchObject({ httpStatus: 403 });
    expect(await rows("SELECT version FROM acquisition_events WHERE kind='corrected'")).toEqual([{ version: 2 }]);
  });

  it('has no active verifier or correction path under the restore fence', async () => {
    const token = await context();
    verify([token]);
    sb.deps.config.RESTORE_FENCE = '1';
    expect(() => verify([token])).toThrow();
    expect((await signup(token)).status).toBe(201);
    expect(await rows('SELECT id FROM customer_acquisitions')).toEqual([]);
    await expect(review({})).rejects.toMatchObject({ httpStatus: 403 });
  });

  it('moves a sole pair to a survivor without a previous acquisition and refuses to revive the old holder', async () => {
    const original = await register(P.makerA, email);
    const pair = await source(original, C.makers.a);
    await review({ kind: 'merge', customerId: P.buyer1, otherId: original, expectedVersion: 0, otherExpectedVersion: 1 });
    expect(await source(P.buyer1, C.makers.a)).toEqual(pair);
    expect(await source(original, C.makers.a)).toEqual({ source: 'marketplace' });
    await expect(review({ kind: 'merge', customerId: original, otherId: P.buyer1, expectedVersion: 0, otherExpectedVersion: 2 }))
      .rejects.toMatchObject({ httpStatus: 409 });
  });

  it.each([true, false])('retains the earliest verified acquisition on merge, survivor was first %s', async firstSurvives => {
    const first = await register(P.makerA, email);
    sb.clock.advance(1000);
    const later = await register(P.makerB, 'later@example.test');
    const customerId = firstSurvives ? first : later;
    const otherId = firstSurvives ? later : first;
    const earliest = await source(first, C.makers.a);
    const input = { kind: 'merge', customerId, otherId, expectedVersion: 1, otherExpectedVersion: 1 };
    await expect(review({ ...input, otherExpectedVersion: 0 })).rejects.toMatchObject({ httpStatus: 409 });
    await review(input);
    expect(await source(customerId, C.makers.a)).toEqual(earliest);
    expect(await source(customerId, C.makers.b)).toEqual({ source: 'marketplace' });
    expect(await source(otherId, C.makers.a)).toEqual({ source: 'marketplace' });
    expect(await rows('SELECT kind, customer_id FROM acquisition_events WHERE version=2 ORDER BY kind'))
      .toEqual([{ kind: 'merged', customer_id: customerId }, { kind: 'voided', customer_id: later }]);
    expect(await rows('SELECT customer_id FROM acquisition_accounts WHERE acquisition_id=$1', [(earliest as {acquisitionId: string}).acquisitionId]))
      .toHaveLength(2);
  });
});
