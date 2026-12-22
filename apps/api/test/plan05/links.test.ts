import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config';
import { withTx, type Tx } from '../../src/db/pool';
import { consumeReferral, discardReferral } from '../../src/modules/identity/referral-links';
import { FakeClock } from '../../src/platform/clock';
import { api, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const P = SANDBOX_IDS.people;
const DAY = 86_400_000;

describe('P05-03 verified maker links', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb.app.close(); });

  const clock = () => sb.deps.clock as FakeClock;
  const issue = (who: string | null, body: unknown = { purpose: 'storefront' }) => api(sb, who, 'POST', '/v1/maker/referral-links', body);
  const tokenOf = (shareUrl: string) => new URL(shareUrl).pathname.split('/').at(-1)!;
  const linkFor = async (who: string) => { const r = await issue(who); return { id: r.body.linkId as string, token: tokenOf(r.body.shareUrl), url: r.body.shareUrl as string }; };
  const resolve = (linkToken: string, contextId?: string, who: string | null = null) => api(sb, who, 'POST', '/v1/referrals/resolve', { linkToken, ...(contextId ? { contextId } : {}) });
  const revoke = (who: string, id: string, action = 'revoke') => api(sb, who, 'POST', `/v1/maker/referral-links/${id}/${action}`, { reason: 'synthetic' });
  const consume = (contextId: string) => withTx(sb.deps.pool, (tx) => consumeReferral(tx, contextId, sb.deps.clock.now()));
  const count = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, args)).rows[0].n;
  const untouched = async () => {
    for (const table of ['customer_acquisitions', 'acquisition_events', 'acquisition_milestones', 'commission_snapshots']) expect(await count(table), table).toBe(0);
  };

  it('gives an active maker one stable link whose address is what a QR code carries', async () => {
    const first = await issue(P.makerA);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.shareUrl).toMatch(/^http:\/\/localhost:3200\/en\/r\/[A-Za-z0-9_-]{43}$/);
    const again = await issue(P.makerA);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    const listed = await api(sb, P.makerA, 'GET', '/v1/maker/referral-links');
    expect(listed.body.links).toEqual([{ ...first.body, purpose: 'storefront', status: 'active', issuedAt: clock().now().toISOString(), revokedAt: null }]);
    expect((await issue(P.makerB)).body.shareUrl).toMatch(/\/ar\/r\//);
    expect(await count('maker_links')).toBe(2);
  });

  it('creates one link when two devices ask at once, and replays a retry', async () => {
    const both = await Promise.all([issue(P.makerA), issue(P.makerA)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both[0].body).toEqual(both[1].body);
    const key = randomUUID();
    const send = () => api(sb, P.makerB, 'POST', '/v1/maker/referral-links', { purpose: 'storefront' }, { idempotencyKey: key });
    const [a, b] = [await send(), await send()];
    expect(b.body).toEqual(a.body);
    expect(b.status).toBe(a.status);
    expect(await count('maker_links')).toBe(2);
  });

  it('refuses anyone but an active maker, and any maker other than the owner', async () => {
    expect((await issue(null)).status).toBe(401);
    expect((await issue(P.buyer1)).status).toBe(404);
    expect((await issue(P.founderA)).status).toBe(404);
    expect((await issue(P.makerA, { purpose: 'storefront', makerId: C.makers.b })).status).toBe(422);
    expect((await issue(P.makerA, { purpose: 'other' })).status).toBe(422);
    const link = await linkFor(P.makerA);
    expect((await revoke(P.makerB, link.id)).status).toBe(404);
    expect((await revoke(P.makerB, link.id, 'replace')).status).toBe(404);
    await sb.deps.pool.query(`UPDATE makers SET status = 'restricted' WHERE id = $1`, [C.makers.b]);
    expect((await issue(P.makerB)).body.error.code).toBe('maker_not_active');
  });

  it('never stores or logs the raw token', async () => {
    const link = await linkFor(P.makerA);
    const context = (await resolve(link.token)).body.contextId as string;
    for (const table of ['maker_links', 'maker_link_events', 'referral_contexts', 'commands', 'audit_events', 'outbox']) {
      const { rows } = await sb.deps.pool.query<{ row: string }>(`SELECT to_jsonb(t)::text AS row FROM ${table} t`);
      const text = rows.map((r) => r.row).join('\n');
      expect(text, table).not.toContain(link.token);
      expect(text, table).not.toContain(context);
    }
  });

  it('resolves a scan to the maker without acquiring anyone or starting a clock', async () => {
    const link = await linkFor(P.makerA);
    const r = await resolve(link.token);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.body).toEqual({ contextId: expect.stringMatching(/^sah_ref_[a-f0-9]{64}$/), makerId: C.makers.a, expiresAt: new Date(clock().now().getTime() + 30 * DAY).toISOString() });
    await untouched();
  });

  it('gives forged, altered, revoked and unavailable links one answer, and leaves the public store open', async () => {
    const link = await linkFor(P.makerA);
    const refused = async (token: string) => {
      const r = await resolve(token);
      expect([r.status, r.body]).toEqual([404, { error: { code: 'referral_link_invalid', messageKey: 'errors.referral_link_invalid' } }]);
    };
    await refused('A'.repeat(43));
    await refused((link.token[0] === 'A' ? 'B' : 'A') + link.token.slice(1));
    await sb.deps.pool.query(`UPDATE makers SET status = 'restricted' WHERE id = $1`, [C.makers.a]);
    await refused(link.token);
    await sb.deps.pool.query(`UPDATE makers SET status = 'active' WHERE id = $1`, [C.makers.a]);
    expect((await revoke(P.makerA, link.id)).status).toBe(200);
    await refused(link.token);
    for (const body of [{}, { linkToken: 5 }, { linkToken: 'short' }, { linkToken: link.token, makerId: C.makers.b }]) {
      expect((await api(sb, null, 'POST', '/v1/referrals/resolve', body)).status).toBe(422);
    }
    expect((await api(sb, null, 'GET', `/v1/listings/${C.listings.maamoul}`)).status).toBe(200);
    expect(await count('referral_contexts')).toBe(0);
  });

  it('keeps the first maker for 30 days, then lets a fresh scan start again', async () => {
    const [a, b] = [await linkFor(P.makerA), await linkFor(P.makerB)];
    const first = (await resolve(a.token)).body;
    clock().advance(29 * DAY);
    const second = await resolve(b.token, first.contextId);
    expect(second.body).toEqual(first); // A still holds the window, which a rescan does not extend
    expect((await resolve(a.token, first.contextId)).body).toEqual(first);
    clock().set(new Date(Date.parse(first.expiresAt) - 1).toISOString());
    expect((await resolve(b.token, first.contextId)).body.makerId).toBe(C.makers.a);
    clock().set(first.expiresAt);
    const fresh = (await resolve(b.token, first.contextId)).body;
    expect(fresh.makerId).toBe(C.makers.b);
    expect(fresh.contextId).not.toBe(first.contextId);
    expect(await consume(first.contextId)).toBeNull();
    expect(await consume(fresh.contextId)).toMatchObject({ makerId: C.makers.b });
    // The same printed QR code still works after the earlier signup window ended.
    expect((await resolve(a.token)).body.makerId).toBe(C.makers.a);
  });

  it('keeps one window when several links open at once in one browser', async () => {
    const [a, b] = [await linkFor(P.makerA), await linkFor(P.makerB)];
    const first = (await resolve(a.token)).body;
    clock().set(first.expiresAt);
    const raced = await Promise.all([a, b, a, b].map((l) => resolve(l.token, first.contextId)));
    expect(raced.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(await count(`referral_contexts WHERE state = 'open'`)).toBe(1);
    // Every tab can still finish with the one window that won.
    const makers = new Set(raced.map((r) => r.body.makerId));
    expect(makers.size).toBe(1);
  });

  it('checks the link again at signup', async () => {
    const [a, b] = [await linkFor(P.makerA), await linkFor(P.makerB)];
    const first = (await resolve(a.token)).body;
    await revoke(P.makerA, a.id);
    expect(await consume(first.contextId)).toBeNull();
    const next = (await resolve(b.token, first.contextId)).body; // a revoked link no longer holds the window
    expect(next.makerId).toBe(C.makers.b);
    await sb.deps.pool.query(`UPDATE makers SET status = 'restricted' WHERE id = $1`, [C.makers.b]);
    expect(await consume(next.contextId)).toBeNull();
    await sb.deps.pool.query(`UPDATE makers SET status = 'active' WHERE id = $1`, [C.makers.b]);
    expect(await consume(next.contextId)).toMatchObject({ makerId: C.makers.b, linkId: b.id });
    expect(await consume(next.contextId)).toBeNull(); // once
    expect(await consume(`sah_ref_${'0'.repeat(64)}`)).toBeNull();
    expect(await consume('not a context')).toBeNull();
  });

  it('lets one of two simultaneous signups use a context, and orders a signup against a revocation', async () => {
    const a = await linkFor(P.makerA);
    const one = (await resolve(a.token)).body.contextId;
    const used = await Promise.all([consume(one), consume(one)]);
    expect(used.filter(Boolean)).toHaveLength(1);
    const two = (await resolve(a.token)).body.contextId;
    const holder = await sb.deps.pool.connect();
    try {
      await holder.query('BEGIN');
      expect(await consumeReferral(holder, two, clock().now())).not.toBeNull();
      let done = false;
      const pending = revoke(P.makerA, a.id).finally(() => { done = true; });
      await new Promise((r) => setTimeout(r, 150));
      expect(done).toBe(false); // the revocation waits for the signup that already passed its check
      await holder.query('COMMIT');
      expect((await pending).status).toBe(200);
    } finally { holder.release(); }
  });

  // What P05-04 will do inside signup: the acquisition's foreign keys lock the maker and link rows too.
  const signUp = async (tx: Tx, contextId: string, pause: () => Promise<unknown> = async () => undefined) => {
    const now = clock().now();
    const id = randomUUID();
    await tx.query('INSERT INTO persons (id, display_name, email) VALUES ($1, $2, $3)', [id, 'New Buyer (sandbox)', `${id}@example.test`]);
    const used = await consumeReferral(tx, contextId, now);
    await pause();
    if (!used) return null;
    const { rows: [row] } = await tx.query(
      `INSERT INTO customer_acquisitions (customer_id, maker_id, link_id, context_id, identity_digest, signup_ref, created_at)
       VALUES ($1, $2, $3, $4, $5, 'synthetic', $6) RETURNING id`, [id, used.makerId, used.linkId, used.contextId, createHash('sha256').update(id).digest('hex'), now]);
    await tx.query(`INSERT INTO acquisition_events (acquisition_id, version, kind, maker_id, customer_id, at) VALUES ($1, 1, 'acquired', $2, $3, $4)`, [row.id, used.makerId, id, now]);
    await tx.query('INSERT INTO acquisition_accounts (acquisition_id, customer_id, added_version) VALUES ($1, $2, 1)', [row.id, id]);
    return used;
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it.each(['revoke', 'replace'])('lets a signup and a simultaneous %s both succeed', async (action) => {
    const a = await linkFor(P.makerA);
    const { contextId } = (await resolve(a.token)).body;
    const signup = withTx(sb.deps.pool, (tx) => signUp(tx, contextId, () => wait(300)));
    await wait(100);
    const ended = await revoke(P.makerA, a.id, action);
    expect(await signup).not.toBeNull();
    expect(ended.status, JSON.stringify(ended.body)).toBe(action === 'revoke' ? 200 : 201);
    expect(await count('customer_acquisitions')).toBe(1);
  });

  it('waits for a revocation that has already begun, then signs up without attribution', async () => {
    const a = await linkFor(P.makerA);
    const { contextId } = (await resolve(a.token)).body;
    const maker = await sb.deps.pool.connect();
    try {
      await maker.query('BEGIN');
      await maker.query('SELECT 1 FROM makers WHERE id = $1 FOR UPDATE', [C.makers.a]);
      const signup = withTx(sb.deps.pool, (tx) => signUp(tx, contextId));
      await wait(150);
      await maker.query(`UPDATE maker_links SET status = 'revoked', revoked_at = $2 WHERE id = $1`, [a.id, clock().now()]);
      await maker.query('COMMIT');
      expect(await signup).toBeNull();
    } finally { maker.release(); }
  });

  it('releases the context when a signup rolls back', async () => {
    const { contextId } = (await resolve((await linkFor(P.makerA)).token)).body;
    await expect(withTx(sb.deps.pool, async (tx) => { await signUp(tx, contextId); throw new Error('synthetic failure'); })).rejects.toThrow('synthetic failure');
    expect(await count('customer_acquisitions')).toBe(0);
    expect(await withTx(sb.deps.pool, (tx) => signUp(tx, contextId))).not.toBeNull();
  });

  it('drops a signed-in person’s held context even when the link they open is dead', async () => {
    const { contextId } = (await resolve((await linkFor(P.makerA)).token)).body;
    expect((await resolve('A'.repeat(43), contextId, P.buyer1)).status).toBe(404);
    expect(await consume(contextId)).toBeNull();
  });

  it('never gives a signed-in person a context, and drops the one their browser held', async () => {
    const [a, b] = [await linkFor(P.makerA), await linkFor(P.makerB)];
    const guest = (await resolve(a.token)).body;
    const signedIn = await resolve(b.token, guest.contextId, P.buyer1);
    expect(signedIn.body).toEqual({ contextId: null, makerId: C.makers.b, expiresAt: null });
    expect(await consume(guest.contextId)).toBeNull();
    expect(await count(`referral_contexts WHERE state = 'discarded'`)).toBe(1);
    // After sign-out, a new guest on the same browser starts from nothing.
    const later = (await resolve(b.token, guest.contextId)).body;
    expect(later.makerId).toBe(C.makers.b);
    await withTx(sb.deps.pool, (tx) => discardReferral(tx, later.contextId, clock().now()));
    expect(await consume(later.contextId)).toBeNull();
    await untouched();
  });

  it('refuses a reason the database cannot store', async () => {
    const link = await linkFor(P.makerA);
    expect((await api(sb, P.makerA, 'POST', `/v1/maker/referral-links/${link.id}/revoke`, { reason: 'a\u0000b' })).status).toBe(422);
  });

  it('replaces a link so that only the new address works', async () => {
    const old = await linkFor(P.makerA);
    const r = await revoke(P.makerA, old.id, 'replace');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.linkId).not.toBe(old.id);
    expect((await resolve(old.token)).status).toBe(404);
    expect((await resolve(tokenOf(r.body.shareUrl))).body.makerId).toBe(C.makers.a);
    expect((await issue(P.makerA)).body).toEqual(r.body);
    expect((await revoke(P.makerA, old.id, 'replace')).body.error.code).toBe('referral_link_revoked');
    expect((await revoke(P.makerA, old.id)).status).toBe(200); // already off, nothing to do
    const { rows } = await sb.deps.pool.query('SELECT link_id, kind, actor_id, reason FROM maker_link_events ORDER BY at, kind');
    expect(rows.filter((e) => e.link_id === old.id).map((e) => e.kind).sort()).toEqual(['issued', 'replaced']);
    expect(await count(`audit_events WHERE action LIKE 'referral_link.%' AND actor_id = $1`, [P.makerA])).toBe(3);
  });

  it('limits how often one address can try tokens', async () => {
    let last = 0;
    for (let i = 0; i < 121; i += 1) last = (await resolve('A'.repeat(43))).status;
    expect(last).toBe(429);
    clock().advance(15 * 60_000);
    expect((await resolve('A'.repeat(43))).status).toBe(404);
  });

  it('takes the public web address only from server configuration', () => {
    const base = { APP_ENV: 'test', DATABASE_URL: 'x', DEV_TOKEN_SECRET: 'x'.repeat(32), HANDOFF_CODE_SECRET: 'x'.repeat(16), PAYMENT_PROVIDER: 'fake' };
    expect(loadConfig(base).WEB_ORIGIN).toBeUndefined(); // links then use the local website
    expect(loadConfig({ ...base, WEB_ORIGIN: 'https://shop.example.test' }).WEB_ORIGIN).toBe('https://shop.example.test');
    for (const WEB_ORIGIN of ['shop.example.test', 'javascript:alert(1)', 'https://shop.example.test/path', 'https://user:pw@shop.example.test', 'http://shop.example.test', 'https://*.example.test']) {
      expect(() => loadConfig({ ...base, WEB_ORIGIN }), WEB_ORIGIN).toThrow();
    }
  });
});
