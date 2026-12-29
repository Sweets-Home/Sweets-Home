import { FinancePayouts, MakerPayouts } from '@sah/contracts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import * as ledger from '../../src/modules/ledger/journals';
import { inspectPayout, recordPayoutCycle, recordPayoutSignal, schedulePayout } from '../../src/modules/ledger/payouts';
import { verifyDispatchEvidence } from '../../src/modules/ledger/payouts/subscription-cycle';
import { subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import { lockOrder } from '../../src/modules/orders/repo';
import {
  acceptSubscriptionQuote, collectRenewalEarnings, confirmSubscriptionFunding, enrollSubscription,
  materializeRenewal, previewSubscriptionFunding,
} from '../../src/modules/payments/subscriptions';
import { api, drain, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { ACCOUNTS, postJournal } = ledger;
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
  await tx(c => recordPayoutSignal(c, scope, { kind: 'available', payableId, reference: randomUUID(),
    observedAt: sb.clock.now(), amountMinor: 1512 }));
  return { payableId, orderId };
}

async function earn(order: Awaited<ReturnType<typeof sale>>) {
  const base = '/v1/orders/' + order.orderId;
  const { body: { code } } = await api(sb, buyer1, 'GET', base + '/handoff-code');
  expect((await api(sb, makerA, 'POST', base + '/handoffs/code', { code })).status).toBe(200);
  return order.payableId;
}

// P03-FIX-6 fixture for the invoice and posting only, until P03-08 supplies the writer.
// The actual agreement, settlement and fake refund already run through the sandbox.
async function discount(orderId: string) {
  const base = '/v1/orders/' + orderId;
  const { body: { changeId } } = await api(sb, buyer1, 'POST', base + '/changes', { expectedVersion: 1, note: 'Synthetic' });
  const { body: { revisionId, version } } = await api(sb, makerA, 'POST', base + '/revisions', { expectedVersion: 1, changeId, deltaMinor: -300 });
  for (const actor of [buyer1, makerA]) {
    expect((await api(sb, actor, 'POST', base + '/revisions/' + revisionId + '/votes',
      { expectedVersion: version, decision: 'approve' })).status).toBe(200);
  }
  await drain(sb);
  await tx(async c => {
    await lockOrder(c, orderId);
    const { rows: [revision] } = await c.query(`SELECT r.state,s.state AS settlement FROM order_revisions r
      JOIN revision_settlements s ON s.revision_id=r.id WHERE r.id=$1`, [revisionId]);
    expect(revision.settlement).toBe('succeeded');
    if (revision.state === 'activated') return;
    expect(revision.state).toBe('settling');
    const now = sb.clock.now();
    const { rows: [original] } = await c.query(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,
      customer_id,version,lines,currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,
      delta_minor,issued_at,created_at) VALUES($1,$2,$3,$4,1,'[]','USD',1800,108,0,0,1908,0,$5,$5) RETURNING id`,
    [orderId, makerId, marketId, buyer1, now]);
    await c.query(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,revision_id,
      previous_invoice_id,original_invoice_id,lines,currency,net_product_minor,service_fee_minor,delivery_minor,
      tax_minor,total_minor,old_total_minor,delta_minor,issued_at,created_at)
      VALUES($1,$2,$3,$4,2,$5,$6,$6,'[]','USD',1517,91,0,0,1608,1908,-300,$7,$7)`,
    [orderId, makerId, marketId, buyer1, revisionId, original.id, now]);
    await c.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
      VALUES($1,$2,$3,$4,2,$5,$5)`, [orderId, makerId, marketId, buyer1, now]);
    await c.query("UPDATE order_revisions SET state='activated',resolved_at=$2 WHERE id=$1", [revisionId, now]);
    const economicEventKey = 'revision-applied:' + revisionId;
    const { journalId } = await postJournal(c, { economicEventKey, kind: 'revision_applied', sellerOrderId: orderId,
      currency: 'USD', now, postings: [
        { account: ACCOUNTS.revisionUnapplied, amountMinor: -300 },
        { account: ACCOUNTS.makerPayable, ownerId: makerId, amountMinor: 238 },
        { account: ACCOUNTS.commissionRevenue, amountMinor: 45 },
        { account: ACCOUNTS.serviceFeeRevenue, amountMinor: 17 },
      ] });
    await c.query(`INSERT INTO maker_adjustments(adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
      VALUES($1,$2,$3,'USD',-238,'order_change',$4,$5)`, [economicEventKey, makerId, orderId, journalId, now]);
  });
}

describe('P06-12O · a paid discount before handover', () => {
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: jan }));
    await setupPayment(sb, buyer1);
  });
  afterEach(async () => { await sb.app.close(); });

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
