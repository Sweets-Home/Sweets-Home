import { z } from 'zod';
import type { Config } from '../../../config';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import { lockOrder, type OrderRow } from '../../orders/repo';
import { uuid } from '../../orders/validation';

type Environment = Pick<Config, 'APP_ENV' | 'PAYMENT_PROVIDER'>;
const minor = z.number().int().nonnegative().max(2_147_483_647);
const binding = z.strictObject({
  orderId: uuid, policyVersion: z.string().trim().min(1).max(100).refine(s => !s.includes('\0')),
  deliveryTaxMinor: minor,
  lines: z.array(z.strictObject({ lineId: uuid, productTaxMinor: minor, feeTaxMinor: minor })).min(1),
});
type Binding = z.infer<typeof binding>;

function testOnly(config: Environment | undefined) {
  if (config?.APP_ENV !== 'test' || config.PAYMENT_PROVIDER !== 'fake') throw err.forbidden('synthetic_tax_test_only');
}

async function validate(tx: Tx, order: OrderRow, taxes: Binding) {
  const { rows } = await tx.query<{ id: string; product: number; fee: number }>(
    'SELECT id, net_minor AS product, service_fee_minor AS fee FROM item_snapshots WHERE seller_order_id = $1',
    [order.id]);
  const snapshot = new Map(rows.map(line => [line.id, line]));
  let total = BigInt(taxes.deliveryTaxMinor);
  for (const tax of taxes.lines) {
    const line = snapshot.get(tax.lineId);
    if (!line || (!line.product && tax.productTaxMinor) || (!line.fee && tax.feeTaxMinor)) throw err.invalid('tax_line_invalid');
    snapshot.delete(tax.lineId);
    total += BigInt(tax.productTaxMinor) + BigInt(tax.feeTaxMinor);
  }
  if (snapshot.size || (!order.deliveryMinor && taxes.deliveryTaxMinor) || order.taxMinor <= 0 || total !== BigInt(order.taxMinor)) {
    throw err.invalid('tax_allocation_mismatch');
  }
}

async function stored(tx: Tx, orderId: string): Promise<Binding | null> {
  const { rows: [terms] } = await tx.query<{ policyVersion: string; deliveryTaxMinor: number }>(
    `SELECT policy_version AS "policyVersion", delivery_tax_minor AS "deliveryTaxMinor"
     FROM synthetic_order_taxes WHERE seller_order_id=$1`, [orderId]);
  if (!terms) return null;
  const { rows: lines } = await tx.query<Binding['lines'][number]>(
    `SELECT line_id AS "lineId", product_tax_minor AS "productTaxMinor", fee_tax_minor AS "feeTaxMinor"
     FROM synthetic_line_taxes WHERE seller_order_id=$1 ORDER BY line_id`, [orderId]);
  return { orderId, ...terms, lines };
}

/** Trusted test fixtures supply exact component amounts before charging. This never prices or edits an order. */
export async function bindSyntheticTax(tx: Tx, config: Environment, input: Binding) {
  testOnly(config);
  const terms = binding.parse(input);
  terms.lines.sort((a, b) => a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0);
  const order = await lockOrder(tx, terms.orderId);
  await validate(tx, order, terms);
  const prior = await stored(tx, order.id);
  if (prior) {
    if (digest(terms) !== digest(prior)) throw err.conflict('tax_binding_changed');
    return;
  }
  if (!['held', 'maker_pending'].includes(order.status) || order.paymentStatus !== 'none'
    || (await tx.query('SELECT 1 FROM payment_attempts WHERE seller_order_id=$1', [order.id])).rowCount) {
    throw err.conflict('tax_binding_too_late');
  }
  await tx.query('INSERT INTO synthetic_order_taxes (seller_order_id,policy_version,delivery_tax_minor) VALUES ($1,$2,$3)',
    [order.id, terms.policyVersion, terms.deliveryTaxMinor]);
  for (const line of terms.lines) {
    await tx.query(
      `INSERT INTO synthetic_line_taxes (seller_order_id,line_id,product_tax_minor,fee_tax_minor) VALUES ($1,$2,$3,$4)`,
      [order.id, line.lineId, line.productTaxMinor, line.feeTaxMinor]);
  }
}

export async function refundTax(tx: Tx, config: Environment | undefined, order: OrderRow, lineId: string) {
  if (order.taxMinor === 0) return { productTaxMinor: 0, feeTaxMinor: 0 };
  testOnly(config);
  const taxes = await stored(tx, order.id);
  if (!taxes) throw err.invalid('missing_item_tax_share_not_supported');
  await validate(tx, order, taxes);
  const line = taxes.lines.find(t => t.lineId === lineId);
  if (!line) throw err.invalid('tax_line_invalid');
  return line;
}
