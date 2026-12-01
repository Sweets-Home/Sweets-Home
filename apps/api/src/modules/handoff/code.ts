import { createHmac, timingSafeEqual } from 'node:crypto';

/** The order-bound pickup code is derived whenever the customer opens it. */
export function handoffCodeFor(secret: string, orderId: string): string {
  const mac = createHmac('sha256', secret).update(`handoff:${orderId}`).digest();
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

export function codesMatch(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A plain hash of the request would let a database reader enumerate the six-digit code space. */
export function submissionFingerprint(secret: string, orderId: string, code: string): string {
  return createHmac('sha256', secret).update(`handoff-submission:${orderId}:${code}`).digest('hex');
}
