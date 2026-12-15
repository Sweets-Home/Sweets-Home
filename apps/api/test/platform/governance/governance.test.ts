import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { api, drain, getOrderAs, placeConfirmedOrder, preview, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets: M } = SANDBOX_IDS;
const { founderA: A, founderB: B } = P;
const staff = '/v1/ops/governance';
const maker = '/v1/makers/me/suspensions';
const reason = 'Documented sandbox review';
const fin = { action: 'grant', role: 'FIN', marketId: M.pilot, personId: P.support, expiresAt: null, reason };
const refund = { action: 'refund_limit', marketId: M.pilot, currency: 'USD', role: 'LEAD', amountMinor: 4200, reason };
const suspend = {
  action: 'suspend', makerId: C.makers.a, marketId: M.pilot, evidenceRef: randomUUID(),
  responseDueAt: '2026-12-09T15:00:00.000Z', reason,
};
interface Terms { requestId: string; termsHash: string }

describe('sandbox founder governance', () => {
  let sb: Sandbox;
  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const post = (who: string, path: string, body: unknown, idempotencyKey?: string) =>
    api(sb, who, 'POST', path, body, { idempotencyKey });
  const view = (id: string, who: string = A) => api(sb, who, 'GET', staff + '/' + id);
  const submit = async (body: unknown) => {
    const result = await post(A, staff, body);
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ status: 'pending', termsHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    return result.body as Terms;
  };
  const vote = (who: string, request: Terms, decision = 'approve', idempotencyKey?: string) =>
    post(who, staff + '/' + request.requestId + '/decisions', { termsHash: request.termsHash, decision, reason }, idempotencyKey);
  const decide = async (request: Terms, decision = 'approve') => {
    expect((await vote(A, request, decision)).body.status).toBe('pending');
    const outcome = await vote(B, request, decision);
    expect(outcome.status).toBe(200);
    return outcome.body;
  };

  it('limits sensitive access to the named founders and requires two current people on the exact terms', async () => {
    expect((await post(P.support, staff, fin)).status).toBe(403);
    expect((await post(A, staff, { ...fin, personId: A })).status).toBe(403);
    expect((await post(A, staff, { ...fin, role: 'OWN' })).status).toBe(422);
    expect((await post(A, staff, { ...fin, expiresAt: sb.clock.now().toISOString() })).status).toBe(422);
    const request = await submit(fin);
    expect((await view(request.requestId, P.support)).status).toBe(403);
    expect((await vote(A, request, 'approve', 'first-founder-review')).body.status).toBe('pending');
    expect((await vote(A, request, 'approve', 'first-founder-review')).headers['idempotent-replayed']).toBe('true');
    expect((await vote(A, request)).status).toBe(409);
    expect((await vote(B, { ...request, termsHash: '1'.repeat(64) })).status).toBe(409);
    expect(await rows("SELECT id FROM role_grants WHERE person_id=$1 AND role='FIN'", [P.support])).toEqual([]);
    const attempts = await Promise.all([vote(B, request), vote(B, request)]);
    expect(attempts.map(a => a.status).sort()).toEqual([200, 409]);
    const [grant] = await rows("SELECT * FROM role_grants WHERE person_id=$1 AND role='FIN'", [P.support]);
    expect(grant).toMatchObject({ market_id: M.pilot, granted_by: A, revoked_at: null });
    expect((await api(sb, P.support, 'GET', '/v1/me')).body.grants).toContainEqual({ role: 'FIN', marketId: M.pilot, expiresAt: null });
    expect((await post(A, staff, { ...fin, marketId: M.london, action: 'revoke', grantId: grant.id })).status).toBe(409);
    const revoke = await submit({ ...fin, action: 'revoke', grantId: grant.id });
    expect(await decide(revoke)).toMatchObject({ status: 'revoked', grantId: grant.id });
    expect((await api(sb, P.support, 'GET', '/v1/me')).body.grants).toEqual([{ role: 'SUP', marketId: M.pilot, expiresAt: null }]);
    expect(await rows("SELECT action FROM audit_events WHERE subject_id=$1 AND action LIKE 'grant.%' ORDER BY action", [P.support]))
      .toEqual([{ action: 'grant.created' }, { action: 'grant.revoked' }]);
    await expect(rows('DELETE FROM governance_events')).rejects.toThrow(/append-only/);
    await expect(rows('UPDATE governance_requests SET terms=terms')).rejects.toThrow(/append-only/);
  });

  it('prevents an added platform Owner from replacing a founder or reviewing their own removal', async () => {
    const owner = { ...fin, role: 'OWN', marketId: null };
    const granted = await decide(await submit(owner));
    expect(granted.status).toBe('granted');
    expect((await post(P.support, staff, refund)).status).toBe(403);
    const revoke = await submit({ ...owner, action: 'revoke', grantId: granted.grantId });
    expect((await vote(P.support, revoke)).status).toBe(403);
    expect((await decide(revoke)).status).toBe('revoked');
    const target = await submit({ ...fin, personId: B });
    expect((await vote(B, target)).status).toBe(403);
  });

  it('keeps a split decision pending and prevents competing changes from replacing approved terms', async () => {
    const initial = await submit(refund);
    const competing = await submit({ ...refund, amountMinor: 3500 });
    expect((await vote(A, competing)).status).toBe(200);
    expect(await decide(initial)).toMatchObject({ status: 'recorded' });
    expect((await vote(B, competing)).status).toBe(409);
    const split = await submit({ ...refund, amountMinor: 5000 });
    expect((await vote(A, split)).status).toBe(200);
    expect((await vote(B, split, 'reject')).body).toMatchObject({ status: 'pending', disagreement: true });
    expect((await view(split.requestId)).body).toMatchObject({ current: { requestId: initial.requestId, terms: refund } });
    expect((await post(A, staff, { ...refund, currency: 'GBP' })).status).toBe(409);
    const change = { action: 'platform_bank', providerChangeRef: randomUUID(), reason };
    expect((await post(A, staff, { ...change, bankNumber: 'forbidden' })).status).toBe(422);
    expect((await decide(await submit(change))).status).toBe('recorded');
  });

  it('rejects a stale original signature after revocation even if a replacement role exists', async () => {
    const request = await submit(fin);
    await vote(A, request, 'approve', 'founder-receipt-1');
    await rows(`UPDATE role_grants SET revoked_at=$2, revoked_by=$3, revoke_reason='coverage ended'
      WHERE person_id=$1 AND role='OWN'`, [A, sb.clock.now(), B]);
    expect((await vote(A, request, 'approve', 'founder-receipt-1')).status).toBe(403);
    expect((await view(request.requestId)).status).toBe(403);
    await rows("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'OWN',$2)", [A, sb.clock.now()]);
    expect((await vote(B, request)).status).toBe(409);
    expect(await rows("SELECT id FROM role_grants WHERE role='FIN' AND person_id=$1", [P.support])).toEqual([]);
  });

  it.each(['grant', 'vote write'])('rechecks signing authority at expiry after a real %s wait', async wait => {
    const request = await submit(refund);
    const deadline = new Date(sb.clock.now().getTime() + 1000);
    await rows("UPDATE role_grants SET expires_at=$2 WHERE person_id=$1 AND role='OWN'", [A, deadline]);
    expect((await vote(A, request)).status).toBe(200);
    const blocker = await sb.deps.pool.connect();
    let pending: ReturnType<typeof vote> | undefined;
    try {
      await blocker.query('BEGIN');
      const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
      if (wait === 'grant') await blocker.query("SELECT id FROM role_grants WHERE person_id=$1 AND role='OWN' FOR UPDATE", [A]);
      else await blocker.query('LOCK TABLE governance_events IN SHARE MODE');
      pending = vote(B, request);
      await vi.waitFor(async () => {
        expect((await rows('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).length).toBeGreaterThan(0);
      }, { timeout: 5000 });
      sb.clock.set(deadline.toISOString());
      await blocker.query('COMMIT');
      expect((await pending).status).toBe(409);
    } finally {
      blocker.release(true);
      await pending;
    }
    expect((await view(request.requestId, B)).body.status).toBe('pending');
  });

  it('requires evidence and a response opportunity, then preserves handoff, refund and payable duties during suspension', async () => {
    await setupPayment(sb, P.buyer1);
    const orderId = await placeConfirmedOrder(sb, P.buyer1, {
      makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120,
    });
    expect((await post(A, staff, { ...suspend, evidenceRef: undefined })).status).toBe(422);
    expect((await post(A, staff, { ...suspend, marketId: M.london })).status).toBe(404);
    const request = await submit(suspend);
    const path = maker + '/' + request.requestId;
    expect((await vote(A, request)).status).toBe(409);
    expect((await api(sb, P.makerB, 'GET', path)).status).toBe(404);
    expect((await api(sb, P.makerA, 'GET', path)).body).not.toHaveProperty('evidenceRef');
    expect((await post(P.makerB, path + '/responses', { statement: 'other maker' })).status).toBe(404);
    expect((await post(P.makerA, path + '/responses', { statement: 'I submitted my records.' })).status).toBe(200);
    expect((await vote(A, request)).status).toBe(409);
    const reviewed = (await view(request.requestId)).body;
    expect(reviewed.response).toBe('I submitted my records.');
    const quote = () => preview(sb, P.buyer2, { sellers: [{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }] }] });
    await setupPayment(sb, P.buyer2);
    const { body: { offers } } = await quote();
    const suspended = await decide(reviewed);
    expect(suspended).toMatchObject({ status: 'suspended', appealBy: new Date(+sb.clock.now() + 7 * 86400000).toISOString() });
    const notice = (await api(sb, P.makerA, 'GET', path)).body;
    expect(notice).toMatchObject({ reason, effect: 'new_orders_restricted', appealBy: suspended.appealBy, appealPath: path + '/appeals' });
    expect(JSON.stringify(notice)).not.toContain(suspend.evidenceRef);
    const oldOffer = await post(P.buyer2, '/v1/checkouts', {
      marketId: M.pilot, clientIntentId: randomUUID(), basketDigest: basketDigest(offers),
      offers: [{ offerId: offers[0].offerId, digest: offers[0].digest }],
    });
    expect(oldOffer.body.error.rejected[0]).toMatchObject({ makerId: C.makers.a, code: 'maker_unavailable' });
    expect((await quote()).body.unavailable).toEqual([{ makerId: C.makers.a, code: 'maker_unavailable' }]);
    expect(await rows('SELECT status FROM payables WHERE seller_order_id=$1', [orderId])).toEqual([{ status: 'pending' }]);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
    expect((await post(P.makerA, '/v1/orders/' + orderId + '/handoffs/code', { code })).status).toBe(200);
    const { body: { items } } = await getOrderAs(sb, P.buyer1, orderId);
    expect((await post(P.makerA, '/v1/orders/' + orderId + '/missing-items', { lineId: items[0].lineId })).status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT r.status FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id WHERE rr.seller_order_id=$1', [orderId])).toEqual([{ status: 'settled' }]);
    expect(await rows('SELECT status FROM payables WHERE seller_order_id=$1', [orderId])).toEqual([{ status: 'earned' }]);
    expect((await post(P.makerA, path + '/appeals', { statement: 'Please reconsider.' })).status).toBe(200);
    const appeal = (await view(request.requestId)).body;
    expect(appeal).toMatchObject({ phase: 'joint_reconsideration', appeal: 'Please reconsider.' });
    expect((await vote(A, reviewed, 'lift')).status).toBe(409);
    expect((await vote(A, appeal, 'lift')).body.status).toBe('pending');
    expect((await quote()).body.offers).toHaveLength(0);
    expect((await vote(B, appeal, 'lift')).body.status).toBe('lifted');
    expect((await quote()).body.offers).toHaveLength(1);
    expect(await rows("SELECT kind FROM notifications WHERE recipient_id=$1 AND kind LIKE 'governance.%' ORDER BY kind", [P.makerA]))
      .toEqual([{ kind: 'governance.lifted' }, { kind: 'governance.response_requested' }, { kind: 'governance.suspended' }]);
  });

  it('keeps a disputed suspension active through a timely joint appeal without exposing private evidence', async () => {
    const request = await submit(suspend);
    sb.clock.set(suspend.responseDueAt);
    const suspension = await decide(request);
    sb.clock.set(new Date(Date.parse(suspension.appealBy) - 1).toISOString());
    const path = maker + '/' + request.requestId;
    const statement = { statement: 'New counter-evidence provided.' };
    expect((await post(P.makerB, path + '/appeals', statement)).status).toBe(404);
    expect((await post(P.makerA, path + '/appeals', statement)).status).toBe(200);
    expect((await post(P.makerA, path + '/appeals', statement)).status).toBe(409);
    const joint = (await view(request.requestId)).body;
    expect((await vote(A, joint, 'approve')).status).toBe(422);
    expect((await vote(A, joint, 'lift')).status).toBe(200);
    expect((await vote(B, joint, 'uphold')).body).toMatchObject({ disagreement: true, status: 'pending' });
    expect((await api(sb, P.makerA, 'GET', path)).body).toMatchObject({
      effect: 'new_orders_restricted', phase: 'joint_reconsideration', disagreement: true,
    });
    expect(await rows('SELECT status FROM makers WHERE id=$1', [C.makers.a])).toEqual([{ status: 'restricted' }]);
  });

  it('never releases a restriction that belongs to a different review', async () => {
    const request = await submit(suspend);
    sb.clock.set(suspend.responseDueAt);
    await decide(request);
    await post(P.makerA, maker + '/' + request.requestId + '/appeals', { statement: 'Reconsider.' });
    const joint = (await view(request.requestId)).body;
    expect((await vote(A, joint, 'lift')).status).toBe(200);
    await rows('UPDATE makers SET suspension_request_id=NULL,version=version+1 WHERE id=$1', [C.makers.a]);
    expect((await vote(B, joint, 'lift')).status).toBe(409);
    expect(await rows('SELECT status FROM makers WHERE id=$1', [C.makers.a])).toEqual([{ status: 'restricted' }]);
  });

  async function delayedWrite(
    relation: 'notifications' | 'audit_events' | 'commands', elapsed: number, send: () => ReturnType<typeof post>,
  ) {
    const blocker = await sb.deps.pool.connect();
    let pending: ReturnType<typeof post> | undefined;
    try {
      await blocker.query('BEGIN');
      const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
      await blocker.query(`LOCK TABLE ${relation} IN SHARE MODE`);
      pending = send();
      await vi.waitFor(async () => {
        const waiting = await rows('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]);
        expect(waiting.length).toBeGreaterThan(0);
      }, { timeout: 5000 });
      sb.clock.advance(elapsed);
      await blocker.query('COMMIT');
      return await pending;
    } finally {
      blocker.release(true);
      await pending;
    }
  }

  it.each(['notifications', 'commands'] as const)('rolls back a proposal when the %s wait consumes its response window', async table => {
    const key = randomUUID();
    const terms = { ...suspend, responseDueAt: new Date(+sb.clock.now() + 1000).toISOString() };
    const result = await delayedWrite(table, 1000, () => post(A, staff, terms, key));
    expect(result).toMatchObject({ status: 422, body: { error: { code: 'response_opportunity_required' } } });
    expect(await rows('SELECT id FROM governance_requests')).toEqual([]);
    expect(await rows("SELECT id FROM notifications WHERE kind LIKE 'governance.%'")).toEqual([]);
    expect(await rows("SELECT id FROM audit_events WHERE action LIKE 'governance.%'")).toEqual([]);
    expect(await rows('SELECT actor_id FROM commands WHERE idempotency_key=$1', [key])).toEqual([]);
    const fresh = await post(A, staff, suspend, key);
    expect(fresh.status).toBe(201);
    sb.clock.set(suspend.responseDueAt);
    const replay = await post(A, staff, suspend, key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(fresh.body);
  });

  it.each(['notifications', 'commands'] as const)('gives seven days from notice availability after the %s wait', async table => {
    const request = await submit(suspend);
    sb.clock.set(suspend.responseDueAt);
    expect((await vote(A, request)).status).toBe(200);
    const key = randomUUID();
    const result = await delayedWrite(table, 60_000, () => vote(B, request, 'approve', key));
    const noticeAt = sb.clock.now();
    const deadline = new Date(+noticeAt + 7 * 86400000);
    expect(result).toMatchObject({ status: 200, body: { status: 'suspended', appealBy: deadline.toISOString() } });
    const path = maker + '/' + request.requestId;
    expect((await api(sb, P.makerA, 'GET', path)).body.appealBy).toBe(deadline.toISOString());
    expect(await rows("SELECT created_at FROM notifications WHERE recipient_id=$1 AND kind='governance.suspended'", [P.makerA]))
      .toEqual([{ created_at: noticeAt }]);
    sb.clock.set(new Date(+deadline - 30_000).toISOString());
    expect((await post(P.makerA, path + '/appeals', { statement: 'Within seven days.' })).status).toBe(200);
    const replay = await vote(B, request, 'approve', key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.body).toEqual(result.body);
    expect(await rows("SELECT id FROM notifications WHERE kind='governance.suspended'")).toHaveLength(1);
  });

  it('aborts the deciding vote on signer expiry during the audit wait', async () => {
    const request = await submit(suspend);
    sb.clock.set(suspend.responseDueAt);
    const expiry = new Date(+sb.clock.now() + 1000);
    await rows("UPDATE role_grants SET expires_at=$2 WHERE person_id=$1 AND role='OWN'", [A, expiry]);
    expect((await vote(A, request)).status).toBe(200);
    const result = await delayedWrite('audit_events', 1000, () => vote(B, request));
    expect(result).toMatchObject({ status: 409, body: { error: { code: 'founder_signature_invalid' } } });
    expect(await rows('SELECT status FROM makers WHERE id=$1', [C.makers.a])).toEqual([{ status: 'active' }]);
    expect(await rows("SELECT id FROM notifications WHERE kind='governance.suspended'")).toEqual([]);
    expect(await rows('SELECT kind FROM governance_events WHERE request_id=$1', [request.requestId])).toEqual([{ kind: 'vote' }]);
  });

  it('makes no automatic decision on nonresponse and closes appeals exactly seven days from notice', async () => {
    const request = await submit(suspend);
    sb.clock.set(suspend.responseDueAt);
    expect(await rows('SELECT status FROM makers WHERE id=$1', [C.makers.a])).toEqual([{ status: 'active' }]);
    const suspension = await decide(request);
    sb.clock.set(suspension.appealBy);
    expect((await post(P.makerA, maker + '/' + request.requestId + '/appeals', { statement: 'late appeal' })).status).toBe(409);
    expect((await view(request.requestId)).body.status).toBe('suspended');
  });
});
