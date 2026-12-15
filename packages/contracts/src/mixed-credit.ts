import { z } from 'zod';

const id = z.uuid().toLowerCase();
const currency = z.literal('USD');
const minor = z.int().nonnegative();
const positive = z.int().positive().max(2_147_483_647);
export const CreditScope = z.strictObject({ marketId: id, currency });
export type CreditScope = z.infer<typeof CreditScope>;
export const CreditBalance = z.strictObject({
  currency, issuedMinor: minor, heldMinor: minor, spentMinor: minor, availableMinor: minor,
}).refine(b => b.issuedMinor === b.heldMinor + b.spentMinor + b.availableMinor);
export type CreditBalance = z.infer<typeof CreditBalance>;
export const CreditReserve = CreditScope.extend({ amountMinor: positive, tender: z.literal('mixed') });
export type CreditReserve = z.infer<typeof CreditReserve>;
export const CreditSelection = CreditScope.extend({ reservationId: id });
export type CreditSelection = z.infer<typeof CreditSelection>;

const allocation = { reservationId: id, amountMinor: positive, cashDueMinor: positive };
const reservation = z.strictObject({
  ...allocation, status: z.enum(['reserved','applied','partially_restored','restored']), restoredMinor: minor,
}).refine(r => {
  if (r.status === 'restored') return r.restoredMinor === r.amountMinor;
  if (r.status === 'partially_restored') return r.restoredMinor > 0 && r.restoredMinor < r.amountMinor;
  return r.restoredMinor === 0;
});
export const OrderCredit = CreditScope.extend({ orderId: id, reservation: reservation.nullable() });
export type OrderCredit = z.infer<typeof OrderCredit>;
export const CreditReceipt = z.strictObject({
  ...allocation, id, kind: z.enum(['reserve','apply','release']),
}).refine(r => (r.kind === 'reserve') === (r.id === r.reservationId) &&
  (r.kind !== 'release' || r.cashDueMinor > r.amountMinor));
export type CreditReceipt = z.infer<typeof CreditReceipt>;
