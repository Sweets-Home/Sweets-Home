import { allocateLargestRemainder } from './allocation';
import { applyBps, assertMinor, type Minor } from './money';

export interface PriceLineInput { lineId: string; unitPriceMinor: Minor; quantity: number }
export interface PricingInput {
  lines: PriceLineInput[];
  orderDiscountMinor: Minor;
  serviceFeeBps: number;
  commissionBps: number;
  deliveryMinor: Minor;
  taxMinor: Minor;
}
export interface PricedLine { lineId: string; grossMinor: Minor; discountMinor: Minor; netMinor: Minor; serviceFeeMinor: Minor; commissionMinor: Minor }
export interface PricedOrder {
  lines: PricedLine[];
  grossProductMinor: Minor;
  discountMinor: Minor;
  netProductMinor: Minor;
  serviceFeeMinor: Minor;
  commissionMinor: Minor;
  deliveryMinor: Minor;
  taxMinor: Minor;
  totalMinor: Minor;
  makerPayableMinor: Minor;
  platformGrossMinor: Minor;
}

function checkedMinor(value: number, label: string): Minor {
  assertMinor(value, label);
  return value;
}

export function priceSellerOrder(input: PricingInput): PricedOrder {
  if (input.lines.length === 0) throw new RangeError('a seller order needs at least one line');
  for (const line of input.lines) {
    assertMinor(line.unitPriceMinor, `unit price of ${line.lineId}`);
    if (line.unitPriceMinor < 0) throw new RangeError('unit prices must be nonnegative');
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) throw new RangeError(`quantity of ${line.lineId} must be a positive safe integer`);
  }
  for (const value of [input.orderDiscountMinor, input.deliveryMinor, input.taxMinor]) {
    assertMinor(value);
    if (value < 0) throw new RangeError('amounts must be nonnegative');
  }
  const gross = input.lines.map((line) => ({
    lineId: line.lineId,
    grossMinor: checkedMinor(line.unitPriceMinor * line.quantity, `gross value of ${line.lineId}`),
  }));
  const grossProductMinor = gross.reduce((sum, line) => checkedMinor(sum + line.grossMinor, 'gross product total'), 0);
  if (input.orderDiscountMinor > grossProductMinor) throw new RangeError('discount exceeds product value');
  const discounts = allocateLargestRemainder(input.orderDiscountMinor, gross.map((line) => ({ id: line.lineId, weight: line.grossMinor })));
  const nets = gross.map((line) => ({ ...line, discountMinor: discounts.get(line.lineId)!, netMinor: line.grossMinor - discounts.get(line.lineId)! }));
  const netProductMinor = grossProductMinor - input.orderDiscountMinor;
  const serviceFeeMinor = applyBps(netProductMinor, input.serviceFeeBps);
  const commissionMinor = applyBps(netProductMinor, input.commissionBps);
  const byNet = nets.map((line) => ({ id: line.lineId, weight: line.netMinor }));
  const fees = allocateLargestRemainder(serviceFeeMinor, byNet);
  const commissions = allocateLargestRemainder(commissionMinor, byNet);
  return {
    lines: nets.map((line) => ({ ...line, serviceFeeMinor: fees.get(line.lineId)!, commissionMinor: commissions.get(line.lineId)! })),
    grossProductMinor,
    discountMinor: input.orderDiscountMinor,
    netProductMinor,
    serviceFeeMinor,
    commissionMinor,
    deliveryMinor: input.deliveryMinor,
    taxMinor: input.taxMinor,
    totalMinor: checkedMinor(checkedMinor(checkedMinor(netProductMinor + serviceFeeMinor, 'products and service fee') + input.deliveryMinor, 'delivered total') + input.taxMinor, 'checkout total'),
    makerPayableMinor: checkedMinor(netProductMinor - commissionMinor + input.deliveryMinor, 'maker payable'),
    platformGrossMinor: checkedMinor(serviceFeeMinor + commissionMinor, 'platform gross'),
  };
}
