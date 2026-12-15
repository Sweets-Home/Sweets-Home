import { z } from 'zod';

const id = z.uuid().toLowerCase();
const positive = z.int().positive().max(2_147_483_647);
const minor = z.int().nonnegative().max(2_147_483_647);
export const MissingItemClaim = z.union([
  z.strictObject({ lineId: id }),
  z.strictObject({ lineId: id, eventId: id, quantity: positive }),
]);
export type MissingItemClaim = z.infer<typeof MissingItemClaim>;

export const MissingItemAllocation = z.strictObject({
  quantity: positive, productMinor: minor, discountMinor: minor, serviceFeeMinor: minor,
  commissionMinor: minor, taxMinor: minor,
}).refine(a => a.commissionMinor <= a.productMinor);
export type MissingItemAllocation = z.infer<typeof MissingItemAllocation>;
export const MissingItemReceipt = z.strictObject({
  owedRemedyId: id, refundId: id, amountMinor: positive, alreadyConfirmed: z.boolean(),
  allocation: MissingItemAllocation.optional(),
}).refine(({ amountMinor, allocation: a }) => !a || amountMinor === a.productMinor + a.serviceFeeMinor + a.taxMinor);
export type MissingItemReceipt = z.infer<typeof MissingItemReceipt>;
