export interface FingerprintSeller { makerId: string; lines: { listingVersionId: string; quantity: number }[] }

/** An opaque versioned basket identity, independent of seller and line order. */
export function basketFingerprint(sellers: FingerprintSeller[]): string {
  const rows = sellers.flatMap((seller) => {
    if (typeof seller.makerId !== 'string' || seller.makerId.length === 0) throw new RangeError('makerId must be nonempty');
    return seller.lines.map((line): [string, string, number] => {
      if (typeof line.listingVersionId !== 'string' || line.listingVersionId.length === 0) throw new RangeError('listingVersionId must be nonempty');
      if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) throw new RangeError('quantity must be a positive safe integer');
      return [seller.makerId, line.listingVersionId, line.quantity];
    });
  });
  rows.sort((a, b) => {
    for (const index of [0, 1] as const) {
      if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
    }
    return a[2] - b[2];
  });
  // JSON encodes identity delimiters, preventing ambiguous ':' / '|' concatenation.
  return `v1:${JSON.stringify(rows)}`;
}
