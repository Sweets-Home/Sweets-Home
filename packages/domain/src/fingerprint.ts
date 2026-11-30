import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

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

/** A recent-basket lookup digest. Purchase identity is assigned separately. */
export function basketDigest(sellers: FingerprintSeller[]): string {
  const linesByIdentity = new Map<string, [makerId: string, listingVersionId: string, quantity: number]>();

  for (const { makerId, lines } of sellers) {
    if (typeof makerId !== 'string' || makerId.length === 0) throw new RangeError('makerId must be nonempty');
    for (const { listingVersionId, quantity } of lines) {
      if (typeof listingVersionId !== 'string' || listingVersionId.length === 0) {
        throw new RangeError('listingVersionId must be nonempty');
      }
      if (!Number.isSafeInteger(quantity) || quantity < 1) {
        throw new RangeError('quantity must be a positive safe integer');
      }

      const identity = JSON.stringify([makerId, listingVersionId]);
      const total = (linesByIdentity.get(identity)?.[2] ?? 0) + quantity;
      if (!Number.isSafeInteger(total)) throw new RangeError('summed quantity must be a safe integer');
      linesByIdentity.set(identity, [makerId, listingVersionId, total]);
    }
  }

  const rows = Array.from(linesByIdentity.values());
  rows.sort((a, b) => compareIds(a[0], b[0]) || compareIds(a[1], b[1]));
  return bytesToHex(sha256(encodeCanonicalJson(JSON.stringify(rows))));
}

export interface BasketContentsSeller {
  readonly makerId: string;
  readonly lines: readonly { readonly listingId: string; readonly quantity: number }[];
}

/** A digest of stable basket contents across listing versions. Checkout verifies purchase identity and consent separately. */
export function basketContentsDigest(sellers: readonly BasketContentsSeller[]): string {
  const linesByIdentity = new Map<string, [makerId: string, listingId: string, quantity: number]>();

  for (const { makerId, lines } of sellers) {
    if (typeof makerId !== 'string' || makerId.length === 0) throw new RangeError('makerId must be nonempty');
    for (const { listingId, quantity } of lines) {
      if (typeof listingId !== 'string' || listingId.length === 0) throw new RangeError('listingId must be nonempty');
      if (!Number.isSafeInteger(quantity) || quantity < 1) {
        throw new RangeError('quantity must be a positive safe integer');
      }

      const identity = JSON.stringify([makerId, listingId]);
      const total = (linesByIdentity.get(identity)?.[2] ?? 0) + quantity;
      if (!Number.isSafeInteger(total)) throw new RangeError('summed quantity must be a safe integer');
      linesByIdentity.set(identity, [makerId, listingId, total]);
    }
  }

  const rows = Array.from(linesByIdentity.values());
  rows.sort((a, b) => compareIds(a[0], b[0]) || compareIds(a[1], b[1]));
  return bytesToHex(sha256(encodeCanonicalJson(JSON.stringify(rows))));
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function encodeCanonicalJson(json: string): Uint8Array {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(json);

  // Some native runtimes lack TextEncoder. URI percent escapes carry the UTF-8 bytes.
  const encoded = encodeURIComponent(json);
  const bytes = new Uint8Array(encoded.length);
  let offset = 0;
  for (let index = 0; index < encoded.length; index++) {
    if (encoded[index] === '%') {
      bytes[offset] = Number.parseInt(encoded.slice(index + 1, index + 3), 16);
      index += 2;
    } else {
      bytes[offset] = encoded.charCodeAt(index);
    }
    offset++;
  }
  return bytes.subarray(0, offset);
}
