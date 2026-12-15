import { randomUUID } from 'node:crypto';
import { withTx } from '../../../src/db/pool';
import { createPendingPayable, markPayableEarned } from '../../../src/modules/ledger/payables';
import { postCaptureJournal } from '../../../src/modules/ledger/postings';
import { confirmMissingItem } from '../../../src/modules/operations/remedies';
import { getOrder } from '../../../src/modules/orders/repo';
import { applyRefundSnapshot } from '../../../src/modules/payments/refunds';
import { setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';

const P = S.people;
const handoff = new Date('2026-11-29T15:00:00Z');
const now = new Date('2026-12-05T15:00:00Z');
export const finance = P.founderA;

// F1 with the two immutable lines already allocated. Use the real F7 missing-item
// workflow and F3 snapshot handler for the subsequent $10.60 settlement.
export async function sale(sb: Sandbox) {
  await setupPayment(sb, P.buyer1);
  const sellerOrderId = randomUUID();
  const paymentAttemptId = randomUUID();
  const chargeRef = 'charge_' + paymentAttemptId;
  const lineId = randomUUID();
  const marketId = S.markets.pilot;
  const makerId: string = C.makers.a;
  const account = sb.fake.account;
  const currency = 'USD';
  const scope = { sellerOrderId, paymentAttemptId, makerId, marketId, currency, chargeRef, account };
  const payableId = await withTx(sb.deps.pool, async tx => {
    const { rows: [session] } = await tx.query(
      `INSERT INTO checkout_sessions (customer_id, market_id, client_intent_id, body_digest, payment_method_ref,
        basket_digest, basket_contents_digest, status, created_at)
       VALUES ($1,$2,gen_random_uuid(),'fixture','pm_fake',repeat('a',64),repeat('b',64),'complete',$3) RETURNING id`,
      [P.buyer1, marketId, handoff]);
    await tx.query(
      `INSERT INTO seller_orders (id,session_id,market_id,maker_id,customer_id,method,status,payment_status,currency,
         net_product_minor,service_fee_minor,delivery_minor,total_minor,service_fee_bps,commission_bps,
         commission_minor,maker_payable_minor,pricing_policy_version,terms,buffer_ends_at,created_at,completed_at,response_deadline_at)
       VALUES ($1,$2,$3,$4,$5,'delivery','completed','succeeded','USD',4000,240,800,5040,600,1600,640,4160,
         'fixture','{}',$6,$6,$6,$6)`, [sellerOrderId, session.id, marketId, makerId, P.buyer1, handoff]);
    await tx.query(
      `INSERT INTO item_snapshots (id,seller_order_id,listing_id,listing_version_id,stock_item_id,title,quantity,
         unit_price_minor,gross_minor,discount_minor,net_minor,service_fee_minor,commission_minor,ingredients,allergens_declared,cross_contact)
       SELECT CASE WHEN n=1 THEN $1::uuid ELSE gen_random_uuid() END,$2,$3,$4,s.id,'tray',n,1000,
         n*1000,0,n*1000,n*60,n*160,'{}','{}','{}' FROM stock_items s CROSS JOIN (VALUES (1),(3)) AS l(n)
       WHERE s.listing_id=$3`, [lineId, sellerOrderId, C.listings.brownies, C.versions.brownies]);
    await tx.query(
      `INSERT INTO payment_attempts (id,seller_order_id,attempt_no,operation_key,provider,provider_account,
        environment,provider_object_id,customer_ref,payment_method_ref,amount_minor,currency,status,created_at,updated_at)
       SELECT $1,$2,1,$3,'fake',$4,'test',$3,customer_ref,'pm_fake',5040,'USD','succeeded',$5,$5
       FROM payment_customers WHERE person_id=$6`, [paymentAttemptId, sellerOrderId, chargeRef, account, handoff, P.buyer1]);
    const order = await getOrder(tx, sellerOrderId);
    await postCaptureJournal(tx, { order, attemptId: paymentAttemptId, providerRef: chargeRef, now: handoff });
    await createPendingPayable(tx, { order, now: handoff });
    await markPayableEarned(tx, { sellerOrderId, now: handoff });
    return (await tx.query('SELECT id FROM payables WHERE seller_order_id=$1', [sellerOrderId])).rows[0].id as string;
  });
  const { refundId } = await withTx(sb.deps.pool, tx =>
    confirmMissingItem(tx, P.makerA, () => now, { orderId: sellerOrderId, lineId }));
  const settle = () => withTx(sb.deps.pool, async tx => {
    const { rows: [r] } = await tx.query(
      "UPDATE refunds SET status='processing', dispatched_at=$1 WHERE id=$2 RETURNING operation_key", [now, refundId]);
    await applyRefundSnapshot(tx, { now, snapshot: {
      provider: 'fake', account, environment: 'test', amountMinor: 1060, currency,
      objectId: 'refund_' + refundId, status: 'succeeded', chargeObjectId: chargeRef,
      refundAttemptId: refundId, operationKey: r.operation_key, remedyKey: null,
    } });
  });
  return { scope, refundId, payableId, settle };
}
