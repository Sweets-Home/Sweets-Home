import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { applyRecovery, type RecoveryScope } from '../../../src/modules/ledger/recovery';
import { ProviderUnavailableError } from '../../../src/modules/payments/provider';
import { requestRefund } from '../../../src/modules/payments/refunds';
import { api, deliverEvent, drain, getOrderAs, placeConfirmedOrder, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P } = S;
const tenMinutes = 600_000;

describe('F6 • dispute at manual refund dispatch', () => {
  let sb: Sandbox;
  let scope: RecoveryScope;
  const dispute = () => withTx(sb.deps.pool, tx => applyRecovery(tx, scope, {
    id: 'case', actor: P.founderA, kind: 'dispute', disputeRef: 'dp_1', amountMinor: 2120,
    deadline: '2026-12-12T00:00:00Z', reason: 'not_received', evidenceRef: 'ev_1',
  }));
  const reserve = () => withTx(sb.deps.pool, tx => requestRefund(tx, {
    sellerOrderId: scope.sellerOrderId, attemptId: scope.paymentAttemptId, currency: scope.currency,
    amountMinor: 500, remedyKey: 'manual-500', reason: 'manual_refund', now: sb.clock.now(),
  }));
  const attempts = async () => (await sb.deps.pool.query(
    `SELECT r.id,r.status,r.operation_key,r.dispatched_at,r.provider_object_id,rr.settled_at
     FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id WHERE rr.payment_attempt_id=$1`,
    [scope.paymentAttemptId])).rows;
  const advance = async () => { sb.clock.advance(tenMinutes); await drain(sb); };

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
    const sellerOrderId = await placeConfirmedOrder(sb, P.buyer1, { makerId: C.makers.a, makerPersonId: P.makerA,
      listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, sellerOrderId);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${sellerOrderId}/handoffs/code`, { code })).status).toBe(200);
    const { rows: [charge] } = await sb.deps.pool.query(
      "SELECT id,provider_object_id FROM payment_attempts WHERE seller_order_id=$1 AND status='succeeded'", [sellerOrderId]);
    scope = { sellerOrderId, paymentAttemptId: charge.id, chargeRef: charge.provider_object_id, currency: 'USD',
      account: sb.fake.account, makerId: C.makers.a, marketId: S.markets.pilot };
  });
  afterEach(async () => { vi.restoreAllMocks(); await sb?.app.close(); });

  it.each(['first lookup', 'between retries', 'retry lookup'])('holds the original key when disputed during %s', async timing => {
    const { refundId } = await reserve();
    const lookup = sb.fake.retrievePayment.bind(sb.fake);
    const spy = vi.spyOn(sb.fake, 'retrievePayment');
    if (timing !== 'first lookup') {
      spy.mockRejectedValueOnce(new ProviderUnavailableError('synthetic interrupted preflight', 'not_dispatched'));
      await drain(sb);
      expect(sb.fake.calls.createRefund).toHaveLength(0);
    }
    if (timing === 'between retries') await dispute();
    else spy.mockImplementationOnce(async id => {
      const charge = await lookup(id);
      await dispute();
      return charge;
    });
    if (timing === 'first lookup') await drain(sb);
    else await advance();
    expect((await sb.deps.pool.query("SELECT event_id FROM payout_recovery_events")).rows).toEqual([{ event_id: 'case' }]);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    const original = await attempts();
    expect(original).toEqual([{ id: refundId, operation_key: 'refund.send:' + refundId, dispatched_at: expect.any(Date),
      status: 'processing', provider_object_id: null, settled_at: null }]);
    await advance();
    expect(await attempts()).toEqual(original);
    expect(sb.fake.calls.createRefund).toHaveLength(0);
    await withTx(sb.deps.pool, tx => applyRecovery(tx, scope, { id: 'decision', actor: P.founderA, kind: 'decision',
      disputeRef: 'dp_1', outcome: 'won', replaces: null, evidenceRef: 'result' }));
    await advance();
    expect(sb.fake.calls.createRefund).toMatchObject([{ operationKey: original[0].operation_key }]);
    expect(await attempts()).toMatchObject([{ id: refundId, status: 'settled', dispatched_at: original[0].dispatched_at }]);
  });

  it('holds an unknown send without replay and settles the verified event exactly once', async () => {
    sb.fake.scriptRefunds('lost_response');
    await reserve();
    await drain(sb);
    const original = await attempts();
    expect(original).toMatchObject([{ status: 'processing', provider_object_id: null }]);
    await dispute();
    await advance();
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    expect(await attempts()).toEqual(original);
    const entries = await sb.fake.listTransactions({ from: new Date(0), to: sb.clock.now() });
    const refund = entries.find(t => t.kind === 'refund')!;
    await deliverEvent(sb, 'refund.updated', refund.objectId);
    await drain(sb);
    await advance();
    expect(await attempts()).toMatchObject([{ status: 'settled', provider_object_id: refund.objectId }]);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
    expect((await sb.deps.pool.query("SELECT id FROM journals WHERE kind='refund_settled'")).rowCount).toBe(1);
  });

  it('continues retrieval of a known pending refund during a dispute', async () => {
    sb.fake.scriptRefunds('pending');
    await reserve();
    await drain(sb);
    const [pending] = await attempts();
    await dispute();
    sb.fake.settleRefund(pending.provider_object_id, 'succeeded');
    await advance();
    expect(await attempts()).toMatchObject([{ id: pending.id, status: 'settled' }]);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it('lets the independently owed missing-item worker settle during a dispute', async () => {
    await dispute();
    const lineId = (await getOrderAs(sb, P.buyer1, scope.sellerOrderId)).body.items[0].lineId;
    const owed = await api(sb, P.makerA, 'POST', `/v1/orders/${scope.sellerOrderId}/missing-items`, { lineId });
    expect(owed.status).toBe(200);
    await drain(sb);
    expect(await attempts()).toMatchObject([{ id: owed.body.refundId, status: 'settled' }]);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });
});
