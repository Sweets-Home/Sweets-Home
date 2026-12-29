import { FinancePayouts, MakerPayouts, ScheduledPayoutRun } from '@sah/contracts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { FakePayoutProvider } from '../../src/modules/ledger/execution';
import { recordPayoutDestination, sandboxBatchPayouts } from '../../src/modules/ledger/execution/bridge';
import * as ledger from '../../src/modules/ledger/journals';
import * as postings from '../../src/modules/ledger/postings';
import { inspectPayout, inspectSubscriptionPayout, recordPayoutCycle, recordPayoutSignal, schedulePayout } from '../../src/modules/ledger/payouts';
import { verifyDispatchEvidence } from '../../src/modules/ledger/payouts/subscription-cycle';
import { subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import * as invoices from '../../src/modules/orders/invoices';
import { lockOrder } from '../../src/modules/orders/repo';
import { effectiveProcessingFee } from '../../src/modules/payments/fees';
import {
  acceptSubscriptionQuote, collectRenewalEarnings, confirmSubscriptionFunding, enrollSubscription,
  materializeRenewal, previewSubscriptionFunding,
} from '../../src/modules/payments/subscriptions';
import { api, drain, getOrderAs, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { ACCOUNTS } = ledger;
const { makerA, buyer1, founderA, founderB } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const makerId = C.makers.a;
const scope = { makerId, marketId, currency: 'USD' };
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const runDate = '2027-02-01';
const policy = { agreementVersion: 'v1', quote: { taxBps: 0, ttlMs: 300_000, version: 'test' } };
let sb: Sandbox;
const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
const proof = () => tx(c => subscriptionResiduals(c, scope, sb.clock, sb.fake.account));
const schedule = () => tx(c => schedulePayout(c, scope, runDate, () => sb.clock.now(), undefined, sb.fake.account));

async function enroll() {
  const { clock } = sb;
  await sb.deps.pool.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
  const offer = { marketId, makerId: null, offerRef: randomUUID(), reason: 'synthetic' };
  const until = '2028-01-01T05:00:00Z';
  const terms = { opensAt: jan, endsAt: until, qualifiesFrom: jan, qualifiesUntil: until,
    currency: 'USD', regularMinor: 2999, kind: 'paid', introMinor: 1999, introMonths: 3 };
  for (const action of ['draft', 'approve', 'publish']) {
    await tx(c => subscriptionOfferCommand(c, action === 'draft' ? founderA : founderB, clock,
      randomUUID(), { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
  }
  const quote = await tx(c => subscriptionQuote(c, makerA, clock, policy.quote, randomUUID()));
  const receipt = await tx(c => acceptSubscriptionQuote(c, makerA, clock, policy, randomUUID(), {
    quote, agreementVersion: policy.agreementVersion, route: 'website', accepted: true,
  }));
  const { agreementId } = await enrollSubscription(sb.deps.pool, makerA, clock, policy, randomUUID(), { acceptanceId: receipt.id }, {
    mode: 'fake', charge: async r => ({ ...r, outcome: 'settled', evidenceRef: randomUUID(), decidedAt: r.startedAt }),
  });
  const preview = await tx(c => previewSubscriptionFunding(c, makerA, clock, policy,
    { agreementId, action: 'future', route: 'earnings' }));
  await tx(c => confirmSubscriptionFunding(c, makerA, clock, policy, randomUUID(), { preview, accepted: true }));
  await tx(c => recordPayoutCycle(c, scope, { version: 'weekly1', plan: 'premium', cadence: 'weekly', anchor: runDate,
    effectiveAt: new Date(jan), cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
  return async () => {
    clock.set(feb);
    const bill = await tx(c => materializeRenewal(c, agreementId, new Date(feb), clock, policy));
    if (bill.status !== 'issued') throw Error(bill.status);
    return () => tx(c => collectRenewalEarnings(c, bill.invoiceId, clock, policy, sb.fake.account));
  };
}

async function sale() {
  sb.clock.advance(3_600_000);
  const orderId = await placeConfirmedOrder(sb, buyer1, {
    makerId, makerPersonId: makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908,
  });
  const { rows: [{ id: payableId }] } = await sb.deps.pool.query('SELECT id FROM payables WHERE seller_order_id=$1', [orderId]);
  // Deliberately report provider availability even before handover.
  const availabilityRef = randomUUID();
  await tx(c => recordPayoutSignal(c, scope, { kind: 'available', payableId, reference: availabilityRef,
    observedAt: sb.clock.now(), amountMinor: 1512 }));
  return { payableId, orderId, availabilityRef };
}

async function earn(order: Awaited<ReturnType<typeof sale>>) {
  const base = '/v1/orders/' + order.orderId;
  const { body: { code } } = await api(sb, buyer1, 'GET', base + '/handoff-code');
  expect((await api(sb, makerA, 'POST', base + '/handoffs/code', { code })).status).toBe(200);
  return order.payableId;
}

// Only the sandbox worker may activate the paid change and post its split.
async function changePrice(orderId: string, deltaMinor: number) {
  const base = '/v1/orders/' + orderId;
  const { body: { changeId } } = await api(sb, buyer1, 'POST', base + '/changes', { expectedVersion: 1, note: 'Synthetic' });
  const { body: { revisionId, version } } = await api(sb, makerA, 'POST', base + '/revisions', { expectedVersion: 1, changeId, deltaMinor });
  for (const actor of [buyer1, makerA]) {
    expect((await api(sb, actor, 'POST', base + '/revisions/' + revisionId + '/votes',
      { expectedVersion: version, decision: 'approve' })).status).toBe(200);
  }
  await drain(sb);
  return revisionId;
}

async function discount(orderId: string) {
  const revisionId = await changePrice(orderId, -300);
  await tx(async c => {
    await lockOrder(c, orderId);
    const { rows: [revision] } = await c.query(`SELECT r.state,s.state AS settlement FROM order_revisions r
      JOIN revision_settlements s ON s.revision_id=r.id WHERE r.id=$1`, [revisionId]);
    expect(revision.settlement).toBe('succeeded');
    expect(revision.state, 'discount activation missing').toBe('activated');
    const { rows: history } = await c.query(`
      SELECT i.version, i.revision_id, i.net_product_minor, i.service_fee_minor, i.total_minor, i.old_total_minor, i.delta_minor,
        i.version=g.active_invoice_version AS active
      FROM order_invoices i JOIN order_agreements g USING (seller_order_id)
      WHERE i.seller_order_id=$1 AND i.currency='USD' ORDER BY i.version`, [orderId]);
    expect(history).toEqual([
      { version: 1, revision_id: null, net_product_minor: 1800, service_fee_minor: 108,
        total_minor: 1908, old_total_minor: null, delta_minor: 0, active: false },
      { version: 2, revision_id: revisionId, net_product_minor: 1517, service_fee_minor: 91,
        total_minor: 1608, old_total_minor: 1908, delta_minor: -300, active: true },
    ]);
    const { rows: changes } = await c.query(`
      SELECT a.amount_minor, j.id AS journal_id FROM maker_adjustments a
      JOIN journals j ON j.id=a.journal_id AND j.economic_event_key=a.adjustment_key AND j.seller_order_id=a.seller_order_id
      WHERE a.seller_order_id=$1 AND a.maker_id=$2 AND a.currency='USD' AND a.reason='order_change'
        AND j.economic_event_key=$3 AND j.kind='revision_applied' AND j.posted_at=a.created_at`,
    [orderId, makerId, 'revision-applied:' + revisionId]);
    expect(changes).toEqual([{ amount_minor: -238, journal_id: expect.any(String) }]);
    const { rows: lines } = await c.query(`SELECT account, owner_id, amount_minor FROM postings
      WHERE journal_id=$1 ORDER BY account`, [changes[0].journal_id]);
    expect(lines).toEqual([
      { account: ACCOUNTS.makerPayable, owner_id: makerId, amount_minor: 238 },
      { account: ACCOUNTS.revisionUnapplied, owner_id: null, amount_minor: -300 },
      { account: ACCOUNTS.commissionRevenue, owner_id: null, amount_minor: 45 },
      { account: ACCOUNTS.serviceFeeRevenue, owner_id: null, amount_minor: 17 },
    ]);
  });
}

async function cancelChangedSale(deltaMinor: number, drainRefunds = true) {
  const order = await sale();
  const { orderId } = order;
  sb.clock.advance(1);
  const revisionId = await changePrice(orderId, deltaMinor);
  expect((await sb.deps.pool.query('SELECT state FROM order_revisions WHERE id=$1', [revisionId])).rows)
    .toEqual([{ state: 'activated' }]);
  sb.clock.advance(1);
  const { body: { version } } = await getOrderAs(sb, makerA, orderId);
  expect(await api(sb, makerA, 'POST', '/v1/orders/' + orderId + '/maker-cancel',
    { reason: 'Synthetic', disposition: 'waste', expectedVersion: version }))
    .toMatchObject({ status: 200, body: { status: 'canceled', cancelReason: 'maker_canceled' } });
  if (drainRefunds) await drain(sb);
  return order;
}

describe('P06-12U · maker cancellations after a paid price change', () => {
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: jan }));
    sb.fake.feeBps = 0;
    sb.fake.feeFixedMinor = 0;
    await setupPayment(sb, buyer1);
  });
  afterEach(async () => { await sb.app.close(); });

  async function renewAfterCancellation(delta: number) {
    const issue = await enroll();
    const first = await earn(await sale());
    const second = await sale();
    await earn(second);
    const whole = await sale();
    await earn(whole);
    const { orderId, payableId } = await cancelChangedSale(delta);
    const db = sb.deps.pool;
    const paid = await db.query(`SELECT a.amount_minor, a.fee_minor, sum(r.amount_minor)::int AS returned
      FROM payment_attempts a JOIN refund_reservations r ON r.payment_attempt_id=a.id
      JOIN refunds f ON f.reservation_id=r.id AND f.status='settled' AND f.settled_at=r.settled_at
      WHERE a.seller_order_id=$1 GROUP BY a.id ORDER BY a.attempt_no`, [orderId]);
    expect(paid.rows).toEqual((delta > 0 ? [1908, 300] : [1908]).map(n => ({ amount_minor: n, fee_minor: 0, returned: n })));
    const collect = await issue();
    expect(await schedule()).toBeNull();
    const receipt = await collect();
    expect(receipt).toMatchObject({ status: 'settled', eligibleMinor: 4536, remainingMinor: 2537,
      portions: [{ payableId: first, amountMinor: 1512 }, { payableId: second.payableId, amountMinor: 487 }] });
    expect(await collect()).toEqual(receipt);
    if (receipt.status !== 'settled') throw Error(receipt.status);
    const { rows: allocations } = await db.query(`SELECT id, settlement_id, payable_id, offset_minor, amount_minor
      FROM subscription_allocations ORDER BY amount_minor DESC`);
    expect(allocations).toEqual([
      { id: expect.any(String), settlement_id: receipt.settlementId, payable_id: first, offset_minor: 0, amount_minor: 1512 },
      { id: expect.any(String), settlement_id: receipt.settlementId, payable_id: second.payableId, offset_minor: 0, amount_minor: 487 },
    ]);
    const ids = [allocations[1].id];
    const maker = MakerPayouts.parse((await api(sb, makerA, 'GET', '/v1/maker/payouts')).body);
    const finance = FinancePayouts.parse((await api(sb, founderA, 'GET', `/v1/ops/markets/${marketId}/makers/${makerId}/payouts`)).body);
    const change = Math.sign(delta) * 238;
    for (const page of [maker, finance]) {
      expect(page).toMatchObject({ availableMinor: 2537, scheduleReason: null, adjustments: [
        { orderId, amountMinor: change, reason: 'order_change', batchId: null, includedInPreview: false },
        { orderId, amountMinor: -change, reason: 'order_change_reversed', batchId: null },
      ] });
      expect(page.lines).toContainEqual(expect.objectContaining({ orderId, payableId, amountMinor: 0, state: 'reversed', batchId: null }));
      expect(page.lines.filter(l => l.state === 'available').sort((a, b) => a.amountMinor - b.amountMinor)).toMatchObject([
        { orderId: second.orderId, payableId: second.payableId, amountMinor: 1025, batchId: null },
        { orderId: whole.orderId, payableId: whole.payableId, amountMinor: 1512, batchId: null },
      ]);
    }
    const view = await tx(c => inspectSubscriptionPayout(c, scope, runDate, () => sb.clock.now(), sb.fake.account));
    expect(view).toMatchObject({ availableMinor: 2537, adjustments: [], requiresReview: false });
    expect(view.available.sort((a, b) => a.amountMinor - b.amountMinor)).toMatchObject([
      { ...second, amountMinor: 1025, subscriptionAllocationIds: ids },
      { ...whole, amountMinor: 1512 },
    ]);
    expect(view.available[1].subscriptionAllocationIds).toBeUndefined();
    return { second, whole, ids };
  }

  it.each([300, -300])('keeps the %i change and reversal in history while other sales fund renewal and payout', async delta => {
    const { second, whole } = await renewAfterCancellation(delta);
    const db = sb.deps.pool;
    // The standalone scheduler still reserves whole sales only.
    expect(await tx(c => inspectPayout(c, scope, runDate, () => sb.clock.now(), sb.fake.account)))
      .toMatchObject({ availableMinor: 1512, available: [{ ...whole, amountMinor: 1512 }], adjustments: [], requiresReview: false });
    const batch = await schedule();
    expect(batch).toMatchObject({ netMinor: 1512, offsetMinor: 0 });
    expect(await schedule()).toEqual(batch);
    expect((await db.query(`SELECT batch_id, position, payable_id, availability_ref, adjustment_id,
      amount_minor, subscription_allocation_ids FROM payout_items`)).rows).toEqual([{
      batch_id: batch!.batchId, position: 1, payable_id: whole.payableId, availability_ref: whole.availabilityRef,
      adjustment_id: null, amount_minor: 1512, subscription_allocation_ids: null,
    }]);
    expect(await proof()).toMatchObject({ eligibleMinor: 1025, portions: [{ payableId: second.payableId, amountMinor: 1025 }] });
    expect((await db.query('SELECT 1 FROM payout_execution_commands')).rows).toEqual([]);
  });

  it.each([300, -300])('P06-12Z · Finance schedules the two uncanceled sales once after a %i change and reversal', async delta => {
    const { second, whole, ids } = await renewAfterCancellation(delta);
    const db = sb.deps.pool;
    await tx(c => recordPayoutDestination(c, scope, { provider: 'fake', environment: 'test', account: sb.fake.account,
      destination: 'fake_a', reference: randomUUID(), observedAt: sb.clock.now(), verified: true }));
    const idempotencyKey = randomUUID();
    const reserve = () => api(sb, founderA, 'POST', '/v1/ops/payout-runs', { action: 'schedule', makerId, runDate }, { idempotencyKey });
    const dispatch = vi.spyOn(FakePayoutProvider.prototype, 'dispatch');
    try {
      const response = await reserve();
      expect(response.status).toBe(200);
      const scheduled = ScheduledPayoutRun.parse(response.body);
      expect(scheduled).toMatchObject({ ...scope, runDate, state: 'scheduled', netMinor: 2537 });
      expect(await reserve()).toMatchObject({ status: 200, body: scheduled, headers: { 'idempotent-replayed': 'true' } });
      expect((await db.query('SELECT id, item_count, net_minor, offset_minor FROM payout_batches')).rows)
        .toEqual([{ id: scheduled.batchId, item_count: 2, net_minor: 2537, offset_minor: 0 }]);
      expect((await db.query(`SELECT batch_id, payable_id, availability_ref, adjustment_id, amount_minor,
        subscription_allocation_ids FROM payout_items ORDER BY amount_minor`)).rows).toEqual([
        { batch_id: scheduled.batchId, payable_id: second.payableId, availability_ref: second.availabilityRef,
          adjustment_id: null, amount_minor: 1025, subscription_allocation_ids: ids },
        { batch_id: scheduled.batchId, payable_id: whole.payableId, availability_ref: whole.availabilityRef,
          adjustment_id: null, amount_minor: 1512, subscription_allocation_ids: null },
      ]);
      expect(await proof()).toMatchObject({ eligibleMinor: 0, portions: [] });
      expect((await db.query('SELECT 1 FROM payout_execution_commands')).rows).toEqual([]);
      expect((await db.query('SELECT 1 FROM payout_execution_events')).rows).toEqual([]);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { dispatch.mockRestore(); }
  });

  it.each([300, -300])('requires dispatch evidence for every cancellation refund after a %i change', async delta => {
    await tx(c => recordPayoutCycle(c, scope, { version: 'basic1', plan: 'basic', cadence: 'fortnightly', anchor: runDate,
      effectiveAt: new Date(jan), cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
    await earn(await sale());
    const { orderId } = await cancelChangedSale(delta, false);
    sb.clock.set(feb);
    await tx(async c => {
      const { rows: due } = await c.query<{ id: string; reservation: string; created: Date; amount: number }>(`
        SELECT f.id,r.id AS reservation,f.created_at AS created,r.amount_minor AS amount
        FROM refund_reservations r JOIN refunds f ON f.reservation_id=r.id
        WHERE r.seller_order_id=$1 AND r.reason='maker_canceled' AND r.settled_at IS NULL
          AND f.status='due' AND f.provider_object_id IS NULL AND f.dispatched_at IS NULL
        ORDER BY r.amount_minor`, [orderId]);
      expect(due.map(r => r.amount)).toEqual(delta > 0 ? [300, 1908] : [1608]);

      // Use real due attempts and seal balanced journals for every variant.
      // Only one refund has suspect evidence. Roll back each trial reservation.
      for (const target of due) {
        for (const fault of ['valid', 'absent', 'early', 'late', 'blank']) {
          await c.query('SAVEPOINT receipt');
          for (const refund of due) {
            const kind = refund === target ? fault : 'valid';
            const at = (ms: number) => new Date(refund.created.getTime() + ms);
            const dispatched = kind === 'absent' ? null : at(kind === 'early' ? -1 : kind === 'late' ? 3 : 1);
            const providerRef = kind === 'blank' ? ' \t ' : randomUUID();
            const settled = at(2);
            await c.query(`UPDATE refunds SET status='settled',provider_object_id=$2,dispatched_at=$3,
              settled_at=$4,updated_at=$4 WHERE id=$1`, [refund.id, providerRef, dispatched, settled]);
            await c.query('UPDATE refund_reservations SET settled_at=$2 WHERE id=$1', [refund.reservation, settled]);
            await postings.postRefundSettlement(c, { sellerOrderId: orderId, refundId: refund.reservation,
              amountMinor: refund.amount, currency: 'USD', providerRef, now: settled });
          }
          await c.query('SET CONSTRAINTS ALL IMMEDIATE');
          await c.query('SET CONSTRAINTS ALL DEFERRED');
          const earnings = await subscriptionResiduals(c, scope, sb.clock, sb.fake.account);
          const view = await inspectPayout(c, scope, runDate, () => sb.clock.now(), sb.fake.account);
          const batch = await schedulePayout(c, scope, runDate, () => sb.clock.now(), undefined, sb.fake.account);
          await c.query('SET CONSTRAINTS ALL IMMEDIATE');
          await c.query('ROLLBACK TO SAVEPOINT receipt');
          expect.soft([earnings?.eligibleMinor, view.requiresReview, batch?.netMinor], `${target.amount} refund, ${fault}`)
            .toEqual(fault === 'valid' ? [1512, false, 1512] : [undefined, true, undefined]);
        }
      }
    });
    await drain(sb);
    expect(await proof()).toMatchObject({ eligibleMinor: 1512 });
    expect(await schedule()).toMatchObject({ netMinor: 1512 });
  });

  it('requires the same account, complete settlement, no debt and no active hold or dispute', async () => {
    await tx(c => recordPayoutCycle(c, scope, { version: 'basic1', plan: 'basic', cadence: 'fortnightly', anchor: runDate,
      effectiveAt: new Date(jan), cutoffDaysBefore: 1, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1 }));
    await earn(await sale());
    const { orderId, payableId } = await cancelChangedSale(300);
    sb.clock.set(feb);
    await tx(async c => {
      const inspect = (account: string) => inspectPayout(c, scope, runDate, () => sb.clock.now(), account);
      const review = async (account = sb.fake.account) => {
        expect(await subscriptionResiduals(c, scope, sb.clock, account)).toBeNull();
        expect(await inspect(account)).toMatchObject({ requiresReview: true });
      };
      await review('other_fake_account');
      for (const mismatch of [
        "UPDATE payment_attempts SET fee_minor=NULL WHERE seller_order_id=$1 AND revision_settlement_id IS NOT NULL",
        "UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1",
        "UPDATE seller_orders SET cancel_reason='customer_canceled' WHERE id=$1",
        `INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,created_at)
          SELECT 'other_debit',maker_id,id,currency,-1,'unrelated',terminal_at FROM seller_orders WHERE id=$1`,
        `INSERT INTO payout_recovery_events(event_id,payment_attempt_id,seller_order_id,currency,actor_id,recorded_at,event,proof)
          SELECT 'test-dispute',a.id,o.id,o.currency,o.customer_id,o.terminal_at,
            jsonb_build_object('id','test-dispute','kind','dispute','actor',o.customer_id,'disputeRef','test'), '{}'
          FROM payment_attempts a JOIN seller_orders o ON o.id=a.seller_order_id
          WHERE o.id=$1 AND a.revision_settlement_id IS NOT NULL`,
      ]) {
        await c.query('SAVEPOINT mismatch');
        expect((await c.query(mismatch, [orderId])).rowCount).toBe(1);
        await review();
        await c.query('ROLLBACK TO SAVEPOINT mismatch');
      }
      const holdRef = randomUUID();
      await recordPayoutSignal(c, scope, { kind: 'hold', payableId, reference: holdRef, reason: 'review', observedAt: sb.clock.now() });
      await review();
      await recordPayoutSignal(c, scope, { kind: 'release', reference: randomUUID(), holdRef, reason: 'cleared', observedAt: sb.clock.now() });
      expect(await subscriptionResiduals(c, scope, sb.clock, sb.fake.account)).toMatchObject({ eligibleMinor: 1512 });
      expect(await inspect(sb.fake.account)).toMatchObject({ availableMinor: 1512, requiresReview: false, adjustments: [] });
      // A bad correction on one charge must not disappear against the other
      // charge, even when the whole order still balances to zero.
      await c.query('SAVEPOINT corrections');
      const { rows: [run] } = await c.query(`INSERT INTO reconciliation_runs(provider,provider_account,environment,
        market_id,local_date,time_zone,range_from,range_to,started_by,started_at)
        VALUES('fake',$1,'test',$2,'2027-01-01','UTC',$3,$4,$5,$4) RETURNING id`, [sb.fake.account, marketId, jan, feb, founderA]);
      const { rows: attempts } = await c.query<{ id: string; feeMinor: number }>(
        'SELECT id,fee_minor AS "feeMinor" FROM payment_attempts WHERE seller_order_id=$1 ORDER BY attempt_no', [orderId]);
      expect(attempts).toHaveLength(2);
      for (const [index, attempt] of attempts.entries()) {
        const amountMinor = index === 0 ? 1 : -1;
        const { journalId } = await ledger.postJournal(c, { economicEventKey: randomUUID(), kind: 'reconciliation_correction',
          sellerOrderId: orderId, currency: 'USD', now: sb.clock.now(), postings: [
            { account: ACCOUNTS.processingExpense, amountMinor }, { account: ACCOUNTS.processorClearing, amountMinor: -amountMinor },
          ] });
        await c.query(`INSERT INTO reconciliation_exceptions(exception_key,first_run_id,last_seen_run_id,kind,market_id,
          provider,provider_account,environment,currency,provider_object_id,movement_kind,seller_order_id,payment_attempt_id,
          status,correction_journal_id,opened_at) SELECT $1,$2,$2,'net_mismatch',$3,provider,provider_account,environment,
          currency,provider_object_id,'charge',seller_order_id,id,'explained',$4,$5 FROM payment_attempts WHERE id=$6`,
        [randomUUID(), run.id, marketId, journalId, feb, attempt.id]);
        expect(await effectiveProcessingFee(c, attempt)).toBe(amountMinor);
      }
      await review();
      await c.query('ROLLBACK TO SAVEPOINT corrections');
    });
    expect(await schedule()).toMatchObject({ netMinor: 1512 });
  });

  it.each(['unreported fee', 'processor debt', 'first refund pending', 'second refund pending',
    'missing reversal', 'short refund posting'] as const)(
    'keeps %s in review', async fault => {
      const issue = await enroll();
      await earn(await sale());
      if (fault === 'unreported fee') sb.fake.deferFees = true;
      if (fault === 'processor debt') {
        sb.fake.feeBps = 290;
        sb.fake.feeFixedMinor = 30;
      }
      if (fault === 'first refund pending') sb.fake.scriptRefunds('pending', 'succeed');
      if (fault === 'second refund pending') sb.fake.scriptRefunds('succeed', 'pending');
      if (fault === 'missing reversal') vi.spyOn(postings, 'postMakerCancelChanges').mockResolvedValue(undefined);
      if (fault === 'short refund posting') {
        const post = ledger.postJournal;
        vi.spyOn(ledger, 'postJournal').mockImplementation((c, input) => {
          if (input.kind !== 'refund_settled' || !input.postings.some(p => p.amountMinor === 300)) return post(c, input);
          return post(c, { ...input, postings: input.postings.map(p => ({ ...p, amountMinor: Math.sign(p.amountMinor) * 299 })) });
        });
      }
      const { orderId } = await cancelChangedSale(300).finally(() => vi.restoreAllMocks());
      if (fault === 'processor debt') {
        expect((await sb.deps.pool.query(`SELECT amount_minor FROM maker_adjustments
          WHERE seller_order_id=$1 AND reason='unrecovered_processor_cost'`, [orderId])).rows).toEqual([{ amount_minor: -85 }]);
      }
      if (fault.endsWith('pending')) {
        expect((await sb.deps.pool.query('SELECT id FROM refund_reservations WHERE seller_order_id=$1 AND settled_at IS NULL',
          [orderId])).rowCount).toBe(1);
      }
      const collect = await issue();
      expect(await proof()).toBeNull();
      expect(await collect()).toMatchObject({ status: 'review' });
      expect(await schedule()).toBeNull();
      expect((await sb.deps.pool.query('SELECT 1 FROM subscription_allocations')).rows).toEqual([]);
    },
  );
});

describe('P06-12O · a paid discount before handover', () => {
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: jan }));
    await setupPayment(sb, buyer1);
  });
  afterEach(async () => { await sb.app.close(); });

  it('P06-12R · reports a missing activation and leaves the paid change for the worker', async () => {
    const { orderId } = await sale();
    const blocked = vi.spyOn(invoices, 'activateChange').mockResolvedValue('agreement_changed');
    try {
      await expect(discount(orderId)).rejects.toThrow('discount activation missing');
      expect(blocked).toHaveBeenCalledOnce();
    } finally { blocked.mockRestore(); }
    const { rows } = await sb.deps.pool.query(`
      SELECT r.state, s.state AS settlement,
        (SELECT count(*) FROM order_invoices WHERE seller_order_id=$1) AS invoices,
        (SELECT count(*) FROM maker_adjustments WHERE seller_order_id=$1) AS adjustments,
        (SELECT count(*) FROM journals WHERE seller_order_id=$1 AND kind='revision_applied') AS postings
      FROM order_revisions r JOIN revision_settlements s ON s.revision_id=r.id WHERE r.seller_order_id=$1`, [orderId]);
    expect(rows).toEqual([{ state: 'settling', settlement: 'succeeded', invoices: 0, adjustments: 0, postings: 0 }]);
  });

  it('funds renewal from other sales and releases only the discounted net after handover and 48 hours', async () => {
    const issue = await enroll();
    const first = await earn(await sale());
    const second = await earn(await sale());
    const waiting = await sale();
    await discount(waiting.orderId);
    const collect = await issue();
    expect(await schedule()).toBeNull(); // A fully funded renewal goes first.
    const result = await collect();
    expect(result).toMatchObject({ status: 'settled', eligibleMinor: 3024, remainingMinor: 1025,
      portions: [{ payableId: first, amountMinor: 1512 }, { payableId: second, amountMinor: 487 }] });
    expect(await collect()).toEqual(result);
    await earn(waiting);
    sb.clock.advance(48 * 3_600_000 - 1);
    expect(await proof()).toMatchObject({ eligibleMinor: 1025, portions: [{ payableId: second }] });
    sb.clock.advance(1);
    expect(await proof()).toMatchObject({ eligibleMinor: 2299, portions: [
      { payableId: second, amountMinor: 1025 }, { payableId: waiting.payableId, amountMinor: 1274 },
    ] });
  });

  it('P06-12R · Finance reserves only the 1025-cent remainder once while the discount waits for handover', async () => {
    const issue = await enroll();
    const first = await earn(await sale());
    const second = await sale();
    await earn(second);
    const waiting = await sale();
    await discount(waiting.orderId);
    const collect = await issue();
    const fake = new FakePayoutProvider(sb.fake.account);
    fake.beforeDispatch = vi.fn(async () => {});
    const finance = sandboxBatchPayouts(sb.deps, fake);
    const reserve = () => finance.scheduleWithResiduals(founderA, scope, runDate);
    expect(await reserve()).toBeNull();
    const receipt = await collect();
    expect(receipt).toMatchObject({ status: 'settled', eligibleMinor: 3024, remainingMinor: 1025,
      portions: [{ payableId: first, amountMinor: 1512 }, { payableId: second.payableId, amountMinor: 487 }] });
    if (receipt.status !== 'settled') throw Error(receipt.status);

    const db = sb.deps.pool;
    const { rows: allocations } = await db.query(`SELECT id, settlement_id, payable_id, offset_minor, amount_minor
      FROM subscription_allocations ORDER BY amount_minor DESC`);
    expect(allocations).toEqual([
      { id: expect.any(String), settlement_id: receipt.settlementId, payable_id: first, offset_minor: 0, amount_minor: 1512 },
      { id: expect.any(String), settlement_id: receipt.settlementId, payable_id: second.payableId, offset_minor: 0, amount_minor: 487 },
    ]);
    const ids = [allocations[1].id];
    const view = await tx(c => inspectSubscriptionPayout(c, scope, runDate, () => sb.clock.now(), sb.fake.account));
    expect(view).toMatchObject({ availableMinor: 1025, requiresReview: false, adjustments: [],
      available: [{ payableId: second.payableId, amountMinor: 1025, availabilityRef: second.availabilityRef, subscriptionAllocationIds: ids }] });
    expect(view.lines).toContainEqual(expect.objectContaining({ payableId: waiting.payableId, state: 'pending' }));

    const [batch, replay] = await Promise.all([reserve(), reserve()]);
    expect(batch).toMatchObject({ state: 'scheduled', runDate, version: 'weekly1', netMinor: 1025, offsetMinor: 0 });
    expect(replay).toEqual(batch);
    expect(await reserve()).toEqual(batch);
    expect(await collect()).toEqual(receipt);
    expect((await db.query(`SELECT b.id, b.item_count, b.net_minor, c.account FROM payout_batches b
      LEFT JOIN payout_batch_bindings k ON k.batch_id=b.id LEFT JOIN payout_subscription_checks c ON c.batch_id=k.batch_id`)).rows)
      .toEqual([{ id: batch!.batchId, item_count: 1, net_minor: 1025, account: sb.fake.account }]);
    expect((await db.query(`SELECT batch_id, position, payable_id, availability_ref, adjustment_id,
      amount_minor, subscription_allocation_ids FROM payout_items`)).rows).toEqual([{
      batch_id: batch!.batchId, position: 1, payable_id: second.payableId, availability_ref: second.availabilityRef,
      adjustment_id: null, amount_minor: 1025, subscription_allocation_ids: ids,
    }]);
    expect(await proof()).toMatchObject({ eligibleMinor: 0, portions: [] });
    expect((await db.query('SELECT 1 FROM payout_execution_commands')).rows).toEqual([]);
    expect(fake.beforeDispatch).not.toHaveBeenCalled();
  });

  it('leaves an underfunded renewal short and schedules the independent whole sale', async () => {
    const issue = await enroll();
    const payableId = await earn(await sale());
    const { orderId } = await sale();
    await discount(orderId);
    const collect = await issue();
    const maker = await api(sb, makerA, 'GET', '/v1/maker/payouts');
    const finance = await api(sb, founderA, 'GET', `/v1/ops/markets/${marketId}/makers/${makerId}/payouts`);
    for (const page of [MakerPayouts.parse(maker.body), FinancePayouts.parse(finance.body)]) {
      expect(page).toMatchObject({ availableMinor: 1512, scheduleReason: null,
        adjustments: [{ orderId, amountMinor: -238, includedInPreview: false }] });
      expect(page.lines).toContainEqual(expect.objectContaining({ orderId, state: 'pending' }));
    }
    expect(await collect()).toMatchObject({ status: 'short', eligibleMinor: 1512, shortfallMinor: 487 });
    expect(await tx(c => inspectPayout(c, scope, runDate, () => sb.clock.now(), sb.fake.account)))
      .toMatchObject({ requiresReview: false, availableMinor: 1512, adjustments: [] });
    expect(await schedule()).toMatchObject({ netMinor: 1512 });
    expect((await sb.deps.pool.query('SELECT payable_id,adjustment_id FROM payout_items')).rows)
      .toEqual([{ payable_id: payableId, adjustment_id: null }]);
    expect((await sb.deps.pool.query('SELECT 1 FROM subscription_allocations')).rows).toEqual([]);
  });

  it('requires current confirmation, the scoped capture and a timely activation against the linked refund', async () => {
    await earn(await sale());
    const { orderId } = await sale();
    await discount(orderId);
    sb.clock.advance(48 * 3_600_000);
    expect(await proof()).toMatchObject({ eligibleMinor: 1512 });
    expect(await tx(c => subscriptionResiduals(c, scope, sb.clock, 'other_fake_account'))).toBeNull();
    await tx(async c => {
      for (const mismatch of [
        "UPDATE seller_orders SET payment_status='unknown' WHERE id=$1",
        "UPDATE seller_orders SET cancel_requested_at=confirmed_at WHERE id=$1",
        `UPDATE order_revisions r SET resolved_at=s.settled_at-interval '1 millisecond' FROM revision_settlements s
          WHERE s.revision_id=r.id AND r.seller_order_id=$1`,
        "UPDATE revision_settlements SET evidence='{}' WHERE seller_order_id=$1",
      ]) {
        await c.query('SAVEPOINT mismatch');
        expect((await c.query(mismatch, [orderId])).rowCount).toBe(1);
        expect(await subscriptionResiduals(c, scope, sb.clock, sb.fake.account), mismatch).toBeNull();
        await c.query('ROLLBACK TO SAVEPOINT mismatch');
      }
    });
  });

  it.each(['short refund', 'empty refund', 'wrong obligation account'] as const)(
    'keeps a balanced but incorrect journal in review (%s)', async fault => {
      const issue = await enroll();
      await earn(await sale());
      const { orderId } = await sale();
      // Write the fault once through the real journal writer. The ledger seals
      // these balanced postings at commit, before any earnings reader runs.
      const kind = fault === 'wrong obligation account' ? 'revision_reduction' : 'refund_settled';
      const write = ledger.postJournal;
      const writer = vi.spyOn(ledger, 'postJournal').mockImplementation((c, input) => {
        if (input.kind !== kind || input.sellerOrderId !== orderId) return write(c, input);
        const postings = fault === 'empty refund' ? [] : input.postings.map(line => fault === 'short refund'
          ? { ...line, amountMinor: Math.sign(line.amountMinor) * 299 }
          : { ...line, account: line.account === ACCOUNTS.refundObligation ? ACCOUNTS.serviceFeeRevenue : line.account });
        return write(c, { ...input, postings });
      });
      try {
        await discount(orderId);
      } finally { writer.mockRestore(); }
      const { rows } = await sb.deps.pool.query(`SELECT j.posting_count, p.account, p.amount_minor::int AS credit
        FROM journals j LEFT JOIN postings p ON p.journal_id=j.id AND p.amount_minor<0
        WHERE j.kind=$1 AND j.seller_order_id=$2`, [kind, orderId]);
      expect(rows).toEqual([fault === 'empty refund' ? { posting_count: 0, account: null, credit: null }
        : fault === 'short refund' ? { posting_count: 2, account: ACCOUNTS.processorClearing, credit: -299 }
        : { posting_count: 2, account: ACCOUNTS.serviceFeeRevenue, credit: -300 }]);
      const collect = await issue();
      expect(await proof()).toBeNull();
      expect(await collect()).toMatchObject({ status: 'review' });
      expect(await schedule()).toBeNull();
    },
  );

  it('keeps a reserved batch verifiable with no free balance, then stops on a payment exception', async () => {
    const issue = await enroll();
    await earn(await sale());
    const second = await earn(await sale());
    const whole = await earn(await sale());
    const collect = await issue();
    expect(await collect()).toMatchObject({ status: 'settled', remainingMinor: 2537 });
    await tx(c => recordPayoutSignal(c, scope, { kind: 'hold', payableId: second, reference: randomUUID(),
      reason: 'synthetic review', observedAt: sb.clock.now() }));
    const batch = await schedule();
    expect(batch).toMatchObject({ netMinor: 1512 });
    expect((await sb.deps.pool.query('SELECT payable_id FROM payout_items')).rows).toEqual([{ payable_id: whole }]);
    const verify = () => tx(c => verifyDispatchEvidence(c, batch!.batchId, sb.fake.account, sb.clock));
    const { orderId } = await sale();
    await discount(orderId);
    await verify();
    expect(await proof()).toMatchObject({ eligibleMinor: 0, portions: [] });
    await sb.deps.pool.query(`INSERT INTO payment_reconciliation_exceptions(exception_key,provider,provider_account,
      environment,provider_object_id,seller_order_id,reason,opened_at) VALUES($1,'fake',$2,'test','unknown',$3,'verify',$4)`,
    [randomUUID(), sb.fake.account, orderId, sb.clock.now()]);
    await expect(verify()).rejects.toThrow('payout_subscription_changed');
    expect(await proof()).toBeNull();
    expect((await sb.deps.pool.query('SELECT 1 FROM payout_execution_commands')).rows).toEqual([]);
  });
});
