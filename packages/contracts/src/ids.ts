import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import type { CheckoutRevision } from './schemas';

function uuid(bytes: Uint8Array, version: 4 | 8): string {
  bytes[6] = (bytes[6] & 0x0f) | (version << 4);
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytesToHex(bytes);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

/** Mobile can supply getRandomValues without implementing randomUUID. */
export function randomId(): string {
  const crypto = globalThis.crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  if (crypto?.getRandomValues) return uuid(crypto.getRandomValues(new Uint8Array(16)), 4);
  throw new Error('secure_random_unavailable');
}

export interface PurchaseDraft {
  cartId: string;
  marketId: string;
  version: number;
  generation: number;
}

/** Both tabs derive the same UUID for the cart identity and exact reviewed revision. */
export function purchaseIntentId(personId: string, draft: PurchaseDraft, revision?: CheckoutRevision): string {
  const { cartId, marketId, version, generation } = draft;
  const identity = ['sah-cart-purchase-v1', personId, cartId, marketId, version, generation];
  if (revision) identity.push(revision.clientIntentId, revision.makerId, revision.offerDigest);
  // ASCII encoding keeps the ID stable in native runtimes without TextEncoder.
  const bytes = Uint8Array.from(encodeURIComponent(JSON.stringify(identity)), (character) => character.charCodeAt(0));
  return uuid(sha256(bytes).slice(0, 16), 8);
}
