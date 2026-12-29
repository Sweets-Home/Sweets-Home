import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { accountBalance, ACCOUNTS } from '../../../src/modules/ledger/journals';
import { creditBalance, moveCredit } from '../../../src/modules/operations/credit';
import { confirmMissingItem } from '../../../src/modules/operations/remedies';
import { requestRefund } from '../../../src/modules/payments/refunds';
import { reconcileBankBatch } from '../../../src/modules/reconciliation/bank';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, placeConfirmedOrder,
  releaseToMaker, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets: M } = S;
const market = { marketId: M.pilot, currency: 'USD' as const };
const purchase = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

describe('mixed sandbox purchase', () => {
  let sb: Sandbox;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const wallet = () => run(tx => creditBalance(tx, sb.deps, P.buyer1, market));
  const order = async (id: string) => (await getOrderAs(sb, P.buyer1, id)).body;
  const cancel = async (id: string) => api(sb, P.buyer1, 'POST', '/v1/orders/' + id + '/cancel',
    { expectedVersion: (await order(id)).version });
  const complete = async (id: string) => {
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
    expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
  };

  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: '2026-12-07T15:00:00.000Z' }));
    await setupPayment(sb, P.buyer1);
    const source = await placeConfirmedOrder(sb, P.buyer1, { ...purchase, makerPersonId: P.makerA,
      listingVersionId: C.versions.maamoul, quantity: 2, expectedTotalMinor: 3816 });
    await complete(source);
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: source, amountMinor: 2300, reason: 'Synthetic allowance' });
    expect(proposal.status).toBe(201);
    const { requestId, termsHash } = proposal.body;
    const decision = await api(sb, P.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
      { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
    expect((await wallet()).availableMinor).toBe(2300);
  });
  afterEach(async () => { await sb?.app.close(); });

  const reserve = async (amountMinor = 500) => {
    const checkout = await checkoutOne(sb, P.buyer1, purchase);
    expect(checkout.status).toBe(201);
    const orderId = checkout.body.orders[0].sellerOrderId as string;
    const claim = { ...market, orderId, kind: 'reserve' as const, amountMinor, id: randomUUID(), tender: 'mixed' as const };
    await run(tx => moveCredit(tx, sb.deps, P.buyer1, claim));
    return claim;
  };
  const applied = async (earlyWorker = false) => {
    const claim = await reserve();
    const { orderId } = claim;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    if (earlyWorker) await drain(sb);
    expect(sb.fake.chargeCount()).toBe(1);
    const apply = { ...market, orderId, kind: 'apply' as const, id: randomUUID(), reservationId: claim.id };
    const execute = () => run(tx => moveCredit(tx, sb.deps, P.founderA, apply));
    const [first, second] = await Promise.all([execute(), execute()]);
    expect(first).toEqual(second);
    expect(first.cashDueMinor).toBe(1620);
    return orderId;
  };

  /** The buyer asks, the maker prices it and both approve (P03-07). */
  const agreeChange = async (orderId: string, deltaMinor: number, extra: { description?: string } = {}) => {
    const at = '/v1/orders/' + orderId;
    const change = await api(sb, P.buyer1, 'POST', at + '/changes', { expectedVersion: 1, note: 'Synthetic change' });
    const revision = await api(sb, P.makerA, 'POST', at + '/revisions', { expectedVersion: 1, changeId: change.body.changeId, deltaMinor, ...extra });
    expect(revision.status, JSON.stringify(revision.body)).toBe(201);
    for (const person of [P.buyer1, P.makerA]) {
      expect((await api(sb, person, 'POST', at + '/revisions/' + revision.body.revisionId + '/votes',
        { expectedVersion: revision.body.version, decision: 'approve' })).status).toBe(200);
    }
    return at + '/revisions/' + revision.body.revisionId + '/settlement';
  };

  it('resumes after a waiting worker and posts only net card clearing while keeping maker economics', async () => {
    const id = await applied(true);
    await drain(sb);
    expect((await order(id)).status).toBe('confirmed');
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 1620]);
    expect(await wallet()).toMatchObject({ heldMinor: 0, spentMinor: 500, availableMinor: 1800 });
    expect(await accountBalance(sb.deps.pool, 'liability:platform_purchase_credit', P.buyer1)).toBe(0);
    const capture = await rows(`SELECT account, amount_minor, owner_id FROM postings p JOIN journals j ON p.journal_id=j.id
      WHERE j.seller_order_id=$1 AND kind='capture'`, [id]);
    expect(capture).toContainEqual({ account: ACCOUNTS.processorClearing, amount_minor: 1620, owner_id: null });
    expect(capture).toContainEqual({ account: ACCOUNTS.makerPayable, amount_minor: -1680, owner_id: C.makers.a });
    expect(capture.reduce((sum, p) => sum + p.amount_minor, 0)).toBe(0);
    expect((await rows('SELECT amount_minor FROM payables WHERE seller_order_id=$1', [id]))[0].amount_minor).toBe(1680);
    await expect(rows(`INSERT INTO credit_tender_returns (reservation_id,kind,amount_minor,recorded_at)
      SELECT id,'release',amount_minor,now() FROM credit_movements WHERE kind='reserve'`)).rejects.toThrow(/invalid credit return/);
    await expect(rows(`INSERT INTO refund_reservations
      (remedy_key,seller_order_id,payment_attempt_id,amount_minor,currency,reason,created_at)
      SELECT 'synthetic-bad-split',seller_order_id,id,2120,currency,'maker_canceled',now()
      FROM payment_attempts WHERE seller_order_id=$1`, [id])).rejects.toThrow(/invalid mixed refund allocation/);
  });

  it('uses the original full-card consent once after the buyer explicitly releases a waiting hold', async () => {
    const claim = await reserve();
    await releaseToMaker(sb);
    await accept(sb, P.makerA, claim.orderId);
    await drain(sb);
    expect(sb.fake.chargeCount()).toBe(1);
    const release = { ...market, orderId: claim.orderId, id: randomUUID(), kind: 'release' as const, reservationId: claim.id };
    await run(tx => moveCredit(tx, sb.deps, P.buyer1, release));
    await drain(sb);
    expect((await order(claim.orderId)).status).toBe('confirmed');
    expect((await wallet()).availableMinor).toBe(2300);
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 2120]);
  });

  it('recovers a lost charge reply without a second application or card capture', async () => {
    const id = await applied();
    sb.fake.scriptCharges('lost_response');
    await drain(sb);
    expect((await order(id)).paymentStatus).toBe('unknown');
    sb.clock.advance(60_000);
    await drain(sb);
    expect((await order(id)).status).toBe('confirmed');
    expect(sb.fake.chargeCount()).toBe(2);
    expect(await rows('SELECT amount_minor FROM payment_attempts WHERE seller_order_id=$1', [id]))
      .toEqual([{ amount_minor: 1620 }]);
    expect((await wallet()).spentMinor).toBe(500);
    expect(await rows("SELECT id FROM journals WHERE seller_order_id=$1 AND kind='capture'", [id])).toHaveLength(1);
  });

  it('caps maker cancellation at original card, waits for verified retry then restores once', async () => {
    const id = await applied();
    await drain(sb);
    sb.fake.scriptRefunds('fail');
    const payload = { expectedVersion: (await order(id)).version, reason: 'Synthetic outage', disposition: 'waste' };
    expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + id + '/maker-cancel', payload)).status).toBe(200);
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1620]);
    expect((await wallet()).availableMinor).toBe(1800);
    const [first] = await rows("SELECT id FROM refunds WHERE status='failed'");
    const retry = await api(sb, P.founderA, 'POST', '/v1/ops/refunds/' + first.id + '/retry',
      { reason: 'Verified failed send' });
    expect(retry.status).toBe(201);
    await drain(sb);
    const [settled] = await rows("SELECT provider_object_id FROM refunds WHERE status='settled'");
    await deliverEvent(sb, 'refund.updated', settled.provider_object_id);
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1620, 1620]);
    expect(await wallet()).toMatchObject({ spentMinor: 0, availableMinor: 2300 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.customerCredit, P.buyer1)).toBe(-2300);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.refundObligation)).toBe(0);
    const reconcile = await api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs',
      { marketId: M.pilot, localDate: '2026-12-07' });
    expect(reconcile.status).toBe(200);
    expect(reconcile.body).toMatchObject({ matched: 3, openExceptions: [] });
    expect(await rows("SELECT id FROM reconciliation_exceptions WHERE seller_order_id=$1", [id])).toEqual([]);
    const report = await sb.fake.listTransactions({ from: new Date('2026-12-07T00:00Z'), to: new Date('2026-12-08T00:00Z') });
    const lines = report.filter(t => Math.abs(t.amountMinor) === 1620).map(t => ({ orderId: id, kind: t.kind,
      objectId: t.objectId, transactionId: t.transactionId, createdAt: t.createdAt.toISOString() }));
    const batch = await reconcileBankBatch(sb.deps, P.founderA,
      { ...market, batchRef: 'mixed-return', processorBatchMinor: -77, lines,
        bank: { reference: 'mixed-net', amountMinor: -77, currency: 'USD', postedAt: sb.clock.now().toISOString() } });
    expect(batch).toMatchObject({ status: 'matched', internalNetMinor: -77, issues: [] });
    expect(batch.lines.find(l => l.kind === 'refund')).toMatchObject({ internalGrossMinor: -1620, issues: [] });
  });

  it('allocates multiple approvals card first and holds the credit tail until earlier cash settles', async () => {
    const id = await applied();
    await drain(sb);
    await complete(id);
    const propose = (amountMinor: number) => api(sb, P.support, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId: id, amountMinor, reason: 'Synthetic partial remedy' });
    const approve = async (amountMinor: number) => {
      const proposal = await propose(amountMinor);
      expect(proposal.status).toBe(201);
      const { requestId, termsHash } = proposal.body;
      expect((await api(sb, P.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
        { termsHash, decision: 'approve' })).body.status).toBe('approved');
      await drain(sb);
    };
    sb.fake.scriptRefunds('pending', 'succeed');
    await approve(1500);
    await approve(200);
    await approve(420);
    expect((await propose(1)).status).toBe(422);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1500, 120]);
    expect((await wallet()).spentMinor).toBe(500);
    expect(await rows('SELECT amount_minor, credit_minor FROM refund_reservations ORDER BY credit_minor')).toEqual([
      { amount_minor: 1500, credit_minor: 0 }, { amount_minor: 200, credit_minor: 80 }, { amount_minor: 420, credit_minor: 420 },
    ]);
    const [pending] = await rows("SELECT provider_object_id FROM refunds WHERE status='processing'");
    sb.fake.settleRefund(pending.provider_object_id, 'succeeded');
    await deliverEvent(sb, 'refund.updated', pending.provider_object_id);
    await drain(sb);
    expect(await wallet()).toMatchObject({ issuedMinor: 2300, spentMinor: 0, availableMinor: 2300 });
    expect(await rows('SELECT id FROM refund_reservations WHERE settled_at IS NULL')).toEqual([]);
    expect(await rows("SELECT provider_object_id,status FROM refunds WHERE provider='credit'"))
      .toEqual([{ provider_object_id: null, status: 'settled' }]);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.refundObligation)).toBe(0);
    expect(sb.fake.calls.createRefund).toHaveLength(2);
  });

  it('returns an agreed reduction card first and then credit, and counts it when the maker cancels', async () => {
    const id = await applied();
    await drain(sb);
    const settlement = await agreeChange(id, -1700);
    await drain(sb);
    expect((await api(sb, P.buyer1, 'GET', settlement)).body).toMatchObject({ state: 'succeeded', deltaMinor: -1700 });
    expect(await rows('SELECT amount_minor, credit_minor, reason FROM refund_reservations'))
      .toEqual([{ amount_minor: 1700, credit_minor: 80, reason: 'order_change_reduction' }]);
    expect(await wallet()).toMatchObject({ availableMinor: 1880, spentMinor: 420 });
    expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + id + '/maker-cancel',
      { expectedVersion: (await order(id)).version, reason: 'Synthetic outage', disposition: 'waste' })).status).toBe(200);
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1620]);
    expect(await wallet()).toMatchObject({ availableMinor: 2300, spentMinor: 0 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.refundObligation)).toBe(0);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.revisionUnapplied)).toBe(0);
  });

  it.each([0, 100])('returns the whole card part and the whole credit after a refund for less food was dropped (%i asked for before)', async (before) => {
    const id = await applied();
    await drain(sb);
    sb.fake.scriptRefunds('pending');
    await agreeChange(id, -1700, { description: 'A smaller tray' });
    await drain(sb);
    const [capture] = await rows("SELECT id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'", [id]);
    const refund = (key: string, amountMinor: number) => run(tx => requestRefund(tx, { remedyKey: 'synthetic:' + key, sellerOrderId: id, attemptId: capture.id,
      amountMinor, currency: 'USD', reason: 'manual_refund', now: sb.clock.now() }));
    if (before) await refund('before', before); // card first, and the refused refund still counts: this is store credit
    expect(await wallet()).toMatchObject({ spentMinor: 500 });
    await complete(id);
    const [sent] = await rows("SELECT provider_object_id FROM refunds WHERE provider='fake'");
    sb.fake.settleRefund(sent.provider_object_id, 'failed');
    await deliverEvent(sb, 'refund.updated', sent.provider_object_id);
    await drain(sb);
    expect(await wallet()).toMatchObject({ spentMinor: 500 - before });
    await refund('rest', 2120 - before);
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1620, 1620]);
    expect(await wallet()).toMatchObject({ spentMinor: 0, availableMinor: 2300 });
    await expect(refund('more', 1)).rejects.toMatchObject({ code: 'refund_exceeds_capture' });
    expect(await rows('SELECT reason FROM refund_reservations WHERE settled_at IS NULL')).toEqual([{ reason: 'order_change_reduction' }]);
  });

  it('takes an agreed increase from the card alone and leaves the applied credit as it was', async () => {
    const id = await applied();
    await drain(sb);
    const settlement = await agreeChange(id, 300);
    await drain(sb);
    expect((await api(sb, P.buyer1, 'GET', settlement)).body).toMatchObject({ state: 'succeeded', deltaMinor: 300 });
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 1620, 300]);
    expect(await wallet()).toMatchObject({ availableMinor: 1800, spentMinor: 500 });
    await complete(id); // the change is the agreement (P03-08), so the extra payment is part of the price
    await drain(sb);
    expect(await rows('SELECT state FROM order_revisions')).toEqual([{ state: 'activated' }]);
    expect(sb.fake.calls.createRefund).toEqual([]);
    expect(await wallet()).toMatchObject({ availableMinor: 1800, spentMinor: 500 });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.revisionUnapplied)).toBe(0);
  });

  it('unwinds before dispatch and cannot also be refunded by Finance', async () => {
    const id = await applied();
    expect((await cancel(id)).status).toBe(200);
    expect((await cancel(id)).status).toBe(200);
    await drain(sb);
    const [claim] = await rows("SELECT id FROM credit_movements WHERE kind='reserve'");
    await expect(run(tx => moveCredit(tx, sb.deps, P.founderA, { ...market, orderId: id, id: randomUUID(),
      kind: 'refund', reservationId: claim.id }))).rejects.toThrow();
    expect(await wallet()).toMatchObject({ availableMinor: 2300, spentMinor: 0 });
    expect(sb.fake.chargeCount()).toBe(1);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    expect(await accountBalance(sb.deps.pool, 'liability:platform_purchase_credit', P.buyer1)).toBe(0);
  });

  it('rejects changed opt-in or account and releases the unapplied hold on customer cancellation', async () => {
    await expect(reserve(2120)).rejects.toThrow(/credit_not_reservable/);
    const [o] = await rows("SELECT id FROM seller_orders WHERE status='held'");
    const cmd = { ...market, orderId: o.id, id: randomUUID(), kind: 'reserve' as const, tender: 'mixed' as const, amountMinor: 800 };
    await run(tx => moveCredit(tx, sb.deps, P.buyer1, cmd));
    await expect(run(tx => moveCredit(tx, sb.deps, P.buyer1, { ...cmd, tender: undefined }))).rejects.toThrow(/credit_event_conflict/);
    await releaseToMaker(sb);
    await accept(sb, P.makerA, o.id);
    const otherProvider = Object.create(sb.fake, { account: { value: 'other-test-account' } });
    await expect(run(tx => moveCredit(tx, { ...sb.deps, payments: otherProvider }, P.founderA,
      { ...market, orderId: o.id, id: randomUUID(), kind: 'apply', reservationId: cmd.id }))).rejects.toThrow();
    expect((await cancel(o.id)).status).toBe(200);
    await drain(sb);
    expect(await wallet()).toMatchObject({ heldMinor: 0, availableMinor: 2300 });
    expect(sb.fake.chargeCount()).toBe(1);
  });

  it('binds retry to the same contribution and returns only late cash after abandonment', async () => {
    const id = await applied();
    sb.fake.scriptCharges('fail', 'requires_action');
    await drain(sb);
    expect((await api(sb, P.buyer1, 'POST', '/v1/orders/' + id + '/payment-retry', {})).status).toBe(202);
    await drain(sb);
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 1620, 1620]);
    expect((await api(sb, P.buyer1, 'GET', '/v1/orders/' + id + '/payment-action')).status).toBe(200);
    expect((await wallet()).spentMinor).toBe(500);
    sb.clock.advance(301000);
    await drain(sb);
    expect((await order(id)).status).toBe('canceled');
    expect((await wallet()).availableMinor).toBe(2300);
    const [last] = await rows('SELECT provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND attempt_no=2', [id]);
    sb.fake.settleCharge(last.provider_object_id, 'succeeded');
    await deliverEvent(sb, 'charge.updated', last.provider_object_id);
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1620]);
    expect((await wallet()).availableMinor).toBe(2300);
    expect(await rows('SELECT id FROM payables WHERE seller_order_id=$1', [id])).toEqual([]);
  });

  it('uses a fresh total after waiting on the locked sale and rejects a second allocation', async () => {
    const id = await applied();
    await drain(sb);
    await complete(id);
    const [capture] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id=$1', [id]);
    const request = { sellerOrderId: id, attemptId: capture.id, amountMinor: 1700, currency: 'USD', reason: 'manual_refund',
      remedyKey: 'manual-refund:' + randomUUID(), now: sb.clock.now() };
    const holder = await sb.deps.pool.connect();
    try {
      await holder.query('BEGIN');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      const receipt = await requestRefund(holder, request);
      const competing = expect(run(tx => requestRefund(tx, { ...request, amountMinor: 421,
        remedyKey: 'manual-refund:' + randomUUID() }))).rejects.toThrow(/refund_exceeds_capture/);
      await vi.waitFor(async () => {
        expect(await rows('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).not.toHaveLength(0);
      });
      await holder.query('COMMIT');
      await competing;
      expect(await run(tx => requestRefund(tx, request))).toEqual({ ...receipt, created: false });
      await expect(run(tx => requestRefund(tx, { ...request, amountMinor: 1701 }))).rejects.toThrow(/refund_remedy_conflict/);
    } finally { await holder.query('ROLLBACK'); holder.release(); }
    expect(await rows('SELECT amount_minor, credit_minor FROM refund_reservations')).toEqual([{ amount_minor: 1700, credit_minor: 80 }]);
  });

  it('keeps a full missing line as one owed remedy and one card-first allocation', async () => {
    const id = await applied();
    await drain(sb);
    await complete(id);
    const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [id]);
    const claim = () => run(tx => confirmMissingItem(tx, P.makerA, () => sb.clock.now(), { orderId: id, lineId: line.id }, sb.deps.config));
    const first = await claim();
    expect(first.amountMinor).toBe(2120);
    expect(await claim()).toEqual({ ...first, alreadyConfirmed: true });
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1620]);
    expect(await wallet()).toMatchObject({ availableMinor: 2300, spentMinor: 0 });
    expect(await rows('SELECT amount_minor FROM owed_remedies')).toEqual([{ amount_minor: 2120 }]);
    expect((await order(id)).payment.refunds).toEqual([expect.objectContaining({
      status: 'settled', amountMinor: 2120, cardMinor: 1620, creditMinor: 500,
    })]);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.refundObligation)).toBe(0);
  });
});
