import { assertMinor, type Minor } from './money';

export interface Share { id: string; weight: number }

/** Integer largest-remainder allocation; immutable IDs resolve equal remainders. */
export function allocateLargestRemainder(total: Minor, shares: Share[]): Map<string, Minor> {
  assertMinor(total, 'total');
  if (total < 0) throw new RangeError('total must be nonnegative');
  const ids = new Set<string>();
  for (const share of shares) {
    assertMinor(share.weight, `weight of ${share.id}`);
    if (share.weight < 0) throw new RangeError('weights must be nonnegative');
    if (typeof share.id !== 'string' || share.id.length === 0 || ids.has(share.id)) {
      throw new RangeError('share IDs must be nonempty and unique');
    }
    ids.add(share.id);
  }
  if (total === 0) return new Map(shares.map((share) => [share.id, 0]));
  const weightSum = shares.reduce((sum, share) => sum + BigInt(share.weight), 0n);
  if (weightSum === 0n) throw new RangeError('cannot allocate a positive total without positive weights');
  const rows = shares.map((share) => {
    const product = BigInt(total) * BigInt(share.weight);
    return { id: share.id, units: product / weightSum, remainder: product % weightSum };
  });
  let left = BigInt(total) - rows.reduce((sum, row) => sum + row.units, 0n);
  const order = [...rows].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  for (const row of order) {
    if (left === 0n) break;
    row.units += 1n;
    left -= 1n;
  }
  return new Map(rows.map((row) => [row.id, Number(row.units)]));
}
