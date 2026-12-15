import { ApiError, CreditReceipt, newIdempotencyKey } from '@sah/contracts';
import { normalizeDigits } from '@sah/i18n';
import { z } from 'zod';

export function toCents(text: string) {
  const parts = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(normalizeDigits(text.trim()).replace('٫', '.'));
  if (!parts) return 0;
  return Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
}

const amountMinor = z.int().positive().max(2_147_483_647);
const key = z.uuid();
const election = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('reserve'), key, amountMinor }),
  z.strictObject({ kind: z.literal('release'), key, amountMinor, reservationId: z.uuid() }),
]);
export type Election = z.infer<typeof election>;
export function readElection(slot: string) {
  const entry = sessionStorage.getItem(slot);
  return entry === null ? null : election.parse(JSON.parse(entry));
}

// Persist only the selection and replay key. Never overwrite an unverified operation in this tab.
export function beginElection(slot: string, amountMinor: number, reservationId?: string): Election {
  if (readElection(slot)) throw new Error('Credit request pending');
  const key = newIdempotencyKey();
  const item = election.parse(reservationId ? { kind: 'release', key, amountMinor, reservationId }
    : { kind: 'reserve', key, amountMinor });
  sessionStorage.setItem(slot, JSON.stringify(item));
  return item;
}

export function verifyElection(slot: string, item: Election) {
  if (JSON.stringify(readElection(slot)) !== JSON.stringify(item)) throw new Error('Credit request changed');
}

export function verifyReceipt(receipt: CreditReceipt, item: Election, total: number) {
  const result = CreditReceipt.parse(receipt);
  if (result.kind !== item.kind || result.amountMinor !== item.amountMinor ||
      (item.kind === 'reserve' ? result.cashDueMinor !== total - item.amountMinor :
        result.reservationId !== item.reservationId || result.cashDueMinor !== total)) {
    throw new Error('Credit receipt mismatch');
  }
}

export function refused(error: unknown) {
  return error instanceof ApiError && error.status === 409 && [
    'credit_not_reservable', 'credit_reservation_unavailable', 'insufficient_credit', 'credit_payment_started',
  ].includes(error.code);
}
