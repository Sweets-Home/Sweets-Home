export type Minor = number;

export function assertMinor(n: number, label = 'amount'): void {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${label} must be a safe integer of minor units, got ${n}`);
}

/** Nonnegative integer division, with one half-up rounding operation. */
export function divRoundHalfUp(numerator: number, denominator: number): number {
  assertMinor(numerator, 'numerator');
  assertMinor(denominator, 'denominator');
  if (numerator < 0 || denominator <= 0) throw new RangeError('divRoundHalfUp expects numerator >= 0 and denominator > 0');
  const n = BigInt(numerator);
  const d = BigInt(denominator);
  return Number((2n * n + d) / (2n * d));
}

export function applyBps(base: Minor, bps: number): Minor {
  assertMinor(base, 'base');
  assertMinor(bps, 'bps');
  if (base < 0 || bps < 0) throw new RangeError('base and bps must be nonnegative');
  const result = Number((BigInt(base) * BigInt(bps) + 5000n) / 10000n);
  assertMinor(result, 'basis-point result');
  return result;
}
