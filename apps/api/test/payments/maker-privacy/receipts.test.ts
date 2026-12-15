import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accept, api, checkoutOne, deliverEvent, drain, getOrderAs, placeConfirmedOrder,
  releaseToMaker, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P } = S;
const market = { marketId: S.markets.pilot, currency: 'USD' };
const item = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };

describe('maker payment receipts', () => {
  let sb: Sandbox;
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
  });
  afterEach(async () => { await sb?.app.close(); });

  const complete = async (id: string) => {
    const { body } = await api(sb, P.buyer1, 'GET', `/v1/orders/${id}/handoff-code`);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code: body.code })).status).toBe(200);
  };
  const approve = async (kind: 'goodwill-credits' | 'manual-refunds', orderId: string, amountMinor: number) => {
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/' + kind,
      { orderId, amountMinor, reason: 'Synthetic receipt test' });
    expect(proposal.status).toBe(201);
    const { requestId, termsHash } = proposal.body;
    const decision = await api(sb, P.founderB, 'POST', `/v1/ops/approvals/${requestId}/decisions`,
      { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
  };
  const prepare = async (mixed: boolean) => {
    if (mixed) {
      const source = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA,
        listingVersionId: C.versions.maamoul, quantity: 2, expectedTotalMinor: 3816 });
      await complete(source);
      await approve('goodwill-credits', source, 500);
    }
    const checkout = await checkoutOne(sb, P.buyer1, item);
    expect(checkout.status).toBe(201);
    const id: string = checkout.body.orders[0].sellerOrderId;
    const hold = mixed && await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/credit/reserve`,
      { ...market, tender: 'mixed', amountMinor: 500 });
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, id)).status).toBe(202);
    if (hold) {
      expect(hold.status).toBe(200);
      const applied = await api(sb, P.founderA, 'POST', `/v1/ops/orders/${id}/credit/apply`,
        { ...market, reservationId: hold.body.reservationId });
      expect(applied.body.cashDueMinor).toBe(1620);
    }
    return id;
  };

  it.each([true, false])('keeps the buyer receipt private on maker cancel, detail and queue (mixed=%s)', async mixed => {
    const id = await prepare(mixed);
    await drain(sb);
    const maker = (await getOrderAs(sb, P.makerA, id)).body;
    const attempt = { attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: null, amountMinor: 2120 };
    const canceled = await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`,
      { expectedVersion: maker.version, reason: 'Synthetic outage', disposition: 'waste' });
    expect(canceled.status).toBe(200);
    await drain(sb);
    const refund = { amountMinor: 2120, reason: 'maker_canceled', status: 'settled', settledAt: expect.any(String) };
    const buyer = (await getOrderAs(sb, P.buyer1, id)).body;
    expect(buyer.payment).toEqual({
      attempts: [{ ...attempt, amountMinor: mixed ? 1620 : 2120, providerRef: expect.any(String) }],
      refunds: [mixed ? { ...refund, cardMinor: 1620, creditMinor: 500 } : refund],
    });
    expect(maker.payment).toEqual({ attempts: [attempt], refunds: [] });
    expect(canceled.body.payment).toEqual({
      attempts: [attempt], refunds: [{ ...refund, status: 'due', settledAt: null }],
    });
    const settled = { attempts: [attempt], refunds: [refund] };
    expect((await getOrderAs(sb, P.makerA, id)).body.payment).toEqual(settled);
    const queue = await api(sb, P.makerA, 'GET', '/v1/maker/orders');
    expect(queue.body.orders.find((o: { id: string }) => o.id === id).payment).toEqual(settled);
  });

  it('retains retry history and exact partial remedies without revealing either funding source', async () => {
    const id = await prepare(true);
    sb.fake.scriptCharges('fail', 'succeed');
    await drain(sb);
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/payment-retry`, {})).status).toBe(202);
    await drain(sb);
    await complete(id);
    await approve('manual-refunds', id, 1700);
    sb.clock.advance(1000);
    await approve('manual-refunds', id, 420);
    const buyer = (await getOrderAs(sb, P.buyer1, id)).body.payment;
    expect(buyer.attempts).toMatchObject([
      { attemptNo: 1, status: 'definite_failure', amountMinor: 1620 },
      { attemptNo: 2, status: 'succeeded', amountMinor: 1620 },
    ]);
    expect(buyer.refunds).toMatchObject([
      { amountMinor: 1700, cardMinor: 1620, creditMinor: 80 },
      { amountMinor: 420, cardMinor: 0, creditMinor: 420 },
    ]);
    const maker = (await getOrderAs(sb, P.makerA, id)).body.payment;
    expect(maker.attempts).toEqual([
      { ...buyer.attempts[0], providerRef: null, amountMinor: 2120 },
      { ...buyer.attempts[1], providerRef: null, amountMinor: 2120 },
    ]);
    const common = { reason: 'manual_refund', status: 'settled', settledAt: expect.any(String) };
    expect(maker.refunds).toEqual([{ ...common, amountMinor: 1700 }, { ...common, amountMinor: 420 }]);
  });

  it.each([true, false])('keeps an unfulfilled late capture and its card-only return buyer-only (mixed=%s)', async mixed => {
    const id = await prepare(mixed);
    sb.fake.scriptCharges('processing');
    await drain(sb);
    const pending = (await getOrderAs(sb, P.buyer1, id)).body;
    expect((await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: pending.version })).status).toBe(200);
    const ref = pending.payment.attempts[0].providerRef;
    sb.fake.settleCharge(ref, 'succeeded');
    await deliverEvent(sb, 'charge.updated', ref);
    await drain(sb);
    const amountMinor = mixed ? 1620 : 2120;
    expect((await getOrderAs(sb, P.buyer1, id)).body.payment).toMatchObject({
      attempts: [{ providerRef: ref, status: 'succeeded', amountMinor }],
      refunds: [{ status: 'settled', reason: 'canceled_during_payment', amountMinor }],
    });
    expect((await getOrderAs(sb, P.makerA, id)).body).toMatchObject({
      status: 'canceled', cancelReason: 'customer_free_cancel', payment: { attempts: [], refunds: [] },
    });
  });
});
