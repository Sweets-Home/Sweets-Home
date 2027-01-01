import { z } from 'zod';
import { orderChangeReason } from '../../reconciliation/money-trail';

const id = z.uuid().lowercase();
const positionsSchema = z.array(z.strictObject({
  orderId: id, adjustmentId: id, amountMinor: z.int().refine(amount => amount !== 0),
  reason: z.enum(['customer_late_cancel_retained', orderChangeReason, 'unrecovered_processor_cost']),
}));
type Position = z.infer<typeof positionsSchema>[number];
type CostShare = Pick<Position, 'orderId' | 'adjustmentId' | 'amountMinor'>;
const maximum = BigInt(Number.MAX_SAFE_INTEGER);

/** Arithmetic only, before any offset. The locked reader supplies both the
 * positions and the exact IDs verified by cancellationPositions. This does
 * not verify a capture, make a claim or confer authority to send. */
export function reconcileRetained(input: unknown, signed: ReadonlySet<string>) {
  const parsed = positionsSchema.safeParse(input);
  if (!parsed.success || parsed.data.length !== signed.size) return null;
  const seen = new Set<string>();
  const credits = new Map<string, { creditId: string; changeIds: string[]; amount: bigint }>();
  const feeOrders = new Set<string>();
  const fees: Position[] = [];
  let total = 0n;
  for (const p of parsed.data) {
    if (!signed.has(p.adjustmentId) || seen.has(p.adjustmentId)) return null;
    seen.add(p.adjustmentId);
    total += BigInt(p.amountMinor);
    // A fully refunded order can supply a cost. A retained one can supply
    // a credit and its own changes. They cannot be the same order.
    if (p.reason === orderChangeReason) continue;
    if (credits.has(p.orderId) || feeOrders.has(p.orderId)) return null;
    if (p.reason === 'unrecovered_processor_cost') {
      if (p.amountMinor >= 0) return null;
      feeOrders.add(p.orderId);
      fees.push(p);
    } else {
      if (p.amountMinor <= 0) return null;
      credits.set(p.orderId, { creditId: p.adjustmentId, changeIds: [], amount: BigInt(p.amountMinor) });
    }
  }
  if (!credits.size || total < BigInt(credits.size) || total > maximum) return null;

  // A price change may precede its credit. Keep credit order independent of
  // the first change encountered and never net one order against another.
  for (const p of parsed.data) {
    if (p.reason !== orderChangeReason) continue;
    const credit = credits.get(p.orderId);
    if (!credit) return null;
    credit.changeIds.push(p.adjustmentId);
    credit.amount += BigInt(p.amountMinor);
  }

  // As in batch.ts, leave one cent on every source. Keep each share of a
  // split fee tied to its original order and adjustment, in position order.
  const lines = [];
  let index = 0;
  let outstanding = 0n;
  let net = 0n;
  for (const [orderId, { creditId, changeIds, amount }] of credits) {
    if (amount <= 0n || amount > maximum) return null;
    let proceeds = amount;
    const costShares: CostShare[] = [];
    while (proceeds > 1n && index < fees.length) {
      const fee = fees[index];
      if (!outstanding) outstanding = -BigInt(fee.amountMinor);
      const share = outstanding < proceeds ? outstanding : proceeds - 1n;
      costShares.push({ orderId: fee.orderId, adjustmentId: fee.adjustmentId, amountMinor: Number(share) });
      proceeds -= share;
      outstanding -= share;
      if (!outstanding) index++;
    }
    net += proceeds;
    lines.push({ orderId, creditId, changeIds, saleMinor: Number(amount), proceedsMinor: Number(proceeds), costShares });
  }
  if (index !== fees.length || net !== total) return null;
  return { amountMinor: Number(net), lines };
}
