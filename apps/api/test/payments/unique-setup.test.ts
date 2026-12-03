import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { getAvailability } from '../../src/modules/inventory/stock';
import { ACCOUNTS } from '../../src/modules/ledger/journals';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { FakeClock } from '../../src/platform/clock';
import {
  accept, api, checkoutOne, createSandbox, deliverEvent, drain, getOrderAs, releaseToMaker, setupPayment,
  type ApiResponse, type Sandbox,
} from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedWorld } from '../../src/sandbox/seed';
import { resetDb, testPool } from '../helpers/db';

const { buyer1, buyer2, makerA } = SANDBOX_IDS.people;
const brownies = { makerId: CATALOG_IDS.makers.a, listingVersionId: CATALOG_IDS.versions.brownies, expectedTotalMinor: 2120 };
const demoTime = '2026-12-07T20:00:00.000Z';

function response<T>(reply: ApiResponse<T>, status = 200): T {
  expect(reply.status).toBe(status);
  expect(reply.body).toBeDefined();
  return reply.body!;
}

async function setupCard(sb: Sandbox, buyer: string) {
  return response(await api<{ setupId: string; customerRef: string }>(sb, buyer, 'POST', '/v1/payment-methods/setup'));
}

const complete = (sb: Sandbox, buyer: string, setupId: string) =>
  api<{ paymentMethodRef: string }>(sb, buyer, 'POST', '/v1/payment-methods/complete', { setupId });

describe('owned API checkout with unique fake setup references', () => {
  let sb: Sandbox;

  beforeEach(async () => {
    const pool = await testPool();
    await resetDb(pool);
    await withTx(pool, seedWorld);
    const clock = new FakeClock(demoTime);
    sb = await createSandbox({ pool, clock, fake: new FakePaymentProvider({ uniquePaymentMethodRefs: true, now: () => clock.now() }) });
  });

  afterEach(async () => { await sb?.app.close(); });

  it('replays completion for the correct buyers and persists distinct, correctly owned methods', async () => {
    const first = await setupCard(sb, buyer1);
    const second = await setupCard(sb, buyer2);
    expect(first.customerRef).not.toBe(second.customerRef);
    expect(first.setupId).not.toBe(second.setupId);
    const foreign = await complete(sb, buyer2, first.setupId);
    expect(foreign).toMatchObject({ status: 422, body: { error: { code: 'payment_setup_not_owned' } } });
    const one = response(await complete(sb, buyer1, first.setupId));
    const two = response(await complete(sb, buyer2, second.setupId));
    expect(one.paymentMethodRef).not.toBe(two.paymentMethodRef);
    expect(response(await complete(sb, buyer1, first.setupId))).toEqual(one);
    expect(response(await complete(sb, buyer2, second.setupId))).toEqual(two);
    const { rows } = await sb.deps.pool.query(`SELECT person_id AS "personId", customer_ref AS "customerRef",
      payment_method_ref AS "paymentMethodRef", default_payment_method_ref AS "defaultRef"
      FROM payment_methods JOIN payment_customers USING (person_id) ORDER BY person_id`);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      { personId: buyer1, customerRef: first.customerRef, paymentMethodRef: one.paymentMethodRef, defaultRef: one.paymentMethodRef },
      { personId: buyer2, customerRef: second.customerRef, paymentMethodRef: two.paymentMethodRef, defaultRef: two.paymentMethodRef },
    ]));
  });

  it('rejects another server instance’s setup even with the same buyer and internal setup number', async () => {
    const first = await setupCard(sb, buyer1);
    const { clock } = sb;
    const secondApp = await createSandbox({ pool: sb.deps.pool, clock,
      fake: new FakePaymentProvider({ uniquePaymentMethodRefs: true, now: () => clock.now() }) });
    try {
      const second = await setupCard(secondApp, buyer1);
      expect(second.customerRef).toBe(first.customerRef);
      const { rows: [identity] } = await sb.deps.pool.query(`SELECT count(DISTINCT provider_instance_id) AS instances,
        count(DISTINCT provider_setup_id) AS "internalNumbers" FROM fake_payment_setups WHERE person_id = $1`, [buyer1]);
      expect(identity).toEqual({ instances: 2, internalNumbers: 1 });
      expect(await complete(secondApp, buyer1, first.setupId)).toMatchObject({
        status: 422, body: { error: { code: 'payment_setup_not_owned' } },
      });
      expect(await complete(sb, buyer1, second.setupId)).toMatchObject({
        status: 422, body: { error: { code: 'payment_setup_not_owned' } },
      });
      expect((await sb.deps.pool.query('SELECT count(*) AS n FROM payment_methods')).rows[0].n).toBe(0);
      expect(response(await complete(sb, buyer1, first.setupId)).paymentMethodRef)
        .not.toBe(response(await complete(secondApp, buyer1, second.setupId)).paymentMethodRef);
    } finally {
      await secondApp.app.close();
    }
  });

  it('refuses a foreign payment method before any claim and later captures the owner’s checkout once', async () => {
    const foreign = await setupPayment(sb, buyer1);
    const owned = await setupPayment(sb, buyer2);
    expect(foreign).not.toBe(owned);
    const { pool } = sb.deps;
    expect(await checkoutOne(sb, buyer2, { ...brownies, paymentMethodRef: foreign })).toMatchObject({
      status: 422, body: { error: { code: 'payment_method_not_owned' } },
    });
    const moneyAndStock = () => pool.query(`SELECT (SELECT count(*) FROM checkout_sessions) AS sessions,
      (SELECT count(*) FROM seller_orders) AS orders, (SELECT count(*) FROM payment_attempts) AS attempts,
      (SELECT count(*) FROM journals WHERE kind='capture') AS captures, (SELECT count(*) FROM payables) AS payables,
      (SELECT count(*) FROM stock_movements WHERE kind='sale_commit') AS sales`);
    expect((await moneyAndStock()).rows[0]).toEqual({ sessions: 0, orders: 0, attempts: 0, captures: 0, payables: 0, sales: 0 });
    expect((await pool.query('SELECT count(*) AS n FROM journals')).rows[0].n).toBe(0);
    expect(sb.fake.calls.createCharge).toEqual([]);
    expect(await getAvailability(pool, CATALOG_IDS.listings.brownies)).toMatchObject({ onHand: 1, held: 0, available: 1 });

    const order = response(await checkoutOne(sb, buyer2, { ...brownies, paymentMethodRef: owned }), 201).orders[0];
    await releaseToMaker(sb);
    sb.fake.scriptCharges('processing');
    response(await accept(sb, makerA, order.sellerOrderId), 202);
    await drain(sb);
    const { rows: [attempt] } = await pool.query(`SELECT provider_object_id AS "objectId", payment_method_ref AS "methodRef",
      status, amount_minor AS "amountMinor" FROM payment_attempts WHERE seller_order_id = $1`, [order.sellerOrderId]);
    expect(attempt).toMatchObject({ objectId: expect.any(String), methodRef: owned, status: 'processing', amountMinor: 2120 });
    sb.fake.settleCharge(attempt.objectId, 'succeeded');
    expect(await deliverEvent(sb, 'charge.updated', attempt.objectId)).toMatchObject({ status: 200, body: { duplicate: false } });
    await drain(sb);
    expect(response(await getOrderAs(sb, buyer2, order.sellerOrderId))).toMatchObject({
      status: 'confirmed', paymentStatus: 'succeeded', totals: { totalMinor: 2120 },
    });
    expect(sb.fake.calls.createCharge).toMatchObject([{ paymentMethodRef: owned, amountMinor: 2120, currency: 'USD' }]);
    expect((await moneyAndStock()).rows[0]).toEqual({ sessions: 1, orders: 1, attempts: 1, captures: 1, payables: 1, sales: 1 });
    expect((await pool.query(`SELECT p.amount_minor AS "amountMinor" FROM journals j JOIN postings p ON p.journal_id=j.id
      WHERE j.kind='capture' AND j.seller_order_id=$1 AND j.provider_ref=$2 AND p.account=$3`,
      [order.sellerOrderId, attempt.objectId, ACCOUNTS.processorClearing])).rows).toEqual([{ amountMinor: 2120 }]);
    expect(response(await api(sb, makerA, 'GET', '/v1/maker/statement')).lines).toMatchObject([{
      sellerOrderId: order.sellerOrderId, payableMinor: 1680, payableStatus: 'pending', eligibleAt: null,
    }]);
  });
});
