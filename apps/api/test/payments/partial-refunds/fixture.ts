import { randomUUID } from 'node:crypto';
import { priceSellerOrder } from '@sah/domain';
import { expect } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { addStock, reserveStock } from '../../../src/modules/inventory/stock';
import { bindSyntheticTax } from '../../../src/modules/operations/partial-refunds/tax';
import { accept, api, drain, getOrderAs, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS, STOCK_IDS } from '../../../src/sandbox/seed';

const { people: P, markets: M } = SANDBOX_IDS;
const F2 = [{ unitPriceMinor: 1000, quantity: 4, productTaxMinor: 240 }];
type Item = { unitPriceMinor: number; quantity: number; productTaxMinor?: number; feeTaxMinor?: number };

// Checkout uses zero tax. Construct an explicit synthetic admission before the real acceptance,
// provider capture, dispatch, verified handoff and settlement flows. Never mutate a captured sale.
export async function prepare(sb: Sandbox, items: Item[] = F2, discount = 0, deliveryTaxMinor = 0, deliveryMinor = 800) {
  const now = sb.clock.now();
  const method = await setupPayment(sb, P.buyer1);
  const orderId = randomUUID();
  const lines = items.map(item => ({ ...item, lineId: randomUUID() }));
  const tax = { orderId, policyVersion: 'synthetic-f2-v1', deliveryTaxMinor, lines: lines.map(
    ({ lineId, productTaxMinor = 0, feeTaxMinor = 0 }) => ({ lineId, productTaxMinor, feeTaxMinor })) };
  const taxMinor = tax.lines.reduce((n, l) => n + l.productTaxMinor + l.feeTaxMinor, deliveryTaxMinor);
  const price = priceSellerOrder({ lines, orderDiscountMinor: discount, commissionBps: 1600,
    serviceFeeBps: 600, taxMinor, deliveryMinor });
  const catalog = ['brownies', 'maamoul'] as const;
  await withTx(sb.deps.pool, async tx => {
    const { rows: [session] } = await tx.query(
      `INSERT INTO checkout_sessions(customer_id, market_id, client_intent_id, body_digest, payment_method_ref,
        basket_digest, basket_contents_digest, status, created_at)
       VALUES ($1,$2,$3,'synthetic-tax',$4,repeat('a',64),repeat('b',64),'complete',$5) RETURNING id`,
      [P.buyer1, M.pilot, randomUUID(), method, now]);
    await tx.query(
      `INSERT INTO seller_orders (id,session_id,market_id,maker_id,customer_id,method,status,currency,
        net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,service_fee_bps,commission_bps,
        commission_minor,maker_payable_minor,pricing_policy_version,terms,buffer_ends_at,response_deadline_at,created_at)
       VALUES ($1,$2,$3,$4,$5,'delivery','maker_pending','USD',$6,$7,$8,$9,$10,600,1600,$11,$12,'synthetic-tax',
        '{}',$13,$13::timestamptz + interval '1 hour',$13)`,
      [orderId, session.id, M.pilot, C.makers.a, P.buyer1, price.netProductMinor, price.serviceFeeMinor, deliveryMinor,
        taxMinor, price.totalMinor, price.commissionMinor, price.makerPayableMinor, now]);
    for (const [i, priced] of price.lines.entries()) {
      const { quantity, unitPriceMinor } = lines[i];
      const key = catalog[i];
      await addStock(tx, { personId: P.makerA, grants: [] }, {
        listingId: C.listings[key], quantity, reason: 'synthetic F2 sale', now,
      });
      await tx.query(
        `INSERT INTO item_snapshots (id,seller_order_id,listing_id,listing_version_id,stock_item_id,title,quantity,
          unit_price_minor,gross_minor,discount_minor,net_minor,service_fee_minor,commission_minor,ingredients,
          allergens_declared,cross_contact) VALUES ($1,$2,$3,$4,$5,'Synthetic tray',$6,$7,$8,$9,$10,$11,$12,'{}','{}','{}')`,
        [priced.lineId, orderId, C.listings[key], C.versions[key], STOCK_IDS[key], quantity, unitPriceMinor,
          priced.grossMinor, priced.discountMinor, priced.netMinor, priced.serviceFeeMinor, priced.commissionMinor]);
    }
    await reserveStock(tx, { sellerOrderId: orderId, now, items: lines.map(({ quantity }, i) =>
      ({ stockItemId: STOCK_IDS[catalog[i]], quantity })) });
  });

  const bind = (input = tax, config = sb.deps.config) => withTx(sb.deps.pool, tx => bindSyntheticTax(tx, config, input));
  const complete = async (withTax = true) => {
    if (withTax && taxMinor) await bind();
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    const maker = (await getOrderAs(sb, P.makerA, orderId)).body;
    expect(maker.status).toBe('confirmed');
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: maker.version })).status).toBe(200);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code })).status).toBe(200);
  };
  return { orderId, lineId: lines[0].lineId, lines, price, tax, bind, complete };
}
