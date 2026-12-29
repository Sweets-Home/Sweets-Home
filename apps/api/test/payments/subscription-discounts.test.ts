import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Tx } from '../../src/db/pool';
import { ACCOUNTS, postJournal } from '../../src/modules/ledger/journals';
import { recordPayoutSignal } from '../../src/modules/ledger/payouts';
import { sources } from '../../src/modules/ledger/payouts/eligibility';
import { subscriptionEarnings, subscriptionResiduals } from '../../src/modules/ledger/payouts/subscription-earnings';
import { applyRecovery } from '../../src/modules/ledger/recovery';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../src/modules/markets/subscription-quotes';
import { lockOrder } from '../../src/modules/orders/repo';
import {
  acceptSubscriptionQuote, collectRenewalEarnings, confirmSubscriptionFunding, enrollSubscription,
  materializeRenewal, previewSubscriptionFunding,
} from '../../src/modules/payments/subscriptions';
import { queueSettlement } from '../../src/modules/payments/revision-settlement';
import { FakeClock } from '../../src/platform/clock';
import { accept, api, drain, placeConfirmedOrder, releaseToMaker, setupPayment, type ApiResponse, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { makerA, buyer1, buyer2, founderA, founderB } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const makerId = C.makers.a;
const scope = { makerId, marketId, currency: 'USD' };
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const policy = { agreementVersion: 'v1', quote: { taxBps: 0, ttlMs: 300_000, version: 'test' } };
let sb: Sandbox;
let clock: FakeClock;
const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(sb.deps.pool, fn);
const earnings = () => tx(c => subscriptionEarnings(c, scope, clock, sb.fake.account));
const proof = () => tx(c => subscriptionResiduals(c, scope, clock, sb.fake.account));

async function renewal() {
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
  clock.set(feb);
  const bill = await tx(c => materializeRenewal(c, agreementId, new Date(feb), clock, policy));
  if (bill.status !== 'issued') throw Error(bill.status);
  return () => tx(c => collectRenewalEarnings(c, bill.invoiceId, clock, policy, sb.fake.account));
}

async function ok<T>(result: Promise<ApiResponse<T>>, status = 200) {
  const response = await result;
  expect(response.status, JSON.stringify(response.body)).toBe(status);
  return response.body;
}

const box = (buyer: string) => placeConfirmedOrder(sb, buyer, {
  makerId, makerPersonId: makerA, listingVersionId: C.versions.maamoul, expectedTotalMinor: 1908,
});

async function agree(orderId: string, deltaMinor = -300) {
  const base = `/v1/orders/${orderId}`;
  const { changeId } = await ok(api(sb, buyer1, 'POST', base + '/changes', { expectedVersion: 1, note: 'Synthetic change' }), 201);
  const { revisionId, version } = await ok(api(sb, makerA, 'POST', base + '/revisions', { expectedVersion: 1, changeId, deltaMinor }), 201);
  for (const actor of [buyer1, makerA]) {
    await ok(api(sb, actor, 'POST', base + '/revisions/' + revisionId + '/votes', { expectedVersion: version, decision: 'approve' }));
  }
  // The process stops before the change takes effect, until `applyChange` asks for it: its own wake-up is lost.
  const { rows: [{ id }] } = await sb.deps.pool.query('SELECT id FROM revision_settlements WHERE revision_id=$1', [revisionId]);
  await tx(c => queueSettlement(c, { id, orderId }, 'activate', sb.clock.now(), sb.clock.now()));
  await sb.deps.pool.query("UPDATE jobs SET status='done' WHERE operation_key=$1", [`revision.settle:${id}:activate`]);
  await drain(sb); // the money moves before the handover, so the split is a step of its own
}
/** The wake-up at the end of the order is lost too, so a discount that was paid back is not posted yet. */
const stopBeforePosting = (orderId: string) => sb.deps.pool.query(
  "UPDATE jobs SET status='done' WHERE status='ready' AND operation_key LIKE 'revision.settle:%:order:%' AND payload->>'orderId'=$1", [orderId]);

async function earn(orderId: string, buyer: string) {
  const { code } = await ok(api(sb, buyer, 'GET', `/v1/orders/${orderId}/handoff-code`));
  await ok(api(sb, makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code }));
  await stopBeforePosting(orderId);
  await drain(sb);
  const { rows: [sale] } = await sb.deps.pool.query('SELECT id,amount_minor FROM payables WHERE seller_order_id=$1', [orderId]);
  expect(sale.amount_minor).toBe(1512);
  const payableId: string = sale.id;
  const availabilityRef = randomUUID();
  await tx(c => recordPayoutSignal(c, scope, { kind: 'available', payableId, reference: availabilityRef,
    observedAt: sb.clock.now(), amountMinor: 1512 }));
  return { payableId, amountMinor: 1512, offsetMinor: 0, availabilityRef };
}

/** The real activation of P03-08. Returns its adjustment. */
async function applyChange(orderId: string, state: 'settling' | 'activated' = 'settling') {
  const { rows: [change] } = await sb.deps.pool.query(`SELECT r.id,s.id AS settlement,s.state FROM order_revisions r
    JOIN revision_settlements s ON s.revision_id=r.id WHERE r.seller_order_id=$1 AND r.state='settling'`, [orderId]);
  expect(change.state).toBe('succeeded');
  await tx(c => queueSettlement(c, { id: change.settlement, orderId }, 'asked', sb.clock.now(), sb.clock.now()));
  await drain(sb);
  expect((await sb.deps.pool.query('SELECT state FROM order_revisions WHERE id=$1', [change.id])).rows).toEqual([{ state }]);
  const { rows } = await sb.deps.pool.query('SELECT id FROM maker_adjustments WHERE adjustment_key=$1', ['revision-applied:' + change.id]);
  expect(rows).toHaveLength(1);
  return rows[0].id as string;
}

// Written by hand, only for what the real activation must never write. Each order in this fixture has just one
// $3 change, split into $2.38 maker, $0.45 commission and $0.17 service fee.
async function forgeChange(orderId: string, mode: 'wrongSplit' | 'unposted' | 'late') {
  return tx(async c => {
    await lockOrder(c, orderId);
    const { rows: [change] } = await c.query(`SELECT r.id,r.delta_minor,s.state FROM order_revisions r
      JOIN revision_settlements s ON s.revision_id=r.id WHERE r.seller_order_id=$1 AND r.state=$2`,
    [orderId, mode === 'late' ? 'activated' : 'settling']);
    expect(change.state).toBe('succeeded');
    expect(Math.abs(change.delta_minor)).toBe(300);
    const now = sb.clock.now();
    const sign = Math.sign(change.delta_minor);
    if (mode === 'unposted') {
      const { rows: [original] } = await c.query(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,
        customer_id,version,lines,currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,
        delta_minor,issued_at,created_at) VALUES($1,$2,$3,$4,1,'[]','USD',1800,108,0,0,1908,0,$5,$5) RETURNING id`,
      [orderId, makerId, marketId, buyer1, now]);
      await c.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
        VALUES($1,$2,$3,$4,1,$5,$5)`, [orderId, makerId, marketId, buyer1, now]);
      await c.query(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,revision_id,
        previous_invoice_id,original_invoice_id,lines,currency,net_product_minor,service_fee_minor,delivery_minor,
        tax_minor,total_minor,old_total_minor,delta_minor,issued_at,created_at)
        VALUES($1,$2,$3,$4,2,$5,$6,$6,'[]','USD',$7,$8,0,0,$9,1908,$10,$11,$11)`,
      [orderId, makerId, marketId, buyer1, change.id, original.id, 1800 + sign * 283, 108 + sign * 17,
        1908 + change.delta_minor, change.delta_minor, now]);
      await c.query('UPDATE order_agreements SET active_invoice_version=2,updated_at=$2 WHERE seller_order_id=$1', [orderId, now]);
      await c.query("UPDATE order_revisions SET state='activated',resolved_at=$2 WHERE id=$1", [change.id, now]);
      return;
    }
    const economicEventKey = 'revision-applied:' + change.id;
    const makerDelta = sign * (mode === 'wrongSplit' ? 237 : 238);
    const { journalId } = await postJournal(c, { economicEventKey, kind: 'revision_applied', sellerOrderId: orderId,
      currency: scope.currency, now, postings: [
        { account: ACCOUNTS.revisionUnapplied, amountMinor: change.delta_minor },
        { account: ACCOUNTS.makerPayable, ownerId: makerId, amountMinor: -makerDelta },
        { account: ACCOUNTS.commissionRevenue, amountMinor: makerDelta - sign * 283 },
        { account: ACCOUNTS.serviceFeeRevenue, amountMinor: -sign * 17 },
      ] });
    const { rows: [adjustment] } = await c.query(`INSERT INTO maker_adjustments
      (adjustment_key,maker_id,seller_order_id,currency,amount_minor,reason,journal_id,created_at)
      VALUES($1,$2,$3,'USD',$4,'order_change',$5,$6) RETURNING id`, [economicEventKey, makerId, orderId, makerDelta, journalId, now]);
    return adjustment.id as string;
  });
}

async function evidence(orderId: string) {
  const now = clock.now();
  return tx(c => sources(c, scope, [orderId], now, new Date(now.getTime() + 1)));
}

describe('P06-12G · subscription earnings after an order discount', () => {
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    clock = new FakeClock(jan);
    await setupPayment(sb, buyer1);
    await setupPayment(sb, buyer2);
  });
  afterEach(async () => { await sb.app.close(); });

  it('holds the unfinished sale, then deducts only its maker share once across collection and replay', async () => {
    const other = await earn(await box(buyer2), buyer2);
    const orderId = await box(buyer1);
    await agree(orderId);
    const sale = await earn(orderId, buyer1);
    const collect = await renewal();
    expect(await earnings()).toEqual({ eligibleMinor: 1512, portions: [other] });
    expect(await collect()).toMatchObject({ status: 'short', shortfallMinor: 487 });
    expect((await sb.deps.pool.query('SELECT id FROM subscription_allocations')).rows).toEqual([]);

    const id = await applyChange(orderId);
    expect((await evidence(orderId)).adjustments).toMatchObject([{ adjustmentId: id, backed: true, settledOrderChange: true }]);
    expect(await earnings()).toEqual({ eligibleMinor: 2786, portions: [other, { ...sale, amountMinor: 1274 }] });
    const result = await collect();
    expect(result).toMatchObject({ status: 'settled', eligibleMinor: 2786, remainingMinor: 787,
      portions: [other, { ...sale, amountMinor: 487 }] });
    expect(await collect()).toEqual(result);
    expect(await proof()).toMatchObject({ eligibleMinor: 787, portions: [{ ...sale, offsetMinor: 487, amountMinor: 787 }],
      residuals: [
        { payableId: other.payableId, grossMinor: 1512, allocatedMinor: 1512, deductedMinor: 0, residualMinor: 0, adjustmentIds: [] },
        { payableId: sale.payableId, grossMinor: 1512, allocatedMinor: 487, deductedMinor: 238, residualMinor: 787, adjustmentIds: [id] },
      ] });
    expect((await sb.deps.pool.query('SELECT id FROM subscription_allocations')).rows).toHaveLength(2);
    expect((await sb.deps.pool.query('SELECT 1 FROM payout_items')).rows).toEqual([]);
  });

  it.each([[-300, 1274], [300, 1512]])('counts %i cents of activated price change only when negative', async (delta, amountMinor) => {
    const orderId = await box(buyer1);
    await agree(orderId, delta);
    await drain(sb);
    const id = await applyChange(orderId, 'activated');
    if (delta < 0) expect(await earnings()).toBeNull();
    const sale = await earn(orderId, buyer1);
    expect((await evidence(orderId)).adjustments).toMatchObject([{ adjustmentId: id, settledOrderChange: true }]);
    expect(await earnings()).toEqual({ eligibleMinor: amountMinor, portions: [{ ...sale, amountMinor }] });
  });

  it('requires review if a late posting would overdraw an already allocated sale', async () => {
    const orderId = await box(buyer1);
    await agree(orderId);
    await drain(sb);
    // Simulate the historical gap in P03-FIX-6. The real writer must activate and post atomically.
    await forgeChange(orderId, 'unposted');
    const sale = await earn(orderId, buyer1);
    const other = await earn(await box(buyer2), buyer2);
    const collect = await renewal();
    expect(await collect()).toMatchObject({ status: 'settled', portions: [sale, { ...other, amountMinor: 487 }] });
    sb.clock.set(clock.now().toISOString());
    sb.clock.advance(1);
    clock.advance(1);
    const id = await forgeChange(orderId, 'late');
    expect((await evidence(orderId)).adjustments).toMatchObject([{ adjustmentId: id, amountMinor: -238, settledOrderChange: true }]);
    expect(await proof()).toBeNull();
  });

  it('keeps the entire scope in review for a balanced, backed posting one cent off the agreed split', async () => {
    await earn(await box(buyer2), buyer2);
    const orderId = await box(buyer1);
    await agree(orderId);
    await earn(orderId, buyer1);
    await forgeChange(orderId, 'wrongSplit');
    expect((await evidence(orderId)).adjustments).toMatchObject([{ backed: true, settledOrderChange: false }]);
    expect(await earnings()).toBeNull();
  });

  it('keeps an otherwise valid discount on a cancelled delivery in Finance review', async () => {
    await earn(await box(buyer2), buyer2);
    await ok(api(sb, makerA, 'PUT', '/v1/maker/fulfillment', {
      enabled: true, listingIds: [C.listings.maamoul], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45,
    }));
    const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
    const { offers } = await ok(api(sb, buyer1, 'POST', '/v1/checkout/preview', { marketId, sellers: [
      { makerId, lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }], fulfillment: { method: 'delivery', address } },
    ] }));
    const checkout = await ok(api(sb, buyer1, 'POST', '/v1/checkouts', { marketId, clientIntentId: randomUUID(),
      basketDigest: basketDigest(offers), offers: [{ offerId: offers[0].offerId, digest: offers[0].digest }] }), 201);
    const orderId: string = checkout.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    expect((await accept(sb, makerA, orderId)).status).toBe(202);
    await drain(sb);
    await agree(orderId);
    for (const [actor, action] of [[makerA, 'start-delivery'], [buyer1, 'cancel']]) {
      const { rows: [{ version }] } = await sb.deps.pool.query('SELECT version FROM seller_orders WHERE id=$1', [orderId]);
      await ok(api(sb, actor, 'POST', `/v1/orders/${orderId}/${action}`, { expectedVersion: version }));
    }
    await stopBeforePosting(orderId);
    await drain(sb);
    await applyChange(orderId);
    const { payables, adjustments } = await evidence(orderId);
    expect(payables).toMatchObject([{ status: 'reversed', handoff: false }]);
    expect(adjustments).toContainEqual(expect.objectContaining({ amountMinor: -238, settledOrderChange: true }));
    expect(await earnings()).toBeNull();
  });

  it('never shifts an open discount on an already paid sale to another payable', async () => {
    await earn(await box(buyer2), buyer2);
    const orderId = await box(buyer1);
    await agree(orderId);
    const { payableId } = await earn(orderId, buyer1);
    const { rows: [charge] } = await sb.deps.pool.query(
      "SELECT id,provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'", [orderId]);
    await tx(c => applyRecovery(c, { ...scope, sellerOrderId: orderId, paymentAttemptId: charge.id,
      account: sb.fake.account, chargeRef: charge.provider_object_id },
    { kind: 'paid', actor: founderA, id: 'payment', payableId, amountMinor: 1512, payoutMinor: 1512,
      payoutRef: 'paid_1', allocationRef: 'import_1', paidAt: clock.now().toISOString() }, () => clock.now()));
    sb.clock.set(clock.now().toISOString());
    sb.clock.advance(1);
    clock.advance(1);
    await applyChange(orderId);
    expect((await evidence(orderId)).adjustments).toMatchObject([{ backed: true, settledOrderChange: true }]);
    expect(await earnings()).toBeNull();
  });
});
