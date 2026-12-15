import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { accountBalance, ACCOUNTS } from '../../../src/modules/ledger/journals';
import {
  creditBalance, moveCredit, reviewAutomation, automationEligibility,
  type CreditCommand, type Rule,
} from '../../../src/modules/operations/credit';
import { accept, api, checkoutOne, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment,
  type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { installCaseFeed, addCaseState } from './feeds';

const { people: P, markets: M } = S;
const purchase = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const market = { marketId: M.pilot, currency: 'USD' as const };
const reserve = (orderId: string, amountMinor = 500) => ({
  ...market, kind: 'reserve' as const, id: randomUUID(), amountMinor, orderId,
});
const next = (claim: ReturnType<typeof reserve>, kind: 'apply' | 'release' | 'refund') => ({
  ...market, kind, id: randomUUID(), orderId: claim.orderId, reservationId: claim.id,
});

describe('R21 platform-only goodwill', () => {
  let sb: Sandbox;
  let source: string;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const move = (who: string, command: CreditCommand) => run(tx => moveCredit(tx, sb.deps, who, command));
  const balance = (who: string = P.buyer1) => run(tx => creditBalance(tx, sb.deps, who, market));
  const buy = async (person: string = P.buyer1) => {
    const reply = await checkoutOne(sb, person, purchase);
    expect(reply.status).toBe(201);
    return reply.body.orders[0].sellerOrderId as string;
  };
  const issue = async (amountMinor = 500) => {
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: source, amountMinor, reason: 'Synthetic damaged packaging' });
    expect(proposal.status).toBe(201);
    const { requestId, termsHash } = proposal.body;
    const decision = await api(sb, P.founderB, 'POST', `/v1/ops/approvals/${requestId}/decisions`, { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
  };
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
    source = await placeConfirmedOrder(sb, P.buyer1, { ...purchase, makerPersonId: P.makerA,
      listingVersionId: C.versions.maamoul, quantity: 2, expectedTotalMinor: 3816 });
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, source);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${source}/handoffs/code`, { code })).status).toBe(200);
  });
  afterEach(async () => { await sb?.app.close(); });

  it('reserves an issued award, rejects a second owner, releases once and never expires or pays cash', async () => {
    await issue();
    expect(await balance()).toMatchObject({ issuedMinor: 500, availableMinor: 500, heldMinor: 0, spentMinor: 0 });
    const claim = reserve(await buy());
    await expect(move(P.buyer2, claim)).rejects.toThrow();
    await expect(move(P.buyer1, { ...claim, marketId: M.london })).rejects.toThrow();
    for (const amountMinor of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(move(P.buyer1, { ...claim, amountMinor })).rejects.toThrow();
    }
    await expect(move(P.buyer1, { ...claim, kind: 'withdraw' } as unknown as CreditCommand)).rejects.toThrow();
    const reserved = await move(P.buyer1, claim);
    expect(await move(P.buyer1, claim)).toEqual(reserved);
    await expect(move(P.buyer1, { ...claim, amountMinor: 100 })).rejects.toThrow();
    expect(await balance()).toMatchObject({ availableMinor: 0, heldMinor: 500, spentMinor: 0 });
    expect(await balance(P.buyer2)).toMatchObject({ issuedMinor: 0, availableMinor: 0 });
    const release = next(claim, 'release');
    await expect(move(P.buyer2, release)).rejects.toThrow();
    expect(await move(P.buyer1, release)).toEqual(await move(P.buyer1, release));
    await expect(move(P.buyer1, next(claim, 'release'))).rejects.toThrow();
    await expect(move(P.founderA, next(claim, 'apply'))).rejects.toThrow();
    sb.clock.advance(400 * 86_400_000);
    expect((await balance()).availableMinor).toBe(500);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.customerCredit, P.buyer1)).toBe(-500);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
  });

  it('waits on the same buyer across two purchases and rejects the stale balance', async () => {
    await issue();
    const a = reserve(await buy());
    const second = await checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.maamoul,
      expectedTotalMinor: 1908 });
    const b = reserve(second.body.orders[0].sellerOrderId);
    const holder = await sb.deps.pool.connect();
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      await moveCredit(holder, sb.deps, P.buyer1, a);
      const competing = expect(move(P.buyer1, b)).rejects.toThrow(/insufficient_credit/);
      await vi.waitFor(async () => {
        const result = await sb.deps.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]);
        expect(result.rowCount).toBeGreaterThan(0);
      });
      await holder.query('COMMIT');
      await competing;
    } finally { await holder.query('ROLLBACK'); holder.release(); }
    expect(await balance()).toMatchObject({ availableMinor: 0, heldMinor: 500 });
  });

  it('blocks the full cash worker, applies once and restores only the cancelled credit to its owner', async () => {
    await issue();
    const claim = reserve(await buy());
    await move(P.buyer1, claim);
    const apply = next(claim, 'apply');
    await expect(move(P.founderA, apply)).rejects.toThrow();
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, claim.orderId)).status).toBe(202);
    await expect(move(P.buyer1, apply)).rejects.toThrow();
    await expect(move(P.support, apply)).rejects.toThrow();
    await drain(sb);
    expect(sb.fake.chargeCount()).toBe(1);
    const results = await Promise.all([move(P.founderA, apply), move(P.founderA, apply)]);
    expect(results[0]).toMatchObject({ amountMinor: 500, cashDueMinor: 1620 });
    expect(results[0]).toEqual(results[1]);
    await expect(move(P.buyer1, next(claim, 'release'))).rejects.toThrow();
    expect(await balance()).toMatchObject({ spentMinor: 500, availableMinor: 0, heldMinor: 0 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.customerCredit, P.buyer1)).toBe(0);
    sb.clock.advance(600_000);
    await drain(sb);
    expect(sb.fake.chargeCount()).toBe(1);
    const refund = next(claim, 'refund');
    await expect(move(P.founderA, refund)).rejects.toThrow();
    const { version } = (await getOrderAs(sb, P.buyer1, claim.orderId)).body;
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${claim.orderId}/cancel`, { expectedVersion: version })).status).toBe(200);
    await expect(move(P.buyer1, refund)).rejects.toThrow();
    const restored = await move(P.founderA, refund);
    expect(await move(P.founderA, refund)).toEqual(restored);
    await expect(move(P.founderA, next(claim, 'refund'))).rejects.toThrow();
    expect(await balance()).toMatchObject({ availableMinor: 500, spentMinor: 0 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.customerCredit, P.buyer1)).toBe(-500);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    expect((await sb.deps.pool.query("SELECT id FROM journals WHERE kind IN ('credit_apply','credit_refund')")).rowCount).toBe(2);
    await expect(sb.deps.pool.query('DELETE FROM credit_movements')).rejects.toThrow(/append-only/);
    await sb.deps.pool.query("UPDATE role_grants SET revoked_at=now(),revoked_by=person_id,revoke_reason='test' WHERE role='FIN'");
    await expect(move(P.founderA, refund)).rejects.toThrow();
  });

  it('rechecks the exact Finance grant at the time of returning a replay', async () => {
    await issue();
    const claim = reserve(await buy());
    await move(P.buyer1, claim);
    await releaseToMaker(sb);
    await accept(sb, P.makerA, claim.orderId);
    const apply = next(claim, 'apply');
    const at = sb.clock.now();
    const expiry = new Date(at.getTime() + 1000);
    await sb.deps.pool.query("UPDATE role_grants SET expires_at=$1 WHERE role='FIN'", [expiry]);
    await move(P.founderA, apply);
    const now = vi.fn().mockReturnValueOnce(at).mockReturnValue(expiry);
    await expect(run(tx => moveCredit(tx, { ...sb.deps, clock: { now } }, P.founderA, apply))).rejects.toThrow(/missing_grant/);
    expect((await balance()).spentMinor).toBe(500);
  });

  it('limits a purchase to its server total and rejects a new claim after capture or with the restore fence', async () => {
    await issue(2300);
    const claim = reserve(await buy(), 2121);
    await expect(move(P.buyer1, claim)).rejects.toThrow();
    await expect(move(P.buyer1, reserve(source))).rejects.toThrow();
    const deps = { ...sb.deps, config: { ...sb.deps.config, RESTORE_FENCE: '1' as const } };
    await expect(run(tx => moveCredit(tx, deps, P.buyer1, reserve(claim.orderId)))).rejects.toThrow();
    expect((await balance()).availableMinor).toBe(2300);
  });

  const rule: Rule = { ...market, id: 'synthetic', revision: 1, action: 'goodwill_credit',
    criteriaDigest: 'f'.repeat(64), maxMinor: 1500 };
  const review = (who: string, decision: 'approve' | 'revoke' = 'approve') =>
    run(tx => reviewAutomation(tx, sb.deps, who, rule, decision));
  const assess = (tx: Tx, amountMinor: number, terms = rule) => automationEligibility(tx, sb.deps,
    P.support, { rule: terms, orderId: source, amountMinor });

  const addOwner = async () => {
    const { rows: [grant] } = await sb.deps.pool.query<{ id: string }>(
      "INSERT INTO role_grants (person_id,role,granted_at) VALUES ($1,'OWN',$2) RETURNING id",
      [P.buyer2, sb.clock.now()]);
    return grant.id;
  };

  it('refuses an additional Owner approval or revocation while a named founder pair can qualify for assessment', async () => {
    await addOwner();
    await review(P.founderA);
    await expect(review(P.buyer2)).rejects.toThrow(/founder_required/);
    await expect(review(P.buyer2, 'revoke')).rejects.toThrow(/founder_required/);
    await run(async tx => {
      await installCaseFeed(tx);
      expect(await assess(tx, 100)).toEqual({ eligible: false, executionEnabled: false });
    });
    await review(P.founderB);
    await run(async tx => {
      await installCaseFeed(tx);
      expect(await assess(tx, 100)).toEqual({ eligible: true, executionEnabled: false, aggregateMinor: 100 });
    });
    await expect(review(P.buyer2, 'revoke')).rejects.toThrow(/founder_required/);
    expect((await sb.deps.pool.query('SELECT person_id FROM sandbox_rule_reviews ORDER BY person_id')).rows)
      .toEqual([{ person_id: P.founderA }, { person_id: P.founderB }]);
  });

  it('rejects historical additional Owner votes on exact terms, including replay with the original grant', async () => {
    const grantId = await addOwner();
    await review(P.founderA);
    // Simulate evidence accepted before the named-founder restriction.
    await sb.deps.pool.query(
      `INSERT INTO sandbox_rule_reviews
        (rule_id,revision,market_id,terms_hash,terms,person_id,grant_id,decision,recorded_at)
       SELECT rule_id,revision,market_id,terms_hash,terms,$1,$2,decision,recorded_at
       FROM sandbox_rule_reviews WHERE person_id=$3`, [P.buyer2, grantId, P.founderA]);
    await run(async tx => {
      await installCaseFeed(tx);
      expect(await assess(tx, 100)).toEqual({ eligible: false, executionEnabled: false });
    });
    await expect(review(P.buyer2)).rejects.toThrow(/founder_required/);
  });

  it('requires the original active platform grant for each named founder at assessment and revocation', async () => {
    const expiry = new Date(+sb.clock.now() + 1000);
    await sb.deps.pool.query("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OWN'",
      [expiry, P.founderB]);
    await review(P.founderA);
    await review(P.founderB);
    sb.clock.advance(1000);
    await expect(review(P.founderB, 'revoke')).rejects.toThrow();
    await sb.deps.pool.query("INSERT INTO role_grants (person_id,role,granted_at) VALUES ($1,'OWN',$2)",
      [P.founderB, sb.clock.now()]);
    await run(async tx => {
      await installCaseFeed(tx);
      expect(await assess(tx, 100)).toEqual({ eligible: false, executionEnabled: false });
    });
    await expect(review(P.founderB)).rejects.toThrow(/missing_grant/);
    await review(P.founderA, 'revoke');
  });

  it('requires two current founders on exact terms, all issue feeds and a distinct reviewer, without executing', async () => {
    await expect(review(P.support)).rejects.toThrow();
    await review(P.founderA);
    await review(P.founderA);
    expect((await run(tx => assess(tx, 100))).eligible).toBe(false);
    await review(P.founderB);
    await run(async tx => {
      await installCaseFeed(tx);
      expect((await assess(tx, 1500)).eligible).toBe(true);
      expect((await assess(tx, 1501)).eligible).toBe(false);
      expect((await assess(tx, 100, { ...rule, criteriaDigest: 'e'.repeat(64) })).eligible).toBe(false);
      await expect(automationEligibility(tx, sb.deps, P.founderA, { rule, orderId: source, amountMinor: 100 })).rejects.toThrow();
      const c = await addCaseState(tx, source, { status: 'under_review', decision: {
        outcome: 'maker_debit', makerResponse: 'objected', amountMinor: 200 } });
      expect((await assess(tx, 100)).eligible).toBe(false);
      await addCaseState(tx, source, { status: 'open' }, c);
      expect((await assess(tx, 100)).eligible).toBe(false);
      await addCaseState(tx, source, { status: 'closed' }, c);
      expect((await assess(tx, 100)).eligible).toBe(true);
      await tx.query("INSERT INTO payout_recovery_events (seller_order_id,event) VALUES ($1,'{\"kind\":\"dispute\"}')", [source]);
      expect((await assess(tx, 100)).eligible).toBe(false);
    });
    await review(P.founderA, 'revoke');
    await run(async tx => {
      await installCaseFeed(tx);
      expect((await assess(tx, 100)).eligible).toBe(false);
    });
    expect((await sb.deps.pool.query('SELECT id FROM customer_credits')).rows).toHaveLength(0);
  });

  it('counts previously issued goodwill and fails closed on expired or revoked voting grants', async () => {
    await issue(1200);
    await review(P.founderA);
    await review(P.founderB);
    await run(async tx => {
      await installCaseFeed(tx);
      expect((await assess(tx, 300)).eligible).toBe(true);
      expect((await assess(tx, 301)).eligible).toBe(false);
      await tx.query("UPDATE role_grants SET revoked_at=now(),revoked_by=person_id,revoke_reason='test' WHERE role='OWN' AND person_id=$1",
        [P.founderB]);
      expect((await assess(tx, 300)).eligible).toBe(false);
    });
  });
});
