import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { ACCOUNTS, accountBalance } from '../src/modules/ledger/journals';
import { accept, api, checkout, drain, getOrderAs, releaseToMaker, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;

describe('owed and discretionary remedies', () => {
  let sb: Sandbox;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const balance = (account: string, owner?: string) => accountBalance(sb.deps.pool, account, owner, 'USD');
  const missing = (orderId: string, lineId: string, actor: string = P.makerA, key?: string) =>
    api(sb, actor, 'POST', `/v1/orders/${orderId}/missing-items`, { lineId }, { idempotencyKey: key });

  async function completed() {
    const checkoutResult = await checkout(sb, P.buyer1, { sellers: [{ makerId: C.makers.a, expectedTotalMinor: 4028, lines: [
      { listingVersionId: C.versions.brownies, quantity: 1 }, { listingVersionId: C.versions.maamoul, quantity: 1 },
    ] }] });
    expect(checkoutResult.status).toBe(201);
    const id = checkoutResult.body.orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, id)).status).toBe(202);
    await drain(sb);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code })).status).toBe(200);
    const view = await getOrderAs(sb, P.buyer1, id);
    const lineId = view.body.items.find((line: { title: string }) => line.title === 'Brownie tray').lineId as string;
    const otherLineId = view.body.items.find((line: { lineId: string }) => line.lineId !== lineId).lineId as string;
    return { id, lineId, otherLineId };
  }

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
  });
  afterEach(async () => { await sb?.app.close(); });

  it('returns one line and fee share with one reversal and one owed refund across concurrent keys', async () => {
    const { id, lineId } = await completed();
    expect((await missing(id, lineId, P.support)).status).toBe(404);
    const outcomes = await Promise.all([missing(id, lineId), missing(id, lineId)]);
    expect(outcomes.map((reply) => reply.status)).toEqual([200, 200]);
    expect(outcomes.map((reply) => reply.body.alreadyConfirmed).sort()).toEqual([false, true]);
    expect(outcomes[0].body.amountMinor).toBe(2120);
    expect(outcomes[0].body.refundId).toBe(outcomes[1].body.refundId);
    await drain(sb);
    expect(await rows(`SELECT rr.amount_minor, rr.reason, r.status FROM refund_reservations rr JOIN refunds r ON r.reservation_id = rr.id WHERE rr.seller_order_id = $1`, [id]))
      .toEqual([{ amount_minor: 2120, reason: 'missing_item', status: 'settled' }]);
    expect(await balance(ACCOUNTS.commissionRevenue)).toBe(-288);
    expect(await balance(ACCOUNTS.serviceFeeRevenue)).toBe(-108);
    expect(await rows('SELECT amount_minor, reason FROM maker_adjustments WHERE seller_order_id = $1', [id]))
      .toEqual([{ amount_minor: -1680, reason: 'missing_item' }]);
  });

  it('uses the allocator cash remaining after the concurrent manual-refund worker reserves it', async () => {
    const { id, lineId } = await completed();
    const proposal = await api(sb, P.founderB, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId: id, amountMinor: 3000, reason: 'Damaged packaging' });
    expect(proposal.status).toBe(201);
    const decision = await api(sb, P.founderB, 'POST', `/v1/ops/approvals/${proposal.body.requestId}/decisions`,
      { termsHash: proposal.body.termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    expect(await rows('SELECT id FROM refund_reservations')).toEqual([]);
    expect(await missing(id, lineId)).toMatchObject({ status: 409, body: { error: { code: 'exceeds_refundable', refundableMinor: 1028 } } });

    async function waitingOn(holder: number, sql: string) {
      for (let i = 0; i < 500; i++) {
        const [match] = await rows('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE $2',
          [holder, `%${sql}%`]);
        if (match) return match.pid as number;
        await sleep(10);
      }
      throw new Error(`Expected a database session blocked at ${sql}`);
    }

    const holder = await sb.deps.pool.connect();
    let worker: ReturnType<typeof drain> | undefined;
    let pending: ReturnType<typeof missing> | undefined;
    try {
      await rows(`CREATE FUNCTION test_f7_hold_manual_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(431807, 54); RETURN NEW; END $$`);
      await rows(`CREATE TRIGGER test_f7_hold_manual_reservation BEFORE INSERT ON refund_reservations
        FOR EACH ROW WHEN (NEW.reason = 'manual_refund') EXECUTE FUNCTION test_f7_hold_manual_reservation()`);
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(431807, 54)');
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      worker = drain(sb);
      const workerPid = await waitingOn(pid, 'INSERT INTO refund_reservations');
      pending = missing(id, lineId);
      await waitingOn(workerPid, 'FROM seller_orders WHERE id = $1 FOR UPDATE');
      await holder.query('COMMIT');
      expect(await pending).toMatchObject({ status: 409, body: { error: { code: 'exceeds_refundable', refundableMinor: 1028 } } });
      await worker;
      expect(await rows('SELECT amount_minor FROM refund_reservations')).toEqual([{ amount_minor: 3000 }]);
      expect(await rows('SELECT id FROM owed_remedies')).toEqual([]);
      expect(await rows('SELECT id FROM maker_adjustments')).toEqual([]);
      expect(await rows("SELECT id FROM journals WHERE kind = 'missing_item_refund'")).toEqual([]);
    } finally {
      try { await holder.query('ROLLBACK'); } finally { holder.release(); }
      await Promise.allSettled([worker, pending]);
      try { await rows('DROP TRIGGER IF EXISTS test_f7_hold_manual_reservation ON refund_reservations'); }
      finally { await rows('DROP FUNCTION IF EXISTS test_f7_hold_manual_reservation()'); }
    }
  });

  it('checks remaining cash again at final approval after an owed refund creates a new revision', async () => {
    const { id, lineId, otherLineId } = await completed();
    const proposal = await api(sb, P.founderB, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId: id, amountMinor: 3000, reason: 'Whole order damage' });
    expect(proposal.status).toBe(201);
    expect((await missing(id, lineId)).status).toBe(200);
    const decide = (termsHash: string) => api(sb, P.founderB, 'POST', `/v1/ops/approvals/${proposal.body.requestId}/decisions`,
      { termsHash, decision: 'approve' });
    const old = await decide(proposal.body.termsHash);
    expect(old).toMatchObject({ status: 409, body: { error: { code: 'terms_changed', aggregateMinor: 5120 } } });
    expect(await decide(old.body.error.termsHash)).toMatchObject({ status: 409,
      body: { error: { code: 'exceeds_refundable', refundableMinor: 1908 } } });
    expect(await rows('SELECT status FROM approval_requests WHERE id = $1', [proposal.body.requestId])).toEqual([{ status: 'pending' }]);
    expect(await rows('SELECT id FROM approval_decisions')).toEqual([]);
    expect(await rows("SELECT id FROM jobs WHERE kind = 'approval.execute'")).toEqual([]);
    expect((await missing(id, otherLineId)).status).toBe(200);
    await drain(sb);
    expect(await rows('SELECT amount_minor, reason FROM refund_reservations ORDER BY amount_minor'))
      .toEqual([{ amount_minor: 1908, reason: 'missing_item' }, { amount_minor: 2120, reason: 'missing_item' }]);
    expect(await rows("SELECT id FROM journals WHERE kind = 'platform_funded_remedy'")).toEqual([]);
  });

  it('adds the owed refund to goodwill authority and books a credit without a second cash refund', async () => {
    const { id, lineId } = await completed();
    expect((await missing(id, lineId)).status).toBe(200);
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: id, amountMinor: 500, reason: 'Goodwill for the missing tray' });
    expect(proposal.body).toMatchObject({ aggregateMinor: 2620, requiredSlots: [['LEAD', 'OWN']] });
    const decide = (who: string) => api(sb, who, 'POST', `/v1/ops/approvals/${proposal.body.requestId}/decisions`,
      { termsHash: proposal.body.termsHash, decision: 'approve' });
    expect((await decide(P.support)).body.error.code).toBe('no_eligible_approval_slot');
    expect((await decide(P.founderB)).body.status).toBe('approved');
    expect(await rows('SELECT id FROM customer_credits')).toEqual([]);
    await drain(sb);
    expect(await balance(ACCOUNTS.customerCredit, P.buyer1)).toBe(-500);
    expect(await balance(ACCOUNTS.platformRemedyExpense)).toBe(500);
    expect(await rows('SELECT amount_minor FROM refund_reservations')).toEqual([{ amount_minor: 2120 }]);
  });
});
