import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { addStock } from '../../../src/modules/inventory/stock';
import { accountBalance, ACCOUNTS } from '../../../src/modules/ledger/journals';
import { existingRemedy } from '../../../src/modules/operations/cases/decisions';
import { assertCaseRefundDispatch } from '../../../src/modules/operations/cases/execution';
import { caseById } from '../../../src/modules/operations/cases/records';
import { creditBalance, moveCredit } from '../../../src/modules/operations/credit';
import { accept, api, checkoutOne, deliverEvent, drain, placeConfirmedOrder,
  releaseToMaker, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets: M } = S;
const market = { marketId: M.pilot, currency: 'USD' as const };
const purchase = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

describe('owed missing items paid partly with purchase credit', () => {
  let sb: Sandbox;
  const run = <T>(fn: (tx: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const wallet = () => run(tx => creditBalance(tx, sb.deps, P.buyer1, market));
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

  const open = async (quantity = 1, credit = 500) => {
    if (quantity > 1) await run(tx => addStock(tx, { personId: P.makerA, grants: [] }, {
      listingId: C.listings.brownies, quantity, reason: 'Synthetic missing units', now: sb.clock.now(),
    }));
    const checkout = await checkoutOne(sb, P.buyer1, { ...purchase, quantity, expectedTotalMinor: quantity * 2120 });
    expect(checkout.status).toBe(201);
    const orderId = checkout.body.orders[0].sellerOrderId as string;
    const claim = { ...market, orderId, kind: 'reserve' as const, amountMinor: credit, id: randomUUID(), tender: 'mixed' as const };
    await run(tx => moveCredit(tx, sb.deps, P.buyer1, claim));
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await run(tx => moveCredit(tx, sb.deps, P.founderA, {
      ...market, orderId, kind: 'apply', id: randomUUID(), reservationId: claim.id,
    }));
    await drain(sb);
    await complete(orderId);
    const [{ id: lineId }] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [orderId]);
    const opened = await api(sb, P.buyer1, 'POST', '/v1/orders/' + orderId + '/cases', {
      issue: 'missing_item', lineIds: [lineId], statement: 'Missing items',
    });
    expect(opened.status).toBe(201);
    const caseId = opened.body.caseId as string;
    const path = '/v1/cases/' + caseId;
    const request = async () => {
      const receipt = await api(sb, P.makerA, 'POST', '/v1/orders/' + orderId + '/missing-items',
        quantity === 1 ? { lineId } : { lineId, eventId: randomUUID(), quantity: 1 });
      expect(receipt.status).toBe(200);
      return receipt.body.owedRemedyId as string;
    };
    const act = (actor: string, body: object) => api(sb, actor, 'POST', path + '/actions', body);
    const link = (owedRemedyId: string) => act(P.support, {
      type: 'decide', expectedVersion: 1, outcome: 'owed', owedRemedyId, reason: 'Confirmed missing unit',
    });
    const read = () => api(sb, P.buyer1, 'GET', path);
    const close = () => act(P.support, { type: 'close', expectedVersion: 2, reason: 'Return verified' });
    const verifyClosure = async (owedRemedyId: string) => {
      expect(await wallet()).toMatchObject({ spentMinor: 0, availableMinor: 2300 });
      expect(await accountBalance(sb.deps.pool, ACCOUNTS.refundObligation)).toBe(0);
      const decision = { owedRemedyId, amountMinor: 2120, settlement: 'settled' };
      expect(await read()).toMatchObject({ status: 200, body: { decision } });
      expect(await close()).toMatchObject({ status: 200, body: { status: 'closed' } });
      expect(await read()).toMatchObject({ status: 200, body: { status: 'closed', decision } });
    };
    return { caseId, request, act, link, read, close, verifyClosure };
  };

  it.each(['before', 'after'])('links a split refund %s settlement and closes on both journals', async when => {
    const { request, link, read, close, verifyClosure } = await open();
    const id = await request();
    if (when === 'after') await drain(sb);
    expect((await link(id)).status).toBe(200);
    if (when === 'before') {
      expect((await read()).body.decision.settlement).toBe('due');
      expect((await close()).status).toBe(409);
    }
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(c => c.amountMinor)).toEqual([1620]);
    await verifyClosure(id);
  });

  it('accepts the second unit returned solely in credit without a processor object', async () => {
    const { request, link, verifyClosure } = await open(2, 2120);
    await request();
    await drain(sb);
    const id = await request();
    await drain(sb);
    expect(sb.fake.calls.createRefund.map(c => c.amountMinor)).toEqual([2120]);
    expect(await rows("SELECT status,provider_object_id FROM refunds WHERE provider='credit'"))
      .toEqual([{ status: 'settled', provider_object_id: null }]);
    expect((await link(id)).status).toBe(200);
    await verifyClosure(id);
  });

  it.each([500, 2120])('waits for earlier cash before closing the second unit with %i credit', async credit => {
    const { request, link, read, close, verifyClosure } = await open(2, credit);
    sb.fake.scriptRefunds('pending', 'succeed');
    await request();
    await drain(sb);
    const id = await request();
    await drain(sb);
    expect((await link(id)).status).toBe(200);
    expect((await read()).body.decision.settlement).toBe(credit === 2120 ? 'due' : 'processing');
    expect(await rows('SELECT id FROM credit_tender_returns')).toEqual([]);
    expect((await close()).status).toBe(409);
    sb.clock.advance(1000);
    const [pending] = await rows("SELECT provider_object_id FROM refunds WHERE status='processing'");
    sb.fake.settleRefund(pending.provider_object_id, 'succeeded');
    await deliverEvent(sb, 'refund.updated', pending.provider_object_id);
    await drain(sb);
    await verifyClosure(id);
  });

  it('keeps discretionary execution of a mixed sale off even with the test guard', async () => {
    Object.assign(sb.deps, { caseRefundGuard: assertCaseRefundDispatch });
    const { act } = await open();
    const decision = await act(P.founderB, {
      type: 'decide', expectedVersion: 1, outcome: 'maker_debit', amountMinor: 2120,
      reason: 'Packing error', corroboration: { kind: 'record', reference: 'packing' },
    });
    expect(decision.status).toBe(200);
    expect((await act(P.makerA, { type: 'accept', expectedVersion: 2 })).status).toBe(200);
    const execution = await act(P.founderA, { type: 'execute', expectedVersion: 3, reason: 'Checked evidence' });
    expect(execution.status).toBe(409);
    expect(await rows('SELECT id FROM refund_reservations')).toEqual([]);
  });

  it.each([500, 2120])('rejects incomplete or unrelated proof for a return of %i credit', async credit => {
    const { caseId, request } = await open(credit === 2120 ? 2 : 1, credit);
    if (credit === 2120) await request();
    await drain(sb);
    const id = await request();
    await drain(sb);
    const verify = (shadow?: string) => run(async tx => {
      // Only this transaction sees these copies. Keep all real evidence append-only.
      if (shadow) await tx.query(shadow);
      return existingRemedy(tx, await caseById(tx, caseId), id);
    });
    await expect(verify()).resolves.toMatchObject({ amountMinor: 2120, settlement: 'settled' });
    const missing = (table: string, predicate: string) =>
      'CREATE TEMP TABLE ' + table + ' ON COMMIT DROP AS SELECT * FROM ' + table + ' WHERE ' + predicate;
    const changed = (table: string, update: string) => missing(table, 'true') + '; UPDATE ' + table + ' SET ' + update;
    const defects = [
      missing('mixed_order_credit', 'false'),
      missing('credit_tender_returns', 'false'),
      changed('credit_tender_returns', 'amount_minor=amount_minor-1'),
      changed('credit_tender_returns', 'reservation_id=gen_random_uuid()'),
      changed('credit_tender_returns', 'journal_id=gen_random_uuid()'),
      missing('journals', "kind<>'credit_tender_return'"),
      changed('journals', "economic_event_key='other' WHERE kind='credit_tender_return'"),
      changed('postings', "owner_id=gen_random_uuid() WHERE account='liability:customer_credit'"),
      changed('postings', "amount_minor=amount_minor+1 WHERE account='liability:refund_obligation' AND amount_minor=" + credit),
      changed('refunds', "provider_account='another'"),
      ...(credit === 2120 ? [
        changed('refunds', "provider_object_id='unexpected' WHERE provider='credit'"),
        changed('refunds', "operation_key='unrelated' WHERE provider='credit'"),
      ] : [
        missing('journals', "kind<>'refund_settled'"),
        changed('journals', "provider_ref='unrelated' WHERE kind='refund_settled'"),
        changed('postings', "amount_minor=-2120 WHERE account='asset:processor_clearing'"),
        changed('refunds', 'dispatched_at=NULL'),
      ]),
    ];
    for (const defect of defects) {
      await expect(verify(defect), defect).rejects.toMatchObject({ code: 'case_remedy_unverified' });
    }
  });
});
