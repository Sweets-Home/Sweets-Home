import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../src/db/pool';
import { accountBalance, ACCOUNTS } from '../src/modules/ledger/journals';
import type { ProviderScope, ProviderTransaction } from '../src/modules/payments/provider';
import { importObservations, validatedObservation, validatedReport } from '../src/modules/reconciliation/observations';
import { api, drain, getOrderAs, placeConfirmedOrder, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const date = '2026-12-07';
const transaction: ProviderTransaction = {
  transactionId: 'txn_synthetic', objectId: 'pi_synthetic', kind: 'charge', amountMinor: 2120,
  feeMinor: 91, netMinor: 2029, currency: 'usd', createdAt: new Date('2026-12-07T18:00:00Z'),
};

describe('provider observation validation', () => {
  it('normalizes currency and rejects an inconsistent fee and net before any ledger effect', () => {
    expect(validatedObservation(transaction)).toMatchObject({ currency: 'USD', feeMinor: 91, netMinor: 2029 });
    expect(() => validatedObservation({ ...transaction, netMinor: 2028 })).toThrow();
  });

  it('accepts signed refund movements and rejects invalid identity, amount, and date fields', () => {
    expect(validatedObservation({ ...transaction, kind: 'refund', amountMinor: -2120, feeMinor: 0, netMinor: -2120 })).toBeTruthy();
    expect(() => validatedObservation({ ...transaction, transactionId: '' })).toThrow();
    expect(() => validatedObservation({ ...transaction, amountMinor: Number.MAX_SAFE_INTEGER + 1 })).toThrow();
    expect(() => validatedObservation({ ...transaction, createdAt: new Date(NaN) })).toThrow();
  });
});

describe('reconciliation with PostgreSQL', () => {
  let sb: Sandbox | undefined;
  const world = () => sb!;
  const confirmed = () => placeConfirmedOrder(world(), P.buyer1, brownies);
  const rows = async (sql: string, args: unknown[] = []) => (await world().deps.pool.query(sql, args)).rows;
  const run = (localDate = date, person: string = P.founderA, marketId: string = M.pilot) =>
    api(world(), person, 'POST', '/v1/ops/reconciliation/runs', { marketId, localDate });
  const trail = (order: string, person: string = P.founderA) => api(world(), person, 'GET', `/v1/ops/orders/${order}/money-trail`);
  const explain = (id: string, feeCorrectionMinor: number, person: string = P.founderA) =>
    api(world(), person, 'POST', `/v1/ops/reconciliation/exceptions/${id}/explain`,
      { explanation: 'Provider balance report reviewed', feeCorrectionMinor });
  const feeBalance = () => accountBalance(world().deps.pool, ACCOUNTS.processingExpense, undefined, 'USD');
  const makerBalance = () => accountBalance(world().deps.pool, ACCOUNTS.makerPayable, C.makers.a, 'USD');

  async function canceled(id: string) {
    const { body: { version } } = await getOrderAs(world(), P.makerA, id);
    const receipt = await api(world(), P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`,
      { expectedVersion: version, reason: 'Unable to prepare', disposition: 'waste' });
    expect(receipt.status).toBe(200);
    await drain(world());
  }

  async function chargeOf(order: string) {
    const [{ provider_object_id: pi }] = await rows('SELECT provider_object_id FROM payment_attempts WHERE seller_order_id = $1', [order]);
    const balances = await world().fake.listTransactions({ from: new Date('2026-12-07T00:00:00Z'), to: new Date('2026-12-11T00:00:00Z') });
    return balances.find((balance) => balance.objectId === pi)!;
  }

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(world(), P.buyer1);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await sb?.app.close();
    sb = undefined;
  });

  it('charges the maker the corrected 70 cents when Finance applied it before cancellation', async () => {
    const id = await confirmed();
    const { transactionId } = await chargeOf(id);
    world().fake.setFee(transactionId, 70);
    const changed = await run();
    expect(changed.body.openExceptions).toEqual([expect.objectContaining({ kind: 'net_mismatch', expectedMinor: 2029, actualMinor: 2050 })]);
    const [difference] = changed.body.openExceptions;
    expect((await explain(difference.id, -20)).status).toBe(422);
    expect((await explain(difference.id, -21)).status).toBe(200);
    await canceled(id);
    expect(await makerBalance()).toBe(70);
    expect(await feeBalance()).toBe(70);
    expect((await run()).body).toMatchObject({ importedNew: 1, matched: 2, openExceptions: [] });
  });

  it('posts the last 21 cents once for A to B to A with delayed and repeated confirmations', async () => {
    const id = await confirmed();
    await canceled(id);
    const { transactionId } = await chargeOf(id);
    const initial = await run();
    expect(initial.body).toMatchObject({ matched: 2, importedNew: 2 });

    world().fake.setFee(transactionId, 70);
    const low = await run();
    expect(low.body.openExceptions).toHaveLength(1);
    const lowException = low.body.openExceptions[0];
    expect((await explain(lowException.id, -21)).status).toBe(200);
    expect(await makerBalance()).toBe(70);

    const adapter = world().fake;
    const list = adapter.listTransactions.bind(adapter);
    let pending: Promise<Awaited<ReturnType<typeof run>>> | undefined;
    let started!: () => void;
    let release!: () => void;
    const fetched = new Promise<void>((resolve) => { started = resolve; });
    const resume = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(adapter, 'listTransactions').mockImplementationOnce(async (range) => {
      const snapshot = await list(range);
      started();
      await resume;
      return snapshot;
    });
    try {
      pending = run();
      await fetched;
      // Same clock timestamp: the sequence assigned before the read orders these two requests.
      world().fake.setFee(transactionId, 91);
      const high = await run();
      expect(high.body).toMatchObject({ matched: 1, importedNew: 0 });
      expect(high.body.openExceptions).toHaveLength(1);
      const [higher] = high.body.openExceptions;
      expect(higher).toMatchObject({ kind: 'net_mismatch', expectedMinor: 2050, actualMinor: 2029 });
      expect((await explain(higher.id, 21)).status).toBe(200);
      release();
      expect((await pending).body).toMatchObject({ matched: 2, importedNew: 0, openExceptions: [] });
      expect((await run()).body).toMatchObject({ matched: 2, importedNew: 0, openExceptions: [] });
      expect((await explain(higher.id, 21)).status).toBe(409);
    } finally {
      release();
      await pending?.catch(() => undefined);
    }
    expect(await makerBalance()).toBe(91);
    expect(await feeBalance()).toBe(91);
    expect(await rows('SELECT amount_minor FROM maker_adjustments WHERE seller_order_id = $1 ORDER BY amount_minor', [id]))
      .toEqual([{ amount_minor: -91 }, { amount_minor: -21 }, { amount_minor: 21 }]);
    expect(await rows(`SELECT o.fee_minor FROM provider_balance_observations o JOIN provider_balance_movements m ON m.id = o.movement_id
      WHERE m.transaction_id = $1 ORDER BY o.fee_minor`, [transactionId]))
      .toEqual([{ fee_minor: 70 }, { fee_minor: 91 }]);
    const [{ count }] = await rows(`SELECT count(*)::int FROM provider_observation_confirmations c
      JOIN provider_balance_movements m ON m.id = c.movement_id WHERE m.transaction_id = $1`, [transactionId]);
    expect(count).toBe(5);
  });


  it('rejects a stale unapplied correction after a newer report supersedes it', async () => {
    const id = await confirmed();
    await canceled(id);
    const { transactionId } = await chargeOf(id);
    world().fake.setFee(transactionId, 70);
    const proposed = await run();
    const [stale] = proposed.body.openExceptions;
    expect(stale).toMatchObject({ kind: 'net_mismatch' });
    world().fake.setFee(transactionId, 91);
    expect((await run()).body).toMatchObject({ matched: 2, openExceptions: [] });
    expect((await explain(stale.id, -21)).status).toBe(409);
    expect(await makerBalance()).toBe(91);
    expect(await feeBalance()).toBe(91);
    expect(await rows("SELECT id FROM journals WHERE kind = 'reconciliation_correction'")).toEqual([]);
  });

  it('rejects a malformed import atomically and exposes only actual run matches in the money trail', async () => {
    const id = await confirmed();
    await canceled(id);
    const { objectId } = await chargeOf(id);
    world().fake.overrideNet(objectId, -1);
    expect((await run()).status).toBe(422);
    expect(await rows('SELECT id FROM provider_balance_observations')).toEqual([]);
    world().fake.overrideNet(objectId, 0);
    const otherMarket = await run(date, P.founderA, M.london);
    const actual = await run();
    expect(otherMarket.body.matched).toBe(0);
    expect(actual.body.matched).toBe(2);
    const view = (await trail(id)).body;
    expect(view.providerTransactions.map((entry: { kind: string }) => entry.kind).sort()).toEqual(['charge', 'refund']);
    expect(view.reconciliationRuns).toEqual([expect.objectContaining({ runId: actual.body.runId, matches: expect.arrayContaining([
      expect.objectContaining({ kind: 'charge', outcome: 'matched' }), expect.objectContaining({ kind: 'refund', outcome: 'matched' }),
    ]) })]);
    expect(view.journals).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'capture', postings: expect.arrayContaining([expect.objectContaining({ amountMinor: 2120 })]) }),
      expect.objectContaining({ kind: 'maker_cancel_reversal' }), expect.objectContaining({ kind: 'refund_settled' }),
    ]));
    expect(view.makerPayable).toMatchObject({ status: 'reversed' });
    expect(view.adjustments).toEqual([expect.objectContaining({ amountMinor: -91 })]);
    expect((await trail(id, P.buyer1)).status).toBe(403);
  });

  it('uses local-day and DST boundaries and resolves a late movement only after its exact match', async () => {
    expect((await run('2026-03-08')).body).toMatchObject({ rangeFrom: '2026-03-08T05:00:00.000Z', rangeTo: '2026-03-09T04:00:00.000Z' });
    expect((await run('2026-11-01')).body).toMatchObject({ rangeFrom: '2026-11-01T04:00:00.000Z', rangeTo: '2026-11-02T05:00:00.000Z' });
    const id = await confirmed();
    const { objectId } = await chargeOf(id);
    world().fake.setReportedAt(objectId, new Date('2026-12-08T05:00:00Z'));
    world().fake.setAvailableAt(objectId, new Date('2026-12-09T12:00:00Z'));
    expect((await run()).body.openExceptions).toEqual([expect.objectContaining({ kind: 'missing_provider', sellerOrderId: id })]);
    world().clock.set('2026-12-09T12:00:00Z');
    expect((await run('2026-12-08')).body).toMatchObject({ matched: 1, openExceptions: [] });
    const again = await run();
    const replay = await run();
    expect(again.body).toMatchObject({ matched: 0, openExceptions: [] });
    expect(replay.body.ledger).toEqual(again.body.ledger);
    const past = await rows(`SELECT imported_from, imported_to FROM reconciliation_runs
      WHERE id = ANY($1::uuid[]) ORDER BY id`, [[again.body.runId, replay.body.runId]]);
    expect(past).toEqual(Array(2).fill({ imported_from: new Date('2026-12-07T03:00:00Z'), imported_to: new Date('2026-12-08T07:00:00Z') }));
  });


  it('keeps both first-import balance candidates unlinked and posts no fee while they disagree', async () => {
    world().fake.deferFees = true;
    const id = await confirmed();
    await canceled(id);
    const original = await chargeOf(id);
    const rival: ProviderTransaction = {
      ...original, transactionId: 'txn_000_ambiguous_capture',
      feeMinor: 70, netMinor: original.amountMinor - 70,
    };
    expect(await rows('SELECT id FROM provider_balance_movements')).toEqual([]);
    const report = await world().fake.listTransactions({
      from: new Date('2026-12-07T03:00:00Z'), to: new Date('2026-12-08T07:00:00Z'),
    });
    const list = vi.spyOn(world().fake, 'listTransactions').mockResolvedValueOnce([rival, ...report]);
    const ambiguous = await run();
    expect(ambiguous.body).toMatchObject({ matched: 1, importedNew: 3 });
    expect(ambiguous.body.openExceptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'movement_identity_conflict', transactionId: original.transactionId, sellerOrderId: id }),
      expect.objectContaining({ kind: 'movement_identity_conflict', transactionId: rival.transactionId, sellerOrderId: id }),
    ]));
    expect(ambiguous.body.openExceptions).toHaveLength(2);
    expect(await rows('SELECT transaction_id FROM provider_balance_movements WHERE payment_attempt_id IS NOT NULL')).toEqual([]);
    expect(await rows('SELECT fee_minor FROM payment_attempts WHERE seller_order_id = $1', [id])).toEqual([{ fee_minor: null }]);
    expect(await rows('SELECT amount_minor FROM maker_adjustments WHERE seller_order_id = $1', [id])).toEqual([]);
    expect(await feeBalance()).toBe(0);
    expect(await makerBalance()).toBe(0);
    const open = ambiguous.body.openExceptions[0];
    expect((await explain(open.id, 70)).status).toBe(422);
    // Omission in a later report is not evidence that the previously imported candidate was withdrawn.
    expect((await run()).body).toMatchObject({ matched: 1, importedNew: 0, openExceptions: ambiguous.body.openExceptions });
    expect(await feeBalance()).toBe(0);

    // When the rival is reported with a different gross amount, only the original fits the capture.
    list.mockResolvedValueOnce([...report, {
      ...rival, amountMinor: rival.amountMinor - 1, netMinor: rival.netMinor - 1,
    }]);
    const unambiguous = await run();
    expect(unambiguous.body).toMatchObject({ matched: 2, importedNew: 1, openExceptions: [
      expect.objectContaining({ kind: 'amount_mismatch', transactionId: rival.transactionId, sellerOrderId: id }),
    ] });
    expect(await rows('SELECT transaction_id FROM provider_balance_movements WHERE payment_attempt_id IS NOT NULL'))
      .toEqual([{ transaction_id: original.transactionId }]);
    expect(await makerBalance()).toBe(91);
    expect(await feeBalance()).toBe(91);
  });

  it('keeps reused balance and object IDs isolated by provider, account, environment and currency', async () => {
    const id = await confirmed();
    const observed = await chargeOf(id);
    const ownScope: ProviderScope = { provider: world().fake.name, account: world().fake.account, environment: world().fake.environment };
    const from = new Date('2026-12-07T05:00:00Z');
    const to = new Date('2026-12-08T05:00:00Z');
    const now = world().clock.now();
    const isolated: Array<{ scope: ProviderScope; observation: ProviderTransaction }> = [
      { scope: { ...ownScope, provider: 'stripe' }, observation: observed },
      { scope: { ...ownScope, account: 'acct_synthetic_alias' }, observation: observed },
      { scope: { ...ownScope, environment: 'live' }, observation: observed },
    ];
    // Seed synthetic report evidence for unsupported adapter scopes. No adapter is called for them.
    await withTx(world().deps.pool, async (tx) => {
      for (const { scope, observation } of isolated) {
        const { rows: [stamp] } = await tx.query<{ id: string; seq: string }>(
          `INSERT INTO reconciliation_runs (import_seq, provider, provider_account, environment, market_id, local_date, time_zone,
              range_from, range_to, imported_from, imported_to, started_by, started_at)
           VALUES (nextval('reconciliation_import_seq'), $1, $2, $3, $4, $5, 'America/New_York', $6, $7, $6, $7, $8, $9)
           RETURNING id, import_seq::text AS seq`, [scope.provider, scope.account, scope.environment, M.pilot, date, from, to, P.founderA, now],
        );
        await importObservations(tx, scope, { runId: stamp.id, seq: stamp.seq, reportedAt: now, appliedAt: now }, validatedReport([observation], { from, to }));
      }
    });
    world().fake.setAvailableAt(observed.objectId, new Date('2026-12-07T20:00:00Z'));
    const absent = await run();
    expect(absent.body).toMatchObject({ matched: 0, importedNew: 0, openExceptions: [expect.objectContaining({ kind: 'missing_provider' })] });
    expect((await trail(id)).body.providerTransactions).toEqual([]);

    world().clock.set('2026-12-07T20:00:00Z');
    const arrived = await run();
    expect(arrived.body).toMatchObject({ matched: 1, importedNew: 1, openExceptions: [] });
    vi.spyOn(world().fake, 'listTransactions').mockResolvedValueOnce([
      observed,
      { ...observed, currency: 'GBP' },
      { ...observed, transactionId: 'txn_duplicate_synthetic', feeMinor: 70, netMinor: 2050 },
    ]);
    const conflict = await run();
    expect(conflict.body.matched).toBe(1);
    expect(conflict.body.openExceptions.map((entry: { kind: string }) => entry.kind).sort())
      .toEqual(['currency_mismatch', 'movement_identity_conflict']);
    expect((await trail(id)).body.providerTransactions).toEqual([expect.objectContaining({
      transactionId: observed.transactionId, currency: 'USD', ...ownScope,
    })]);
    expect(await feeBalance()).toBe(91);
  });

  it('keeps a wrong currency unmatched and restricts the unattributed owner queue to platform Finance', async () => {
    const id = await confirmed();
    const { objectId } = await chargeOf(id);
    world().fake.overrideCurrency(objectId, 'GBP');
    const stray = await world().fake.createCharge({
      operationKey: 'stray-cash-test', currency: 'USD', amountMinor: 500, customerRef: 'cus_synthetic', paymentMethodRef: 'pm_fake_visa', metadata: {},
    });
    world().fake.setReportedAt(stray.objectId, new Date('2026-12-07T04:00:00Z'));
    const result = await run();
    expect(result.body).toMatchObject({ matched: 0 });
    expect(result.body.openExceptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'currency_mismatch', sellerOrderId: id }),
      expect.objectContaining({ kind: 'missing_internal', ownerId: P.founderA, ownerRole: 'FIN', marketId: null }),
    ]));
    expect((await trail(id)).body.providerTransactions).toEqual([]);
    await rows("INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'FIN', $2, $3)", [P.support, M.pilot, world().clock.now()]);
    const queue = '/v1/ops/reconciliation/exceptions?queue=unattributed';
    expect((await api(world(), P.founderA, 'GET', queue)).body.exceptions).toHaveLength(1);
    expect((await api(world(), P.founderB, 'GET', queue)).status).toBe(403);
    expect((await api(world(), P.support, 'GET', queue)).status).toBe(403);
    const unattributed = result.body.openExceptions.find((row: { kind: string }) => row.kind === 'missing_internal');
    expect((await explain(unattributed.id, 1, P.support)).status).toBe(403);
    const scoped = await run(date, P.support);
    expect(scoped.body).toMatchObject({ imported: false, matched: 0 });
    expect(scoped.body.openExceptions).toEqual([expect.objectContaining({ kind: 'currency_mismatch' })]);
  });
});
