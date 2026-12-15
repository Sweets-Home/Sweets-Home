import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { applyRecovery } from '../../../src/modules/ledger/recovery';
import { accountBalance, ACCOUNTS } from '../../../src/modules/ledger/journals';
import { assertCaseRefundDispatch } from '../../../src/modules/operations/cases/execution';
import { allRelatedRemediesMinor } from '../../../src/modules/operations/approval-terms';
import { api, drain, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from '../partial-refunds/fixture';

const { people: P, markets: M } = SANDBOX_IDS;
const reason = 'Synthetic packing review';
const execute = { type: 'execute', reason };
const close = { type: 'close', reason };
const uphold = { type: 'review', outcome: 'uphold', reason };
const reverse = { ...uphold, outcome: 'reverse' };
const lines = [{ unitPriceMinor: 1000, quantity: 1 }, { unitPriceMinor: 3000, quantity: 1 }];

describe('case execution', () => {
  let sb: Sandbox;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;

  // Explicit test-only worker binding. The registered application has no
  // execution capability until CX-3 integrates this check with the lease.
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    Object.assign(sb.deps, { caseRefundGuard: assertCaseRefundDispatch });
    const send = sb.fake.createRefund.bind(sb.fake);
    sb.fake.createRefund = (request, guard) => send(request, {
      async assertCanDispatch() {
        await guard!.assertCanDispatch();
        await withTx(sb.deps.pool, async tx => {
          const { rows: [refund] } = await tx.query(
            `SELECT r.id, rr.remedy_key AS "remedyKey", rr.seller_order_id AS "orderId" FROM refunds r
             JOIN refund_reservations rr ON rr.id=r.reservation_id WHERE r.id=$1`, [request.refundAttemptId]);
          await assertCaseRefundDispatch(tx, sb.deps, refund);
        });
      },
    });
  });
  afterEach(async () => { await sb.app.close(); });

  async function sale(items: Parameters<typeof prepare>[1] = lines) {
    const { orderId, lineId, complete, lines: itemsSold } = await prepare(sb, items);
    await complete();
    const open = async (line = lineId) => {
      const opened = await api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/cases`, {
        issue: 'missing_item', lineIds: [line], statement: 'One package was missing',
      });
      expect(opened.status).toBe(201);
      const { caseId } = opened.body;
      const act = (who: string, expectedVersion: number, body: object, idempotencyKey?: string) =>
        api(sb, who, 'POST', `/v1/cases/${caseId}/actions`, { expectedVersion, ...body }, { idempotencyKey });
      const decide = (who: string = P.support, amountMinor = 1060) => act(who, 1, {
        type: 'decide', outcome: 'maker_debit', amountMinor, reason, corroboration: { kind: 'record', reference: 'packing' },
      });
      const accept = () => act(P.makerA, 2, { type: 'accept' });
      const read = async (who: string = P.buyer1) => (await api(sb, who, 'GET', `/v1/cases/${caseId}`)).body;
      return { caseId, act, decide, accept, read };
    };
    const missing = (id = lineId, extra = {}) =>
      api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId: id, ...extra });
    const propose = (kind = 'goodwill-credits', amountMinor = 500) =>
      api(sb, P.support, 'POST', `/v1/ops/approvals/${kind}`, { orderId, amountMinor, reason });
    return { ...await open(), open, orderId, itemsSold, missing, propose };
  }
  async function grantFinance(person = P.buyer2 as string) {
    await rows(`INSERT INTO role_grants(person_id,role,market_id,granted_at) VALUES($1,'FIN',$2,$3)`,
      [person, M.pilot, sb.clock.now()]);
  }
  const revoke = (person: string, role: string) => rows(
    "UPDATE role_grants SET revoked_at=$3,revoked_by=$4,revoke_reason='Rotation' WHERE person_id=$1 AND role=$2",
    [person, role, sb.clock.now(), P.founderA]);

  it('QA preserves the active FIN case contract when execution is disabled by default', async () => {
    Reflect.deleteProperty(sb.deps, 'caseRefundGuard');
    const { CaseDetails } = await import('../../../../../packages/contracts/src/cases');
    const { decide, accept, act, read, caseId } = await sale();
    await grantFinance();
    await decide();
    const before = await read(P.buyer2);
    expect(CaseDetails.finance.safeParse(before).success).toBe(true);
    expect((await accept()).body.status).toBe('awaiting_execution');
    expect((await act(P.buyer2, 3, execute)).status).toBe(503);
    const after = await read(P.buyer2);
    expect(!after.status || CaseDetails.finance.safeParse(after).success).toBe(true);
    expect((await api(sb, P.buyer2, 'GET', `/v1/cases/${caseId}`)).status).toBe(404);
    expect((await api(sb, P.buyer2, 'GET', `/v1/ops/cases?marketId=${M.pilot}`)).body.cases).toEqual([]);
    expect(await rows("SELECT id FROM notifications WHERE recipient_id=$1 AND kind='case.awaiting_execution'", [P.buyer2])).toEqual([]);
  });

  it('QA keeps a maker confirmation payable if the discretionary case is appealed before dispatch', async () => {
    const { decide, accept, act, missing, read, orderId, itemsSold } = await sale();
    await decide();
    await accept();
    expect((await act(P.founderA, 3, execute)).status).toBe(200);
    expect((await act(P.buyer1, 4, { type: 'appeal', reason })).body.status).toBe('under_review');
    const wrongMaker = await api(sb, P.makerB, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId: itemsSold[0].lineId });
    expect(wrongMaker.status).toBe(404);
    expect((await missing(undefined, { eventId: randomUUID(), quantity: 1 })).status).toBe(409);
    const [confirmed, repeated] = await Promise.all([missing(), missing()]);
    expect(repeated.body).toEqual(confirmed.body);
    expect(confirmed.status).toBe(200);
    expect(await rows('SELECT id FROM refund_reservations')).toHaveLength(1);
    await drain(sb);
    expect(await rows("SELECT id FROM refunds WHERE status='settled'")).toHaveLength(1);
    expect(await read()).toMatchObject({ status: 'under_review', pendingMinor: 0, decision: { settlement: 'settled' } });
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    expect(await rows('SELECT confirmed_by FROM case_maker_confirmations')).toEqual([{ confirmed_by: P.makerA }]);
    expect(await rows("SELECT id FROM journals WHERE kind='missing_item_refund'")).toHaveLength(1);
    expect(await rows("SELECT id FROM journals WHERE kind='refund_settled'")).toHaveLength(1);
    expect(await rows('SELECT id FROM maker_adjustments')).toHaveLength(1);
    expect(await rows("SELECT actor_id FROM audit_events WHERE action='remedy.case_line_confirmed'"))
      .toEqual([{ actor_id: P.makerA }]);
    expect(await allRelatedRemediesMinor(sb.deps.pool, orderId)).toBe(1060);
  });

  it('QA requires the same linked approvals before dispatch even if their aggregate is unchanged', async () => {
    const { decide, accept, act, propose, orderId } = await sale();
    const proposal = await propose('goodwill-credits', 100);
    expect(proposal.status).toBe(201);
    expect((await decide()).status).toBe(200);
    expect((await accept()).status).toBe(200);
    expect((await act(P.founderA, 3, execute)).status).toBe(200);
    const id = proposal.body.requestId;
    const [cur] = await rows(
      'SELECT terms_hash FROM approval_terms_revisions WHERE request_id=$1 ORDER BY revision DESC LIMIT 1', [id]);
    const rejected = await api(sb, P.founderB, 'POST', `/v1/ops/approvals/${id}/decisions`,
      { termsHash: cur.terms_hash, decision: 'reject' });
    expect(rejected.status).toBe(200);
    const changed = await propose('goodwill-credits', 100);
    expect(changed.status).toBe(201);
    expect(changed.body.requestId).not.toBe(id);
    expect(await allRelatedRemediesMinor(sb.deps.pool, orderId)).toBe(1160);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
  });

  it('QA checks the linked revision on a Finance retry even after the aggregate returns to its signed value', async () => {
    const { decide, accept, act, propose, orderId } = await sale();
    const original = (await propose('goodwill-credits', 100)).body.requestId;
    await decide();
    await accept();
    sb.fake.scriptRefunds('fail');
    expect((await act(P.founderA, 3, execute)).status).toBe(200);
    await drain(sb);
    const [refund] = await rows(`SELECT r.id, rr.remedy_key AS "remedyKey", rr.seller_order_id AS "orderId"
      FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id WHERE r.status='failed'`);
    expect(refund).toBeDefined();
    await act(P.support, 4, { type: 'reopen', reason });
    expect((await act(P.founderB, 5, uphold)).body.status).toBe('verifying');
    const check = () => withTx(sb.deps.pool, tx => assertCaseRefundDispatch(tx, sb.deps, refund, P.founderA));
    await expect(check()).resolves.toBeUndefined();
    const extra = (await propose('goodwill-credits', 100)).body;
    expect((await api(sb, P.founderB, 'POST', `/v1/ops/approvals/${extra.requestId}/decisions`,
      { termsHash: extra.termsHash, decision: 'reject' })).status).toBe(200);
    expect(await rows('SELECT current_revision FROM approval_requests WHERE id=$1', [original])).toEqual([{ current_revision: 4 }]);
    expect(await allRelatedRemediesMinor(sb.deps.pool, orderId)).toBe(1160);
    await expect(check()).rejects.toThrow('case_terms_changed');
  });

  it('QA does not infer maker confirmation from a failed partial or unauthorized request', async () => {
    const { decide, accept, act, missing, orderId, itemsSold } = await sale();
    await decide();
    await accept();
    await act(P.founderA, 3, execute);
    await act(P.buyer1, 4, { type: 'appeal', reason });
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId: itemsSold[0].lineId })).status).toBe(404);
    expect((await missing(undefined, { eventId: randomUUID(), quantity: 1 })).status).toBe(409);
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    expect(await rows('SELECT confirmed_by FROM case_maker_confirmations')).toEqual([]);
  });

  it('blocks execution without the worker dispatch guard', async () => {
    Reflect.deleteProperty(sb.deps, 'caseRefundGuard');
    const { decide, accept, act } = await sale();
    await decide();
    await accept();
    expect(await act(P.founderA, 3, execute)).toMatchObject({ status: 503, body: { error: { code: 'case_execution_unavailable' } } });
    expect(await rows('SELECT id FROM refunds')).toEqual([]);
  });

  it('reserves once, posts the exact F5 split and waits for verified settlement before closure', async () => {
    const { decide, accept, act, read, orderId, missing, itemsSold, caseId, open, propose } = await sale();
    expect((await decide()).body.status).toBe('awaiting_maker');
    expect((await act(P.founderA, 2, execute)).status).toBe(409);
    expect((await accept()).body.status).toBe('awaiting_execution');
    const key = randomUUID();
    const run = () => act(P.founderA, 3, execute, key);
    const [a, b] = await Promise.all([run(), run()]);
    expect(a).toMatchObject({ status: 200, body: { caseId, status: 'verifying', version: 4 } });
    expect(b.body).toEqual(a.body);
    expect((await act(P.founderA, 4, execute)).status).toBe(409);
    expect((await act(P.support, 4, close)).status).toBe(409);
    expect(await read()).toMatchObject({ pendingMinor: 1060, decision: { settlement: 'due', outcome: 'maker_debit' } });
    expect((await missing()).body).toMatchObject({ alreadyConfirmed: true, amountMinor: 1060 });
    expect((await missing(undefined, { eventId: randomUUID(), quantity: 1 })).status).toBe(409);
    expect((await (await open()).decide()).status).toBe(409);
    expect((await propose('manual-refunds')).status).toBe(409);
    expect(await rows('SELECT amount_minor,reason FROM refund_reservations')).toEqual([{ amount_minor: 1060, reason: 'manual_refund' }]);
    expect(await rows('SELECT amount_minor FROM maker_adjustments')).toEqual([{ amount_minor: -840 }]);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.makerPayable, C.makers.a)).toBe(-3320);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.commissionRevenue)).toBe(-480);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.serviceFeeRevenue)).toBe(-180);
    expect(await allRelatedRemediesMinor(sb.deps.pool, orderId)).toBe(1060);
    await drain(sb);
    expect(await read(P.makerA)).toMatchObject({ pendingMinor: 0, decision: { settlement: 'settled' } });
    expect((await api(sb, P.buyer1, 'GET', `/v1/orders/${orderId}/cases`)).body.cases
      .find((c: { caseId: string }) => c.caseId === caseId).pendingMinor).toBe(0);
    expect((await act(P.support, 4, close)).body.status).toBe('closed');
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    expect((await missing(itemsSold[1].lineId)).body.amountMinor).toBe(3180);
    await drain(sb);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.makerPayable, C.makers.a)).toBe(-800);
    expect(await allRelatedRemediesMinor(sb.deps.pool, orderId)).toBe(4240);
    await revoke(P.founderA, 'FIN');
    expect((await run()).status).toBe(403);
  });

  it('requires independent execution after a timely objection and rechecks the deciding founder', async () => {
    const { act, decide, read } = await sale();
    await grantFinance();
    await decide();
    sb.clock.advance(86_399_999);
    await act(P.makerA, 2, { type: 'object', reason });
    sb.clock.advance(1);
    expect((await act(P.buyer2, 3, execute)).status).toBe(409);
    expect((await act(P.founderA, 3, uphold)).body.status).toBe('awaiting_execution');
    expect((await act(P.founderA, 4, execute)).status).toBe(403);
    expect((await read(P.buyer2)).status).toBe('awaiting_execution');
    await revoke(P.founderA, 'OWN');
    expect((await act(P.buyer2, 4, execute)).status).toBe(409);
    expect(await rows('SELECT id FROM refunds')).toEqual([]);
  });

  it('requires a manual release on expiry, separates the executor and preserves the original decision on appeal', async () => {
    const { act, decide, read, orderId } = await sale();
    await grantFinance();
    await decide();
    sb.clock.advance(86_400_000);
    await drain(sb);
    expect((await act(P.buyer2, 2, execute)).status).toBe(409);
    await act(P.founderA, 2, { type: 'release', reason });
    expect((await act(P.founderA, 3, execute)).status).toBe(403);
    expect((await act(P.buyer2, 3, execute)).status).toBe(200);
    await drain(sb);
    await act(P.buyer1, 4, { type: 'appeal', reason });
    expect((await act(P.founderB, 5, reverse)).body.status).toBe('reversed');
    expect(await read()).toMatchObject({ pendingMinor: 0,
      decision: { amountMinor: 1060, reversed: true, settlement: 'settled' } });
    expect(await allRelatedRemediesMinor(sb.deps.pool, orderId)).toBe(1060);
    expect((await act(P.buyer2, 6, execute)).status).toBe(409);
    expect(await rows('SELECT id FROM refunds')).toHaveLength(1);
  });

  it('refreshes related approvals as terms change and refuses stale or revoked decisions', async () => {
    const { decide, accept, act, propose } = await sale();
    const proposal = (await propose()).body;
    expect((await decide(P.founderA)).status).toBe(200);
    expect(await rows('SELECT aggregate_minor FROM approval_terms_revisions WHERE request_id=$1 ORDER BY revision',
      [proposal.requestId])).toEqual([{ aggregate_minor: 500 }, { aggregate_minor: 1560 }]);
    await accept();
    expect((await act(P.founderA, 3, execute)).status).toBe(403);
    await grantFinance();
    await propose('goodwill-credits', 100);
    expect((await act(P.buyer2, 3, execute)).status).toBe(409);
    expect(await rows('SELECT id FROM refunds')).toEqual([]);
  });

  it('keeps a concurrent objective claim and case to one obligation even when the order has room for both', async () => {
    const { decide, accept, act, missing } = await sale();
    await decide();
    await accept();
    const [result, owed] = await Promise.all([act(P.founderA, 3, execute), missing()]);
    expect([200, 409]).toContain(result.status);
    expect(owed.status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT amount_minor FROM refund_reservations')).toEqual([{ amount_minor: 1060 }]);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it.each(['appeal', 'revocation', 'lost response'] as const)('checks authority before sending or replaying after %s', async scenario => {
    const { act, decide, accept, read } = await sale();
    await decide();
    await accept();
    expect((await act(P.founderA, 3, execute)).status).toBe(200);
    if (scenario === 'lost response') {
      sb.fake.scriptRefunds('lost_response');
      await drain(sb);
      sb.clock.advance(600_000);
    }
    if (scenario === 'revocation') await revoke(P.support, 'SUP');
    else await act(P.buyer1, 4, { type: 'appeal', reason });
    await drain(sb);
    expect(sb.fake.calls.createRefund).toHaveLength(scenario === 'lost response' ? 1 : 0);
    expect((await read()).pendingMinor).toBe(1060);
    if (scenario === 'appeal') {
      await act(P.founderB, 5, uphold);
      sb.clock.advance(600_000);
      await drain(sb);
      expect((await read()).decision.settlement).toBe('settled');
    }
  });

  it.each(['tax', 'unallocated', 'paid', 'dispute', 'provider'] as const)('refuses unsupported execution for %s', async scenario => {
    const { act, decide, accept, orderId } = await sale(scenario === 'tax' ? [{ ...lines[0], productTaxMinor: 60 }] : lines);
    await decide(P.support, scenario === 'unallocated' ? 500 : 1060);
    expect((await accept()).status).toBe(200);
    if (scenario === 'provider') sb.deps.config.PAYMENT_PROVIDER = 'stripe';
    if (scenario === 'paid' || scenario === 'dispute') {
      const [payment] = await rows(`SELECT p.id AS "payableId", a.id AS "paymentAttemptId", a.provider_object_id AS "chargeRef"
        FROM payables p JOIN payment_attempts a ON a.seller_order_id=p.seller_order_id WHERE p.seller_order_id=$1`, [orderId]);
      await withTx(sb.deps.pool, tx => applyRecovery(tx, {
        sellerOrderId: orderId, paymentAttemptId: payment.paymentAttemptId, chargeRef: payment.chargeRef, currency: 'USD',
        account: sb.fake.account, makerId: C.makers.a, marketId: M.pilot,
      }, scenario === 'paid'
        ? { kind: 'paid', id: 'paid', actor: P.founderA, payableId: payment.payableId, amountMinor: 4160,
          payoutMinor: 4160, paidAt: '2026-12-10T15:00:00Z', payoutRef: 'po_test', allocationRef: 'alloc_test' }
        : { kind: 'dispute', id: 'dispute', actor: P.founderA, disputeRef: 'dp_test', amountMinor: 5040,
          deadline: '2026-12-20T00:00:00Z', reason: 'not_received', evidenceRef: 'ev_test' }));
    }
    expect((await act(P.founderA, 3, execute)).status).toBe(scenario === 'provider' ? 503 : 409);
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
    expect(await rows('SELECT id FROM maker_adjustments')).toHaveLength(0);
  });

  it('keeps an already compensated partial line unavailable, including the uncompensated units', async () => {
    const { decide, missing } = await sale([{ unitPriceMinor: 1000, quantity: 2 }]);
    expect((await missing(undefined, { quantity: 1, eventId: randomUUID() })).status).toBe(200);
    expect((await decide(P.founderB)).status).toBe(409);
    expect((await missing(undefined, { quantity: 1, eventId: randomUUID() })).status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT amount_minor FROM refund_reservations')).toEqual([{ amount_minor: 1060 }, { amount_minor: 1060 }]);
  });

  it('does not let an unscoped platform refund overlap a case or block an independent owed claim', async () => {
    const { decide, propose, missing } = await sale();
    expect((await propose('manual-refunds')).status).toBe(201);
    expect((await decide(P.founderB)).status).toBe(409);
    expect((await missing()).status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT reason FROM refund_reservations')).toEqual([{ reason: 'missing_item' }]);
  });

  it('denies an unreviewed failed resend and requires a fresh decision for each verified failure', async () => {
    const { act, decide, accept } = await sale();
    await decide();
    await accept();
    sb.fake.scriptRefunds('fail', 'fail');
    await act(P.founderA, 3, execute);
    await drain(sb);
    const failed = async () => (await rows(`SELECT r.id, rr.remedy_key AS "remedyKey", rr.seller_order_id AS "orderId"
      FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id WHERE r.status='failed'`))[0];
    const first = await failed();
    const check = (refund: typeof first) =>
      withTx(sb.deps.pool, tx => assertCaseRefundDispatch(tx, sb.deps, refund, P.founderA));
    await expect(check(first)).rejects.toThrow('case_failure_review_required');
    await act(P.support, 4, { type: 'reopen', reason });
    await act(P.founderB, 5, uphold);
    await expect(check(first)).resolves.toBeUndefined();
    await api(sb, P.founderA, 'POST', `/v1/ops/refunds/${first.id}/retry`, { reason });
    await drain(sb);
    const second = await failed();
    expect(second.id).not.toBe(first.id);
    await expect(check(second)).rejects.toThrow('case_failure_review_required');
  });

  it('reopens a failed attempt, preserves its reservation and verifies the successful replacement', async () => {
    const { act, decide, accept, read } = await sale();
    await decide();
    await accept();
    sb.fake.scriptRefunds('fail');
    await act(P.founderA, 3, execute);
    await drain(sb);
    expect(await read()).toMatchObject({ decision: { settlement: 'failed' } });
    expect((await act(P.support, 4, close)).status).toBe(409);
    expect((await act(P.support, 4, { type: 'reopen', reason })).body.status).toBe('under_review');
    expect((await act(P.founderA, 5, uphold)).status).toBe(403);
    expect((await act(P.founderB, 5, uphold)).body.status).toBe('verifying');
    const [{ id }] = await rows('SELECT id FROM refunds');
    expect((await api(sb, P.founderA, 'POST', `/v1/ops/refunds/${id}/retry`, { reason })).status).toBe(201);
    await drain(sb);
    expect((await act(P.support, 6, close)).body.status).toBe('closed');
    expect(await rows('SELECT DISTINCT reservation_id FROM refunds')).toHaveLength(1);
    expect(await rows('SELECT id FROM maker_adjustments')).toHaveLength(1);
    expect(await rows("SELECT id FROM journals WHERE kind='refund_settled'")).toHaveLength(1);
  });
});
