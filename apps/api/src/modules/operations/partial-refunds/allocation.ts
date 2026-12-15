import { applyBps } from '@sah/domain';
import type { Config } from '../../../config';
import type { Tx } from '../../../db/pool';
import { err } from '../../../platform/errors';
import type { OrderRow } from '../../orders/repo';
import { refundTax } from './tax';

export interface Claim {
  orderId: string; lineId: string;
  eventId?: string; quantity?: number;
}
interface Line {
  quantity: number; unit: number; gross: number; discount: number; net: number; fee: number;
}
interface Used {
  units: number; product: number; commission: number;
}
export interface Allocation {
  quantity: number; productMinor: number; discountMinor: number; serviceFeeMinor: number;
  productTaxMinor: number; feeTaxMinor: number; commissionMinor: number;
}

// A cumulative fraction prevents one-cent drift when the same units are reported in different groups.
// Use BigInt before multiplying two valid database integers.
function proportional(amount: number, part: number, whole: number) {
  if (!amount) return 0;
  if (!whole || part < 0 || part > whole) throw err.conflict('invalid_refund_basis');
  return Number((2n * BigInt(amount) * BigInt(part) + BigInt(whole)) / (2n * BigInt(whole)));
}

function cumulative(line: Line, count: number, productTax: number, feeTax: number) {
  // Identical units tie on weight. Give one residual discount cent to each earliest unit.
  const discount = Math.floor(line.discount / line.quantity) * count + Math.min(count, line.discount % line.quantity);
  const product = line.unit * count - discount;
  const fee = proportional(line.fee, product, line.net);
  return { discount, product, fee, productTax: proportional(productTax, product, line.net),
    feeTax: proportional(feeTax, fee, line.fee) };
}

/** Call with the order locked. Existing whole-line rows predate component columns. */
export async function allocateMissing(tx: Tx, config: Config | undefined, order: OrderRow, claim: Claim): Promise<Allocation> {
  const { rows: [line] } = await tx.query<Line>(
    `SELECT quantity, unit_price_minor AS unit, gross_minor AS gross, discount_minor AS discount,
       net_minor AS net, service_fee_minor AS fee FROM item_snapshots WHERE id=$1 AND seller_order_id=$2`,
    [claim.lineId, order.id]);
  if (!line) throw err.notFound('line_not_found');
  if (line.gross !== line.unit * line.quantity || line.net + line.discount !== line.gross
    || Math.min(line.unit, line.discount, line.net, line.fee) < 0) throw err.conflict('invalid_refund_basis');
  const { rows: [used] } = await tx.query<Used>(
    `SELECT COALESCE(sum(COALESCE(m.quantity,i.quantity)) FILTER (WHERE i.id=$2),0) AS units,
       COALESCE(sum(COALESCE(m.product_minor,i.net_minor)),0) AS product,
       COALESCE(sum(COALESCE(m.commission_minor,i.commission_minor)),0) AS commission
     FROM owed_remedies m JOIN item_snapshots i ON i.id=m.line_id AND i.seller_order_id=m.seller_order_id
     WHERE m.seller_order_id=$1`, [order.id, claim.lineId]);
  const quantity = claim.quantity ?? line.quantity;
  const remainingQuantity = line.quantity - used.units;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > remainingQuantity) {
    throw err.conflict('exceeds_remaining_quantity', { remainingQuantity });
  }
  const tax = await refundTax(tx, config, order, claim.lineId);
  const before = cumulative(line, used.units, tax.productTaxMinor, tax.feeTaxMinor);
  const after = cumulative(line, used.units + quantity, tax.productTaxMinor, tax.feeTaxMinor);
  const productMinor = after.product - before.product;
  const retained = order.netProductMinor - used.product - productMinor;
  if (retained < 0 || order.commissionBps < 0 || order.commissionBps > 10_000) throw err.conflict('invalid_refund_basis');
  // Customer fees use the line's allocated share. Commission is recomputed on the order's retained product.
  const commissionMinor = order.commissionMinor - used.commission - applyBps(retained, order.commissionBps);
  if (commissionMinor < 0 || commissionMinor > productMinor) throw err.conflict('commission_review_required');
  return { quantity, productMinor, commissionMinor, discountMinor: after.discount - before.discount,
    serviceFeeMinor: after.fee - before.fee, productTaxMinor: after.productTax - before.productTax,
    feeTaxMinor: after.feeTax - before.feeTax };
}
