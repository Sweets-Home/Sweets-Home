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

/** What a dated order is bound to besides its lines. Absent on ready orders, so their digest bytes do not change. */
export type OrderKind = 'ready' | 'preorder' | 'custom';
export interface BasketSeller {
  makerId: string;
  kind?: OrderKind;
  slotId?: string | null;
  /** An opaque version of the slot's terms (window, cutoff, policy). Not the slot's hold counter, which moves on every hold. */
  slotTerms?: string | null;
  quoteVersionId?: string | null;
  lines: readonly { listingVersionId: string; quantity: number; optionKey?: string | null; disclosureVersion?: number | null }[];
}

function nonEmpty(name: string, value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length === 0) throw new RangeError(`${name} must be nonempty`);
  return value;
}

/** The ordered extra terms of one line, or null for a ready line without any, which keeps the legacy row. */
function lineBinding(seller: BasketSeller, line: BasketSeller['lines'][number]): Record<string, unknown> | null {
  const binding: Record<string, unknown> = {};
  if (seller.kind !== undefined && seller.kind !== 'ready') binding.kind = seller.kind;
  const slotId = nonEmpty('slotId', seller.slotId);
  const slotTerms = nonEmpty('slotTerms', seller.slotTerms);
  const quoteVersionId = nonEmpty('quoteVersionId', seller.quoteVersionId);
  const optionKey = nonEmpty('optionKey', line.optionKey);
  if (slotId) binding.slotId = slotId;
  if (slotTerms) binding.slotTerms = slotTerms;
  if (quoteVersionId) binding.quoteVersionId = quoteVersionId;
  if (optionKey) binding.optionKey = optionKey;
  if (line.disclosureVersion !== undefined && line.disclosureVersion !== null) {
    if (!Number.isSafeInteger(line.disclosureVersion) || line.disclosureVersion < 1) throw new RangeError('disclosureVersion must be a positive safe integer');
    binding.disclosureVersion = line.disclosureVersion;
  }
  return Object.keys(binding).length ? binding : null;
}

/**
 * A recent-basket lookup digest. Purchase identity is assigned separately. A line of a dated order also binds its variant,
 * the variant's disclosure version, the slot's terms and any quote version; a ready line without them keeps its legacy row.
 */
export function basketDigest(sellers: readonly BasketSeller[]): string {
  const linesByIdentity = new Map<string, { row: unknown[]; quantity: number; binding: Record<string, unknown> | null }>();

  for (const seller of sellers) {
    const { makerId, lines } = seller;
    if (typeof makerId !== 'string' || makerId.length === 0) throw new RangeError('makerId must be nonempty');
    for (const line of lines) {
      const { listingVersionId, quantity } = line;
      if (typeof listingVersionId !== 'string' || listingVersionId.length === 0) {
        throw new RangeError('listingVersionId must be nonempty');
      }
      if (!Number.isSafeInteger(quantity) || quantity < 1) {
        throw new RangeError('quantity must be a positive safe integer');
      }

      const binding = lineBinding(seller, line);
      const identity = JSON.stringify([makerId, listingVersionId, binding]);
      const known = linesByIdentity.get(identity);
      const total = (known?.quantity ?? 0) + quantity;
      if (!Number.isSafeInteger(total)) throw new RangeError('summed quantity must be a safe integer');
      linesByIdentity.set(identity, { row: [makerId, listingVersionId], quantity: total, binding });
    }
  }

  const rows = Array.from(linesByIdentity.values()).map(({ row, quantity, binding }) => ({
    ids: row as [string, string], text: JSON.stringify(binding),
    value: binding ? [...row, quantity, binding] : [...row, quantity],
  }));
  rows.sort((a, b) => compareIds(a.ids[0], b.ids[0]) || compareIds(a.ids[1], b.ids[1]) || compareIds(a.text, b.text));
  return bytesToHex(sha256(encodeCanonicalJson(JSON.stringify(rows.map((row) => row.value)))));
}

export interface BasketContentsSeller {
  readonly makerId: string;
  readonly kind?: OrderKind;
  readonly slotId?: string | null;
  readonly lines: readonly { readonly listingId: string; readonly quantity: number; readonly optionKey?: string | null }[];
}

/**
 * A digest of stable basket contents across listing versions. Checkout verifies purchase identity and consent separately.
 * A dated order is another purchase when its slot or variant differs, so those join the identity; versions never do.
 */
export function basketContentsDigest(sellers: readonly BasketContentsSeller[]): string {
  const linesByIdentity = new Map<string, { row: [string, string]; quantity: number; binding: Record<string, unknown> | null }>();

  for (const { makerId, kind, slotId, lines } of sellers) {
    if (typeof makerId !== 'string' || makerId.length === 0) throw new RangeError('makerId must be nonempty');
    for (const { listingId, quantity, optionKey } of lines) {
      if (typeof listingId !== 'string' || listingId.length === 0) throw new RangeError('listingId must be nonempty');
      if (!Number.isSafeInteger(quantity) || quantity < 1) {
        throw new RangeError('quantity must be a positive safe integer');
      }

      const binding: Record<string, unknown> = {};
      if (kind !== undefined && kind !== 'ready') binding.kind = kind;
      const slot = nonEmpty('slotId', slotId);
      const option = nonEmpty('optionKey', optionKey);
      if (slot) binding.slotId = slot;
      if (option) binding.optionKey = option;
      const bound = Object.keys(binding).length ? binding : null;

      const identity = JSON.stringify([makerId, listingId, bound]);
      const total = (linesByIdentity.get(identity)?.quantity ?? 0) + quantity;
      if (!Number.isSafeInteger(total)) throw new RangeError('summed quantity must be a safe integer');
      linesByIdentity.set(identity, { row: [makerId, listingId], quantity: total, binding: bound });
    }
  }

  const rows = Array.from(linesByIdentity.values()).map(({ row, quantity, binding }) => ({
    ids: row, text: JSON.stringify(binding), value: binding ? [...row, quantity, binding] : [...row, quantity],
  }));
  rows.sort((a, b) => compareIds(a.ids[0], b.ids[0]) || compareIds(a.ids[1], b.ids[1]) || compareIds(a.text, b.text));
  return bytesToHex(sha256(encodeCanonicalJson(JSON.stringify(rows.map((row) => row.value)))));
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
