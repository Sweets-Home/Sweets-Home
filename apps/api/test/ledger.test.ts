import { Statement } from '@sah/contracts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../src/db/pool';
import { ACCOUNTS, accountBalance, postJournal, type PostingInput } from '../src/modules/ledger/journals';
import {
  postCaptureJournal, postProcessingFee, postRefundSettlement, postReturnableCaptureJournal,
} from '../src/modules/ledger/postings';
import { createPendingPayable, markPayableEarned, reversePayable } from '../src/modules/ledger/payables';
import { getOrder, type OrderRow } from '../src/modules/orders/repo';
import { api, checkoutOne, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const { people: P } = SANDBOX_IDS;
const { makers: M, versions: V } = CATALOG_IDS;
const start = new Date('2026-12-07T15:00:00.000Z');
const pair = (amountMinor: number) => [{ account: 'test:debit', amountMinor }, { account: 'test:credit', amountMinor: -amountMinor }];
const entry = (economicEventKey: string, postings: PostingInput[] = pair(5)) => ({
  economicEventKey, kind: 'test', sellerOrderId: null, currency: 'USD', postings, now: start,
});

describe('ledger input', () => {
  const noDatabase = {
    async query() { throw new Error('unexpected database access'); },
  } as unknown as Tx;

  it('rejects unsafe or fractional minor units before using a transaction', async () => {
    for (const amount of [0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(postJournal(noDatabase, entry('invalid', pair(amount)))).rejects.toThrow(/safe integer minor units/i);
    }
  });

  it('does not round an unbalanced journal to zero at the safe-integer boundary', async () => {
    const max = Number.MAX_SAFE_INTEGER;
    await expect(postJournal(noDatabase, entry('rounding', [max, 2, -max, -1].map((amountMinor) => ({
      account: 'test:rounding', amountMinor,
    }))))).rejects.toThrow(/balance/i);
  });
});

describe('ledger with owned PostgreSQL', () => {
  let sb: Sandbox;
  let order: OrderRow;
  const transact = <T>(work: (tx: Tx) => Promise<T>) => withTx(sb.deps.pool, work);
  const post = (input: Parameters<typeof postJournal>[1]) => transact((tx) => postJournal(tx, input));
  const balance = (account: string, ownerId?: string, currency?: string) => accountBalance(sb.deps.pool, account, ownerId, currency);

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
    const res = await checkoutOne(sb, P.buyer1, { makerId: M.a, listingVersionId: V.brownies, expectedTotalMinor: 2120 });
    expect(res.status).toBe(201);
    order = await getOrder(sb.deps.pool, res.body.orders[0].sellerOrderId);
  });

  afterEach(async () => {
    await sb?.app.close();
  });

  it('posts the $21.20 capture, $16.80 maker share, $3.20 commission, $1.20 fee and 91-cent processor cost', async () => {
    const attemptId = randomUUID();
    await transact((tx) => postCaptureJournal(tx, { order, attemptId, now: start, providerRef: 'pi_fake_capture' }));
    expect(await balance(ACCOUNTS.processorClearing)).toBe(2120);
    expect(await balance(ACCOUNTS.makerPayable, M.a)).toBe(-1680);
    expect(await balance(ACCOUNTS.commissionRevenue)).toBe(-320);
    expect(await balance(ACCOUNTS.serviceFeeRevenue)).toBe(-120);
    await transact((tx) => postProcessingFee(tx, { order, attemptId, feeMinor: 91, now: start }));
    expect(await balance(ACCOUNTS.processingExpense)).toBe(91);
    expect(await balance(ACCOUNTS.processorClearing)).toBe(2029);
    expect(sb.fake.chargeCount()).toBe(0);
  });

  it('records a returnable capture and its refund without recognizing revenue, fee or a maker payable', async () => {
    const attemptId = randomUUID();
    await transact((tx) => postReturnableCaptureJournal(tx, { order, attemptId, amountMinor: 1900, providerRef: 'pi_fake_late', now: start }));
    expect(await balance(ACCOUNTS.processorClearing)).toBe(1900);
    expect(await balance(ACCOUNTS.refundObligation)).toBe(-1900);
    expect(await balance(ACCOUNTS.makerPayable, M.a)).toBe(0);
    expect(await balance(ACCOUNTS.commissionRevenue)).toBe(0);
    expect(await balance(ACCOUNTS.serviceFeeRevenue)).toBe(0);
    await expect(transact((tx) => postCaptureJournal(tx, { order, attemptId, providerRef: 'pi_fake_late', now: start })))
      .rejects.toThrow(/event.*conflict/i);
    const refund = { refundId: randomUUID(), sellerOrderId: order.id, currency: order.currency, amountMinor: 1900, providerRef: 're_fake_late', now: start };
    const first = await transact((tx) => postRefundSettlement(tx, refund));
    expect(await transact((tx) => postRefundSettlement(tx, refund))).toEqual({ journalId: first.journalId, created: false });
    expect(await balance(ACCOUNTS.processorClearing)).toBe(0);
    expect(await balance(ACCOUNTS.refundObligation)).toBe(0);
  });

  it('serializes concurrent economic-event replays, allowing reorder and rejecting any changed payload', async () => {
    const input = { ...entry('once'), sellerOrderId: order.id, memo: 'fixture memo', providerRef: 'pi_fake_once' };
    const [first, second] = await Promise.all([
      post(input), post({ ...input, postings: [...input.postings].reverse(), now: new Date(start.getTime() + 1000) }),
    ]);
    expect(first.journalId).toBe(second.journalId);
    expect([first.created, second.created].sort()).toEqual([false, true]);
    for (const change of [
      { postings: pair(6) }, { currency: 'GBP' }, { kind: 'different' },
      { sellerOrderId: null }, { providerRef: 'pi_fake_changed' }, { memo: undefined },
    ]) {
      await expect(post({ ...input, ...change })).rejects.toThrow('ledger_event_conflict');
    }
    const competing = await Promise.allSettled([post(entry('different-race')), post(entry('different-race', pair(8)))]);
    expect(competing.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(competing.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await sb.deps.pool.query('SELECT count(*) AS n FROM postings')).rows[0].n).toBe(4);
  });

  it('enforces deferred balance, journal currency, and a complete sealed posting set against raw SQL', async () => {
    const header = async (tx: Tx, key: string) => (await tx.query<{ id: string }>(
      "INSERT INTO journals (economic_event_key, kind, currency, posted_at, posting_count) VALUES ($1, 'test', 'USD', $2, 2) RETURNING id", [key, start],
    )).rows[0].id;
    const insert = (tx: Tx, id: string, first: number, second: number, currency = 'USD') => tx.query(
      "INSERT INTO postings (journal_id, account, amount_minor, currency) VALUES ($1, 'test:debit', $2, 'USD'), ($1, 'test:credit', $3, $4)",
      [id, first, second, currency],
    );
    await expect(transact(async (tx) => { await insert(tx, await header(tx, 'unbalanced'), 5, -4); })).rejects.toThrow(/unbalanced/i);
    await expect(transact(async (tx) => { await insert(tx, await header(tx, 'bad-currency'), 5, -5, 'GBP'); })).rejects.toThrow(/currency/i);
    await expect(transact((tx) => header(tx, 'no-postings'))).rejects.toThrow(/posting count/i);
    const journalId = await transact(async (tx) => {
      const id = await header(tx, 'balanced');
      await insert(tx, id, 5, -5);
      return id;
    });
    await expect(transact((tx) => insert(tx, journalId, 3, -3))).rejects.toThrow(/posting count/i);
    expect((await sb.deps.pool.query('SELECT count(*) AS n FROM postings')).rows[0].n).toBe(2);
  });

  it('rejects updates and deletes to journal or posting history', async () => {
    await post(entry('append-only'));
    for (const sql of ["UPDATE journals SET memo = 'changed'", 'DELETE FROM journals',
      'UPDATE postings SET amount_minor = 2', 'DELETE FROM postings']) {
      await expect(sb.deps.pool.query(sql)).rejects.toThrow(/append-only/i);
    }
  });

  it('keeps USD and GBP apart and refuses unsafe aggregate amounts', async () => {
    const max = Number.MAX_SAFE_INTEGER;
    await post(entry('usd', pair(max)));
    await post({ ...entry('gbp', pair(25)), currency: 'GBP' });
    expect(await balance('test:debit', undefined, 'USD')).toBe(max);
    expect(await balance('test:debit', undefined, 'GBP')).toBe(25);
    await expect(balance('test:debit')).rejects.toThrow(/currency/i);
    await post(entry('usd-overflow', pair(2)));
    await expect(balance('test:debit', undefined, 'USD')).rejects.toThrow(/safe integer/i);
  });

  it('rejects an order journal in the wrong currency or with another maker as payee, and a spoofed payable', async () => {
    await expect(post({ ...entry('wrong-currency'), sellerOrderId: order.id, currency: 'GBP' })).rejects.toThrow(/currency/i);
    await expect(post({ ...entry('wrong-payee'), sellerOrderId: order.id, postings: [
      { account: ACCOUNTS.processorClearing, amountMinor: 5 },
      { account: ACCOUNTS.makerPayable, ownerId: M.b, amountMinor: -5 },
    ] })).rejects.toThrow(/maker|payee/i);
    await expect(transact((tx) => createPendingPayable(tx, { order: { ...order, makerId: M.b }, now: start })))
      .rejects.toThrow(/order/i);
    await expect(transact((tx) => createPendingPayable(tx, { order: { ...order, makerPayableMinor: 1 }, now: start })))
      .rejects.toThrow(/order/i);
  });

  it('links orderless maker adjustments only to their own journal posting', async () => {
    const adjustment = (tx: Tx, key: string, makerId: string, journalId: string | null, amountMinor: number, orderId: string | null = null) =>
      tx.query(`INSERT INTO maker_adjustments (adjustment_key, maker_id, seller_order_id, currency, amount_minor, reason, journal_id, created_at)
        VALUES ($1, $2, $3, 'USD', $4, 'fixture adjustment', $5, $6)`, [key, makerId, orderId, amountMinor, journalId, start]);
    const statement = async (personId: string) => {
      const res = await api(sb, personId, 'GET', '/v1/maker/statement');
      expect(res.status).toBe(200);
      return Statement.parse(res.body);
    };

    const { journalId } = await transact(async (tx) => {
      const journal = await postJournal(tx, entry('orderless-maker-a', [
        { account: ACCOUNTS.processorClearing, amountMinor: 80 },
        { account: ACCOUNTS.makerPayable, ownerId: M.a, amountMinor: -80 },
        { account: 'test:other-owner', ownerId: M.b, amountMinor: 1 },
        { account: 'test:offset', amountMinor: -1 },
      ]));
      await adjustment(tx, 'orderless-adjustment-a', M.a, journal.journalId, 80);
      return journal;
    });
    const beforeB = await statement(P.makerB);
    expect(beforeB).toMatchObject({ adjustments: [], totals: { adjustmentsMinor: 0, ledgerOwedToMakerMinor: 0 } });
    await expect(transact((tx) => adjustment(tx, 'wrong-maker', M.b, journalId, 80))).rejects.toThrow(/journal.*maker/i);
    expect(await statement(P.makerB)).toEqual(beforeB);
    expect(await statement(P.makerA)).toMatchObject({
      adjustments: [{ sellerOrderId: null, amountMinor: 80 }],
      totals: { adjustmentsMinor: 80, ledgerOwedToMakerMinor: 80 },
    });

    const shared = await post(entry('orderless-shared-journal', [
      { account: ACCOUNTS.processorClearing, amountMinor: 60 },
      { account: ACCOUNTS.makerPayable, ownerId: M.a, amountMinor: -25 },
      { account: ACCOUNTS.makerPayable, ownerId: M.b, amountMinor: -35 },
    ]));
    await transact(async (tx) => {
      await adjustment(tx, 'shared-adjustment-a', M.a, shared.journalId, 25);
      await adjustment(tx, 'shared-adjustment-b', M.b, shared.journalId, 35);
      const linked = await postJournal(tx, { ...entry('order-linked-adjustment', [
        { account: ACCOUNTS.makerPayable, ownerId: M.a, amountMinor: 5 },
        { account: ACCOUNTS.makerCostRecovery, amountMinor: -5 },
      ]), sellerOrderId: order.id });
      await adjustment(tx, 'order-linked-adjustment', M.a, linked.journalId, -5, order.id);
      await adjustment(tx, 'standalone-adjustment', M.a, null, 0);
    });
    expect(await statement(P.makerB)).toMatchObject({
      adjustments: [{ sellerOrderId: null, amountMinor: 35 }],
      totals: { adjustmentsMinor: 35, ledgerOwedToMakerMinor: 35 },
    });
    expect((await statement(P.makerA)).totals).toMatchObject({ adjustmentsMinor: 100, ledgerOwedToMakerMinor: 100 });
    expect(await post(entry('orderless-zero-event', pair(0)))).toMatchObject({ created: true });
  });

  it('earns a pending payable once, binds eligibility to the handoff, and keeps the statement private', async () => {
    await transact((tx) => postCaptureJournal(tx, { order, attemptId: randomUUID(), providerRef: 'pi_fake_statement', now: start }));
    const create = () => transact((tx) => createPendingPayable(tx, { order, now: start }));
    expect((await Promise.all([create(), create()])).sort()).toEqual([false, true]);
    const earn = () => transact((tx) => markPayableEarned(tx, { sellerOrderId: order.id, now: start }));
    expect((await Promise.all([earn(), earn()])).sort()).toEqual([false, true]);
    await post({ ...entry('other-currency-maker'), currency: 'GBP', postings: [
      { account: ACCOUNTS.processorClearing, amountMinor: 125 },
      { account: ACCOUNTS.makerPayable, ownerId: M.a, amountMinor: -125 },
    ] });
    await sb.deps.pool.query(`INSERT INTO maker_adjustments (adjustment_key, maker_id, currency, amount_minor, reason, created_at)
      VALUES ('test-usd-adjustment', $1, 'USD', -10, 'fixture adjustment', $2),
        ('test-gbp-adjustment', $1, 'GBP', -100, 'other currency', $2)`, [M.a, start]);
    const statement = await api(sb, P.makerA, 'GET', '/v1/maker/statement');
    expect(statement.status).toBe(200);
    expect(statement.headers['cache-control']).toBe('no-store');
    const view = Statement.parse(statement.body);
    expect(view.lines).toHaveLength(1);
    expect(view.lines[0]).toMatchObject({
      sellerOrderId: order.id, productNetMinor: 2000, commissionMinor: 320, makerPayableMinor: 1680,
      payableStatus: 'earned', earningReason: 'verified_handoff', providerRef: 'pi_fake_statement', eligibleAt: '2026-12-09T15:00:00.000Z',
    });
    expect(view).toMatchObject({ currency: 'USD', adjustments: [{ amountMinor: -10 }],
      totals: { earnedMinor: 1680, pendingMinor: 0, adjustmentsMinor: -10, ledgerOwedToMakerMinor: 1680 } });
    expect((await api(sb, P.makerB, 'GET', '/v1/maker/statement')).body.lines).toEqual([]);
    expect((await api(sb, P.buyer1, 'GET', '/v1/maker/statement')).status).toBe(404);
    expect((await api(sb, null, 'GET', '/v1/maker/statement')).status).toBe(401);
  });

  it('reverses a payable once and keeps its earned timestamps and accounting distinct', async () => {
    await transact((tx) => createPendingPayable(tx, { order, now: start }));
    await transact((tx) => markPayableEarned(tx, { sellerOrderId: order.id, now: start }));
    const reverseAt = new Date(start.getTime() + 3000);
    const reverse = () => transact((tx) => reversePayable(tx, { sellerOrderId: order.id, now: reverseAt }));
    expect((await Promise.all([reverse(), reverse()])).sort()).toEqual([false, true]);
    expect(await transact((tx) => markPayableEarned(tx, { sellerOrderId: order.id, now: reverseAt }))).toBe(false);
    const row = (await sb.deps.pool.query('SELECT status, earned_at, eligible_at, reversed_at FROM payables WHERE seller_order_id = $1', [order.id])).rows[0];
    expect(row).toMatchObject({ status: 'reversed', earned_at: start, eligible_at: new Date('2026-12-09T15:00:00.000Z'), reversed_at: reverseAt });
    await expect(sb.deps.pool.query('UPDATE payables SET amount_minor = 3')).rejects.toThrow(/immutable|transition/i);
    const view = Statement.parse((await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body);
    expect(view.totals).toMatchObject({ pendingMinor: 0, earnedMinor: 0 });
    expect(view.lines[0]).toMatchObject({ makerPayableMinor: 1680, payableMinor: 0, payableStatus: 'reversed', eligibleAt: null });
  });
});
