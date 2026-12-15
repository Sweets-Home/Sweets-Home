import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as domain from '@sah/domain';
import { withTx } from '../src/db/pool';
import { lockActorAuthority } from '../src/modules/identity/actor';
import { lockOrder } from '../src/modules/orders/repo';
import { decideApproval, proposeApproval } from '../src/modules/operations/approvals';
import {
  allRelatedRemediesMinor, approvalById, nonCaseRemediesMinor, refreshRelatedApprovals, relatedRemediesMinor,
} from '../src/modules/operations/approval-terms';
import { addCaseState, installCaseFeed } from './payments/credit/feeds';
import { jobHandlers } from '../src/jobs/registry';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { signaturesAreCurrent } from '../src/modules/operations/approval-signatures';
import { runDueJobs } from '../src/platform/jobs';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;

describe('original signing grant validity', () => {
  const signedAt = new Date('2026-12-07T15:00:00Z');
  const expiry = new Date(+signedAt + 60_000);
  const signature = {
    personId: P.buyer2, role: 'LEAD' as const, slot: 0, decision: 'approve' as const,
    grantId: 'original-grant', grantMarketId: M.pilot, grantExpiresAt: expiry, decidedAt: signedAt,
  };
  const original = {
    id: signature.grantId, personId: P.buyer2, role: 'LEAD' as const, marketId: M.pilot,
    grantedAt: signedAt, expiresAt: expiry, revokedAt: null,
  };

  it('uses the half-open original deadline even if the current expiry is extended', () => {
    const unchanged = new Map([[original.id, original]]);
    expect(signaturesAreCurrent([signature], unchanged, M.pilot, new Date(+expiry - 1))).toBe(true);
    const extended = new Map([[original.id, { ...original, expiresAt: new Date(+expiry + 60_000) }]]);
    expect(signaturesAreCurrent([signature], extended, M.pilot, expiry)).toBe(false);
  });

  it('rejects an original revocation, a replacement grant and an incorrect market', () => {
    const revoked = new Map([[original.id, { ...original, revokedAt: signedAt }]]);
    const replacement = new Map([['replacement-grant', { ...original, id: 'replacement-grant' }]]);
    expect(signaturesAreCurrent([signature], revoked, M.pilot, signedAt)).toBe(false);
    expect(signaturesAreCurrent([signature], replacement, M.pilot, signedAt)).toBe(false);
    expect(signaturesAreCurrent([signature], new Map([[original.id, original]]), M.london, signedAt)).toBe(false);
  });
});

describe('revision-scoped staff approvals', () => {
  let sb: Sandbox;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const propose = (orderId: string, amountMinor: number, action = 'manual-refunds') =>
    api(sb, P.support, 'POST', `/v1/ops/approvals/${action}`, { orderId, amountMinor, reason: 'Damaged packaging' });
  const decide = (who: string, requestId: string, termsHash: string, key?: string, decision = 'approve') =>
    api(sb, who, 'POST', `/v1/ops/approvals/${requestId}/decisions`, { termsHash, decision }, { idempotencyKey: key });
  const revisions = (id: string) => rows('SELECT revision, aggregate_minor FROM approval_terms_revisions WHERE request_id = $1 ORDER BY revision', [id]);

  async function completed() {
    const order = await placeConfirmedOrder(sb, P.buyer1, {
      makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.maamoul, quantity: 5, expectedTotalMinor: 9540,
    });
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, order);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${order}/handoffs/code`, { code })).status).toBe(200);
    return order;
  }

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
  });
  afterEach(async () => { await sb?.app.close(); });

  it('keeps the legacy CASE aggregate stable when revalidating the current debit and pending siblings', async () => {
    const order = await completed();
    await propose(order, 500, 'goodwill-credits');
    await withTx(sb.deps.pool, async tx => {
      await lockOrder(tx, order);
      await installCaseFeed(tx);
      await tx.query('CREATE TEMP TABLE owed_remedies (seller_order_id uuid, amount_minor int) ON COMMIT DROP');
      await tx.query('INSERT INTO owed_remedies VALUES ($1,100),($1,200)', [order]);
      const debit = (amountMinor: number) => ({ status: 'awaiting_maker', decision: { outcome: 'maker_debit', amountMinor } });
      expect(await relatedRemediesMinor(tx, order)).toBe(800);
      const sibling = await addCaseState(tx, order, debit(300));
      // CASE explicitly adds sibling debits and the proposal, excluding the decision it is reviewing.
      const proposed = await relatedRemediesMinor(tx, order) + 300 + 400;
      await addCaseState(tx, order, debit(400));
      expect(proposed).toBe(1500);
      expect(await relatedRemediesMinor(tx, order) + 300 + 400).toBe(proposed);
      await addCaseState(tx, order, { status: 'reversed', decision: { ...debit(300).decision, reversed: true } }, sibling);
      expect(await relatedRemediesMinor(tx, order) + 400).toBe(1200);
    });
  });

  it('adds the current maker debit once on the legacy owed remedy refresh and removes a reversal', async () => {
    const order = await completed();
    const proposal = (await propose(order, 500, 'goodwill-credits')).body;
    await withTx(sb.deps.pool, async tx => {
      const row = await lockOrder(tx, order);
      await installCaseFeed(tx);
      await tx.query('CREATE TEMP TABLE owed_remedies (seller_order_id uuid, amount_minor int) ON COMMIT DROP');
      await tx.query('INSERT INTO owed_remedies VALUES ($1,100),($1,200)', [order]);
      const decision = { outcome: 'maker_debit', amountMinor: 900 };
      const id = await addCaseState(tx, order, { status: 'awaiting_maker', decision });
      const refresh = async () => {
        const base = await relatedRemediesMinor(tx, order);
        expect(base).toBe(800);
        await refreshRelatedApprovals(tx, row, base, P.support, sb.clock.now());
        return approvalById(tx, proposal.requestId);
      };
      expect(await refresh()).toMatchObject({ aggregateMinor: 1700, revision: 2, requiredSlots: [['LEAD', 'OWN']] });
      expect(await refresh()).toMatchObject({ aggregateMinor: 1700, revision: 2 });
      await addCaseState(tx, order, { status: 'reversed', decision: { ...decision, reversed: true } }, id);
      expect(await refresh()).toMatchObject({ aggregateMinor: 800, revision: 3 });
    });
  });

  it('does not add pending case amounts twice during F7 proposal and rejection refreshes', async () => {
    const order = await completed();
    const original = (await propose(order, 500, 'goodwill-credits')).body;
    await withTx(sb.deps.pool, async tx => {
      await lockOrder(tx, order);
      await installCaseFeed(tx);
      await addCaseState(tx, order, { status: 'awaiting_maker', decision: { outcome: 'maker_debit', amountMinor: 900 } });
      const auth = (id: string) => () => lockActorAuthority(tx, id, () => sb.clock.now());
      const { body } = await proposeApproval(tx, auth(P.support),
        { orderId: order, action: 'goodwill_credit', amountMinor: 200, reason: 'Synthetic test' });
      const next = body as { requestId: string; termsHash: string };
      expect(next).toMatchObject({ aggregateMinor: 1600, revision: 1 });
      expect(await approvalById(tx, next.requestId)).toMatchObject({ aggregateMinor: 1600, revision: 1 });
      expect(await approvalById(tx, original.requestId)).toMatchObject({ aggregateMinor: 1600, revision: 2 });
      const result = await decideApproval(tx, auth(P.founderB),
        { requestId: next.requestId, termsHash: next.termsHash, decision: 'reject' });
      expect(result).toMatchObject({ statusCode: 200, body: { status: 'rejected' } });
      expect(await approvalById(tx, original.requestId)).toMatchObject({ aggregateMinor: 1400, revision: 3 });
    });
  });

  it('includes each outstanding maker debit once and excludes reversed, withdrawn and owed case links', async () => {
    const order = await completed();
    await withTx(sb.deps.pool, async tx => {
      await installCaseFeed(tx);
      const stage = (amountMinor: number) => ({ status: 'awaiting_maker', decision: { outcome: 'maker_debit', amountMinor } });
      const id = await addCaseState(tx, order, stage(1200));
      await addCaseState(tx, order, { ...stage(1200), status: 'under_review' }, id);
      await addCaseState(tx, order, { status: 'verifying', decision: { outcome: 'owed', amountMinor: 500 } });
      expect(await allRelatedRemediesMinor(tx, order)).toBe(1200);
      expect(domain.goodwillApprovalSlots(await allRelatedRemediesMinor(tx, order) + 500)).toEqual([['LEAD', 'OWN']]);
      await addCaseState(tx, order, { status: 'reversed', decision: { ...stage(1200).decision, reversed: true } }, id);
      const pending = await addCaseState(tx, order, { ...stage(7600), status: 'awaiting_finance' });
      expect(await allRelatedRemediesMinor(tx, order)).toBe(7600);
      await addCaseState(tx, order, { status: 'open' }, pending);
      expect(await allRelatedRemediesMinor(tx, order)).toBe(0);
    });
  });

  it('revises actual F7 terms for a newly linked maker debit, with separate partial owed rows counted once', async () => {
    const order = await completed();
    const proposal = (await propose(order, 500, 'goodwill-credits')).body;
    await withTx(sb.deps.pool, async tx => {
      await installCaseFeed(tx);
      await tx.query('CREATE TEMP TABLE owed_remedies (seller_order_id uuid, amount_minor int) ON COMMIT DROP');
      await tx.query('INSERT INTO owed_remedies VALUES ($1,200),($1,100)', [order]);
      const decision = { outcome: 'maker_debit', amountMinor: 900 };
      await addCaseState(tx, order, { status: 'awaiting_maker', decision });
      expect(await nonCaseRemediesMinor(tx, order)).toBe(800);
      expect(await allRelatedRemediesMinor(tx, order)).toBe(1700);
      const result = await decideApproval(tx, () => lockActorAuthority(tx, P.support, () => sb.clock.now()),
        { requestId: proposal.requestId, termsHash: proposal.termsHash, decision: 'approve' });
      expect(result).toMatchObject({ statusCode: 409, body: { error: { code: 'terms_changed',
        aggregateMinor: 1700, revision: 2, requiredSlots: [['LEAD', 'OWN']] } } });
    });
    expect(await rows('SELECT person_id FROM approval_decisions WHERE request_id=$1', [proposal.requestId])).toEqual([]);
  });

  it('requires Owner and separate Finance when one more cent pushes goodwill above $250', async () => {
    const order = await completed();
    await grant(P.buyer2, 'LEAD');
    await grant(P.support, 'FIN');
    const first = (await propose(order, 25000, 'goodwill-credits')).body;
    expect(first.requiredSlots).toEqual([['LEAD', 'OWN'], ['FIN']]);
    expect((await decide(P.buyer2, first.requestId, first.termsHash)).body.status).toBe('pending');
    const extra = (await propose(order, 1, 'goodwill-credits')).body;
    expect(extra).toMatchObject({ aggregateMinor: 25001, requiredSlots: [['OWN'], ['FIN']] });
    const changed = await decide(P.founderA, first.requestId, first.termsHash);
    expect(changed).toMatchObject({ status: 409, body: { error: { code: 'terms_changed', revision: 2 } } });
    const hash = changed.body.error.termsHash;
    expect((await decide(P.buyer2, first.requestId, hash)).body.error.code).toBe('no_eligible_approval_slot');
    expect((await decide(P.founderA, first.requestId, hash)).body.status).toBe('pending');
    expect((await decide(P.founderA, first.requestId, hash)).body.error.code).toBe('same_person_already_approved');
    await drain(sb);
    expect(await rows('SELECT id FROM customer_credits')).toEqual([]);
    expect((await decide(P.support, first.requestId, hash)).body.status).toBe('approved');
    await drain(sb);
    await drain(sb);
    expect(await rows('SELECT amount_minor FROM customer_credits')).toEqual([{ amount_minor: 25000 }]);
    expect(await rows('SELECT revision, tier FROM approval_terms_revisions WHERE request_id = $1 ORDER BY revision',
      [first.requestId])).toEqual([{ revision: 1, tier: 3 }, { revision: 2, tier: 4 }]);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
  });

  it('reopens unexecuted goodwill signed under the former Lead and Finance rule at unchanged amount', async () => {
    const order = await completed();
    await grant(P.buyer2, 'LEAD');
    // Produce the pre-deployment signatures and queued job through the real decision routes.
    const old = vi.spyOn(domain, 'goodwillApprovalSlots').mockReturnValue([['LEAD', 'OWN'], ['FIN']]);
    let id: string;
    try {
      const request = (await propose(order, 25001, 'goodwill-credits')).body;
      id = request.requestId;
      expect((await decide(P.buyer2, id, request.termsHash)).body.status).toBe('pending');
      expect((await decide(P.founderA, id, request.termsHash)).body.status).toBe('approved');
    } finally {
      old.mockRestore();
    }
    await drain(sb);
    expect(await rows('SELECT id FROM customer_credits')).toEqual([]);
    const [next] = await rows(`SELECT v.revision, v.tier, v.required_slots, v.terms_hash FROM approval_terms_revisions v
      JOIN approval_requests r ON r.id = v.request_id AND r.current_revision = v.revision
      WHERE r.id = $1 AND r.status = 'pending'`, [id]);
    expect(next).toMatchObject({ revision: 2, tier: 4, required_slots: [['OWN'], ['FIN']] });
    expect((await decide(P.founderB, id, next.terms_hash)).body.status).toBe('pending');
    expect((await decide(P.founderA, id, next.terms_hash)).body.status).toBe('approved');
    await drain(sb);
    await drain(sb);
    expect(await rows('SELECT amount_minor FROM customer_credits')).toEqual([{ amount_minor: 25001 }]);
    expect(await rows('SELECT revision, role FROM approval_decisions WHERE request_id = $1 ORDER BY revision, slot_index',
      [id])).toEqual([{ revision: 1, role: 'LEAD' }, { revision: 1, role: 'FIN' },
      { revision: 2, role: 'OWN' }, { revision: 2, role: 'FIN' }]);
  });

  it('needs fresh people and slots after a tier change and only the separate worker can execute', async () => {
    const order = await completed();
    const first = (await propose(order, 7400)).body;
    expect(first.requiredSlots).toEqual([['LEAD', 'OWN']]);
    const restoreFence = sb.deps.config.RESTORE_FENCE;
    try {
      sb.deps.config.RESTORE_FENCE = '1';
      expect((await decide(P.founderA, first.requestId, first.termsHash)).body.error.code).toBe('restore_fenced');
    } finally {
      sb.deps.config.RESTORE_FENCE = restoreFence;
    }
    expect((await decide(P.founderA, first.requestId, first.termsHash)).body.status).toBe('approved');
    expect(await rows('SELECT id FROM refund_reservations')).toEqual([]);
    expect((await propose(order, 200)).status).toBe(201);
    await drain(sb);
    expect(await rows('SELECT id FROM refund_reservations')).toEqual([]);
    const changed = await decide(P.founderA, first.requestId, first.termsHash);
    expect(changed).toMatchObject({ status: 409, body: { error: { code: 'terms_changed', aggregateMinor: 7600, revision: 2 } } });
    const hash = changed.body.error.termsHash;
    expect((await decide(P.founderA, first.requestId, hash)).body).toMatchObject({ status: 'pending', filledSlots: 1 });
    expect((await decide(P.founderA, first.requestId, hash)).body.error.code).toBe('same_person_already_approved');
    await rows("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'FIN', $2, $3)", [P.support, M.pilot, sb.clock.now()]);
    expect((await decide(P.support, first.requestId, hash)).body.status).toBe('approved');
    expect(await rows('SELECT id FROM refund_reservations')).toEqual([]);
    await runDueJobs({ ...sb.deps, config: { ...sb.deps.config, RESTORE_FENCE: '1' } }, jobHandlers);
    expect(await rows("SELECT status, attempts FROM jobs WHERE kind = 'approval.execute' AND payload->>'revision' = '2'"))
      .toEqual([{ status: 'ready', attempts: 0 }]);
    expect(await rows('SELECT id FROM refund_reservations')).toEqual([]);
    await drain(sb);
    await drain(sb);
    expect(await rows('SELECT amount_minor FROM refund_reservations WHERE seller_order_id = $1', [order])).toEqual([{ amount_minor: 7400 }]);
    expect(await rows('SELECT revision, slot_index FROM approval_decisions WHERE request_id = $1 ORDER BY revision, slot_index', [first.requestId]))
      .toEqual([{ revision: 1, slot_index: 0 }, { revision: 2, slot_index: 0 }, { revision: 2, slot_index: 1 }]);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it('revises same-tier aggregate terms and replays the first 409 without replacing it', async () => {
    const order = await completed();
    const first = (await propose(order, 7600)).body;
    expect((await decide(P.founderB, first.requestId, first.termsHash)).body.status).toBe('pending');
    await propose(order, 100);
    const prior = await decide(P.founderB, first.requestId, first.termsHash, 'prior-terms-key');
    expect(prior).toMatchObject({ status: 409, body: { error: { code: 'terms_changed', aggregateMinor: 7700 } } });
    expect(prior.body.error.requiredSlots).toEqual(first.requiredSlots);
    await propose(order, 100);
    const replay = await decide(P.founderB, first.requestId, first.termsHash, 'prior-terms-key');
    expect(replay.status).toBe(409);
    expect(replay.body).toEqual(prior.body);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const current = await decide(P.founderB, first.requestId, first.termsHash);
    expect(current.body.error.aggregateMinor).toBe(7800);
    const changedKey = await decide(P.founderB, first.requestId, current.body.error.termsHash, 'prior-terms-key');
    expect(changedKey.body.error.code).toBe('idempotency_key_reused');
    expect((await decide(P.founderB, first.requestId, current.body.error.termsHash)).body.filledSlots).toBe(1);
    expect(await revisions(first.requestId)).toEqual([
      { revision: 1, aggregate_minor: 7600 }, { revision: 2, aggregate_minor: 7700 }, { revision: 3, aggregate_minor: 7800 },
    ]);
  });

  it('checks scope before revealing or refreshing an approval for a foreign-market Finance actor', async () => {
    const order = await completed();
    const first = (await propose(order, 500)).body;
    await rows("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'FIN', $2, $3)", [P.buyer2, M.london, sb.clock.now()]);
    const before = await revisions(first.requestId);
    const reply = await decide(P.buyer2, first.requestId, first.termsHash);
    expect(reply.status).toBe(404);
    expect(reply.body.error).toMatchObject({ code: 'approval_not_found' });
    expect(reply.body.error).not.toHaveProperty('aggregateMinor');
    expect(await revisions(first.requestId)).toEqual(before);
    expect(await rows('SELECT id FROM approval_decisions')).toEqual([]);
  });

  it('requires new goodwill approval after a material payee change before the worker credits the buyer', async () => {
    const order = await completed();
    const first = (await propose(order, 500, 'goodwill-credits')).body;
    expect((await decide(P.support, first.requestId, first.termsHash)).body.status).toBe('approved');
    await rows('UPDATE seller_orders SET customer_id = $2 WHERE id = $1', [order, P.buyer2]);
    await drain(sb);
    expect(await rows('SELECT id FROM customer_credits')).toEqual([]);
    const stale = await decide(P.support, first.requestId, first.termsHash);
    expect(stale).toMatchObject({ status: 409, body: { error: { revision: 2, code: 'terms_changed',
      terms: { payeeId: P.buyer2, funding: 'platform' } } } });
    expect((await decide(P.support, first.requestId, stale.body.error.termsHash)).body.status).toBe('approved');
    await drain(sb);
    expect(await rows('SELECT customer_id, amount_minor FROM customer_credits')).toEqual([{ customer_id: P.buyer2, amount_minor: 500 }]);
  });

  async function grant(personId: string, role: 'LEAD' | 'FIN', expiresAt: Date | null = null) {
    const [record] = await rows(`INSERT INTO role_grants (person_id, role, market_id, granted_at, expires_at)
      VALUES ($1, $2, $3, $4, $5) RETURNING id`, [personId, role, M.pilot, sb.clock.now(), expiresAt]);
    return record.id as string;
  }

  const revoke = (grantId: string) => rows(`UPDATE role_grants
    SET revoked_at = $2, revoked_by = $3, revoke_reason = 'Synthetic signer revocation' WHERE id = $1`,
  [grantId, sb.clock.now(), P.founderA]);

  const noManualCash = async () => {
    expect(await rows('SELECT id FROM refund_reservations')).toEqual([]);
    expect(await rows("SELECT id FROM journals WHERE kind = 'platform_funded_remedy'")).toEqual([]);
  };

  it.each(['expiry', 'revocation and regrant'] as const)('invalidates a pending signature after %s and retains its original grant', async (change) => {
    const order = await completed();
    const proposal = (await propose(order, 7600)).body;
    const priorGrant = await grant(P.buyer2, 'LEAD', change === 'expiry' ? new Date(+sb.clock.now() + 60_000) : null);
    const finance = await grant(P.makerB, 'FIN');
    expect((await decide(P.buyer2, proposal.requestId, proposal.termsHash)).body.status).toBe('pending');
    let stale: Awaited<ReturnType<typeof decide>>;
    let replacement: string;
    if (change === 'expiry') {
      const holder = await sb.deps.pool.connect();
      let pending: ReturnType<typeof decide> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM payment_attempts WHERE seller_order_id = $1 FOR UPDATE', [order]);
        const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
        pending = decide(P.makerB, proposal.requestId, proposal.termsHash);
        let waiting = false;
        for (let i = 0; i < 500; i++) {
          [{ waiting }] = await rows(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%FOR UPDATE OF a%') AS waiting`, [pid]);
          if (waiting) break;
          await sleep(10);
        }
        expect(waiting).toBe(true);
        sb.clock.advance(60_000);
        await holder.query('COMMIT');
        stale = await pending;
      } finally {
        try { await holder.query('ROLLBACK'); } finally { holder.release(); }
        await pending?.catch(() => undefined);
      }
      replacement = await grant(P.buyer2, 'LEAD');
    } else {
      await revoke(priorGrant);
      replacement = await grant(P.buyer2, 'LEAD');
      stale = await decide(P.makerB, proposal.requestId, proposal.termsHash);
    }
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'terms_changed', revision: 2 } } });
    await drain(sb);
    await noManualCash();
    expect(await rows('SELECT revision, grant_id FROM approval_decisions ORDER BY revision, slot_index'))
      .toEqual([{ revision: 1, grant_id: priorGrant }]);
    expect(await rows('SELECT status FROM approval_requests')).toEqual([{ status: 'pending' }]);
    const newHash = stale.body.error.termsHash;
    expect((await decide(P.buyer2, proposal.requestId, newHash)).body.status).toBe('pending');
    expect((await decide(P.makerB, proposal.requestId, newHash)).body.status).toBe('approved');
    await drain(sb);
    expect(await rows('SELECT revision, grant_id FROM approval_decisions ORDER BY revision, slot_index'))
      .toEqual([{ revision: 1, grant_id: priorGrant }, { revision: 2, grant_id: replacement }, { revision: 2, grant_id: finance }]);
    expect(await rows('SELECT amount_minor FROM refund_reservations')).toEqual([{ amount_minor: 7600 }]);
  });

  it.each(['expiry', 'revocation'] as const)('reopens an approved but unexecuted revision when a signing grant has %s', async (change) => {
    const order = await completed();
    const proposal = (await propose(order, 7600)).body;
    const leader = await grant(P.buyer2, 'LEAD', change === 'expiry' ? new Date(+sb.clock.now() + 60_000) : null);
    const finance = await grant(P.makerB, 'FIN');
    expect((await decide(P.buyer2, proposal.requestId, proposal.termsHash)).body.status).toBe('pending');
    expect((await decide(P.makerB, proposal.requestId, proposal.termsHash)).body.status).toBe('approved');
    if (change === 'expiry') sb.clock.advance(60_000);
    else await revoke(leader);
    await drain(sb);
    await noManualCash();
    expect(await rows('SELECT status, current_revision, executed_at FROM approval_requests'))
      .toEqual([{ status: 'pending', current_revision: 2, executed_at: null }]);
    expect(await rows('SELECT revision, grant_id FROM approval_decisions ORDER BY slot_index'))
      .toEqual([{ revision: 1, grant_id: leader }, { revision: 1, grant_id: finance }]);
  });

  it.each(['owed refund', 'fresh approval'] as const)(
    'reopens the request on its final worker claim when a grant expires during the write, before %s',
    async (next) => {
      const order = await completed();
      const proposal = (await propose(order, 7600)).body;
      const leader = await grant(P.buyer2, 'LEAD', new Date(+sb.clock.now() + 30_000));
      const finance = await grant(P.makerB, 'FIN');
      expect((await decide(P.buyer2, proposal.requestId, proposal.termsHash)).body.status).toBe('pending');
      expect((await decide(P.makerB, proposal.requestId, proposal.termsHash)).body.status).toBe('approved');
      const [queued] = await rows(`UPDATE jobs SET attempts = max_attempts - 1
        WHERE kind = 'approval.execute' AND payload->>'requestId' = $1
        RETURNING id, operation_key, max_attempts`, [proposal.requestId]);
      const [{ id: lineId }] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id = $1', [order]);
      const missing = () => api(sb, P.makerA, 'POST', `/v1/orders/${order}/missing-items`, { lineId });
      expect(await missing()).toMatchObject({ status: 409, body: { error: { code: 'exceeds_refundable', refundableMinor: 1940 } } });
      const journals = () => rows('SELECT id, kind FROM journals WHERE seller_order_id = $1 ORDER BY id', [order]);
      const originalJournals = await journals();
      const holder = await sb.deps.pool.connect();
      let worker: ReturnType<typeof drain> | undefined;
      try {
        await rows(`CREATE FUNCTION test_f7_hold_worker_cash() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(431807, 55); RETURN NEW; END $$`);
        await rows(`CREATE TRIGGER test_f7_hold_worker_cash BEFORE INSERT ON refund_reservations
          FOR EACH ROW WHEN (NEW.reason = 'manual_refund') EXECUTE FUNCTION test_f7_hold_worker_cash()`);
        await holder.query('BEGIN');
        await holder.query('SELECT pg_advisory_xact_lock(431807, 55)');
        const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
        worker = drain(sb);
        let waiting = false;
        for (let i = 0; i < 500; i++) {
          [{ waiting }] = await rows(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
            WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%INSERT INTO refund_reservations%') AS waiting`, [pid]);
          if (waiting) break;
          await sleep(10);
        }
        expect(waiting).toBe(true);
        const [claimed] = await rows('SELECT status, attempts, lease_token, lease_expires_at FROM jobs WHERE id = $1', [queued.id]);
        expect(claimed).toMatchObject({ status: 'leased', attempts: queued.max_attempts, lease_token: expect.any(String) });
        sb.clock.advance(30_000);
        expect(+claimed.lease_expires_at).toBeGreaterThan(+sb.clock.now());
        await holder.query('COMMIT');
        await worker;
      } finally {
        try { await holder.query('ROLLBACK'); } finally { holder.release(); }
        await worker?.catch(() => undefined);
        try { await rows('DROP TRIGGER IF EXISTS test_f7_hold_worker_cash ON refund_reservations'); }
        finally { await rows('DROP FUNCTION IF EXISTS test_f7_hold_worker_cash()'); }
      }

      expect(await rows('SELECT status, operation_key, attempts, last_error FROM jobs WHERE id = $1', [queued.id]))
        .toEqual([{ status: 'done', operation_key: queued.operation_key, attempts: queued.max_attempts, last_error: null }]);
      expect(await rows('SELECT status, current_revision, executed_at FROM approval_requests'))
        .toEqual([{ status: 'pending', current_revision: 2, executed_at: null }]);
      expect(await rows('SELECT revision, grant_id FROM approval_decisions ORDER BY slot_index'))
        .toEqual([{ revision: 1, grant_id: leader }, { revision: 1, grant_id: finance }]);
      expect(await rows("SELECT action, reason FROM audit_events WHERE subject_id = $1 AND action IN ('approval.executed', 'approval.terms_revised')", [order]))
        .toEqual([{ action: 'approval.terms_revised', reason: 'signing_grant_invalidated' }]);
      await noManualCash();
      expect(await rows('SELECT id FROM refunds')).toEqual([]);
      expect(await rows("SELECT id FROM jobs WHERE kind = 'refund.send'")).toEqual([]);
      expect(await rows('SELECT id FROM customer_credits')).toEqual([]);
      expect(await rows('SELECT id FROM maker_adjustments')).toEqual([]);
      expect(await journals()).toEqual(originalJournals);
      expect(sb.fake.calls.createRefund).toHaveLength(0);

      if (next === 'owed refund') {
        expect(await missing()).toMatchObject({ status: 200, body: { amountMinor: 9540 } });
        await drain(sb);
        expect(await rows('SELECT amount_minor, reason FROM refund_reservations')).toEqual([{ amount_minor: 9540, reason: 'missing_item' }]);
        return;
      }

      const renewedLeader = await grant(P.buyer2, 'LEAD');
      const revised = await decide(P.makerB, proposal.requestId, proposal.termsHash);
      expect(revised).toMatchObject({ status: 409, body: { error: { code: 'terms_changed', revision: 2 } } });
      const hash = revised.body.error.termsHash;
      expect((await decide(P.buyer2, proposal.requestId, hash)).body.status).toBe('pending');
      expect((await decide(P.makerB, proposal.requestId, hash)).body.status).toBe('approved');
      await noManualCash();
      await drain(sb);
      await drain(sb);
      expect(await rows('SELECT amount_minor, reason FROM refund_reservations')).toEqual([{ amount_minor: 7600, reason: 'manual_refund' }]);
      expect(await rows("SELECT status FROM refunds")).toEqual([{ status: 'settled' }]);
      expect(await rows("SELECT id FROM journals WHERE kind = 'platform_funded_remedy'")).toHaveLength(1);
      expect(await rows("SELECT id FROM audit_events WHERE action = 'approval.executed' AND subject_id = $1", [order])).toHaveLength(1);
      expect(await rows('SELECT revision, grant_id FROM approval_decisions ORDER BY revision, slot_index'))
        .toEqual([{ revision: 1, grant_id: leader }, { revision: 1, grant_id: finance },
          { revision: 2, grant_id: renewedLeader }, { revision: 2, grant_id: finance }]);
      expect(sb.fake.calls.createRefund).toHaveLength(1);
    },
  );

  it('keeps a failed refund reserved and re-sends the same obligation through its existing Finance route', async () => {
    const order = await completed();
    const proposal = (await propose(order, 1200)).body;
    expect((await decide(P.support, proposal.requestId, proposal.termsHash)).body.status).toBe('approved');
    sb.fake.scriptRefunds('fail');
    await drain(sb);
    const [failed] = await rows('SELECT id, reservation_id, status FROM refunds');
    expect(failed.status).toBe('failed');
    const tooMuch = await propose(order, 8341);
    expect(tooMuch.body.error).toMatchObject({ code: 'exceeds_refundable', refundableMinor: 8340 });
    const resent = await api(sb, P.founderA, 'POST', `/v1/ops/refunds/${failed.id}/retry`, { reason: 'Issuer verified failure' });
    expect(resent.status).toBe(201);
    await drain(sb);
    expect(await rows('SELECT id, amount_minor FROM refund_reservations')).toEqual([{ id: failed.reservation_id, amount_minor: 1200 }]);
    expect(await rows('SELECT reservation_id, status FROM refunds ORDER BY attempt_no'))
      .toEqual([{ reservation_id: failed.reservation_id, status: 'superseded' }, { reservation_id: failed.reservation_id, status: 'settled' }]);
  });

  it('rolls back a blocked decision when the signing role expires and scoped Finance remains', async () => {
    const order = await completed();
    const first = (await propose(order, 500)).body;
    const date = sb.clock.now();
    await rows(`INSERT INTO role_grants (person_id, role, market_id, granted_at, expires_at)
      VALUES ($1, 'SUP', $2, $3, $4), ($1, 'FIN', $2, $3, NULL)`, [P.buyer2, M.pilot, date, new Date(+date + 60_000)]);
    const key = 'approval-expiry-receipt-key';
    const holder = await sb.deps.pool.connect();
    let pending: ReturnType<typeof decide> | undefined;
    try {
      await rows(`CREATE FUNCTION test_f7_hold_decision() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(431807, 53); RETURN NEW; END $$`);
      await rows(`CREATE TRIGGER test_f7_hold_decision BEFORE INSERT ON approval_decisions
        FOR EACH ROW EXECUTE FUNCTION test_f7_hold_decision()`);
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(431807, 53)');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      pending = decide(P.buyer2, first.requestId, first.termsHash, key);
      let waiting = false;
      for (let i = 0; i < 500; i++) {
        [{ waiting }] = await rows(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE '%INSERT INTO approval_decisions%') AS waiting`, [pid]);
        if (waiting) break;
        await sleep(10);
      }
      expect(waiting).toBe(true);
      sb.clock.advance(60_000);
      await holder.query('COMMIT');
      expect(await pending).toMatchObject({ status: 403, body: { error: { code: 'missing_grant' } } });
      expect(await rows('SELECT id FROM approval_decisions')).toEqual([]);
      expect(await rows("SELECT id FROM jobs WHERE kind = 'approval.execute'")).toEqual([]);
      expect(await rows('SELECT idempotency_key FROM commands WHERE idempotency_key = $1', [key])).toEqual([]);
      expect(await rows('SELECT status FROM approval_requests WHERE id = $1', [first.requestId])).toEqual([{ status: 'pending' }]);
    } finally {
      try { await holder.query('ROLLBACK'); } finally { holder.release(); }
      await pending?.catch(() => undefined);
      try { await rows('DROP TRIGGER IF EXISTS test_f7_hold_decision ON approval_decisions'); }
      finally { await rows('DROP FUNCTION IF EXISTS test_f7_hold_decision()'); }
    }
  });

  it('checks revoked authority after the real order lock and writes no decision or command receipt', async () => {
    const order = await completed();
    const first = (await propose(order, 500)).body;
    const key = 'revoked-approval-test';
    const holder = await sb.deps.pool.connect();
    let pending: ReturnType<typeof decide> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [order]);
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      pending = decide(P.support, first.requestId, first.termsHash, key);
      let waiting = false;
      for (let i = 0; i < 500; i++) {
        [{ waiting }] = await rows('SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting', [pid]);
        if (waiting) break;
        await sleep(10);
      }
      expect(waiting).toBe(true);
      const revoker = await sb.deps.pool.connect();
      try {
        await revoker.query('BEGIN');
        await revoker.query("SET LOCAL lock_timeout = '2s'");
        await revoker.query("UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'synthetic revoke' WHERE person_id = $1 AND role = 'SUP'",
          [P.support, sb.clock.now(), P.founderA]);
        await revoker.query('COMMIT');
      } finally {
        try { await revoker.query('ROLLBACK'); } finally { revoker.release(); }
      }
      await holder.query('COMMIT');
      expect((await pending).status).toBe(404);
      expect(await rows('SELECT id FROM approval_decisions')).toEqual([]);
      expect(await rows('SELECT idempotency_key FROM commands WHERE idempotency_key = $1', [key])).toEqual([]);
    } finally {
      try { await holder.query('ROLLBACK'); } finally { holder.release(); }
      await pending?.catch(() => undefined);
    }
  });
});
